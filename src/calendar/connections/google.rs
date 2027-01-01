//! Google Calendar OAuth2 and API client.
use crate::config::OAuthConfig;
use crate::shared::ApiError;
use chrono::{NaiveDateTime, Utc};
use serde::{Deserialize, Serialize};
use url::Url;

// ── OAuth2 ────────────────────────────────────────────────────────────────────

const AUTH_URL: &str = "https://accounts.google.com/o/oauth2/v2/auth";
const TOKEN_URL: &str = "https://oauth2.googleapis.com/token";
/// Where the calendar API is.
pub const API: &str = "https://www.googleapis.com/calendar/v3";

/// Enough to show events. Changing them is asked for only when sync is to go both ways.
const READ_SCOPE: &str = "https://www.googleapis.com/auth/calendar.events.readonly";
const WRITE_SCOPE: &str = "https://www.googleapis.com/auth/calendar.events";
/// What every sign-in asked for before there was a choice.
const FULL_SCOPE: &str = "https://www.googleapis.com/auth/calendar";

/// Whether a sign-in may change events. Google lets people untick what was asked for, so this is
/// read from its answer.
pub fn can_write(tokens: &TokenResponse) -> bool {
    tokens
        .scope
        .as_deref()
        .unwrap_or_default()
        .split_whitespace()
        .any(|s| s == WRITE_SCOPE || s == FULL_SCOPE)
}

pub fn build_auth_url(
    cfg: &OAuthConfig,
    redirect_uri: &str,
    state: &str,
    write: bool,
) -> Result<String, ApiError> {
    let client_id = cfg.google_client_id.as_deref().ok_or_else(|| {
        ApiError::bad_request("Google OAuth not configured (GOOGLE_CLIENT_ID missing)")
    })?;

    let mut url = Url::parse(AUTH_URL).unwrap();
    url.query_pairs_mut()
        .append_pair("client_id", client_id)
        .append_pair("redirect_uri", redirect_uri)
        .append_pair("response_type", "code")
        // The address is what tells one account from another when it is connected again.
        .append_pair("scope", &format!("openid email {}", if write { WRITE_SCOPE } else { READ_SCOPE }))
        .append_pair("access_type", "offline")
        .append_pair("prompt", "consent")
        .append_pair("state", state);

    tracing::info!(
        redirect_uri = redirect_uri,
        "Google Calendar OAuth: this redirect URI must be registered in the \
         Google Cloud console, exactly as written, or Google answers with \
         redirect_uri_mismatch"
    );

    Ok(url.to_string())
}

#[derive(Debug, Deserialize)]
#[allow(dead_code)]
pub struct TokenResponse {
    pub access_token: String,
    pub refresh_token: Option<String>,
    pub expires_in: Option<i64>,
    pub token_type: String,
    /// What was granted, space-separated.
    pub scope: Option<String>,
}

#[derive(Debug, Serialize)]
struct TokenRequest<'a> {
    client_id: &'a str,
    client_secret: &'a str,
    code: &'a str,
    grant_type: &'a str,
    redirect_uri: &'a str,
}

#[derive(Debug, Serialize)]
struct RefreshRequest<'a> {
    client_id: &'a str,
    client_secret: &'a str,
    refresh_token: &'a str,
    grant_type: &'a str,
}

/// `redirect_uri` must be the same one [`build_auth_url`] sent, or Google
/// rejects the exchange.
pub async fn exchange_code(
    cfg: &OAuthConfig,
    http: &reqwest::Client,
    redirect_uri: &str,
    code: &str,
) -> Result<TokenResponse, ApiError> {
    let client_id = cfg
        .google_client_id
        .as_deref()
        .ok_or_else(|| ApiError::internal("Google OAuth not configured"))?;
    let client_secret = cfg
        .google_client_secret
        .as_deref()
        .ok_or_else(|| ApiError::internal("Google OAuth not configured"))?;

    let body = TokenRequest {
        client_id,
        client_secret,
        code,
        grant_type: "authorization_code",
        redirect_uri,
    };

    let resp = http.post(TOKEN_URL).form(&body).send().await.map_err(|e| {
        tracing::error!("Google token exchange error: {:?}", e);
        ApiError::internal("Failed to exchange Google OAuth code")
    })?;

    if !resp.status().is_success() {
        let text = resp.text().await.unwrap_or_default();
        tracing::error!("Google token exchange failed: {}", text);
        return Err(ApiError::bad_request("Google OAuth code exchange failed"));
    }

    resp.json::<TokenResponse>().await.map_err(|e| {
        tracing::error!("Google token parse error: {:?}", e);
        ApiError::internal("Failed to parse Google token response")
    })
}

pub async fn refresh_token(
    cfg: &OAuthConfig,
    http: &reqwest::Client,
    refresh: &str,
) -> Result<TokenResponse, ApiError> {
    let client_id = cfg
        .google_client_id
        .as_deref()
        .ok_or_else(|| ApiError::internal("Google OAuth not configured"))?;
    let client_secret = cfg
        .google_client_secret
        .as_deref()
        .ok_or_else(|| ApiError::internal("Google OAuth not configured"))?;

    let body = RefreshRequest {
        client_id,
        client_secret,
        refresh_token: refresh,
        grant_type: "refresh_token",
    };

    let resp = http.post(TOKEN_URL).form(&body).send().await.map_err(|e| {
        tracing::error!("Google token refresh error: {:?}", e);
        ApiError::internal("Failed to refresh Google token")
    })?;

    super::oauth::read_refresh("Google", resp).await
}

/// Returns (access_token, new_expiry) – refreshes if expired.
pub async fn ensure_valid_token(
    cfg: &OAuthConfig,
    http: &reqwest::Client,
    access_token: &str,
    refresh_tok: Option<&str>,
    expires_at: Option<NaiveDateTime>,
) -> Result<(String, Option<NaiveDateTime>, Option<String>), ApiError> {
    let expired = expires_at
        .map(|exp| exp < Utc::now().naive_utc())
        .unwrap_or(false);

    if !expired {
        return Ok((access_token.to_string(), expires_at, None));
    }

    let refresh = refresh_tok
        .ok_or_else(|| ApiError::internal("Google token expired and no refresh token available"))?;

    let tok = refresh_token(cfg, http, refresh).await?;
    let new_expiry = tok
        .expires_in
        .map(|secs| Utc::now().naive_utc() + chrono::Duration::seconds(secs));
    Ok((tok.access_token, new_expiry, tok.refresh_token))
}

// ── Events API ────────────────────────────────────────────────────────────────

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GoogleDateTime {
    pub date_time: Option<String>,
    pub date: Option<String>,
    pub time_zone: Option<String>,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct GooglePerson {
    /// This is the user whose calendar it is.
    #[serde(rename = "self")]
    pub is_self: bool,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
#[allow(dead_code)]
pub struct GoogleEvent {
    pub id: String,
    pub status: Option<String>,
    pub summary: Option<String>,
    pub description: Option<String>,
    pub location: Option<String>,
    /// Of a deleted event only the id is sure to be there.
    pub start: Option<GoogleDateTime>,
    pub end: Option<GoogleDateTime>,
    pub recurrence: Option<Vec<String>>,
    pub organizer: Option<GooglePerson>,
    pub guests_can_modify: Option<bool>,
    pub locked: Option<bool>,
    pub etag: Option<String>,
    pub updated: Option<String>,
    /// For a changed or deleted occurrence: its series, and when it was to start.
    pub recurring_event_id: Option<String>,
    pub original_start_time: Option<GoogleDateTime>,
    /// `opaque` (busy, the default) or `transparent` (free).
    pub transparency: Option<String>,
    /// `default`, `outOfOffice`, `focusTime`, `workingLocation`…
    pub event_type: Option<String>,
    pub attendees: Option<Vec<GoogleAttendee>>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GoogleAttendee {
    /// This attendee is the user whose calendar it is.
    #[serde(rename = "self", default)]
    pub is_self: bool,
    pub response_status: Option<String>,
}

impl GoogleEvent {
    /// The user's own reply, when they are an attendee rather than the organiser.
    pub fn own_response(&self) -> Option<&str> {
        self.attendees
            .as_ref()?
            .iter()
            .find(|a| a.is_self)?
            .response_status
            .as_deref()
    }
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct EventListResponse {
    items: Option<Vec<GoogleEvent>>,
    next_page_token: Option<String>,
    next_sync_token: Option<String>,
}

pub struct Fetched {
    pub events: Vec<GoogleEvent>,
    pub next_sync_token: Option<String>,
    /// The times asked for, when everything was: a pull from a sync token has none.
    pub window: Option<(NaiveDateTime, NaiveDateTime)>,
}

/// The code of the error for a sync token Google has forgotten: start again without one.
pub const SYNC_TOKEN_EXPIRED: &str = "SYNC_TOKEN_EXPIRED";

/// Fetch all events from Google Calendar, using incremental sync when a cursor exists. With
/// `occurrences`, each occurrence of a series is an event of its own; without, a series is one
/// event, followed by the occurrences that differ from it. A sync token only works with the
/// choice it was made with.
pub async fn fetch_events(
    http: &reqwest::Client,
    api: &str,
    access_token: &str,
    sync_cursor: Option<&str>,
    occurrences: bool,
) -> Result<Fetched, ApiError> {
    let mut all_events = Vec::new();
    let mut page_token: Option<String> = None;
    let now = Utc::now().naive_utc();
    // A year back and two ahead.
    let window = (now - chrono::Duration::days(365), now + chrono::Duration::days(730));

    let next_sync_token = loop {
        let mut url = Url::parse(&format!("{api}/calendars/primary/events"))
            .map_err(|_| ApiError::internal("Invalid Google API address"))?;

        {
            let mut q = url.query_pairs_mut();
            q.append_pair("maxResults", "250");
            q.append_pair("singleEvents", if occurrences { "true" } else { "false" });
            // Not `orderBy`: Google doesn't allow it with a sync token.

            if let Some(cursor) = sync_cursor {
                q.append_pair("syncToken", cursor);
            } else {
                q.append_pair("timeMin", &window.0.format("%Y-%m-%dT%H:%M:%SZ").to_string());
                q.append_pair("timeMax", &window.1.format("%Y-%m-%dT%H:%M:%SZ").to_string());
            }

            if let Some(pt) = &page_token {
                q.append_pair("pageToken", pt);
            }
        }

        let resp = http
            .get(url)
            .bearer_auth(access_token)
            .send()
            .await
            .map_err(|e| {
                tracing::error!("Google events fetch error: {:?}", e);
                ApiError::internal("Failed to fetch Google Calendar events")
            })?;

        if resp.status() == reqwest::StatusCode::GONE {
            // Sync token expired – caller should do a full sync
            return Err(ApiError::new(502, SYNC_TOKEN_EXPIRED, "Google sync token expired"));
        }

        if !resp.status().is_success() {
            let text = resp.text().await.unwrap_or_default();
            tracing::error!("Google events fetch failed: {}", text);
            return Err(ApiError::internal("Failed to fetch Google Calendar events"));
        }

        let body: EventListResponse = resp.json().await.map_err(|e| {
            tracing::error!("Google events parse error: {:?}", e);
            ApiError::internal("Failed to parse Google Calendar events")
        })?;

        all_events.extend(body.items.unwrap_or_default());
        match body.next_page_token {
            Some(pt) => page_token = Some(pt),
            None => break body.next_sync_token,
        }
    };

    Ok(Fetched {
        events: all_events,
        next_sync_token,
        window: sync_cursor.is_none().then_some(window),
    })
}

/// Fetch the authenticated user's profile email.
pub async fn fetch_user_email(http: &reqwest::Client, access_token: &str) -> Option<String> {
    #[derive(Deserialize)]
    struct Profile {
        email: Option<String>,
    }

    let resp = http
        .get("https://www.googleapis.com/oauth2/v1/userinfo")
        .bearer_auth(access_token)
        .send()
        .await
        .ok()?;

    resp.json::<Profile>().await.ok()?.email
}

/// Convert a Google event datetime string to NaiveDateTime.
pub fn parse_google_dt(gdt: &GoogleDateTime) -> Option<(chrono::NaiveDateTime, bool)> {
    if let Some(dt_str) = &gdt.date_time {
        let dt = dt_str
            .parse::<chrono::DateTime<chrono::FixedOffset>>()
            .ok()
            .map(|d| d.naive_utc())
            .or_else(|| dt_str.parse::<chrono::NaiveDateTime>().ok())?;
        Some((dt, false))
    } else if let Some(d_str) = &gdt.date {
        let date = chrono::NaiveDate::parse_from_str(d_str, "%Y-%m-%d").ok()?;
        Some((date.and_hms_opt(0, 0, 0)?, true))
    } else {
        None
    }
}
