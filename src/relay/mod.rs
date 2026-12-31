//! The encrypted relay: live editing of end-to-end encrypted files (agent_docs/lists-app.md,
//! Phase 3). The server orders, stores and forwards updates it cannot read.
pub mod api;
pub mod protocol;
pub mod repository;
pub mod state;

#[cfg(test)]
mod socket_tests;
