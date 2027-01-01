use std::sync::{Arc, Mutex};

use actix_web::{test as web_test, web, App, HttpRequest, HttpResponse, HttpServer};
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine;
use chrono::{Duration, NaiveDateTime, Utc};
use diesel::connection::SimpleConnection;
use diesel::prelude::*;
use diesel::r2d2::{ConnectionManager, Pool};
use diesel_migrations::MigrationHarness;
use ring::signature::{UnparsedPublicKey, ECDSA_P256_SHA256_FIXED};

use super::sender::Push;
use super::store::{self, Category, News, Settings};
use super::vapid::Vapid;
use crate::calendar::reminder_engine;
use crate::schema::reminders;
use crate::shared::DbPool;

fn pool() -> DbPool {
    let pool = Pool::builder().max_size(1).build(ConnectionManager::<SqliteConnection>::new(":memory:")).unwrap();
    pool.get().unwrap().run_pending_migrations(crate::MIGRATIONS).unwrap();
    pool.get()
        .unwrap()
        .batch_execute(
            "INSERT INTO users (id, email, name, password_hash, created_at, role, totp_enabled) VALUES
               ('ada', 'ada@x.org', 'Ada', 'x', '2026-01-01 00:00:00', 'user', 0),
               ('bob', 'bob@x.org', 'Bob', 'x', '2026-01-01 00:00:00', 'user', 0);",
        )
        .unwrap();
    pool
}

fn at(s: &str) -> NaiveDateTime {
    NaiveDateTime::parse_from_str(s, "%Y-%m-%d %H:%M").unwrap()
}

fn news(title: &str) -> News {
    News { tag: title.into(), title: title.into(), body: String::new(), path: "/calendar".into() }
}

fn quiet(from: i32, to: i32, zone: &str) -> Settings {
    Settings {
        user_id: "ada".into(),
        reminders: true,
        shares: true,
        comments: false,
        requests: true,
        invitations: true,
        quiet_from: Some(from),
        quiet_to: Some(to),
        timezone: zone.into(),
    }
}

/// A stand-in for a push service: it keeps each request, and answers with the status it is set to.
struct Service {
    base: String,
    seen: Arc<Mutex<Vec<(String, String, usize)>>>,
    status: Arc<Mutex<u16>>,
}

async fn service() -> Service {
    let seen: Arc<Mutex<Vec<(String, String, usize)>>> = Default::default();
    let status = Arc::new(Mutex::new(201));
    let (s, st) = (seen.clone(), status.clone());
    let server = HttpServer::new(move || {
        let (seen, status) = (s.clone(), st.clone());
        App::new().default_service(web::to(move |req: HttpRequest, body: web::Bytes| {
            let auth = req.headers().get("Authorization").map_or("", |v| v.to_str().unwrap()).to_string();
            // What a relay is sent is kept in place of the signature it doesn't get.
            let auth = if auth.is_empty() { String::from_utf8(body.to_vec()).unwrap() } else { auth };
            seen.lock().unwrap().push((req.path().to_string(), auth, body.len()));
            let code = *status.lock().unwrap();
            async move { HttpResponse::build(actix_web::http::StatusCode::from_u16(code).unwrap()).finish() }
        }))
    })
    .workers(1)
    .bind("127.0.0.1:0")
    .unwrap();
    let base = format!("http://{}", server.addrs()[0]);
    actix_web::rt::spawn(server.run());
    Service { base, seen, status }
}

fn push(pool: &DbPool) -> Arc<Push> {
    let mut push = Push::new(pool.clone(), "https://n.test/").unwrap();
    push.allow_host("127.0.0.1");
    Arc::new(push)
}

#[actix_web::test]
async fn a_push_has_no_content_and_the_device_fetches_it_once() {
    let service = service().await;
    let pool = pool();
    let push = push(&pool);
    let add = |user: &str, path: &str| {
        push.db(|c| store::add_device(c, user, "web", &format!("{}{path}", service.base), None, "Firefox")).unwrap()
    };
    push.queue("ada", Category::Reminder, &news("Before the device"));
    let (_, token) = add("ada", "/ada");
    let (_, other) = add("bob", "/bob");
    push.queue("ada", Category::Reminder, &news("Dentist"));
    push.queue("ada", Category::Share, &news("Plan"));

    push.round(Utc::now().naive_utc()).await.unwrap();
    push.round(Utc::now().naive_utc()).await.unwrap();
    {
        let seen = service.seen.lock().unwrap();
        // Two messages, one push, and none for Bob.
        assert_eq!(seen.len(), 1);
        assert_eq!((seen[0].0.as_str(), seen[0].2), ("/ada", 0));

        // Signed for that push service, with the key browsers are given.
        let (jwt, key) = seen[0].1.strip_prefix("vapid t=").unwrap().split_once(", k=").unwrap();
        assert_eq!(key, push.vapid.public_key);
        let (signed, signature) = jwt.rsplit_once('.').unwrap();
        let bytes = |s: &str| URL_SAFE_NO_PAD.decode(s).unwrap();
        UnparsedPublicKey::new(&ECDSA_P256_SHA256_FIXED, bytes(key)).verify(signed.as_bytes(), &bytes(signature)).unwrap();
        let claims: serde_json::Value = serde_json::from_slice(&bytes(signed.split_once('.').unwrap().1)).unwrap();
        assert_eq!(claims["aud"], service.base.as_str());
        assert_eq!(claims["sub"], "https://n.test");
    }

    let app = web_test::init_service(
        App::new().app_data(web::Data::new(push.clone())).configure(super::api::configure),
    )
    .await;
    let fetch = |token: String| web_test::TestRequest::post().uri("/push/fetch").insert_header(("X-Push-Token", token)).to_request();
    let titles = |v: serde_json::Value| -> Vec<String> {
        v["messages"].as_array().unwrap().iter().map(|m| m["title"].as_str().unwrap().to_string()).collect()
    };
    let first: serde_json::Value = web_test::call_and_read_body_json(&app, fetch(token.clone())).await;
    assert_eq!(titles(first), ["Dentist", "Plan"]);
    let again: serde_json::Value = web_test::call_and_read_body_json(&app, fetch(token)).await;
    assert!(titles(again).is_empty());
    let bobs: serde_json::Value = web_test::call_and_read_body_json(&app, fetch(other)).await;
    assert!(titles(bobs).is_empty());
    assert_eq!(web_test::call_service(&app, fetch("wrong".into())).await.status(), 401);
}

#[actix_web::test]
async fn a_device_that_is_gone_is_forgotten_and_a_service_that_is_down_is_tried_again() {
    let service = service().await;
    let pool = pool();
    let push = push(&pool);
    push.db(|c| store::add_device(c, "ada", "web", &format!("{}/a", service.base), None, "")).unwrap();
    push.queue("ada", Category::Reminder, &news("x"));
    let count = || service.seen.lock().unwrap().len();
    let now = Utc::now().naive_utc();

    *service.status.lock().unwrap() = 500;
    push.round(now).await.unwrap();
    push.round(now + Duration::seconds(5)).await.unwrap();
    assert_eq!(count(), 1);
    push.round(now + Duration::seconds(20)).await.unwrap();
    assert_eq!(count(), 2);
    // It gives up in the end, and starts again with the next message.
    for hours in 1..20 {
        push.round(now + Duration::hours(hours)).await.unwrap();
    }
    assert_eq!(count(), 6);

    *service.status.lock().unwrap() = 410;
    push.queue("ada", Category::Reminder, &news("y"));
    push.round(now + Duration::hours(30)).await.unwrap();
    assert_eq!(push.db(|c| store::devices(c, "ada")).unwrap().len(), 0);
}

#[test]
fn only_push_services_are_ever_sent_to() {
    let push = Push::new(pool(), "http://localhost").unwrap();
    for good in [
        "https://fcm.googleapis.com/fcm/send/abc",
        "https://updates.push.services.mozilla.com/wpush/v2/x",
        "https://web.push.apple.com/abc",
        "https://wns2-par02p.notify.windows.com/w/?token=x",
    ] {
        assert!(push.endpoint(good).is_some(), "{good}");
    }
    for bad in [
        "http://fcm.googleapis.com/x",
        "https://evil.example/fcm.googleapis.com",
        "https://evilpush.apple.com.example/x",
        "https://notpush.apple.com/x",
        "https://127.0.0.1/x",
        "https://fcm.googleapis.com:8443/x",
        "https://user:pw@fcm.googleapis.com/x",
        "file:///etc/passwd",
        "",
    ] {
        assert!(push.endpoint(bad).is_none(), "{bad}");
    }
}

#[test]
fn quiet_hours_hold_everything_but_reminders() {
    let night = quiet(22 * 60, 7 * 60, "Europe/Paris");
    // 23:30 in Paris in winter, then 06:00 the next morning, then 07:00.
    assert_eq!(night.quiet_until(at("2026-01-10 22:30")), Some(at("2026-01-11 06:00")));
    assert_eq!(night.quiet_until(at("2026-01-11 05:00")), Some(at("2026-01-11 06:00")));
    assert_eq!(night.quiet_until(at("2026-01-11 06:00")), None);
    let lunch = quiet(12 * 60, 13 * 60, "UTC");
    assert_eq!(lunch.quiet_until(at("2026-01-11 12:59")), Some(at("2026-01-11 13:00")));
    assert_eq!(lunch.quiet_until(at("2026-01-11 11:59")), None);

    let pool = pool();
    let push = push(&pool);
    let now = at("2026-01-10 23:00");
    push.db(|c| {
        let (id, _) = store::add_device(c, "ada", "web", "http://127.0.0.1/a", None, "")?;
        store::save_settings(c, &night)?;
        assert!(store::queue(c, "ada", Category::Share, &news("Plan"), now)?);
        assert!(store::queue(c, "ada", Category::Reminder, &news("Pills"), now)?);
        assert!(!store::queue(c, "ada", Category::Comment, &news("Off"), now)?);
        let fetch = |c: &mut SqliteConnection| {
            let device = store::devices(c, "ada").unwrap().into_iter().find(|d| d.id == id).unwrap();
            store::fetch(c, &device).unwrap().into_iter().map(|m| m.title).collect::<Vec<_>>()
        };
        assert_eq!(fetch(c), ["Pills"]);
        store::tidy(c, at("2026-01-11 05:59"))?;
        assert!(fetch(c).is_empty());
        // It was queued before the reminder that has already been fetched, and still arrives.
        store::tidy(c, at("2026-01-11 06:00"))?;
        assert_eq!(store::to_tell(c, now, 10)?.len(), 1);
        assert_eq!(fetch(c), ["Plan"]);
        Ok(())
    })
    .unwrap();
}

#[test]
fn a_browser_notifies_whoever_signed_in_last_and_nobody_once_signed_out_everywhere() {
    let pool = pool();
    let push = push(&pool);
    push.db(|c| {
        let (_, first) = store::add_device(c, "ada", "web", "http://127.0.0.1/a", None, "")?;
        store::add_device(c, "bob", "web", "http://127.0.0.1/a", None, "")?;
        assert!(store::device_by_token(c, &first).is_err());
        assert!(store::devices(c, "ada")?.is_empty());
        assert_eq!(store::devices(c, "bob")?.len(), 1);
        Ok(())
    })
    .unwrap();
    crate::auth::repository::AuthRepository::new(pool.clone()).delete_all_refresh_tokens_for_user("bob").unwrap();
    assert!(push.db(|c| store::devices(c, "bob")).unwrap().is_empty());
}

#[test]
fn the_servers_key_is_made_once() {
    let pool = pool();
    let mut conn = pool.get().unwrap();
    let first = Vapid::load(&mut conn, "").unwrap().public_key;
    assert_eq!(first, Vapid::load(&mut conn, "").unwrap().public_key);
    // An uncompressed P-256 point, which is what `pushManager.subscribe` takes.
    let point = URL_SAFE_NO_PAD.decode(first).unwrap();
    assert_eq!((point.len(), point[0]), (65, 4));
}

#[test]
fn a_reminder_is_pushed_once_when_it_is_due() {
    let pool = pool();
    let mut conn = pool.get().unwrap();
    let c: &mut SqliteConnection = &mut conn;
    c.batch_execute(
        "INSERT INTO calendars (id, user_id, name, color, visible, kind, is_default, created_at, updated_at)
           SELECT 'hidden', 'ada', 'Hidden', '#000000', 0, 'local', 0, '2026-01-01 00:00:00', '2026-01-01 00:00:00';
         INSERT INTO events (id, user_id, title, start_time, end_time, all_day, source, created_at, updated_at, cancelled, calendar_id, availability)
           VALUES ('e', 'ada', 'E', '2026-05-01 09:00:00', '2026-05-01 10:00:00', 0, 'local', '2026-01-01 00:00:00', '2026-01-01 00:00:00', 0, 'hidden', 'busy');
         INSERT INTO reminders (id, user_id, title, due_time, completed, linked_event_id, created_at, updated_at) VALUES
           ('due', 'ada', 'Due', '2026-05-01 08:00:00', 0, NULL, '2026-01-01 00:00:00', '2026-01-01 00:00:00'),
           ('done', 'ada', 'Done', '2026-05-01 08:00:00', 1, NULL, '2026-01-01 00:00:00', '2026-01-01 00:00:00'),
           ('stale', 'ada', 'Stale', '2026-04-01 08:00:00', 0, NULL, '2026-01-01 00:00:00', '2026-01-01 00:00:00'),
           ('later', 'ada', 'Later', '2026-05-01 09:00:00', 0, NULL, '2026-01-01 00:00:00', '2026-01-01 00:00:00'),
           ('unseen', 'ada', 'Unseen', '2026-05-01 08:00:00', 0, 'e', '2026-01-01 00:00:00', '2026-01-01 00:00:00');",
    )
    .unwrap();
    store::add_device(c, "ada", "web", "x", None, "").unwrap();
    let fetch = |c: &mut SqliteConnection| {
        let device = store::devices(c, "ada").unwrap().remove(0);
        store::fetch(c, &device).unwrap().into_iter().map(|m| (m.title, m.tag)).collect::<Vec<_>>()
    };
    let now = at("2026-05-01 08:00");
    reminder_engine::round(c, now).unwrap();
    reminder_engine::round(c, now + Duration::minutes(1)).unwrap();
    assert_eq!(fetch(c), [("Due".to_string(), "due".to_string())]);
    let unchanged: i64 = reminders::table
        .filter(reminders::updated_at.eq(at("2026-01-01 00:00")))
        .count()
        .get_result(c)
        .unwrap();
    assert_eq!(unchanged, 5);
    reminder_engine::round(c, at("2026-05-01 09:00")).unwrap();
    assert_eq!(fetch(c), [("Later".to_string(), "later".to_string())]);
}

#[actix_web::test]
async fn a_phone_is_reached_through_the_relay_which_learns_only_its_token() {
    let service = service().await;
    let pool = pool();
    let mut push = Push::new(pool.clone(), "https://n.test/").unwrap();
    let phone = "ab12".repeat(16);
    assert!(super::api::check_address(&push, "apns", &phone).is_err(), "no relay, no phones");
    push.use_relay(&format!("{}/", service.base));
    let push = Arc::new(push);
    for (kind, address, fine) in [
        ("apns", phone.as_str(), true),
        ("fcm", "abc:DEF_1-23456789", true),
        ("fcm", "https://example.org/an-address", false),
        ("wns", phone.as_str(), false),
        ("web", phone.as_str(), false),
    ] {
        assert_eq!(super::api::check_address(&push, kind, address).is_ok(), fine, "{kind} {address}");
    }

    push.db(|c| store::add_device(c, "ada", "apns", &phone, Some("com.neutrino.calendar"), "iPhone")).unwrap();
    push.queue("ada", Category::Reminder, &news("Dentist"));
    let now = Utc::now().naive_utc();
    // A relay that isn't there is no reason to forget a phone.
    *service.status.lock().unwrap() = 404;
    push.round(now).await.unwrap();
    *service.status.lock().unwrap() = 202;
    push.round(now + Duration::minutes(5)).await.unwrap();
    {
        let seen = service.seen.lock().unwrap();
        assert_eq!(seen.len(), 2);
        assert_eq!(seen[1].0, "/v1/push");
        let body: serde_json::Value = serde_json::from_str(&seen[1].1).unwrap();
        assert_eq!(body, serde_json::json!({ "platform": "apns", "app": "com.neutrino.calendar", "token": phone }));
    }
    *service.status.lock().unwrap() = 410;
    push.queue("ada", Category::Reminder, &news("Vet"));
    push.round(now + Duration::minutes(10)).await.unwrap();
    assert!(push.db(|c| store::devices(c, "ada")).unwrap().is_empty());
}
