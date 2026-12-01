use crate::links::{
    dto::{AliasesResponse, BacklinksResponse, FileAliasItem, FileLinkItem, UpdateLinksRequest},
    service::LinksService,
};
use crate::shared::{ApiError, AuthenticatedUser};
use actix_web::{get, patch, web};
use std::sync::Arc;
use utoipa::OpenApi;

pub struct LinksApiState {
    pub links_service: Arc<LinksService>,
}

/// List the files that link to this one.
///
/// The inbound half of the wiki-link graph — what a document's "linked mentions" panel shows.
/// Requires read access to the target file.
#[utoipa::path(
    get,
    path = "/api/v1/links/{file_id}/backlinks",
    params(
        ("file_id" = String, Path, description = "File ID")
    ),
    responses(
        (status = 200, description = "Files that link to this file", body = BacklinksResponse),
        (status = 403, description = "Access denied"),
        (status = 404, description = "Not found"),
    ),
    security(("bearer_auth" = [])),
    tag = "links"
)]
#[get("/links/{file_id}/backlinks")]
pub async fn get_backlinks(
    state: web::Data<LinksApiState>,
    user: AuthenticatedUser,
    path: web::Path<String>,
) -> Result<web::Json<BacklinksResponse>, ApiError> {
    let file_id = path.into_inner();
    let result = state.links_service.get_backlinks(&user, &file_id).await?;
    Ok(web::Json(result))
}

/// List the aliases of the caller's files.
///
/// A note's front-matter `aliases:` (issue #257), as each note last declared them through
/// `PATCH /links/{file_id}`. A client resolves and suggests `[[Alias]]` links from this the way it
/// does file names.
#[utoipa::path(
    get,
    path = "/api/v1/links/aliases",
    responses(
        (status = 200, description = "Every alias of the caller's files", body = AliasesResponse),
    ),
    security(("bearer_auth" = [])),
    tag = "links"
)]
#[get("/links/aliases")]
pub async fn list_aliases(
    state: web::Data<LinksApiState>,
    user: AuthenticatedUser,
) -> Result<web::Json<AliasesResponse>, ApiError> {
    Ok(web::Json(state.links_service.list_aliases(&user).await?))
}

/// Replace the set of outbound links a file declares.
///
/// The client extracts wiki-link titles from the file's plaintext and sends them here; titles
/// are resolved case-insensitively against the caller's own files, and ones that do not resolve
/// are dropped silently rather than erroring — first against file names, then against the aliases
/// files declare. `aliases`, when present, replaces this file's own aliases (issue #257).
/// `linkedIds` and `linkedRanges` are reserved and return 400 for now.
#[utoipa::path(
    patch,
    path = "/api/v1/links/{file_id}",
    params(
        ("file_id" = String, Path, description = "File ID")
    ),
    request_body = UpdateLinksRequest,
    responses(
        (status = 200, description = "Links updated; response is the file's current backlinks", body = BacklinksResponse),
        (status = 400, description = "linkedIds/linkedRanges are not supported yet"),
        (status = 403, description = "Access denied"),
        (status = 404, description = "Not found"),
    ),
    security(("bearer_auth" = [])),
    tag = "links"
)]
#[patch("/links/{file_id}")]
pub async fn update_links(
    state: web::Data<LinksApiState>,
    user: AuthenticatedUser,
    path: web::Path<String>,
    body: web::Json<UpdateLinksRequest>,
) -> Result<web::Json<BacklinksResponse>, ApiError> {
    let file_id = path.into_inner();
    let result = state
        .links_service
        .update_links(&user, &file_id, body.into_inner())
        .await?;
    Ok(web::Json(result))
}

pub fn configure(cfg: &mut web::ServiceConfig) {
    cfg.service(list_aliases).service(get_backlinks).service(update_links);
}

#[derive(OpenApi)]
#[openapi(
    paths(list_aliases, get_backlinks, update_links),
    components(schemas(UpdateLinksRequest, BacklinksResponse, FileLinkItem, AliasesResponse, FileAliasItem,)),
    tags((
        name = "links",
        description = "A wiki-link graph across Drive files, independent of file type. Clients extract link titles from a file's content and declare them here; the server resolves each title case-insensitively against the caller's own readable files and keeps the resulting edges, which the backlinks endpoint reads in reverse. Unresolvable titles are dropped rather than rejected."
    )),
    security(("bearer_auth" = []))
)]
pub struct LinksApiDoc;
