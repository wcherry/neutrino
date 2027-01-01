//! Inviting people to an event, their replies, and telling them what changes.
//!
//! The design is in `agent_docs/calendar-invitations.md`. In short:
//!
//! - [`store`] holds the rules, on a connection, so the events service applies them in the same
//!   transaction as the change that needs them. Nothing here sends anything.
//! - [`engine`] looks every few seconds for guests who have not been told how the event now
//!   stands, tells them, and tells organisers of replies. A restart loses nothing.
//! - [`message`] writes the email and its calendar file.
//! - [`api`] is the signed-in list and reply, and what the link in the email opens.

pub mod api;
pub mod engine;
pub mod message;
pub mod store;
#[cfg(test)]
mod tests;
