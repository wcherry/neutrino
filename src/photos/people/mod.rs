//! The sealed record of who is in somebody's photos (`agent_docs/faces-on-device.md`).
//!
//! Faces are found, grouped and named on the user's device. This keeps the resulting document,
//! which only that user can open, and makes sure two devices do not overwrite each other.

pub mod api;
pub mod service;
