//! Reminders: on their own, or of an event or a task. They come with the calendar permissions; a
//! task's also need the tasks ones.

use serde::Deserialize;
use serde_json::{json, Value};

use super::{arguments, rule, title, utc, when, zone_named, Kind, Services, Tool, MAX_ITEMS};
use crate::auth::access_tokens::{Permission, Principal};
use crate::calendar::reminders::dto::{
    CreateReminderRequest, ListRemindersQuery, ReminderResponse, UpdateReminderRequest,
};
use crate::calendar::token_scope::{self, ReminderOwner};
use crate::shared::ApiError;

pub(super) static TOOLS: [Tool; 4] = [
    Tool {
        name: "list_reminders",
        title: "List reminders",
        description: "List the person's Neutrino reminders, the soonest first. Finished ones are left out unless \
                      asked for. At most 200 are returned; when `more` is true, ask again with `skip`.",
        needs: Permission::CalendarRead,
        kind: Kind::Read,
        input: || {
            json!({
                "type": "object",
                "properties": {
                    "event_id": { "type": "string", "description": "Only this event's." },
                    "task_id": { "type": "string", "description": "Only this task's." },
                    "include_done": { "type": "boolean", "description": "Also list finished reminders." },
                    "skip": { "type": "integer", "minimum": 0, "description": "How many to pass over." },
                },
                "additionalProperties": false,
            })
        },
        run: list_reminders,
    },
    Tool {
        name: "create_reminder",
        title: "Add a reminder",
        description: "Have Neutrino remind the person of something at a time: on its own, or about one of their \
                      events or tasks.",
        needs: Permission::CalendarWrite,
        kind: Kind::Add,
        input: || {
            json!({
                "type": "object",
                "properties": {
                    "title": { "type": "string" },
                    "at": { "type": "string", "description": "ISO 8601 with an offset: 2026-12-10T09:00:00-08:00." },
                    "repeats": { "type": "string", "description": "As an iCalendar rule: FREQ=DAILY. Left out: once." },
                    "event_id": { "type": "string", "description": "The event it is about." },
                    "task_id": { "type": "string", "description": "The task it is about. Not with event_id." },
                },
                "required": ["title", "at"],
                "additionalProperties": false,
            })
        },
        run: create_reminder,
    },
    Tool {
        name: "update_reminder",
        title: "Change a reminder",
        description: "Change a reminder, or mark it done, by its id from list_reminders. Only what is given changes. \
                      Finishing a repeating reminder moves it to the next time.",
        needs: Permission::CalendarWrite,
        kind: Kind::Change,
        input: || {
            json!({
                "type": "object",
                "properties": {
                    "id": { "type": "string" },
                    "done": { "type": "boolean" },
                    "title": { "type": "string" },
                    "at": { "type": "string", "description": "ISO 8601 with an offset." },
                    "repeats": { "type": "string", "description": "As in create_reminder; empty to stop repeating." },
                    "time_zone": { "type": "string", "description": "The person's time zone, such as America/Los_Angeles. Needed to finish a repeating reminder." },
                },
                "required": ["id"],
                "additionalProperties": false,
            })
        },
        run: update_reminder,
    },
    Tool {
        name: "delete_reminder",
        title: "Delete a reminder",
        description: "Delete a reminder, by its id from list_reminders, with every time it would repeat. It can't be \
                      brought back.",
        needs: Permission::CalendarDelete,
        kind: Kind::Delete,
        input: || {
            json!({
                "type": "object",
                "properties": { "id": { "type": "string" } },
                "required": ["id"],
                "additionalProperties": false,
            })
        },
        run: delete_reminder,
    },
];

fn describe(r: &ReminderResponse) -> Value {
    let mut out = json!({ "id": r.id, "title": r.title, "at": r.due_time, "done": r.completed });
    for (key, value) in
        [("repeat_rule", &r.recurrence_rule), ("event_id", &r.linked_event_id), ("task_id", &r.linked_task_id)]
    {
        if let Some(value) = value.as_deref().filter(|v| !v.is_empty()) {
            out[key] = json!(value);
        }
    }
    out
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct RemindersAsked {
    event_id: Option<String>,
    task_id: Option<String>,
    #[serde(default)]
    include_done: bool,
    #[serde(default)]
    skip: usize,
}

fn list_reminders(services: &Services, who: &Principal, given: Value) -> Result<Value, ApiError> {
    let asked: RemindersAsked = arguments(given)?;
    who.require(Permission::CalendarRead)?;
    let query = ListRemindersQuery { event_id: asked.event_id, task_id: asked.task_id };
    let mut reminders = services.reminders.list_reminders(&who.acting_user(), query)?.reminders;
    reminders.retain(|r| {
        (asked.include_done || !r.completed)
            && token_scope::reminder_visible(
                &services.pool,
                who,
                r.linked_event_id.as_deref(),
                r.linked_task_id.as_deref(),
            )
    });
    reminders.sort_by(|a, b| a.due_time.cmp(&b.due_time));
    let more = reminders.len() > asked.skip.saturating_add(MAX_ITEMS);
    let shown: Vec<Value> = reminders.iter().skip(asked.skip).take(MAX_ITEMS).map(describe).collect();
    Ok(json!({ "reminders": shown, "more": more }))
}

/// When a reminder goes off, which is never a whole day.
fn at(text: &str, tz: Option<chrono_tz::Tz>) -> Result<String, ApiError> {
    match when(text, tz)? {
        (_, true) => Err(ApiError::bad_request("A reminder needs a time, not only a date")),
        (t, false) => Ok(utc(t)),
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct NewReminder {
    title: String,
    at: String,
    repeats: Option<String>,
    event_id: Option<String>,
    task_id: Option<String>,
}

fn create_reminder(services: &Services, who: &Principal, given: Value) -> Result<Value, ApiError> {
    let new: NewReminder = arguments(given)?;
    who.require(Permission::CalendarWrite)?;
    let owner = match (&new.event_id, &new.task_id) {
        (Some(_), Some(_)) => return Err(ApiError::bad_request("Give event_id or task_id, not both")),
        (Some(e), None) => ReminderOwner::Event(e.clone()),
        (None, Some(t)) => ReminderOwner::Task(t.clone()),
        (None, None) if !who.allows_all(Permission::CalendarWrite) => {
            return Err(ApiError::bad_request(
                "Only some calendars may be changed, so a reminder must be about an event or a task",
            ))
        }
        (None, None) => ReminderOwner::Standalone,
    };
    token_scope::ensure_reminder_owner(&services.pool, who, Permission::CalendarWrite, &owner)?;
    let reminder = services.reminders.create_reminder(
        &who.acting_user(),
        CreateReminderRequest {
            title: title(&new.title)?,
            due_time: at(&new.at, None)?,
            recurrence_rule: new.repeats.as_deref().map(rule).transpose()?.filter(|r| !r.is_empty()),
            linked_event_id: new.event_id,
            linked_task_id: new.task_id,
        },
    )?;
    who.record("reminder", &reminder.id);
    Ok(json!({ "reminder": describe(&reminder) }))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct ReminderChanges {
    id: String,
    done: Option<bool>,
    title: Option<String>,
    at: Option<String>,
    repeats: Option<String>,
    time_zone: Option<String>,
}

fn update_reminder(services: &Services, who: &Principal, given: Value) -> Result<Value, ApiError> {
    let asked: ReminderChanges = arguments(given)?;
    who.require(Permission::CalendarWrite)?;
    token_scope::ensure_reminder(&services.pool, who, Permission::CalendarWrite, &asked.id)?;
    let user = who.acting_user();
    let tz = zone_named(asked.time_zone.as_deref())?;
    let before = services.reminders.get_reminder(&user, &asked.id)?;
    let repeats = before.recurrence_rule.as_deref().is_some_and(|r| !r.is_empty());
    if asked.done == Some(true) && !before.completed && repeats && tz.is_none() {
        return Err(ApiError::bad_request("Give `time_zone`, so the next one comes at the same time of day"));
    }
    let reminder = services.reminders.update_reminder(
        &user,
        &asked.id,
        UpdateReminderRequest {
            title: asked.title.as_deref().map(title).transpose()?,
            due_time: asked.at.as_deref().map(|t| at(t, tz)).transpose()?,
            completed: asked.done,
            recurrence_rule: asked.repeats.as_deref().map(rule).transpose()?,
            timezone: asked.time_zone,
        },
    )?;
    Ok(json!({ "reminder": describe(&reminder) }))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct ReminderToDelete {
    id: String,
}

fn delete_reminder(services: &Services, who: &Principal, given: Value) -> Result<Value, ApiError> {
    let asked: ReminderToDelete = arguments(given)?;
    who.require(Permission::CalendarDelete)?;
    token_scope::ensure_reminder(&services.pool, who, Permission::CalendarDelete, &asked.id)?;
    let user = who.acting_user();
    let reminder = services.reminders.get_reminder(&user, &asked.id)?;
    services.reminders.delete_reminder(&user, &asked.id)?;
    Ok(json!({ "deleted": reminder.title }))
}
