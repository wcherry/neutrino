//! Two-way sync against a stand-in Microsoft Graph, through the services that the API uses. It tells
//! as little as Graph promises to: a delta names occurrences and not their series, and of what was
//! deleted it gives an id and nothing else.

use super::fake_google::{at, stamp, starts};
use super::{recurrence, windows_zones};
use crate::calendar::connections::dto::TriggerSyncRequest;
use crate::calendar::connections::model::NewConnectionRecord;
use crate::calendar::connections::repository::ConnectionsRepository;
use crate::calendar::connections::service::ConnectionsService;
use crate::calendar::dav::ical;
use crate::calendar::events::attendees::AttendeesRepository;
use crate::calendar::events::dto::{EventResponse, ListEventsQuery, UpdateEventRequest};
use crate::calendar::events::repository::{DbPool, EventsRepository};
use crate::calendar::events::service::EventsService;
use crate::config::OAuthConfig;
use crate::shared::{ApiError, AuthenticatedUser};
use actix_web::{web, App, HttpRequest, HttpResponse, HttpServer};
use chrono::{Duration, NaiveDateTime, TimeZone, Utc};
use chrono_tz::Tz;
use diesel::r2d2::{ConnectionManager, Pool};
use diesel::SqliteConnection;
use diesel_migrations::MigrationHarness;
use serde_json::{json, Value};
use std::collections::{BTreeMap, BTreeSet};
use std::sync::{Arc, Mutex};

#[derive(Default)]
struct State {
    /// Events and series, by id, with times in the zone they were written in.
    events: BTreeMap<String, Value>,
    /// The changed occurrences of a series, by its id and when they were to start.
    changed: BTreeMap<(String, NaiveDateTime), Value>,
    deleted: BTreeSet<(String, NaiveDateTime)>,
    /// What each change made a delta say.
    log: Vec<Value>,
    writes: Vec<String>,
    reads: usize,
    lose_answer: bool,
    refuse: Option<(u16, &'static str)>,
    /// The next delta link given is too old.
    forget_links: bool,
    made: usize,
}

fn zone(name: &str) -> Tz {
    windows_zones::ZONES.iter().find(|(w, _)| *w == name).map_or(name, |(_, i)| i).parse().unwrap()
}

fn utc_of(t: &Value) -> NaiveDateTime {
    ical::from_local(zone(t["timeZone"].as_str().unwrap()), t["dateTime"].as_str().unwrap().parse().unwrap()).unwrap()
}

fn time(t: NaiveDateTime) -> Value {
    json!({ "dateTime": t.format("%Y-%m-%dT%H:%M:%S.0000000").to_string(), "timeZone": "UTC" })
}

impl State {
    fn all_day(e: &Value) -> bool {
        e["isAllDay"] == true
    }

    /// In UTC, or a day for an all-day event.
    fn times(e: &Value) -> (NaiveDateTime, NaiveDateTime) {
        if Self::all_day(e) {
            let day = |t: &Value| t["dateTime"].as_str().unwrap().parse().unwrap();
            return (day(&e["start"]), day(&e["end"]));
        }
        (utc_of(&e["start"]), utc_of(&e["end"]))
    }

    fn occurrences(&self, id: &str) -> Vec<NaiveDateTime> {
        let e = &self.events[id];
        let rule = (!e["recurrence"].is_null()).then(|| {
            recurrence::to_rrule(&e["recurrence"], Self::all_day(e), zone(e["start"]["timeZone"].as_str().unwrap())).unwrap()
        });
        starts(Self::times(e).0, rule.as_deref())
    }

    /// An event the way it is given: times in UTC, and the zone beside them.
    fn given(&self, id: &str, e: &Value) -> Value {
        let mut out = e.clone();
        let (start, end) = Self::times(e);
        out["id"] = json!(id);
        out["originalStartTimeZone"] = e["start"]["timeZone"].clone();
        out["start"] = time(start);
        out["end"] = time(end);
        out
    }

    fn occurrence(&self, series: &str, t: NaiveDateTime) -> Value {
        let key = (series.to_string(), t);
        let zone_name = self.events[series]["start"]["timeZone"].clone();
        let (kind, mut e) = match self.changed.get(&key) {
            Some(own) => ("exception", self.given("", own)),
            None => {
                let mut e = self.given("", &self.events[series]);
                let (start, end) = Self::times(&self.events[series]);
                e["start"] = time(t);
                e["end"] = time(t + (end - start));
                ("occurrence", e)
            }
        };
        e["originalStartTimeZone"] = zone_name;
        e["id"] = json!(self.occurrence_id(series, t));
        e["type"] = json!(kind);
        e["seriesMasterId"] = json!(series);
        e["originalStart"] = json!(stamp(t));
        e.as_object_mut().unwrap().remove("recurrence");
        e
    }

    /// Different once it is changed, so nothing may rely on it.
    fn occurrence_id(&self, series: &str, t: NaiveDateTime) -> String {
        let kind = if self.changed.contains_key(&(series.to_string(), t)) { "EXC" } else { "OCC" };
        format!("{kind}.{series}.{}", ical::utc_stamp(t))
    }

    fn told(&mut self, id: &str) {
        let items: Vec<Value> = if self.events[id]["recurrence"].is_null() {
            vec![json!({ "id": id, "type": "singleInstance" })]
        } else {
            let live = |t: &NaiveDateTime| !self.deleted.contains(&(id.to_string(), *t));
            self.occurrences(id).into_iter().filter(live).map(|t| self.occurrence(id, t)).collect()
        };
        self.log.extend(items);
    }

    /// As if done in Outlook itself.
    fn put(&mut self, id: &str, e: Value) {
        let mut all = json!({ "isOrganizer": true, "isAllDay": false, "showAs": "busy", "recurrence": null });
        all.as_object_mut().unwrap().extend(e.as_object().unwrap().clone());
        self.events.insert(id.into(), all);
        self.told(id);
    }

    fn edit(&mut self, id: &str, changes: &Value) {
        let e = self.events.get_mut(id).unwrap();
        e.as_object_mut().unwrap().extend(changes.as_object().unwrap().clone());
        e["lastModifiedDateTime"] = json!(Utc::now().format("%Y-%m-%dT%H:%M:%S%.6fZ").to_string());
        if !changes["recurrence"].is_null() || !changes["start"].is_null() {
            self.changed.retain(|(s, _), _| s != id);
            self.deleted.retain(|(s, _)| s != id);
        }
        self.told(id);
    }

    fn edit_occurrence(&mut self, series: &str, t: NaiveDateTime, changes: &Value) {
        let mut own = self.occurrence(series, t);
        own.as_object_mut().unwrap().extend(changes.as_object().unwrap().clone());
        self.changed.insert((series.into(), t), own);
        self.told(series);
    }

    fn delete(&mut self, id: &str) {
        let gone: Vec<String> = match self.events[id]["recurrence"].is_null() {
            true => vec![id.to_string()],
            false => self.occurrences(id).into_iter().map(|t| self.occurrence_id(id, t)).collect(),
        };
        self.log.extend(gone.into_iter().map(|id| json!({ "id": id, "@removed": { "reason": "deleted" } })));
        self.events.remove(id);
        self.changed.retain(|(s, _), _| s != id);
        self.deleted.retain(|(s, _)| s != id);
    }

    fn delete_occurrence(&mut self, series: &str, t: NaiveDateTime) {
        let id = self.occurrence_id(series, t);
        self.log.push(json!({ "id": id, "@removed": { "reason": "deleted" } }));
        self.changed.remove(&(series.to_string(), t));
        self.deleted.insert((series.into(), t));
    }

    /// Which occurrence an id names.
    fn named(&self, id: &str) -> Option<(String, NaiveDateTime)> {
        let all = self.events.keys().flat_map(|s| self.occurrences(s).into_iter().map(move |t| (s.clone(), t)));
        all.into_iter().find(|(s, t)| !self.deleted.contains(&(s.clone(), *t)) && self.occurrence_id(s, *t) == id)
    }

    fn shown(&self) -> Vec<String> {
        let mut out = vec![];
        for (id, e) in &self.events {
            for t in self.occurrences(id) {
                if self.deleted.contains(&(id.clone(), t)) {
                    continue;
                }
                let (e, start) = match self.changed.get(&(id.clone(), t)) {
                    Some(own) => (own, Self::times(own).0),
                    None => (e, t),
                };
                out.push(format!("{} @ {}", e["subject"].as_str().unwrap(), stamp(start)));
            }
        }
        out.sort();
        out
    }

    fn whole(&self, id: &str) -> Value {
        let e = &self.events[id];
        let mut out = self.given(id, e);
        if !e["recurrence"].is_null() {
            let zone = zone(e["start"]["timeZone"].as_str().unwrap());
            let day = |t: &NaiveDateTime| if Self::all_day(e) { t.date() } else { zone.from_utc_datetime(t).date_naive() };
            out["type"] = json!("seriesMaster");
            out["cancelledOccurrences"] =
                self.deleted.iter().filter(|(s, _)| s == id).map(|(_, t)| json!(format!("OID.{id}.{}", day(t)))).collect();
            out["exceptionOccurrences"] =
                self.changed.keys().filter(|(s, _)| s == id).map(|(_, t)| self.occurrence(id, *t)).collect();
        }
        out
    }
}

fn refused(status: u16, code: &str) -> HttpResponse {
    HttpResponse::build(actix_web::http::StatusCode::from_u16(status).unwrap()).json(json!({ "error": { "code": code } }))
}

async fn answer(req: HttpRequest, body: web::Bytes, state: web::Data<Arc<Mutex<State>>>) -> HttpResponse {
    let mut s = state.lock().unwrap();
    let query = web::Query::<BTreeMap<String, String>>::from_query(req.query_string()).unwrap().into_inner();
    let path: Vec<&str> = req.path().split('/').filter(|p| !p.is_empty()).collect();
    let method = req.method().as_str();
    let here = format!("http://{}", req.connection_info().host());
    if method == "GET" {
        s.reads += 1;
        return match path.as_slice() {
            ["me", "calendarView", "delta"] => {
                let link = format!("{here}/me/calendarView/delta?$deltatoken={}", s.log.len());
                let items: Vec<Value> = match query.get("$deltatoken") {
                    Some(_) if std::mem::take(&mut s.forget_links) => return refused(410, "syncStateNotFound"),
                    Some(n) => s.log[n.parse().unwrap()..].to_vec(),
                    None => {
                        assert!(query.contains_key("startDateTime") && query.contains_key("endDateTime"));
                        let all: Vec<_> = s.events.keys().flat_map(|id| s.occurrences(id).into_iter().map(move |t| (id, t))).collect();
                        let live = all.into_iter().filter(|(id, t)| !s.deleted.contains(&(id.to_string(), *t)));
                        live.map(|(id, t)| match s.events[id]["recurrence"].is_null() {
                            true => s.given(id, &s.events[id]),
                            false => s.occurrence(id, t),
                        })
                        .collect()
                    }
                };
                HttpResponse::Ok().json(json!({ "value": items, "@odata.deltaLink": link }))
            }
            ["me", "calendar", "events"] => {
                // Two to a page.
                let skip: usize = query.get("$skip").map_or(0, |n| n.parse().unwrap());
                let all: Vec<Value> = s.events.iter().map(|(id, e)| s.given(id, e)).collect();
                let mut page = json!({ "value": all.iter().skip(skip).take(2).collect::<Vec<_>>() });
                if skip + 2 < all.len() {
                    page["@odata.nextLink"] = json!(format!("{here}/me/calendar/events?$skip={}", skip + 2));
                }
                HttpResponse::Ok().json(page)
            }
            ["me", "events", id] => {
                assert_eq!(query["$expand"], "exceptionOccurrences");
                match s.events.contains_key(*id) {
                    true => HttpResponse::Ok().json(s.whole(id)),
                    false if id.starts_with("AAMk") => refused(404, "ErrorItemNotFound"),
                    false => refused(400, "ErrorInvalidIdMalformed"),
                }
            }
            ["me", "events", id, "instances"] => {
                let (from, to) = (at(&query["startDateTime"]), at(&query["endDateTime"]));
                let live = s.occurrences(id).into_iter().filter(|t| !s.deleted.contains(&(id.to_string(), *t)));
                let items: Vec<Value> = live.filter(|t| *t >= from && *t <= to).map(|t| s.occurrence(id, t)).collect();
                HttpResponse::Ok().json(json!({ "value": items }))
            }
            _ => panic!("GET {}", req.path()),
        };
    }

    let sent: Value = serde_json::from_slice(&body).unwrap_or_default();
    s.writes.push(format!("{method} {} {}", path[1..].join("/"), sent.as_object().map_or(String::new(), |o| o.keys().cloned().collect::<Vec<_>>().join(","))));
    if let Some((status, code)) = s.refuse {
        return refused(status, code);
    }
    let answer = match (method, path.as_slice()) {
        ("POST", ["me", "calendar", "events"]) => {
            let key = sent["transactionId"].as_str().expect("so that a retry makes no second event").to_string();
            if s.events.values().any(|e| e["transactionId"] == key) {
                return refused(409, "ErrorDuplicateTransactionId");
            }
            s.made += 1;
            let id = format!("AAMkmade{}=", s.made);
            s.put(&id, sent);
            HttpResponse::Created().json(s.whole(&id))
        }
        ("PATCH", ["me", "events", id]) => match (s.events.contains_key(*id), s.named(id)) {
            (true, _) => {
                s.edit(id, &sent);
                HttpResponse::Ok().json(json!({}))
            }
            (_, Some((series, t))) => {
                assert!(sent["recurrence"].is_null());
                s.edit_occurrence(&series, t, &sent);
                HttpResponse::Ok().json(json!({}))
            }
            _ => refused(404, "ErrorItemNotFound"),
        },
        ("DELETE", ["me", "events", id]) => {
            match (s.events.contains_key(*id), s.named(id)) {
                (true, _) => s.delete(id),
                (_, Some((series, t))) => s.delete_occurrence(&series, t),
                _ => return refused(404, "ErrorItemNotFound"),
            }
            HttpResponse::NoContent().finish()
        }
        _ => panic!("{method} {}", req.path()),
    };
    if std::mem::take(&mut s.lose_answer) {
        return refused(503, "serviceNotAvailable");
    }
    answer
}

struct Setup {
    server: Arc<Mutex<State>>,
    sync: ConnectionsService,
    events: EventsService,
    connections: Arc<ConnectionsRepository>,
    user: AuthenticatedUser,
    calendar: String,
}

/// An Outlook account that is connected and syncs one way.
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
        outlook_client_id: Some("client".into()),
        outlook_client_secret: Some("secret".into()),
        outlook_redirect_uri: None,
        base_url: "http://localhost:8080".into(),
    };
    let sync = ConnectionsService::new(connections.clone(), repo.clone(), oauth).with_outlook_api(&url);
    let now = Utc::now().naive_utc();
    sync.save(NewConnectionRecord {
        id: uuid::Uuid::new_v4().to_string(),
        user_id: "u1".into(),
        provider: "outlook".into(),
        access_token: "token".into(),
        refresh_token: None,
        expires_at: None,
        sync_cursor: None,
        created_at: now,
        updated_at: now,
        email: Some("ada@example.com".into()),
        caldav_url: None,
        two_way: false,
        can_write: true,
    })
    .unwrap();
    Setup {
        server,
        events: EventsService::new(repo.clone(), Arc::new(AttendeesRepository::new(pool))),
        sync,
        calendar: repo.provider_calendar_id("u1", "outlook").unwrap(),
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

fn timed(title: &str, start: NaiveDateTime) -> Value {
    json!({ "subject": title, "start": time(start), "end": time(start + Duration::hours(1)) })
}

fn weekly(title: &str, count: u32) -> Value {
    let mut e = timed(title, next(0));
    let days = [next(0).format("%A").to_string().to_lowercase()];
    e["recurrence"] = json!({
        "pattern": { "type": "weekly", "interval": 1, "daysOfWeek": days, "firstDayOfWeek": "sunday" },
        "range": { "type": "numbered", "numberOfOccurrences": count, "startDate": next(0).date().to_string() },
    });
    e
}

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
    s.there(|g| {
        g.put("AAMka=", timed("Dentist", next(0)));
        g.put("AAMkb=", timed("Lunch", next(1)));
        g.put("AAMkc=", weekly("Class", 4));
        g.delete_occurrence("AAMkc=", next(2));
        g.edit_occurrence("AAMkc=", next(1), &json!({ "subject": "Exam" }));
    });
    s.sync().await;
    assert_eq!(s.shown(), s.there(|g| g.shown()));
    let dentist = s.find("Dentist").id;
    s.turn(true).await;
    s.sync().await;
    assert_eq!(s.settled().await.len(), 5);
    assert_eq!(s.find("Dentist").id, dentist);
    assert!(s.find("Class").recurrence_rule.unwrap().starts_with("FREQ=WEEKLY;BYDAY="));
    assert_eq!(s.writes(), [] as [String; 0]);
    s.turn(false).await;
    s.sync().await;
    assert_eq!(s.shown(), s.there(|g| g.shown()));
}

#[actix_web::test]
async fn one_way_sync_survives_a_deletion_and_an_old_link() {
    let s = connected();
    s.there(|g| {
        g.put("AAMka=", timed("Dentist", next(0)));
        g.put("AAMkb=", timed("Lunch", next(1)));
    });
    s.sync().await;
    s.there(|g| g.delete("AAMka="));
    s.sync().await;
    assert_eq!(s.shown(), [format!("Lunch @ {}", stamp(next(1)))]);
    s.there(|g| {
        g.put("AAMkd=", timed("Dinner", next(0)));
        g.forget_links = true;
    });
    s.sync().await;
    assert_eq!(s.shown().len(), 2);
}

#[actix_web::test]
async fn events_made_changed_and_deleted_here_are_there() {
    let s = both_ways().await;
    let made = s.add("Lunch", next(0), json!({ "timezone": "Europe/Paris", "location": "Café", "description": "One\nTwo" }));
    s.sync().await;
    s.settled().await;
    let there = s.there(|g| g.events.values().next().unwrap().clone());
    assert_eq!(there["start"]["timeZone"], "Europe/Paris");
    assert_eq!(there["body"], json!({ "contentType": "text", "content": "One\nTwo" }));
    s.writes();
    s.change(&made.id, json!({ "title": "Brunch", "availability": "away" })).unwrap();
    s.sync().await;
    s.settled().await;
    // Only what changed: writing the notes would take a meeting's join link with it.
    assert_eq!(s.writes(), ["PATCH events/AAMkmade1= showAs,subject"]);
    s.events.delete_event(&s.user, &made.id).unwrap();
    s.sync().await;
    assert!(s.settled().await.is_empty());
}

#[actix_web::test]
async fn events_made_changed_and_deleted_there_are_here() {
    let s = both_ways().await;
    let mut dentist = timed("Dentist", next(0));
    dentist["start"] = json!({ "dateTime": next(0).format("%Y-%m-%dT09:00:00").to_string(), "timeZone": "Romance Standard Time" });
    dentist["end"] = json!({ "dateTime": next(0).format("%Y-%m-%dT10:00:00").to_string(), "timeZone": "Romance Standard Time" });
    dentist["body"] = json!({ "contentType": "text", "content": "Bring card\r\n" });
    s.there(|g| g.put("AAMka=", dentist));
    s.sync().await;
    s.settled().await;
    let here = s.find("Dentist");
    assert_eq!((here.timezone.as_deref(), here.description.as_deref()), (Some("Europe/Paris"), Some("Bring card")));
    s.there(|g| g.edit("AAMka=", &json!({ "subject": "Surgeon" })));
    s.sync().await;
    s.settled().await;
    assert_eq!(s.find("Surgeon").id, here.id);
    s.there(|g| g.delete("AAMka="));
    s.sync().await;
    assert!(s.settled().await.is_empty());
}

#[actix_web::test]
async fn a_series_and_its_occurrences_go_both_ways() {
    let s = both_ways().await;
    let made = s.add("Class", next(0), json!({ "recurrenceRule": "FREQ=WEEKLY;COUNT=5", "timezone": "Asia/Tokyo" }));
    s.events.edit_occurrence(&s.user, &made.id, &stamp(next(1)), update(json!({ "title": "Exam" }))).unwrap();
    s.events.cancel_occurrence(&s.user, &made.id, &stamp(next(2))).unwrap();
    s.sync().await;
    assert_eq!(s.there(|g| g.events.len()), 1);
    assert_eq!(s.settled().await.len(), 4);

    let id = s.there(|g| g.events.keys().next().unwrap().clone());
    s.there(|g| {
        g.edit_occurrence(&id, next(3), &json!({ "subject": "Outing" }));
        g.delete_occurrence(&id, next(4));
    });
    s.sync().await;
    assert_eq!(s.settled().await.len(), 3);
    // Of an occurrence that is deleted there is only an id that nobody here has seen.
    s.there(|g| g.delete_occurrence(&id, next(1)));
    s.sync().await;
    assert_eq!(s.settled().await.len(), 2);

    let day = Duration::days(1);
    s.change(&made.id, json!({ "startTime": stamp(next(0) + day), "endTime": stamp(next(0) + day + Duration::hours(1)) })).unwrap();
    s.sync().await;
    let mut expected = [format!("Class @ {}", stamp(next(0) + day)), format!("Outing @ {}", stamp(next(3) + day))];
    expected.sort();
    assert_eq!(s.settled().await, expected);

    s.there(|g| g.delete(&id));
    s.sync().await;
    assert!(s.settled().await.is_empty());
}

#[actix_web::test]
async fn an_all_day_series_keeps_its_days() {
    let s = both_ways().await;
    let day = next(0).date().and_hms_opt(0, 0, 0).unwrap();
    let made = s.add("Trip", day, json!({
        "allDay": true, "endTime": stamp(day + Duration::days(2) - Duration::seconds(1)),
        "recurrenceRule": format!("FREQ=WEEKLY;UNTIL={}T235959Z", (day + Duration::weeks(3)).format("%Y%m%d")),
    }));
    s.events.cancel_occurrence(&s.user, &made.id, &stamp(day + Duration::weeks(1))).unwrap();
    s.events.edit_occurrence(&s.user, &made.id, &stamp(day + Duration::weeks(2)), update(json!({ "title": "Voyage" }))).unwrap();
    s.sync().await;
    assert_eq!(s.settled().await.len(), 3);
    let e = s.there(|g| g.events.values().next().unwrap().clone());
    assert_eq!(e["end"]["dateTime"].as_str().unwrap(), (day + Duration::days(2)).format("%Y-%m-%dT00:00:00").to_string());
}

#[actix_web::test]
async fn what_outlook_cannot_do_is_put_back_and_said() {
    let s = both_ways().await;
    // A rule it has no way of saying.
    s.add("Odd", next(0), json!({ "recurrenceRule": "FREQ=MONTHLY;BYMONTHDAY=1,15" }));
    s.sync().await;
    assert!(s.write_error().unwrap().contains("so it is only in Neutrino"));
    assert!(s.there(|g| g.events.is_empty()));
    let odd = s.find("Odd").id;
    s.events.delete_event(&s.user, &odd).unwrap();

    // Bringing back an occurrence.
    let made = s.add("Class", next(0), json!({ "recurrenceRule": "FREQ=WEEKLY;COUNT=3" }));
    s.events.cancel_occurrence(&s.user, &made.id, &stamp(next(1))).unwrap();
    s.sync().await;
    s.settled().await;
    let gone = s.all().into_iter().find(|e| e.cancelled).unwrap().id;
    s.events.restore_occurrence(&s.user, &made.id, &gone).unwrap();
    assert_eq!(s.shown().len(), 3);
    s.sync().await;
    assert_eq!(s.settled().await.len(), 2);
    assert!(s.write_error().unwrap().starts_with("Outlook Calendar didn’t accept the change to “Class”"));
}

#[actix_web::test]
async fn somebody_elses_meeting_cannot_be_changed_here() {
    let s = both_ways().await;
    let mut meeting = timed("Board", next(0));
    meeting["isOrganizer"] = json!(false);
    s.there(|g| g.put("AAMka=", meeting));
    s.sync().await;
    let board = s.find("Board");
    assert!(board.read_only);
    assert_eq!(s.change(&board.id, json!({ "title": "x" })).unwrap_err().status, 403);
}

#[actix_web::test]
async fn an_answer_that_never_came_makes_no_second_event() {
    let s = both_ways().await;
    let made = s.add("Lunch", next(0), json!({}));
    let lost = || async {
        s.there(|g| g.lose_answer = true);
        let r = s.sync.trigger_sync(&s.user, TriggerSyncRequest { connection_id: None }).await;
        assert!(r.is_err());
    };
    lost().await;
    s.sync().await;
    assert_eq!(s.settled().await.len(), 1);
    s.change(&made.id, json!({ "title": "Brunch" })).unwrap();
    lost().await;
    s.sync().await;
    assert_eq!(s.settled().await, [format!("Brunch @ {}", stamp(next(0)))]);

    // Deleted here before anybody knew that it had been made there.
    let second = s.add("Tea", next(1), json!({}));
    lost().await;
    s.events.delete_event(&s.user, &second.id).unwrap();
    s.sync.send_changes().await;
    assert_eq!(s.settled().await.len(), 1);
}

#[actix_web::test]
async fn changes_on_both_sides_are_both_kept_and_an_old_link_loses_nothing() {
    let s = both_ways().await;
    s.there(|g| g.put("AAMka=", timed("Dentist", next(0))));
    s.sync().await;
    let here = s.find("Dentist");
    s.change(&here.id, json!({ "location": "Main St" })).unwrap();
    s.there(|g| g.edit("AAMka=", &json!({ "subject": "Surgeon" })));
    // Sent before the change there has been read.
    s.sync.send_changes().await;
    s.settled().await;
    let there = s.there(|g| g.events["AAMka="].clone());
    assert_eq!((&there["subject"], &there["location"]["displayName"]), (&json!("Surgeon"), &json!("Main St")));

    s.there(|g| {
        g.put("AAMkb=", timed("Lunch", next(1)));
        g.delete("AAMka=");
        g.forget_links = true;
    });
    s.sync().await;
    assert_eq!(s.settled().await, [format!("Lunch @ {}", stamp(next(1)))]);
}

#[actix_web::test]
async fn nothing_new_costs_one_question() {
    let s = both_ways().await;
    s.there(|g| {
        g.put("AAMka=", weekly("Class", 4));
        g.put("AAMkb=", timed("Lunch", next(1)));
    });
    s.sync().await;
    s.there(|g| g.reads = 0);
    s.sync().await;
    assert_eq!(s.there(|g| g.reads), 1);
}

#[actix_web::test]
async fn permission_to_change_events_is_asked_for_only_when_it_is_turned_on() {
    let s = connected();
    let first = s.sync.initiate_outlook("u1", None).unwrap().auth_url;
    assert!(first.contains("Calendars.Read+") && !first.contains("ReadWrite"), "{first}");
    let mut may_read = s.connections.find_by_user("u1").unwrap().remove(0);
    may_read.can_write = false;
    let now = Utc::now().naive_utc();
    s.sync
        .save(NewConnectionRecord {
            id: may_read.id,
            user_id: "u1".into(),
            provider: "outlook".into(),
            access_token: "token".into(),
            refresh_token: None,
            expires_at: None,
            sync_cursor: None,
            created_at: now,
            updated_at: now,
            email: may_read.email,
            caldav_url: None,
            two_way: false,
            can_write: false,
        })
        .unwrap();
    let id = s.connections.find_by_user("u1").unwrap()[0].id.clone();
    let r = s.sync.set_two_way(&s.user, &id, true, None).await.unwrap();
    assert!(!r.connection.two_way);
    let url = r.auth_url.unwrap();
    assert!(url.starts_with("https://login.microsoftonline.com/") && url.contains("Calendars.ReadWrite"), "{url}");
}
