//! The connector: Neutrino as a tool other apps' assistants can use, first of all Claude's.
//! An app is connected by the account holder on `/connect`, gets tokens that work only at `/mcp`
//! and reach only what was ticked, and is disconnected in Settings.
//! Design: `agent_docs/claude-connector.md`.

pub mod api;
pub mod dto;
pub mod mcp;
pub mod oauth;
pub mod service;
pub mod tools;

#[cfg(test)]
mod tests;
#[cfg(test)]
mod tools_tests;
