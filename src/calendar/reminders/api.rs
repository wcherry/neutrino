use crate::calendar::reminders::{
    dto::{
        CreateReminderRequest, ListRemindersQuery, ListRemindersResponse,
        ReminderOccurrenceRequest, ReminderOccurrenceResponse, ReminderResponse,
        SkipReminderRequest, SkipReminderResponse, UpdateReminderRequest,
    },
    service::RemindersService,
};
use crate::auth::access_tokens::{Permission, Principal};
use crate::calendar::token_scope::{self, ReminderOwner};
use crate::shared::{ApiError, DbPool};
use actix_web::{delete, get, patch, post, web, HttpResponse};
use std::sync::Arc;
use utoipa::OpenApi;

pub struct RemindersApiState {
    pub reminders_service: Arc<RemindersService>,
}

/// List the caller's reminders.
///
/// Pass `eventId` to return only the reminders attached to one event, or `taskId` for the
/// reminders on one task; without either every reminder the user owns is returned.
#[utoipa::path(
    get,
    path = "/api/v1/reminders",
    params(
        ("eventId" = Option<String>, Query, description = "Filter by linked event ID"),
        ("taskId" = Option<String>, Query, description = "Filter by linked task ID"),
    ),
    responses(
        (status = 200, description = "List of reminders", body = ListRemindersResponse),
    ),
    security(("bearer_auth" = []), ("pat_auth" = ["calendar:read"])),
    tag = "reminders"
)]
#[get("/reminders")]
pub async fn list_reminders(
    state: web::Data<RemindersApiState>,
    principal: Principal,
    pool: web::Data<DbPool>,
    query: web::Query<ListRemindersQuery>,
) -> Result<web::Json<ListRemindersResponse>, ApiError> {
    principal.require(Permission::CalendarRead)?;
    let mut result = state
        .reminders_service
        .list_reminders(&principal.acting_user(), query.into_inner())?;
    if principal.token().is_some() {
        result.reminders.retain(|r| {
            token_scope::reminder_visible(
                &pool,
                &principal,
                r.linked_event_id.as_deref(),
                r.linked_task_id.as_deref(),
            )
        });
    }
    Ok(web::Json(result))
}

/// Create a reminder.
///
/// Takes a title and a due time, plus an optional recurrence rule and linked event. The
/// reminder engine picks it up in the background and notifies the user when it comes due.
#[utoipa::path(
    post,
    path = "/api/v1/reminders",
    request_body = CreateReminderRequest,
    responses(
        (status = 201, description = "Reminder created", body = ReminderResponse),
        (status = 400, description = "Invalid request"),
    ),
    security(("bearer_auth" = []), ("pat_auth" = ["calendar:write"])),
    tag = "reminders"
)]
#[post("/reminders")]
pub async fn create_reminder(
    state: web::Data<RemindersApiState>,
    principal: Principal,
    pool: web::Data<DbPool>,
    body: web::Json<CreateReminderRequest>,
) -> Result<HttpResponse, ApiError> {
    principal.require(Permission::CalendarWrite)?;
    let body = body.into_inner();
    let owner = match (&body.linked_event_id, &body.linked_task_id) {
        (Some(e), _) => ReminderOwner::Event(e.clone()),
        (None, Some(t)) => ReminderOwner::Task(t.clone()),
        (None, None) => ReminderOwner::Standalone,
    };
    token_scope::ensure_reminder_owner(&pool, &principal, Permission::CalendarWrite, &owner)?;
    let reminder = state
        .reminders_service
        .create_reminder(&principal.acting_user(), body)?;
    principal.record("reminder", &reminder.id);
    Ok(HttpResponse::Created().json(reminder))
}

/// Fetch a single reminder by ID.
///
/// Returns 404 when the reminder does not exist or belongs to another user.
#[utoipa::path(
    get,
    path = "/api/v1/reminders/{id}",
    params(("id" = String, Path, description = "Reminder ID")),
    responses(
        (status = 200, description = "Reminder", body = ReminderResponse),
        (status = 404, description = "Not found"),
    ),
    security(("bearer_auth" = []), ("pat_auth" = ["calendar:read"])),
    tag = "reminders"
)]
#[get("/reminders/{id}")]
pub async fn get_reminder(
    state: web::Data<RemindersApiState>,
    principal: Principal,
    pool: web::Data<DbPool>,
    path: web::Path<String>,
) -> Result<web::Json<ReminderResponse>, ApiError> {
    let id = path.into_inner();
    principal.require(Permission::CalendarRead)?;
    token_scope::ensure_reminder(&pool, &principal, Permission::CalendarRead, &id)?;
    let reminder = state
        .reminders_service
        .get_reminder(&principal.acting_user(), &id)?;
    Ok(web::Json(reminder))
}

/// Update a reminder.
///
/// Patches only the supplied fields, so this is also how a reminder is marked completed or
/// reopened. Clearing `notified_at` lets the reminder engine fire it again.
#[utoipa::path(
    patch,
    path = "/api/v1/reminders/{id}",
    params(("id" = String, Path, description = "Reminder ID")),
    request_body = UpdateReminderRequest,
    responses(
        (status = 200, description = "Reminder updated", body = ReminderResponse),
        (status = 404, description = "Not found"),
    ),
    security(("bearer_auth" = []), ("pat_auth" = ["calendar:write"])),
    tag = "reminders"
)]
#[patch("/reminders/{id}")]
pub async fn update_reminder(
    state: web::Data<RemindersApiState>,
    principal: Principal,
    pool: web::Data<DbPool>,
    path: web::Path<String>,
    body: web::Json<UpdateReminderRequest>,
) -> Result<web::Json<ReminderResponse>, ApiError> {
    let id = path.into_inner();
    principal.require(Permission::CalendarWrite)?;
    token_scope::ensure_reminder(&pool, &principal, Permission::CalendarWrite, &id)?;
    let reminder = state.reminders_service.update_reminder(
        &principal.acting_user(),
        &id,
        body.into_inner(),
    )?;
    Ok(web::Json(reminder))
}

/// Delete a reminder.
///
/// Removes the record so the reminder engine will not fire it. Returns 404 when the
/// reminder belongs to another user.
#[utoipa::path(
    delete,
    path = "/api/v1/reminders/{id}",
    params(("id" = String, Path, description = "Reminder ID")),
    responses(
        (status = 204, description = "Reminder deleted"),
        (status = 404, description = "Not found"),
    ),
    security(("bearer_auth" = []), ("pat_auth" = ["calendar:write"])),
    tag = "reminders"
)]
#[delete("/reminders/{id}")]
pub async fn delete_reminder(
    state: web::Data<RemindersApiState>,
    principal: Principal,
    pool: web::Data<DbPool>,
    path: web::Path<String>,
) -> Result<HttpResponse, ApiError> {
    let id = path.into_inner();
    principal.require(Permission::CalendarWrite)?;
    token_scope::ensure_reminder(&pool, &principal, Permission::CalendarWrite, &id)?;
    state
        .reminders_service
        .delete_reminder(&principal.acting_user(), &id)?;
    Ok(HttpResponse::NoContent().finish())
}

/// Skip the current occurrence of a recurring reminder ("delete this reminder").
///
/// Moves the reminder on to its next occurrence, stepped in `timezone`, or deletes it when its
/// rule is used up.
#[utoipa::path(
    post,
    path = "/api/v1/reminders/{id}/skip",
    params(("id" = String, Path, description = "Reminder ID")),
    request_body = SkipReminderRequest,
    responses(
        (status = 200, description = "The reminder at its next occurrence, or null", body = SkipReminderResponse),
        (status = 400, description = "Not a recurring reminder"),
        (status = 404, description = "Not found"),
    ),
    security(("bearer_auth" = []), ("pat_auth" = ["calendar:write"])),
    tag = "reminders"
)]
#[post("/reminders/{id}/skip")]
pub async fn skip_reminder(
    state: web::Data<RemindersApiState>,
    principal: Principal,
    pool: web::Data<DbPool>,
    path: web::Path<String>,
    body: web::Json<SkipReminderRequest>,
) -> Result<web::Json<SkipReminderResponse>, ApiError> {
    let id = path.into_inner();
    principal.require(Permission::CalendarWrite)?;
    token_scope::ensure_reminder(&pool, &principal, Permission::CalendarWrite, &id)?;
    Ok(web::Json(state.reminders_service.skip_reminder(
        &principal.acting_user(),
        &id,
        body.into_inner(),
    )?))
}

/// Edit only the current occurrence of a recurring reminder ("edit this reminder").
///
/// In one transaction: makes a one-off reminder of the occurrence with the changes, then moves
/// the recurring one on as `skip` does.
#[utoipa::path(
    post,
    path = "/api/v1/reminders/{id}/occurrence",
    params(("id" = String, Path, description = "Reminder ID")),
    request_body = ReminderOccurrenceRequest,
    responses(
        (status = 200, description = "The one-off reminder, and the recurring one moved on", body = ReminderOccurrenceResponse),
        (status = 400, description = "Not a recurring reminder"),
        (status = 404, description = "Not found"),
    ),
    security(("bearer_auth" = []), ("pat_auth" = ["calendar:write"])),
    tag = "reminders"
)]
#[post("/reminders/{id}/occurrence")]
pub async fn edit_reminder_occurrence(
    state: web::Data<RemindersApiState>,
    principal: Principal,
    pool: web::Data<DbPool>,
    path: web::Path<String>,
    body: web::Json<ReminderOccurrenceRequest>,
) -> Result<web::Json<ReminderOccurrenceResponse>, ApiError> {
    let id = path.into_inner();
    principal.require(Permission::CalendarWrite)?;
    token_scope::ensure_reminder(&pool, &principal, Permission::CalendarWrite, &id)?;
    Ok(web::Json(
        state.reminders_service.edit_reminder_occurrence(
            &principal.acting_user(),
            &id,
            body.into_inner(),
        )?,
    ))
}

pub fn configure(cfg: &mut web::ServiceConfig) {
    cfg.service(list_reminders)
        .service(create_reminder)
        .service(get_reminder)
        .service(update_reminder)
        .service(delete_reminder)
        .service(skip_reminder)
        .service(edit_reminder_occurrence);
}

#[derive(OpenApi)]
#[openapi(
    paths(
        list_reminders,
        create_reminder,
        get_reminder,
        update_reminder,
        delete_reminder,
        skip_reminder,
        edit_reminder_occurrence
    ),
    components(schemas(
        CreateReminderRequest,
        SkipReminderRequest,
        SkipReminderResponse,
        ReminderOccurrenceRequest,
        ReminderOccurrenceResponse,
        UpdateReminderRequest,
        ReminderResponse,
        ListRemindersResponse,
    )),
    tags((
        name = "reminders",
        description = "Standalone, optionally recurring reminders that can be linked to a calendar event. The background reminder engine polls for reminders that have come due and notifies the owner, recording when it did so."
    )),
    security(("bearer_auth" = []))
)]
pub struct RemindersApiDoc;
