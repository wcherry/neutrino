use crate::shared::live_room::Rooms;

/// Broadcast payload tagged with the id of the session that produced it, so
/// each session can skip re-delivering a message to its own connection (which
/// would otherwise echo every local edit back to its author as if it were a
/// remote change). Session ids start at 1; 0 is the server itself.
pub type RoomBroadcast = (u64, Vec<u8>);

pub type DiagramCollabState = Rooms<RoomBroadcast>;
