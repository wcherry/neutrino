//! Everything in the user's calendars as standard `.ics` files, for the account export
//! (`agent_docs/account-export.md`). Calendars aren't encrypted, so the server writes these with
//! the CalDAV server's own writers, which already know series, exceptions and time zones.

use std::collections::{BTreeMap, HashMap};

use actix_web::{get, web};
use chrono::{Datelike, Utc};
use diesel::prelude::*;
use serde::Serialize;
use utoipa::{OpenApi, ToSchema};

use super::calendars::model::CalendarRecord;
use super::dav::ical::{self, Component, TimeForm};
use super::dav::store::{self, Collection, Series};
use super::dav::{vevent, vtodo};
use super::reminders::model::ReminderRecord;
use crate::schema::{calendars, reminders};
use crate::shared::{ApiError, AuthenticatedUser, DbPool};

pub struct CalendarExportState {
    pub pool: DbPool,
}

#[derive(Debug, Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct CalendarExportFile {
    /// The calendar's or task list's own name; `Tasks` and `Reminders` for the rest.
    pub name: String,
    /// `calendar`, `tasks` or `reminders`.
    pub kind: &'static str,
    /// Events (a repeating one counts once), tasks or reminders in the file.
    pub count: usize,
    pub ics: String,
}

#[derive(Debug, Serialize, ToSchema)]
pub struct CalendarExportResponse {
    pub files: Vec<CalendarExportFile>,
}

/// Many `VCALENDAR`s as one: their events or tasks, and one `VTIMEZONE` for each zone they name.
fn merge(objects: impl IntoIterator<Item = String>) -> String {
    let mut parts = Vec::new();
    // Zone → the first and last year anything happens in it.
    let mut zones: BTreeMap<String, (i32, i32)> = BTreeMap::new();
    for text in objects {
        // Written a moment ago by the writers here, so this always parses.
        let Ok(object) = ical::parse(&text) else { continue };
        for part in object.children.into_iter().filter(|c| c.name != "VTIMEZONE") {
            let repeats = part.prop("RRULE").is_some();
            for prop in &part.props {
                let (Some(zone), Some(year)) =
                    (prop.param("TZID"), prop.value.get(..4).and_then(|y| y.parse::<i32>().ok()))
                else {
                    continue;
                };
                let last = if repeats { year.max(Utc::now().year() + 2) } else { year };
                let span = zones.entry(zone.to_string()).or_insert((year, last));
                *span = (span.0.min(year), span.1.max(last));
            }
            parts.push(part);
        }
    }
    let mut cal = Component::new("VCALENDAR");
    cal.push("VERSION", &[], "2.0");
    cal.push("PRODID", &[], vevent::PRODID);
    cal.push("CALSCALE", &[], "GREGORIAN");
    for (name, (first, last)) in zones {
        if let Some(tz) = ical::zone(&name) {
            // A stray date in year 1 mustn't ask for two thousand years of clock changes.
            cal.children.push(ical::vtimezone(tz, first.max(1970), last.clamp(1970, 2100)));
        }
    }
    cal.children.extend(parts);
    cal.to_ics()
}

fn series_ics(series: &Series, metas: &HashMap<String, store::Meta>) -> String {
    let meta = metas.get(&series.master.id);
    vevent::render(series, &store::uid_of(meta, &series.master.id), meta.and_then(|m| m.extra.as_deref()))
}

/// A reminder as a task that is due then: what Apple Reminders and other apps import.
fn reminder(r: &ReminderRecord) -> Component {
    let mut todo = Component::new("VTODO");
    todo.push_text("UID", &r.id);
    todo.push("DTSTAMP", &[], &ical::utc_stamp(r.updated_at));
    todo.push("CREATED", &[], &ical::utc_stamp(r.created_at));
    todo.push_text("SUMMARY", &r.title);
    if let Some(rule) = r.recurrence_rule.as_deref().filter(|x| !x.is_empty()) {
        // RFC 5545 wants a start for a rule to count from.
        ical::push_time(&mut todo, "DTSTART", r.due_time, TimeForm::Utc);
        todo.push("RRULE", &[], rule);
    }
    ical::push_time(&mut todo, "DUE", r.due_time, TimeForm::Utc);
    todo.push("STATUS", &[], if r.completed { "COMPLETED" } else { "NEEDS-ACTION" });
    let mut alarm = Component::new("VALARM");
    alarm.push("ACTION", &[], "DISPLAY");
    alarm.push_text("DESCRIPTION", &r.title);
    alarm.push("TRIGGER", &[("VALUE", "DATE-TIME")], &ical::utc_stamp(r.due_time));
    todo.children.push(alarm);
    let mut cal = Component::new("VCALENDAR");
    cal.children.push(todo);
    cal
}

/// Every calendar, task list and reminder of the user that holds anything.
pub fn files(conn: &mut SqliteConnection, user_id: &str) -> Result<Vec<CalendarExportFile>, ApiError> {
    let mut out = Vec::new();
    let mut add = |name: String, kind: &'static str, objects: Vec<String>| {
        if !objects.is_empty() {
            out.push(CalendarExportFile { name, kind, count: objects.len(), ics: merge(objects) });
        }
    };

    // Calendars synced from a connected account included: the user sees them here too.
    let cals: Vec<CalendarRecord> = calendars::table
        .filter(calendars::user_id.eq(user_id))
        .order((calendars::is_default.desc(), calendars::created_at.asc()))
        .select(CalendarRecord::as_select())
        .load(conn)?;
    let event_metas = store::metas(conn, user_id, store::KIND_EVENT)?;
    for cal in cals {
        let series = store::series_in(conn, user_id, &cal.id)?;
        add(cal.name, "calendar", series.iter().map(|s| series_ics(s, &event_metas)).collect());
    }

    let task_metas = store::metas(conn, user_id, store::KIND_TASK)?;
    let mut by_home: HashMap<String, Vec<String>> = HashMap::new();
    for (home, object) in store::tasks_with_home(conn, user_id)? {
        let meta = task_metas.get(&object.task.id);
        by_home.entry(home).or_default().push(vtodo::render(
            &object,
            &store::uid_of(meta, &object.task.id),
            meta.and_then(|m| m.extra.as_deref()),
        ));
    }
    for (_, collection) in store::collections(conn, user_id)? {
        if !collection.is_tasks() {
            continue;
        }
        let name = match &collection {
            Collection::Inbox => "Tasks".to_string(),
            other => other.display_name(),
        };
        add(name, "tasks", by_home.remove(&collection.id()).unwrap_or_default());
    }

    let all: Vec<ReminderRecord> = reminders::table
        .filter(reminders::user_id.eq(user_id))
        .order(reminders::due_time.asc())
        .select(ReminderRecord::as_select())
        .load(conn)?;
    add("Reminders".to_string(), "reminders", all.iter().map(|r| reminder(r).to_ics()).collect());
    Ok(out)
}

/// Every calendar, task list and reminder as `.ics` files
#[utoipa::path(
    get,
    path = "/api/v1/calendar/export",
    responses((status = 200, description = "One file per calendar and task list that holds anything", body = CalendarExportResponse)),
    security(("bearer_auth" = [])),
    tag = "calendars"
)]
#[get("/export")]
pub async fn export_calendars(
    state: web::Data<CalendarExportState>,
    user: AuthenticatedUser,
) -> Result<web::Json<CalendarExportResponse>, ApiError> {
    let mut conn = state.pool.get().map_err(|e| {
        tracing::error!("DB pool error: {:?}", e);
        ApiError::internal("Database error")
    })?;
    // One transaction: the files agree with one another.
    let files = conn.transaction(|c| files(c, &user.user_id))?;
    Ok(web::Json(CalendarExportResponse { files }))
}

pub fn configure(cfg: &mut web::ServiceConfig) {
    cfg.service(export_calendars);
}

#[derive(OpenApi)]
#[openapi(paths(export_calendars), components(schemas(CalendarExportResponse, CalendarExportFile)))]
pub struct CalendarExportApiDoc;

#[cfg(test)]
mod tests {
    use std::sync::Arc;

    use diesel::connection::SimpleConnection;
    use diesel::r2d2::{ConnectionManager, Pool};
    use diesel_migrations::MigrationHarness;

    use super::*;
    use crate::calendar::events::attendees::AttendeesRepository;
    use crate::calendar::events::dto::CreateEventRequest;
    use crate::calendar::events::repository::EventsRepository;
    use crate::calendar::events::service::EventsService;

    fn event(title: &str, start: &str, end: &str, zone: Option<&str>, rule: Option<&str>) -> CreateEventRequest {
        serde_json::from_value(serde_json::json!({
            "title": title, "startTime": start, "endTime": end, "allDay": false,
            "timezone": zone, "recurrenceRule": rule, "attendees": [],
        }))
        .unwrap()
    }

    #[test]
    fn everything_comes_out_as_files_another_calendar_can_read() {
        let pool: DbPool = Pool::builder()
            .max_size(1)
            .build(ConnectionManager::<SqliteConnection>::new(":memory:"))
            .unwrap();
        pool.get().unwrap().run_pending_migrations(crate::MIGRATIONS).unwrap();
        pool.get().unwrap().batch_execute(
            "INSERT INTO users (id, email, name, password_hash, created_at, role, totp_enabled) VALUES
               ('ada', 'ada@x.org', 'Ada', 'x', '2026-01-01 00:00:00', 'user', 0),
               ('bob', 'bob@x.org', 'Bob', 'x', '2026-01-01 00:00:00', 'user', 0);",
        ).unwrap();
        let user = |id: &str| AuthenticatedUser {
            user_id: id.into(), email: String::new(), token: String::new(), is_admin: false,
        };
        let events = EventsService::new(
            Arc::new(EventsRepository::new(pool.clone())),
            Arc::new(AttendeesRepository::new(pool.clone())),
        );
        let ada = user("ada");
        let paris = Some("Europe/Paris");
        events.create_event(&ada, event("Weekly", "2026-03-02T09:00:00Z", "2026-03-02T10:00:00Z", paris, Some("FREQ=WEEKLY"))).unwrap();
        events.create_event(&ada, event("Old", "2019-07-01T09:00:00Z", "2019-07-01T10:00:00Z", paris, None)).unwrap();
        events.create_event(&user("bob"), event("Bob's", "2026-03-02T09:00:00Z", "2026-03-02T10:00:00Z", None, None)).unwrap();
        let mut conn = pool.get().unwrap();
        conn.batch_execute(
            "INSERT INTO task_lists (id, user_id, name, created_at, updated_at) VALUES ('l', 'ada', 'Home', '2026-01-01 00:00:00', '2026-01-01 00:00:00');
             INSERT INTO tasks (id, user_id, title, done, created_at, updated_at) VALUES
               ('t1', 'ada', 'Paint, then dry', 0, '2026-01-01 00:00:00', '2026-01-01 00:00:00'),
               ('t2', 'ada', 'Loose', 1, '2026-01-01 00:00:00', '2026-01-01 00:00:00');
             INSERT INTO task_list_memberships (task_id, list_id) VALUES ('t1', 'l');
             INSERT INTO reminders (id, user_id, title, due_time, completed, created_at, updated_at) VALUES
               ('r', 'ada', 'Call', '2026-05-01 08:00:00', 0, '2026-01-01 00:00:00', '2026-01-01 00:00:00');",
        ).unwrap();

        let out = files(&mut conn, "ada").unwrap();
        let listed: Vec<_> = out.iter().map(|f| (f.name.as_str(), f.kind, f.count)).collect();
        assert_eq!(listed, [("Calendar", "calendar", 2), ("Home", "tasks", 1), ("Tasks", "tasks", 1), ("Reminders", "reminders", 1)]);

        let cal = ical::parse(&out[0].ics).unwrap();
        assert_eq!(cal.children_named("VEVENT").count(), 2);
        assert!(!out[0].ics.contains("Bob's"));
        // One zone for both events, covering the clock changes of each.
        let zones: Vec<_> = cal.children_named("VTIMEZONE").collect();
        assert_eq!(zones.len(), 1);
        let starts: Vec<String> = zones[0].children.iter().filter_map(|c| c.text("DTSTART")).collect();
        assert!(starts.iter().any(|s| s.starts_with("2019")) && starts.iter().any(|s| s.starts_with("2027")));

        assert!(out[1].ics.contains("SUMMARY:Paint\\, then dry"));
        assert!(out[2].ics.contains("STATUS:COMPLETED"));
        assert!(out[3].ics.contains("DUE:20260501T080000Z"));
    }
}
