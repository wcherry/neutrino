//! Which Drive folders a personal access token reaches (#361, `agent_docs/personal-access-tokens.md`
//! §2, §4).
//!
//! A Drive scope names folders, and covers each one's subtree **as it is now**: every check walks
//! the item's current ancestry, so a file moved out of a scoped folder leaves the token's reach at
//! once. Team and trashed items are outside every token's reach. What a token can't reach answers
//! `404`, as another account's would.

use diesel::prelude::*;

use crate::auth::access_tokens::scopes::{Permission, ScopeSet};
use crate::auth::access_tokens::{Permission as P, Principal};
use crate::schema::{files, folders, personal_access_tokens, users};
use crate::shared::{ApiError, DbPool};

/// How far up a walk goes before giving up, as every other folder walk here.
const MAX_DEPTH: usize = 64;

type Conn = diesel::r2d2::PooledConnection<diesel::r2d2::ConnectionManager<SqliteConnection>>;

fn conn(pool: &DbPool) -> Result<Conn, ApiError> {
    pool.get().map_err(|e| {
        tracing::error!("DB pool error: {:?}", e);
        ApiError::internal("Database error")
    })
}

fn db_error(e: diesel::result::Error) -> ApiError {
    tracing::error!("Drive token scope DB error: {:?}", e);
    ApiError::internal("Database error")
}

fn not_found() -> ApiError {
    ApiError::not_found("Not found")
}

/// A live, personal folder's parent: `Some(parent)` for a folder that exists, `None` otherwise.
fn parent_of(conn: &mut SqliteConnection, folder_id: &str) -> Result<Option<Option<String>>, ApiError> {
    folders::table
        .filter(folders::id.eq(folder_id))
        .filter(folders::deleted_at.is_null())
        .filter(folders::team_id.is_null())
        .select(folders::parent_id)
        .first(conn)
        .optional()
        .map_err(db_error)
}

/// The root among `roots` that `folder_id` is in (itself or below), if any.
pub fn root_of(conn: &mut SqliteConnection, roots: &[String], folder_id: &str) -> Result<Option<String>, ApiError> {
    if roots.is_empty() {
        return Ok(None);
    }
    let mut current = folder_id.to_string();
    for _ in 0..MAX_DEPTH {
        let Some(parent) = parent_of(conn, &current)? else {
            return Ok(None);
        };
        if roots.contains(&current) {
            return Ok(Some(current));
        }
        match parent {
            Some(p) => current = p,
            None => return Ok(None),
        }
    }
    Ok(None)
}

/// A live, personal file's folder: `Some(folder)` for a file that exists, `None` otherwise.
fn folder_of_file(conn: &mut SqliteConnection, file_id: &str) -> Result<Option<Option<String>>, ApiError> {
    files::table
        .filter(files::id.eq(file_id))
        .filter(files::deleted_at.is_null())
        .filter(files::team_id.is_null())
        .select(files::folder_id)
        .first(conn)
        .optional()
        .map_err(db_error)
}

/// A live, personal file's folder, or `None` for a file at the Drive root or not there at all.
pub fn file_folder(pool: &DbPool, file_id: &str) -> Result<Option<String>, ApiError> {
    let mut c = conn(pool)?;
    Ok(folder_of_file(&mut c, file_id)?.flatten())
}

/// Whether a file or folder is inside one of `roots`.
pub fn reaches(conn: &mut SqliteConnection, roots: &[String], resource_type: &str, id: &str) -> Result<bool, ApiError> {
    match resource_type {
        "folder" => Ok(root_of(conn, roots, id)?.is_some()),
        "file" => match folder_of_file(conn, id)? {
            Some(Some(folder)) => Ok(root_of(conn, roots, &folder)?.is_some()),
            _ => Ok(false),
        },
        _ => Ok(false),
    }
}

/// The role a `pat:{id}` key subject holds over a resource, for the permission checks that decide
/// who may be sent a file key: `viewer` inside a live token's `drive:read` folders, nothing
/// elsewhere.
pub fn pat_subject_role(
    pool: &DbPool,
    subject: &str,
    resource_type: &str,
    id: &str,
) -> Result<Option<String>, ApiError> {
    let Some(token_id) = subject.strip_prefix("pat:") else {
        return Ok(None);
    };
    let mut c = conn(pool)?;
    let row: Option<(String, Option<chrono::NaiveDateTime>)> = personal_access_tokens::table
        .inner_join(users::table)
        .filter(personal_access_tokens::id.eq(token_id))
        .filter(personal_access_tokens::revoked_at.is_null())
        .filter(users::deleted_at.is_null())
        .filter(users::disabled_at.is_null())
        .select((personal_access_tokens::scopes, personal_access_tokens::expires_at))
        .first(&mut c)
        .optional()
        .map_err(db_error)?;
    let Some((scopes, expires_at)) = row else { return Ok(None) };
    if expires_at.is_some_and(|at| at <= chrono::Utc::now().naive_utc()) {
        return Ok(None);
    }
    let roots = ScopeSet::from_json(&scopes)
        .map(|s| s.drive_roots(Permission::DriveRead))
        .unwrap_or_default();
    Ok(reaches(&mut c, &roots, resource_type, id)?.then(|| "viewer".to_string()))
}

/// Checks that the caller may do `wanted` to a file or folder. A no-op for the account holder.
pub fn ensure(pool: &DbPool, principal: &Principal, wanted: P, resource_type: &str, id: &str) -> Result<(), ApiError> {
    principal.require(wanted)?;
    let Some(token) = principal.token() else { return Ok(()) };
    principal.record(resource_type, id);
    let roots = token.scopes.drive_roots(wanted);
    let mut c = conn(pool)?;
    if reaches(&mut c, &roots, resource_type, id)? {
        Ok(())
    } else {
        Err(not_found())
    }
}

/// `ensure` for a change to a folder itself (rename, move, trash): the scoped folder is the edge
/// of what the token reaches, so it can't change that folder, only what is inside it.
pub fn ensure_inside(pool: &DbPool, principal: &Principal, wanted: P, folder_id: &str) -> Result<(), ApiError> {
    ensure(pool, principal, wanted, "folder", folder_id)?;
    match principal.token() {
        Some(token) if token.scopes.drive_roots(wanted).iter().any(|r| r == folder_id) => Err(
            ApiError::forbidden("An access token can't rename, move or trash the folder it was given"),
        ),
        _ => Ok(()),
    }
}

/// `ensure` for a destination folder named in a body (`folderId`, `parentId`). The Drive root
/// (`None`) is never inside a token's reach.
pub fn ensure_destination(pool: &DbPool, principal: &Principal, wanted: P, folder_id: Option<&str>) -> Result<(), ApiError> {
    match folder_id.filter(|f| !f.is_empty()) {
        Some(f) => ensure(pool, principal, wanted, "folder", f),
        None if principal.token().is_some() => Err(ApiError::forbidden(
            "An access token can only put things inside its folders",
        )),
        None => Ok(()),
    }
}

/// Every live folder under each of `roots`, roots included.
pub fn subtree(pool: &DbPool, roots: &[String]) -> Result<Vec<String>, ApiError> {
    let mut c = conn(pool)?;
    let mut all: Vec<String> = Vec::new();
    for root in roots {
        if parent_of(&mut c, root)?.is_none() {
            continue;
        }
        let mut frontier = vec![root.clone()];
        all.push(root.clone());
        for _ in 0..MAX_DEPTH {
            if frontier.is_empty() {
                break;
            }
            let children: Vec<String> = folders::table
                .filter(folders::parent_id.eq_any(&frontier))
                .filter(folders::deleted_at.is_null())
                .filter(folders::team_id.is_null())
                .select(folders::id)
                .load(&mut c)
                .map_err(db_error)?;
            frontier = children.into_iter().filter(|f| !all.contains(f)).collect();
            all.extend(frontier.iter().cloned());
        }
    }
    Ok(all)
}

/// The folder chain from `folder_id` up to the Drive root, `folder_id` first.
pub fn ancestry(pool: &DbPool, folder_id: &str) -> Result<Vec<String>, ApiError> {
    let mut c = conn(pool)?;
    let mut chain = Vec::new();
    let mut current = folder_id.to_string();
    for _ in 0..MAX_DEPTH {
        let Some(parent) = parent_of(&mut c, &current)? else { break };
        chain.push(current);
        match parent {
            Some(p) => current = p,
            None => break,
        }
    }
    Ok(chain)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::auth::access_tokens::service::tests::{exec, folder, pool, user};

    #[test]
    fn a_subtree_is_the_folder_and_everything_below_it_now() {
        let pool = pool();
        user(&pool, "u1", "ada@example.com");
        folder(&pool, "reports", "u1", None);
        folder(&pool, "2026", "u1", Some("reports"));
        folder(&pool, "q4", "u1", Some("2026"));
        folder(&pool, "private", "u1", None);
        exec(&pool, "INSERT INTO files (id, user_id, name, size_bytes, mime_type, storage_path, created_at, updated_at, folder_id, is_starred, content_version) VALUES ('f1', 'u1', 'a.txt', 1, 'text/plain', 'x', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP, 'q4', 0, 1)");
        let roots = vec!["reports".to_string()];
        // The pool holds one connection: take it for each check, never across an `exec`.
        let check = |kind: &str, id: &str| reaches(&mut conn(&pool).unwrap(), &roots, kind, id).unwrap();
        assert!(check("folder", "q4"));
        assert!(check("file", "f1"));
        assert!(!check("folder", "private"));
        assert_eq!(subtree(&pool, &roots).unwrap().len(), 3);

        // Moved out: out of reach at once.
        exec(&pool, "UPDATE files SET folder_id = 'private' WHERE id = 'f1'");
        assert!(!check("file", "f1"));
        // Under a trashed folder: out of reach.
        exec(&pool, "UPDATE folders SET deleted_at = CURRENT_TIMESTAMP WHERE id = '2026'");
        assert!(!check("folder", "q4"));
        assert_eq!(subtree(&pool, &roots).unwrap(), vec!["reports".to_string()]);
        assert_eq!(ancestry(&pool, "reports").unwrap(), vec!["reports".to_string()]);
    }
}
