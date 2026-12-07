//! Personal access tokens (#361): scoped, resource-bound access for agents and scripts.
//! Design: `agent_docs/personal-access-tokens.md`.

pub mod api;
pub mod audit;
pub mod dto;
pub mod principal;
pub mod routes;
pub mod scopes;
pub mod service;
pub mod token;

#[cfg(test)]
mod http_tests;

pub use principal::{Principal, TokenPrincipal};
pub use scopes::Permission;
