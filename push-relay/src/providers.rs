//! Apple's and Google's push services.

use std::time::{Duration, SystemTime, UNIX_EPOCH};

use jsonwebtoken::{Algorithm, EncodingKey, Header};
use serde::Deserialize;
use serde_json::json;
use tokio::sync::Mutex;

#[derive(Debug, PartialEq)]
pub enum Outcome {
    Sent,
    /// The app isn't on that device any more.
    Gone,
    Failed,
}

fn now() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default().as_secs()
}

/// A signed token, made again when it is getting old.
#[derive(Default)]
struct Cached(Mutex<Option<(String, u64)>>);

pub struct Apns {
    pub base: String,
    pub key: EncodingKey,
    pub key_id: String,
    pub team_id: String,
    pub topics: Vec<String>,
    cached: Cached,
}

impl Apns {
    pub fn new(base: String, key: EncodingKey, key_id: String, team_id: String, topics: Vec<String>) -> Apns {
        Apns { base, key, key_id, team_id, topics, cached: Cached::default() }
    }

    /// Apple refuses a token over an hour old, and one made too often.
    async fn token(&self) -> Result<String, String> {
        let mut cached = self.cached.0.lock().await;
        if let Some((token, until)) = &*cached {
            if now() < *until {
                return Ok(token.clone());
            }
        }
        let header = Header { kid: Some(self.key_id.clone()), ..Header::new(Algorithm::ES256) };
        let token = jsonwebtoken::encode(&header, &json!({ "iss": self.team_id, "iat": now() }), &self.key)
            .map_err(|e| format!("the APNs key can't sign: {e}"))?;
        *cached = Some((token.clone(), now() + 45 * 60));
        Ok(token)
    }

    pub async fn send(&self, client: &reqwest::Client, app: &str, device: &str) -> Outcome {
        let token = match self.token().await {
            Ok(token) => token,
            Err(e) => {
                tracing::error!("{e}");
                return Outcome::Failed;
            }
        };
        let sent = client
            .post(format!("{}/3/device/{device}", self.base))
            .bearer_auth(token)
            .header("apns-topic", app)
            .header("apns-push-type", "alert")
            .header("apns-priority", "10")
            .header("apns-expiration", now() + 24 * 60 * 60)
            .header("apns-collapse-id", "news")
            .json(&json!({ "aps": {
                // The app's extension puts the real text here, fetched from the app's own server.
                "alert": { "title": "Neutrino", "body": "You have something new." },
                "mutable-content": 1,
                "sound": "default",
            }}))
            .send()
            .await;
        let answer = match sent {
            Ok(answer) => answer,
            Err(e) => {
                // Its URL has the device's token in it.
                tracing::warn!("APNs: {}", e.without_url());
                return Outcome::Failed;
            }
        };
        let status = answer.status().as_u16();
        if status == 200 {
            return Outcome::Sent;
        }
        #[derive(Deserialize)]
        struct Refusal {
            reason: String,
        }
        let reason = answer.json::<Refusal>().await.map(|r| r.reason).unwrap_or_default();
        if status == 410 || reason == "BadDeviceToken" || reason == "DeviceTokenNotForTopic" {
            return Outcome::Gone;
        }
        tracing::warn!(status, reason, "APNs refused");
        Outcome::Failed
    }
}

/// The parts of a Google service account's key file that are used.
#[derive(Deserialize)]
pub struct ServiceAccount {
    pub project_id: String,
    pub client_email: String,
    pub private_key: String,
    pub token_uri: String,
}

pub struct Fcm {
    pub base: String,
    account: ServiceAccount,
    key: EncodingKey,
    cached: Cached,
}

impl Fcm {
    pub fn new(base: String, account: ServiceAccount) -> Result<Fcm, String> {
        let key = EncodingKey::from_rsa_pem(account.private_key.as_bytes()).map_err(|e| format!("FCM_KEY_FILE: {e}"))?;
        Ok(Fcm { base, account, key, cached: Cached::default() })
    }

    async fn token(&self, client: &reqwest::Client) -> Result<String, String> {
        let mut cached = self.cached.0.lock().await;
        if let Some((token, until)) = &*cached {
            if now() < *until {
                return Ok(token.clone());
            }
        }
        let claims = json!({
            "iss": self.account.client_email,
            "scope": "https://www.googleapis.com/auth/firebase.messaging",
            "aud": self.account.token_uri,
            "iat": now(),
            "exp": now() + 60 * 60,
        });
        let assertion = jsonwebtoken::encode(&Header::new(Algorithm::RS256), &claims, &self.key).map_err(|e| e.to_string())?;
        #[derive(Deserialize)]
        struct Granted {
            access_token: String,
            expires_in: u64,
        }
        let granted: Granted = client
            .post(&self.account.token_uri)
            .form(&[("grant_type", "urn:ietf:params:oauth:grant-type:jwt-bearer"), ("assertion", &assertion)])
            .send()
            .await
            .and_then(|r| r.error_for_status())
            .map_err(|e| format!("Google would not sign in: {e}"))?
            .json()
            .await
            .map_err(|e| format!("Google would not sign in: {e}"))?;
        *cached = Some((granted.access_token.clone(), now() + granted.expires_in.saturating_sub(300)));
        Ok(granted.access_token)
    }

    pub async fn send(&self, client: &reqwest::Client, device: &str) -> Outcome {
        let token = match self.token(client).await {
            Ok(token) => token,
            Err(e) => {
                tracing::error!("{e}");
                return Outcome::Failed;
            }
        };
        let sent = client
            .post(format!("{}/v1/projects/{}/messages:send", self.base, self.account.project_id))
            .bearer_auth(token)
            .json(&json!({ "message": {
                "token": device,
                // Data and no text: the app is woken and makes the notification itself.
                "data": { "type": "news" },
                "android": { "priority": "HIGH", "ttl": "86400s", "collapse_key": "news" },
            }}))
            .send()
            .await;
        let answer = match sent {
            Ok(answer) => answer,
            Err(e) => {
                tracing::warn!("FCM: {}", e.without_url());
                return Outcome::Failed;
            }
        };
        let status = answer.status().as_u16();
        if status == 200 {
            return Outcome::Sent;
        }
        // 404 is also a wrong project, so the error's own name decides.
        let body = answer.text().await.unwrap_or_default();
        if body.contains("UNREGISTERED") || body.contains("SENDER_ID_MISMATCH") {
            return Outcome::Gone;
        }
        if status == 401 {
            *self.cached.0.lock().await = None;
        }
        tracing::warn!(status, "FCM refused");
        Outcome::Failed
    }
}

pub fn client() -> reqwest::Client {
    reqwest::Client::builder()
        .timeout(Duration::from_secs(10))
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .expect("an HTTP client")
}
