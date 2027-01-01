//! Names of files and folders, in the folders that were ticked. Never what is in them: that is
//! end-to-end encrypted. Locked photos and files are left out, as they are everywhere else.

use serde::Deserialize;
use serde_json::{json, Value};

use super::{arguments, Kind, Services, Tool, MAX_ITEMS};
use crate::auth::access_tokens::{Permission, Principal};
use crate::drive::filesystem::dto::FolderContentsQuery;
use crate::drive::token_scope;
use crate::shared::ApiError;

pub(super) static TOOLS: [Tool; 2] = [
    Tool {
        name: "list_folder",
        title: "List a folder",
        description: "List the names of the files and folders in one of the person's Neutrino Drive folders. Without \
                      a folder, list the folders this connection was given. What is in the files can't be read: it \
                      is end-to-end encrypted.",
        needs: Permission::DriveList,
        kind: Kind::Read,
        input: || {
            json!({
                "type": "object",
                "properties": {
                    "folder_id": { "type": "string", "description": "A folder's id, from this tool or find_files." },
                    "skip": { "type": "integer", "minimum": 0, "description": "When `more` was true: how many to pass over." },
                },
                "additionalProperties": false,
            })
        },
        run: list_folder,
    },
    Tool {
        name: "find_files",
        title: "Find files by name",
        description: "Find files by part of their name, in the folders this connection was given and everything \
                      below them. It searches names only. At most 200 are returned.",
        needs: Permission::DriveList,
        kind: Kind::Read,
        input: || {
            json!({
                "type": "object",
                "properties": { "name": { "type": "string", "description": "Part of the name. Capitals don't matter." } },
                "required": ["name"],
                "additionalProperties": false,
            })
        },
        run: find_files,
    },
];

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct FolderAsked {
    folder_id: Option<String>,
    #[serde(default)]
    skip: u32,
}

fn list_folder(services: &Services, who: &Principal, given: Value) -> Result<Value, ApiError> {
    let asked: FolderAsked = arguments(given)?;
    who.require(Permission::DriveList)?;
    let user = who.user_id();
    let Some(folder_id) = asked.folder_id else {
        let mut folders = Vec::new();
        for id in who.ids(Permission::DriveList).unwrap_or_default() {
            // One that was deleted since is no longer there to list.
            if let Some(folder) = services.files_repo.find_folder(&id, user)? {
                folders.push((folder.name, folder.id));
            }
        }
        folders.sort();
        let folders: Vec<Value> = folders.into_iter().map(|(name, id)| json!({ "id": id, "name": name })).collect();
        return Ok(json!({ "folders": folders, "files": [], "more": false }));
    };
    token_scope::ensure(&services.pool, who, Permission::DriveList, "folder", &folder_id)?;
    let query = FolderContentsQuery {
        limit: Some(MAX_ITEMS as i64),
        offset: Some(asked.skip.into()),
        order_by: None,
        direction: None,
        file_type: None,
    };
    let found = services.files.get_folder_contents(user, Some(&folder_id), &query)?;
    let more = found.folders.len() >= MAX_ITEMS || found.files.len() >= MAX_ITEMS;
    let folders: Vec<Value> = found.folders.iter().map(|f| json!({ "id": f.id, "name": f.name })).collect();
    let files: Vec<Value> = found
        .files
        .iter()
        .filter(|f| !found.locked_file_ids.contains(&f.id))
        .map(|f| describe(&f.id, &f.name, &f.mime_type, f.size_bytes, f.updated_at, None))
        .collect();
    Ok(json!({ "folders": folders, "files": files, "more": more }))
}

fn describe(id: &str, name: &str, kind: &str, size: i64, changed: chrono::NaiveDateTime, folder: Option<&str>) -> Value {
    let mut out = json!({ "id": id, "name": name, "type": kind, "size_bytes": size, "changed": super::utc(changed) });
    if let Some(folder) = folder {
        out["folder_id"] = json!(folder);
    }
    out
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct FilesAsked {
    name: String,
}

fn find_files(services: &Services, who: &Principal, given: Value) -> Result<Value, ApiError> {
    let asked: FilesAsked = arguments(given)?;
    who.require(Permission::DriveList)?;
    let name = asked.name.trim();
    if name.is_empty() {
        return Err(ApiError::bad_request("Give part of a name"));
    }
    let roots: Vec<String> = who.ids(Permission::DriveList).unwrap_or_default().into_iter().collect();
    let folders = token_scope::subtree(&services.pool, &roots)?;
    let files = services.files_repo.find_unlocked_by_name(who.user_id(), &folders, name, MAX_ITEMS as i64 + 1)?;
    let more = files.len() > MAX_ITEMS;
    let files: Vec<Value> = files
        .iter()
        .take(MAX_ITEMS)
        .map(|f| describe(&f.id, &f.name, &f.mime_type, f.size_bytes, f.updated_at, f.folder_id.as_deref()))
        .collect();
    Ok(json!({ "files": files, "more": more }))
}
