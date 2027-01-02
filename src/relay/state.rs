//! Who is connected to which file, and who may do what there.

use dashmap::DashMap;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::sync::broadcast;

use crate::drive::permissions::service::PermissionsService;
use crate::drive::storage::native_types::{DIAGRAM, DOCX, DOTX, LIST, POTX, PPTX, XLSX, XLTX};
use crate::drive::storage::service::StorageService;
use crate::shared::ApiError;

/// A message for every socket on a file but the one that sent it.
#[derive(Clone, Debug)]
pub struct Broadcast {
    pub from_conn: u64,
    /// The update's number, for messages that carry one: a socket that falls behind the channel
    /// catches up from the log after the last one it delivered.
    pub seq: Option<i64>,
    /// The epoch the message belongs to. Only sockets on the same one can make sense of it.
    pub epoch: i64,
    /// `None` says that `epoch` has just started, and every other one is over.
    pub text: Option<Arc<str>>,
}

pub struct Room {
    pub tx: broadcast::Sender<Broadcast>,
    /// Held across "number the update, then broadcast it", so every socket sees updates in the
    /// order they were numbered.
    pub order: Mutex<()>,
}

pub struct RelayState {
    rooms: DashMap<String, Arc<Room>>,
    next_conn: AtomicU64,
}

impl Default for RelayState {
    fn default() -> Self {
        Self::new()
    }
}

impl RelayState {
    pub fn new() -> Self {
        RelayState {
            rooms: DashMap::new(),
            next_conn: AtomicU64::new(1),
        }
    }

    /// Join a file's room, already subscribed to it. The subscription is taken while the map entry
    /// is locked, so a `leave` racing this one cannot see the room empty and drop it from under a
    /// socket that has just been handed it.
    pub fn join(&self, file_id: &str) -> (u64, Arc<Room>, broadcast::Receiver<Broadcast>) {
        let entry = self.rooms.entry(file_id.to_string()).or_insert_with(|| {
            let (tx, _) = broadcast::channel(512);
            Arc::new(Room {
                tx,
                order: Mutex::new(()),
            })
        });
        let rx = entry.tx.subscribe();
        let room = entry.clone();
        drop(entry);
        (self.next_conn.fetch_add(1, Ordering::Relaxed), room, rx)
    }

    /// Drop the room once its last socket has gone. The caller has dropped its receiver.
    pub fn leave(&self, file_id: &str) {
        self.rooms
            .remove_if(file_id, |_, room| room.tx.receiver_count() == 0);
    }
}

/// The file kinds the relay serves: lists, diagrams (which can also be saved as an SVG),
/// documents, spreadsheets and presentations. Another app joins by being added here and following the
/// snapshot and epoch rules in agent_docs/lists-app.md.
const RELAYED_MIME_TYPES: &[&str] = &[
    LIST, DIAGRAM, "image/svg+xml", DOCX, DOTX, XLSX, XLTX, PPTX, POTX,
];

/// Answers "may this user use the relay for this file, and how?" from Drive's own rules, so
/// sharing and unsharing a file governs its live channel exactly as it governs its body.
pub struct RelayAccess {
    permissions: Arc<PermissionsService>,
    storage: Arc<StorageService>,
    /// How often an open socket re-reads the caller's access, so unsharing a file closes the live
    /// channel too.
    pub recheck: Duration,
    /// A write also re-reads it when the last check is older than this.
    pub write_recheck: Duration,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Access {
    Read,
    Write,
}

/// Writing matches the autosave endpoint: owners and editors. Everyone else who can open the
/// file follows along read-only.
fn access_for_role(role: &str) -> Access {
    match role {
        "owner" | "editor" => Access::Write,
        _ => Access::Read,
    }
}

impl RelayAccess {
    pub fn new(permissions: Arc<PermissionsService>, storage: Arc<StorageService>) -> Self {
        RelayAccess {
            permissions,
            storage,
            recheck: Duration::from_secs(60),
            write_recheck: Duration::from_secs(5),
        }
    }

    /// `Ok(None)` when the file does not exist, is in the trash, is of a kind the relay does not
    /// serve, or the user has no access to it. `Err` when the question could not be answered: that
    /// is not a refusal.
    pub fn check(&self, user_id: &str, file_id: &str) -> Result<Option<Access>, ApiError> {
        let Some(file) = self.storage.find_file_any_user(file_id)? else {
            return Ok(None);
        };
        if file.deleted_at.is_some() || !RELAYED_MIME_TYPES.contains(&file.mime_type.as_str()) {
            return Ok(None);
        }
        let role = self
            .permissions
            .get_effective_role(user_id, "file", file_id)?;
        Ok(role.as_deref().map(access_for_role))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_room_lives_while_someone_is_in_it() {
        let state = RelayState::new();
        let (a, room, rx_a) = state.join("f");
        let (b, same, rx_b) = state.join("f");
        assert_ne!(a, b);
        assert!(Arc::ptr_eq(&room, &same));
        drop((same, rx_b));
        state.leave("f");
        assert!(state.rooms.contains_key("f"), "a subscriber is still there");
        drop(rx_a);
        state.leave("f");
        assert!(!state.rooms.contains_key("f"));
    }

    #[test]
    fn a_socket_that_has_joined_keeps_the_room_before_it_reads_anything() {
        let state = RelayState::new();
        let (_, first, rx_first) = state.join("f");
        // The second socket has joined but not yet run; the first leaves.
        let (_, second, _rx_second) = state.join("f");
        drop((first, rx_first));
        state.leave("f");
        // A third must land in the second's room, or the two would never hear each other.
        let (_, third, _rx_third) = state.join("f");
        assert!(Arc::ptr_eq(&second, &third));
    }
}
