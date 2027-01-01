use std::sync::Arc;

use actix_web::{delete, get, post, put, web, HttpRequest, HttpResponse};
use chrono::{NaiveDateTime, Utc};
use serde::{Deserialize, Serialize};
use utoipa::{OpenApi, ToSchema};

use super::sender::Push;
use super::store::{self, News, Settings};
use crate::shared::{ApiError, AuthenticatedUser};

const TOKEN_HEADER: &str = "X-Push-Token";

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct QuietHours {
    /// Minutes after midnight, 0 to 1439. Later than `to` when they go over midnight.
    pub from: i32,
    pub to: i32,
}

#[derive(Debug, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct PushSettings {
    pub reminders: bool,
    pub shares: bool,
    pub comments: bool,
    pub requests: bool,
    pub invitations: bool,
    /// Hours in which everything but a reminder waits. Null for none.
    pub quiet_hours: Option<QuietHours>,
    /// The zone the quiet hours are in, e.g. `Europe/Paris`.
    pub timezone: String,
}

impl From<Settings> for PushSettings {
    fn from(s: Settings) -> Self {
        PushSettings {
            reminders: s.reminders,
            shares: s.shares,
            comments: s.comments,
            requests: s.requests,
            invitations: s.invitations,
            quiet_hours: s.quiet_from.zip(s.quiet_to).map(|(from, to)| QuietHours { from, to }),
            timezone: s.timezone,
        }
    }
}

#[derive(Debug, Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct PushDevice {
    pub id: String,
    /// `web`, `apns` or `fcm`.
    pub kind: String,
    pub name: String,
    pub created_at: NaiveDateTime,
}

#[derive(Debug, Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct PushInfo {
    /// What a browser passes as `applicationServerKey` when it subscribes.
    pub public_key: String,
    /// Whether this server can reach the phone apps (`apns` and `fcm` devices).
    pub phones: bool,
    pub settings: PushSettings,
    pub devices: Vec<PushDevice>,
}

#[derive(Debug, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct AddDeviceRequest {
    /// `web`, or with `phones`, `apns` or `fcm`.
    pub kind: String,
    /// The browser's push endpoint, or the phone's push token.
    pub address: String,
    /// For a phone, the app's bundle id or package name.
    pub app: Option<String>,
    /// What the user will know the device by.
    pub name: String,
}

#[derive(Debug, Serialize, ToSchema)]
pub struct AddDeviceResponse {
    pub id: String,
    /// What the device sends as `X-Push-Token` to fetch its messages. Shown once.
    pub token: String,
}

#[derive(Debug, Deserialize, ToSchema)]
pub struct MoveDeviceRequest {
    pub address: String,
}

#[derive(Debug, Serialize, ToSchema)]
pub struct PushMessage {
    /// Messages with one tag are one notification; the later replaces the earlier.
    pub tag: String,
    pub title: String,
    pub body: String,
    /// Where in the web app it leads.
    pub path: String,
}

#[derive(Debug, Serialize, ToSchema)]
pub struct PushMessages {
    pub messages: Vec<PushMessage>,
}

/// The caller's notification settings and devices
#[utoipa::path(get, path = "/api/v1/push", responses((status = 200, description = "OK", body = PushInfo)), security(("bearer_auth" = [])), tag = "push")]
#[get("")]
pub async fn get_push(push: web::Data<Arc<Push>>, user: AuthenticatedUser) -> Result<web::Json<PushInfo>, ApiError> {
    let (settings, devices) =
        push.db(|c| Ok((store::settings(c, &user.user_id)?, store::devices(c, &user.user_id)?)))?;
    Ok(web::Json(PushInfo {
        public_key: push.vapid.public_key.clone(),
        phones: push.has_relay(),
        settings: settings.into(),
        devices: devices
            .into_iter()
            .map(|d| PushDevice { id: d.id, kind: d.kind, name: d.name, created_at: d.created_at })
            .collect(),
    }))
}

/// Choose what is pushed, and when nothing is
#[utoipa::path(
    put, path = "/api/v1/push/settings", request_body = PushSettings,
    responses((status = 200, description = "OK", body = PushSettings), (status = 400, description = "Unknown time zone, or hours out of range")),
    security(("bearer_auth" = [])), tag = "push"
)]
#[put("/settings")]
pub async fn put_settings(
    push: web::Data<Arc<Push>>,
    user: AuthenticatedUser,
    body: web::Json<PushSettings>,
) -> Result<web::Json<PushSettings>, ApiError> {
    if body.timezone.parse::<chrono_tz::Tz>().is_err() {
        return Err(ApiError::bad_request(format!("Unknown time zone: {}", body.timezone)));
    }
    if let Some(q) = &body.quiet_hours {
        if !(0..1440).contains(&q.from) || !(0..1440).contains(&q.to) || q.from == q.to {
            return Err(ApiError::bad_request("Quiet hours need two different times of day"));
        }
    }
    let settings = Settings {
        user_id: user.user_id.clone(),
        reminders: body.reminders,
        shares: body.shares,
        comments: body.comments,
        requests: body.requests,
        invitations: body.invitations,
        quiet_from: body.quiet_hours.as_ref().map(|q| q.from),
        quiet_to: body.quiet_hours.as_ref().map(|q| q.to),
        timezone: body.timezone.clone(),
    };
    push.db(|c| store::save_settings(c, &settings))?;
    Ok(web::Json(settings.into()))
}

/// Send this device's notifications to the caller
#[utoipa::path(
    post, path = "/api/v1/push/devices", request_body = AddDeviceRequest,
    responses((status = 201, description = "Added", body = AddDeviceResponse), (status = 400, description = "Not a device this server can notify")),
    security(("bearer_auth" = [])), tag = "push"
)]
#[post("/devices")]
pub async fn add_device(
    push: web::Data<Arc<Push>>,
    user: AuthenticatedUser,
    body: web::Json<AddDeviceRequest>,
) -> Result<HttpResponse, ApiError> {
    check_address(&push, &body.kind, &body.address)?;
    let app = match (body.kind.as_str(), body.app.as_deref()) {
        ("web", _) => None,
        (_, Some(app)) if is_app_id(app) => Some(app),
        _ => return Err(ApiError::bad_request("Which app is it?")),
    };
    let name: String = body.name.trim().chars().take(80).collect();
    let name = if name.is_empty() { "Unnamed device".to_string() } else { name };
    let (id, token) = push.db(|c| store::add_device(c, &user.user_id, &body.kind, &body.address, app, &name))?;
    Ok(HttpResponse::Created().json(AddDeviceResponse { id, token }))
}

pub(super) fn check_address(push: &Push, kind: &str, address: &str) -> Result<(), ApiError> {
    match kind {
        "web" if address.len() > 2048 || push.endpoint(address).is_none() => {
            Err(ApiError::bad_request("This browser’s push service is not one this server knows"))
        }
        "web" => Ok(()),
        "apns" | "fcm" if !push.has_relay() => Err(ApiError::bad_request("This server can only notify browsers")),
        "apns" | "fcm" if is_phone_token(address) => Ok(()),
        _ => Err(ApiError::bad_request("Not a device that can be notified")),
    }
}

/// As the relay has it (`push-relay/src/main.rs`).
fn is_phone_token(token: &str) -> bool {
    (16..=4096).contains(&token.len())
        && token.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b':' | b'_' | b'-'))
}

fn is_app_id(app: &str) -> bool {
    (3..=128).contains(&app.len()) && app.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-'))
}

/// Stop notifying a device
#[utoipa::path(
    delete, path = "/api/v1/push/devices/{id}", params(("id" = String, Path, description = "Device ID")),
    responses((status = 204, description = "Removed"), (status = 404, description = "No such device")), security(("bearer_auth" = [])), tag = "push"
)]
#[delete("/devices/{id}")]
pub async fn remove_device(
    push: web::Data<Arc<Push>>,
    user: AuthenticatedUser,
    id: web::Path<String>,
) -> Result<HttpResponse, ApiError> {
    if !push.db(|c| store::remove_device(c, &user.user_id, &id))? {
        return Err(ApiError::not_found("Device not found"));
    }
    Ok(HttpResponse::NoContent().finish())
}

/// Send a test message to all of the caller's devices
#[utoipa::path(post, path = "/api/v1/push/test", responses((status = 204, description = "Queued")), security(("bearer_auth" = [])), tag = "push")]
#[post("/test")]
pub async fn send_test(push: web::Data<Arc<Push>>, user: AuthenticatedUser) -> Result<HttpResponse, ApiError> {
    let news = News {
        tag: "test".into(),
        title: "Notifications are working".into(),
        body: "This is what a Neutrino notification looks like.".into(),
        path: "/settings?tab=notifications".into(),
    };
    // Whatever the settings say: someone is looking for it right now.
    push.db(|c| store::insert(c, &user.user_id, &news, Utc::now().naive_utc(), None))?;
    Ok(HttpResponse::NoContent().finish())
}

fn token(req: &HttpRequest) -> Result<&str, ApiError> {
    req.headers()
        .get(TOKEN_HEADER)
        .and_then(|v| v.to_str().ok())
        .ok_or_else(|| ApiError::unauthorized("No push token"))
}

/// The messages a device hasn't fetched yet
///
/// What a device calls when it is woken by a push, which says nothing but that there is something
/// here. Each message is returned once.
#[utoipa::path(
    post, path = "/api/v1/push/fetch",
    params(("X-Push-Token" = String, Header, description = "The token the device was given")),
    responses((status = 200, description = "OK", body = PushMessages), (status = 401, description = "The device was removed")), tag = "push"
)]
#[post("/fetch")]
pub async fn fetch_messages(push: web::Data<Arc<Push>>, req: HttpRequest) -> Result<web::Json<PushMessages>, ApiError> {
    let messages = push.db(|c| {
        let device = store::device_by_token(c, token(&req)?)?;
        store::fetch(c, &device)
    })?;
    Ok(web::Json(PushMessages {
        messages: messages
            .into_iter()
            .map(|m| PushMessage { tag: m.tag, title: m.title, body: m.body, path: m.path })
            .collect(),
    }))
}

/// Tell the server a device's address has changed
#[utoipa::path(
    post, path = "/api/v1/push/move", request_body = MoveDeviceRequest,
    params(("X-Push-Token" = String, Header, description = "The token the device was given")),
    responses((status = 204, description = "Moved"), (status = 401, description = "The device was removed")), tag = "push"
)]
#[post("/move")]
pub async fn move_device(
    push: web::Data<Arc<Push>>,
    req: HttpRequest,
    body: web::Json<MoveDeviceRequest>,
) -> Result<HttpResponse, ApiError> {
    push.db(|c| {
        let device = store::device_by_token(c, token(&req)?)?;
        check_address(&push, &device.kind, &body.address)?;
        store::move_device(c, &device, &body.address)
    })?;
    Ok(HttpResponse::NoContent().finish())
}

pub fn configure(cfg: &mut web::ServiceConfig) {
    cfg.service(
        web::scope("/push")
            .service(get_push)
            .service(put_settings)
            .service(add_device)
            .service(remove_device)
            .service(send_test)
            .service(fetch_messages)
            .service(move_device),
    );
}

#[derive(OpenApi)]
#[openapi(
    paths(get_push, put_settings, add_device, remove_device, send_test, fetch_messages, move_device),
    components(schemas(
        PushInfo, PushSettings, QuietHours, PushDevice, AddDeviceRequest, AddDeviceResponse, MoveDeviceRequest,
        PushMessages, PushMessage
    )),
    tags((
        name = "push",
        description = "Notifications that arrive with the app closed. A push has no content; the device it wakes fetches its messages from here with a token of its own, so the push service never sees them."
    ))
)]
pub struct PushApiDoc;
