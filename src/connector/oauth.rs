//! What an app reads and calls to get connected, before it has a token: the two metadata
//! documents, registration, and the token endpoint. Plain OAuth 2.1 with PKCE.

use std::sync::Arc;

use actix_web::http::header::{CACHE_CONTROL, WWW_AUTHENTICATE};
use actix_web::{get, post, web, HttpResponse};
use chrono::Utc;
use serde::Deserialize;
use serde_json::{json, Value};

use super::service::{app_at, ConnectorService, Refused, ACCESS_SECONDS, CLIENT_ID, PERMISSIONS};

type Service = web::Data<Arc<ConnectorService>>;

fn scopes() -> Vec<&'static str> {
    PERMISSIONS.iter().map(|p| p.as_str()).collect()
}

fn resource_metadata(service: &ConnectorService) -> HttpResponse {
    HttpResponse::Ok().json(json!({
        "resource": service.resource(),
        "resource_name": "Neutrino",
        "authorization_servers": [service.public_url()],
        "scopes_supported": scopes(),
        "bearer_methods_supported": ["header"],
    }))
}

#[get("/.well-known/oauth-protected-resource/mcp")]
async fn protected_resource(service: Service) -> HttpResponse {
    resource_metadata(&service)
}

#[get("/.well-known/oauth-protected-resource")]
async fn protected_resource_root(service: Service) -> HttpResponse {
    resource_metadata(&service)
}

#[get("/.well-known/oauth-authorization-server")]
async fn authorization_server(service: Service) -> HttpResponse {
    let at = |path: &str| format!("{}{path}", service.public_url());
    HttpResponse::Ok().json(json!({
        "issuer": service.public_url(),
        "authorization_endpoint": at("/connect"),
        "token_endpoint": at("/mcp/token"),
        "registration_endpoint": at("/mcp/register"),
        "revocation_endpoint": at("/mcp/revoke"),
        "scopes_supported": scopes(),
        "response_types_supported": ["code"],
        "response_modes_supported": ["query"],
        "grant_types_supported": ["authorization_code", "refresh_token"],
        "token_endpoint_auth_methods_supported": ["none"],
        "revocation_endpoint_auth_methods_supported": ["none"],
        "code_challenge_methods_supported": ["S256"],
        "authorization_response_iss_parameter_supported": true,
    }))
}

fn refuse(error: &str, why: &str) -> HttpResponse {
    HttpResponse::BadRequest()
        .insert_header((CACHE_CONTROL, "no-store"))
        .json(json!({ "error": error, "error_description": why }))
}

/// Registration keeps nothing: it says which client id to use, if the app is one of ours.
#[post("/register")]
async fn register(body: web::Json<Value>) -> HttpResponse {
    let uris: Vec<&str> = body["redirect_uris"].as_array().into_iter().flatten().filter_map(Value::as_str).collect();
    if uris.is_empty() || !uris.iter().all(|uri| app_at(uri).is_some()) {
        return refuse("invalid_redirect_uri", "Only Claude, and apps on the same computer, can be connected");
    }
    HttpResponse::Created().insert_header((CACHE_CONTROL, "no-store")).json(json!({
        "client_id": CLIENT_ID,
        "client_name": body["client_name"].as_str().unwrap_or("Connected app"),
        "redirect_uris": uris,
        "grant_types": ["authorization_code", "refresh_token"],
        "response_types": ["code"],
        "token_endpoint_auth_method": "none",
    }))
}

#[derive(Deserialize)]
struct TokenForm {
    grant_type: String,
    client_id: Option<String>,
    code: Option<String>,
    redirect_uri: Option<String>,
    code_verifier: Option<String>,
    refresh_token: Option<String>,
    resource: Option<String>,
}

#[post("/token")]
async fn token(service: Service, form: web::Form<TokenForm>) -> HttpResponse {
    let form = form.into_inner();
    if form.client_id.as_deref().is_some_and(|id| id != CLIENT_ID) {
        return refuse("invalid_client", "Unknown client");
    }
    let now = Utc::now().naive_utc();
    let resource = form.resource.as_deref();
    let made = match (form.grant_type.as_str(), form.code, form.redirect_uri, form.code_verifier, form.refresh_token) {
        ("authorization_code", Some(code), Some(uri), Some(verifier), _) => {
            service.exchange(&code, &uri, &verifier, resource, now)
        }
        ("refresh_token", _, _, _, Some(refresh)) => service.renew(&refresh, resource, now),
        ("authorization_code" | "refresh_token", ..) => Err(Refused::InvalidRequest("Something is missing")),
        _ => return refuse("unsupported_grant_type", "Use authorization_code or refresh_token"),
    };
    match made {
        Ok(tokens) => HttpResponse::Ok().insert_header((CACHE_CONTROL, "no-store")).json(json!({
            "access_token": tokens.access,
            "token_type": "Bearer",
            "expires_in": ACCESS_SECONDS,
            "refresh_token": tokens.refresh,
            "scope": tokens.scope,
        })),
        Err(Refused::InvalidGrant(why)) => refuse("invalid_grant", why),
        Err(Refused::InvalidRequest(why)) => refuse("invalid_request", why),
        // Not a refusal: an app that takes it for one would drop a good connection.
        Err(Refused::Unavailable) => HttpResponse::ServiceUnavailable().json(json!({ "error": "temporarily_unavailable" })),
    }
}

#[derive(Deserialize)]
struct RevokeForm {
    token: String,
}

#[post("/revoke")]
async fn revoke(service: Service, form: web::Form<RevokeForm>) -> HttpResponse {
    match service.hand_back(&form.token, Utc::now().naive_utc()) {
        Ok(()) => HttpResponse::Ok().finish(),
        Err(_) => HttpResponse::ServiceUnavailable().finish(),
    }
}

/// The answer that makes an app start connecting: a `401` naming the metadata.
pub fn sign_in_first(service: &ConnectorService, had_token: bool) -> HttpResponse {
    let error = if had_token { "error=\"invalid_token\", " } else { "" };
    let metadata = format!("{}/.well-known/oauth-protected-resource/mcp", service.public_url());
    HttpResponse::Unauthorized()
        .insert_header((
            WWW_AUTHENTICATE,
            format!("Bearer {error}resource_metadata=\"{metadata}\", scope=\"{}\"", scopes().join(" ")),
        ))
        .json(json!({ "error": "invalid_token", "error_description": "Connect to Neutrino first" }))
}

/// Registered at the root, ahead of the static web app.
pub fn configure(cfg: &mut web::ServiceConfig) {
    cfg.service(protected_resource)
        .service(protected_resource_root)
        .service(authorization_server)
        .service(
            web::scope("/mcp")
                .app_data(web::PayloadConfig::new(super::mcp::MAX_BODY))
                .app_data(web::JsonConfig::default().limit(16 * 1024))
                .app_data(web::FormConfig::default().limit(16 * 1024))
                .service(register)
                .service(token)
                .service(revoke)
                .default_service(web::to(super::mcp::handle)),
        );
}
