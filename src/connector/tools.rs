//! The tools an app can use. Each reaches only what the connection was given, through the same
//! checks and services as the API.

use std::collections::HashMap;
use std::sync::Arc;

use chrono::{DateTime, Duration, NaiveDate, NaiveDateTime, Utc};
use serde::Deserialize;
use serde_json::{json, Value};

use crate::auth::access_tokens::scopes::ScopeSet;
use crate::auth::access_tokens::{Permission, Principal};
use crate::calendar::calendars::service::CalendarsService;
use crate::calendar::events::dto::{EventResponse, ListEventsQuery};
use crate::calendar::events::series::{zone, MATCH_WINDOW};
use crate::calendar::events::service::{parse_dt, EventsService};
use crate::calendar::recurrence::{occurrences, Rule};
use crate::shared::ApiError;

/// Fits well inside what Claude takes back from a tool (150,000 characters).
const MAX_EVENTS: usize = 200;
const MAX_NOTES: usize = 500;
const MAX_RANGE_DAYS: i64 = 366;

pub struct Services {
    pub calendars: Arc<CalendarsService>,
    pub events: Arc<EventsService>,
}

pub struct Tool {
    pub name: &'static str,
    title: &'static str,
    description: &'static str,
    needs: Permission,
    input: fn() -> Value,
    pub run: fn(&Services, &Principal, Value) -> Result<Value, ApiError>,
}

static TOOLS: [Tool; 2] = [
    Tool {
        name: "list_calendars",
        title: "List calendars",
        description: "List the Neutrino calendars this connection can read, with their ids. Use it to turn a \
                      calendar's name into the id that list_events takes.",
        needs: Permission::CalendarRead,
        input: || json!({ "type": "object", "properties": {}, "additionalProperties": false }),
        run: list_calendars,
    },
    Tool {
        name: "list_events",
        title: "List events",
        description: "List what is on the person's Neutrino calendars between two times, in order. A repeating \
                      event is listed once for each time it takes place. At most 200 are returned; when \
                      `more` is true, ask again from the last one's start. Days of public holiday calendars are not \
                      included.",
        needs: Permission::CalendarRead,
        input: || {
            json!({
                "type": "object",
                "properties": {
                    "from": { "type": "string", "description": "Start of the range, ISO 8601 with an offset (2026-12-10T00:00:00-08:00), so it means the person's own day." },
                    "to": { "type": "string", "description": "End of the range, the same way. At most a year after `from`." },
                    "calendar_id": { "type": "string", "description": "Only this calendar, by its id from list_calendars." },
                },
                "required": ["from", "to"],
                "additionalProperties": false,
            })
        },
        run: list_events,
    },
];

/// The tools a connection with these scopes has.
pub fn list(scopes: &ScopeSet) -> Vec<Value> {
    TOOLS
        .iter()
        .filter(|t| scopes.has(t.needs))
        .map(|t| {
            json!({
                "name": t.name,
                "title": t.title,
                "description": t.description,
                "inputSchema": (t.input)(),
                "annotations": { "title": t.title, "readOnlyHint": true, "openWorldHint": false },
            })
        })
        .collect()
}

pub fn named(name: &str, scopes: &ScopeSet) -> Option<&'static Tool> {
    TOOLS.iter().find(|t| t.name == name && scopes.has(t.needs))
}

fn arguments<T: serde::de::DeserializeOwned>(value: Value) -> Result<T, ApiError> {
    serde_json::from_value(value).map_err(|e| ApiError::bad_request(format!("Those arguments don't work: {e}")))
}

fn list_calendars(services: &Services, who: &Principal, _: Value) -> Result<Value, ApiError> {
    who.require(Permission::CalendarRead)?;
    let calendars: Vec<Value> = services
        .calendars
        .list(&who.acting_user())?
        .calendars
        .into_iter()
        // A holiday calendar is only a country: the apps work out its days themselves.
        .filter(|c| c.kind != "holidays" && who.ids(Permission::CalendarRead).map_or(true, |ids| ids.contains(&c.id)))
        .map(|c| json!({ "id": c.id, "name": c.name, "default": c.is_default, "read_only": c.read_only }))
        .collect();
    Ok(json!({ "calendars": calendars }))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct EventsArguments {
    from: String,
    to: String,
    calendar_id: Option<String>,
}

/// A date and time, or a date for the whole of that day.
fn moment(text: &str, end_of_day: bool) -> Result<NaiveDateTime, ApiError> {
    match text.trim().parse::<NaiveDate>() {
        Ok(day) if end_of_day => Ok(day.and_hms_opt(23, 59, 59).expect("a time")),
        Ok(day) => Ok(day.and_hms_opt(0, 0, 0).expect("a time")),
        Err(_) => parse_dt(text.trim()),
    }
}

fn list_events(services: &Services, who: &Principal, arguments_given: Value) -> Result<Value, ApiError> {
    let asked: EventsArguments = arguments(arguments_given)?;
    who.require(Permission::CalendarRead)?;
    let mut reach = who.ids(Permission::CalendarRead);
    if let Some(id) = asked.calendar_id {
        who.ensure(Permission::CalendarRead, "calendar", &id)?;
        reach = Some([id].into());
    }
    let (from, to) = (moment(&asked.from, false)?, moment(&asked.to, true)?);
    if to < from || to - from > Duration::days(MAX_RANGE_DAYS) {
        return Err(ApiError::bad_request("`to` must be after `from`, by a year at most"));
    }
    let iso = |t: NaiveDateTime| Some(t.format("%Y-%m-%dT%H:%M:%SZ").to_string());
    let query = ListEventsQuery { from: iso(from), to: iso(to), exceptions: true };
    let stored = services.events.list_events_in(&who.acting_user(), query, reach.as_ref())?.events;
    let mut taking_place = expand(stored, from, to);
    taking_place.sort_by_key(|(start, _, _)| *start);
    let more = taking_place.len() > MAX_EVENTS;
    let events: Vec<Value> =
        taking_place.into_iter().take(MAX_EVENTS).map(|(start, end, event)| describe(start, end, &event)).collect();
    Ok(json!({ "events": events, "more": more }))
}

type Occurrence = (NaiveDateTime, NaiveDateTime, EventResponse);

/// Each time an event takes place in the range, as the calendar shows it: a repeating event's
/// occurrences, with the ones that were changed or cancelled on their own put right. What
/// `expandRecurringEvents` does on the web.
fn expand(stored: Vec<EventResponse>, from: NaiveDateTime, to: NaiveDateTime) -> Vec<Occurrence> {
    let times = |e: &EventResponse| Some((parse_dt(&e.start_time).ok()?, parse_dt(&e.end_time).ok()?));
    let shown = |start: NaiveDateTime, end: NaiveDateTime| start <= to && end >= from;
    let mut changed: HashMap<String, Vec<EventResponse>> = HashMap::new();
    let mut events = Vec::new();
    for event in stored {
        match event.recurring_event_id.clone() {
            Some(series) => changed.entry(series).or_default().push(event),
            None => events.push(event),
        }
    }
    let mut out = Vec::new();
    for event in events {
        let Some((start, end)) = times(&event) else { continue };
        let Some(rule) = event.recurrence_rule.as_deref().and_then(Rule::parse) else {
            if shown(start, end) {
                out.push((start, end, event));
            }
            continue;
        };
        let tz = zone(event.timezone.as_deref());
        let length = end - start;
        let mut starts: Vec<NaiveDateTime> =
            occurrences(start.and_utc(), &rule, tz, to.and_utc()).into_iter().map(|t: DateTime<Utc>| t.naive_utc()).collect();
        for change in changed.remove(&event.id).unwrap_or_default() {
            let Some(original) = change.original_start_time.as_deref().and_then(|t| parse_dt(t).ok()) else { continue };
            let nearest = starts
                .iter()
                .enumerate()
                .map(|(i, s)| ((*s - original).abs(), i))
                .min()
                .filter(|(apart, _)| *apart <= MATCH_WINDOW);
            match nearest {
                Some((_, i)) => {
                    starts.swap_remove(i);
                }
                // The series no longer has the occurrence this one stood in for.
                None if original <= to => continue,
                None => {}
            }
            if let Some((start, end)) = times(&change).filter(|(s, e)| !change.cancelled && shown(*s, *e)) {
                out.push((start, end, change));
            }
        }
        out.extend(
            starts.into_iter().filter(|s| shown(*s, *s + length)).map(|s| (s, s + length, event.clone())),
        );
    }
    out
}

fn describe(start: NaiveDateTime, end: NaiveDateTime, event: &EventResponse) -> Value {
    // A whole day is a date, the same one wherever it is read.
    let format = if event.all_day { "%Y-%m-%d" } else { "%Y-%m-%dT%H:%M:%SZ" };
    let mut out = json!({
        "id": event.id,
        "title": event.title,
        "start": start.format(format).to_string(),
        "end": end.format(format).to_string(),
        "all_day": event.all_day,
        "calendar_id": event.calendar_id,
        "shown_as": event.availability,
        "repeats": event.recurrence_rule.is_some() || event.recurring_event_id.is_some(),
    });
    if let Some(location) = event.location.as_deref().filter(|l| !l.is_empty()) {
        out["location"] = json!(location);
    }
    if let Some(notes) = event.description.as_deref().filter(|d| !d.is_empty()) {
        out["notes"] = json!(notes.chars().take(MAX_NOTES).collect::<String>());
    }
    if !event.attendees.is_empty() {
        out["guests"] = json!(event.attendees);
    }
    if let Some(zone) = &event.timezone {
        out["time_zone"] = json!(zone);
    }
    out
}
