//! The rooms behind the Docs and Diagrams sockets: a file's live copy, and whether it can be
//! trusted.
//!
//! The saved file is the document. A room's copy is only what the people in it are working on, so
//! it must never outlive a newer file: the phone apps, a synced folder and restoring a version all
//! write the file without going through a room. Each room therefore knows its `base`, the newest
//! file version its copy contains. Only an editor can say what that is (the file is encrypted), so
//! they report it: when they put the file into an empty room, and when asked.
//!
//! Someone joining a room whose copy is behind the file makes the room ask. Usually an editor has
//! just saved and answers at once. If nobody can vouch for the file as it is now, the room is
//! retired and the newcomer starts a fresh one from the file. The people in the old one are
//! disconnected; the version check on saving tells them the document changed elsewhere.

use dashmap::mapref::entry::Entry;
use dashmap::DashMap;
use std::future::Future;
use std::ops::Deref;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;
use std::time::Duration;
use tokio::sync::{broadcast, watch, Mutex};
use tracing::{error, warn};
use yrs::updates::decoder::Decode;
use yrs::{Doc, ReadTxn, StateVector, Transact, Update};

use crate::shared::collab_protocol::{read_varint, write_varint};

/// Top-level message type. From the server it asks which file version the client's copy holds;
/// from a client it is the answer, a varint. Clients from before it ignore the question.
pub const MESSAGE_FILE_VERSION: u64 = 3;

/// The close code for a room replaced by the saved file.
pub const CLOSE_REPLACED: u16 = 4409;

/// How long a newcomer waits for an editor to vouch for the room's copy. Long enough for a save
/// that has just landed to be reported back.
const ANSWER_WAIT: Duration = Duration::from_secs(3);

/// Where a room's copy is kept between sessions.
pub trait StateStore: Send + Sync + 'static {
    /// The stored copy, if it holds exactly this version of the file.
    fn load_state(&self, file_id: &str, content_version: i32) -> Option<Vec<u8>>;
    fn save_state(
        &self,
        file_id: &str,
        state: Vec<u8>,
        content_version: i32,
    ) -> Result<(), String>;
}

pub struct Room<M> {
    pub file_id: String,
    pub doc: Doc,
    pub tx: broadcast::Sender<M>,
    sessions: AtomicUsize,
    base: watch::Sender<Option<i32>>,
    retired: watch::Sender<bool>,
    /// Held while the room is filled, checked against the file, or stored. True once filled.
    filled: Mutex<bool>,
}

impl<M: Clone> Room<M> {
    fn new(file_id: &str) -> Self {
        Room {
            file_id: file_id.to_string(),
            doc: Doc::new(),
            tx: broadcast::channel(256).0,
            sessions: AtomicUsize::new(0),
            base: watch::channel(None).0,
            retired: watch::channel(false).0,
            filled: Mutex::new(false),
        }
    }

    /// An editor's word that its copy, all of which it has sent, holds this file version.
    pub fn holds_version(&self, version: i32) {
        self.base.send_if_modified(|base| {
            let newer = base.is_none_or(|b| b < version);
            if newer {
                *base = Some(version);
            }
            newer
        });
    }

    /// Resolves when the saved file has replaced this room.
    pub async fn replaced(&self) {
        // The sender lives in `self`, so this can only end by being retired.
        let _ = self.retired.subscribe().wait_for(|r| *r).await;
    }

    pub fn state(&self) -> Vec<u8> {
        let txn = self.doc.transact();
        txn.encode_state_as_update_v1(&StateVector::default())
    }

    fn is_empty(&self) -> bool {
        self.doc.transact().state_vector().is_empty()
    }

    fn fill(&self, state: &[u8], version: i32) {
        let applied = Update::decode_v1(state)
            .map_err(|e| e.to_string())
            .and_then(|u| {
                self.doc
                    .transact_mut()
                    .apply_update(u)
                    .map_err(|e| e.to_string())
            });
        match applied {
            Ok(()) => self.holds_version(version),
            Err(e) => warn!("stored live copy of {} is unreadable: {}", self.file_id, e),
        }
    }
}

/// Someone's place in a room, for as long as it is held. The last one given up stores the room's
/// copy and the room goes. That happens on drop, so a browser that gives up half way through
/// joining is not counted for ever.
pub struct Seat<M: Clone + Send + 'static, S: StateStore> {
    rooms: Arc<Rooms<M>>,
    store: Arc<S>,
    room: Arc<Room<M>>,
}

impl<M: Clone + Send + 'static, S: StateStore> Deref for Seat<M, S> {
    type Target = Room<M>;
    fn deref(&self) -> &Room<M> {
        &self.room
    }
}

impl<M: Clone + Send + 'static, S: StateStore> Drop for Seat<M, S> {
    fn drop(&mut self) {
        // No runtime means the server is stopping, and there is nobody left to keep count for.
        let Ok(runtime) = tokio::runtime::Handle::try_current() else {
            return;
        };
        let (rooms, store, room) = (self.rooms.clone(), self.store.clone(), self.room.clone());
        runtime.spawn(async move { rooms.leave(&room, &*store).await });
    }
}

pub struct Rooms<M> {
    rooms: DashMap<String, Arc<Room<M>>>,
    answer_wait: Duration,
}

impl<M: Clone + Send + 'static> Rooms<M> {
    pub fn new() -> Self {
        Rooms {
            rooms: DashMap::new(),
            answer_wait: ANSWER_WAIT,
        }
    }

    #[cfg(test)]
    pub fn waiting(mut self, wait: Duration) -> Self {
        self.answer_wait = wait;
        self
    }

    #[cfg(test)]
    pub fn open_rooms(&self) -> usize {
        self.rooms.len()
    }

    /// Join the file's room, whose copy holds the file as it is now. `question` is
    /// `file_version_question()` as this room's broadcast carries it.
    pub async fn join<S, F, Fut, E>(
        self: &Arc<Self>,
        file_id: &str,
        store: &Arc<S>,
        question: M,
        file_version: F,
    ) -> Result<Seat<M, S>, E>
    where
        S: StateStore,
        F: Fn() -> Fut,
        Fut: Future<Output = Result<i32, E>>,
    {
        loop {
            let room = {
                let entry = self
                    .rooms
                    .entry(file_id.to_string())
                    .or_insert_with(|| Arc::new(Room::new(file_id)));
                entry.sessions.fetch_add(1, Ordering::SeqCst);
                Seat {
                    rooms: self.clone(),
                    store: store.clone(),
                    room: entry.clone(),
                }
            };

            let mut filled = room.filled.lock().await;
            let version = file_version().await?;
            if !*filled {
                if let Some(state) = store.load_state(file_id, version) {
                    room.fill(&state, version);
                }
                *filled = true;
            }
            let current = |base: &Option<i32>| base.is_some_and(|b| b >= version);
            let mut base = room.base.subscribe();
            let mut good = room.is_empty() || current(&base.borrow_and_update());
            if !good {
                let _ = room.tx.send(question.clone());
                good = tokio::time::timeout(self.answer_wait, base.wait_for(current))
                    .await
                    .is_ok_and(|r| r.is_ok());
            }
            if good {
                drop(filled);
                return Ok(room);
            }

            // Nobody here has the file as it is now. The file wins.
            self.rooms.remove_if(file_id, |_, r| Arc::ptr_eq(r, &room.room));
            room.retired.send_replace(true);
        }
    }

    async fn leave(&self, room: &Arc<Room<M>>, store: &impl StateStore) {
        let _filled = room.filled.lock().await;
        let retired = *room.retired.borrow();
        let base = *room.base.borrow();
        if !retired && room.sessions.load(Ordering::SeqCst) == 1 && !room.is_empty() {
            // Without a version the copy could never be used again, so it isn't kept.
            if let Some(version) = base {
                if let Err(e) = store.save_state(&room.file_id, room.state(), version) {
                    error!("Failed to store the live copy of {}: {}", room.file_id, e);
                }
            }
        }
        // Counted under the map's lock, so nobody can join a room as it is dropped.
        match self.rooms.entry(room.file_id.clone()) {
            Entry::Occupied(e) if Arc::ptr_eq(e.get(), room) => {
                if room.sessions.fetch_sub(1, Ordering::SeqCst) == 1 {
                    e.remove();
                }
            }
            _ => {
                room.sessions.fetch_sub(1, Ordering::SeqCst);
            }
        }
    }
}

/// The server's question: which file version does your copy hold?
pub fn file_version_question() -> Vec<u8> {
    let mut buf = Vec::new();
    write_varint(&mut buf, MESSAGE_FILE_VERSION);
    buf
}

/// A client's answer, from what follows the message type.
pub fn read_file_version(rest: &[u8]) -> Option<i32> {
    i32::try_from(read_varint(rest)?.0).ok().filter(|v| *v > 0)
}
