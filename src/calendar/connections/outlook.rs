//! Microsoft Graph / Outlook Calendar OAuth2 and API client.
use crate::config::OAuthConfig;
use crate::shared::ApiError;
use chrono::{NaiveDateTime, Utc};
use serde::{Deserialize, Serialize};
use url::Url;

// ── OAuth2 ────────────────────────────────────────────────────────────────────

const AUTH_URL: &str = "https://login.microsoftonline.com/common/oauth2/v2.0/authorize";
const TOKEN_URL: &str = "https://login.microsoftonline.com/common/oauth2/v2.0/token";
/// Where the calendar API is.
pub const API: &str = "https://graph.microsoft.com/v1.0";

/// Changing events is asked for only when sync is to go both ways.
fn scopes(write: bool) -> &'static str {
    if write {
        "offline_access Calendars.ReadWrite User.Read"
    } else {
        "offline_access Calendars.Read User.Read"
    }
}

/// Whether a sign-in may change events.
pub fn can_write(tokens: &TokenResponse) -> bool {
    let granted = tokens.scope.as_deref().unwrap_or_default();
    granted.split_whitespace().any(|s| s.rsplit('/').next().is_some_and(|s| s.eq_ignore_ascii_case("Calendars.ReadWrite")))
}

pub fn build_auth_url(
    cfg: &OAuthConfig,
    redirect_uri: &str,
    state: &str,
    write: bool,
) -> Result<String, ApiError> {
    let client_id = cfg.outlook_client_id.as_deref().ok_or_else(|| {
        ApiError::bad_request("Outlook OAuth not configured (OUTLOOK_CLIENT_ID missing)")
    })?;

    let mut url = Url::parse(AUTH_URL).unwrap();
    url.query_pairs_mut()
        .append_pair("client_id", client_id)
        .append_pair("redirect_uri", redirect_uri)
        .append_pair("response_type", "code")
        .append_pair("scope", scopes(write))
        .append_pair("response_mode", "query")
        .append_pair("state", state);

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
    scope: &'a str,
}

/// `redirect_uri` must be the same one [`build_auth_url`] sent, or Microsoft
/// rejects the exchange.
pub async fn exchange_code(
    cfg: &OAuthConfig,
    http: &reqwest::Client,
    redirect_uri: &str,
    code: &str,
) -> Result<TokenResponse, ApiError> {
    let client_id = cfg
        .outlook_client_id
        .as_deref()
        .ok_or_else(|| ApiError::internal("Outlook OAuth not configured"))?;
    let client_secret = cfg
        .outlook_client_secret
        .as_deref()
        .ok_or_else(|| ApiError::internal("Outlook OAuth not configured"))?;

    let body = TokenRequest {
        client_id,
        client_secret,
        code,
        grant_type: "authorization_code",
        redirect_uri,
    };

    let resp = http.post(TOKEN_URL).form(&body).send().await.map_err(|e| {
        tracing::error!("Outlook token exchange error: {:?}", e);
        ApiError::internal("Failed to exchange Outlook OAuth code")
    })?;

    if !resp.status().is_success() {
        let text = resp.text().await.unwrap_or_default();
        tracing::error!("Outlook token exchange failed: {}", text);
        return Err(ApiError::bad_request("Outlook OAuth code exchange failed"));
    }

    resp.json::<TokenResponse>().await.map_err(|e| {
        tracing::error!("Outlook token parse error: {:?}", e);
        ApiError::internal("Failed to parse Outlook token response")
    })
}

pub async fn refresh_token(
    cfg: &OAuthConfig,
    http: &reqwest::Client,
    refresh: &str,
    write: bool,
) -> Result<TokenResponse, ApiError> {
    let client_id = cfg
        .outlook_client_id
        .as_deref()
        .ok_or_else(|| ApiError::internal("Outlook OAuth not configured"))?;
    let client_secret = cfg
        .outlook_client_secret
        .as_deref()
        .ok_or_else(|| ApiError::internal("Outlook OAuth not configured"))?;

    let body = RefreshRequest {
        client_id,
        client_secret,
        refresh_token: refresh,
        grant_type: "refresh_token",
        // Asking for more than was granted is refused.
        scope: scopes(write),
    };

    let resp = http.post(TOKEN_URL).form(&body).send().await.map_err(|e| {
        tracing::error!("Outlook token refresh error: {:?}", e);
        ApiError::internal("Failed to refresh Outlook token")
    })?;

    super::oauth::read_refresh("Outlook", resp).await
}

/// Returns (access_token, new_expiry, new_refresh_token).
pub async fn ensure_valid_token(
    cfg: &OAuthConfig,
    http: &reqwest::Client,
    access_token: &str,
    refresh_tok: Option<&str>,
    expires_at: Option<NaiveDateTime>,
    write: bool,
) -> Result<(String, Option<NaiveDateTime>, Option<String>), ApiError> {
    let expired = expires_at
        .map(|exp| exp < Utc::now().naive_utc())
        .unwrap_or(false);

    if !expired {
        return Ok((access_token.to_string(), expires_at, None));
    }

    let refresh = refresh_tok.ok_or_else(|| {
        ApiError::internal("Outlook token expired and no refresh token available")
    })?;

    let tok = refresh_token(cfg, http, refresh, write).await?;
    let new_expiry = tok
        .expires_in
        .map(|secs| Utc::now().naive_utc() + chrono::Duration::seconds(secs));
    Ok((tok.access_token, new_expiry, tok.refresh_token))
}

// ── Events API ────────────────────────────────────────────────────────────────

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
#[allow(dead_code)]
pub struct OutlookDateTimeValue {
    pub date_time: String,
    pub time_zone: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OutlookLocation {
    pub display_name: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OutlookEvent {
    pub id: String,
    pub subject: Option<String>,
    pub body_preview: Option<String>,
    pub location: Option<OutlookLocation>,
    /// Not there for an event that was removed, of which there is only the id.
    pub start: Option<OutlookDateTimeValue>,
    pub end: Option<OutlookDateTimeValue>,
    pub is_all_day: Option<bool>,
    /// `free`, `tentative`, `busy`, `oof`, `workingElsewhere` or `unknown`.
    pub show_as: Option<String>,
    #[serde(rename = "@removed")]
    pub removed: Option<serde_json::Value>,
}

#[derive(Debug, Deserialize)]
struct DeltaResponse {
    value: Vec<OutlookEvent>,
    #[serde(rename = "@odata.nextLink")]
    next_link: Option<String>,
    #[serde(rename = "@odata.deltaLink")]
    delta_link: Option<String>,
}

pub struct Fetched {
    pub events: Vec<OutlookEvent>,
    pub next_link: Option<String>,
    /// The times asked for, when everything was: a pull from a delta link has none.
    pub window: Option<(NaiveDateTime, NaiveDateTime)>,
}

/// Fetch events from Microsoft Graph using delta query for incremental sync.
#[allow(unused_assignments)]
pub async fn fetch_events(
    http: &reqwest::Client,
    api: &str,
    access_token: &str,
    sync_cursor: Option<&str>,
) -> Result<Fetched, ApiError> {
    let now = Utc::now().naive_utc();
    let window = (now - chrono::Duration::days(365), now + chrono::Duration::days(730));
    let initial_url = if let Some(cursor) = sync_cursor {
        cursor.to_string()
    } else {
        let [start, end] = [window.0, window.1].map(|t| t.format("%Y-%m-%dT%H:%M:%SZ").to_string());
        format!(
            "{api}/me/calendarView/delta?startDateTime={start}&endDateTime={end}"
        )
    };

    let mut all_events = Vec::new();
    let mut delta_link = None;
    let mut current_url = initial_url;

    loop {
        let resp = http
            .get(&current_url)
            .bearer_auth(access_token)
            .header("Prefer", "odata.maxpagesize=250")
            .send()
            .await
            .map_err(|e| {
                tracing::error!("Outlook events fetch error: {:?}", e);
                ApiError::internal("Failed to fetch Outlook Calendar events")
            })?;

        // A link that is too old is answered so, and everything has to be read again.
        if resp.status() == reqwest::StatusCode::GONE && sync_cursor.is_some() {
            return Box::pin(fetch_events(http, api, access_token, None)).await;
        }
        if !resp.status().is_success() {
            let text = resp.text().await.unwrap_or_default();
            tracing::error!("Outlook events fetch failed: {}", text);
            return Err(ApiError::internal(
                "Failed to fetch Outlook Calendar events",
            ));
        }

        let body: DeltaResponse = resp.json().await.map_err(|e| {
            tracing::error!("Outlook events parse error: {:?}", e);
            ApiError::internal("Failed to parse Outlook Calendar events")
        })?;

        all_events.extend(body.value);
        delta_link = body.delta_link;

        match body.next_link {
            Some(link) => current_url = link,
            None => break,
        }
    }

    Ok(Fetched {
        events: all_events,
        next_link: delta_link,
        window: sync_cursor.is_none().then_some(window),
    })
}

/// Fetch the authenticated user's email from Microsoft Graph.
pub async fn fetch_user_email(http: &reqwest::Client, access_token: &str) -> Option<String> {
    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct Me {
        mail: Option<String>,
        user_principal_name: Option<String>,
    }

    let resp = http
        .get("https://graph.microsoft.com/v1.0/me")
        .bearer_auth(access_token)
        .send()
        .await
        .ok()?;

    let me: Me = resp.json().await.ok()?;
    me.mail.or(me.user_principal_name)
}

/// Parse an Outlook dateTime string (which may lack a timezone suffix) to NaiveDateTime.
pub fn parse_outlook_dt(odt: &OutlookDateTimeValue) -> Option<NaiveDateTime> {
    // Graph returns "2026-04-01T10:00:00.0000000" style without Z/offset
    odt.date_time
        .trim_end_matches('0')
        .trim_end_matches('.')
        .parse::<chrono::NaiveDateTime>()
        .ok()
        .or_else(|| {
            odt.date_time
                .parse::<chrono::DateTime<Utc>>()
                .ok()
                .map(|d| d.naive_utc())
        })
}

pub fn is_removed(ev: &OutlookEvent) -> bool {
    ev.removed.is_some()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn cfg(client_id: Option<&str>) -> OAuthConfig {
        OAuthConfig {
            google_client_id: None,
            google_client_secret: None,
            google_redirect_uri: None,
            outlook_client_id: client_id.map(str::to_string),
            outlook_client_secret: Some("secret".into()),
            outlook_redirect_uri: None,
            base_url: "http://localhost:8080".into(),
        }
    }

    /// Issue #159: this is the error a deployment that never set
    /// `OUTLOOK_CLIENT_ID` gets, and the frontend has to show it rather than
    /// swallow it — so it stays a 400 with a message naming the missing var.
    #[test]
    fn says_which_variable_is_missing_when_outlook_is_not_configured() {
        let err = build_auth_url(&cfg(None), "https://x.test/cb", "user:nonce", false).unwrap_err();
        assert_eq!(err.status, 400);
        assert!(err.message.contains("OUTLOOK_CLIENT_ID"), "{}", err.message);
    }

    #[test]
    fn carries_the_redirect_uri_and_state_into_the_authorize_url() {
        let url = build_auth_url(&cfg(Some("client-id")), "https://x.test/cb", "user:nonce", false)
            .expect("configured");
        let parsed = Url::parse(&url).unwrap();
        let pairs: Vec<(String, String)> = parsed
            .query_pairs()
            .map(|(k, v)| (k.into_owned(), v.into_owned()))
            .collect();
        let get = |key: &str| {
            pairs
                .iter()
                .find(|(k, _)| k == key)
                .map(|(_, v)| v.as_str())
        };
        assert!(url.starts_with(AUTH_URL));
        assert_eq!(get("client_id"), Some("client-id"));
        assert_eq!(get("redirect_uri"), Some("https://x.test/cb"));
        assert_eq!(get("state"), Some("user:nonce"));
        assert_eq!(get("response_type"), Some("code"));
        assert_eq!(get("scope"), Some("offline_access Calendars.Read User.Read"));
        let both = build_auth_url(&cfg(Some("client-id")), "https://x.test/cb", "s", true).unwrap();
        assert!(both.contains("Calendars.ReadWrite"), "{both}");
    }

    #[test]
    fn what_was_granted_is_read_from_the_answer() {
        let granted = |scope: Option<&str>| {
            can_write(&TokenResponse {
                access_token: String::new(),
                refresh_token: None,
                expires_in: None,
                token_type: String::new(),
                scope: scope.map(str::to_string),
            })
        };
        assert!(granted(Some("https://graph.microsoft.com/Calendars.ReadWrite https://graph.microsoft.com/User.Read")));
        assert!(granted(Some("User.Read Calendars.ReadWrite")));
        assert!(!granted(Some("User.Read Calendars.Read")) && !granted(None));
    }
}
