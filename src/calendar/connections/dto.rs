use serde::{Deserialize, Serialize};
use utoipa::ToSchema;

// ── Requests ──────────────────────────────────────────────────────────────────

#[derive(Debug, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct ConnectAppleRequest {
    pub caldav_url: String,
    pub username: String,
    pub password: String,
}

#[derive(Debug, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct ConnectYahooRequest {
    /// The account's email address.
    pub username: String,
    /// An app password from Yahoo's account security page; Yahoo refuses the account's own.
    pub password: String,
}

#[derive(Debug, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct TriggerSyncRequest {
    /// Optional connection ID to sync only one provider; omit to sync all.
    pub connection_id: Option<String>,
}

// ── Responses ─────────────────────────────────────────────────────────────────

#[derive(Debug, Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct ConnectionResponse {
    pub id: String,
    pub provider: String,
    pub email: Option<String>,
    pub caldav_url: Option<String>,
    /// Changes made in Neutrino are sent back to the account.
    pub two_way: bool,
    /// Whether this provider's calendar can be synced both ways at all.
    pub two_way_available: bool,
    /// The last change the provider would not take, in words for the user.
    pub write_error: Option<String>,
    pub expires_at: Option<String>,
    pub sync_cursor: Option<String>,
    pub created_at: String,
}

#[derive(Debug, Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct ListConnectionsResponse {
    pub connections: Vec<ConnectionResponse>,
}

#[derive(Debug, Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct OAuthInitResponse {
    /// Redirect the user's browser to this URL to begin the OAuth2 flow.
    pub auth_url: String,
}

/// Body for the two-step Google OAuth completion endpoint.
/// The frontend captures the authorization code from the OAuth redirect URL
/// and POSTs it here with the user's JWT for authenticated token exchange.
#[derive(Debug, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct CompleteGoogleRequest {
    pub code: String,
    /// The redirect's `state`, which shows that this user started the sign-in.
    pub state: Option<String>,
}

/// The same, for Microsoft.
#[derive(Debug, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct CompleteOutlookRequest {
    pub code: String,
    /// The redirect's `state`, which shows that this user started the sign-in.
    pub state: Option<String>,
}

#[derive(Debug, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct TwoWayRequest {
    pub enabled: bool,
}

#[derive(Debug, Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct TwoWayResponse {
    pub connection: ConnectionResponse,
    /// Set when the account hasn't yet allowed changes: send the browser here to ask. Two-way
    /// sync is on once it comes back.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub auth_url: Option<String>,
}

#[derive(Debug, Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct TriggerSyncResponse {
    pub events_synced: usize,
}
