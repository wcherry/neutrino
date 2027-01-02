//! Tasks and their lists.

use std::collections::HashSet;

use serde::Deserialize;
use serde_json::{json, Value};

use super::{arguments, clip, notes_after, rule, title, utc, when, zone_named, Kind, Services, Tool, MAX_ITEMS};
use crate::auth::access_tokens::{Permission, Principal};
use crate::calendar::tasks::dto::{CreateTaskRequest, TaskResponse, UpdateTaskRequest};
use crate::calendar::token_scope;
use crate::shared::{double_option, ApiError};

pub(super) static TOOLS: [Tool; 5] = [
    Tool {
        name: "list_task_lists",
        title: "List task lists",
        description: "List the person's Neutrino task lists, with their ids.",
        needs: Permission::TasksRead,
        kind: Kind::Read,
        input: || json!({ "type": "object", "properties": {}, "additionalProperties": false }),
        run: list_task_lists,
    },
    Tool {
        name: "list_tasks",
        title: "List tasks",
        description: "List the person's Neutrino tasks, the soonest due first and those with no due date last. \
                      Finished ones are left out unless asked for. At most 200 are returned; when `more` is true, \
                      ask again with `skip`.",
        needs: Permission::TasksRead,
        kind: Kind::Read,
        input: || {
            json!({
                "type": "object",
                "properties": {
                    "list_id": { "type": "string", "description": "Only this list, by its id from list_task_lists." },
                    "include_done": { "type": "boolean", "description": "Also list finished tasks." },
                    "skip": { "type": "integer", "minimum": 0, "description": "How many to pass over." },
                },
                "additionalProperties": false,
            })
        },
        run: list_tasks,
    },
    Tool {
        name: "create_task",
        title: "Add a task",
        description: "Add a task to the person's Neutrino tasks.",
        needs: Permission::TasksWrite,
        kind: Kind::Add,
        input: || {
            json!({
                "type": "object",
                "properties": {
                    "title": { "type": "string" },
                    "list_id": { "type": "string", "description": "From list_task_lists. Left out: in no list." },
                    "due": { "type": "string", "description": "A date (2026-12-10), or ISO 8601 with an offset when it is due at a time." },
                    "start": { "type": "string", "description": "When to start on it, the same way." },
                    "time_zone": { "type": "string", "description": "The person's time zone, such as America/Los_Angeles." },
                    "notes": { "type": "string" },
                    "priority": { "type": "integer", "minimum": 1, "maximum": 3, "description": "1 is the highest." },
                    "estimate_minutes": { "type": "integer", "minimum": 1 },
                    "location": { "type": "string" },
                    "tags": { "type": "array", "items": { "type": "string" } },
                    "repeats": { "type": "string", "description": "As an iCalendar rule: FREQ=WEEKLY;BYDAY=MO." },
                },
                "required": ["title"],
                "additionalProperties": false,
            })
        },
        run: create_task,
    },
    Tool {
        name: "update_task",
        title: "Change a task",
        description: "Change a task, or mark it done, by its id from list_tasks. Only what is given changes; null \
                      clears. Finishing a repeating task adds the next one, which is returned as `next`.",
        needs: Permission::TasksWrite,
        kind: Kind::Change,
        input: || {
            json!({
                "type": "object",
                "properties": {
                    "id": { "type": "string" },
                    "done": { "type": "boolean" },
                    "title": { "type": "string" },
                    "due": { "type": ["string", "null"], "description": "A date, or ISO 8601 with an offset when it is due at a time." },
                    "start": { "type": ["string", "null"], "description": "The same way." },
                    "time_zone": { "type": "string", "description": "The person's time zone, such as America/Los_Angeles. Needed to finish a repeating task that is due at a time." },
                    "notes": { "type": "string", "description": "Replaces the notes. Empty to clear them." },
                    "add_to_notes": { "type": "string", "description": "Goes on a new line at the end of the notes there are." },
                    "priority": { "type": ["integer", "null"], "minimum": 1, "maximum": 3, "description": "1 is the highest." },
                    "estimate_minutes": { "type": ["integer", "null"], "minimum": 1 },
                    "location": { "type": ["string", "null"] },
                    "tags": { "type": "array", "items": { "type": "string" }, "description": "All of its tags: these replace the ones it has." },
                    "repeats": { "type": ["string", "null"], "description": "As in create_task." },
                },
                "required": ["id"],
                "additionalProperties": false,
            })
        },
        run: update_task,
    },
    Tool {
        name: "delete_task",
        title: "Delete a task",
        description: "Delete a task, by its id from list_tasks, with its reminders and the event it was put on the \
                      calendar as. It can't be brought back. To finish a task, use update_task.",
        needs: Permission::TasksDelete,
        kind: Kind::Delete,
        input: || {
            json!({
                "type": "object",
                "properties": { "id": { "type": "string" } },
                "required": ["id"],
                "additionalProperties": false,
            })
        },
        run: delete_task,
    },
];

fn list_task_lists(services: &Services, who: &Principal, _: Value) -> Result<Value, ApiError> {
    who.require(Permission::TasksRead)?;
    let reach = who.ids(Permission::TasksRead);
    let lists: Vec<Value> = services
        .tasks
        .list_task_lists(&who.acting_user())?
        .task_lists
        .into_iter()
        .filter(|l| reach.as_ref().map_or(true, |ids| ids.contains(&l.id)))
        .map(|l| json!({ "id": l.id, "name": l.name }))
        .collect();
    Ok(json!({ "lists": lists }))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct TasksAsked {
    list_id: Option<String>,
    #[serde(default)]
    include_done: bool,
    #[serde(default)]
    skip: usize,
}

fn list_tasks(services: &Services, who: &Principal, given: Value) -> Result<Value, ApiError> {
    let asked: TasksAsked = arguments(given)?;
    who.require(Permission::TasksRead)?;
    if let Some(id) = &asked.list_id {
        who.ensure(Permission::TasksRead, "task_list", id)?;
    }
    let mut tasks = services.tasks.list_tasks(&who.acting_user(), asked.list_id.as_deref())?;
    // A task in two lists comes twice.
    let mut seen = HashSet::new();
    tasks.retain(|t| (asked.include_done || !t.done) && seen.insert(t.id.clone()));
    if asked.list_id.is_none() {
        let ids: Vec<String> = tasks.iter().map(|t| t.id.clone()).collect();
        let visible = token_scope::tasks_in_scope(&services.pool, who, Permission::TasksRead, &ids)?;
        tasks.retain(|t| visible.contains(&t.id));
    }
    tasks.sort_by(|a, b| (a.due_date.is_none(), &a.due_date).cmp(&(b.due_date.is_none(), &b.due_date)));
    let more = tasks.len() > asked.skip.saturating_add(MAX_ITEMS);
    let shown: Vec<Value> = tasks.iter().skip(asked.skip).take(MAX_ITEMS).map(describe).collect();
    Ok(json!({ "tasks": shown, "more": more }))
}

fn describe(task: &TaskResponse) -> Value {
    let mut out = json!({ "id": task.id, "title": task.title, "done": task.done });
    let date = |t: &str, has_time: bool| if has_time { t.to_string() } else { t.chars().take(10).collect() };
    if let Some(due) = &task.due_date {
        out["due"] = json!(date(due, task.due_has_time));
    }
    if let Some(start) = &task.start_date {
        out["start"] = json!(date(start, task.start_has_time));
    }
    if let Some(notes) = task.notes.as_deref().filter(|n| !n.is_empty()) {
        clip(&mut out, notes);
    }
    if !task.tags.is_empty() {
        out["tags"] = json!(task.tags);
    }
    for (key, value) in [
        ("list_id", json!(task.list_id)),
        ("priority", json!(task.priority)),
        ("estimate_minutes", json!(task.estimate_minutes)),
        ("location", json!(task.location)),
        ("repeat_rule", json!(task.recurrence_rule)),
    ] {
        if !value.is_null() {
            out[key] = value;
        }
    }
    out
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct NewTask {
    title: String,
    list_id: Option<String>,
    due: Option<String>,
    start: Option<String>,
    time_zone: Option<String>,
    notes: Option<String>,
    priority: Option<i32>,
    estimate_minutes: Option<i32>,
    location: Option<String>,
    #[serde(default)]
    tags: Vec<String>,
    repeats: Option<String>,
}

fn create_task(services: &Services, who: &Principal, given: Value) -> Result<Value, ApiError> {
    let new: NewTask = arguments(given)?;
    who.require(Permission::TasksWrite)?;
    match new.list_id.as_deref() {
        Some(id) => who.ensure(Permission::TasksWrite, "task_list", id)?,
        None if who.allows_all(Permission::TasksWrite) => {}
        None => return Err(ApiError::bad_request("Give a list_id from list_task_lists: only some lists may be changed")),
    }
    let tz = zone_named(new.time_zone.as_deref())?;
    let due = new.due.as_deref().map(|t| when(t, tz)).transpose()?;
    let start = new.start.as_deref().map(|t| when(t, tz)).transpose()?;
    let task = services.tasks.create_task(
        &who.acting_user(),
        CreateTaskRequest {
            title: title(&new.title)?,
            list_id: new.list_id,
            notes: new.notes,
            due_date: due.map(|(t, _)| utc(t)),
            due_has_time: due.is_some_and(|(_, date_only)| !date_only),
            start_date: start.map(|(t, _)| utc(t)),
            start_has_time: start.is_some_and(|(_, date_only)| !date_only),
            priority: new.priority,
            estimate_minutes: new.estimate_minutes,
            location: new.location,
            recurrence_rule: new.repeats.as_deref().map(rule).transpose()?,
            tags: new.tags,
            ..Default::default()
        },
    )?;
    who.record("task", &task.id);
    Ok(json!({ "task": describe(&task) }))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct TaskChanges {
    id: String,
    done: Option<bool>,
    title: Option<String>,
    #[serde(default, deserialize_with = "double_option")]
    due: Option<Option<String>>,
    #[serde(default, deserialize_with = "double_option")]
    start: Option<Option<String>>,
    time_zone: Option<String>,
    notes: Option<String>,
    add_to_notes: Option<String>,
    #[serde(default, deserialize_with = "double_option")]
    priority: Option<Option<i32>>,
    #[serde(default, deserialize_with = "double_option")]
    estimate_minutes: Option<Option<i32>>,
    #[serde(default, deserialize_with = "double_option")]
    location: Option<Option<String>>,
    tags: Option<Vec<String>>,
    #[serde(default, deserialize_with = "double_option")]
    repeats: Option<Option<String>>,
}

fn update_task(services: &Services, who: &Principal, given: Value) -> Result<Value, ApiError> {
    let asked: TaskChanges = arguments(given)?;
    who.require(Permission::TasksWrite)?;
    token_scope::ensure_task(&services.pool, who, Permission::TasksWrite, &asked.id)?;
    let user = who.acting_user();
    let before = services.tasks.get_task(&user, &asked.id)?;
    let tz = zone_named(asked.time_zone.as_deref())?;
    let repeats = before.recurrence_rule.as_deref().is_some_and(|r| !r.is_empty());
    if asked.done == Some(true) && !before.done && repeats && before.due_has_time && tz.is_none() {
        return Err(ApiError::bad_request("Give `time_zone`, so the next one is due at the same time of day"));
    }
    let times = |given: Option<Option<String>>| -> Result<(Option<Option<String>>, Option<bool>), ApiError> {
        Ok(match given {
            None => (None, None),
            Some(None) => (Some(None), Some(false)),
            Some(Some(text)) => {
                let (t, date_only) = when(&text, tz)?;
                (Some(Some(utc(t))), Some(!date_only))
            }
        })
    };
    let (due_date, due_has_time) = times(asked.due)?;
    let (start_date, start_has_time) = times(asked.start)?;
    let task = services.tasks.update_task(
        &user,
        &asked.id,
        UpdateTaskRequest {
            title: asked.title.as_deref().map(title).transpose()?,
            notes: notes_after(before.notes.as_deref(), asked.notes, asked.add_to_notes)?
                .map(|n| Some(n).filter(|n| !n.is_empty())),
            done: asked.done,
            due_date,
            due_has_time,
            start_date,
            start_has_time,
            priority: asked.priority,
            estimate_minutes: asked.estimate_minutes,
            location: asked.location,
            recurrence_rule: asked.repeats.map(|r| r.as_deref().map(rule).transpose()).transpose()?,
            tags: asked.tags,
            timezone: asked.time_zone,
            ..Default::default()
        },
    )?;
    let mut out = json!({ "task": describe(&task) });
    if let Some(next) = &task.next_task {
        out["next"] = describe(next);
    }
    Ok(out)
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct TaskToDelete {
    id: String,
}

fn delete_task(services: &Services, who: &Principal, given: Value) -> Result<Value, ApiError> {
    let asked: TaskToDelete = arguments(given)?;
    who.require(Permission::TasksDelete)?;
    token_scope::ensure_task(&services.pool, who, Permission::TasksDelete, &asked.id)?;
    let user = who.acting_user();
    let task = services.tasks.get_task(&user, &asked.id)?;
    services.tasks.delete_task(&user, &asked.id)?;
    Ok(json!({ "deleted": task.title }))
}
