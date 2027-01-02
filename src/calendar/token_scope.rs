//! Which calendar or task list a calendar object is in, for personal access token checks
//! (`agent_docs/personal-access-tokens.md` §2). The account holder never comes here: every
//! function is called only when the caller is a token.
//!
//! What a token can't reach answers `404`, as another account's would.

use std::collections::HashSet;

use diesel::prelude::*;

use crate::auth::access_tokens::{Permission, Principal};
use crate::schema::{events, reminders, task_list_memberships, tasks};
use crate::shared::{ApiError, DbPool};

fn conn(
    pool: &DbPool,
) -> Result<diesel::r2d2::PooledConnection<diesel::r2d2::ConnectionManager<SqliteConnection>>, ApiError> {
    pool.get().map_err(|e| {
        tracing::error!("DB pool error: {:?}", e);
        ApiError::internal("Database error")
    })
}

fn db_error(e: diesel::result::Error) -> ApiError {
    tracing::error!("Token scope DB error: {:?}", e);
    ApiError::internal("Database error")
}

fn not_found() -> ApiError {
    ApiError::not_found("Not found")
}

/// An event's calendar, checked. An event in no calendar needs the whole area (`*`).
pub fn ensure_event(pool: &DbPool, principal: &Principal, wanted: Permission, event_id: &str) -> Result<(), ApiError> {
    if principal.token().is_none() {
        return Ok(());
    }
    let calendar: Option<Option<String>> = events::table
        .filter(events::id.eq(event_id))
        .filter(events::user_id.eq(principal.user_id()))
        .filter(events::deleted_at.is_null())
        .select(events::calendar_id)
        .first(&mut conn(pool)?)
        .optional()
        .map_err(db_error)?;
    match calendar {
        None => Err(not_found()),
        Some(Some(calendar_id)) => principal.ensure(wanted, "calendar", &calendar_id),
        Some(None) if principal.allows_all(wanted) => Ok(()),
        Some(None) => Err(not_found()),
    }
}

/// The lists a task is in.
fn lists_of(pool: &DbPool, user_id: &str, task_id: &str) -> Result<Option<Vec<String>>, ApiError> {
    let mut conn = conn(pool)?;
    let exists: i64 = tasks::table
        .filter(tasks::id.eq(task_id))
        .filter(tasks::user_id.eq(user_id))
        .count()
        .get_result(&mut conn)
        .map_err(db_error)?;
    if exists == 0 {
        return Ok(None);
    }
    task_list_memberships::table
        .filter(task_list_memberships::task_id.eq(task_id))
        .select(task_list_memberships::list_id)
        .load(&mut conn)
        .map(Some)
        .map_err(db_error)
}

/// Whether `wanted` reaches a task in `lists`: any one of them in scope, or the whole area for a
/// task in no list.
pub fn task_in_scope(principal: &Principal, wanted: Permission, lists: &[String]) -> bool {
    if principal.allows_all(wanted) {
        return true;
    }
    match principal.ids(wanted) {
        None => true,
        Some(ids) => lists.iter().any(|l| ids.contains(l)),
    }
}

/// A task's lists, checked.
pub fn ensure_task(pool: &DbPool, principal: &Principal, wanted: Permission, task_id: &str) -> Result<(), ApiError> {
    if principal.token().is_none() {
        return Ok(());
    }
    principal.record("task", task_id);
    let lists = lists_of(pool, principal.user_id(), task_id)?.ok_or_else(not_found)?;
    if task_in_scope(principal, wanted, &lists) {
        Ok(())
    } else {
        Err(not_found())
    }
}

/// The tasks among `task_ids` a token may reach, for filtering a listing.
pub fn tasks_in_scope(
    pool: &DbPool,
    principal: &Principal,
    wanted: Permission,
    task_ids: &[String],
) -> Result<HashSet<String>, ApiError> {
    let mut conn = conn(pool)?;
    let memberships: Vec<(String, String)> = task_list_memberships::table
        .filter(task_list_memberships::task_id.eq_any(task_ids))
        .select((task_list_memberships::task_id, task_list_memberships::list_id))
        .load(&mut conn)
        .map_err(db_error)?;
    let mut lists: std::collections::HashMap<&str, Vec<String>> = std::collections::HashMap::new();
    for (task, list) in &memberships {
        lists.entry(task.as_str()).or_default().push(list.clone());
    }
    Ok(task_ids
        .iter()
        .filter(|t| task_in_scope(principal, wanted, lists.get(t.as_str()).map(Vec::as_slice).unwrap_or(&[])))
        .cloned()
        .collect())
}

/// What a reminder hangs off.
pub enum ReminderOwner {
    Event(String),
    Task(String),
    Standalone,
}

/// A reminder is reached through what it belongs to: its event's calendar (`calendar:*`), or its
/// task's lists (`tasks:*`, read, write or delete as `wanted` is). A standalone reminder needs the whole
/// calendar area.
pub fn ensure_reminder_owner(
    pool: &DbPool,
    principal: &Principal,
    wanted: Permission,
    owner: &ReminderOwner,
) -> Result<(), ApiError> {
    if principal.token().is_none() {
        return Ok(());
    }
    match owner {
        ReminderOwner::Event(event_id) => ensure_event(pool, principal, wanted, event_id),
        ReminderOwner::Task(task_id) => {
            let tasks_wanted = match wanted {
                Permission::CalendarRead => Permission::TasksRead,
                Permission::CalendarDelete => Permission::TasksDelete,
                _ => Permission::TasksWrite,
            };
            ensure_task(pool, principal, tasks_wanted, task_id)
        }
        ReminderOwner::Standalone if principal.allows_all(wanted) => Ok(()),
        ReminderOwner::Standalone => Err(not_found()),
    }
}

/// A stored reminder, checked through its owner.
pub fn ensure_reminder(pool: &DbPool, principal: &Principal, wanted: Permission, reminder_id: &str) -> Result<(), ApiError> {
    if principal.token().is_none() {
        return Ok(());
    }
    principal.record("reminder", reminder_id);
    let row: Option<(Option<String>, Option<String>)> = reminders::table
        .filter(reminders::id.eq(reminder_id))
        .filter(reminders::user_id.eq(principal.user_id()))
        .select((reminders::linked_event_id, reminders::linked_task_id))
        .first(&mut conn(pool)?)
        .optional()
        .map_err(db_error)?;
    let owner = match row {
        None => return Err(not_found()),
        Some((Some(event), _)) => ReminderOwner::Event(event),
        Some((None, Some(task))) => ReminderOwner::Task(task),
        Some((None, None)) => ReminderOwner::Standalone,
    };
    ensure_reminder_owner(pool, principal, wanted, &owner)
}

/// Whether a token reaches a reminder with these links; `false` rather than an error, for
/// filtering a listing.
pub fn reminder_visible(
    pool: &DbPool,
    principal: &Principal,
    linked_event_id: Option<&str>,
    linked_task_id: Option<&str>,
) -> bool {
    let owner = match (linked_event_id, linked_task_id) {
        (Some(e), _) => ReminderOwner::Event(e.to_string()),
        (None, Some(t)) => ReminderOwner::Task(t.to_string()),
        (None, None) => ReminderOwner::Standalone,
    };
    ensure_reminder_owner(pool, principal, Permission::CalendarRead, &owner).is_ok()
}
