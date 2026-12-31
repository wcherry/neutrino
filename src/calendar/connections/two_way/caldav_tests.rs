//! Two-way sync against a stand-in CalDAV server, through the services that the API uses. What the
//! engine does is tested with Google (`tests`); this is about files, and what must survive in them.

use super::fake_google::{at, stamp, starts};
use crate::calendar::connections::caldav;
use crate::calendar::connections::dto::TriggerSyncRequest;
use crate::calendar::connections::model::NewConnectionRecord;
use crate::calendar::connections::repository::ConnectionsRepository;
use crate::calendar::connections::service::ConnectionsService;
use crate::calendar::dav::ical;
use crate::calendar::dav::vevent;
use crate::calendar::events::attendees::AttendeesRepository;
use crate::calendar::events::dto::{EventResponse, ListEventsQuery, UpdateEventRequest};
use crate::calendar::events::repository::{DbPool, EventsRepository};
use crate::calendar::events::service::EventsService;
use crate::config::OAuthConfig;
use crate::shared::{ApiError, AuthenticatedUser};
use actix_web::{web, App, HttpRequest, HttpResponse, HttpServer};
use chrono::{Duration, NaiveDateTime, Utc};
use diesel::r2d2::{ConnectionManager, Pool};
use diesel::SqliteConnection;
use diesel_migrations::MigrationHarness;
use serde_json::json;
use std::collections::BTreeMap;
use std::sync::{Arc, Mutex};

const HOME: &str = "/77/calendars/home/";
const WORK: &str = "/77/calendars/work/";
/// Somebody else's, shared to be looked at.
const SHARED: &str = "/77/calendars/shared/";

#[derive(Default)]
struct State {
    /// By path: the etag's number, and the file.
    files: BTreeMap<String, (u64, String)>,
    version: u64,
    writes: Vec<String>,
    /// Do the next write, and then lose the answer to it.
    lose_answer: bool,
    /// Answer writes with this.
    refuse: Option<(u16, &'static str)>,
    /// Put this in place of the file at a path, just before the next write to it.
    meanwhile: Option<(String, String)>,
}

impl State {
    fn put(&mut self, path: &str, ics: String) {
        self.version += 1;
        self.files.insert(path.into(), (self.version, ics));
    }

    fn file(&self, uid: &str) -> String {
        let has = |f: &&(u64, String)| f.1.contains(&format!("UID:{uid}\r\n"));
        let found: Vec<_> = self.files.values().filter(has).collect();
        assert_eq!(found.len(), 1, "{uid}: {:?}", self.files);
        found[0].1.clone()
    }

    fn edit(&mut self, uid: &str, from: &str, to: &str) {
        let path = self.files.iter().find(|(_, f)| f.1.contains(&format!("UID:{uid}\r\n"))).unwrap().0.clone();
        let ics = self.files[&path].1.clone();
        assert!(ics.contains(from), "{from} in {ics}");
        self.put(&path, ics.replacen(from, to, 1));
    }

    /// Every occurrence, as "title @ start".
    fn shown(&self) -> Vec<String> {
        let mut out = vec![];
        for (_, ics) in self.files.values() {
            let s = vevent::parse_series(ics).unwrap_or_else(|e| panic!("{}: {ics}", e.0));
            for t in starts(s.master.start, s.rrule.as_deref()) {
                if s.exdates.contains(&t) {
                    continue;
                }
                let own = s.overrides.iter().find(|(o, _)| *o == t).map(|(_, f)| f);
                let e = own.unwrap_or(&s.master);
                out.push(format!("{} @ {}", e.title, stamp(if own.is_some() { e.start } else { t })));
            }
            let all = starts(s.master.start, s.rrule.as_deref());
            assert!(s.overrides.iter().all(|(o, _)| all.contains(o)), "changes a time that isn't there: {ics}");
        }
        out.sort();
        out
    }
}

async fn answer(req: HttpRequest, body: web::Bytes, state: web::Data<Arc<Mutex<State>>>) -> HttpResponse {
    let mut s = state.lock().unwrap();
    let xml = |inner: String| {
        HttpResponse::build(actix_web::http::StatusCode::from_u16(207).unwrap()).body(format!(
            r#"<?xml version="1.0"?><multistatus xmlns="DAV:" xmlns:C="urn:ietf:params:xml:ns:caldav">{inner}</multistatus>"#
        ))
    };
    let response = |href: &str, prop: &str| {
        format!("<response><href>{href}</href><propstat><prop>{prop}</prop><status>HTTP/1.1 200 OK</status></propstat></response>")
    };
    let path = req.path().to_string();
    let method = req.method().as_str().to_string();
    match (method.as_str(), path.as_str()) {
        ("PROPFIND", "/") => return xml(response("/", "<current-user-principal><href>/77/principal/</href></current-user-principal>")),
        ("PROPFIND", "/77/principal/") => {
            return xml(response(
                &path,
                "<C:calendar-home-set><href>/77/calendars/</href></C:calendar-home-set>\
                 <C:calendar-user-address-set><href>mailto:Ada@icloud.com</href><href>/77/principal/</href></C:calendar-user-address-set>",
            ))
        }
        ("PROPFIND", "/77/calendars/") => {
            let calendar = |path: &str, can: &str| {
                response(path, &format!("<resourcetype><collection/><C:calendar/></resourcetype><current-user-privilege-set><privilege><{can}/></privilege></current-user-privilege-set>"))
            };
            return xml(calendar(SHARED, "read") + &calendar(HOME, "write") + &calendar(WORK, "all"));
        }
        ("REPORT", _) => {
            let files = s.files.iter().filter(|(p, _)| p.starts_with(&path));
            return xml(files.map(|(p, (_, ics))| response(p, &format!("<C:calendar-data><![CDATA[{ics}]]></C:calendar-data>"))).collect());
        }
        ("GET", _) => {
            return match s.files.get(&path) {
                Some((v, ics)) => HttpResponse::Ok().insert_header(("ETag", format!("\"{v}\""))).body(ics.clone()),
                None => HttpResponse::NotFound().finish(),
            }
        }
        _ => {}
    }

    s.writes.push(format!("{method} {path}"));
    if let Some((p, ics)) = s.meanwhile.take() {
        s.put(&p, ics);
    }
    if let Some((status, says)) = s.refuse {
        return HttpResponse::build(actix_web::http::StatusCode::from_u16(status).unwrap()).body(says);
    }
    assert!(!path.starts_with(SHARED), "nothing is written there");
    let header = |name: &str| req.headers().get(name).map(|v| v.to_str().unwrap().to_string());
    let there = s.files.get(&path).map(|(v, _)| format!("\"{v}\""));
    let fits = match (header("If-Match"), header("If-None-Match")) {
        (Some(tag), None) => there == Some(tag),
        (None, Some(any)) => any == "*" && there.is_none(),
        _ => panic!("every write says what it replaces"),
    };
    if !fits {
        return HttpResponse::PreconditionFailed().finish();
    }
    if method == "PUT" {
        let ics = String::from_utf8(body.to_vec()).unwrap();
        ical::parse(&ics).unwrap();
        s.put(&path, ics);
    } else {
        assert_eq!(method, "DELETE");
        s.files.remove(&path);
    }
    if std::mem::take(&mut s.lose_answer) {
        return HttpResponse::ServiceUnavailable().finish();
    }
    HttpResponse::NoContent().finish()
}

struct Setup {
    server: Arc<Mutex<State>>,
    sync: ConnectionsService,
    events: EventsService,
    connections: Arc<ConnectionsRepository>,
    user: AuthenticatedUser,
    calendar: String,
}

/// An iCloud account that is connected and syncs one way.
fn connected() -> Setup {
    let pool: DbPool = Pool::builder()
        .max_size(1)
        .build(ConnectionManager::<SqliteConnection>::new(":memory:"))
        .unwrap();
    pool.get().unwrap().run_pending_migrations(crate::MIGRATIONS).unwrap();
    let server = Arc::new(Mutex::new(State::default()));
    let data = web::Data::new(server.clone());
    let http = HttpServer::new(move || App::new().app_data(data.clone()).default_service(web::to(answer)))
        .workers(1)
        .bind(("127.0.0.1", 0))
        .unwrap();
    let url = format!("http://{}", http.addrs()[0]);
    actix_web::rt::spawn(http.run());
    let repo = Arc::new(EventsRepository::new(pool.clone()));
    let connections = Arc::new(ConnectionsRepository::new(pool.clone()));
    let oauth = OAuthConfig {
        google_client_id: None,
        google_client_secret: None,
        google_redirect_uri: None,
        outlook_client_id: None,
        outlook_client_secret: None,
        outlook_redirect_uri: None,
        base_url: "http://localhost:8080".into(),
    };
    let sync = ConnectionsService::new(connections.clone(), repo.clone(), oauth);
    let now = Utc::now().naive_utc();
    sync.save(NewConnectionRecord {
        id: uuid::Uuid::new_v4().to_string(),
        user_id: "u1".into(),
        provider: "apple".into(),
        access_token: caldav::encode_credentials("ada@icloud.com", "abcd"),
        refresh_token: None,
        expires_at: None,
        sync_cursor: None,
        created_at: now,
        updated_at: now,
        email: Some("ada@icloud.com".into()),
        caldav_url: Some(url),
        two_way: false,
        can_write: true,
    })
    .unwrap();
    Setup {
        server,
        events: EventsService::new(repo.clone(), Arc::new(AttendeesRepository::new(pool))),
        sync,
        calendar: repo.provider_calendar_id("u1", "apple").unwrap(),
        connections,
        user: AuthenticatedUser { user_id: "u1".into(), email: String::new(), token: String::new(), is_admin: false },
    }
}

async fn both_ways() -> Setup {
    let s = connected();
    s.turn(true).await;
    s.sync().await;
    s
}

/// 19:00 UTC on a day next week, and that many weeks on.
fn next(week: i64) -> NaiveDateTime {
    (Utc::now().date_naive() + Duration::days(7) + Duration::weeks(week)).and_hms_opt(19, 0, 0).unwrap()
}

fn utc(t: NaiveDateTime) -> String {
    ical::utc_stamp(t)
}

/// A file as Apple writes one, with `lines` in the event.
fn file(uid: &str, title: &str, start: NaiveDateTime, lines: &str) -> String {
    let end = utc(start + Duration::hours(1));
    format!(
        "BEGIN:VCALENDAR\r\nVERSION:2.0\r\nPRODID:-//Apple Inc.//iOS 26//EN\r\nBEGIN:VEVENT\r\nUID:{uid}\r\n\
         SUMMARY:{title}\r\nDTSTART:{}\r\nDTEND:{end}\r\n{lines}END:VEVENT\r\nEND:VCALENDAR\r\n",
        utc(start)
    )
}

const ALARM: &str = "X-APPLE-TRAVEL-ADVISORY-BEHAVIOR:AUTOMATIC\r\nBEGIN:VALARM\r\nACTION:DISPLAY\r\nTRIGGER:-PT15M\r\nEND:VALARM\r\n";

impl Setup {
    async fn turn(&self, on: bool) {
        let id = self.connections.find_by_user("u1").unwrap()[0].id.clone();
        let r = self.sync.set_two_way(&self.user, &id, on, None).await.unwrap();
        assert_eq!((r.auth_url, r.connection.two_way), (None, on));
    }

    async fn sync(&self) {
        self.sync.trigger_sync(&self.user, TriggerSyncRequest { connection_id: None }).await.unwrap();
    }

    fn there<T>(&self, f: impl FnOnce(&mut State) -> T) -> T {
        f(&mut self.server.lock().unwrap())
    }

    fn writes(&self) -> Vec<String> {
        self.there(|s| std::mem::take(&mut s.writes))
    }

    fn all(&self) -> Vec<EventResponse> {
        let query = ListEventsQuery { exceptions: true, ..Default::default() };
        self.events.list_events(&self.user, query).unwrap().events
    }

    fn find(&self, title: &str) -> EventResponse {
        let mut found: Vec<_> =
            self.all().into_iter().filter(|e| e.title == title && e.recurring_event_id.is_none()).collect();
        assert_eq!(found.len(), 1, "{title}: {found:?}");
        found.pop().unwrap()
    }

    fn shown(&self) -> Vec<String> {
        let all = self.all();
        let mut out = vec![];
        for e in all.iter().filter(|e| e.recurring_event_id.is_none()) {
            for t in starts(at(&e.start_time), e.recurrence_rule.as_deref().filter(|r| !r.is_empty())) {
                let own = all.iter().find(|x| {
                    x.recurring_event_id.as_ref() == Some(&e.id) && x.original_start_time.as_deref() == Some(&stamp(t))
                });
                match own {
                    Some(x) if x.cancelled => {}
                    Some(x) => out.push(format!("{} @ {}", x.title, x.start_time)),
                    None => out.push(format!("{} @ {}", e.title, stamp(t))),
                }
            }
        }
        out.sort();
        out
    }

    /// Both sides show the same, and syncing again changes nothing on either.
    async fn settled(&self) -> Vec<String> {
        assert_eq!(self.shown(), self.there(|s| s.shown()));
        let stored = || {
            let mut all: Vec<String> = self.all().iter().map(|e| format!("{e:?}")).collect();
            all.sort();
            all
        };
        let (writes, here) = (self.there(|s| s.writes.len()), stored());
        self.sync().await;
        self.sync().await;
        assert_eq!(self.there(|s| s.writes[writes..].to_vec()), [] as [String; 0]);
        assert_eq!(here, stored());
        self.shown()
    }

    fn add(&self, title: &str, start: NaiveDateTime, more: serde_json::Value) -> EventResponse {
        let mut req = json!({
            "title": title, "startTime": stamp(start), "endTime": stamp(start + Duration::hours(1)),
            "calendarId": self.calendar, "attendees": [], "allDay": false,
        });
        req.as_object_mut().unwrap().extend(more.as_object().unwrap().clone());
        self.events.create_event(&self.user, serde_json::from_value(req).unwrap()).unwrap()
    }

    fn change(&self, id: &str, changes: serde_json::Value) -> Result<EventResponse, ApiError> {
        self.events.update_event(&self.user, id, update(changes))
    }

    fn write_error(&self) -> Option<String> {
        self.connections.find_by_user("u1").unwrap()[0].write_error.clone()
    }
}

fn update(changes: serde_json::Value) -> UpdateEventRequest {
    serde_json::from_value(changes).unwrap()
}

#[actix_web::test]
async fn turning_it_on_writes_nothing_and_makes_no_duplicates() {
    let s = connected();
    s.there(|f| {
        f.put(&format!("{HOME}a.ics"), file("a", "Dentist", next(0), ALARM));
        let deleted = format!("RRULE:FREQ=WEEKLY;COUNT=4\r\nEXDATE:{}\r\n", utc(next(2)));
        f.put(&format!("{WORK}b.ics"), file("b", "Class", next(0), &deleted));
    });
    s.sync().await;
    s.turn(true).await;
    s.sync().await;
    assert_eq!(s.settled().await.len(), 4);
    assert_eq!(s.writes(), [] as [String; 0]);
    // One of them is in a calendar that somebody else shares, too. Ours is the one that is meant.
    let copy = format!("{SHARED}a2.ics");
    let before = s.shown();
    s.there(|f| f.put(&copy, file("a", "Dentist (copy)", next(0), "")));
    s.sync().await;
    assert_eq!(s.shown(), before);
    assert!(!s.find("Dentist").read_only);
    s.there(|f| f.files.remove(&copy));
    // And off again.
    s.turn(false).await;
    s.sync().await;
    assert_eq!(s.shown(), s.there(|f| f.shown()));
}

#[actix_web::test]
async fn events_made_changed_and_deleted_here_are_there() {
    let s = both_ways().await;
    let made = s.add(
        "Lunch, with Bo; maybe",
        next(0),
        json!({ "timezone": "Europe/Paris", "location": "Café", "description": "One\nTwo" }),
    );
    s.sync().await;
    s.settled().await;
    let writes = s.writes();
    assert_eq!(writes.len(), 1);
    // The first calendar that can be written to.
    assert!(writes[0].starts_with(&format!("PUT {HOME}")), "{writes:?}");
    let ics = s.there(|f| f.files.values().next().unwrap().1.clone());
    for line in ["SUMMARY:Lunch\\, with Bo\\; maybe\r\n", "DESCRIPTION:One\\nTwo\r\n", "DTSTART;TZID=Europe/Paris:", "BEGIN:VTIMEZONE\r\n"] {
        assert!(ics.contains(line), "{line} in {ics}");
    }

    s.change(&made.id, json!({ "title": "Brunch", "location": "" })).unwrap();
    s.sync().await;
    assert_eq!(s.settled().await, [format!("Brunch @ {}", stamp(next(0)))]);
    assert!(!s.there(|f| f.files.values().next().unwrap().1.contains("LOCATION")));

    s.events.delete_event(&s.user, &made.id).unwrap();
    s.sync().await;
    assert!(s.settled().await.is_empty());
}

#[actix_web::test]
async fn a_change_leaves_the_rest_of_the_file_as_it_was() {
    let s = both_ways().await;
    let zoned = format!(
        "BEGIN:VCALENDAR\r\nVERSION:2.0\r\nBEGIN:VTIMEZONE\r\nTZID:Romance Standard Time\r\nEND:VTIMEZONE\r\nBEGIN:VEVENT\r\nUID:a\r\n\
         SUMMARY;LANGUAGE=en:Dentist\r\nDTSTART;TZID=Romance Standard Time:{0}T090000\r\nDURATION:PT1H\r\nSEQUENCE:4\r\n\
         LOCATION:Main St 1\r\nX-APPLE-STRUCTURED-LOCATION;VALUE=URI:geo:1,2\r\n{ALARM}END:VEVENT\r\nEND:VCALENDAR\r\n",
        next(0).format("%Y%m%d")
    );
    s.there(|f| f.put(&format!("{HOME}a.ics"), zoned));
    s.sync().await;
    let here = s.find("Dentist");
    s.change(&here.id, json!({ "title": "Dentist!" })).unwrap();
    s.sync().await;
    let ics = s.there(|f| f.file("a"));
    for line in ["SUMMARY:Dentist!", "DURATION:PT1H", "SEQUENCE:4", "geo:1,2", "TRIGGER:-PT15M", "X-APPLE-TRAVEL", "Time:"] {
        assert!(ics.contains(line), "{line} in {ics}");
    }
    // Its zone is one that only its own file explains. Moved by an hour, it stays in that zone.
    let start = at(&here.start_time) + Duration::hours(1);
    s.change(&here.id, json!({ "startTime": stamp(start), "endTime": stamp(start + Duration::hours(1)), "location": "Elsewhere" }))
        .unwrap();
    s.sync().await;
    s.settled().await;
    let ics = s.there(|f| f.file("a"));
    let day = next(0).format("%Y%m%d");
    for line in [&format!("DTSTART;TZID=Romance Standard Time:{day}T100000\r\n"), "SEQUENCE:5\r\n", "TRIGGER:-PT15M", "LOCATION:Elsewhere\r\n"] {
        assert!(ics.contains(line), "{line} in {ics}");
    }
    assert!(!ics.contains("DURATION") && !ics.contains("geo:"), "{ics}");
}

#[actix_web::test]
async fn an_all_day_series_keeps_its_days() {
    let s = both_ways().await;
    let day = next(0).date();
    let made = s.add("Trip", day.and_hms_opt(0, 0, 0).unwrap(), json!({
        "allDay": true, "endTime": stamp((day + Duration::days(1)).and_hms_opt(23, 59, 59).unwrap()),
        "recurrenceRule": format!("FREQ=WEEKLY;UNTIL={}T235959Z", (day + Duration::weeks(2)).format("%Y%m%d")),
    }));
    s.events.cancel_occurrence(&s.user, &made.id, &stamp((day + Duration::weeks(1)).and_hms_opt(0, 0, 0).unwrap())).unwrap();
    s.sync().await;
    assert_eq!(s.settled().await.len(), 2);
    let ics = s.there(|f| f.files.values().next().unwrap().1.clone());
    let d = |n: i64| (day + Duration::days(n)).format("%Y%m%d").to_string();
    for line in [
        format!("DTSTART;VALUE=DATE:{}\r\n", d(0)),
        format!("DTEND;VALUE=DATE:{}\r\n", d(2)),
        format!("UNTIL={}\r\n", d(14)),
        format!("EXDATE;VALUE=DATE:{}\r\n", d(7)),
    ] {
        assert!(ics.contains(&line), "{line} in {ics}");
    }
}

#[actix_web::test]
async fn occurrences_go_both_ways() {
    let s = both_ways().await;
    let made = s.add("Class", next(0), json!({ "recurrenceRule": "FREQ=WEEKLY;COUNT=5", "timezone": "America/New_York" }));
    s.events.edit_occurrence(&s.user, &made.id, &stamp(next(1)), update(json!({ "title": "Exam" }))).unwrap();
    s.events.cancel_occurrence(&s.user, &made.id, &stamp(next(2))).unwrap();
    s.sync().await;
    assert_eq!(s.there(|f| f.files.len()), 1, "a series is one file");
    assert_eq!(s.settled().await.len(), 4);

    // There: another one is changed, the exam is an ordinary class again, and so is the one that
    // was deleted.
    s.there(|f| {
        let path = f.files.keys().next().unwrap().clone();
        let mut cal = ical::parse(&f.files[&path].1).unwrap();
        cal.children.retain(|c| c.prop("RECURRENCE-ID").is_none());
        let series = cal.children.iter_mut().find(|c| c.name == "VEVENT").unwrap();
        series.props.retain(|p| p.name != "EXDATE");
        let mut own = series.clone();
        own.props.retain(|p| !["RRULE", "SUMMARY"].contains(&p.name.as_str()));
        own.push("SUMMARY", &[], "Outing");
        own.push("RECURRENCE-ID", &[], &utc(next(3)));
        cal.children.push(own);
        f.put(&path, cal.to_ics());
    });
    s.sync().await;
    let shown = s.settled().await;
    assert_eq!(shown.iter().filter(|e| e.starts_with("Class")).count(), 4);
    assert_eq!(shown.len(), 5);

    // Deleted there, and put back here.
    let deleted = format!("EXDATE:{}\r\nRRULE:", utc(next(4)));
    let uid = s.there(|f| ical::parse(&f.files.values().next().unwrap().1).unwrap().children_named("VEVENT").next().unwrap().text("UID").unwrap());
    s.there(|f| f.edit(&uid, "RRULE:", &deleted));
    s.sync().await;
    assert_eq!(s.settled().await.len(), 4);
}

#[actix_web::test]
async fn an_occurrence_changed_here_and_reset_there_keeps_the_change() {
    let s = both_ways().await;
    let made = s.add("Class", next(0), json!({ "recurrenceRule": "FREQ=WEEKLY;COUNT=3" }));
    let own = s.events.edit_occurrence(&s.user, &made.id, &stamp(next(1)), update(json!({ "title": "Exam" }))).unwrap();
    s.sync().await;
    s.there(|f| {
        let path = f.files.keys().next().unwrap().clone();
        let mut cal = ical::parse(&f.files[&path].1).unwrap();
        cal.children.retain(|c| c.prop("RECURRENCE-ID").is_none());
        f.put(&path, cal.to_ics());
    });
    s.change(&own.id, json!({ "location": "Room 2" })).unwrap();
    s.sync().await;
    assert!(s.settled().await.contains(&format!("Exam @ {}", stamp(next(1)))));
    assert!(s.there(|f| f.files.values().next().unwrap().1.contains("LOCATION:Room 2")));
}

#[actix_web::test]
async fn moving_and_ending_a_series_takes_its_occurrences_along() {
    let s = both_ways().await;
    let day = |n: i64| next(0) + Duration::days(n);
    let made = s.add("Run", day(0), json!({ "recurrenceRule": "FREQ=DAILY;COUNT=7" }));
    for (n, title) in [(2, "Race"), (3, "Rest")] {
        s.events.edit_occurrence(&s.user, &made.id, &stamp(day(n)), update(json!({ "title": title }))).unwrap();
    }
    s.events.cancel_occurrence(&s.user, &made.id, &stamp(day(5))).unwrap();
    s.sync().await;
    s.settled().await;
    s.change(&made.id, json!({ "startTime": stamp(day(1)), "endTime": stamp(day(1) + Duration::hours(1)) })).unwrap();
    s.sync().await;
    let mut expected: Vec<String> = [(1, "Run"), (2, "Run"), (3, "Race"), (4, "Rest"), (5, "Run"), (7, "Run")]
        .map(|(n, title)| format!("{title} @ {}", stamp(day(n))))
        .into();
    expected.sort();
    assert_eq!(s.settled().await, expected);

    s.events.delete_event_from(&s.user, &made.id, Some(&stamp(day(4)))).unwrap();
    s.sync().await;
    assert_eq!(s.settled().await.len(), 3);
}

#[actix_web::test]
async fn changes_on_both_sides_are_both_kept() {
    let s = both_ways().await;
    let path = format!("{HOME}a.ics");
    s.there(|f| f.put(&path, file("a", "Dentist", next(0), "")));
    s.sync().await;
    let here = s.find("Dentist");
    s.change(&here.id, json!({ "location": "Main St" })).unwrap();
    s.there(|f| f.edit("a", "SUMMARY:Dentist", "SUMMARY:Orthodontist"));
    s.sync().await;
    s.settled().await;
    assert!(s.there(|f| f.file("a")).contains("SUMMARY:Orthodontist\r\n"));
    assert!(s.there(|f| f.file("a")).contains("LOCATION:Main St\r\n"));

    // Changed between being read and being written: read again, and nothing is written over.
    s.change(&here.id, json!({ "location": "High St" })).unwrap();
    s.there(|f| f.meanwhile = Some((path.clone(), file("a", "Surgeon", next(0), "LOCATION:Main St\r\n"))));
    s.sync().await;
    s.settled().await;
    let ics = s.there(|f| f.file("a"));
    assert!(ics.contains("SUMMARY:Surgeon\r\n") && ics.contains("LOCATION:High St\r\n"), "{ics}");
}

#[actix_web::test]
async fn an_event_moved_to_another_calendar_there_is_still_the_same_event() {
    let s = both_ways().await;
    s.there(|f| f.put(&format!("{HOME}a.ics"), file("a", "Dentist", next(0), "")));
    s.sync().await;
    let here = s.find("Dentist");
    s.there(|f| {
        f.files.clear();
        f.put(&format!("{WORK}other-name.ics"), file("a", "Dentist", next(0), ""));
    });
    // Changed here before the move has been read.
    s.change(&here.id, json!({ "title": "Dentist!" })).unwrap();
    s.sync.send_changes().await;
    assert_eq!(s.settled().await.len(), 1);
    assert_eq!(s.find("Dentist!").id, here.id);
    // Deleted there.
    s.there(|f| f.files.clear());
    s.sync().await;
    assert!(s.settled().await.is_empty());
}

#[actix_web::test]
async fn an_answer_that_never_came_makes_no_second_event() {
    let s = both_ways().await;
    s.add("Lunch", next(0), json!({}));
    s.there(|f| f.lose_answer = true);
    let lost = s.sync.trigger_sync(&s.user, TriggerSyncRequest { connection_id: None }).await;
    assert!(lost.is_err());
    s.sync().await;
    assert_eq!(s.settled().await.len(), 1);
    let id = s.find("Lunch").id;
    s.change(&id, json!({ "title": "Brunch" })).unwrap();
    s.there(|f| f.lose_answer = true);
    let lost = s.sync.trigger_sync(&s.user, TriggerSyncRequest { connection_id: None }).await;
    assert!(lost.is_err());
    s.sync().await;
    assert_eq!(s.settled().await, [format!("Brunch @ {}", stamp(next(0)))]);
}

#[actix_web::test]
async fn what_belongs_to_somebody_else_cannot_be_changed() {
    let s = both_ways().await;
    let meeting = |by: &str| format!("ORGANIZER;CN=Bo:{by}\r\nATTENDEE:mailto:ada@icloud.com\r\nATTENDEE:mailto:bo@example.com\r\n");
    s.there(|f| {
        f.put(&format!("{HOME}a.ics"), file("a", "Bo's meeting", next(0), &meeting("mailto:bo@example.com")));
        f.put(&format!("{HOME}b.ics"), file("b", "My meeting", next(0), &meeting("mailto:ADA@icloud.com")));
        f.put(&format!("{HOME}c.ics"), file("c", "By principal", next(0), &meeting("/77/principal/")));
        f.put(&format!("{SHARED}d.ics"), file("d", "Bin day", next(0), ""));
        // Invited to one occurrence of a series that isn't here.
        f.put(&format!("{HOME}e.ics"), file("e", "Guest talk", next(0), &format!("RECURRENCE-ID:{}\r\n", utc(next(0)))));
    });
    s.sync().await;
    let read_only: Vec<String> = s.all().into_iter().filter(|e| e.read_only).map(|e| e.title).collect();
    let mut read_only = read_only;
    read_only.sort();
    assert_eq!(read_only, ["Bin day", "Bo's meeting", "Guest talk"]);
    assert_eq!(s.change(&s.find("Bin day").id, json!({ "title": "x" })).unwrap_err().status, 403);
    s.change(&s.find("My meeting").id, json!({ "title": "Ours" })).unwrap();
    s.sync().await;
    assert_eq!(s.writes(), [format!("PUT {HOME}b.ics")]);
    let ics = s.there(|f| f.file("b"));
    assert!(ics.contains("ATTENDEE:mailto:bo@example.com\r\n"), "{ics}");
}

#[actix_web::test]
async fn what_the_server_refuses_is_put_back_and_said() {
    let s = both_ways().await;
    s.there(|f| f.put(&format!("{HOME}a.ics"), file("a", "Dentist", next(0), "")));
    s.sync().await;
    let id = s.find("Dentist").id;
    s.there(|f| f.refuse = Some((403, "<error><C:valid-calendar-data/></error>")));
    s.change(&id, json!({ "title": "Nope" })).unwrap();
    s.sync().await;
    assert_eq!(s.find("Dentist").id, id);
    assert!(s.write_error().unwrap().starts_with("Apple Calendar didn’t accept the change"));
    assert!(!s.find("Dentist").read_only, "it was that change, not the event");

    // Trouble at the server is not a refusal: the change is kept, and sent later.
    s.there(|f| f.refuse = Some((507, "")));
    s.change(&id, json!({ "title": "Later" })).unwrap();
    assert!(s.sync.trigger_sync(&s.user, TriggerSyncRequest { connection_id: None }).await.is_err());
    s.there(|f| f.refuse = None);
    s.sync().await;
    assert_eq!(s.settled().await, [format!("Later @ {}", stamp(next(0)))]);

    s.there(|f| f.refuse = Some((403, "")));
    s.events.delete_event(&s.user, &id).unwrap();
    s.sync().await;
    assert!(s.find("Later").read_only);
}
