use serde::{Deserialize, Serialize};
use utoipa::{IntoParams, ToSchema};

use crate::auth::access_tokens::scopes::Scope;

/// What an app sent the browser to `/connect` with.
#[derive(Debug, Deserialize, IntoParams)]
#[serde(rename_all = "camelCase")]
pub struct ConnectionRequestQuery {
    pub client_id: String,
    pub redirect_uri: String,
}

#[derive(Debug, Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct ConnectionRequestResponse {
    /// Who is asking, worked out from the address it will be sent back to, never from what the
    /// app calls itself.
    pub app_name: String,
    /// This server's name for itself, to send back as `iss` with a refusal.
    pub issuer: String,
}

#[derive(Debug, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct ApproveConnectionRequest {
    pub client_id: String,
    pub redirect_uri: String,
    /// PKCE, S256 only: 43 base64url characters.
    pub code_challenge: String,
    pub code_challenge_method: String,
    /// Given back to the app unchanged.
    pub state: Option<String>,
    /// The address of the server the app wants to use, when it says: this one's `/mcp`.
    pub resource: Option<String>,
    /// What the account holder ticked. `calendar:read`, `:write` and `:delete`,
    /// `tasks:read`, `:write` and `:delete`, and `drive:list`.
    pub scopes: Vec<Scope>,
}

#[derive(Debug, Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct ApproveConnectionResponse {
    /// Where to send the browser: back to the app, with a code it swaps for its tokens.
    pub redirect_to: String,
}

#[derive(Debug, Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct ConnectionResponse {
    pub id: String,
    pub app_name: String,
    pub scopes: Vec<Scope>,
    pub created_at: String,
    pub last_used_at: Option<String>,
    pub last_used_ip: Option<String>,
}

#[derive(Debug, Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct ListConnectionsResponse {
    pub connections: Vec<ConnectionResponse>,
}
