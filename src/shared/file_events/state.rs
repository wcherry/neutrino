//! Who is listening for "this file changed" signals. Notes is the only caller.

use dashmap::DashMap;
use std::sync::atomic::AtomicUsize;
use std::sync::Arc;
use tokio::sync::broadcast;

/// A single room backed by a broadcast channel.
pub struct FileEventsRoom {
    pub tx: broadcast::Sender<Vec<u8>>,
    pub session_count: AtomicUsize,
}

impl FileEventsRoom {
    pub fn new() -> Self {
        let (tx, _) = broadcast::channel(256);
        FileEventsRoom {
            tx,
            session_count: AtomicUsize::new(0),
        }
    }
}

/// The rooms, by file id.
pub struct FileEventsState {
    pub rooms: DashMap<String, Arc<FileEventsRoom>>,
}

impl FileEventsState {
    pub fn new() -> Self {
        FileEventsState {
            rooms: DashMap::new(),
        }
    }

    /// Return the existing room for `id`, or create and insert a new one.
    pub fn get_or_create_room(&self, id: &str) -> Arc<FileEventsRoom> {
        self.rooms
            .entry(id.to_string())
            .or_insert_with(|| Arc::new(FileEventsRoom::new()))
            .clone()
    }
}
