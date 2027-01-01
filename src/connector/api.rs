use std::sync::Arc;

use actix_web::{delete, get, post, web, HttpResponse};
use chrono::Utc;
use utoipa::OpenApi;

use super::dto::{
    ApproveConnectionRequest, ApproveConnectionResponse, ConnectionRequestQuery, ConnectionRequestResponse,
    ConnectionResponse, ListConnectionsResponse,
};
use super::service::ConnectorService;
use crate::auth::access_tokens::dto::{ActivityQuery, ListAuditEventsResponse};
use crate::shared::{ApiError, AuthenticatedUser};

type Service = web::Data<Arc<ConnectorService>>;

/// Who is asking to be connected, for the `/connect` page to show.
#[utoipa::path(
    get,
    path = "/api/v1/auth/connections/request",
    params(ConnectionRequestQuery),
    responses(
        (status = 200, description = "The app asking", body = ConnectionRequestResponse),
        (status = 400, description = "Not an app that can be connected; don't send the browser anywhere"),
    ),
    security(("bearer_auth" = [])),
    tag = "connections"
)]
#[get("/connections/request")]
pub async fn connection_request(
    service: Service,
    _user: AuthenticatedUser,
    query: web::Query<ConnectionRequestQuery>,
) -> Result<web::Json<ConnectionRequestResponse>, ApiError> {
    let app = service.app(&query.client_id, &query.redirect_uri)?;
    Ok(web::Json(ConnectionRequestResponse {
        app_name: app.name().to_string(),
        issuer: service.public_url().to_string(),
    }))
}

/// Connect an app with the access ticked on the `/connect` page.
///
/// Only a signed-in person can: a token can't connect anything.
#[utoipa::path(
    post,
    path = "/api/v1/auth/connections",
    request_body = ApproveConnectionRequest,
    responses(
        (status = 200, description = "Approved; send the browser to `redirectTo`", body = ApproveConnectionResponse),
        (status = 400, description = "Not an app that can be connected, or access it can't be given"),
    ),
    security(("bearer_auth" = [])),
    tag = "connections"
)]
#[post("/connections")]
pub async fn approve_connection(
    service: Service,
    user: AuthenticatedUser,
    body: web::Json<ApproveConnectionRequest>,
) -> Result<web::Json<ApproveConnectionResponse>, ApiError> {
    let redirect_to = service.approve(&user, body.into_inner(), Utc::now().naive_utc())?;
    Ok(web::Json(ApproveConnectionResponse { redirect_to }))
}

/// List the apps connected to the caller's account.
#[utoipa::path(
    get,
    path = "/api/v1/auth/connections",
    responses((status = 200, description = "The connected apps, newest first", body = ListConnectionsResponse)),
    security(("bearer_auth" = [])),
    tag = "connections"
)]
#[get("/connections")]
pub async fn list_connections(
    service: Service,
    user: AuthenticatedUser,
) -> Result<web::Json<ListConnectionsResponse>, ApiError> {
    let connections = service.list(&user, Utc::now().naive_utc())?;
    Ok(web::Json(ListConnectionsResponse { connections }))
}

/// Disconnect an app. Its next request is refused.
#[utoipa::path(
    delete,
    path = "/api/v1/auth/connections/{id}",
    params(("id" = String, Path, description = "Connection id")),
    responses(
        (status = 204, description = "Disconnected"),
        (status = 404, description = "No such connected app"),
    ),
    security(("bearer_auth" = [])),
    tag = "connections"
)]
#[delete("/connections/{id}")]
pub async fn disconnect(
    service: Service,
    user: AuthenticatedUser,
    path: web::Path<String>,
) -> Result<HttpResponse, ApiError> {
    service.disconnect(&user, &path, Utc::now().naive_utc())?;
    Ok(HttpResponse::NoContent().finish())
}

/// What a connected app did, newest first, fifty at a time.
#[utoipa::path(
    get,
    path = "/api/v1/auth/connections/{id}/activity",
    params(("id" = String, Path, description = "Connection id"), ActivityQuery),
    responses(
        (status = 200, description = "A page of the tools it used", body = ListAuditEventsResponse),
        (status = 404, description = "No such connected app"),
    ),
    security(("bearer_auth" = [])),
    tag = "connections"
)]
#[get("/connections/{id}/activity")]
pub async fn connection_activity(
    service: Service,
    user: AuthenticatedUser,
    path: web::Path<String>,
    query: web::Query<ActivityQuery>,
) -> Result<web::Json<ListAuditEventsResponse>, ApiError> {
    Ok(web::Json(service.activity(&user, &path, query.before.as_deref())?))
}

/// Registered inside the `/auth` scope (`auth::api::configure`).
pub fn configure(cfg: &mut web::ServiceConfig) {
    cfg.service(connection_request)
        .service(approve_connection)
        .service(list_connections)
        .service(connection_activity)
        .service(disconnect);
}

#[derive(OpenApi)]
#[openapi(
    paths(connection_request, approve_connection, list_connections, disconnect, connection_activity),
    components(schemas(
        ConnectionRequestResponse,
        ApproveConnectionRequest,
        ApproveConnectionResponse,
        ConnectionResponse,
        ListConnectionsResponse,
    )),
    tags((
        name = "connections",
        description = "Apps such as Claude that the account holder connected. They use the server's MCP endpoint, `/mcp`, and nothing under `/api/v1`. Design: agent_docs/claude-connector.md."
    )),
    security(("bearer_auth" = []))
)]
pub struct ConnectionsApiDoc;
