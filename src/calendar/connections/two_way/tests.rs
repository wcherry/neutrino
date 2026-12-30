//! Two-way sync against a stand-in Google (`fake_google`), through the services that the API uses.

use super::fake_google::{self, at, stamp, starts, Fake};
use crate::calendar::calendars::service::CalendarsService;
use crate::calendar::connections::dto::TriggerSyncRequest;
use crate::calendar::connections::model::NewConnectionRecord;
use crate::calendar::connections::repository::ConnectionsRepository;
use crate::calendar::connections::service::ConnectionsService;
use crate::calendar::events::attendees::AttendeesRepository;
use crate::calendar::events::dto::{EventResponse, ListEventsQuery, SplitEventRequest, UpdateEventRequest};
use crate::calendar::events::repository::{DbPool, EventsRepository};
use crate::calendar::events::service::EventsService;
use crate::config::OAuthConfig;
use crate::shared::{ApiError, AuthenticatedUser};
use chrono::{Duration, NaiveDateTime, Utc};
use diesel::r2d2::{ConnectionManager, Pool};
use diesel::SqliteConnection;
use diesel_migrations::MigrationHarness;
use serde_json::json;
use std::sync::Arc;

struct Setup {
    google: Fake,
    sync: ConnectionsService,
    events: EventsService,
    pool: DbPool,
    connections: Arc<ConnectionsRepository>,
    user: AuthenticatedUser,
    /// The calendar here that Google's events are in.
    calendar: String,
    connection: String,
}

fn signed_in(email: &str, can_write: bool) -> NewConnectionRecord {
    let now = Utc::now().naive_utc();
    NewConnectionRecord {
        id: uuid::Uuid::new_v4().to_string(),
        user_id: "u1".into(),
        provider: "google".into(),
        access_token: "token".into(),
        refresh_token: None,
        expires_at: None,
        sync_cursor: None,
        created_at: now,
        updated_at: now,
        email: Some(email.into()),
        caldav_url: None,
        two_way: false,
        can_write,
    }
}

fn user(id: &str) -> AuthenticatedUser {
    AuthenticatedUser { user_id: id.into(), email: String::new(), token: String::new(), is_admin: false }
}

/// A Google account that is connected, and syncs one way.
fn connected() -> Setup {
    let pool: DbPool = Pool::builder()
        .max_size(1)
        .build(ConnectionManager::<SqliteConnection>::new(":memory:"))
        .unwrap();
    pool.get().unwrap().run_pending_migrations(crate::MIGRATIONS).unwrap();
    let (google, url) = fake_google::start();
    let repo = Arc::new(EventsRepository::new(pool.clone()));
    let connections = Arc::new(ConnectionsRepository::new(pool.clone()));
    let oauth = OAuthConfig {
        google_client_id: Some("client".into()),
        google_client_secret: Some("secret".into()),
        google_redirect_uri: None,
        outlook_client_id: None,
        outlook_client_secret: None,
        outlook_redirect_uri: None,
        base_url: "http://localhost:8080".into(),
    };
    let sync = ConnectionsService::new(connections.clone(), repo.clone(), oauth).with_google_api(&url);
    let connection = sync.save(signed_in(fake_google::ME, true)).unwrap().id;
    Setup {
        google,
        events: EventsService::new(repo.clone(), Arc::new(AttendeesRepository::new(pool.clone()))),
        sync,
        calendar: repo.provider_calendar_id("u1", "google").unwrap(),
        pool,
        connections,
        user: user("u1"),
        connection,
    }
}

/// The same, with two-way sync on and everything read.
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

fn timed(title: &str, start: NaiveDateTime) -> serde_json::Value {
    json!({
        "summary": title,
        "start": { "dateTime": stamp(start), "timeZone": "UTC" },
        "end": { "dateTime": stamp(start + Duration::hours(1)), "timeZone": "UTC" },
    })
}

fn weekly_event(title: &str) -> serde_json::Value {
    let mut e = timed(title, next(0));
    e["recurrence"] = json!(["RRULE:FREQ=WEEKLY;COUNT=4"]);
    e
}

impl Setup {
    async fn turn(&self, on: bool) {
        let r = self.sync.set_two_way(&self.user, &self.connection(), on, None).await.unwrap();
        assert!(r.auth_url.is_none());
        assert_eq!(r.connection.two_way, on);
    }

    fn connection(&self) -> String {
        self.connections.find_by_user("u1").unwrap()[0].id.clone()
    }

    async fn try_sync(&self) -> Result<usize, ApiError> {
        self.sync.trigger_sync(&self.user, TriggerSyncRequest { connection_id: None }).await
    }

    async fn sync(&self) {
        self.try_sync().await.unwrap();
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

    /// What Neutrino shows, in the form `fake_google` says what Google shows.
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
        assert_eq!(self.shown(), self.google.lock().unwrap().shown());
        let writes = self.google.lock().unwrap().writes.len();
        let mut here = self.stored();
        self.sync().await;
        self.sync().await;
        assert_eq!(self.google.lock().unwrap().writes[writes..], [] as [String; 0]);
        let mut after = self.stored();
        here.sort();
        after.sort();
        assert_eq!(here, after);
        self.shown()
    }

    fn stored(&self) -> Vec<String> {
        self.all().iter().map(|e| format!("{e:?}")).collect()
    }

    fn add(&self, title: &str, start: NaiveDateTime, rule: Option<&str>) -> EventResponse {
        let req = serde_json::from_value(json!({
            "title": title, "startTime": stamp(start), "endTime": stamp(start + Duration::hours(1)),
            "recurrenceRule": rule, "calendarId": self.calendar, "attendees": [], "allDay": false,
        }))
        .unwrap();
        self.events.create_event(&self.user, req).unwrap()
    }

    fn change(&self, id: &str, changes: serde_json::Value) -> Result<EventResponse, ApiError> {
        self.events.update_event(&self.user, id, serde_json::from_value(changes).unwrap())
    }

    fn there<T>(&self, f: impl FnOnce(&mut fake_google::State) -> T) -> T {
        f(&mut self.google.lock().unwrap())
    }

    fn writes(&self) -> Vec<String> {
        self.there(|g| std::mem::take(&mut g.writes))
    }

    fn write_error(&self) -> Option<String> {
        self.connections.find_by_user("u1").unwrap()[0].write_error.clone()
    }
}

fn update(changes: serde_json::Value) -> UpdateEventRequest {
    serde_json::from_value(changes).unwrap()
}

#[actix_web::test]
async fn turning_it_on_changes_nothing_at_google_and_makes_no_duplicates() {
    let s = connected();
    s.there(|g| {
        g.put("dentist", timed("Dentist", next(0)));
        g.put("standup", weekly_event("Standup"));
        g.delete(&format!("standup_{}", next(1).format("%Y%m%dT%H%M%SZ")));
        g.edit(&format!("standup_{}", next(2).format("%Y%m%dT%H%M%SZ")), json!({ "summary": "Retro" }));
    });
    s.sync().await;
    let one_way = s.shown();
    assert_eq!(one_way.len(), 4);
    assert_eq!(s.all().len(), 4, "one-way sync has an event for each occurrence");

    s.turn(true).await;
    s.sync().await;
    assert_eq!(s.settled().await, one_way);
    assert_eq!(s.find("Standup").recurrence_rule.as_deref(), Some("FREQ=WEEKLY;COUNT=4"));
    assert_eq!(s.writes(), [] as [String; 0]);

    // And off again.
    s.turn(false).await;
    s.sync().await;
    assert_eq!(s.shown(), one_way);
    assert_eq!(s.all().len(), 4);
    assert_eq!(s.writes(), [] as [String; 0]);
}

#[actix_web::test]
async fn events_made_changed_and_deleted_here_are_at_google() {
    let s = both_ways().await;
    let made = s.add("Lunch", next(0), None);
    s.sync().await;
    assert_eq!(s.settled().await, [format!("Lunch @ {}", stamp(next(0)))]);

    s.change(&made.id, json!({ "title": "Late lunch", "startTime": stamp(next(1)), "endTime": stamp(next(1) + Duration::hours(2)) }))
        .unwrap();
    s.sync().await;
    assert_eq!(s.settled().await, [format!("Late lunch @ {}", stamp(next(1)))]);
    assert_eq!(s.there(|g| g.ids().len()), 1);

    s.events.delete_event(&s.user, &made.id).unwrap();
    s.sync().await;
    assert!(s.settled().await.is_empty());
}

#[actix_web::test]
async fn events_made_changed_and_deleted_at_google_are_here() {
    let s = both_ways().await;
    s.there(|g| g.put("lunch", timed("Lunch", next(0))));
    s.sync().await;
    assert_eq!(s.settled().await, [format!("Lunch @ {}", stamp(next(0)))]);
    s.there(|g| g.edit("lunch", json!({ "summary": "Brunch", "location": "Room 2" })));
    s.sync().await;
    s.settled().await;
    assert_eq!(s.find("Brunch").location.as_deref(), Some("Room 2"));
    s.there(|g| g.delete("lunch"));
    s.sync().await;
    assert!(s.settled().await.is_empty());
    assert_eq!(s.writes(), [] as [String; 0]);
}

#[actix_web::test]
async fn only_what_changed_is_sent() {
    let s = both_ways().await;
    s.there(|g| {
        let mut e = timed("Lunch", next(0));
        e["description"] = json!("<b>Bring</b> a coat");
        e["conferenceData"] = json!({ "id": "abc" });
        e["attendees"] = json!([{ "email": "grace@example.com" }]);
        g.put("lunch", e);
    });
    s.sync().await;
    let id = s.find("Lunch").id;
    s.change(&id, json!({ "location": "Room 2" })).unwrap();
    s.sync().await;
    let there = s.there(|g| g.events["lunch"].clone());
    assert_eq!(there["location"], "Room 2");
    assert_eq!(there["description"], "<b>Bring</b> a coat");
    assert_eq!(there["conferenceData"]["id"], "abc");
    assert_eq!(there["attendees"][0]["email"], "grace@example.com");
}

#[actix_web::test]
async fn an_all_day_event_keeps_its_days() {
    let s = both_ways().await;
    let day = next(0).date();
    s.there(|g| {
        g.put(
            "trip",
            json!({ "summary": "Trip", "start": { "date": day.to_string() }, "end": { "date": (day + Duration::days(3)).to_string() } }),
        )
    });
    s.sync().await;
    s.settled().await;
    let trip = s.find("Trip");
    assert!(trip.all_day);
    assert_eq!(trip.end_time, format!("{}T23:59:59Z", day + Duration::days(2)));

    // Made here, as the clients send one; then made timed, and back.
    s.change(&trip.id, json!({ "endTime": format!("{}T23:59:59Z", day) })).unwrap();
    s.sync().await;
    assert_eq!(s.there(|g| g.events["trip"]["end"].clone()), json!({ "date": (day + Duration::days(1)).to_string() }));
    s.change(&trip.id, json!({ "allDay": false, "startTime": stamp(next(0)), "endTime": stamp(next(0) + Duration::hours(1)) }))
        .unwrap();
    s.sync().await;
    assert!(s.there(|g| g.events["trip"]["start"]["date"].is_null()));
    s.settled().await;
}

#[actix_web::test]
async fn changes_on_both_sides_are_both_kept() {
    let s = both_ways().await;
    s.there(|g| g.put("lunch", timed("Lunch", next(0))));
    s.sync().await;
    let id = s.find("Lunch").id;
    s.change(&id, json!({ "title": "Brunch" })).unwrap();
    s.there(|g| g.edit("lunch", json!({ "location": "Room 2" })));
    s.sync().await;
    s.settled().await;
    assert_eq!(s.find("Brunch").location.as_deref(), Some("Room 2"));
}

#[actix_web::test]
async fn a_change_here_is_sent_without_undoing_one_there_that_was_not_read() {
    let s = both_ways().await;
    s.there(|g| g.put("lunch", timed("Lunch", next(0))));
    s.sync().await;
    let id = s.find("Lunch").id;
    s.there(|g| g.edit("lunch", json!({ "summary": "Theirs", "location": "Room 2" })));
    std::thread::sleep(std::time::Duration::from_millis(1100));
    s.change(&id, json!({ "title": "Ours" })).unwrap();
    // The sender doesn't read first, unless it finds that it has to.
    s.sync.send_changes().await;
    s.settled().await;
    assert_eq!(s.find("Ours").location.as_deref(), Some("Room 2"), "the later title, and the room");
}

#[actix_web::test]
async fn a_change_beats_a_deletion_on_the_other_side() {
    let s = both_ways().await;
    s.there(|g| {
        g.put("aaaaa", timed("Deleted there", next(0)));
        g.put("bbbbb", timed("Deleted here", next(1)));
        g.put("ccccc", timed("Deleted on both", next(2)));
    });
    s.sync().await;
    let (a, b, c) = (s.find("Deleted there").id, s.find("Deleted here").id, s.find("Deleted on both").id);
    s.there(|g| {
        g.delete("aaaaa");
        g.edit("bbbbb", json!({ "summary": "Changed there" }));
        g.delete("ccccc");
    });
    s.change(&a, json!({ "title": "Changed here" })).unwrap();
    s.events.delete_event(&s.user, &b).unwrap();
    s.events.delete_event(&s.user, &c).unwrap();
    s.sync().await;
    assert_eq!(
        s.settled().await,
        [format!("Changed here @ {}", stamp(next(0))), format!("Changed there @ {}", stamp(next(1)))]
    );
}

#[actix_web::test]
async fn a_repeating_event_made_here_is_one_series_at_google() {
    let s = both_ways().await;
    let made = s.add("Class", next(0), Some("FREQ=WEEKLY;COUNT=4"));
    let edit = update(json!({ "title": "Exam" }));
    s.events.edit_occurrence(&s.user, &made.id, &stamp(next(1)), edit).unwrap();
    s.events.cancel_occurrence(&s.user, &made.id, &stamp(next(2))).unwrap();
    s.sync().await;
    let shown = s.settled().await;
    assert_eq!(shown.len(), 3);
    assert_eq!(shown[2], format!("Exam @ {}", stamp(next(1))));

    // More changes to them, and the deleted one brought back.
    let edit = update(json!({ "title": "Oral exam", "startTime": stamp(next(1) + Duration::hours(2)), "endTime": stamp(next(1) + Duration::hours(3)) }));
    s.events.edit_occurrence(&s.user, &made.id, &stamp(next(1)), edit).unwrap();
    s.events.edit_occurrence(&s.user, &made.id, &stamp(next(2)), update(json!({ "title": "Back on" }))).unwrap();
    s.events.cancel_occurrence(&s.user, &made.id, &stamp(next(3))).unwrap();
    s.sync().await;
    assert_eq!(
        s.settled().await,
        [
            format!("Back on @ {}", stamp(next(2))),
            format!("Class @ {}", stamp(next(0))),
            format!("Oral exam @ {}", stamp(next(1) + Duration::hours(2))),
        ]
    );

    s.events.delete_event(&s.user, &made.id).unwrap();
    s.sync().await;
    assert!(s.settled().await.is_empty());
}

#[actix_web::test]
async fn occurrences_changed_at_google_are_changed_here() {
    let s = both_ways().await;
    let nth = |n| format!("standup_{}", next(n).format("%Y%m%dT%H%M%SZ"));
    s.there(|g| g.put("standup", weekly_event("Standup")));
    s.sync().await;
    s.there(|g| {
        g.edit(&nth(1), json!({ "summary": "Retro" }));
        g.delete(&nth(2));
    });
    s.sync().await;
    let shown = s.settled().await;
    assert_eq!(shown.len(), 3);
    assert_eq!(shown[0], format!("Retro @ {}", stamp(next(1))));
    s.there(|g| g.edit(&nth(2), json!({ "status": "confirmed", "summary": "Restored" })));
    s.sync().await;
    assert_eq!(s.settled().await.len(), 4);
    assert_eq!(s.writes(), [] as [String; 0]);
}

#[actix_web::test]
async fn one_occurrence_changed_on_both_sides_is_one_change() {
    let s = both_ways().await;
    s.there(|g| g.put("standup", weekly_event("Standup")));
    s.sync().await;
    let id = s.find("Standup").id;
    s.events.edit_occurrence(&s.user, &id, &stamp(next(1)), update(json!({ "title": "Retro" }))).unwrap();
    s.there(|g| g.edit(&format!("standup_{}", next(1).format("%Y%m%dT%H%M%SZ")), json!({ "location": "Room 2" })));
    s.sync().await;
    assert_eq!(s.settled().await.len(), 4);
    let retro: Vec<_> = s.all().into_iter().filter(|e| e.title == "Retro").collect();
    assert_eq!(retro.len(), 1);
    assert_eq!(retro[0].location.as_deref(), Some("Room 2"));
}

#[actix_web::test]
async fn this_and_following_makes_two_series_at_google() {
    let s = both_ways().await;
    s.there(|g| g.put("standup", weekly_event("Standup")));
    s.sync().await;
    let id = s.find("Standup").id;
    s.events.edit_occurrence(&s.user, &id, &stamp(next(3)), update(json!({ "title": "Demo" }))).unwrap();
    s.sync().await;
    let split = SplitEventRequest {
        original_start_time: stamp(next(2)),
        changes: update(json!({ "title": "Sync", "recurrenceRule": "FREQ=WEEKLY;COUNT=2" })),
    };
    s.events.split_event(&s.user, &id, split).unwrap();
    s.sync().await;
    let titles: Vec<_> = s.settled().await.iter().map(|t| t.split(' ').next().unwrap().to_string()).collect();
    assert_eq!(titles, ["Demo", "Standup", "Standup", "Sync"]);

    let sync = s.find("Sync").id;
    s.events.delete_event_from(&s.user, &sync, Some(&stamp(next(3)))).unwrap();
    s.sync().await;
    assert_eq!(s.settled().await.len(), 3);
}

#[actix_web::test]
async fn moving_a_whole_series_moves_its_changed_occurrences() {
    let s = both_ways().await;
    let made = s.add("Class", next(0), Some("FREQ=WEEKLY;COUNT=4"));
    s.events.edit_occurrence(&s.user, &made.id, &stamp(next(1)), update(json!({ "title": "Exam" }))).unwrap();
    s.events.cancel_occurrence(&s.user, &made.id, &stamp(next(2))).unwrap();
    s.sync().await;
    s.settled().await;
    let later = Duration::hours(3);
    s.change(&made.id, json!({ "startTime": stamp(next(0) + later), "endTime": stamp(next(0) + later + Duration::hours(1)) }))
        .unwrap();
    s.sync().await;
    // Google tells of the occurrences that went from where they were.
    s.sync().await;
    assert_eq!(
        s.settled().await,
        [
            format!("Class @ {}", stamp(next(0) + later)),
            format!("Class @ {}", stamp(next(3) + later)),
            format!("Exam @ {}", stamp(next(1) + later)),
        ]
    );
}

#[actix_web::test]
async fn a_daily_series_moved_by_a_day_keeps_every_day_it_still_has() {
    let s = both_ways().await;
    let day = |n: i64| next(0) + Duration::days(n);
    let made = s.add("Run", day(0), Some("FREQ=DAILY;COUNT=7"));
    let occurrence = |n: i64| stamp(day(n));
    s.events.edit_occurrence(&s.user, &made.id, &occurrence(2), update(json!({ "title": "Race" }))).unwrap();
    s.events.edit_occurrence(&s.user, &made.id, &occurrence(3), update(json!({ "title": "Rest" }))).unwrap();
    s.events.cancel_occurrence(&s.user, &made.id, &occurrence(5)).unwrap();
    s.sync().await;
    s.settled().await;
    // Where each changed day was, there is now another changed day, or one like the rest.
    s.change(&made.id, json!({ "startTime": stamp(day(1)), "endTime": stamp(day(1) + Duration::hours(1)) })).unwrap();
    s.sync().await;
    s.sync().await;
    let mut expected: Vec<String> = [(1, "Run"), (2, "Run"), (3, "Race"), (4, "Rest"), (5, "Run"), (7, "Run")]
        .map(|(n, title)| format!("{title} @ {}", occurrence(n)))
        .into();
    expected.sort();
    assert_eq!(s.settled().await, expected);
}

#[actix_web::test]
async fn an_answer_that_never_came_makes_no_second_event() {
    let s = both_ways().await;
    s.add("Lunch", next(0), None);
    s.there(|g| g.lose_answer = true);
    assert!(s.try_sync().await.is_err());
    s.sync().await;
    assert_eq!(s.settled().await, [format!("Lunch @ {}", stamp(next(0)))]);
    assert_eq!(s.there(|g| g.events.len()), 1);

    // Deleted before anybody knew that it had arrived.
    let short = s.add("Coffee", next(1), None);
    s.there(|g| g.lose_answer = true);
    assert!(s.try_sync().await.is_err());
    s.events.delete_event(&s.user, &short.id).unwrap();
    s.sync.send_changes().await;
    assert_eq!(s.settled().await, [format!("Lunch @ {}", stamp(next(0)))]);

    // Nor does a change or deletion that did go through get done twice.
    let id = s.find("Lunch").id;
    s.change(&id, json!({ "title": "Brunch" })).unwrap();
    s.there(|g| g.lose_answer = true);
    assert!(s.try_sync().await.is_err());
    s.sync().await;
    s.settled().await;
    s.events.delete_event(&s.user, &id).unwrap();
    s.there(|g| g.lose_answer = true);
    assert!(s.try_sync().await.is_err());
    s.sync().await;
    assert!(s.settled().await.is_empty());
}

#[actix_web::test]
async fn what_google_refuses_is_put_back_and_said() {
    let s = both_ways().await;
    s.there(|g| {
        g.put("fixed", timed("Fixed", next(0)));
        g.refuse = Some("Fixed".into());
    });
    s.sync().await;
    let id = s.find("Fixed").id;
    s.change(&id, json!({ "title": "Mine now" })).unwrap();
    s.sync().await;
    s.settled().await;
    assert!(s.find("Fixed").read_only);
    assert!(s.write_error().unwrap().contains("Fixed"));
    assert_eq!(s.change(&id, json!({ "title": "Mine now" })).unwrap_err().status, 403);

    // A new one it won't have is kept here, and not offered again and again.
    s.writes();
    let made = s.add("Fixed", next(1), None);
    s.sync().await;
    s.sync().await;
    assert_eq!(s.writes().len(), 1);
    assert_eq!(s.there(|g| g.ids().len()), 1);
    s.change(&made.id, json!({ "title": "Fine" })).unwrap();
    s.sync().await;
    assert_eq!(s.settled().await.len(), 2);
    assert_eq!(s.write_error(), None);
}

#[actix_web::test]
async fn a_deletion_that_google_refuses_comes_back() {
    let s = both_ways().await;
    s.there(|g| g.put("standup", weekly_event("Standup")));
    s.sync().await;
    let id = s.find("Standup").id;
    s.events.cancel_occurrence(&s.user, &id, &stamp(next(1))).unwrap();
    s.sync().await;
    s.there(|g| g.refuse = Some("Standup".into()));
    s.events.delete_event(&s.user, &id).unwrap();
    s.sync().await;
    assert_eq!(s.settled().await.len(), 3);
}

#[actix_web::test]
async fn somebody_elses_meeting_cannot_be_changed_here() {
    let s = both_ways().await;
    s.there(|g| {
        let mut e = weekly_event("Board");
        e["organizer"] = json!({ "email": "grace@example.com", "self": false });
        g.put("board", e.clone());
        e["guestsCanModify"] = json!(true);
        e["summary"] = json!("Shared");
        g.put("shared", e);
    });
    s.sync().await;
    let board = s.find("Board");
    assert!(board.read_only);
    let e = s.change(&board.id, json!({ "title": "Mine" })).unwrap_err();
    assert_eq!(e.status, 403);
    assert_eq!(s.events.delete_event(&s.user, &board.id).unwrap_err().status, 403);
    assert_eq!(s.events.cancel_occurrence(&s.user, &board.id, &stamp(next(1))).unwrap_err().status, 403);
    assert!(!s.find("Shared").read_only);
    s.settled().await;
    let calendars = CalendarsService::new(s.pool.clone());
    let two_way = || calendars.list(&s.user).unwrap().calendars.into_iter().map(|c| c.two_way).collect::<Vec<_>>();
    assert_eq!(two_way(), [false, true], "the user's own calendar, and Google's");
    // Without two-way sync there is nothing to refuse for.
    s.turn(false).await;
    s.sync().await;
    assert!(s.all().iter().all(|e| !e.read_only));
    assert_eq!(two_way(), [false, false]);
}

#[actix_web::test]
async fn an_event_moved_between_calendars_moves_at_google() {
    let s = both_ways().await;
    s.there(|g| {
        g.put("aaaaa", timed("Leaving", next(0)));
        g.put("bbbbb", timed("Staying", next(1)));
    });
    s.sync().await;
    let own = s.events.create_event(
        &s.user,
        serde_json::from_value(json!({ "title": "Arriving", "startTime": stamp(next(2)), "endTime": stamp(next(2)), "attendees": [] })).unwrap(),
    );
    let own = own.unwrap();
    let leaving = s.find("Leaving").id;
    s.change(&leaving, json!({ "calendarId": own.calendar_id })).unwrap();
    s.change(&own.id, json!({ "calendarId": s.calendar })).unwrap();
    s.sync().await;
    s.sync().await;
    assert_eq!(
        s.there(|g| g.shown()),
        [format!("Arriving @ {}", stamp(next(2))), format!("Staying @ {}", stamp(next(1)))]
    );
    assert_eq!(s.find("Leaving").source, "local");
    assert_eq!(s.find("Arriving").source, "google");
    // And back.
    s.change(&leaving, json!({ "calendarId": s.calendar })).unwrap();
    s.sync().await;
    assert_eq!(s.settled().await.len(), 3);
}

#[actix_web::test]
async fn a_forgotten_sync_token_loses_nothing() {
    let s = both_ways().await;
    s.there(|g| {
        g.put("aaaaa", timed("Kept", next(0)));
        g.put("bbbbb", timed("Deleted", next(1)));
        g.put("ccccc", timed("Changed", next(2)));
    });
    s.sync().await;
    let id = s.find("Changed").id;
    s.there(|g| {
        g.delete("bbbbb");
        // Google forgets deleted events in time as well.
        g.events.remove("bbbbb");
        g.forget_tokens = true;
    });
    s.change(&id, json!({ "title": "Changed here" })).unwrap();
    s.sync().await;
    assert_eq!(
        s.settled().await,
        [format!("Changed here @ {}", stamp(next(2))), format!("Kept @ {}", stamp(next(0)))]
    );
}

#[actix_web::test]
async fn another_account_is_not_given_the_first_ones_events_or_deletions() {
    let s = both_ways().await;
    s.there(|g| g.put("lunch", timed("Lunch", next(0))));
    s.sync().await;
    let id = s.find("Lunch").id;

    // The same account again, as after an expired sign-in: what was changed meanwhile is sent.
    s.change(&id, json!({ "title": "Brunch" })).unwrap();
    s.sync.save(signed_in(fake_google::ME, true)).unwrap();
    s.sync().await;
    assert_eq!(s.settled().await, [format!("Brunch @ {}", stamp(next(0)))]);

    std::thread::sleep(std::time::Duration::from_millis(1100));
    // Another one, which has none of these events.
    s.there(|g| g.events.clear());
    s.writes();
    let other = s.sync.save(signed_in("grace@example.com", true)).unwrap();
    assert!(!other.two_way, "it is turned on for an account, not for whoever is connected");
    s.turn(true).await;
    s.sync().await;
    s.change(&id, json!({ "title": "Late brunch" })).unwrap();
    s.sync().await;
    assert_eq!(s.writes(), [] as [String; 0]);
    assert_eq!(s.find("Late brunch").source, "google");
}

#[actix_web::test]
async fn changes_go_out_by_themselves_and_only_when_there_are_any() {
    let s = both_ways().await;
    s.add("Lunch", next(0), None);
    s.sync.send_changes().await;
    assert_eq!(s.there(|g| g.ids().len()), 1);
    s.sync.send_changes().await;
    std::thread::sleep(std::time::Duration::from_millis(1100));
    s.sync.send_changes().await;
    let reads = s.there(|g| g.reads);
    s.sync.send_changes().await;
    s.sync.send_changes().await;
    assert_eq!(s.there(|g| g.reads), reads);
    // An event that Google has no part in is nothing to look at.
    let own = json!({ "title": "Mine", "startTime": stamp(next(0)), "endTime": stamp(next(0)), "attendees": [] });
    s.events.create_event(&s.user, serde_json::from_value(own).unwrap()).unwrap();
    assert!(s.connections.with_changes().unwrap().is_empty());
}

#[actix_web::test]
async fn permission_to_change_events_is_asked_for_only_when_it_is_turned_on() {
    let s = connected();
    let scope = |url: &str| {
        let url = url::Url::parse(url).unwrap();
        let scope = url.query_pairs().find(|(k, _)| k == "scope").unwrap().1.to_string();
        scope
    };
    let first = s.sync.initiate_google("u1", None).unwrap().auth_url;
    assert_eq!(scope(&first), "openid email https://www.googleapis.com/auth/calendar.events.readonly");

    s.sync.save(signed_in(fake_google::ME, false)).unwrap();
    let r = s.sync.set_two_way(&s.user, &s.connection(), true, None).await.unwrap();
    assert!(!r.connection.two_way);
    assert_eq!(scope(&r.auth_url.unwrap()), "openid email https://www.googleapis.com/auth/calendar.events");
    s.sync().await;
    s.add("Lunch", next(0), None);
    s.sync().await;
    assert_eq!(s.writes(), [] as [String; 0]);
}

#[actix_web::test]
async fn a_sign_in_nobody_here_started_is_refused() {
    let s = connected();
    // The provider isn't reached: what is refused is refused before the code is looked at.
    let refused = |r: Result<_, ApiError>| {
        let e = r.map(|_: crate::calendar::connections::dto::ConnectionResponse| ()).unwrap_err();
        assert_eq!(e.status, 400);
        assert!(e.message.contains("expired"), "{}", e.message);
    };
    refused(s.sync.connect_google(None, None, "code", None).await);
    refused(s.sync.connect_google(None, None, "code", Some("u1:guess")).await);
    refused(s.sync.connect_outlook(None, None, "code", Some("u1:guess")).await);
    let theirs = s.sync.start_sign_in("u2", false);
    refused(s.sync.connect_google(Some("u1"), None, "code", Some(&theirs)).await);
    assert_eq!(s.connection(), s.connection, "the account that was connected still is");
}
