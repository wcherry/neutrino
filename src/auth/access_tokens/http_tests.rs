//! Personal access tokens over HTTP: the real extractors, calendar routes, audit middleware and
//! migrations, over an in-memory database.

use std::sync::Arc;

use actix_web::middleware::from_fn;
use actix_web::{test, web, App};
use diesel::prelude::*;
use serde_json::{json, Value};

use super::audit::record_token_requests;
use super::service::tests::{calendar, exec, pool, scope, user};
use super::service::AccessTokensService;
use crate::calendar::calendars::api::CalendarsApiState;
use crate::calendar::calendars::service::CalendarsService;
use crate::calendar::events::api::EventsApiState;
use crate::calendar::events::attendees::AttendeesRepository;
use crate::calendar::events::repository::EventsRepository;
use crate::calendar::events::service::EventsService;
use crate::calendar::reminders::api::RemindersApiState;
use crate::calendar::reminders::repository::RemindersRepository;
use crate::calendar::reminders::service::RemindersService;
use crate::calendar::tasks::api::TasksApiState;
use crate::calendar::tasks::repository::TasksRepository;
use crate::calendar::tasks::service::TasksService;
use crate::schema::audit_events;
use crate::shared::{DbPool, TokenService};

struct World {
    pool: DbPool,
    tokens: Arc<AccessTokensService>,
    jwt: String,
}

fn world() -> World {
    let pool = pool();
    user(&pool, "u1", "ada@example.com");
    calendar(&pool, "home", "u1");
    calendar(&pool, "work", "u1");
    exec(&pool, "INSERT INTO task_lists (id, user_id, name, created_at, updated_at) VALUES ('groceries', 'u1', 'Groceries', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)");
    exec(&pool, "INSERT INTO task_lists (id, user_id, name, created_at, updated_at) VALUES ('secret', 'u1', 'Secret', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)");
    let jwt = TokenService::new_with_expiry("secret".into(), 900, 3600)
        .generate_access_token_with_admin("u1", "ada@example.com", false)
        .unwrap();
    World {
        tokens: Arc::new(AccessTokensService::new(pool.clone(), 600)),
        pool,
        jwt,
    }
}

macro_rules! app {
    ($w:expr) => {{
        let events = Arc::new(EventsService::new(
            Arc::new(EventsRepository::new($w.pool.clone())),
            Arc::new(AttendeesRepository::new($w.pool.clone())),
        ));
        let tasks = Arc::new(TasksService::new(Arc::new(TasksRepository::new($w.pool.clone())), events.clone()));
        test::init_service(
            App::new()
                .app_data(web::Data::new($w.pool.clone()))
                .app_data(web::Data::new(Arc::new(TokenService::new_with_expiry("secret".into(), 900, 3600))))
                .app_data(web::Data::new($w.tokens.clone()))
                .app_data(web::Data::new(EventsApiState { events_service: events.clone() }))
                .app_data(web::Data::new(CalendarsApiState {
                    calendars_service: Arc::new(CalendarsService::new($w.pool.clone())),
                }))
                .app_data(web::Data::new(RemindersApiState {
                    reminders_service: Arc::new(RemindersService::new(Arc::new(RemindersRepository::new($w.pool.clone())))),
                }))
                .app_data(web::Data::new(TasksApiState { tasks_service: tasks }))
                .service(
                    web::scope("/api/v1")
                        .wrap(from_fn(record_token_requests))
                        .configure(crate::auth::api::configure)
                        .configure(crate::calendar::configure),
                ),
        )
        .await
    }};
}

fn create_token(w: &World, scopes: Vec<super::scopes::Scope>) -> String {
    let ada = crate::shared::AuthenticatedUser {
        user_id: "u1".into(),
        email: "ada@example.com".into(),
        token: String::new(),
        is_admin: false,
    };
    w.tokens
        .create(&ada, super::service::tests::request(scopes))
        .unwrap()
        .token
}

/// Sends one request with a bearer token; `(status, JSON body or null)`.
macro_rules! call {
    ($app:expr, $method:expr, $uri:expr, $bearer:expr, $body:expr) => {{
        let mut req = test::TestRequest::default()
            .method($method.parse().unwrap())
            .uri(&$uri)
            .insert_header(("Authorization", format!("Bearer {}", $bearer)));
        let body: Option<Value> = $body;
        if let Some(body) = body {
            req = req.set_json(body);
        }
        let resp = test::call_service($app, req.to_request()).await;
        let status = resp.status().as_u16();
        let bytes = test::read_body(resp).await;
        (status, serde_json::from_slice::<Value>(&bytes).unwrap_or(Value::Null))
    }};
}

fn event(calendar: &str) -> Value {
    json!({
        "title": format!("in {calendar}"),
        "startTime": "2026-12-10T09:00:00Z",
        "endTime": "2026-12-10T10:00:00Z",
        "calendarId": calendar,
    })
}

#[actix_web::test]
async fn a_calendar_token_sees_and_writes_only_its_calendar() {
    let w = world();
    let app = app!(w);
    let (s, home_event) = call!(&app, "POST", "/api/v1/calendar/events", &w.jwt, Some(event("home")));
    assert_eq!(s, 201);
    let (_, work_event) = call!(&app, "POST", "/api/v1/calendar/events", &w.jwt, Some(event("work")));

    let token = create_token(&w, vec![scope("calendar:read", r#"["home"]"#), scope("calendar:write", r#"["home"]"#)]);

    let (s, cals) = call!(&app, "GET", "/api/v1/calendar/calendars", &token, None);
    assert_eq!(s, 200);
    let ids: Vec<&str> = cals["calendars"].as_array().unwrap().iter().map(|c| c["id"].as_str().unwrap()).collect();
    assert_eq!(ids, vec!["home"]);

    let (s, listed) = call!(&app, "GET", "/api/v1/calendar/events?from=2026-12-01T00:00:00Z&to=2026-12-31T00:00:00Z", &token, None);
    assert_eq!(s, 200);
    let titles: Vec<&str> = listed["events"].as_array().unwrap().iter().map(|e| e["title"].as_str().unwrap()).collect();
    assert_eq!(titles, vec!["in home"]);

    let work_id = work_event["id"].as_str().unwrap();
    let (s, _) = call!(&app, "GET", &format!("/api/v1/calendar/events/{work_id}"), &token, None);
    assert_eq!(s, 404, "an event in another calendar reads as absent");
    let (s, _) = call!(&app, "DELETE", &format!("/api/v1/calendar/events/{work_id}"), &token, None);
    assert_eq!(s, 404);

    let (s, _) = call!(&app, "POST", "/api/v1/calendar/events", &token, Some(event("work")));
    assert_eq!(s, 404, "can't create in a calendar outside the scope");
    let (s, _) = call!(&app, "POST", "/api/v1/calendar/events", &token, Some(json!({
        "title": "nowhere", "startTime": "2026-12-10T09:00:00Z", "endTime": "2026-12-10T10:00:00Z"
    })));
    assert_eq!(s, 400, "a token must name the calendar");
    let (s, _) = call!(&app, "POST", "/api/v1/calendar/events", &token, Some(event("home")));
    assert_eq!(s, 201);

    let home_id = home_event["id"].as_str().unwrap();
    let (s, _) = call!(&app, "PUT", &format!("/api/v1/calendar/events/{home_id}"), &token, Some(json!({"calendarId": "work"})));
    assert_eq!(s, 404, "can't move an event out to a calendar outside the scope");

    let (s, changes) = call!(&app, "GET", "/api/v1/calendar/events/changes?since=2000-01-01T00:00:00Z", &token, None);
    assert_eq!(s, 200);
    assert!(changes["events"].as_array().unwrap().iter().all(|e| e["calendarId"] == "home"));
}

#[actix_web::test]
async fn a_read_only_token_cannot_write() {
    let w = world();
    let app = app!(w);
    let token = create_token(&w, vec![scope("calendar:read", "\"*\"")]);
    let (s, body) = call!(&app, "POST", "/api/v1/calendar/events", &token, Some(event("home")));
    assert_eq!(s, 403);
    assert_eq!(body["error"]["code"], "PAT_SCOPE");
    let (s, _) = call!(&app, "GET", "/api/v1/calendar/tasks", &token, None);
    assert_eq!(s, 403, "calendar scopes don't reach tasks");
}

#[actix_web::test]
async fn endpoints_that_did_not_opt_in_refuse_tokens() {
    let w = world();
    let app = app!(w);
    let token = create_token(&w, vec![scope("calendar:read", "\"*\""), scope("calendar:write", "\"*\"")]);
    for (method, uri) in [
        ("POST", "/api/v1/calendar/calendars"),
        ("DELETE", "/api/v1/calendar/calendars/home"),
        ("GET", "/api/v1/auth/access-tokens"),
        ("POST", "/api/v1/auth/access-tokens"),
        ("POST", "/api/v1/calendar/tasks/lists"),
    ] {
        let (s, body) = call!(&app, method, uri.to_string(), &token, Some(json!({})));
        assert_eq!(s, 403, "{method} {uri}");
        assert_eq!(body["error"]["code"], "PAT_NOT_ALLOWED", "{method} {uri}");
    }
    // Never in the query string, even on an endpoint that takes tokens.
    let resp = test::call_service(
        &app,
        test::TestRequest::get().uri(&format!("/api/v1/calendar/calendars?token={token}")).to_request(),
    )
    .await;
    assert_eq!(resp.status().as_u16(), 401);
}

#[actix_web::test]
async fn a_tasks_token_reaches_only_its_lists() {
    let w = world();
    let app = app!(w);
    let (_, secret_task) = call!(&app, "POST", "/api/v1/calendar/tasks", &w.jwt, Some(json!({"title": "hidden", "listId": "secret"})));
    let (_, loose_task) = call!(&app, "POST", "/api/v1/calendar/tasks", &w.jwt, Some(json!({"title": "loose"})));
    let token = create_token(&w, vec![scope("tasks:read", r#"["groceries"]"#), scope("tasks:write", r#"["groceries"]"#)]);

    let (s, made) = call!(&app, "POST", "/api/v1/calendar/tasks", &token, Some(json!({"title": "milk", "listId": "groceries"})));
    assert_eq!(s, 201);
    assert_eq!(made["listId"], "groceries");
    let (s, _) = call!(&app, "POST", "/api/v1/calendar/tasks", &token, Some(json!({"title": "x"})));
    assert_eq!(s, 400, "a token must name the list");

    let (_, lists) = call!(&app, "GET", "/api/v1/calendar/tasks/lists", &token, None);
    assert_eq!(lists["taskLists"].as_array().unwrap().len(), 1);
    let (_, tasks) = call!(&app, "GET", "/api/v1/calendar/tasks", &token, None);
    let titles: Vec<&str> = tasks.as_array().unwrap().iter().map(|t| t["title"].as_str().unwrap()).collect();
    assert_eq!(titles, vec!["milk"]);
    let (s, _) = call!(&app, "GET", "/api/v1/calendar/tasks?listId=secret", &token, None);
    assert_eq!(s, 404);

    let made_id = made["id"].as_str().unwrap();
    let (s, done) = call!(&app, "PATCH", &format!("/api/v1/calendar/tasks/{made_id}"), &token, Some(json!({"done": true})));
    assert_eq!(s, 200);
    assert_eq!(done["done"], true);
    for other in [&secret_task, &loose_task] {
        let id = other["id"].as_str().unwrap();
        let (s, _) = call!(&app, "PATCH", &format!("/api/v1/calendar/tasks/{id}"), &token, Some(json!({"done": true})));
        assert_eq!(s, 404);
    }
    let (s, _) = call!(&app, "POST", &format!("/api/v1/calendar/tasks/{made_id}/lists/secret"), &token, None);
    assert_eq!(s, 404, "can't move a task into a list outside the scope");
}

#[actix_web::test]
async fn every_token_request_is_audited_and_others_are_not() {
    let w = world();
    let app = app!(w);
    let token = create_token(&w, vec![scope("calendar:read", r#"["home"]"#)]);
    let (_, made) = call!(&app, "POST", "/api/v1/calendar/events", &w.jwt, Some(event("home")));
    let id = made["id"].as_str().unwrap();
    call!(&app, "GET", &format!("/api/v1/calendar/events/{id}"), &token, None);
    call!(&app, "POST", "/api/v1/calendar/events", &token, Some(event("home")));

    let rows: Vec<(String, Option<String>, Option<String>, i32)> = audit_events::table
        .order(audit_events::created_at.asc())
        .select((audit_events::action, audit_events::resource_type, audit_events::resource_id, audit_events::status))
        .load(&mut w.pool.get().unwrap())
        .unwrap();
    assert_eq!(rows.len(), 2, "the session's own request isn't audited");
    assert_eq!(rows[0].0, "GET /api/v1/calendar/events/{id}");
    assert_eq!(rows[0].1.as_deref(), Some("event"));
    assert_eq!(rows[0].2.as_deref(), Some(id));
    assert_eq!(rows[0].3, 200);
    assert_eq!(rows[1].0, "POST /api/v1/calendar/events");
    assert_eq!(rows[1].3, 403);
}

#[actix_web::test]
async fn a_revoked_token_is_refused_at_once() {
    let w = world();
    let app = app!(w);
    let token = create_token(&w, vec![scope("calendar:read", "\"*\"")]);
    let (s, _) = call!(&app, "GET", "/api/v1/calendar/calendars", &token, None);
    assert_eq!(s, 200);
    let (_, listed) = call!(&app, "GET", "/api/v1/auth/access-tokens", &w.jwt, None);
    let id = listed["accessTokens"][0]["id"].as_str().unwrap().to_string();
    let (s, _) = call!(&app, "DELETE", &format!("/api/v1/auth/access-tokens/{id}"), &w.jwt, None);
    assert_eq!(s, 204);
    let (s, body) = call!(&app, "GET", "/api/v1/calendar/calendars", &token, None);
    assert_eq!(s, 401);
    assert_eq!(body["error"]["code"], "PAT_INVALID");
}
