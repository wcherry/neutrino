//! The tools an app can use. Each reaches only what the connection was given, through the same
//! checks and services as the API.

mod calendar;
mod drive;
mod reminders;
mod tasks;

use std::sync::Arc;

use chrono::{NaiveDate, NaiveDateTime, TimeZone};
use chrono_tz::Tz;
use serde_json::{json, Value};

use crate::auth::access_tokens::scopes::ScopeSet;
use crate::auth::access_tokens::{Permission, Principal};
use crate::calendar::calendars::service::CalendarsService;
use crate::calendar::events::service::{parse_dt, EventsService};
use crate::calendar::recurrence::Rule;
use crate::calendar::reminders::service::RemindersService;
use crate::calendar::tasks::service::TasksService;
use crate::drive::filesystem::repository::FilesystemRepository;
use crate::drive::filesystem::service::FilesystemService;
use crate::shared::{ApiError, DbPool};

/// Fits well inside what Claude takes back from a tool (150,000 characters).
const MAX_ITEMS: usize = 200;
const MAX_NOTES: usize = 500;
const MAX_TITLE: usize = 500;

pub struct Services {
    pub pool: DbPool,
    pub calendars: Arc<CalendarsService>,
    pub events: Arc<EventsService>,
    pub tasks: Arc<TasksService>,
    pub reminders: Arc<RemindersService>,
    pub files: Arc<FilesystemService>,
    pub files_repo: Arc<FilesystemRepository>,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Kind {
    Read,
    Add,
    /// Writes over what was there.
    Change,
    Delete,
}

pub struct Tool {
    pub name: &'static str,
    title: &'static str,
    description: &'static str,
    needs: Permission,
    kind: Kind,
    input: fn() -> Value,
    pub run: fn(&Services, &Principal, Value) -> Result<Value, ApiError>,
}

fn all() -> impl Iterator<Item = &'static Tool> {
    calendar::TOOLS.iter().chain(&tasks::TOOLS).chain(&reminders::TOOLS).chain(&drive::TOOLS)
}

/// The tools a connection with these scopes has.
pub fn list(scopes: &ScopeSet) -> Vec<Value> {
    all()
        .filter(|t| scopes.has(t.needs))
        .map(|t| {
            json!({
                "name": t.name,
                "title": t.title,
                "description": t.description,
                "inputSchema": (t.input)(),
                "annotations": {
                    "title": t.title,
                    "readOnlyHint": t.kind == Kind::Read,
                    "destructiveHint": matches!(t.kind, Kind::Change | Kind::Delete),
                    "openWorldHint": false,
                },
            })
        })
        .collect()
}

pub fn named(name: &str, scopes: &ScopeSet) -> Option<&'static Tool> {
    all().find(|t| t.name == name && scopes.has(t.needs))
}

// ── What the tools are given ─────────────────────────────────────────────────

fn arguments<T: serde::de::DeserializeOwned>(value: Value) -> Result<T, ApiError> {
    serde_json::from_value(value).map_err(|e| ApiError::bad_request(format!("Those arguments don't work: {e}")))
}

fn title(given: &str) -> Result<String, ApiError> {
    let title = given.trim();
    if title.is_empty() || title.chars().count() > MAX_TITLE {
        return Err(ApiError::bad_request("The title must have 1 to 500 characters"));
    }
    Ok(title.to_string())
}

/// A date and time, or a date for the whole of that day, to look something up by.
fn moment(text: &str, end_of_day: bool) -> Result<NaiveDateTime, ApiError> {
    match text.trim().parse::<NaiveDate>() {
        Ok(day) if end_of_day => Ok(day.and_hms_opt(23, 59, 59).expect("a time")),
        Ok(day) => Ok(day.and_hms_opt(0, 0, 0).expect("a time")),
        Err(_) => parse_dt(text.trim()),
    }
}

fn zone_named(name: Option<&str>) -> Result<Option<Tz>, ApiError> {
    name.map(|n| n.parse::<Tz>().map_err(|_| ApiError::bad_request(format!("Unknown time zone: {n}")))).transpose()
}

/// A time to save, in UTC, and whether only a date was given. A time that doesn't say where it is
/// one is refused rather than taken for UTC.
fn when(text: &str, tz: Option<Tz>) -> Result<(NaiveDateTime, bool), ApiError> {
    let text = text.trim();
    if let Ok(day) = text.parse::<NaiveDate>() {
        return Ok((day.and_hms_opt(0, 0, 0).expect("a time"), true));
    }
    let local = ["%Y-%m-%dT%H:%M:%S%.f", "%Y-%m-%dT%H:%M"].iter().find_map(|f| NaiveDateTime::parse_from_str(text, f).ok());
    match (local, tz) {
        (None, _) => Ok((parse_dt(text)?, false)),
        (Some(local), Some(tz)) => tz
            .from_local_datetime(&local)
            .earliest()
            .map(|t| (t.naive_utc(), false))
            .ok_or_else(|| ApiError::bad_request(format!("There is no {text} there: the clocks go forward"))),
        (Some(_), None) => Err(ApiError::bad_request(format!("{text} needs an offset, such as {text}-08:00, or a time_zone"))),
    }
}

fn utc(t: NaiveDateTime) -> String {
    t.format("%Y-%m-%dT%H:%M:%SZ").to_string()
}

/// A repeat rule, checked. Empty for none.
fn rule(given: &str) -> Result<String, ApiError> {
    let rule = given.trim();
    let rule = rule.strip_prefix("RRULE:").unwrap_or(rule);
    if !rule.is_empty() && Rule::parse(rule).is_none() {
        return Err(ApiError::bad_request("`repeats` must be a rule such as FREQ=WEEKLY;BYDAY=MO"));
    }
    Ok(rule.to_string())
}

// ── Notes ────────────────────────────────────────────────────────────────────

/// Puts the start of `notes` in what the assistant is told.
fn clip(out: &mut Value, notes: &str) {
    out["notes"] = json!(notes.chars().take(MAX_NOTES).collect::<String>());
    if notes.chars().count() > MAX_NOTES {
        out["notes_cut"] = json!(true);
    }
}

/// The notes to save, if they change. Notes too long to have been shown whole are never written
/// over: what the assistant didn't see would be lost.
fn notes_after(before: Option<&str>, new: Option<String>, add: Option<String>) -> Result<Option<String>, ApiError> {
    let before = before.unwrap_or("");
    match (new, add) {
        (Some(_), Some(_)) => Err(ApiError::bad_request("Give `notes` or `add_to_notes`, not both")),
        (Some(_), None) if before.chars().count() > MAX_NOTES => Err(ApiError::bad_request(
            "These notes are longer than what was shown, so they can't be replaced here. Use `add_to_notes`",
        )),
        (None, Some(add)) if !before.is_empty() => Ok(Some(format!("{before}\n{add}"))),
        (new, add) => Ok(new.or(add)),
    }
}
