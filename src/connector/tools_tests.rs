//! What each tool reaches and changes, called as `/mcp` calls it.

use std::sync::Arc;

use serde_json::{json, Value};

use super::tools::{self, Services};
use crate::auth::access_tokens::scopes::ScopeSet;
use crate::auth::access_tokens::service::tests::{calendar, exec, folder, pool, scope, user};
use crate::auth::access_tokens::{Principal, TokenPrincipal};
use crate::auth::password_policy::PasswordPolicyRepository;
use crate::auth::{repository::AuthRepository, service::AuthService};
use crate::calendar::calendars::service::CalendarsService;
use crate::calendar::events::attendees::AttendeesRepository;
use crate::calendar::events::{repository::EventsRepository, service::EventsService};
use crate::calendar::reminders::{repository::RemindersRepository, service::RemindersService};
use crate::calendar::tasks::{repository::TasksRepository, service::TasksService};
use crate::drive::encryption::repository::EncryptionRepository;
use crate::drive::feature_flags::{gate::FeatureGate, repository::FeatureFlagsRepository};
use crate::drive::filesystem::{repository::FilesystemRepository, service::FilesystemService};
use crate::drive::permissions::{repository::PermissionsRepository, service::PermissionsService};
use crate::drive::storage::store::LocalFileStore;
use crate::drive::workspace::{repository::WorkspaceRepository, service::WorkspaceService};
use crate::shared::{DbPool, TokenService};

pub(super) fn services(pool: &DbPool) -> Services {
    let events = Arc::new(EventsService::new(
        Arc::new(EventsRepository::new(pool.clone())),
        Arc::new(AttendeesRepository::new(pool.clone())),
    ));
    let permissions = Arc::new(PermissionsService::new(
        Arc::new(PermissionsRepository::new(pool.clone())),
        Arc::new(WorkspaceService::new(Arc::new(WorkspaceRepository::new(pool.clone())))),
        Arc::new(EncryptionRepository::new(pool.clone())),
        Arc::new(AuthService::new(
            Arc::new(AuthRepository::new(pool.clone())),
            Arc::new(TokenService::new("test-secret".into())),
            Arc::new(PasswordPolicyRepository::new(pool.clone())),
        )),
        FeatureGate::new(Arc::new(FeatureFlagsRepository::new(pool.clone()))),
    ));
    let files_repo = Arc::new(FilesystemRepository::new(pool.clone()));
    let dir = std::env::temp_dir().join(format!("neutrino-connector-{}", uuid::Uuid::new_v4()));
    Services {
        pool: pool.clone(),
        calendars: Arc::new(CalendarsService::new(pool.clone())),
        tasks: Arc::new(TasksService::new(Arc::new(TasksRepository::new(pool.clone())), events.clone())),
        events,
        reminders: Arc::new(RemindersService::new(Arc::new(RemindersRepository::new(pool.clone())))),
        files: Arc::new(FilesystemService::new(files_repo.clone(), Arc::new(LocalFileStore::new(dir).expect("store")), permissions)),
        files_repo,
    }
}

/// An app connected to Ada's account with some scopes.
struct App<'a> {
    services: &'a Services,
    scopes: ScopeSet,
}

impl App<'_> {
    fn names(&self) -> Vec<String> {
        tools::list(&self.scopes).iter().map(|t| t["name"].as_str().unwrap().to_string()).collect()
    }

    fn try_call(&self, name: &str, arguments: Value) -> Result<Value, String> {
        let tool = tools::named(name, &self.scopes).ok_or("no such tool")?;
        let who = Principal::Token(TokenPrincipal {
            token_id: "t".into(),
            user_id: "u1".into(),
            email: "ada@example.com".into(),
            scopes: self.scopes.clone(),
            audit: None,
        });
        (tool.run)(self.services, &who, arguments).map_err(|e| e.message)
    }

    fn call(&self, name: &str, arguments: Value) -> Value {
        self.try_call(name, arguments).unwrap_or_else(|e| panic!("{name}: {e}"))
    }

    fn refuses(&self, name: &str, arguments: Value, why: &str) {
        let said = self.try_call(name, arguments.clone()).expect_err(name);
        assert!(said.contains(why), "{name} {arguments}: {said}");
    }

    /// `start title` of what is on in the range.
    fn on(&self, from: &str, to: &str) -> Vec<String> {
        self.call("list_events", json!({ "from": from, "to": to }))["events"]
            .as_array()
            .unwrap()
            .iter()
            .map(|e| format!("{} {}", e["start"].as_str().unwrap(), e["title"].as_str().unwrap()))
            .collect()
    }
}

fn world() -> Services {
    let pool = pool();
    user(&pool, "u1", "ada@example.com");
    user(&pool, "u2", "bob@example.com");
    for (id, who) in [("home", "u1"), ("work", "u1"), ("bobs", "u2")] {
        calendar(&pool, id, who);
    }
    for (id, who) in [("groceries", "u1"), ("secret", "u1"), ("bobs-list", "u2")] {
        exec(&pool, &format!("INSERT INTO task_lists (id, user_id, name, created_at, updated_at) VALUES ('{id}', '{who}', '{id}', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)"));
    }
    services(&pool)
}

const EVERYTHING: [&str; 6] =
    ["calendar:read", "calendar:write", "calendar:delete", "tasks:read", "tasks:write", "tasks:delete"];

fn given<'a>(services: &'a Services, scopes: &[(&str, &str)]) -> App<'a> {
    App { services, scopes: ScopeSet(scopes.iter().map(|(p, r)| scope(p, r)).collect()) }
}

fn all(services: &Services) -> App<'_> {
    given(services, &EVERYTHING.map(|p| (p, "\"*\"")))
}

#[test]
fn a_connection_has_only_the_tools_for_what_was_ticked() {
    let s = world();
    assert_eq!(given(&s, &[("calendar:read", "\"*\"")]).names(), ["list_calendars", "list_events", "list_reminders"]);
    assert_eq!(given(&s, &[("tasks:read", "\"*\"")]).names(), ["list_task_lists", "list_tasks"]);
    assert_eq!(given(&s, &[("drive:list", r#"["f"]"#)]).names(), ["list_folder", "find_files"]);
    // Deleting is its own permission.
    let writes = given(&s, &[("calendar:write", "\"*\""), ("tasks:write", "\"*\"")]);
    assert!(writes.names().iter().all(|n| !n.starts_with("delete_") && !n.starts_with("list_")));
    assert_eq!(writes.names().len(), 6);

    let tools = tools::list(&all(&s).scopes);
    assert_eq!(tools.len(), 14);
    for t in tools {
        let name = t["name"].as_str().unwrap();
        let hint = |h: &str| t["annotations"][h].as_bool().unwrap();
        assert!(name.len() <= 64 && t["title"].is_string(), "{name}");
        assert_eq!(hint("readOnlyHint"), name.starts_with("list_"), "{name}");
        assert_eq!(hint("destructiveHint"), name.starts_with("update_") || name.starts_with("delete_"), "{name}");
        assert_eq!(t["inputSchema"]["additionalProperties"], false, "{name}");
    }
}

#[test]
fn events_are_added_changed_and_deleted() {
    let s = world();
    let app = all(&s);
    let made = app.call("create_event", json!({
        "title": " Dentist ", "start": "2027-01-05T15:00:00-08:00", "calendar_id": "home", "notes": "Bring the card",
    }));
    let event = &made["event"];
    assert_eq!((event["title"].as_str(), event["start"].as_str()), (Some("Dentist"), Some("2027-01-05T23:00:00Z")));
    assert_eq!(event["end"], "2027-01-06T00:00:00Z", "an hour, unless it says");
    let id = event["id"].as_str().unwrap();

    // Its length is kept, and nothing else is touched.
    let moved = app.call("update_event", json!({ "id": id, "start": "2027-01-06T09:00", "time_zone": "America/Los_Angeles", "add_to_notes": "And the form" }));
    assert_eq!((moved["event"]["start"].as_str(), moved["event"]["end"].as_str()), (Some("2027-01-06T17:00:00Z"), Some("2027-01-06T18:00:00Z")));
    assert_eq!(moved["event"]["notes"], "Bring the card\nAnd the form");
    assert_eq!(moved["event"]["calendar_id"], "home");

    // Whole days, to the last one.
    let trip = app.call("create_event", json!({ "title": "Trip", "start": "2027-02-01", "end": "2027-02-03" }));
    assert_eq!((trip["event"]["all_day"].as_bool(), trip["event"]["end"].as_str()), (Some(true), Some("2027-02-03")));
    let trip = app.call("update_event", json!({ "id": trip["event"]["id"], "start": "2027-02-10" }));
    assert_eq!((trip["event"]["start"].as_str(), trip["event"]["end"].as_str()), (Some("2027-02-10"), Some("2027-02-12")));

    app.refuses("create_event", json!({ "title": "x", "start": "2027-01-05T15:00:00" }), "offset");
    app.refuses("create_event", json!({ "title": " ", "start": "2027-01-05" }), "title");
    app.refuses("create_event", json!({ "title": "x", "start": "2027-01-05", "end": "2027-01-04" }), "before it starts");
    app.refuses("create_event", json!({ "title": "x", "start": "2027-01-05", "calendar_id": "bobs" }), "not found");
    app.refuses("create_event", json!({ "title": "x", "start": "2027-01-05", "attendees": ["a@example.com"] }), "unknown field");
    app.refuses("create_event", json!({ "title": "x", "start": "2027-01-05", "repeats": "every week" }), "FREQ");
    app.refuses("create_event", json!({ "title": "x", "start": "2027-01-05T15:00:00Z", "repeats": "FREQ=DAILY" }), "time_zone");

    app.call("delete_event", json!({ "id": id }));
    app.refuses("delete_event", json!({ "id": id }), "not found");
    assert!(app.on("2027-01-01", "2027-01-31").is_empty());
}

#[test]
fn for_a_repeating_event_it_must_say_which() {
    let s = world();
    let app = all(&s);
    // Mondays at nine in Los Angeles, across the change of the clocks on 14 March.
    let made = app.call("create_event", json!({
        "title": "Standup", "start": "2027-03-01T09:00", "end": "2027-03-01T09:30", "time_zone": "America/Los_Angeles", "repeats": "RRULE:FREQ=WEEKLY;BYDAY=MO",
    }));
    let id = made["event"]["id"].clone();
    let march = || app.on("2027-03-01", "2027-03-23");
    let as_made = ["2027-03-01T17:00:00Z Standup", "2027-03-08T17:00:00Z Standup", "2027-03-15T16:00:00Z Standup", "2027-03-22T16:00:00Z Standup"];
    assert_eq!(march(), as_made);

    app.refuses("update_event", json!({ "id": id, "title": "x" }), "whole_series");
    app.refuses("delete_event", json!({ "id": id }), "whole_series");
    // A day it isn't on would otherwise become an event out of nothing.
    app.refuses("update_event", json!({ "id": id, "occurrence": "2027-03-09T17:00:00Z", "title": "x" }), "doesn't take place then");
    app.refuses("delete_event", json!({ "id": id, "occurrence": "2027-02-22T17:00:00Z" }), "doesn't take place then");
    assert_eq!(march(), as_made);

    let one = app.call("update_event", json!({ "id": id, "occurrence": "2027-03-08T17:00:00Z", "start": "2027-03-08T12:00:00-08:00" }));
    assert_eq!(one["event"]["end"], "2027-03-08T20:30:00Z");
    // Changed again by the id it is listed with now.
    app.call("update_event", json!({ "id": one["event"]["id"], "title": "Late standup" }));
    app.call("delete_event", json!({ "id": id, "occurrence": "2027-03-22T16:00:00Z" }));
    assert_eq!(march(), ["2027-03-01T17:00:00Z Standup", "2027-03-08T20:00:00Z Late standup", "2027-03-15T16:00:00Z Standup"]);

    // All of them to ten, pointed at from one in summer time; the first one stays the first.
    app.refuses("update_event", json!({ "id": id, "whole_series": true, "start": "2027-03-15T10:00:00-07:00" }), "occurrence");
    app.refuses("update_event", json!({ "id": id, "whole_series": true, "occurrence": "2027-03-15T16:00:00Z", "start": "2027-03-16T10:00:00-07:00" }), "same day");
    let all_of_it = json!({ "id": id, "whole_series": true, "occurrence": "2027-03-15T16:00:00Z", "start": "2027-03-15T10:00:00-07:00", "title": "Check-in" });
    assert_eq!(app.call("update_event", all_of_it)["event"]["start"], "2027-03-01T18:00:00Z");
    assert_eq!(march(), ["2027-03-01T18:00:00Z Check-in", "2027-03-08T20:00:00Z Late standup", "2027-03-15T17:00:00Z Check-in"]);

    app.call("delete_event", json!({ "id": one["event"]["id"], "whole_series": true }));
    assert!(march().is_empty());
}

#[test]
fn notes_it_saw_only_part_of_are_never_written_over() {
    let s = world();
    let app = all(&s);
    let long = "n".repeat(501);
    for (kind, when) in [("event", "start"), ("task", "due")] {
        let made = app.call(&format!("create_{kind}"), json!({ "title": "x", when: "2027-01-05", "notes": long }));
        let id = &made[kind]["id"];
        assert_eq!((made[kind]["notes"].as_str().unwrap().len(), made[kind]["notes_cut"].as_bool()), (500, Some(true)));
        let update = format!("update_{kind}");
        app.refuses(&update, json!({ "id": id, "notes": "short" }), "add_to_notes");
        app.refuses(&update, json!({ "id": id, "notes": "a", "add_to_notes": "b" }), "not both");
        app.call(&update, json!({ "id": id, "add_to_notes": "more" }));
    }
    let ada = crate::shared::AuthenticatedUser { user_id: "u1".into(), email: String::new(), token: String::new(), is_admin: false };
    assert_eq!(s.tasks.list_tasks(&ada, None).unwrap()[0].notes, Some(format!("{long}\nmore")));
}

#[test]
fn tasks_are_listed_added_finished_and_deleted() {
    let s = world();
    let app = all(&s);
    let add = |arguments: Value| app.call("create_task", arguments)["task"].clone();
    add(json!({ "title": "Someday" }));
    let milk = add(json!({ "title": "Milk", "list_id": "groceries", "due": "2027-01-06", "priority": 1, "tags": ["#Shop"] }));
    assert_eq!((milk["due"].as_str(), milk["tags"][0].as_str()), (Some("2027-01-06"), Some("shop")));
    let call = add(json!({ "title": "Call", "due": "2027-01-05T09:00:00-08:00" }));
    assert_eq!(call["due"], "2027-01-05T17:00:00Z");
    // In two lists, and still one task.
    exec(&s.pool, &format!("INSERT INTO task_list_memberships (task_id, list_id) VALUES ('{}', 'secret')", milk["id"].as_str().unwrap()));
    let titles = |arguments: Value| -> Vec<String> {
        app.call("list_tasks", arguments)["tasks"].as_array().unwrap().iter().map(|t| t["title"].as_str().unwrap().into()).collect()
    };
    assert_eq!(titles(json!({})), ["Call", "Milk", "Someday"]);
    assert_eq!(titles(json!({ "skip": 2 })), ["Someday"]);
    assert_eq!(titles(json!({ "list_id": "groceries" })), ["Milk"]);

    let changed = app.call("update_task", json!({ "id": milk["id"], "due": null, "priority": null, "title": "Oat milk" }));
    assert_eq!((changed["task"].get("due"), changed["task"].get("priority")), (None, None));
    assert_eq!(changed["task"]["tags"], json!(["shop"]));
    app.call("update_task", json!({ "id": milk["id"], "done": true }));
    assert_eq!(titles(json!({})), ["Call", "Someday"]);
    assert_eq!(titles(json!({ "include_done": true })).len(), 3);

    // A repeating one leaves the next behind, at the same time of day after the clocks change.
    let pills = add(json!({ "title": "Pills", "due": "2027-03-13T09:00", "time_zone": "America/Los_Angeles", "repeats": "FREQ=DAILY" }));
    app.refuses("update_task", json!({ "id": pills["id"], "done": true }), "time_zone");
    let done = app.call("update_task", json!({ "id": pills["id"], "done": true, "time_zone": "America/Los_Angeles" }));
    assert_eq!((done["task"]["done"].as_bool(), done["next"]["due"].as_str()), (Some(true), Some("2027-03-14T16:00:00Z")));

    assert_eq!(app.call("delete_task", json!({ "id": call["id"] })), json!({ "deleted": "Call" }));
    app.refuses("update_task", json!({ "id": call["id"], "title": "x" }), "ot found");
    app.refuses("create_task", json!({ "title": "x", "priority": 9 }), "riority");
}

#[test]
fn reminders_are_added_finished_and_deleted() {
    let s = world();
    let app = all(&s);
    let task = app.call("create_task", json!({ "title": "Milk" }))["task"]["id"].clone();
    let water = app.call("create_reminder", json!({ "title": "Water", "at": "2027-03-13T09:00:00-08:00", "repeats": "FREQ=DAILY" }));
    let about = app.call("create_reminder", json!({ "title": "Milk", "at": "2027-01-01T09:00:00Z", "task_id": task }));
    let listed = app.call("list_reminders", json!({}));
    assert_eq!(listed["reminders"].as_array().unwrap().iter().map(|r| r["title"].as_str().unwrap()).collect::<Vec<_>>(), ["Milk", "Water"]);
    assert_eq!(app.call("list_reminders", json!({ "task_id": task }))["reminders"].as_array().unwrap().len(), 1);

    let id = &water["reminder"]["id"];
    app.refuses("update_reminder", json!({ "id": id, "done": true }), "time_zone");
    let next = app.call("update_reminder", json!({ "id": id, "done": true, "time_zone": "America/Los_Angeles" }));
    assert_eq!((next["reminder"]["at"].as_str(), next["reminder"]["done"].as_bool()), (Some("2027-03-14T16:00:00Z"), Some(false)));
    app.refuses("create_reminder", json!({ "title": "x", "at": "2027-01-01" }), "needs a time");
    app.refuses("create_reminder", json!({ "title": "x", "at": "2027-01-01T09:00:00Z", "task_id": task, "event_id": "e" }), "not both");

    app.call("delete_reminder", json!({ "id": about["reminder"]["id"] }));
    app.refuses("delete_reminder", json!({ "id": about["reminder"]["id"] }), "ot found");
}

#[test]
fn what_was_not_ticked_reads_as_absent() {
    let s = world();
    let app = all(&s);
    let id = |v: Value, kind: &str| v[kind]["id"].clone();
    let at = "2027-01-05T09:00:00Z";
    let home = id(app.call("create_event", json!({ "title": "Home", "start": at, "calendar_id": "home" })), "event");
    let work = id(app.call("create_event", json!({ "title": "Work", "start": at, "calendar_id": "work" })), "event");
    let milk = id(app.call("create_task", json!({ "title": "Milk", "list_id": "groceries" })), "task");
    let gift = id(app.call("create_task", json!({ "title": "Gift", "list_id": "secret" })), "task");
    let loose = id(app.call("create_task", json!({ "title": "Loose" })), "task");
    let alone = id(app.call("create_reminder", json!({ "title": "Alone", "at": at })), "reminder");
    let of_gift = id(app.call("create_reminder", json!({ "title": "Gift", "at": at, "task_id": gift })), "reminder");
    let of_home = id(app.call("create_reminder", json!({ "title": "Home", "at": at, "event_id": home })), "reminder");

    let some: Vec<(&str, &str)> = EVERYTHING
        .iter()
        .map(|p| (*p, if p.starts_with("calendar") { r#"["home"]"# } else { r#"["groceries"]"# }))
        .collect();
    let app = given(&s, &some);
    let titles = |tool: &str, key: &str| -> Vec<String> {
        app.call(tool, json!({}))[key].as_array().unwrap().iter().map(|t| t["title"].as_str().unwrap().into()).collect()
    };
    assert_eq!(app.on("2027-01-01", "2027-01-31"), ["2027-01-05T09:00:00Z Home"]);
    assert_eq!(titles("list_tasks", "tasks"), ["Milk"]);
    assert_eq!(titles("list_reminders", "reminders"), ["Home"]);
    assert_eq!(app.call("list_task_lists", json!({})), json!({ "lists": [{ "id": "groceries", "name": "groceries" }] }));
    for verb in ["update", "delete"] {
        app.refuses(&format!("{verb}_event"), json!({ "id": work }), "ot found");
        for task in [&gift, &loose] {
            app.refuses(&format!("{verb}_task"), json!({ "id": task }), "ot found");
        }
        for reminder in [&alone, &of_gift] {
            app.refuses(&format!("{verb}_reminder"), json!({ "id": reminder }), "ot found");
        }
    }
    app.refuses("update_event", json!({ "id": home, "calendar_id": "work" }), "ot found");
    app.refuses("create_event", json!({ "title": "x", "start": at }), "calendar_id");
    app.refuses("create_task", json!({ "title": "x" }), "list_id");
    app.refuses("create_task", json!({ "title": "x", "list_id": "secret" }), "ot found");
    app.refuses("create_reminder", json!({ "title": "x", "at": at }), "about an event or a task");
    app.refuses("create_reminder", json!({ "title": "x", "at": at, "task_id": gift }), "ot found");
    app.refuses("list_tasks", json!({ "list_id": "secret" }), "ot found");
    app.call("update_task", json!({ "id": milk, "done": true }));
    app.call("delete_reminder", json!({ "id": of_home }));

    // A task's reminder needs the task permission too, whatever the calendar one is.
    let calendar_only = given(&s, &[("calendar:read", "\"*\""), ("calendar:write", "\"*\""), ("calendar:delete", "\"*\"")]);
    let seen = calendar_only.call("list_reminders", json!({}));
    assert_eq!(seen["reminders"].as_array().unwrap().len(), 1);
    calendar_only.refuses("delete_reminder", json!({ "id": of_gift }), "ot found");
    let no_delete = given(&s, &[("calendar:read", "\"*\""), ("calendar:write", "\"*\""), ("calendar:delete", "\"*\""), ("tasks:write", "\"*\"")]);
    no_delete.refuses("delete_reminder", json!({ "id": of_gift }), "ot found");
}

#[test]
fn files_are_only_names_in_the_ticked_folders() {
    let s = world();
    folder(&s.pool, "reports", "u1", None);
    folder(&s.pool, "2026", "u1", Some("reports"));
    folder(&s.pool, "private", "u1", None);
    for (id, name, place) in [
        ("f1", "Q4_plan.docx", "2026"), ("f2", "Q4xplan.docx", "reports"), ("f3", "Q4_plan.docx", "private"), ("f4", "Q4_photo.jpg", "2026"),
    ] {
        exec(&s.pool, &format!("INSERT INTO files (id, user_id, name, size_bytes, mime_type, storage_path, created_at, updated_at, folder_id, is_starred, content_version) VALUES ('{id}', 'u1', '{name}', 1, 'text/plain', 'x', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP, '{place}', 0, 1)"));
    }
    exec(&s.pool, "INSERT INTO photos (id, user_id, file_id, is_starred, is_archived, is_locked, created_at, updated_at) VALUES ('p', 'u1', 'f4', 0, 0, 1, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)");
    let app = given(&s, &[("drive:list", r#"["reports"]"#)]);
    let ids = |v: &Value, key: &str| -> Vec<String> { v[key].as_array().unwrap().iter().map(|f| f["id"].as_str().unwrap().into()).collect() };

    assert_eq!(ids(&app.call("list_folder", json!({})), "folders"), ["reports"]);
    let top = app.call("list_folder", json!({ "folder_id": "reports" }));
    assert_eq!((ids(&top, "folders"), ids(&top, "files")), (vec!["2026".to_string()], vec!["f2".to_string()]));
    assert_eq!(ids(&app.call("list_folder", json!({ "folder_id": "2026" })), "files"), ["f1"], "not the locked photo");
    app.refuses("list_folder", json!({ "folder_id": "private" }), "ot found");
    // `_` is a letter here, not any letter.
    assert_eq!(ids(&app.call("find_files", json!({ "name": "q4_" })), "files"), ["f1"]);
    app.refuses("find_files", json!({ "name": " " }), "part of a name");
}
