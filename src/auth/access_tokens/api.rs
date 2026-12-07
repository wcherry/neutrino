use std::sync::Arc;

use actix_web::{delete, get, post, web, HttpResponse};
use utoipa::OpenApi;

use super::dto::{
    AccessTokenResponse, ActivityQuery, AuditEventResponse, CreateAccessTokenRequest,
    CreatedAccessTokenResponse, ListAccessTokensResponse, ListAuditEventsResponse,
    ListPatRoutesResponse, PatRouteResponse, UnkeyedFilesForTokenResponse,
};
use super::routes::PAT_ROUTES;
use super::scopes::Scope;
use super::service::AccessTokensService;
use super::principal::key_subject;
use super::scopes::{Permission, ScopeSet};
use crate::drive::sharing::repository::SharingRepository;
use crate::shared::{ApiError, AuthenticatedUser, DbPool};

/// Files per page of `unkeyed-files`.
const UNKEYED_PAGE: i64 = 200;

/// List the caller's access tokens.
///
/// Revoked tokens are not listed; expired ones are, marked `expired`. The tokens themselves are
/// never returned here.
#[utoipa::path(
    get,
    path = "/api/v1/auth/access-tokens",
    responses((status = 200, description = "The caller's access tokens", body = ListAccessTokensResponse)),
    security(("bearer_auth" = [])),
    tag = "access-tokens"
)]
#[get("/access-tokens")]
pub async fn list_access_tokens(
    service: web::Data<Arc<AccessTokensService>>,
    user: AuthenticatedUser,
) -> Result<web::Json<ListAccessTokensResponse>, ApiError> {
    let access_tokens = service.list(&user)?;
    Ok(web::Json(ListAccessTokensResponse { access_tokens }))
}

/// Create an access token for an agent or script.
///
/// The response carries the token in the clear; it is shown once and can't be read again. Only a
/// signed-in session can create one: a token can never create another.
#[utoipa::path(
    post,
    path = "/api/v1/auth/access-tokens",
    request_body = CreateAccessTokenRequest,
    responses(
        (status = 201, description = "Created; the only time the token is returned", body = CreatedAccessTokenResponse),
        (status = 400, description = "No name, bad scopes, a resource that isn't the caller's, or a Drive content scope without an agent key"),
    ),
    security(("bearer_auth" = [])),
    tag = "access-tokens"
)]
#[post("/access-tokens")]
pub async fn create_access_token(
    service: web::Data<Arc<AccessTokensService>>,
    user: AuthenticatedUser,
    body: web::Json<CreateAccessTokenRequest>,
) -> Result<HttpResponse, ApiError> {
    let created = service.create(&user, body.into_inner())?;
    Ok(HttpResponse::Created().json(created))
}

/// Revoke an access token. It stops working at once, and file keys sealed to its agent key are
/// deleted.
#[utoipa::path(
    delete,
    path = "/api/v1/auth/access-tokens/{id}",
    params(("id" = String, Path, description = "Access token id")),
    responses(
        (status = 204, description = "Revoked"),
        (status = 404, description = "No such access token"),
    ),
    security(("bearer_auth" = [])),
    tag = "access-tokens"
)]
#[delete("/access-tokens/{id}")]
pub async fn revoke_access_token(
    service: web::Data<Arc<AccessTokensService>>,
    user: AuthenticatedUser,
    path: web::Path<String>,
) -> Result<HttpResponse, ApiError> {
    service.revoke(&user, &path.into_inner())?;
    Ok(HttpResponse::NoContent().finish())
}

/// What one of the caller's access tokens did, newest first, fifty at a time.
#[utoipa::path(
    get,
    path = "/api/v1/auth/access-tokens/{id}/activity",
    params(("id" = String, Path, description = "Access token id"), ActivityQuery),
    responses(
        (status = 200, description = "A page of audit events", body = ListAuditEventsResponse),
        (status = 404, description = "No such access token"),
    ),
    security(("bearer_auth" = [])),
    tag = "access-tokens"
)]
#[get("/access-tokens/{id}/activity")]
pub async fn access_token_activity(
    service: web::Data<Arc<AccessTokensService>>,
    user: AuthenticatedUser,
    path: web::Path<String>,
    query: web::Query<ActivityQuery>,
) -> Result<web::Json<ListAuditEventsResponse>, ApiError> {
    Ok(web::Json(service.activity(&user, &path.into_inner(), query.before.as_deref())?))
}

/// Encrypted files the token's agent key can't open yet.
///
/// Lists files under the token's `drive:read` folders with no key sealed to `pat:{id}`. The
/// owner's client opens each DEK and seals it to `publicKey` with `POST /drive/files/{id}/key/share`
/// (`recipientId` = `keySubject`), then asks again while `hasMore`. This is how files that were
/// there before the token, moved in, or added by a client that didn't seal to the agent become
/// readable to it.
#[utoipa::path(
    get,
    path = "/api/v1/auth/access-tokens/{id}/unkeyed-files",
    params(("id" = String, Path, description = "Access token id")),
    responses(
        (status = 200, description = "A page of files to seal to the agent key", body = UnkeyedFilesForTokenResponse),
        (status = 404, description = "No such access token, or it has no agent key"),
    ),
    security(("bearer_auth" = [])),
    tag = "access-tokens"
)]
#[get("/access-tokens/{id}/unkeyed-files")]
pub async fn access_token_unkeyed_files(
    service: web::Data<Arc<AccessTokensService>>,
    pool: web::Data<DbPool>,
    user: AuthenticatedUser,
    path: web::Path<String>,
) -> Result<web::Json<UnkeyedFilesForTokenResponse>, ApiError> {
    let record = service.find_own(&user.user_id, &path.into_inner())?;
    let public_key = record
        .agent_public_key
        .clone()
        .ok_or_else(|| ApiError::not_found("This access token has no agent key"))?;
    let roots = ScopeSet::from_json(&record.scopes)
        .map(|s| s.drive_roots(Permission::DriveRead))
        .unwrap_or_default();
    let subject = key_subject(&record.id);
    let folders = crate::drive::token_scope::subtree(&pool, &roots)?;
    let file_ids = if folders.is_empty() {
        Vec::new()
    } else {
        SharingRepository::new(pool.get_ref().clone()).unkeyed_files(&folders, &subject, UNKEYED_PAGE)?
    };
    Ok(web::Json(UnkeyedFilesForTokenResponse {
        has_more: file_ids.len() as i64 >= UNKEYED_PAGE,
        key_subject: subject,
        public_key,
        file_ids,
    }))
}

/// Every endpoint an access token can call, and the permission each needs. Everything else
/// refuses tokens.
#[utoipa::path(
    get,
    path = "/api/v1/auth/access-tokens/routes",
    responses((status = 200, description = "The endpoints open to access tokens", body = ListPatRoutesResponse)),
    security(("bearer_auth" = [])),
    tag = "access-tokens"
)]
#[get("/access-tokens/routes")]
pub async fn list_pat_routes(_user: AuthenticatedUser) -> web::Json<ListPatRoutesResponse> {
    web::Json(ListPatRoutesResponse {
        routes: PAT_ROUTES
            .iter()
            .map(|r| PatRouteResponse {
                method: r.method.to_string(),
                path: r.path.to_string(),
                permission: r.permission.as_str().to_string(),
            })
            .collect(),
    })
}

/// Registered inside the `/auth` scope (`auth::api::configure`).
pub fn configure(cfg: &mut web::ServiceConfig) {
    // `routes` before `{id}`-shaped paths, which it would otherwise be read as.
    cfg.service(list_pat_routes)
        .service(list_access_tokens)
        .service(create_access_token)
        .service(revoke_access_token)
        .service(access_token_activity)
        .service(access_token_unkeyed_files);
}

#[derive(OpenApi)]
#[openapi(
    paths(list_access_tokens, create_access_token, revoke_access_token, access_token_activity, list_pat_routes, access_token_unkeyed_files),
    components(schemas(
        AccessTokenResponse,
        ListAccessTokensResponse,
        CreateAccessTokenRequest,
        CreatedAccessTokenResponse,
        AuditEventResponse,
        ListAuditEventsResponse,
        UnkeyedFilesForTokenResponse,
        PatRouteResponse,
        ListPatRoutesResponse,
        Scope,
    )),
    tags((
        name = "access-tokens",
        description = "Personal access tokens: scoped, resource-bound access for agents and scripts. A token is sent as `Authorization: Bearer ntp_…` (or as the password on /dav) and works only on endpoints that list the `pat_auth` scheme, within its scopes. Design: agent_docs/personal-access-tokens.md."
    )),
    security(("bearer_auth" = [])),
    modifiers(&SecurityAddon)
)]
pub struct AccessTokensApiDoc;

/// `pat_auth`: what an endpoint open to access tokens lists beside `bearer_auth`, with the
/// permission it needs as the scope.
struct SecurityAddon;
impl utoipa::Modify for SecurityAddon {
    fn modify(&self, openapi: &mut utoipa::openapi::OpenApi) {
        use utoipa::openapi::security::{HttpAuthScheme, HttpBuilder, SecurityScheme};
        let components = openapi.components.get_or_insert_with(Default::default);
        components.add_security_scheme(
            "bearer_auth",
            SecurityScheme::Http(HttpBuilder::new().scheme(HttpAuthScheme::Bearer).bearer_format("JWT").build()),
        );
        components.add_security_scheme(
            "pat_auth",
            SecurityScheme::Http(
                HttpBuilder::new()
                    .scheme(HttpAuthScheme::Bearer)
                    .bearer_format("ntp_ personal access token")
                    .description(Some(
                        "A personal access token (`ntp_…`) from Settings → Access tokens. Accepted only by \
                         endpoints that list this scheme, and only within the token's scopes; the scope \
                         shown is the permission the endpoint needs.",
                    ))
                    .build(),
            ),
        );
    }
}
