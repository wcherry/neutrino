//! Push notifications (`agent_docs/push-notifications.md`).
//!
//! A push is a tap on the shoulder: it has no content. The device answers it by fetching its
//! messages from this server, with a token that is good for nothing else.

pub mod api;
pub mod sender;
pub mod store;
pub mod vapid;

#[cfg(test)]
mod tests;
