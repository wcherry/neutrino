//! Connecting an app the way Claude does, over HTTP, and what it can reach once connected.

use std::sync::Arc;

use actix_web::{test, web, App as ActixApp};
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine;
use chrono::{Duration, NaiveDateTime, Utc};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};

use super::dto::ApproveConnectionRequest;
use super::service::{app_at, App, ConnectorService, Refused, Tokens, CLIENT_ID};
use crate::auth::access_tokens::audit::record_token_requests;
use crate::auth::access_tokens::service::tests::{calendar, exec, pool, scope, user};
use crate::auth::access_tokens::service::AccessTokensService;
use crate::calendar::calendars::api::CalendarsApiState;
use crate::calendar::events::api::EventsApiState;
use crate::calendar::reminders::api::RemindersApiState;
use crate::calendar::tasks::api::TasksApiState;
use crate::drive::filesystem::api::FilesystemApiState;
use crate::drive::permissions::repository::PermissionsRepository;
use crate::shared::{AuthenticatedUser, DbPool, TokenService};

const CALLBACK: &str = "https://claude.ai/api/mcp/auth_callback";
const VERIFIER: &str = "a-verifier-the-app-keeps-to-itself-until-the-end";
const SITE: &str = "https://n.example";

struct World {
    pool: DbPool,
    access_tokens: Arc<AccessTokensService>,
    connector: Arc<ConnectorService>,
    ada: AuthenticatedUser,
    jwt: String,
    now: NaiveDateTime,
}

fn world() -> World {
    let pool = pool();
    let ada = user(&pool, "u1", "ada@example.com");
    user(&pool, "u2", "bob@example.com");
    calendar(&pool, "home", "u1");
    calendar(&pool, "work", "u1");
    calendar(&pool, "bobs", "u2");
    let access_tokens = Arc::new(AccessTokensService::new(pool.clone(), 600));
    World {
        connector: Arc::new(ConnectorService::new(pool.clone(), "https://n.example/", "secret".into(), access_tokens.clone())),
        jwt: TokenService::new_with_expiry("secret".into(), 900, 3600)
            .generate_access_token_with_admin("u1", "ada@example.com", false)
            .unwrap(),
        access_tokens,
        pool,
        ada,
        now: Utc::now().naive_utc(),
    }
}

fn challenge() -> String {
    URL_SAFE_NO_PAD.encode(Sha256::digest(VERIFIER))
}

fn asking(resources: &str) -> ApproveConnectionRequest {
    ApproveConnectionRequest {
        client_id: CLIENT_ID.into(),
        redirect_uri: CALLBACK.into(),
        code_challenge: challenge(),
        code_challenge_method: "S256".into(),
        state: Some("s&t".into()),
        resource: Some(format!("{SITE}/mcp")),
        scopes: vec![scope("calendar:read", resources)],
    }
}

impl World {
    fn code(&self) -> String {
        let to = self.connector.approve(&self.ada, asking(r#"["home"]"#), self.now).unwrap();
        let url = url::Url::parse(&to).unwrap();
        let get = |k: &str| url.query_pairs().find(|(q, _)| q == k).map(|(_, v)| v.to_string()).unwrap();
        assert!(to.starts_with(CALLBACK));
        assert_eq!(get("state"), "s&t");
        assert_eq!(get("iss"), SITE);
        get("code")
    }

    fn swap(&self, code: &str) -> Result<Tokens, Refused> {
        self.connector.exchange(code, CALLBACK, VERIFIER, Some("https://n.example/mcp"), self.now)
    }

    fn connected(&self) -> Tokens {
        self.swap(&self.code()).unwrap()
    }

    fn works(&self, access: &str) -> bool {
        self.works_at(access, self.now)
    }

    fn works_at(&self, access: &str, now: NaiveDateTime) -> bool {
        self.connector.authenticate(access, "1.2.3.4", now).is_ok()
    }
}

fn is_wrong<T>(r: Result<T, Refused>) -> bool {
    matches!(r, Err(Refused::InvalidGrant(_)))
}

// ── Who can be connected ─────────────────────────────────────────────────────

#[::core::prelude::v1::test]
fn only_claude_and_this_computer_can_be_sent_a_code() {
    assert_eq!(app_at(CALLBACK), Some(App::Claude));
    assert_eq!(app_at("https://claude.com/api/mcp/auth_callback"), Some(App::Claude));
    for here in ["http://localhost:3118/callback", "http://127.0.0.1:80/x", "http://[::1]:9/x"] {
        assert_eq!(app_at(here), Some(App::ThisComputer), "{here}");
    }
    for other in [
        "https://claude.ai.evil.example/api/mcp/auth_callback",
        "https://claude.ai/api/mcp/auth_callback?x=1",
        "https://claude.ai/elsewhere",
        "http://claude.ai/api/mcp/auth_callback",
        "http://localhost.evil.example/callback",
        "http://localhost@evil.example/callback",
        "http://user@localhost/callback",
        "https://localhost/callback",
        "javascript:alert(1)",
        "",
    ] {
        assert_eq!(app_at(other), None, "{other}");
    }
}

#[::core::prelude::v1::test]
fn a_connection_is_approved_only_as_asked_and_only_for_what_can_be_given() {
    let w = world();
    let refused = |change: fn(&mut ApproveConnectionRequest)| {
        let mut req = asking("\"*\"");
        change(&mut req);
        w.connector.approve(&w.ada, req, w.now).unwrap_err().status
    };
    assert_eq!(refused(|r| r.redirect_uri = "https://evil.example/cb".into()), 400);
    assert_eq!(refused(|r| r.client_id = "neutrino-ios".into()), 400);
    assert_eq!(refused(|r| r.code_challenge_method = "plain".into()), 400);
    assert_eq!(refused(|r| r.code_challenge = "short".into()), 400);
    assert_eq!(refused(|r| r.resource = Some("https://other.example/mcp".into())), 400);
    assert_eq!(refused(|r| r.scopes = vec![]), 400);
    assert_eq!(refused(|r| r.scopes = vec![scope("calendar:read", r#"["bobs"]"#)]), 400);
    assert_eq!(refused(|r| r.scopes = vec![scope("calendar:delete", r#"["bobs"]"#)]), 400);
    assert_eq!(refused(|r| r.scopes = vec![scope("drive:list", "\"*\"")]), 400);
    assert_eq!(refused(|r| r.scopes = vec![scope("drive:write", r#"["f"]"#)]), 400);
    assert_eq!(refused(|r| r.scopes = vec![scope("drive:read", r#"["f"]"#)]), 400);
}

// ── Codes and tokens ─────────────────────────────────────────────────────────

#[::core::prelude::v1::test]
fn a_code_works_once_for_the_app_that_asked() {
    let w = world();
    let code = w.code();
    let try_with = |uri: &str, verifier: &str, now| w.connector.exchange(&code, uri, verifier, None, now);
    assert!(is_wrong(try_with("https://claude.com/api/mcp/auth_callback", VERIFIER, w.now)));
    assert!(is_wrong(try_with(CALLBACK, "guess", w.now)));
    assert!(is_wrong(try_with(CALLBACK, VERIFIER, w.now + Duration::minutes(6))));
    let mut forged = code.clone();
    forged.replace_range(forged.len() - 3.., "AAA");
    assert!(is_wrong(w.swap(&forged)));
    assert!(w.connector.list(&w.ada, w.now).unwrap().is_empty(), "not connected until the app has its tokens");

    let tokens = w.swap(&code).unwrap();
    assert_eq!(tokens.scope, "calendar:read");
    assert!(w.works(&tokens.access));
    assert_eq!(w.connector.list(&w.ada, w.now).unwrap()[0].app_name, "Claude");
    // Used twice: somebody else has it too.
    assert!(is_wrong(w.swap(&code)));
    assert!(!w.works(&tokens.access));
}

#[::core::prelude::v1::test]
fn tokens_are_renewed_and_a_copy_of_a_used_one_ends_the_connection() {
    let w = world();
    let first = w.connected();
    assert!(!w.works_at(&first.access, w.now + Duration::seconds(3601)), "an hour");
    assert!(!w.works(&first.refresh), "each token does its own job");
    assert!(is_wrong(w.connector.renew(&first.access, None, w.now)));

    let later = w.now + Duration::hours(2);
    let second = w.connector.renew(&first.refresh, None, later).unwrap();
    assert_ne!((&first.access, &first.refresh), (&second.access, &second.refresh));
    // The answer got lost, hours ago or a moment ago: the same tokens again.
    let much_later = later + Duration::hours(5);
    assert_eq!(w.connector.renew(&first.refresh, None, much_later).unwrap(), second);
    assert!(w.works_at(&second.access, much_later));
    assert!(!w.works_at(&first.access, w.now));
    // In use now. Straight away it is still two requests at once; after that it is a copy.
    let third = w.connector.renew(&second.refresh, None, much_later).unwrap();
    assert!(w.works_at(&third.access, much_later));
    assert_eq!(w.connector.renew(&second.refresh, None, much_later + Duration::seconds(30)).unwrap(), third);
    assert!(is_wrong(w.connector.renew(&first.refresh, None, much_later)), "two back is nobody's retry");
    assert!(w.works_at(&third.access, much_later));
    assert!(is_wrong(w.connector.renew(&second.refresh, None, much_later + Duration::minutes(5))));
    assert!(!w.works_at(&third.access, much_later));
    assert!(is_wrong(w.connector.renew(&third.refresh, None, much_later)));
}

#[::core::prelude::v1::test]
fn a_connection_ends_when_told_when_forgotten_and_with_its_account() {
    let w = world();
    let tokens = w.connected();
    let id = w.connector.list(&w.ada, w.now).unwrap()[0].id.clone();
    let bob = AuthenticatedUser { user_id: "u2".into(), email: "bob@example.com".into(), token: String::new(), is_admin: false };
    assert_eq!(w.connector.disconnect(&bob, &id, w.now).unwrap_err().status, 404);
    assert_eq!(w.connector.activity(&bob, &id, None).unwrap_err().status, 404);
    assert!(w.works(&tokens.access));
    w.connector.disconnect(&w.ada, &id, w.now).unwrap();
    assert!(!w.works(&tokens.access));
    assert!(is_wrong(w.connector.renew(&tokens.refresh, None, w.now)));
    assert!(w.connector.list(&w.ada, w.now).unwrap().is_empty());

    let tokens = w.connected();
    w.connector.disconnect_all("u1", w.now).unwrap();
    assert!(!w.works(&tokens.access));

    let tokens = w.connected();
    w.connector.hand_back(&tokens.refresh, w.now).unwrap();
    assert!(!w.works(&tokens.access));

    let tokens = w.connected();
    let forgotten = w.now + Duration::days(91);
    assert!(is_wrong(w.connector.renew(&tokens.refresh, None, forgotten)));
    assert!(w.connector.list(&w.ada, forgotten).unwrap().is_empty());
    exec(&w.pool, "UPDATE users SET disabled_at = CURRENT_TIMESTAMP WHERE id = 'u1'");
    assert!(!w.works(&tokens.access));
}

// ── Over HTTP ────────────────────────────────────────────────────────────────

macro_rules! app {
    ($w:expr) => {{
        let s = super::tools_tests::services(&$w.pool);
        test::init_service(
            ActixApp::new()
                .app_data(web::Data::new($w.pool.clone()))
                .app_data(web::Data::new(Arc::new(TokenService::new_with_expiry("secret".into(), 900, 3600))))
                .app_data(web::Data::new($w.access_tokens.clone()))
                .app_data(web::Data::new($w.connector.clone()))
                .app_data(web::Data::new(EventsApiState { events_service: s.events }))
                .app_data(web::Data::new(CalendarsApiState { calendars_service: s.calendars }))
                .app_data(web::Data::new(TasksApiState { tasks_service: s.tasks }))
                .app_data(web::Data::new(RemindersApiState { reminders_service: s.reminders }))
                .app_data(web::Data::new(FilesystemApiState {
                    filesystem_service: s.files,
                    filesystem_repo: s.files_repo,
                    permissions_repo: Arc::new(PermissionsRepository::new($w.pool.clone())),
                }))
                .configure(super::oauth::configure)
                .service(
                    web::scope("/api/v1")
                        .wrap(actix_web::middleware::from_fn(record_token_requests))
                        .configure(crate::auth::api::configure)
                        .configure(crate::calendar::configure),
                ),
        )
        .await
    }};
}

/// `(status, headers as text, JSON body or null)`.
macro_rules! send {
    ($app:expr, $req:expr) => {{
        let resp = test::call_service(&$app, $req.to_request()).await;
        let status = resp.status().as_u16();
        let headers = format!("{:?}", resp.headers());
        let bytes = test::read_body(resp).await;
        (status, headers, serde_json::from_slice::<Value>(&bytes).unwrap_or(Value::Null))
    }};
}

fn rpc(token: &str, body: Value) -> test::TestRequest {
    test::TestRequest::post()
        .uri("/mcp")
        .insert_header(("Authorization", format!("Bearer {token}")))
        .insert_header(("Accept", "application/json, text/event-stream"))
        .set_json(body)
}

/// A request in the current protocol, headers and all.
fn current(token: &str, method: &str, mut params: Value) -> test::TestRequest {
    params["_meta"] = json!({
        "io.modelcontextprotocol/protocolVersion": "2026-07-28",
        "io.modelcontextprotocol/clientCapabilities": {},
    });
    let name = params["name"].as_str().unwrap_or("").to_string();
    let req = rpc(token, json!({ "jsonrpc": "2.0", "id": 1, "method": method, "params": params }))
        .insert_header(("MCP-Protocol-Version", "2026-07-28"))
        .insert_header(("Mcp-Method", method.to_string()));
    if name.is_empty() { req } else { req.insert_header(("Mcp-Name", name)) }
}

#[actix_web::test]
async fn an_app_finds_its_way_from_the_address_alone() {
    let w = world();
    let app = app!(w);
    let (status, headers, _) = send!(app, test::TestRequest::post().uri("/mcp").set_json(json!({})));
    assert_eq!(status, 401);
    assert!(headers.contains("https://n.example/.well-known/oauth-protected-resource/mcp"), "{headers}");
    let (_, _, resource) = send!(app, test::TestRequest::get().uri("/.well-known/oauth-protected-resource/mcp"));
    assert_eq!(resource["resource"], "https://n.example/mcp");
    assert_eq!(resource["authorization_servers"], json!([SITE]));
    let (_, _, server) = send!(app, test::TestRequest::get().uri("/.well-known/oauth-authorization-server"));
    assert_eq!(server["issuer"], SITE);
    assert_eq!(server["code_challenge_methods_supported"], json!(["S256"]));

    let register = |uri: &str| test::TestRequest::post().uri("/mcp/register").set_json(json!({ "redirect_uris": [uri] }));
    let (status, _, client) = send!(app, register(CALLBACK));
    assert_eq!((status, client["client_id"].as_str()), (201, Some(CLIENT_ID)));
    let (status, _, refused) = send!(app, register("https://evil.example/cb"));
    assert_eq!((status, refused["error"].as_str()), (400, Some("invalid_redirect_uri")));

    // Approving takes the account holder.
    let approve = || {
        test::TestRequest::post().uri("/api/v1/auth/connections").set_json(json!({
            "clientId": CLIENT_ID, "redirectUri": CALLBACK, "codeChallenge": challenge(), "codeChallengeMethod": "S256",
            "scopes": [{ "permission": "calendar:read", "resources": ["home"] }],
        }))
    };
    assert_eq!(send!(app, approve()).0, 401);
    let (status, _, approved) = send!(app, approve().insert_header(("Authorization", format!("Bearer {}", w.jwt))));
    assert_eq!(status, 200);
    let url = url::Url::parse(approved["redirectTo"].as_str().unwrap()).unwrap();
    let code = url.query_pairs().find(|(k, _)| k == "code").unwrap().1.to_string();

    let form = |fields: Vec<(&'static str, String)>| test::TestRequest::post().uri("/mcp/token").set_form(fields);
    let (status, headers, tokens) = send!(app, form(vec![
        ("grant_type", "authorization_code".into()), ("client_id", CLIENT_ID.into()), ("code", code),
        ("redirect_uri", CALLBACK.into()), ("code_verifier", VERIFIER.into()), ("resource", "https://n.example/mcp".into()),
    ]));
    assert_eq!(status, 200, "{tokens}");
    assert!(headers.contains("no-store"));
    let (status, _, renewed) = send!(app, form(vec![
        ("grant_type", "refresh_token".into()), ("refresh_token", tokens["refresh_token"].as_str().unwrap().into()),
    ]));
    assert_eq!(status, 200);
    let (status, _, refused) = send!(app, form(vec![("grant_type", "refresh_token".into()), ("refresh_token", "x".into())]));
    assert_eq!((status, refused["error"].as_str()), (400, Some("invalid_grant")));

    let access = renewed["access_token"].as_str().unwrap();
    assert_eq!(send!(app, rpc(access, json!({ "jsonrpc": "2.0", "id": 1, "method": "ping" }))).0, 200);
}

#[actix_web::test]
async fn a_connected_apps_token_is_good_nowhere_else_and_others_are_no_good_here() {
    let w = world();
    let app = app!(w);
    let access = w.connected().access;
    for uri in ["/api/v1/calendar/calendars", "/api/v1/calendar/events", "/api/v1/auth/connections", "/api/v1/auth/access-tokens"] {
        let req = test::TestRequest::get().uri(uri).insert_header(("Authorization", format!("Bearer {access}")));
        assert_eq!(send!(app, req).0, 401, "{uri}");
    }
    let mut asked = crate::auth::access_tokens::service::tests::request(vec![scope("calendar:read", "\"*\"")]);
    asked.name = "Agent".into();
    let pat = w.access_tokens.create(&w.ada, asked).unwrap().token;
    let list = json!({ "jsonrpc": "2.0", "id": 1, "method": "tools/list" });
    for other in [&w.jwt, &pat] {
        assert_eq!(send!(app, rpc(other, list.clone())).0, 401);
    }
    let in_address = test::TestRequest::post().uri(&format!("/mcp?token={access}")).set_json(list.clone());
    assert_eq!(send!(app, in_address).0, 401);
    // Another site's page.
    assert_eq!(send!(app, rpc(&access, list.clone()).insert_header(("Origin", "https://evil.example"))).0, 403);
    assert_eq!(send!(app, rpc(&access, list).insert_header(("Origin", "https://claude.ai"))).0, 200);

    // Sign out everywhere reaches it.
    w.connector.disconnect_all("u1", w.now).unwrap();
    assert!(!w.works(&access));
}

#[actix_web::test]
async fn both_kinds_of_client_are_understood() {
    let w = world();
    let app = app!(w);
    let t = w.connected().access;
    let old = |method: &str, params: Value| rpc(&t, json!({ "jsonrpc": "2.0", "id": "a", "method": method, "params": params }));

    let (status, _, hello) = send!(app, old("initialize", json!({ "protocolVersion": "2025-06-18", "capabilities": {} })));
    assert_eq!((status, hello["result"]["protocolVersion"].as_str()), (200, Some("2025-06-18")));
    let (_, _, hello) = send!(app, old("initialize", json!({ "protocolVersion": "2031-01-01" })));
    assert_eq!(hello["result"]["protocolVersion"], "2025-11-25");
    let done = rpc(&t, json!({ "jsonrpc": "2.0", "method": "notifications/initialized" }));
    assert_eq!(send!(app, done).0, 202);
    let (_, _, tools) = send!(app, old("tools/list", json!({})).insert_header(("MCP-Protocol-Version", "2025-06-18")));
    assert_eq!(tools["id"], "a");
    for tool in tools["result"]["tools"].as_array().unwrap() {
        assert!(tool["title"].is_string() && tool["annotations"]["readOnlyHint"] == true, "{tool}");
        assert!(tool["name"].as_str().unwrap().len() <= 64);
    }
    let (status, _, none) = send!(app, old("resources/list", json!({})));
    assert_eq!((status, none["error"]["code"].as_i64()), (200, Some(-32601)));

    let (status, _, found) = send!(app, current(&t, "server/discover", json!({})));
    assert_eq!(status, 200, "{found}");
    assert_eq!(found["result"]["resultType"], "complete");
    assert_eq!(found["result"]["supportedVersions"][0], "2026-07-28");
    let (_, _, tools) = send!(app, current(&t, "tools/list", json!({})));
    assert_eq!(tools["result"]["cacheScope"], "private");
    let (status, _, none) = send!(app, current(&t, "initialize", json!({})));
    assert_eq!((status, none["error"]["code"].as_i64()), (404, Some(-32601)));
    // Headers that say something else than the body, or a version nobody has.
    let (status, _, e) = send!(app, current(&t, "tools/list", json!({})).insert_header(("Mcp-Method", "tools/call")));
    assert_eq!((status, e["error"]["code"].as_i64()), (400, Some(-32020)));
    let (status, _, e) = send!(app, old("tools/list", json!({})).insert_header(("MCP-Protocol-Version", "1900-01-01")));
    assert_eq!((status, e["error"]["code"].as_i64()), (400, Some(-32022)));
    let wrapped = current(&t, "tools/call", json!({ "name": "list_calendars" })).insert_header(("Mcp-Name", "=?base64?bGlzdF9jYWxlbmRhcnM=?="));
    assert_eq!(send!(app, wrapped).0, 200);

    let get = test::TestRequest::get().uri("/mcp").insert_header(("Authorization", format!("Bearer {t}")));
    assert_eq!(send!(app, get).0, 405);
    for bad in ["not json", "[]", "[{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"ping\"}]", "{\"id\":{},\"method\":\"ping\"}", "7"] {
        let req = test::TestRequest::post().uri("/mcp").insert_header(("Authorization", format!("Bearer {t}"))).set_payload(bad);
        assert_eq!(send!(app, req).0, 400, "{bad}");
    }
}

#[actix_web::test]
async fn the_tools_show_the_ticked_calendars_as_they_look_in_the_app() {
    let w = world();
    let app = app!(w);
    let t = w.connected().access;
    let auth = ("Authorization", format!("Bearer {}", w.jwt));
    let make = |body: Value| test::TestRequest::post().uri("/api/v1/calendar/events").insert_header(auth.clone()).set_json(body);
    let event = |title: &str, calendar: &str, start: &str, end: &str, rule: Value| {
        make(json!({ "title": title, "calendarId": calendar, "startTime": start, "endTime": end, "recurrenceRule": rule }))
    };
    send!(app, event("Dentist", "home", "2027-01-05T15:00:00Z", "2027-01-05T16:00:00Z", Value::Null));
    send!(app, event("Secret", "work", "2027-01-05T15:00:00Z", "2027-01-05T16:00:00Z", Value::Null));
    let (_, _, standup) = send!(app, event("Standup", "home", "2026-12-01T09:00:00Z", "2026-12-01T09:30:00Z", json!("FREQ=DAILY")));
    let series = standup["id"].as_str().unwrap();
    // One moved within the range, one called off, and one brought in from outside it.
    for (day, to) in [("2027-01-05", Some("2027-01-05T18:00")), ("2027-01-06", None), ("2027-01-20", Some("2027-01-07T20:00"))] {
        let uri = format!("/api/v1/calendar/events/{series}/occurrences/{day}T09:00:00Z");
        let (status, _, body) = match to {
            Some(to) => send!(app, test::TestRequest::put().uri(&uri).insert_header(auth.clone()).set_json(json!({
                "title": "Moved standup", "startTime": format!("{to}:00Z"), "endTime": format!("{to}:30Z"),
            }))),
            None => send!(app, test::TestRequest::delete().uri(&uri).insert_header(auth.clone())),
        };
        assert!(status < 300, "{day}: {status} {body}");
    }

    let call = |name: &str, arguments: Value| current(&t, "tools/call", json!({ "name": name, "arguments": arguments }));
    let (_, _, calendars) = send!(app, call("list_calendars", json!({})));
    let listed = calendars["result"]["structuredContent"]["calendars"].as_array().unwrap();
    assert_eq!(listed.iter().map(|c| c["id"].as_str().unwrap()).collect::<Vec<_>>(), ["home"]);

    let (_, _, found) = send!(app, call("list_events", json!({ "from": "2027-01-05", "to": "2027-01-07" })));
    let result = &found["result"];
    assert_eq!(result["isError"], false, "{result}");
    let seen: Vec<String> = result["structuredContent"]["events"]
        .as_array()
        .unwrap()
        .iter()
        .map(|e| format!("{} {}", e["start"].as_str().unwrap(), e["title"].as_str().unwrap()))
        .collect();
    assert_eq!(seen, [
        "2027-01-05T15:00:00Z Dentist",
        "2027-01-05T18:00:00Z Moved standup",
        "2027-01-07T09:00:00Z Standup",
        "2027-01-07T20:00:00Z Moved standup",
    ]);
    let text: Value = serde_json::from_str(result["content"][0]["text"].as_str().unwrap()).unwrap();
    assert_eq!(text, result["structuredContent"]);

    // Said to the assistant, so it can put it right.
    for (arguments, says) in [
        (json!({ "from": "2027-01-05", "to": "2027-01-07", "calendar_id": "work" }), "Not found"),
        (json!({ "from": "2027-01-05" }), "missing field `to`"),
        (json!({ "from": "2027-01-05", "to": "2029-01-05" }), "a year"),
        (json!({ "from": "yesterday", "to": "2027-01-05" }), "Invalid datetime"),
    ] {
        let (status, _, e) = send!(app, call("list_events", arguments));
        assert_eq!((status, e["result"]["isError"].as_bool()), (200, Some(true)));
        let why = e["result"]["content"][0]["text"].as_str().unwrap();
        assert!(why.contains(says), "{why}");
    }
    let (_, _, unknown) = send!(app, call("delete_everything", json!({})));
    assert_eq!(unknown["error"]["code"], -32602);

    // And the account holder can see all of it.
    let id = w.connector.list(&w.ada, w.now).unwrap()[0].id.clone();
    let activity = w.connector.activity(&w.ada, &id, None).unwrap().events;
    assert_eq!(activity.len(), 6);
    assert!(activity.iter().any(|e| e.status == 404 && e.resource_id.as_deref() == Some("work")));
    assert!(activity.iter().all(|e| e.action.starts_with("list_")));
}
