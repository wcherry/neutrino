//! Every endpoint a personal access token may call, and the permission each needs.
//!
//! A handler opts in by taking `Principal` rather than `AuthenticatedUser`. The test below
//! scans the source and fails when a handler does that without being listed here, when one is
//! listed here but doesn't take a `Principal`, or when its OpenAPI block doesn't declare the
//! `pat_auth` scheme with the permission listed. Adding a route is three edits in one place
//! each, and forgetting one is a red build, not an endpoint silently open to tokens.

use super::scopes::Permission;

pub struct PatRoute {
    /// `module::path::handler`, from `src/`. Read by the test below, which ties it to the source.
    #[cfg_attr(not(test), allow(dead_code))]
    pub handler: &'static str,
    pub method: &'static str,
    /// The full path, as the OpenAPI document gives it.
    pub path: &'static str,
    pub permission: Permission,
}

macro_rules! route {
    ($handler:literal, $method:literal, $path:literal, $permission:ident) => {
        PatRoute {
            handler: $handler,
            method: $method,
            path: $path,
            permission: Permission::$permission,
        }
    };
}

pub const PAT_ROUTES: &[PatRoute] = &[
    // ── Calendar ──
    route!("calendar::calendars::api::list_calendars", "GET", "/api/v1/calendar/calendars", CalendarRead),
    route!("calendar::events::api::list_events", "GET", "/api/v1/calendar/events", CalendarRead),
    route!("calendar::events::api::get_event", "GET", "/api/v1/calendar/events/{id}", CalendarRead),
    route!("calendar::events::api::event_changes", "GET", "/api/v1/calendar/events/changes", CalendarRead),
    route!("calendar::events::api::create_event", "POST", "/api/v1/calendar/events", CalendarWrite),
    route!("calendar::events::api::update_event", "PUT", "/api/v1/calendar/events/{id}", CalendarWrite),
    route!("calendar::events::api::delete_event", "DELETE", "/api/v1/calendar/events/{id}", CalendarWrite),
    route!("calendar::events::api::edit_occurrence", "PUT", "/api/v1/calendar/events/{id}/occurrences/{original_start}", CalendarWrite),
    route!("calendar::events::api::cancel_occurrence", "DELETE", "/api/v1/calendar/events/{id}/occurrences/{original_start}", CalendarWrite),
    route!("calendar::events::api::split_event", "POST", "/api/v1/calendar/events/{id}/split", CalendarWrite),
    route!("calendar::reminders::api::list_reminders", "GET", "/api/v1/calendar/reminders", CalendarRead),
    route!("calendar::reminders::api::get_reminder", "GET", "/api/v1/calendar/reminders/{id}", CalendarRead),
    route!("calendar::reminders::api::create_reminder", "POST", "/api/v1/calendar/reminders", CalendarWrite),
    route!("calendar::reminders::api::update_reminder", "PATCH", "/api/v1/calendar/reminders/{id}", CalendarWrite),
    route!("calendar::reminders::api::delete_reminder", "DELETE", "/api/v1/calendar/reminders/{id}", CalendarWrite),
    route!("calendar::reminders::api::skip_reminder", "POST", "/api/v1/calendar/reminders/{id}/skip", CalendarWrite),
    route!("calendar::reminders::api::edit_reminder_occurrence", "POST", "/api/v1/calendar/reminders/{id}/occurrence", CalendarWrite),
    // ── Tasks ──
    route!("calendar::tasks::api::list_task_lists", "GET", "/api/v1/calendar/tasks/lists", TasksRead),
    route!("calendar::tasks::api::list_tasks", "GET", "/api/v1/calendar/tasks", TasksRead),
    route!("calendar::tasks::api::create_task", "POST", "/api/v1/calendar/tasks", TasksWrite),
    route!("calendar::tasks::api::update_task", "PATCH", "/api/v1/calendar/tasks/{id}", TasksWrite),
    route!("calendar::tasks::api::delete_task", "DELETE", "/api/v1/calendar/tasks/{id}", TasksWrite),
    route!("calendar::tasks::api::reorder_tasks", "POST", "/api/v1/calendar/tasks/reorder", TasksWrite),
    route!("calendar::tasks::api::add_task_to_list", "POST", "/api/v1/calendar/tasks/{id}/lists/{list_id}", TasksWrite),
    route!("calendar::tasks::api::remove_task_from_list", "DELETE", "/api/v1/calendar/tasks/{id}/lists/{list_id}", TasksWrite),
    // ── Drive (folder subtrees; content is end-to-end encrypted to the agent key) ──
    route!("drive::filesystem::api::get_folder_contents", "GET", "/api/v1/drive/folders/{id}", DriveList),
    route!("drive::storage::api::get_file_info", "GET", "/api/v1/drive/files/{id}/info", DriveList),
    route!("drive::storage::api::get_file_metadata", "GET", "/api/v1/drive/files/{id}/metadata", DriveList),
    route!("drive::storage::api::download_file", "GET", "/api/v1/drive/files/{id}", DriveRead),
    route!("drive::encryption::api::get_file_key", "GET", "/api/v1/drive/files/{id}/key", DriveRead),
    route!("drive::storage::api::upload_file", "POST", "/api/v1/drive/files/upload", DriveWrite),
    route!("drive::storage::api::autosave_file", "PUT", "/api/v1/drive/files/{id}/autosave", DriveWrite),
    route!("drive::encryption::api::set_file_key", "PUT", "/api/v1/drive/files/{id}/key", DriveWrite),
    route!("drive::encryption::api::share_file_key", "POST", "/api/v1/drive/files/{id}/key/share", DriveWrite),
    route!("drive::sharing::api::get_folder_key_recipients", "GET", "/api/v1/drive/folders/{folder_id}/key-recipients", DriveWrite),
    route!("drive::filesystem::api::create_folder", "POST", "/api/v1/drive/folders", DriveWrite),
    route!("drive::filesystem::api::update_folder", "PATCH", "/api/v1/drive/folders/{id}", DriveWrite),
    route!("drive::filesystem::api::trash_folder", "DELETE", "/api/v1/drive/folders/{id}", DriveWrite),
    route!("drive::filesystem::api::update_file", "PATCH", "/api/v1/drive/files/{id}", DriveWrite),
    route!("drive::filesystem::api::trash_file", "DELETE", "/api/v1/drive/files/{id}", DriveWrite),
];

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::{BTreeMap, BTreeSet};
    use std::fs;
    use std::path::{Path, PathBuf};

    /// A handler as the source shows it.
    #[derive(Debug)]
    struct Handler {
        method: String,
        route_suffix: String,
        takes_principal: bool,
        /// The `pat_auth` permissions its OpenAPI block declares.
        pat_auth: Vec<String>,
    }

    fn rust_files(dir: &Path, out: &mut Vec<PathBuf>) {
        for entry in fs::read_dir(dir).unwrap() {
            let path = entry.unwrap().path();
            if path.is_dir() {
                rust_files(&path, out);
            } else if path.extension().is_some_and(|e| e == "rs") {
                out.push(path);
            }
        }
    }

    fn module_path(src: &Path, file: &Path) -> String {
        let rel = file.strip_prefix(src).unwrap().with_extension("");
        let mut parts: Vec<String> = rel.iter().map(|p| p.to_string_lossy().to_string()).collect();
        if parts.last().is_some_and(|p| p == "mod") {
            parts.pop();
        }
        parts.join("::")
    }

    /// Every actix handler in the crate: an `#[get("…")]`-style attribute, then `async fn`.
    fn handlers() -> BTreeMap<String, Handler> {
        let src = Path::new(env!("CARGO_MANIFEST_DIR")).join("src");
        let mut files = Vec::new();
        rust_files(&src, &mut files);
        let attr = regex::Regex::new(r#"(?m)^#\[(get|post|put|patch|delete)\("([^"]*)""#).unwrap();
        let fn_name = regex::Regex::new(r"pub async fn (\w+)\s*(?:<[^>]*>)?\s*\(").unwrap();
        let pat_auth = regex::Regex::new(r#"\("pat_auth"\s*=\s*\[\s*"([^"]+)"\s*\]\)"#).unwrap();
        let mut out = BTreeMap::new();
        for file in files {
            let text = fs::read_to_string(&file).unwrap();
            let module = module_path(&src, &file);
            for m in attr.captures_iter(&text) {
                let start = m.get(0).unwrap().start();
                let after = &text[start..];
                let Some(f) = fn_name.captures(after) else { continue };
                let name = f.get(1).unwrap().as_str();
                // The arguments: from the `(` to the `) ->` or `) {` that closes them.
                let args_start = f.get(0).unwrap().end();
                let args_end = after[args_start..]
                    .find(")\n")
                    .or_else(|| after[args_start..].find(") ->"))
                    .map(|i| args_start + i)
                    .unwrap_or(after.len());
                let args = &after[args_start..args_end];
                // The OpenAPI block is the `#[utoipa::path(...)]` just above the attribute.
                let before = &text[..start];
                let doc_start = before.rfind("#[utoipa::path(").unwrap_or(start);
                let doc = if before[doc_start..].contains("async fn") { "" } else { &before[doc_start..] };
                out.insert(
                    format!("{module}::{name}"),
                    Handler {
                        method: m.get(1).unwrap().as_str().to_uppercase(),
                        route_suffix: m.get(2).unwrap().as_str().to_string(),
                        takes_principal: regex::Regex::new(r":\s*Principal\b").unwrap().is_match(args),
                        pat_auth: pat_auth.captures_iter(doc).map(|c| c[1].to_string()).collect(),
                    },
                );
            }
        }
        out
    }

    #[test]
    fn every_route_open_to_tokens_is_declared_and_documented() {
        let handlers = handlers();
        let declared: BTreeSet<&str> = PAT_ROUTES.iter().map(|r| r.handler).collect();
        assert_eq!(declared.len(), PAT_ROUTES.len(), "a handler is listed twice in PAT_ROUTES");

        let undeclared: Vec<&String> = handlers
            .iter()
            .filter(|(name, h)| h.takes_principal && !declared.contains(name.as_str()))
            .map(|(name, _)| name)
            .collect();
        assert!(
            undeclared.is_empty(),
            "these handlers accept access tokens (they take `Principal`) but aren't in PAT_ROUTES: {undeclared:?}"
        );

        for route in PAT_ROUTES {
            let h = handlers
                .get(route.handler)
                .unwrap_or_else(|| panic!("PAT_ROUTES names {}, which isn't a handler", route.handler));
            assert!(h.takes_principal, "{} is in PAT_ROUTES but takes no `Principal`", route.handler);
            assert_eq!(h.method, route.method, "{}: method", route.handler);
            assert!(
                route.path.ends_with(&h.route_suffix),
                "{}: {} doesn't end with the handler's route {}",
                route.handler,
                route.path,
                h.route_suffix
            );
            assert_eq!(
                h.pat_auth,
                vec![route.permission.as_str().to_string()],
                "{}: its #[utoipa::path] must list (\"pat_auth\" = [\"{}\"])",
                route.handler,
                route.permission
            );
        }
    }

    #[test]
    fn nothing_that_must_stay_closed_is_listed() {
        for route in PAT_ROUTES {
            for closed in ["/auth/", "/admin", "/share-link", "/share/", "/keyvault", "/public-key", "/permissions", "/sharing"] {
                assert!(
                    !route.path.contains(closed),
                    "{} opens {} to access tokens, which is never grantable",
                    route.handler,
                    route.path
                );
            }
        }
    }
}
