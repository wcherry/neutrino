//! Calendars and events.

use std::collections::HashMap;

use chrono::{DateTime, Duration, NaiveDateTime, TimeZone, Utc};
use serde::Deserialize;
use serde_json::{json, Value};

use super::{arguments, clip, moment, notes_after, rule, title, utc, when, zone_named, Kind, Services, Tool, MAX_ITEMS};
use crate::auth::access_tokens::{Permission, Principal};
use crate::calendar::events::api::ensure_calendar;
use crate::calendar::events::availability::Availability;
use crate::calendar::events::dto::{CreateEventRequest, EventResponse, ListEventsQuery, UpdateEventRequest};
use crate::calendar::events::series::{zone, MATCH_WINDOW};
use crate::calendar::events::service::parse_dt;
use crate::calendar::recurrence::{occurrences, Rule};
use crate::shared::ApiError;

const MAX_RANGE_DAYS: i64 = 366;

const OCCURRENCE: &str = "For a repeating event: the `start` of the one meant, as list_events gave it.";
const WHOLE_SERIES: &str = "For a repeating event: true to mean every time it takes place. Only when the person \
                            clearly means all of them.";

pub(super) static TOOLS: [Tool; 5] = [
    Tool {
        name: "list_calendars",
        title: "List calendars",
        description: "List the Neutrino calendars this connection can read, with their ids. Use it to turn a \
                      calendar's name into the id that the event tools take.",
        needs: Permission::CalendarRead,
        kind: Kind::Read,
        input: || json!({ "type": "object", "properties": {}, "additionalProperties": false }),
        run: list_calendars,
    },
    Tool {
        name: "list_events",
        title: "List events",
        description: "List what is on the person's Neutrino calendars between two times, in order. A repeating \
                      event is listed once for each time it takes place. At most 200 are returned; when \
                      `more` is true, ask again from the last one's start. Days of public holiday calendars are not \
                      included. Tasks and reminders have their own tools.",
        needs: Permission::CalendarRead,
        kind: Kind::Read,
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
    Tool {
        name: "create_event",
        title: "Add an event",
        description: "Add an event to one of the person's Neutrino calendars. Nobody is invited: guests are added \
                      in the calendar itself.",
        needs: Permission::CalendarWrite,
        kind: Kind::Add,
        input: || {
            json!({
                "type": "object",
                "properties": {
                    "title": { "type": "string" },
                    "start": { "type": "string", "description": "ISO 8601 with an offset (2026-12-10T15:00:00-08:00), or a date (2026-12-10) for an event that takes the whole day." },
                    "end": { "type": "string", "description": "The same way. For a whole-day event, its last day. Left out: an hour after the start, or the same day." },
                    "time_zone": { "type": "string", "description": "The person's time zone, such as America/Los_Angeles. Needed when a timed event repeats." },
                    "calendar_id": { "type": "string", "description": "From list_calendars. Left out: the person's default calendar." },
                    "location": { "type": "string" },
                    "notes": { "type": "string" },
                    "repeats": { "type": "string", "description": "How it repeats, as an iCalendar rule: FREQ=WEEKLY;BYDAY=MO,WE. Left out: it doesn't." },
                    "shown_as": { "type": "string", "enum": ["busy", "free", "tentative", "away"], "description": "Left out: busy." },
                },
                "required": ["title", "start"],
                "additionalProperties": false,
            })
        },
        run: create_event,
    },
    Tool {
        name: "update_event",
        title: "Change an event",
        description: "Change an event, by its id from list_events. Only what is given changes. For a repeating event, \
                      say which: `occurrence` for one time it takes place, or `whole_series`. Guests who were \
                      already invited are told of the change.",
        needs: Permission::CalendarWrite,
        kind: Kind::Change,
        input: || {
            json!({
                "type": "object",
                "properties": {
                    "id": { "type": "string" },
                    "occurrence": { "type": "string", "description": OCCURRENCE },
                    "whole_series": { "type": "boolean", "description": WHOLE_SERIES },
                    "title": { "type": "string" },
                    "start": { "type": "string", "description": "ISO 8601 with an offset, or a date for the whole day. Its length is kept unless `end` is given. To move a whole series to another time of day, give `occurrence` too, and the new start on that same day." },
                    "end": { "type": "string", "description": "The same way. For a whole-day event, its last day." },
                    "time_zone": { "type": "string", "description": "The person's time zone, such as America/Los_Angeles." },
                    "calendar_id": { "type": "string", "description": "Moves it to this calendar. Not for one occurrence." },
                    "location": { "type": "string", "description": "Empty to clear it." },
                    "notes": { "type": "string", "description": "Replaces the notes. Empty to clear them." },
                    "add_to_notes": { "type": "string", "description": "Goes on a new line at the end of the notes there are." },
                    "repeats": { "type": "string", "description": "As in create_event; empty to stop repeating. Not for one occurrence." },
                    "shown_as": { "type": "string", "enum": ["busy", "free", "tentative", "away"] },
                },
                "required": ["id"],
                "additionalProperties": false,
            })
        },
        run: update_event,
    },
    Tool {
        name: "delete_event",
        title: "Delete an event",
        description: "Delete an event, by its id from list_events. It can't be brought back. For a repeating event, \
                      say which: `occurrence` for one time it takes place, or `whole_series`. Guests who were \
                      invited are told it is cancelled.",
        needs: Permission::CalendarDelete,
        kind: Kind::Delete,
        input: || {
            json!({
                "type": "object",
                "properties": {
                    "id": { "type": "string" },
                    "occurrence": { "type": "string", "description": OCCURRENCE },
                    "whole_series": { "type": "boolean", "description": WHOLE_SERIES },
                },
                "required": ["id"],
                "additionalProperties": false,
            })
        },
        run: delete_event,
    },
];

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
    let more = taking_place.len() > MAX_ITEMS;
    let events: Vec<Value> =
        taking_place.into_iter().take(MAX_ITEMS).map(|(start, end, event)| describe(start, end, &event)).collect();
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
        "repeats": repeats(event) || event.recurring_event_id.is_some(),
    });
    if let Some(location) = event.location.as_deref().filter(|l| !l.is_empty()) {
        out["location"] = json!(location);
    }
    if let Some(notes) = event.description.as_deref().filter(|d| !d.is_empty()) {
        clip(&mut out, notes);
    }
    if !event.attendees.is_empty() {
        out["guests"] = json!(event.attendees);
    }
    if let Some(zone) = &event.timezone {
        out["time_zone"] = json!(zone);
    }
    if let Some(rule) = event.recurrence_rule.as_deref().filter(|r| !r.is_empty()) {
        out["repeat_rule"] = json!(rule);
    }
    out
}

fn repeats(event: &EventResponse) -> bool {
    event.recurrence_rule.as_deref().is_some_and(|r| !r.is_empty())
}

/// An event as just saved.
fn saved(event: EventResponse) -> Result<Value, ApiError> {
    Ok(json!({ "event": describe(parse_dt(&event.start_time)?, parse_dt(&event.end_time)?, &event) }))
}

/// How an event's times are stored: a whole day ends at its last second.
fn day_end(day: NaiveDateTime) -> NaiveDateTime {
    day.date().and_hms_opt(23, 59, 59).expect("a time")
}

fn in_order(start: NaiveDateTime, end: NaiveDateTime) -> Result<(), ApiError> {
    if end < start {
        return Err(ApiError::bad_request("It would end before it starts"));
    }
    Ok(())
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct NewEvent {
    title: String,
    start: String,
    end: Option<String>,
    time_zone: Option<String>,
    calendar_id: Option<String>,
    location: Option<String>,
    notes: Option<String>,
    repeats: Option<String>,
    shown_as: Option<Availability>,
}

const NAME_THE_ZONE: &str = "Give `time_zone`, so it stays at the same time of day when the clocks change";

fn create_event(services: &Services, who: &Principal, given: Value) -> Result<Value, ApiError> {
    let new: NewEvent = arguments(given)?;
    who.require(Permission::CalendarWrite)?;
    match new.calendar_id.as_deref() {
        Some(id) => who.ensure(Permission::CalendarWrite, "calendar", id)?,
        None if who.allows_all(Permission::CalendarWrite) => {}
        None => return Err(ApiError::bad_request("Give a calendar_id from list_calendars: only some calendars may be changed")),
    }
    let tz = zone_named(new.time_zone.as_deref())?;
    let (start, all_day) = when(&new.start, tz)?;
    let end = match new.end.as_deref().map(|end| when(end, tz)).transpose()? {
        Some((_, whole_day)) if whole_day != all_day => {
            return Err(ApiError::bad_request("Give `start` and `end` both as dates, or both with a time"))
        }
        Some((end, true)) => day_end(end),
        Some((end, false)) => end,
        None if all_day => day_end(start),
        None => start + Duration::hours(1),
    };
    in_order(start, end)?;
    let repeats = new.repeats.as_deref().map(rule).transpose()?.filter(|r| !r.is_empty());
    if repeats.is_some() && !all_day && tz.is_none() {
        return Err(ApiError::bad_request(NAME_THE_ZONE));
    }
    let event = services.events.create_event(
        &who.acting_user(),
        CreateEventRequest {
            title: title(&new.title)?,
            description: new.notes,
            start_time: utc(start),
            end_time: utc(end),
            all_day,
            location: new.location,
            recurrence_rule: repeats,
            attendees: Vec::new(),
            timezone: new.time_zone.filter(|_| !all_day),
            calendar_id: new.calendar_id,
            availability: new.shown_as,
            invite_guests: false,
        },
    )?;
    who.record("event", &event.id);
    saved(event)
}

/// What an id, `occurrence` and `whole_series` come to.
enum Meant {
    /// An event that doesn't repeat, or an occurrence that was already changed on its own.
    One(EventResponse),
    /// An occurrence of a series, by its start there.
    Occurrence(EventResponse, NaiveDateTime),
    /// All of a series, and the occurrence it was pointed at by, if any.
    Series(EventResponse, Option<NaiveDateTime>),
}

fn meant(
    services: &Services,
    who: &Principal,
    wanted: Permission,
    id: &str,
    occurrence: Option<&str>,
    whole_series: bool,
) -> Result<Meant, ApiError> {
    who.require(wanted)?;
    who.record("event", id);
    let user = who.acting_user();
    let event = services.events.get_event(&user, id)?;
    ensure_calendar(who, wanted, event.calendar_id.as_deref())?;
    if event.cancelled {
        return Err(ApiError::not_found("Not found"));
    }
    if let Some(series) = &event.recurring_event_id {
        if !whole_series {
            return Ok(Meant::One(event));
        }
        let at = event.original_start_time.as_deref().map(parse_dt).transpose()?;
        return Ok(Meant::Series(services.events.get_event(&user, series)?, at));
    }
    if !repeats(&event) {
        return Ok(Meant::One(event));
    }
    let at = occurrence.map(|o| taking_place_at(&event, o)).transpose()?;
    match (at, whole_series) {
        (at, true) => Ok(Meant::Series(event, at)),
        (Some(at), false) => Ok(Meant::Occurrence(event, at)),
        (None, false) => Err(ApiError::bad_request(
            "This event repeats. Give `occurrence`, the start of the one meant, or `whole_series` for all of them. \
             Ask the person if it isn't clear which.",
        )),
    }
}

/// The start of the occurrence at `text`. The service takes any time at all, and would make an
/// event out of nothing for one the series doesn't have.
fn taking_place_at(series: &EventResponse, text: &str) -> Result<NaiveDateTime, ApiError> {
    let at = moment(text, false)?;
    let rule = series.recurrence_rule.as_deref().and_then(Rule::parse);
    rule.and_then(|rule| {
        let first = parse_dt(&series.start_time).ok()?.and_utc();
        occurrences(first, &rule, zone(series.timezone.as_deref()), (at + MATCH_WINDOW).and_utc())
            .into_iter()
            .map(|t| t.naive_utc())
            .filter(|t| (*t - at).abs() <= MATCH_WINDOW)
            .min_by_key(|t| (*t - at).abs())
    })
    .ok_or_else(|| ApiError::bad_request("The event doesn't take place then. Use a `start` that list_events gave"))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct EventChanges {
    id: String,
    occurrence: Option<String>,
    #[serde(default)]
    whole_series: bool,
    title: Option<String>,
    start: Option<String>,
    end: Option<String>,
    time_zone: Option<String>,
    calendar_id: Option<String>,
    location: Option<String>,
    notes: Option<String>,
    add_to_notes: Option<String>,
    repeats: Option<String>,
    shown_as: Option<Availability>,
}

fn update_event(services: &Services, who: &Principal, given: Value) -> Result<Value, ApiError> {
    let asked: EventChanges = arguments(given)?;
    let wanted = Permission::CalendarWrite;
    let meant = meant(services, who, wanted, &asked.id, asked.occurrence.as_deref(), asked.whole_series)?;
    if let Some(to) = &asked.calendar_id {
        who.ensure(wanted, "calendar", to)?;
    }
    let tz = zone_named(asked.time_zone.as_deref())?;
    let (event, at) = match &meant {
        Meant::One(e) => (e, Some(parse_dt(&e.start_time)?)),
        Meant::Occurrence(e, at) => (e, Some(*at)),
        Meant::Series(e, at) => (e, *at),
    };
    let first = parse_dt(&event.start_time)?;
    let length = parse_dt(&event.end_time)? - first;
    let mut req = UpdateEventRequest {
        title: asked.title.as_deref().map(title).transpose()?,
        description: notes_after(event.description.as_deref(), asked.notes, asked.add_to_notes)?,
        location: asked.location,
        recurrence_rule: asked.repeats.as_deref().map(rule).transpose()?,
        calendar_id: asked.calendar_id,
        availability: asked.shown_as,
        ..Default::default()
    };
    let mut all_day = event.all_day;
    if asked.start.is_some() || asked.end.is_some() {
        let at = at.ok_or_else(|| {
            ApiError::bad_request("To change when a whole series takes place, give `occurrence` too, and the new time on that same day")
        })?;
        let start = match asked.start.as_deref().map(|s| when(s, tz)).transpose()? {
            Some((start, whole_day)) => {
                all_day = whole_day;
                start
            }
            None => at,
        };
        let end = match asked.end.as_deref().map(|e| when(e, tz)).transpose()? {
            Some((_, whole_day)) if whole_day != all_day => {
                return Err(ApiError::bad_request("Give `start` and `end` both as dates, or both with a time"))
            }
            Some((end, true)) => day_end(end),
            Some((end, false)) => end,
            None if all_day == event.all_day => start + length,
            None if all_day => day_end(start),
            None => start + Duration::hours(1),
        };
        in_order(start, end)?;
        // All of a series moves as far as this occurrence did, in its own time zone: to another
        // time of day. To other days is a different rule.
        let first_start = if matches!(meant, Meant::Series(..)) {
            let own = tz.unwrap_or_else(|| zone(event.timezone.as_deref()));
            let local = |t: NaiveDateTime| own.from_utc_datetime(&t).naive_local();
            if all_day != event.all_day || local(start).date() != local(at).date() {
                return Err(ApiError::bad_request(
                    "A whole series can only be moved to another time of the same day here. Change one occurrence, \
                     or its `repeats`, or ask the person to move it in the calendar",
                ));
            }
            own.from_local_datetime(&local(first).date().and_time(local(start).time()))
                .earliest()
                .ok_or_else(|| ApiError::bad_request("There is no such time on the series' first day"))?
                .naive_utc()
        } else {
            start
        };
        req.start_time = Some(utc(first_start));
        req.end_time = Some(utc(first_start + (end - start)));
        req.all_day = Some(all_day);
    }
    if !matches!(meant, Meant::Occurrence(..)) && !all_day {
        req.timezone = asked.time_zone;
        let repeats = req.recurrence_rule.as_deref().is_some_and(|r| !r.is_empty());
        if repeats && req.timezone.is_none() && event.timezone.is_none() {
            return Err(ApiError::bad_request(NAME_THE_ZONE));
        }
    }
    let user = who.acting_user();
    saved(match &meant {
        Meant::Occurrence(series, at) => services.events.edit_occurrence(&user, &series.id, &utc(*at), req)?,
        Meant::One(event) | Meant::Series(event, _) => services.events.update_event(&user, &event.id, req)?,
    })
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct EventToDelete {
    id: String,
    occurrence: Option<String>,
    #[serde(default)]
    whole_series: bool,
}

fn delete_event(services: &Services, who: &Principal, given: Value) -> Result<Value, ApiError> {
    let asked: EventToDelete = arguments(given)?;
    let user = who.acting_user();
    let meant = meant(services, who, Permission::CalendarDelete, &asked.id, asked.occurrence.as_deref(), asked.whole_series)?;
    let title = match &meant {
        Meant::Occurrence(series, at) => {
            services.events.cancel_occurrence(&user, &series.id, &utc(*at))?;
            &series.title
        }
        Meant::One(event) | Meant::Series(event, _) => {
            services.events.delete_event(&user, &event.id)?;
            &event.title
        }
    };
    Ok(json!({ "deleted": title }))
}
