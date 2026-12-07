use serde::{Deserialize, Serialize};
use utoipa::{IntoParams, ToSchema};

use super::scopes::Scope;

#[derive(Debug, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct CreateAccessTokenRequest {
    /// What the token is for, as the user will recognise it ("Home assistant agent").
    pub name: String,
    pub scopes: Vec<Scope>,
    /// Days until it stops working. `null` for never; the UI defaults to 90.
    pub expires_in_days: Option<u32>,
    /// The agent's X25519 public key, base64url. Required when any scope is `drive:read` or
    /// `drive:write`: file keys are sealed to it, and its private half never reaches the server.
    pub agent_public_key: Option<String>,
}

#[derive(Debug, Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct AccessTokenResponse {
    pub id: String,
    pub name: String,
    /// The start of the token (`ntp_` and eight more), to tell tokens apart.
    pub token_prefix: String,
    pub scopes: Vec<Scope>,
    pub agent_public_key: Option<String>,
    /// The recipient id file keys are sealed to for this token (`pat:{id}`).
    pub key_subject: String,
    pub created_at: String,
    pub expires_at: Option<String>,
    pub expired: bool,
    pub last_used_at: Option<String>,
    pub last_used_ip: Option<String>,
}

#[derive(Debug, Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct ListAccessTokensResponse {
    pub access_tokens: Vec<AccessTokenResponse>,
}

#[derive(Debug, Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct CreatedAccessTokenResponse {
    pub access_token: AccessTokenResponse,
    /// The token in the clear. Returned by this response only; it can't be read again.
    pub token: String,
}

#[derive(Debug, Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct AuditEventResponse {
    pub id: String,
    /// `GET /api/v1/calendar/events` for REST, `DAV PUT` for CalDAV.
    pub action: String,
    pub resource_type: Option<String>,
    pub resource_id: Option<String>,
    pub status: i32,
    pub ip: Option<String>,
    pub created_at: String,
}

#[derive(Debug, Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct ListAuditEventsResponse {
    pub events: Vec<AuditEventResponse>,
    /// Pass as `before` for the next, older page; absent on the last one.
    pub next_before: Option<String>,
}

#[derive(Debug, Deserialize, IntoParams)]
pub struct ActivityQuery {
    /// An event id from a previous page's `nextBefore`.
    pub before: Option<String>,
}

#[derive(Debug, Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct UnkeyedFilesForTokenResponse {
    /// The recipient id to seal to (`pat:{id}`).
    pub key_subject: String,
    pub public_key: String,
    /// Encrypted files under the token's `drive:read` folders with no key sealed to it yet.
    pub file_ids: Vec<String>,
    pub has_more: bool,
}

#[derive(Debug, Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct PatRouteResponse {
    pub method: String,
    pub path: String,
    /// The permission a token needs to call it.
    pub permission: String,
}

#[derive(Debug, Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct ListPatRoutesResponse {
    pub routes: Vec<PatRouteResponse>,
}
