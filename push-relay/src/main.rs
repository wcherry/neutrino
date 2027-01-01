//! Passes "you have something new" from any Neutrino server to the published phone apps.
//! See README.md.

mod limit;
mod providers;

use std::time::Instant;

use actix_web::{get, post, web, App, HttpRequest, HttpResponse, HttpServer};
use jsonwebtoken::EncodingKey;
use limit::Limit;
use providers::{Apns, Fcm, Outcome};
use serde::Deserialize;

const PER_DEVICE: u32 = 20;
const PER_CALLER: u32 = 600;

struct Relay {
    client: reqwest::Client,
    apns: Option<Apns>,
    fcm: Option<Fcm>,
    devices: Limit,
    callers: Limit,
    ip_header: Option<String>,
}

#[derive(Deserialize)]
struct Push {
    platform: String,
    app: String,
    token: String,
}

impl Relay {
    fn new(apns: Option<Apns>, fcm: Option<Fcm>, ip_header: Option<String>) -> Relay {
        Relay {
            client: providers::client(),
            apns,
            fcm,
            devices: Limit::new(PER_DEVICE),
            callers: Limit::new(PER_CALLER),
            ip_header,
        }
    }

    fn caller(&self, req: &HttpRequest) -> String {
        self.ip_header
            .as_ref()
            .and_then(|h| req.headers().get(h.as_str())?.to_str().ok())
            // A proxy adds the address it saw to the end of what it was given.
            .and_then(|v| v.rsplit(',').next())
            .map(|v| v.trim().to_string())
            .unwrap_or_else(|| req.peer_addr().map(|a| a.ip().to_string()).unwrap_or_default())
    }
}

/// The token goes into a URL, so only what tokens are made of is let through.
fn is_token(token: &str) -> bool {
    (16..=4096).contains(&token.len()) && token.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b':' | b'_' | b'-'))
}

#[post("/v1/push")]
async fn push(relay: web::Data<Relay>, req: HttpRequest, body: web::Json<Push>) -> HttpResponse {
    let now = Instant::now();
    if !relay.callers.allow(&relay.caller(&req), now) {
        return HttpResponse::TooManyRequests().finish();
    }
    if !is_token(&body.token) {
        return HttpResponse::BadRequest().body("Not a device token");
    }
    let outcome = match (body.platform.as_str(), &relay.apns, &relay.fcm) {
        ("apns", Some(apns), _) if apns.topics.contains(&body.app) && body.token.bytes().all(|b| b.is_ascii_hexdigit()) => {
            if !relay.devices.allow(&body.token, now) {
                return HttpResponse::TooManyRequests().finish();
            }
            apns.send(&relay.client, &body.app, &body.token).await
        }
        ("fcm", _, Some(fcm)) => {
            if !relay.devices.allow(&body.token, now) {
                return HttpResponse::TooManyRequests().finish();
            }
            fcm.send(&relay.client, &body.token).await
        }
        _ => return HttpResponse::BadRequest().body("Not an app this relay serves"),
    };
    match outcome {
        Outcome::Sent => HttpResponse::Accepted().finish(),
        Outcome::Gone => HttpResponse::Gone().finish(),
        Outcome::Failed => HttpResponse::BadGateway().finish(),
    }
}

#[get("/health")]
async fn health() -> HttpResponse {
    HttpResponse::Ok().body("ok")
}

fn env(name: &str) -> Option<String> {
    std::env::var(name).ok().map(|v| v.trim().to_string()).filter(|v| !v.is_empty())
}

fn needed(name: &str) -> Result<String, String> {
    env(name).ok_or_else(|| format!("{name} is not set"))
}

fn apns_from_env() -> Result<Option<Apns>, String> {
    let Some(file) = env("APNS_KEY_FILE") else { return Ok(None) };
    let pem = std::fs::read(&file).map_err(|e| format!("APNS_KEY_FILE: {e}"))?;
    let topics: Vec<String> =
        needed("APNS_TOPICS")?.split(',').map(|t| t.trim().to_string()).filter(|t| !t.is_empty()).collect();
    let host = if env("APNS_SANDBOX").as_deref() == Some("1") { "api.sandbox.push.apple.com" } else { "api.push.apple.com" };
    Ok(Some(Apns::new(
        format!("https://{host}"),
        EncodingKey::from_ec_pem(&pem).map_err(|e| format!("APNS_KEY_FILE: {e}"))?,
        needed("APNS_KEY_ID")?,
        needed("APNS_TEAM_ID")?,
        topics,
    )))
}

fn fcm_from_env() -> Result<Option<Fcm>, String> {
    let Some(file) = env("FCM_KEY_FILE") else { return Ok(None) };
    let json = std::fs::read(&file).map_err(|e| format!("FCM_KEY_FILE: {e}"))?;
    let account = serde_json::from_slice(&json).map_err(|e| format!("FCM_KEY_FILE: {e}"))?;
    Fcm::new("https://fcm.googleapis.com".into(), account).map(Some)
}

#[actix_web::main]
async fn main() -> std::io::Result<()> {
    tracing_subscriber::fmt()
        .with_env_filter(tracing_subscriber::EnvFilter::try_from_default_env().unwrap_or_else(|_| "info".into()))
        .init();
    let (apns, fcm) = apns_from_env().and_then(|a| Ok((a, fcm_from_env()?))).map_err(std::io::Error::other)?;
    if apns.is_none() && fcm.is_none() {
        return Err(std::io::Error::other("Set APNS_KEY_FILE, FCM_KEY_FILE or both"));
    }
    let port = env("PORT").and_then(|p| p.parse().ok()).unwrap_or(8090);
    tracing::info!(apple = apns.is_some(), google = fcm.is_some(), port, "push relay");
    let relay = web::Data::new(Relay::new(apns, fcm, env("CLIENT_IP_HEADER")));
    HttpServer::new(move || App::new().app_data(relay.clone()).app_data(web::JsonConfig::default().limit(8192)).service(push).service(health))
        .bind(("0.0.0.0", port))?
        .run()
        .await
}

#[cfg(test)]
mod tests {
    use std::sync::{Arc, Mutex};

    use actix_web::http::StatusCode;
    use actix_web::test::{call_service, init_service, TestRequest};
    use base64::Engine;
    use serde_json::{json, Value};

    use super::*;
    use crate::providers::ServiceAccount;

    type Seen = Arc<Mutex<Vec<(String, Option<String>, Value)>>>;

    /// Stands in for Apple and Google. A device whose token starts with `dead` is gone.
    async fn world() -> (String, Seen) {
        let seen: Seen = Default::default();
        let keep = seen.clone();
        let server = HttpServer::new(move || {
            let seen = keep.clone();
            App::new().default_service(web::to(move |req: HttpRequest, body: web::Bytes| {
                let auth = req.headers().get("authorization").map(|v| v.to_str().unwrap().to_string());
                let path = req.path().to_string();
                let json: Value = serde_json::from_slice(&body).unwrap_or_default();
                seen.lock().unwrap().push((path.clone(), auth, json.clone()));
                async move {
                    if path == "/token" {
                        HttpResponse::Ok().json(json!({ "access_token": "g", "expires_in": 3600 }))
                    } else if path.contains("/dead") {
                        HttpResponse::BadRequest().json(json!({ "reason": "BadDeviceToken" }))
                    } else if json["message"]["token"].as_str().is_some_and(|t| t.starts_with("dead")) {
                        HttpResponse::NotFound().json(json!({ "error": { "details": [{ "errorCode": "UNREGISTERED" }] } }))
                    } else if path.contains("/bad0") {
                        HttpResponse::ServiceUnavailable().finish()
                    } else {
                        HttpResponse::Ok().json(json!({}))
                    }
                }
            }))
        })
        .workers(1)
        .bind("127.0.0.1:0")
        .unwrap();
        let base = format!("http://{}", server.addrs()[0]);
        actix_web::rt::spawn(server.run());
        (base, seen)
    }

    /// Made on the spot, so that no private key is kept in the repository.
    fn rsa_key() -> String {
        let made = std::process::Command::new("openssl").args(["genrsa", "2048"]).output().expect("openssl");
        String::from_utf8(made.stdout).unwrap()
    }

    fn relay(base: &str) -> web::Data<Relay> {
        let ec = ring::signature::EcdsaKeyPair::generate_pkcs8(
            &ring::signature::ECDSA_P256_SHA256_FIXED_SIGNING,
            &ring::rand::SystemRandom::new(),
        )
        .unwrap();
        let apns = Apns::new(
            base.into(), EncodingKey::from_ec_der(ec.as_ref()), "KEY".into(), "TEAM".into(), vec!["com.neutrino.calendar".into()],
        );
        let fcm = Fcm::new(base.into(), ServiceAccount {
            project_id: "p".into(),
            client_email: "x@y".into(),
            private_key: rsa_key(),
            token_uri: format!("{base}/token"),
        })
        .unwrap();
        web::Data::new(Relay::new(Some(apns), Some(fcm), Some("X-Real-IP".into())))
    }

    #[actix_web::test]
    async fn each_platform_is_told_the_same_thing_and_nothing_more() {
        let (base, seen) = world().await;
        let app = init_service(App::new().app_data(relay(&base)).service(push)).await;
        let good = "ab12".repeat(16);
        let send = |platform: &str, id: &str, token: &str| {
            TestRequest::post().uri("/v1/push").set_json(json!({ "platform": platform, "app": id, "token": token })).to_request()
        };
        let calendar = "com.neutrino.calendar";
        let status = |r: actix_web::dev::ServiceResponse| r.status();
        assert_eq!(status(call_service(&app, send("apns", calendar, &good)).await), StatusCode::ACCEPTED);
        assert_eq!(status(call_service(&app, send("fcm", calendar, "abc:DEF_123-4567890")).await), StatusCode::ACCEPTED);
        assert_eq!(status(call_service(&app, send("fcm", calendar, "abc:DEF_123-4567890")).await), StatusCode::ACCEPTED);
        {
            let seen = seen.lock().unwrap();
            let paths: Vec<&str> = seen.iter().map(|s| s.0.as_str()).collect();
            // One sign-in with Google for two pushes.
            assert_eq!(paths, [&format!("/3/device/{good}"), "/token", "/v1/projects/p/messages:send", "/v1/projects/p/messages:send"]);
            assert_eq!(seen[0].2["aps"]["mutable-content"], 1);
            assert_eq!(seen[2].1.as_deref(), Some("Bearer g"));
            assert!(seen[2].2["message"].get("notification").is_none());
            let jwt = seen[0].1.as_ref().unwrap().strip_prefix("Bearer ").unwrap().to_string();
            let claims = base64::engine::general_purpose::URL_SAFE_NO_PAD.decode(jwt.split('.').nth(1).unwrap()).unwrap();
            assert_eq!(serde_json::from_slice::<Value>(&claims).unwrap()["iss"], "TEAM");
        }
        let dead = "dead".repeat(16);
        assert_eq!(status(call_service(&app, send("apns", calendar, &dead)).await), StatusCode::GONE);
        assert_eq!(status(call_service(&app, send("fcm", calendar, &dead)).await), StatusCode::GONE);
        assert_eq!(status(call_service(&app, send("apns", calendar, &"bad0".repeat(16))).await), StatusCode::BAD_GATEWAY);
        for (platform, id, token) in [
            ("apns", "com.someone.else", good.as_str()),
            ("apns", calendar, "../../3/device/aaaaaaaaaaaa"),
            ("apns", calendar, "not-hexadecimal-at-all"),
            ("wns", calendar, good.as_str()),
            ("fcm", calendar, "short"),
        ] {
            assert_eq!(status(call_service(&app, send(platform, id, token)).await), StatusCode::BAD_REQUEST, "{platform} {id} {token}");
        }
    }

    #[actix_web::test]
    async fn one_device_and_one_caller_can_only_be_so_busy() {
        let (base, _) = world().await;
        let app = init_service(App::new().app_data(relay(&base)).service(push)).await;
        let send = |ip: &str, token: String| {
            TestRequest::post()
                .uri("/v1/push")
                .insert_header(("X-Real-IP", ip.to_string()))
                .set_json(json!({ "platform": "apns", "app": "com.neutrino.calendar", "token": token }))
                .to_request()
        };
        for _ in 0..PER_DEVICE {
            assert_eq!(call_service(&app, send("1.1.1.1", "ab".repeat(32))).await.status(), StatusCode::ACCEPTED);
        }
        assert_eq!(call_service(&app, send("2.2.2.2", "ab".repeat(32))).await.status(), StatusCode::TOO_MANY_REQUESTS);
        for n in PER_DEVICE..PER_CALLER {
            assert!(call_service(&app, send("1.1.1.1", format!("{n:032x}"))).await.status().is_success());
        }
        assert_eq!(call_service(&app, send("1.1.1.1", "cd".repeat(32))).await.status(), StatusCode::TOO_MANY_REQUESTS);
        assert_eq!(call_service(&app, send("3.3.3.3", "cd".repeat(32))).await.status(), StatusCode::ACCEPTED);
    }
}
