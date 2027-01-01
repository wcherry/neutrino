use actix_web::{get, post, web, HttpRequest, HttpResponse};
use chrono::{NaiveDateTime, Utc};
use diesel::prelude::*;
use serde::{Deserialize, Serialize};
use utoipa::{OpenApi, ToSchema};

use super::message::open_token;
use super::store::{self, EventSummary, Invitation, Reply};
use crate::schema::event_invitations;
use crate::shared::{ApiError, AuthenticatedUser, DbPool};

pub struct InvitationsApiState {
    pub pool: DbPool,
    /// Signs the links in email.
    pub secret: String,
}

impl InvitationsApiState {
    fn transaction<T>(&self, f: impl FnOnce(&mut SqliteConnection) -> Result<T, ApiError>) -> Result<T, ApiError> {
        let mut conn = self.pool.get().map_err(|e| {
            tracing::error!("DB pool error: {:?}", e);
            ApiError::internal("Database error")
        })?;
        let conn: &mut SqliteConnection = &mut conn;
        conn.immediate_transaction(f)
    }
}

/// An invitation as its guest sees it.
#[derive(Debug, Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct InvitationResponse {
    pub id: String,
    pub organizer_name: String,
    pub organizer_email: String,
    /// The address that was invited.
    pub email: String,
    pub reply: Reply,
    /// The event in the guest's own calendar, once they said yes or maybe.
    pub event_id: Option<String>,
    pub event: EventSummary,
}

#[derive(Debug, Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct ListInvitationsResponse {
    pub invitations: Vec<InvitationResponse>,
}

#[derive(Debug, Deserialize, ToSchema)]
pub struct ReplyRequest {
    /// `accepted`, `declined` or `tentative`.
    pub reply: Reply,
}

fn describe(c: &mut SqliteConnection, i: Invitation) -> Result<Option<(InvitationResponse, bool)>, ApiError> {
    let Some(series) = store::open_event(c, &i)? else { return Ok(None) };
    let Some((organizer_name, organizer_email)) = store::person(c, &i.organizer_id)? else {
        return Ok(None);
    };
    let over = store::is_over(&series.master, Utc::now().naive_utc());
    Ok(Some((
        InvitationResponse {
            organizer_name,
            organizer_email,
            reply: i.reply(),
            event_id: i.guest_event_id,
            event: store::summary(&series.master),
            id: i.id,
            email: i.email,
        },
        over,
    )))
}

/// List the caller's invitations to events still to come, soonest first, answered ones included.
#[utoipa::path(
    get,
    path = "/api/v1/calendar/invitations",
    responses((status = 200, description = "Invitations", body = ListInvitationsResponse)),
    security(("bearer_auth" = [])),
    tag = "invitations"
)]
#[get("/invitations")]
pub async fn list_invitations(
    state: web::Data<InvitationsApiState>,
    user: AuthenticatedUser,
) -> Result<web::Json<ListInvitationsResponse>, ApiError> {
    let mut invitations = state.transaction(|c| {
        let rows: Vec<Invitation> = event_invitations::table
            .filter(event_invitations::user_id.eq(&user.user_id))
            .filter(event_invitations::withdrawn_at.is_null())
            .filter(event_invitations::sent_hash.is_not_null())
            .order(event_invitations::created_at.desc())
            .limit(500)
            .select(Invitation::as_select())
            .load(c)?;
        let mut out = vec![];
        for i in rows {
            if let Some((i, false)) = describe(c, i)? {
                out.push(i);
            }
        }
        Ok(out)
    })?;
    invitations.sort_by(|a, b| a.event.start_time.cmp(&b.event.start_time));
    Ok(web::Json(ListInvitationsResponse { invitations }))
}

/// Answer an invitation, or change the answer. Yes and maybe put the event in the caller's default
/// calendar; no takes it out.
#[utoipa::path(
    post,
    path = "/api/v1/calendar/invitations/{id}/reply",
    params(("id" = String, Path, description = "Invitation ID")),
    request_body = ReplyRequest,
    responses(
        (status = 200, description = "The invitation, answered", body = InvitationResponse),
        (status = 404, description = "Not found"),
        (status = 410, description = "The event was cancelled"),
    ),
    security(("bearer_auth" = [])),
    tag = "invitations"
)]
#[post("/invitations/{id}/reply")]
pub async fn reply_to_invitation(
    state: web::Data<InvitationsApiState>,
    user: AuthenticatedUser,
    path: web::Path<String>,
    body: web::Json<ReplyRequest>,
) -> Result<web::Json<InvitationResponse>, ApiError> {
    let id = path.into_inner();
    state
        .transaction(|c| {
            store::find(c, &id)?
                .filter(|i| i.user_id.as_deref() == Some(&user.user_id))
                .ok_or_else(|| ApiError::not_found("Invitation not found"))?;
            answer(c, &id, body.reply)
        })
        .map(web::Json)
}

fn answer(c: &mut SqliteConnection, id: &str, reply: Reply) -> Result<InvitationResponse, ApiError> {
    let now: NaiveDateTime = Utc::now().naive_utc();
    store::reply(c, id, reply, now)?;
    let i = store::find(c, id)?.ok_or_else(|| ApiError::not_found("Invitation not found"))?;
    describe(c, i)?.map(|(i, _)| i).ok_or_else(|| ApiError::not_found("Invitation not found"))
}

// ── By the link in an email ──────────────────────────────────────────────────
//
// The token comes in a header: addresses end up in logs.

const TOKEN_HEADER: &str = "x-invitation-token";

fn by_token(state: &InvitationsApiState, c: &mut SqliteConnection, req: &HttpRequest) -> Result<Invitation, ApiError> {
    let id = req
        .headers()
        .get(TOKEN_HEADER)
        .and_then(|v| v.to_str().ok())
        .and_then(|t| open_token(&state.secret, t));
    let found = match id {
        Some(id) => store::find(c, &id)?,
        None => None,
    };
    found.ok_or_else(|| ApiError::not_found("This link does not work. It may have been cut short"))
}

fn gone() -> ApiError {
    ApiError::new(410, "INVITATION_WITHDRAWN", "This event was cancelled, or you are no longer invited to it")
}

/// The invitation a link is for. No sign-in: the link's token goes in `X-Invitation-Token`.
#[utoipa::path(
    get,
    path = "/api/v1/calendar/invitation-link",
    params(("X-Invitation-Token" = String, Header, description = "The token in the link")),
    responses(
        (status = 200, description = "The invitation", body = InvitationResponse),
        (status = 404, description = "Not a working link"),
        (status = 410, description = "The event was cancelled"),
    ),
    tag = "invitations"
)]
#[get("/invitation-link")]
pub async fn read_link(state: web::Data<InvitationsApiState>, req: HttpRequest) -> Result<HttpResponse, ApiError> {
    let found = state.transaction(|c| {
        let i = by_token(&state, c, &req)?;
        describe(c, i)
    })?;
    let (invitation, _) = found.ok_or_else(gone)?;
    Ok(HttpResponse::Ok().insert_header(("Cache-Control", "no-store")).json(invitation))
}

/// Answer by link. No sign-in: the link's token goes in `X-Invitation-Token`.
#[utoipa::path(
    post,
    path = "/api/v1/calendar/invitation-link/reply",
    params(("X-Invitation-Token" = String, Header, description = "The token in the link")),
    request_body = ReplyRequest,
    responses(
        (status = 200, description = "The invitation, answered", body = InvitationResponse),
        (status = 404, description = "Not a working link"),
        (status = 410, description = "The event was cancelled"),
    ),
    tag = "invitations"
)]
#[post("/invitation-link/reply")]
pub async fn reply_by_link(
    state: web::Data<InvitationsApiState>,
    req: HttpRequest,
    body: web::Json<ReplyRequest>,
) -> Result<web::Json<InvitationResponse>, ApiError> {
    state
        .transaction(|c| {
            let i = by_token(&state, c, &req)?;
            answer(c, &i.id, body.reply)
        })
        .map(web::Json)
}

/// Stop every invitation from this server to the address a link was sent to.
#[utoipa::path(
    post,
    path = "/api/v1/calendar/invitation-link/stop",
    params(("X-Invitation-Token" = String, Header, description = "The token in the link")),
    responses((status = 204, description = "No more will be sent"), (status = 404, description = "Not a working link")),
    tag = "invitations"
)]
#[post("/invitation-link/stop")]
pub async fn stop_by_link(state: web::Data<InvitationsApiState>, req: HttpRequest) -> Result<HttpResponse, ApiError> {
    state.transaction(|c| {
        let i = by_token(&state, c, &req)?;
        store::block(c, &i.email, Utc::now().naive_utc())
    })?;
    Ok(HttpResponse::NoContent().finish())
}

pub fn configure(cfg: &mut web::ServiceConfig) {
    cfg.service(list_invitations)
        .service(reply_to_invitation)
        .service(read_link)
        .service(reply_by_link)
        .service(stop_by_link);
}

#[derive(OpenApi)]
#[openapi(
    paths(list_invitations, reply_to_invitation, read_link, reply_by_link, stop_by_link),
    components(schemas(InvitationResponse, ListInvitationsResponse, ReplyRequest, EventSummary, Reply)),
    tags((
        name = "invitations",
        description = "Calendar invitations and the replies to them. An event's guests are invited by saving it with `inviteGuests: true`; from then on they are told of changes and cancellations. Guests with an account here answer in the app, others by the link they are emailed."
    ))
)]
pub struct InvitationsApiDoc;
