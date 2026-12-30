use crate::drive::filesystem::{
    dto::{
        BulkMoveRequest, BulkResult, BulkTrashRequest, CreateFolderRequest, CreateShortcutRequest,
        DriveFileType, FileResponse, FolderContentsQuery, FolderContentsResponse, FolderResponse,
        ShortcutListResponse, ShortcutResponse, StarredContentsResponse, TrashContentsQuery,
        TrashContentsResponse, TrashOrderField, UpdateFileRequest, UpdateFolderRequest,
    },
    model::{NewFolderRecord, NewShortcutRecord, UpdateFolderRecord},
    repository::FilesystemRepository,
};
use crate::drive::permissions::service::PermissionsService;
use crate::drive::storage::model::FileRecord;
use crate::drive::storage::store::LocalFileStore;
use crate::shared::{apply_list_query, ApiError, AuthenticatedUser, OrderDirection};
use chrono::{Duration, Utc};
use std::collections::HashSet;
use std::sync::Arc;
use uuid::Uuid;

pub struct FilesystemService {
    repo: Arc<FilesystemRepository>,
    store: Arc<LocalFileStore>,
    permissions: Arc<PermissionsService>,
}

/// Narrow an already-loaded file listing to one [`DriveFileType`]; a `None`
/// filter leaves the listing untouched.
///
/// Folders are deliberately never filtered — a folder is a container and may
/// hold files of the requested type, so it stays navigable in every listing.
pub(crate) fn filter_by_type(
    files: Vec<FileRecord>,
    file_type: Option<DriveFileType>,
) -> Vec<FileRecord> {
    match file_type {
        Some(t) => files
            .into_iter()
            .filter(|f| t.matches(&f.mime_type))
            .collect(),
        None => files,
    }
}

impl FilesystemService {
    pub fn new(
        repo: Arc<FilesystemRepository>,
        store: Arc<LocalFileStore>,
        permissions: Arc<PermissionsService>,
    ) -> Self {
        FilesystemService {
            repo,
            store,
            permissions,
        }
    }

    // ── Folder operations ─────────────────────────────────────────────────────

    pub async fn create_folder(
        &self,
        user: &AuthenticatedUser,
        req: CreateFolderRequest,
    ) -> Result<FolderResponse, ApiError> {
        let name = req.name.trim().to_string();
        if name.is_empty() {
            return Err(ApiError::bad_request("Folder name cannot be empty"));
        }

        let id = Uuid::new_v4().to_string();
        let record = NewFolderRecord {
            id: &id,
            user_id: &user.user_id,
            parent_id: req.parent_id.as_deref(),
            name: &name,
        };

        let folder = self.repo.create_folder(record)?;
        self.permissions
            .grant_ownership(user, "folder", &id)
            .await?;
        Ok(FolderResponse::from(folder))
    }

    /// `folder_id == Some(user_id)` is the root sentinel: a user's root folder
    /// has no row of its own (root is `parent_id IS NULL`), and its id is the
    /// user's own id (see `GET /api/v1/auth/me`), so that case is folded to
    /// `None` here rather than requiring every caller to special-case it.
    pub fn get_folder_contents(
        &self,
        user_id: &str,
        folder_id: Option<&str>,
        query: &FolderContentsQuery,
    ) -> Result<FolderContentsResponse, ApiError> {
        let folder_id = folder_id.filter(|&id| id != user_id);
        let file_type = query.file_type;
        let query = &query.list_params();

        // Validate folder exists if an ID is given
        let folder_response = if let Some(fid) = folder_id {
            let f = self
                .repo
                .find_folder(fid, user_id)?
                .ok_or_else(|| ApiError::not_found("Folder not found"))?;
            Some(FolderResponse::from(f))
        } else {
            None
        };

        // Sorted, type-filtered and paged in SQL. Doing any of it here instead
        // would mean loading every row in the folder to return one page of
        // them — see `FilesystemRepository::list_files_in_folder`.
        let subfolders = self.repo.list_subfolders(user_id, folder_id, query)?;
        let mime_filter = file_type.map(|t| t.mime_filter());
        let files =
            self.repo
                .list_files_in_folder(user_id, folder_id, query, mime_filter.as_ref())?;

        Ok(FolderContentsResponse {
            folder: folder_response,
            folders: subfolders.into_iter().map(FolderResponse::from).collect(),
            files: files.into_iter().map(FileResponse::from).collect(),
            locked_file_ids: self.repo.list_locked_file_ids(user_id, folder_id)?,
        })
    }

    /// Where a move is to land, checked: a live folder of the caller's own, or `None` for the top
    /// level, which the caller's own id also names (see `get_folder_contents`).
    ///
    /// `moving` is the folders being moved. None of them may be the destination or hold it: that
    /// would cut the folder loose from the tree, out of sight with everything in it.
    fn move_destination(
        &self,
        user_id: &str,
        target: Option<&str>,
        moving: &[String],
    ) -> Result<Option<String>, ApiError> {
        let Some(target) = target.filter(|&id| id != user_id) else {
            return Ok(None);
        };
        let mut folder = self
            .repo
            .find_folder(target, user_id)?
            .ok_or_else(|| ApiError::not_found("Destination folder not found"))?;
        if moving.is_empty() {
            return Ok(Some(folder.id));
        }

        let mut seen = HashSet::new();
        loop {
            if moving.contains(&folder.id) {
                return Err(ApiError::bad_request("A folder cannot be moved into itself"));
            }
            // Folders already in a loop, from before this check, must not hang the request.
            if !seen.insert(folder.id) {
                break;
            }
            let Some(parent) = folder.parent_id else {
                break;
            };
            match self.repo.find_folder(&parent, user_id)? {
                Some(up) => folder = up,
                None => break,
            }
        }
        Ok(Some(target.to_string()))
    }

    pub fn update_folder(
        &self,
        user_id: &str,
        folder_id: &str,
        req: UpdateFolderRequest,
    ) -> Result<FolderResponse, ApiError> {
        if let Some(ref name) = req.name {
            if name.trim().is_empty() {
                return Err(ApiError::bad_request("Folder name cannot be empty"));
            }
        }

        let now = Utc::now().naive_utc();
        let starred_at = match req.is_starred {
            Some(true) => Some(Some(now)),
            Some(false) => Some(None),
            None => None,
        };
        let parent_id = match req.parent_id {
            Some(target) => Some(self.move_destination(
                user_id,
                target.as_deref(),
                &[folder_id.to_string()],
            )?),
            None => None,
        };
        // Renaming, recolouring or moving is an edit; starring is not, and must not make the
        // folder look recently changed.
        let edited = req.name.is_some() || req.color.is_some() || parent_id.is_some();
        if !edited && req.is_starred.is_none() {
            // Nothing to write — and an empty changeset is an error in Diesel, not a no-op.
            let folder = self
                .repo
                .find_folder(folder_id, user_id)?
                .ok_or_else(|| ApiError::not_found("Folder not found"))?;
            return Ok(FolderResponse::from(folder));
        }
        let changeset = UpdateFolderRecord {
            name: req.name.map(|n| n.trim().to_string()),
            color: req.color,
            is_starred: req.is_starred,
            starred_at,
            parent_id,
            updated_at: edited.then_some(now),
        };

        let folder = self.repo.update_folder(folder_id, user_id, changeset)?;
        Ok(FolderResponse::from(folder))
    }

    pub fn trash_folder(&self, user_id: &str, folder_id: &str) -> Result<(), ApiError> {
        // Verify ownership
        let _ = self
            .repo
            .find_folder(folder_id, user_id)?
            .ok_or_else(|| ApiError::not_found("Folder not found"))?;

        self.repo.trash_folder(folder_id, user_id)
    }

    // ── File operations ───────────────────────────────────────────────────────

    pub fn update_file(
        &self,
        user_id: &str,
        file_id: &str,
        req: UpdateFileRequest,
    ) -> Result<FileResponse, ApiError> {
        if let Some(ref name) = req.name {
            if name.trim().is_empty() {
                return Err(ApiError::bad_request("File name cannot be empty"));
            }
        }

        let name = req.name.as_deref();
        let folder_id = match req.folder_id {
            Some(target) => Some(self.move_destination(user_id, target.as_deref(), &[])?),
            None => None,
        };
        let folder_id = folder_id.as_ref().map(|opt| opt.as_deref());

        let file = self
            .repo
            .update_file(file_id, user_id, name, folder_id, req.is_starred)?;

        Ok(FileResponse::from(file))
    }

    pub fn trash_file(&self, user_id: &str, file_id: &str) -> Result<(), ApiError> {
        self.repo.trash_file(file_id, user_id)
    }

    // ── Shortcut operations ───────────────────────────────────────────────────

    pub fn create_shortcut(
        &self,
        user_id: &str,
        req: CreateShortcutRequest,
    ) -> Result<ShortcutResponse, ApiError> {
        let id = Uuid::new_v4().to_string();
        let record = NewShortcutRecord {
            id: &id,
            user_id,
            target_file_id: &req.target_file_id,
            folder_id: req.folder_id.as_deref(),
        };

        let shortcut = self.repo.create_shortcut(record)?;
        Ok(ShortcutResponse::from(shortcut))
    }

    pub fn delete_shortcut(&self, user_id: &str, shortcut_id: &str) -> Result<(), ApiError> {
        let deleted = self.repo.delete_shortcut(shortcut_id, user_id)?;
        if !deleted {
            return Err(ApiError::not_found("Shortcut not found"));
        }
        Ok(())
    }

    // ── Bulk operations ───────────────────────────────────────────────────────

    pub fn bulk_move(&self, user_id: &str, req: BulkMoveRequest) -> Result<BulkResult, ApiError> {
        let target =
            self.move_destination(user_id, req.target_folder_id.as_deref(), &req.folder_ids)?;
        let target = target.as_deref();
        let mut affected = 0;

        if !req.file_ids.is_empty() {
            affected += self.repo.bulk_move_files(&req.file_ids, user_id, target)?;
        }
        if !req.folder_ids.is_empty() {
            affected += self
                .repo
                .bulk_move_folders(&req.folder_ids, user_id, target)?;
        }

        Ok(BulkResult { affected })
    }

    pub fn bulk_trash(&self, user_id: &str, req: BulkTrashRequest) -> Result<BulkResult, ApiError> {
        let mut affected = 0;

        if !req.file_ids.is_empty() {
            affected += self.repo.bulk_trash_files(&req.file_ids, user_id)?;
        }
        if !req.folder_ids.is_empty() {
            affected += self.repo.bulk_trash_folders(&req.folder_ids, user_id)?;
        }

        Ok(BulkResult { affected })
    }

    pub fn list_recent(
        &self,
        user_id: &str,
        limit: i64,
        file_type: Option<DriveFileType>,
    ) -> Result<FolderContentsResponse, ApiError> {
        // Filtered in SQL so `limit` counts matching files (see the repo method).
        let mime_filter = file_type.map(|t| t.mime_filter());
        let files = self
            .repo
            .list_recent_files(user_id, limit, mime_filter.as_ref())?;
        Ok(FolderContentsResponse {
            folder: None,
            folders: vec![],
            files: files.into_iter().map(FileResponse::from).collect(),
            locked_file_ids: Vec::new(),
        })
    }

    // ── Shortcuts (whole-drive) ────────────────────────────────────────────────

    pub fn list_shortcuts(&self, user_id: &str) -> Result<ShortcutListResponse, ApiError> {
        let shortcuts = self.repo.list_shortcuts(user_id)?;
        Ok(ShortcutListResponse {
            shortcuts: shortcuts.into_iter().map(ShortcutResponse::from).collect(),
        })
    }

    // ── Starred (Quick Access) ────────────────────────────────────────────────

    pub fn list_starred(
        &self,
        user_id: &str,
        limit: usize,
        file_type: Option<DriveFileType>,
    ) -> Result<StarredContentsResponse, ApiError> {
        let files = filter_by_type(self.repo.list_starred_files(user_id)?, file_type);
        let folders = self.repo.list_starred_folders(user_id)?;

        // Merge files and folders sorted by starred_at desc, then take the top `limit`.
        // Items without starred_at (starred before this migration) sort last.
        use std::cmp::Reverse;
        let mut combined: Vec<(Option<chrono::NaiveDateTime>, bool, usize)> = files
            .iter()
            .enumerate()
            .map(|(i, f)| (f.starred_at, false, i))
            .chain(
                folders
                    .iter()
                    .enumerate()
                    .map(|(i, f)| (f.starred_at, true, i)),
            )
            .collect();
        combined.sort_by_key(|(ts, _, _)| Reverse(*ts));
        combined.truncate(limit);

        let mut out_files: Vec<FileResponse> = Vec::new();
        let mut out_folders: Vec<FolderResponse> = Vec::new();
        for (_, is_folder, idx) in combined {
            if is_folder {
                out_folders.push(FolderResponse::from(folders[idx].clone()));
            } else {
                out_files.push(FileResponse::from(files[idx].clone()));
            }
        }

        Ok(StarredContentsResponse {
            files: out_files,
            folders: out_folders,
        })
    }

    // ── Trash operations ──────────────────────────────────────────────────────

    pub fn list_trash(
        &self,
        user_id: &str,
        query: &TrashContentsQuery,
    ) -> Result<TrashContentsResponse, ApiError> {
        let files = filter_by_type(self.repo.list_trashed_files(user_id)?, query.file_type);
        let folders = self.repo.list_trashed_folders(user_id)?;
        let query = &query.list_params();

        let files = apply_list_query(
            files,
            query,
            TrashOrderField::TrashedAt,
            OrderDirection::Desc,
            |a, b, order_by| match order_by {
                TrashOrderField::Name => a.name.cmp(&b.name),
                TrashOrderField::TrashedAt => a
                    .deleted_at
                    .unwrap_or(a.updated_at)
                    .cmp(&b.deleted_at.unwrap_or(b.updated_at)),
            },
        );

        let folders = apply_list_query(
            folders,
            query,
            TrashOrderField::TrashedAt,
            OrderDirection::Desc,
            |a, b, order_by| match order_by {
                TrashOrderField::Name => a.name.cmp(&b.name),
                TrashOrderField::TrashedAt => a
                    .deleted_at
                    .unwrap_or(a.updated_at)
                    .cmp(&b.deleted_at.unwrap_or(b.updated_at)),
            },
        );

        Ok(TrashContentsResponse {
            files: files
                .into_iter()
                .map(crate::drive::filesystem::dto::TrashFileItem::from)
                .collect(),
            folders: folders
                .into_iter()
                .map(crate::drive::filesystem::dto::TrashFolderItem::from)
                .collect(),
        })
    }

    pub fn restore_file(&self, user_id: &str, file_id: &str) -> Result<(), ApiError> {
        self.repo.restore_file(file_id, user_id)
    }

    pub fn restore_folder(&self, user_id: &str, folder_id: &str) -> Result<(), ApiError> {
        self.repo.restore_folder(folder_id, user_id)
    }

    pub fn permanently_delete_file(&self, user_id: &str, file_id: &str) -> Result<(), ApiError> {
        if let Some(file) = self.repo.permanently_delete_file(file_id, user_id)? {
            // The whole directory, not one blob: the file's history lives
            // beside its current content, so removing only what
            // `storage_path` points at would strand every older version.
            self.store.remove_file_dir(&file.user_id, &file.id);
        } else {
            return Err(ApiError::not_found("File not found in trash"));
        }
        Ok(())
    }

    pub fn permanently_delete_folder(
        &self,
        user_id: &str,
        folder_id: &str,
    ) -> Result<(), ApiError> {
        let deleted = self.repo.permanently_delete_folder(folder_id, user_id)?;
        if !deleted {
            return Err(ApiError::not_found("Folder not found in trash"));
        }
        Ok(())
    }

    pub fn empty_trash(&self, user_id: &str) -> Result<BulkResult, ApiError> {
        let deleted_files = self.repo.empty_trash(user_id)?;
        let count = deleted_files.len();

        for file in deleted_files {
            self.store.remove_file_dir(&file.user_id, &file.id);
        }

        Ok(BulkResult { affected: count })
    }

    /// Purge items that have been in trash for more than 30 days.
    #[allow(dead_code)]
    pub fn purge_expired_trash(&self, user_id: &str) -> Result<BulkResult, ApiError> {
        let cutoff = (Utc::now() - Duration::days(30)).naive_utc();
        let deleted_files = self.repo.purge_expired_trash(user_id, cutoff)?;
        let count = deleted_files.len();

        for file in deleted_files {
            self.store.remove_file_dir(&file.user_id, &file.id);
        }

        Ok(BulkResult { affected: count })
    }
}

#[cfg(test)]
mod tests {
    //! The patches are read from JSON, as the handlers read them: the bug these cover (#407) was
    //! in telling a missing field from a `null` one, which a request built in Rust can't show.

    use super::*;
    use crate::auth::password_policy::PasswordPolicyRepository;
    use crate::auth::repository::AuthRepository;
    use crate::auth::service::AuthService;
    use crate::drive::encryption::repository::EncryptionRepository;
    use crate::drive::feature_flags::{gate::FeatureGate, repository::FeatureFlagsRepository};
    use crate::drive::permissions::repository::PermissionsRepository;
    use crate::drive::storage::store::LocalFileStore;
    use crate::drive::workspace::{repository::WorkspaceRepository, service::WorkspaceService};
    use crate::schema::{files, folders};
    use crate::shared::{DbPool, TokenService};
    use diesel::prelude::*;
    use diesel::r2d2::ConnectionManager;
    use diesel_migrations::MigrationHarness;

    /// `report.txt` inside `work`, a red folder inside `parent` with `drafts` inside it. Also
    /// `other`, `binned` (in the trash) and `theirs` (someone else's), all at the top level.
    fn drive() -> FilesystemService {
        let pool: DbPool = diesel::r2d2::Pool::builder()
            .max_size(1)
            .build(ConnectionManager::<SqliteConnection>::new(":memory:"))
            .expect("pool");
        {
            let mut conn = pool.get().expect("conn");
            conn.run_pending_migrations(crate::MIGRATIONS)
                .expect("migrations");
            for (id, user, parent, color) in [
                ("parent", "owner", None, None),
                ("work", "owner", Some("parent"), Some("red")),
                ("drafts", "owner", Some("work"), None),
                ("other", "owner", None, None),
                ("binned", "owner", None, None),
                ("theirs", "someone-else", None, None),
            ] {
                diesel::insert_into(folders::table)
                    .values((
                        folders::id.eq(id),
                        folders::user_id.eq(user),
                        folders::parent_id.eq(parent),
                        folders::name.eq(id),
                        folders::color.eq(color),
                    ))
                    .execute(&mut conn)
                    .expect("folder");
            }
            diesel::update(folders::table.find("binned"))
                .set(folders::deleted_at.eq(Utc::now().naive_utc()))
                .execute(&mut conn)
                .expect("trash");
            diesel::insert_into(files::table)
                .values((
                    files::id.eq("report"),
                    files::user_id.eq("owner"),
                    files::name.eq("report.txt"),
                    files::size_bytes.eq(1),
                    files::mime_type.eq("text/plain"),
                    files::storage_path.eq("report"),
                    files::folder_id.eq("work"),
                ))
                .execute(&mut conn)
                .expect("file");
        }

        let permissions = Arc::new(PermissionsService::new(
            Arc::new(PermissionsRepository::new(pool.clone())),
            Arc::new(WorkspaceService::new(Arc::new(WorkspaceRepository::new(
                pool.clone(),
            )))),
            Arc::new(EncryptionRepository::new(pool.clone())),
            Arc::new(AuthService::new(
                Arc::new(AuthRepository::new(pool.clone())),
                Arc::new(TokenService::new_with_expiry("test-secret".into(), 3600, 0)),
                Arc::new(PasswordPolicyRepository::new(pool.clone())),
            )),
            FeatureGate::new(Arc::new(FeatureFlagsRepository::new(pool.clone()))),
        ));
        let dir = std::env::temp_dir().join(format!("neutrino-patch-{}", Uuid::new_v4()));
        FilesystemService::new(
            Arc::new(FilesystemRepository::new(pool)),
            Arc::new(LocalFileStore::new(dir).expect("store")),
            permissions,
        )
    }

    fn patch_file(drive: &FilesystemService, json: &str) -> FileResponse {
        let req = serde_json::from_str(json).expect("request");
        drive.update_file("owner", "report", req).expect("update")
    }

    fn patch_folder(drive: &FilesystemService, json: &str) -> FolderResponse {
        let req = serde_json::from_str(json).expect("request");
        drive.update_folder("owner", "work", req).expect("update")
    }

    #[test]
    fn a_null_folder_id_moves_the_file_to_the_top_level() {
        let drive = drive();
        assert_eq!(patch_file(&drive, r#"{"folderId":null}"#).folder_id, None);
    }

    #[test]
    fn a_missing_folder_id_leaves_the_file_where_it_is() {
        let drive = drive();
        let file = patch_file(&drive, r#"{"name":"final.txt"}"#);
        assert_eq!(file.name, "final.txt");
        assert_eq!(file.folder_id.as_deref(), Some("work"));
    }

    #[test]
    fn a_folder_id_moves_the_file_there() {
        let drive = drive();
        let file = patch_file(&drive, r#"{"folderId":"parent"}"#);
        assert_eq!(file.folder_id.as_deref(), Some("parent"));
    }

    #[test]
    fn a_null_colour_clears_the_folders_colour() {
        let drive = drive();
        assert_eq!(patch_folder(&drive, r#"{"color":null}"#).color, None);
    }

    #[test]
    fn a_missing_colour_leaves_the_folders_colour_alone() {
        let drive = drive();
        let folder = patch_folder(&drive, r#"{"name":"Work"}"#);
        assert_eq!(folder.name, "Work");
        assert_eq!(folder.color.as_deref(), Some("red"));
    }

    fn try_patch_folder(drive: &FilesystemService, json: &str) -> Result<FolderResponse, ApiError> {
        let req = serde_json::from_str(json).expect("request");
        drive.update_folder("owner", "work", req)
    }

    fn try_bulk_move(drive: &FilesystemService, json: &str) -> Result<usize, ApiError> {
        let req = serde_json::from_str(json).expect("request");
        drive.bulk_move("owner", req).map(|r| r.affected)
    }

    fn parent_of(drive: &FilesystemService, id: &str) -> Option<String> {
        let folder = drive.repo.find_folder(id, "owner").expect("query");
        folder.expect("folder").parent_id
    }

    #[test]
    fn a_parent_id_moves_the_folder_there() {
        let drive = drive();
        let folder = patch_folder(&drive, r#"{"parentId":"other","name":"Work"}"#);
        assert_eq!(folder.parent_id.as_deref(), Some("other"));
        assert_eq!(folder.name, "Work");
        assert_eq!(parent_of(&drive, "drafts").as_deref(), Some("work"));
    }

    #[test]
    fn a_null_parent_id_moves_the_folder_to_the_top_level() {
        let drive = drive();
        assert_eq!(patch_folder(&drive, r#"{"parentId":null}"#).parent_id, None);
    }

    #[test]
    fn a_missing_parent_id_leaves_the_folder_where_it_is() {
        let drive = drive();
        for json in ["{}", r#"{"name":"Work"}"#, r#"{"isStarred":true}"#] {
            let folder = patch_folder(&drive, json);
            assert_eq!(folder.parent_id.as_deref(), Some("parent"), "{json}");
        }
    }

    #[test]
    fn a_folder_is_never_moved_into_itself_or_anything_inside_it() {
        let drive = drive();
        for (json, bulk) in [
            (
                r#"{"parentId":"work"}"#,
                r#"{"fileIds":["report"],"folderIds":["other","work"],"targetFolderId":"work"}"#,
            ),
            (
                r#"{"parentId":"drafts"}"#,
                r#"{"fileIds":["report"],"folderIds":["other","work"],"targetFolderId":"drafts"}"#,
            ),
        ] {
            assert_eq!(try_patch_folder(&drive, json).unwrap_err().status, 400);
            assert_eq!(try_bulk_move(&drive, bulk).unwrap_err().status, 400);
        }
        // Refused whole: nothing else in the selection moved either.
        assert_eq!(parent_of(&drive, "work").as_deref(), Some("parent"));
        assert_eq!(parent_of(&drive, "other"), None);
        assert_eq!(patch_file(&drive, "{}").folder_id.as_deref(), Some("work"));
    }

    #[test]
    fn a_move_needs_a_live_folder_of_the_callers_own() {
        let drive = drive();
        for dest in ["theirs", "binned", "nowhere"] {
            let folder = try_patch_folder(&drive, &format!(r#"{{"parentId":"{dest}"}}"#));
            assert_eq!(folder.unwrap_err().status, 404, "folder to {dest}");
            let req = serde_json::from_str(&format!(r#"{{"folderId":"{dest}"}}"#)).unwrap();
            let file = drive.update_file("owner", "report", req);
            assert_eq!(file.unwrap_err().status, 404, "file to {dest}");
            let bulk = try_bulk_move(
                &drive,
                &format!(r#"{{"fileIds":["report"],"folderIds":["work"],"targetFolderId":"{dest}"}}"#),
            );
            assert_eq!(bulk.unwrap_err().status, 404, "bulk to {dest}");
        }
        assert_eq!(parent_of(&drive, "work").as_deref(), Some("parent"));
        assert_eq!(patch_file(&drive, "{}").folder_id.as_deref(), Some("work"));
    }

    #[test]
    fn the_callers_own_id_means_the_top_level() {
        let drive = drive();
        assert_eq!(patch_folder(&drive, r#"{"parentId":"owner"}"#).parent_id, None);
        assert_eq!(patch_file(&drive, r#"{"folderId":"owner"}"#).folder_id, None);
    }

    #[test]
    fn a_bulk_move_takes_files_and_folders_together() {
        let drive = drive();
        let moved = try_bulk_move(
            &drive,
            r#"{"fileIds":["report"],"folderIds":["work"],"targetFolderId":"other"}"#,
        );
        assert_eq!(moved.unwrap(), 2);
        assert_eq!(parent_of(&drive, "work").as_deref(), Some("other"));
        assert_eq!(patch_file(&drive, "{}").folder_id.as_deref(), Some("other"));
        let top = try_bulk_move(&drive, r#"{"fileIds":[],"folderIds":["work"],"targetFolderId":null}"#);
        assert_eq!(top.unwrap(), 1);
        assert_eq!(parent_of(&drive, "work"), None);
    }
}
