use crate::photos::people::service::{PeopleService, Saved};
use crate::shared::{ApiError, AuthenticatedUser};
use actix_web::http::header;
use actix_web::{web, HttpRequest, HttpResponse};
use serde::{Deserialize, Serialize};
use std::sync::Arc;
use utoipa::{IntoParams, OpenApi, ToSchema};

/// Enough for well over 100,000 faces.
const MAX_BYTES: usize = 64 * 1024 * 1024;

pub struct PeopleApiState {
    pub service: Arc<PeopleService>,
}

/// Who is in the caller's photos, as the sealed document their device saved.
///
/// Answers ciphertext. `x-version` is what the next save must name, and `x-wrapped-key` /
/// `x-key-version` are the document's key, sealed to the caller's own key of that version. An
/// unchanged document answers 304 to its `ETag`.
#[utoipa::path(
    get,
    path = "/api/v1/photos/people/document",
    responses(
        (status = 200, description = "The sealed document", content_type = "application/octet-stream"),
        (status = 304, description = "Unchanged"),
        (status = 404, description = "Nothing saved yet"),
    ),
    security(("bearer_auth" = [])),
    tag = "people"
)]
pub async fn get_people(
    state: web::Data<PeopleApiState>,
    user: AuthenticatedUser,
    req: HttpRequest,
) -> Result<HttpResponse, ApiError> {
    let record = state
        .service
        .find(&user.user_id)?
        .ok_or_else(|| ApiError::not_found("No people saved yet"))?;
    // Two accounts used in one browser are both at version 3 sooner or later.
    let etag = format!("\"{}-{}\"", user.user_id, record.version);
    let unchanged = req
        .headers()
        .get(header::IF_NONE_MATCH)
        .and_then(|v| v.to_str().ok())
        .is_some_and(|v| v.trim_start_matches("W/") == etag);
    let mut res = if unchanged { HttpResponse::NotModified() } else { HttpResponse::Ok() };
    res.insert_header((header::ETAG, etag))
        .insert_header((header::CACHE_CONTROL, "private, no-cache"))
        .insert_header(("x-version", record.version.to_string()))
        .insert_header(("x-key-version", record.key_version.to_string()))
        .insert_header(("x-wrapped-key", record.wrapped_key.clone()));
    if unchanged {
        return Ok(res.finish());
    }
    Ok(res
        .content_type("application/octet-stream")
        .body(state.service.read(&record)?))
}

#[derive(Debug, Deserialize, IntoParams)]
#[serde(rename_all = "camelCase")]
pub struct SavePeopleQuery {
    /// The version this document was made from, or 0 if there was none.
    pub base_version: i32,
}

#[derive(Debug, Serialize, ToSchema)]
pub struct SavePeopleResponse {
    pub version: i32,
}

/// Save the document. The body is the ciphertext, and its key goes in `x-wrapped-key` and
/// `x-key-version`.
///
/// 409 when another device has saved since `baseVersion`: read that one, combine the two, and save
/// again.
#[utoipa::path(
    put,
    path = "/api/v1/photos/people/document",
    params(SavePeopleQuery),
    request_body(content = Vec<u8>, content_type = "application/octet-stream"),
    responses(
        (status = 200, description = "Saved", body = SavePeopleResponse),
        (status = 400, description = "Nothing to save, or no key"),
        (status = 409, description = "Another device saved first"),
    ),
    security(("bearer_auth" = [])),
    tag = "people"
)]
pub async fn save_people(
    state: web::Data<PeopleApiState>,
    user: AuthenticatedUser,
    query: web::Query<SavePeopleQuery>,
    req: HttpRequest,
    body: web::Bytes,
) -> Result<web::Json<SavePeopleResponse>, ApiError> {
    let key = |name: &str| req.headers().get(name).and_then(|v| v.to_str().ok());
    let wrapped_key = key("x-wrapped-key").ok_or_else(|| ApiError::bad_request("x-wrapped-key is missing"))?;
    let key_version: i32 = key("x-key-version")
        .and_then(|v| v.parse().ok())
        .ok_or_else(|| ApiError::bad_request("x-key-version is missing"))?;
    match state
        .service
        .save(&user.user_id, query.base_version, wrapped_key, key_version, &body)?
    {
        Saved::Stored { version } => Ok(web::Json(SavePeopleResponse { version })),
        Saved::Conflict => Err(ApiError::new(
            409,
            "PEOPLE_CHANGED",
            "Another device has saved since. Read its version and try again.",
        )),
    }
}

pub fn configure_people(cfg: &mut web::ServiceConfig) {
    cfg.service(
        web::resource("/photos/people/document")
            .app_data(web::PayloadConfig::new(MAX_BYTES))
            .route(web::get().to(get_people))
            .route(web::put().to(save_people)),
    );
}

#[derive(OpenApi)]
#[openapi(
    paths(get_people, save_people),
    components(schemas(SavePeopleResponse)),
    tags((
        name = "people",
        description = "The people in somebody's photos. Faces are found, grouped and named on the user's device, and stored here as one document only they can open."
    )),
    security(("bearer_auth" = []))
)]
pub struct PeopleApiDoc;
