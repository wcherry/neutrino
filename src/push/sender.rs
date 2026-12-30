//! Tells devices there is something to fetch.
//!
//! Like the invitations' engine it works from the rows, so what the server was about to send when
//! it was stopped is sent when it starts, and several messages at once are one push.

use std::sync::Arc;

use chrono::{Duration, NaiveDateTime, Utc};
use diesel::prelude::*;
use futures_util::StreamExt;

use super::store::{self, Category, Device, News};
use super::vapid::Vapid;
use crate::shared::{ApiError, DbPool};

const PERIOD: std::time::Duration = std::time::Duration::from_secs(3);
const TIMEOUT: std::time::Duration = std::time::Duration::from_secs(10);
/// A push service keeps a push for a device that is off this long.
const TTL_SECS: u32 = 24 * 60 * 60;
/// Devices told in one round, and at once.
const PER_ROUND: i64 = 200;
const AT_ONCE: usize = 16;
/// After this many failures in a row, the device waits for the next message.
const MAX_ATTEMPTS: i32 = 6;

/// The push services of the browsers there are. An endpoint is an address the server is asked to
/// send requests to, so it can't be just any.
const SERVICES: [&str; 5] = [
    "fcm.googleapis.com",
    "push.services.mozilla.com",
    "push.apple.com",
    "notify.windows.com",
    "push.api.chromium.org",
];

pub struct Push {
    pool: DbPool,
    client: reqwest::Client,
    pub vapid: Vapid,
    /// Extra hosts (`PUSH_ENDPOINT_HOSTS`), for a browser with a push service of its own.
    more_hosts: Vec<String>,
    /// The app publisher's relay (`PUSH_RELAY_URL`), which holds the keys Apple and Google ask for.
    relay: Option<url::Url>,
    #[cfg(test)]
    pub plain_http: bool,
}

enum Outcome {
    Told,
    /// The device unsubscribed, or was wiped.
    Gone,
    Later,
}

impl Push {
    pub fn new(pool: DbPool, public_url: &str) -> Result<Push, ApiError> {
        let vapid = {
            let mut conn = pool.get().map_err(|e| ApiError::internal(format!("DB pool: {e}")))?;
            Vapid::load(&mut conn, public_url)?
        };
        let client = reqwest::Client::builder()
            .timeout(TIMEOUT)
            // A redirect could lead anywhere.
            .redirect(reqwest::redirect::Policy::none())
            .build()
            .map_err(|e| ApiError::internal(format!("HTTP client: {e}")))?;
        let more_hosts = std::env::var("PUSH_ENDPOINT_HOSTS")
            .unwrap_or_default()
            .split(',')
            .map(|h| h.trim().to_ascii_lowercase())
            .filter(|h| !h.is_empty())
            .collect();
        let relay = match std::env::var("PUSH_RELAY_URL").ok().filter(|v| !v.trim().is_empty()) {
            Some(base) => Some(relay_url(&base)?),
            None => None,
        };
        Ok(Push {
            pool,
            client,
            vapid,
            more_hosts,
            relay,
            #[cfg(test)]
            plain_http: false,
        })
    }

    #[cfg(test)]
    pub fn allow_host(&mut self, host: &str) {
        self.more_hosts.push(host.to_string());
        self.plain_http = true;
    }

    #[cfg(test)]
    pub fn use_relay(&mut self, base: &str) {
        self.relay = Some(relay_url(base).unwrap());
    }

    /// Whether the phone apps can be reached.
    pub fn has_relay(&self) -> bool {
        self.relay.is_some()
    }

    pub fn db<T>(&self, f: impl FnOnce(&mut SqliteConnection) -> Result<T, ApiError>) -> Result<T, ApiError> {
        let mut conn = self.pool.get().map_err(|e| ApiError::internal(format!("DB pool: {e}")))?;
        let conn: &mut SqliteConnection = &mut conn;
        conn.immediate_transaction(f)
    }

    /// The endpoint, if it is on a push service this server knows.
    pub fn endpoint(&self, address: &str) -> Option<url::Url> {
        let url = url::Url::parse(address).ok()?;
        let https = url.scheme() == "https" && url.port().is_none();
        #[cfg(test)]
        let https = https || self.plain_http;
        let host = url.host_str()?.to_ascii_lowercase();
        let known = SERVICES
            .into_iter()
            .chain(self.more_hosts.iter().map(String::as_str))
            .any(|s| host == s || host.strip_suffix(s).is_some_and(|rest| rest.ends_with('.')));
        (https && known && url.username().is_empty() && url.password().is_none()).then_some(url)
    }

    /// Queue a message. A failure is logged: a push is never why something else fails.
    pub fn queue(&self, user_id: &str, category: Category, news: &News) {
        if let Err(e) = self.db(|c| store::queue(c, user_id, category, news, Utc::now().naive_utc())) {
            tracing::warn!(error = ?e, "push: a message was not queued");
        }
    }

    pub async fn run(self: Arc<Self>) {
        let mut tick = tokio::time::interval(PERIOD);
        tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        loop {
            tick.tick().await;
            if let Err(e) = self.round(Utc::now().naive_utc()).await {
                tracing::error!(error = ?e, "push: a round failed");
            }
        }
    }

    async fn blocking<T: Send + 'static>(
        self: &Arc<Self>,
        f: impl FnOnce(&mut SqliteConnection) -> Result<T, ApiError> + Send + 'static,
    ) -> Result<T, ApiError> {
        let push = self.clone();
        tokio::task::spawn_blocking(move || push.db(f))
            .await
            .map_err(|e| ApiError::internal(format!("push: {e}")))?
    }

    pub async fn round(self: &Arc<Self>, now: NaiveDateTime) -> Result<(), ApiError> {
        let due = self
            .blocking(move |c| {
                store::tidy(c, now)?;
                store::to_tell(c, now, PER_ROUND)
            })
            .await?;
        futures_util::stream::iter(due)
            .for_each_concurrent(AT_ONCE, |(device, seq)| async move {
                let outcome = self.send(&device).await;
                let result = self
                    .blocking(move |c| match outcome {
                        Outcome::Told => store::told(c, &device.id, seq),
                        Outcome::Gone => store::forget(c, &device.id),
                        // Its messages are still there to fetch; the next one tries again.
                        Outcome::Later if device.attempts + 1 >= MAX_ATTEMPTS => store::told(c, &device.id, seq),
                        Outcome::Later => {
                            let wait = Duration::seconds(15 << (2 * device.attempts.clamp(0, 6)));
                            store::try_later(c, &device.id, device.attempts + 1, now + wait)
                        }
                    })
                    .await;
                if let Err(e) = result {
                    tracing::error!(error = ?e, "push: a result was not recorded");
                }
            })
            .await;
        Ok(())
    }

    async fn send(&self, device: &Device) -> Outcome {
        if device.kind == "web" {
            self.send_to_browser(device).await
        } else {
            self.send_to_relay(device).await
        }
    }

    /// The relay is told which app on which device, and nothing about who or why.
    async fn send_to_relay(&self, device: &Device) -> Outcome {
        // Kept while there is no relay: the setting may come back.
        let Some(relay) = &self.relay else { return Outcome::Later };
        let sent = self
            .client
            .post(relay.clone())
            .json(&serde_json::json!({ "platform": device.kind, "app": device.app, "token": device.address }))
            .send()
            .await;
        // Only 410 means the app is gone. A 404 is a wrong address for the relay.
        outcome(device, sent, &[410])
    }

    async fn send_to_browser(&self, device: &Device) -> Outcome {
        // The address is as good as a password for bothering someone, so it is never logged.
        let Some(endpoint) = self.endpoint(&device.address) else {
            return Outcome::Gone;
        };
        let authorization = match self.vapid.authorization(&endpoint, Utc::now().timestamp()) {
            Ok(value) => value,
            Err(e) => {
                tracing::error!(error = ?e, "push: could not sign");
                return Outcome::Later;
            }
        };
        let sent = self
            .client
            .post(endpoint)
            .header("Authorization", authorization)
            .header("TTL", TTL_SECS)
            .header("Urgency", "high")
            // A device that was off gets one push, not one for each message.
            .header("Topic", "news")
            .header("Content-Length", 0)
            .send()
            .await;
        outcome(device, sent, &[404, 410])
    }
}

fn outcome(device: &Device, sent: Result<reqwest::Response, reqwest::Error>, gone: &[u16]) -> Outcome {
    match sent {
        Ok(r) if r.status().is_success() => Outcome::Told,
        Ok(r) if gone.contains(&r.status().as_u16()) => Outcome::Gone,
        Ok(r) => {
            tracing::warn!(status = r.status().as_u16(), device = %device.id, "push: refused");
            Outcome::Later
        }
        Err(e) => {
            tracing::warn!(error = %e.without_url(), device = %device.id, "push: not sent");
            Outcome::Later
        }
    }
}

fn relay_url(base: &str) -> Result<url::Url, ApiError> {
    url::Url::parse(&format!("{}/v1/push", base.trim().trim_end_matches('/')))
        .ok()
        .filter(|u| matches!(u.scheme(), "https" | "http"))
        .ok_or_else(|| ApiError::internal("PUSH_RELAY_URL is not a web address"))
}
