use std::path::PathBuf;
use std::sync::Arc;

use chrono::{Duration, NaiveDateTime, Utc};
use diesel::connection::SimpleConnection;
use diesel::prelude::*;
use diesel::r2d2::{ConnectionManager, Pool};
use diesel_migrations::MigrationHarness;

use super::engine::Engine;
use super::message::{open_token, token};
use super::store::{self, Invitation, Reply};
use crate::auth::email_verification::policy::VerificationMode;
use crate::calendar::events::attendees::AttendeesRepository;
use crate::calendar::events::dto::{
    CreateEventRequest, EventResponse, ListEventsQuery, SplitEventRequest, UpdateEventRequest,
};
use crate::calendar::events::repository::EventsRepository;
use crate::calendar::events::service::EventsService;
use crate::drive::notifications::hub::NotificationHub;
use crate::drive::notifications::repository::NotificationsRepository;
use crate::drive::notifications::service::NotificationService;
use crate::schema::{event_invitations, notifications};
use crate::shared::mail::Mailer;
use crate::shared::{ApiError, AuthenticatedUser, DbPool};

const SECRET: &str = "secret";

/// Ada organises; Bob has a verified account; Eve signed up with an address and never proved it.
struct World {
    pool: DbPool,
    events: EventsService,
    engine: Arc<Engine>,
    outbox: PathBuf,
}

fn user(id: &str) -> AuthenticatedUser {
    AuthenticatedUser { user_id: id.into(), email: format!("{id}@x.org"), token: String::new(), is_admin: false }
}

impl World {
    fn new() -> World {
        World::with(|e| e)
    }

    fn with(tune: impl FnOnce(Engine) -> Engine) -> World {
        let pool: DbPool = Pool::builder()
            .max_size(1)
            .build(ConnectionManager::<SqliteConnection>::new(":memory:"))
            .expect("pool");
        pool.get().unwrap().run_pending_migrations(crate::MIGRATIONS).expect("migrations");
        pool.get()
            .unwrap()
            .batch_execute(
                "INSERT INTO users (id, email, name, password_hash, created_at, role, totp_enabled, email_verified_at)
                 VALUES ('ada', 'ada@x.org', 'Ada', 'x', '2026-01-01 00:00:00', 'user', 0, '2026-01-01 00:00:00'),
                        ('bob', 'Bob@x.org', 'Bob', 'x', '2026-01-01 00:00:00', 'user', 0, '2026-01-01 00:00:00'),
                        ('eve', 'eve@x.org', 'Eve', 'x', '2026-01-01 00:00:00', 'user', 0, NULL);",
            )
            .unwrap();
        let outbox = std::env::temp_dir().join(format!("neutrino-invite-{}.jsonl", uuid::Uuid::new_v4()));
        let mailer = Arc::new(Mailer::Outbox(outbox.clone()));
        // The notifications' own emails are not looked at here.
        let elsewhere = Arc::new(Mailer::Outbox(outbox.with_extension("other")));
        let notifications = Arc::new(NotificationService::new(
            Arc::new(NotificationsRepository::new(pool.clone())),
            elsewhere,
            "https://n.test".into(),
            Arc::new(NotificationHub::new()),
        ));
        World {
            events: EventsService::new(
                Arc::new(EventsRepository::new(pool.clone())),
                Arc::new(AttendeesRepository::new(pool.clone())),
            )
            .with_verification(VerificationMode::Enforce),
            engine: Arc::new(tune(Engine::new(
                pool.clone(), mailer, notifications, "https://n.test/".into(), SECRET.into(),
            ))),
            pool,
            outbox,
        }
    }

    /// A round, late enough that every edit so far has settled.
    async fn round(&self) {
        self.round_at(Utc::now().naive_utc() + Duration::minutes(1)).await
    }

    async fn round_at(&self, at: NaiveDateTime) {
        self.engine.clone().round(at).await.expect("round");
    }

    fn mail(&self) -> Vec<serde_json::Value> {
        std::fs::read_to_string(&self.outbox)
            .unwrap_or_default()
            .lines()
            .map(|l| serde_json::from_str(l).unwrap())
            .collect()
    }

    fn subjects(&self) -> Vec<String> {
        self.mail().iter().map(|m| format!("{} {}", m["to"].as_str().unwrap(), m["subject"].as_str().unwrap())).collect()
    }

    fn told(&self, who: &str) -> Vec<String> {
        notifications::table
            .filter(notifications::recipient_id.eq(who))
            .order(notifications::created_at.asc())
            .select(notifications::event_type)
            .load(&mut self.pool.get().unwrap())
            .unwrap()
    }

    fn invitation(&self, email: &str) -> Invitation {
        event_invitations::table
            .filter(event_invitations::email.eq(email))
            .order(event_invitations::created_at.desc())
            .select(Invitation::as_select())
            .first(&mut self.pool.get().unwrap())
            .expect(email)
    }

    fn reply(&self, email: &str, reply: Reply) -> Result<(), ApiError> {
        let id = self.invitation(email).id;
        store::reply(&mut self.pool.get().unwrap(), &id, reply, Utc::now().naive_utc())
    }

    fn calendar_of(&self, who: &str) -> Vec<EventResponse> {
        self.events.list_events(&user(who), ListEventsQuery { exceptions: true, ..Default::default() }).unwrap().events
    }

    fn meet(&self, guests: &[&str], rule: Option<&str>) -> EventResponse {
        self.events.create_event(&user("ada"), meeting(guests, rule)).expect("create")
    }

    fn edit(&self, who: &str, id: &str, req: UpdateEventRequest) -> Result<EventResponse, ApiError> {
        self.events.update_event(&user(who), id, req)
    }
}

impl Drop for World {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.outbox);
        let _ = std::fs::remove_file(self.outbox.with_extension("other"));
    }
}

fn meeting(guests: &[&str], rule: Option<&str>) -> CreateEventRequest {
    CreateEventRequest {
        title: "Lunch <3".into(),
        description: Some("Bring\nsoup".into()),
        start_time: "2099-01-05T10:00:00Z".into(),
        end_time: "2099-01-05T11:00:00Z".into(),
        all_day: false,
        location: Some("Room 1".into()),
        recurrence_rule: rule.map(Into::into),
        attendees: guests.iter().map(|g| g.to_string()).collect(),
        timezone: Some("Europe/Paris".into()),
        calendar_id: None,
        availability: None,
        invite_guests: true,
    }
}

fn title(t: &str) -> UpdateEventRequest {
    UpdateEventRequest { title: Some(t.into()), ..Default::default() }
}

#[actix_web::test]
async fn nobody_hears_of_an_event_unless_they_are_invited() {
    let w = World::new();
    let made = w
        .events
        .create_event(&user("ada"), CreateEventRequest { invite_guests: false, ..meeting(&["bob@x.org", "out@y.org"], None) })
        .unwrap();
    w.edit("ada", &made.id, title("Dinner")).unwrap();
    w.round().await;
    assert!(w.mail().is_empty() && w.told("bob").is_empty());
    assert!(made.guests.is_empty());

    // Asked for later, it goes to both.
    let asked = w.edit("ada", &made.id, UpdateEventRequest { invite_guests: true, ..Default::default() }).unwrap();
    assert_eq!(asked.guests.len(), 2);
    w.round().await;
    assert_eq!(w.subjects(), ["out@y.org Invitation: Dinner"]);
    assert_eq!(w.told("bob"), ["event_invited"]);
}

#[actix_web::test]
async fn an_outside_guest_gets_a_calendar_file_and_links_and_answers() {
    let w = World::new();
    let made = w.meet(&["Out@Y.org", "bob@x.org", "ada@x.org"], None);
    w.round().await;
    w.round().await;
    let mail = w.mail();
    assert_eq!(mail.len(), 1, "once, and not to the organiser");
    let m = &mail[0];
    assert_eq!(m["headers"]["Reply-To"], "ada@x.org");
    assert_eq!(m["calendar"]["method"], "REQUEST");
    let ics = m["calendar"]["ics"].as_str().unwrap().replace("\r\n ", "");
    for line in [
        "METHOD:REQUEST", "SEQUENCE:0", "ORGANIZER;CN=Ada:mailto:ada@x.org", "DTSTART;TZID=Europe/Paris:20990105T110000",
        "ATTENDEE;ROLE=REQ-PARTICIPANT;PARTSTAT=NEEDS-ACTION;RSVP=FALSE:mailto:out@y.org",
    ] {
        assert!(ics.contains(&format!("{line}\r\n")), "{line} in {ics}");
    }
    assert!(ics.contains(&format!("UID:{}@neutrino", made.id)));
    let all = m.to_string();
    assert!(!all.contains("bob@x.org"), "other guests are not named: {all}");
    let body = m["body"].as_str().unwrap();
    assert!(body.contains("When: Monday 5 January 2099, 11:00 to 12:00 (Europe/Paris)"), "{body}");
    assert!(m["html"].as_str().unwrap().contains("Lunch &lt;3"));

    // The link opens this invitation and no other.
    let link = body.lines().find_map(|l| l.strip_prefix("Yes: ")).unwrap();
    let t = link.strip_prefix("https://n.test/invitation#t=").unwrap().strip_suffix("&r=accepted").unwrap();
    let id = open_token(SECRET, t).expect("opens");
    assert_eq!(id, w.invitation("out@y.org").id);
    assert_eq!(open_token("other", t), None);
    let forged = token(SECRET, &id).replace(&id, &w.invitation("bob@x.org").id);
    assert_eq!(open_token(SECRET, &forged), None);

    w.reply("out@y.org", Reply::Accepted).unwrap();
    let seen = w.events.get_event(&user("ada"), &made.id).unwrap();
    assert_eq!(seen.guests.iter().find(|g| g.email == "out@y.org").unwrap().reply, Reply::Accepted);
    w.round().await;
    w.round().await;
    assert_eq!(w.told("ada"), ["event_reply"], "told once");
    assert_eq!(w.mail().len(), 1, "an answer is not a change to the event");
}

#[actix_web::test]
async fn a_guest_here_gets_the_event_when_they_say_yes_and_it_follows_the_organisers() {
    let w = World::new();
    let made = w.meet(&["bob@x.org"], Some("FREQ=WEEKLY"));
    w.events.cancel_occurrence(&user("ada"), &made.id, "2099-01-19T10:00:00Z").unwrap();
    w.round().await;
    assert!(w.calendar_of("bob").is_empty(), "nothing appears unasked");

    w.reply("bob@x.org", Reply::Tentative).unwrap();
    let copy = w.calendar_of("bob");
    assert_eq!(copy.len(), 2, "the series and its cancelled occurrence");
    assert_eq!((copy[0].title.as_str(), copy[0].recurrence_rule.as_deref()), ("Lunch <3", Some("FREQ=WEEKLY")));
    assert_eq!(copy[0].availability.as_str(), "tentative");
    assert_eq!(copy[0].invitation.as_ref().unwrap().organizer_email, "ada@x.org");
    assert!(copy[0].guests.is_empty(), "who said what is the organiser's to see");
    assert!(copy[1].cancelled);

    // Saying yes changes how it shows, on the same event.
    w.reply("bob@x.org", Reply::Accepted).unwrap();
    let again = w.calendar_of("bob");
    assert_eq!((again[0].id.as_str(), again[0].availability.as_str()), (copy[0].id.as_str(), "busy"));

    w.edit("ada", &made.id, UpdateEventRequest {
        start_time: Some("2099-01-05T12:00:00Z".into()), end_time: Some("2099-01-05T13:00:00Z".into()), ..Default::default()
    }).unwrap();
    w.events.edit_occurrence(&user("ada"), &made.id, "2099-01-12T12:00:00Z", title("Picnic")).unwrap();
    w.round().await;
    let moved = w.calendar_of("bob");
    assert_eq!(moved[0].start_time, "2099-01-05T12:00:00Z");
    assert!(moved.iter().any(|e| e.title == "Picnic" && e.recurring_event_id.as_ref() == Some(&copy[0].id)), "{moved:?}");
    assert_eq!(moved.len(), 3);
    assert_eq!(w.told("bob"), ["event_invited", "event_changed"], "one message for both edits");

    let skipped = w.calendar_of("ada").into_iter().find(|e| e.cancelled).unwrap();
    w.events.restore_occurrence(&user("ada"), &made.id, &skipped.id).unwrap();
    w.round().await;
    assert!(!w.calendar_of("bob").iter().any(|e| e.cancelled));
    let seen = w.invitation("bob@x.org").checked_at.unwrap();
    assert!(seen > skipped.updated_at.parse::<chrono::DateTime<Utc>>().unwrap().naive_utc());

    w.events.delete_event(&user("ada"), &made.id).unwrap();
    w.round().await;
    w.round().await;
    assert!(w.calendar_of("bob").is_empty());
    assert_eq!(w.told("bob").last().unwrap(), "event_cancelled");
    assert_eq!(w.told("bob").len(), 4);
    assert_eq!(w.reply("bob@x.org", Reply::Accepted).unwrap_err().status, 410);
}

#[actix_web::test]
async fn a_guest_can_only_change_what_is_theirs() {
    let w = World::new();
    w.meet(&["bob@x.org"], Some("FREQ=WEEKLY"));
    w.round().await;
    w.reply("bob@x.org", Reply::Accepted).unwrap();
    let copy = w.calendar_of("bob").remove(0);
    let bob = user("bob");

    // What a form sends: every field, only one of them changed.
    let whole = UpdateEventRequest {
        title: Some(copy.title.clone()), description: copy.description.clone(), location: copy.location.clone(),
        start_time: Some("2099-01-05T10:00:00.000Z".into()), end_time: Some(copy.end_time.clone()), all_day: Some(false),
        recurrence_rule: copy.recurrence_rule.clone(), timezone: Some("Asia/Tokyo".into()),
        attendees: Some(copy.attendees.clone()),
        availability: Some(crate::calendar::events::availability::Availability::Free),
        ..Default::default()
    };
    let saved = w.edit("bob", &copy.id, whole.clone()).unwrap();
    assert_eq!((saved.availability.as_str(), saved.timezone.as_deref()), ("free", Some("Europe/Paris")));
    for req in [
        title("Mine"),
        UpdateEventRequest { start_time: Some("2099-01-05T09:00:00Z".into()), ..whole.clone() },
        UpdateEventRequest { attendees: Some(vec!["zed@y.org".into()]), ..whole.clone() },
        UpdateEventRequest { recurrence_rule: Some(String::new()), ..whole.clone() },
        UpdateEventRequest { invite_guests: true, ..whole },
    ] {
        assert_eq!(w.edit("bob", &copy.id, req).unwrap_err().code, "NOT_THE_ORGANIZER");
    }
    let at = "2099-01-12T10:00:00Z";
    assert_eq!(w.events.cancel_occurrence(&bob, &copy.id, at).unwrap_err().code, "NOT_THE_ORGANIZER");
    assert_eq!(w.events.edit_occurrence(&bob, &copy.id, at, title("x")).unwrap_err().code, "NOT_THE_ORGANIZER");
    assert_eq!(w.events.delete_event_from(&bob, &copy.id, Some(at)).unwrap_err().code, "NOT_THE_ORGANIZER");
    let split = SplitEventRequest { original_start_time: at.into(), changes: title("x") };
    assert_eq!(w.events.split_event(&bob, &copy.id, split).unwrap_err().code, "NOT_THE_ORGANIZER");

    // Deleting it says no.
    w.events.delete_event(&bob, &copy.id).unwrap();
    assert_eq!(w.invitation("bob@x.org").reply(), Reply::Declined);
    w.round().await;
    assert_eq!(w.told("ada"), ["event_reply"]);
    assert!(w.calendar_of("bob").is_empty());
}

#[actix_web::test]
async fn taking_a_guest_off_tells_them_and_putting_them_back_asks_again() {
    let w = World::new();
    let made = w.meet(&["out@y.org", "no@y.org"], None);
    w.round().await;
    w.reply("no@y.org", Reply::Declined).unwrap();
    let guests = |g: &[&str], invite_guests| UpdateEventRequest {
        attendees: Some(g.iter().map(|s| s.to_string()).collect()), invite_guests, ..Default::default()
    };
    w.edit("ada", &made.id, guests(&[], false)).unwrap();
    w.round().await;
    assert_eq!(w.subjects()[2..], ["out@y.org Cancelled: Lunch <3"], "not to who had said no");
    assert_eq!(w.mail()[2]["calendar"]["method"], "CANCEL");
    assert!(w.mail()[2]["calendar"]["ics"].as_str().unwrap().contains("SEQUENCE:1\r\n"));
    assert!(w.events.get_event(&user("ada"), &made.id).unwrap().guests.is_empty());

    w.edit("ada", &made.id, guests(&["out@y.org"], true)).unwrap();
    w.round().await;
    assert_eq!(w.subjects()[3..], ["out@y.org Invitation: Lunch <3"]);
}

#[actix_web::test]
async fn splitting_a_series_keeps_the_guests_and_their_answers() {
    let w = World::new();
    let made = w.meet(&["bob@x.org"], Some("FREQ=WEEKLY"));
    w.round().await;
    w.reply("bob@x.org", Reply::Accepted).unwrap();
    let split = SplitEventRequest { original_start_time: "2099-01-19T10:00:00Z".into(), changes: title("New lunch") };
    let new = w.events.split_event(&user("ada"), &made.id, split).unwrap();
    assert_eq!(new.guests[0].reply, Reply::Accepted);
    w.round().await;
    let bobs = w.calendar_of("bob");
    assert_eq!(bobs.iter().map(|e| e.title.as_str()).collect::<Vec<_>>(), ["Lunch <3", "New lunch"]);
    assert!(bobs[0].recurrence_rule.as_deref().unwrap().contains("UNTIL"), "{:?}", bobs[0].recurrence_rule);
    assert!(!w.told("bob").contains(&"event_cancelled".to_string()));
}

#[actix_web::test]
async fn an_address_nobody_proved_is_theirs_is_an_outside_one() {
    let w = World::new();
    w.meet(&["eve@x.org"], None);
    w.round().await;
    assert!(w.told("eve").is_empty());
    assert_eq!(w.subjects(), ["eve@x.org Invitation: Lunch <3"]);
    // And its owner can't have mail sent for them until they prove it.
    let refused = w.events.create_event(&user("eve"), meeting(&["out@y.org"], None)).unwrap_err();
    assert_eq!(refused.code, "EMAIL_NOT_VERIFIED");
    assert!(w.calendar_of("eve").is_empty(), "nothing half done");
}

#[actix_web::test]
async fn limits_hold_back_and_a_block_stops() {
    let w = World::with(|e| e.with_daily_limit(2));
    w.meet(&["a@y.org", "b@y.org", "c@y.org"], None);
    let now = Utc::now().naive_utc() + Duration::minutes(1);
    w.round_at(now).await;
    w.round_at(now + Duration::hours(2)).await;
    assert_eq!(w.mail().len(), 2);
    w.round_at(now + Duration::hours(26)).await;
    assert_eq!(w.mail().len(), 3, "the rest go when there is room again");

    store::block(&mut w.pool.get().unwrap(), "stop@y.org", now).unwrap();
    let made = w.meet(&["stop@y.org"], None);
    w.round_at(now + Duration::hours(60)).await;
    assert_eq!(w.mail().len(), 3);
    assert!(!made.guests[0].failed);

    let many: Vec<String> = (0..101).map(|i| format!("g{i}@y.org")).collect();
    let many: Vec<&str> = many.iter().map(String::as_str).collect();
    assert_eq!(w.events.create_event(&user("ada"), meeting(&many, None)).unwrap_err().status, 400);
    assert_eq!(w.events.create_event(&user("ada"), meeting(&["not an address"], None)).unwrap_err().status, 400);
}

#[actix_web::test]
async fn a_message_that_cannot_be_sent_is_tried_again_then_given_up_on() {
    let w = World::new();
    std::fs::create_dir(&w.outbox).unwrap(); // Nothing can be written there.
    let made = w.meet(&["out@y.org"], None);
    let mut at = Utc::now().naive_utc() + Duration::minutes(1);
    w.round_at(at).await;
    assert_eq!(w.invitation("out@y.org").attempts, 1);
    w.round_at(at).await;
    assert_eq!(w.invitation("out@y.org").attempts, 1, "not at once");
    for _ in 0..6 {
        at += Duration::days(1);
        w.round_at(at).await;
    }
    assert!(w.events.get_event(&user("ada"), &made.id).unwrap().guests[0].failed);
    std::fs::remove_dir(&w.outbox).unwrap();

    w.edit("ada", &made.id, UpdateEventRequest { invite_guests: true, ..Default::default() }).unwrap();
    w.round_at(at).await;
    assert_eq!(w.mail().len(), 1);
}

#[actix_web::test]
async fn an_edit_is_left_to_settle_before_guests_hear_of_it() {
    let w = World::new();
    let made = w.meet(&["out@y.org"], None);
    w.round_at(Utc::now().naive_utc()).await;
    assert_eq!(w.mail().len(), 1, "an invitation goes at once");
    w.edit("ada", &made.id, title("Dinner")).unwrap();
    w.round_at(Utc::now().naive_utc() + Duration::seconds(5)).await;
    assert_eq!(w.mail().len(), 1);
    w.edit("ada", &made.id, title("Supper")).unwrap();
    w.round().await;
    assert_eq!(w.subjects()[1..], ["out@y.org Changed: Supper"]);
}
