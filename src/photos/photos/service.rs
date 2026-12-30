use crate::photos::photos::locked::{self, UnlockToken, Unlocks};
use crate::photos::photos::{
    dto::{
        BackedUpPhotoItem, BackedUpPhotosResponse, ListPhotosResponse, MapPhotoItem,
        MemoriesResponse, MemoryPhotoItem, MemoryYear, PhotoEditParams, PhotoEditResponse,
        PhotoMapResponse, PhotoResponse, RegisterPhotoRequest, ShareSettingsRequest,
        UnlockTokenResponse, UpdatePhotoRequest, YearInReviewResponse,
    },
    model::{
        NewLockedFolderSettings, NewPhotoEdit, NewPhotoRecord, PhotoRecord, UpdatePhotoRecord,
    },
    repository::{PhotoOrder, PhotoPage, PhotosRepository},
};
use crate::shared::auth::AuthenticatedUser;
use crate::shared::drive_client::{DriveClient, DriveFileRecord};
use crate::shared::ApiError;
use chrono::{Datelike, Utc};
use std::sync::Arc;
use uuid::Uuid;

pub struct PhotosService {
    repo: Arc<PhotosRepository>,
    drive: Arc<DriveClient>,
    /// This server's own address (`Config::internal_url`), for queueing jobs.
    internal_url: String,
    worker_secret: String,
    http: reqwest::Client,
    unlocks: Unlocks,
}

impl PhotosService {
    pub fn new(
        repo: Arc<PhotosRepository>,
        drive: Arc<DriveClient>,
        internal_url: String,
        worker_secret: String,
    ) -> Self {
        PhotosService {
            repo,
            drive,
            internal_url,
            worker_secret,
            http: reqwest::Client::new(),
            unlocks: Unlocks::default(),
        }
    }

    pub async fn register_photo(
        &self,
        user: &AuthenticatedUser,
        req: RegisterPhotoRequest,
    ) -> Result<PhotoResponse, ApiError> {
        let file = self
            .drive
            .get_file(user, &req.file_id, "File not found")
            .await?;

        if file.deleted_at.is_some() {
            return Err(ApiError::not_found("File is in trash"));
        }

        // A file already registered answers with its record rather than gaining a second one. The
        // web registers a picture lazily — the first time someone stars, archives or trashes one
        // that reached Drive without a record — and two tabs, or a retry after a dropped response,
        // must not leave the library holding the same picture twice.
        if let Some(existing) = self
            .repo
            .find_live_photos_by_file_ids(&user.user_id, std::slice::from_ref(&req.file_id))?
            .into_iter()
            .next()
        {
            return Ok(self.to_response(existing, Some(&file)));
        }

        let capture_date = req
            .capture_date
            .as_deref()
            .and_then(|s| chrono::NaiveDateTime::parse_from_str(s, "%Y-%m-%dT%H:%M:%S").ok());

        // The client read this out of the plaintext before uploading; the server never can.
        let metadata = req
            .metadata
            .as_ref()
            .filter(|m| !m.is_null())
            .map(|m| m.to_string());

        let id = Uuid::new_v4().to_string();
        let new_photo = NewPhotoRecord {
            id: &id,
            user_id: &user.user_id,
            file_id: &req.file_id,
            is_starred: false,
            is_archived: false,
            deleted_at: None,
            capture_date,
            metadata: metadata.as_deref(),
        };
        let photo = self.repo.insert_photo(new_photo)?;

        // Enqueue thumbnail + face detection jobs via drive API — failures are non-fatal.
        if let Err(e) = self.enqueue_thumbnail_job(&req.file_id).await {
            tracing::warn!(
                "Failed to enqueue thumbnail job for file {}: {}",
                req.file_id,
                e
            );
        }
        if let Err(e) = self
            .enqueue_face_detect_job(&id, &req.file_id, &user.user_id)
            .await
        {
            tracing::warn!("Failed to enqueue face_detect job for photo {}: {}", id, e);
        }

        Ok(self.to_response(photo, Some(&file)))
    }

    async fn enqueue_face_detect_job(
        &self,
        photo_id: &str,
        file_id: &str,
        user_id: &str,
    ) -> Result<(), String> {
        let url = format!("{}/api/v1/jobs", self.internal_url);
        let body = serde_json::json!({
            "jobType": "face_detect",
            "payload": { "photoId": photo_id, "fileId": file_id, "userId": user_id },
            "timeoutSecs": 120
        });
        let resp = self
            .http
            .post(&url)
            .header("Authorization", format!("Bearer {}", self.worker_secret))
            .json(&body)
            .send()
            .await
            .map_err(|e| format!("HTTP error: {}", e))?;
        if resp.status().is_success() {
            Ok(())
        } else {
            Err(format!("Drive jobs API returned {}", resp.status()))
        }
    }

    async fn enqueue_thumbnail_job(&self, file_id: &str) -> Result<(), String> {
        let url = format!("{}/api/v1/jobs", self.internal_url);
        let body = serde_json::json!({
            "jobType": "thumbnail",
            "payload": { "fileId": file_id },
            "timeoutSecs": 30
        });
        let resp = self
            .http
            .post(&url)
            .header("Authorization", format!("Bearer {}", self.worker_secret))
            .json(&body)
            .send()
            .await
            .map_err(|e| format!("HTTP error: {}", e))?;
        if resp.status().is_success() {
            Ok(())
        } else {
            Err(format!("Drive jobs API returned {}", resp.status()))
        }
    }

    pub async fn list_photos_by_person_filter(
        &self,
        user: &AuthenticatedUser,
        person_ids: &[String],
        exclude_person_ids: &[String],
    ) -> Result<ListPhotosResponse, ApiError> {
        if person_ids.is_empty() && exclude_person_ids.is_empty() {
            return self
                .list_photos(user, false, false, PhotoOrder::default(), None)
                .await;
        }

        // Compute the inclusion intersection: photos containing faces from ALL included persons.
        let included: std::collections::HashSet<String> = if person_ids.is_empty() {
            // No inclusion filter — start with all photos for this user.
            self.repo
                .list_photos(&user.user_id, false, false, PhotoOrder::default(), None)?
                .into_iter()
                .map(|p| p.id)
                .collect()
        } else {
            let mut sets: Vec<std::collections::HashSet<String>> =
                Vec::with_capacity(person_ids.len());
            for pid in person_ids {
                let ids = self.repo.get_photo_ids_for_person(&user.user_id, pid)?;
                sets.push(ids.into_iter().collect());
            }
            sets[0]
                .iter()
                .filter(|id| sets[1..].iter().all(|s| s.contains(*id)))
                .cloned()
                .collect()
        };

        // Compute exclusion: remove photos that contain any excluded person.
        let excluded: std::collections::HashSet<String> = if exclude_person_ids.is_empty() {
            std::collections::HashSet::new()
        } else {
            let mut excluded_set = std::collections::HashSet::new();
            for pid in exclude_person_ids {
                let ids = self.repo.get_photo_ids_for_person(&user.user_id, pid)?;
                excluded_set.extend(ids);
            }
            excluded_set
        };

        let result_ids: Vec<String> = included
            .into_iter()
            .filter(|id| !excluded.contains(id))
            .collect();

        self.list_photos_by_ids(user, &result_ids).await
    }

    /// The caller's library, optionally one page of it.
    ///
    /// `page` is `None` for every caller that existed before paging did, and that answers the
    /// whole library exactly as it always has. What changes for everyone is `total`: it is now the
    /// number of photos the filters match rather than the number in this response. Those are the
    /// same figure for an unpaged listing, which is why this is safe to change under the existing
    /// clients, and different for a paged one, which is the only way a client knows to ask again.
    pub async fn list_photos(
        &self,
        user: &AuthenticatedUser,
        include_archived: bool,
        starred_only: bool,
        order: PhotoOrder,
        page: Option<PhotoPage>,
    ) -> Result<ListPhotosResponse, ApiError> {
        let records =
            self.repo
                .list_photos(&user.user_id, include_archived, starred_only, order, page)?;
        let mut responses = Vec::with_capacity(records.len());
        for r in &records {
            let file = self
                .drive
                .get_file(user, &r.file_id, "File not found")
                .await
                .ok();
            responses.push(self.to_response(r.clone(), file.as_ref()));
        }
        let total = match page {
            Some(_) => self
                .repo
                .count_photos(&user.user_id, include_archived, starred_only)?
                as usize,
            None => responses.len(),
        };
        Ok(ListPhotosResponse {
            photos: responses,
            total,
        })
    }

    pub async fn get_photo(
        &self,
        user: &AuthenticatedUser,
        photo_id: &str,
        unlock: &UnlockToken,
    ) -> Result<PhotoResponse, ApiError> {
        let photo = self.repo.get_photo(photo_id)?;
        ensure_owner(&photo, user)?;
        self.ensure_not_locked(&photo, unlock)?;
        let file = self
            .drive
            .get_file(user, &photo.file_id, "File not found")
            .await?;
        Ok(self.to_response(photo, Some(&file)))
    }

    pub async fn update_photo(
        &self,
        user: &AuthenticatedUser,
        photo_id: &str,
        req: UpdatePhotoRequest,
    ) -> Result<PhotoResponse, ApiError> {
        let photo = self.repo.get_photo(photo_id)?;
        ensure_owner(&photo, user)?;

        let changes = UpdatePhotoRecord {
            is_starred: req.is_starred,
            is_archived: req.is_archived,
            deleted_at: None,
            capture_date: req
                .capture_date
                .as_deref()
                .map(parse_edited_capture_date)
                .transpose()?,
            updated_at: Utc::now().naive_utc(),
        };
        let updated = self.repo.update_photo(photo_id, changes)?;
        let file = self
            .drive
            .get_file(user, &updated.file_id, "File not found")
            .await?;
        Ok(self.to_response(updated, Some(&file)))
    }

    pub async fn trash_photo(
        &self,
        user: &AuthenticatedUser,
        photo_id: &str,
    ) -> Result<(), ApiError> {
        let photo = self.repo.get_photo(photo_id)?;
        if photo.user_id != user.user_id {
            return Err(ApiError::new(403, "FORBIDDEN", "Access denied"));
        }
        let changes = UpdatePhotoRecord {
            is_starred: None,
            is_archived: None,
            deleted_at: Some(Some(Utc::now().naive_utc())),
            capture_date: None,
            updated_at: Utc::now().naive_utc(),
        };
        self.repo.update_photo(photo_id, changes)?;
        Ok(())
    }

    pub async fn restore_photo(
        &self,
        user: &AuthenticatedUser,
        photo_id: &str,
    ) -> Result<PhotoResponse, ApiError> {
        let photo = self.repo.get_photo_including_deleted(photo_id)?;
        if photo.user_id != user.user_id {
            return Err(ApiError::new(403, "FORBIDDEN", "Access denied"));
        }
        if photo.deleted_at.is_none() {
            return Err(ApiError::bad_request("Photo is not in trash"));
        }
        let changes = UpdatePhotoRecord {
            is_starred: None,
            is_archived: None,
            deleted_at: Some(None),
            capture_date: None,
            updated_at: Utc::now().naive_utc(),
        };
        let updated = self.repo.update_photo(photo_id, changes)?;
        let file = self
            .drive
            .get_file(user, &updated.file_id, "File not found")
            .await?;
        Ok(self.to_response(updated, Some(&file)))
    }

    pub async fn list_trash(
        &self,
        user: &AuthenticatedUser,
    ) -> Result<ListPhotosResponse, ApiError> {
        let records = self.repo.list_trash(&user.user_id)?;
        let mut responses = Vec::with_capacity(records.len());
        for r in &records {
            let file = self
                .drive
                .get_file(user, &r.file_id, "File not found")
                .await
                .ok();
            responses.push(self.to_response(r.clone(), file.as_ref()));
        }
        let total = responses.len();
        Ok(ListPhotosResponse {
            photos: responses,
            total,
        })
    }

    pub fn empty_trash(&self, user: &AuthenticatedUser) -> Result<(), ApiError> {
        // Take the Drive files with the records. Dropping only the rows left the bytes on disk and
        // on the user's quota forever, with nothing left pointing at them to find them by.
        for record in self.repo.list_trash(&user.user_id)? {
            if let Err(e) = self.drive.delete_file_permanently(&record.file_id) {
                tracing::warn!(
                    "empty_trash: drive file {} not deleted: {:?}",
                    record.file_id,
                    e
                );
            }
        }
        self.repo.empty_trash(&user.user_id)?;
        Ok(())
    }

    /// How long a trashed photo is kept before it is purged.
    ///
    /// The clients state this number to the user — Neutrino Photos counts down to it on every
    /// trashed thumbnail — so it is a promise rather than a detail. Changing it here changes what
    /// that countdown means, and the two have to be changed together.
    pub const TRASH_RETENTION_DAYS: i64 = 30;

    /// Purges every trashed photo past its retention window, Drive files included.
    ///
    /// Answers how many were removed. Run periodically from `main`; before this existed the trash
    /// was kept forever and "deleted photos are kept for 30 days" was a statement no code made true.
    pub fn purge_expired_trash(&self) -> Result<usize, ApiError> {
        let cutoff = (Utc::now() - chrono::Duration::days(Self::TRASH_RETENTION_DAYS)).naive_utc();
        let expired = self.repo.list_expired_trash(cutoff)?;
        if expired.is_empty() {
            return Ok(0);
        }
        // Files first, then rows: deleting the rows first would strand the bytes with nothing left
        // pointing at them. A file that will not delete is logged and its row still goes — a
        // permanent orphan is better than a trash that never empties and grows without bound.
        for photo in &expired {
            if let Err(e) = self.drive.delete_file_permanently(&photo.file_id) {
                tracing::warn!("purge: drive file {} not deleted: {:?}", photo.file_id, e);
            }
        }
        let removed = self.repo.delete_expired_trash(cutoff)?;
        tracing::info!("purged {} expired trashed photo(s)", removed);
        Ok(removed)
    }

    /// Permanently deletes one trashed photo — the record and the Drive file behind it.
    ///
    /// Refuses an item that is still live: reaching this from the timeline rather than from the
    /// trash would be an unrecoverable delete one tap deep, and the two-step path through the trash
    /// is the whole point of having one.
    pub fn delete_photo_permanently(
        &self,
        user: &AuthenticatedUser,
        photo_id: &str,
    ) -> Result<(), ApiError> {
        let photo = self.repo.get_photo_including_deleted(photo_id)?;
        if photo.user_id != user.user_id {
            return Err(ApiError::new(403, "FORBIDDEN", "Access denied"));
        }
        if photo.deleted_at.is_none() {
            return Err(ApiError::bad_request("Photo must be in the trash first"));
        }
        if let Err(e) = self.drive.delete_file_permanently(&photo.file_id) {
            tracing::warn!(
                "permanent delete: drive file {} not deleted: {:?}",
                photo.file_id,
                e
            );
        }
        self.repo.delete_photo_record(photo_id)?;
        Ok(())
    }

    /// Replaces a photo's metadata document. The caller's own photos only — the metadata index is
    /// not encrypted, and before this checked, any signed-in account could overwrite any other
    /// account's by id.
    pub fn save_metadata(
        &self,
        user: &AuthenticatedUser,
        photo_id: &str,
        metadata: String,
    ) -> Result<(), ApiError> {
        let _: serde_json::Value = serde_json::from_str(&metadata)
            .map_err(|_| ApiError::bad_request("Invalid JSON metadata"))?;
        let photo = self.repo.get_photo_including_deleted(photo_id)?;
        ensure_owner(&photo, user)?;
        self.repo.set_metadata(photo_id, metadata)
    }

    /// Merges `patch` into a photo's metadata document (RFC 7396) and returns the result. The
    /// caller's own photos only, as for [`save_metadata`](Self::save_metadata). Prefer this to the
    /// whole-document `PUT`: it keeps every key the caller didn't send, including ones another
    /// client wrote (`agent_docs/live-photos.md`).
    pub fn merge_metadata(
        &self,
        user: &AuthenticatedUser,
        photo_id: &str,
        patch: serde_json::Value,
    ) -> Result<serde_json::Value, ApiError> {
        if !patch.is_object() {
            return Err(ApiError::bad_request(
                "Metadata patch must be a JSON object",
            ));
        }
        let photo = self.repo.get_photo_including_deleted(photo_id)?;
        ensure_owner(&photo, user)?;
        self.repo.merge_metadata(photo_id, &patch)
    }

    pub async fn list_photos_by_ids(
        &self,
        user: &AuthenticatedUser,
        photo_ids: &[String],
    ) -> Result<ListPhotosResponse, ApiError> {
        let mut responses = Vec::with_capacity(photo_ids.len());
        for photo_id in photo_ids {
            let photo = match self.repo.get_photo(photo_id) {
                Ok(p) => p,
                Err(_) => continue,
            };
            if photo.user_id != user.user_id || photo.is_locked != 0 {
                continue;
            }
            let file = self
                .drive
                .get_file(user, &photo.file_id, "File not found")
                .await
                .ok();
            responses.push(self.to_response(photo, file.as_ref()));
        }
        let total = responses.len();
        Ok(ListPhotosResponse {
            photos: responses,
            total,
        })
    }

    /// The caller's photo records for these Drive files — see
    /// `PhotosRepository::find_live_photos_by_file_ids`. Files with no record are left out, so the
    /// caller can tell a registered picture from one that is only in Drive. So are locked ones, which
    /// the Drive listings those ids come from leave out too.
    pub async fn list_photos_by_file_ids(
        &self,
        user: &AuthenticatedUser,
        file_ids: &[String],
    ) -> Result<ListPhotosResponse, ApiError> {
        let records = self
            .repo
            .find_live_photos_by_file_ids(&user.user_id, file_ids)?;
        let mut responses = Vec::with_capacity(records.len());
        for record in records.into_iter().filter(|r| r.is_locked == 0) {
            let file = self
                .drive
                .get_file(user, &record.file_id, "File not found")
                .await
                .ok();
            responses.push(self.to_response(record, file.as_ref()));
        }
        let total = responses.len();
        Ok(ListPhotosResponse {
            photos: responses,
            total,
        })
    }

    fn to_response(&self, photo: PhotoRecord, file: Option<&DriveFileRecord>) -> PhotoResponse {
        let name = file.map(|f| f.name.as_str()).unwrap_or("Unknown");
        let mime_type = file
            .and_then(|f| f.mime_type.as_deref())
            .unwrap_or("application/octet-stream");
        let thumbnail_url = file.and_then(|f| f.cover_thumbnail_url.clone());
        let metadata = photo
            .metadata
            .as_deref()
            .and_then(|s| serde_json::from_str(s).ok());
        PhotoResponse {
            id: photo.id.clone(),
            file_id: photo.file_id.clone(),
            folder_id: file.and_then(|f| f.folder_id.clone()),
            file_name: name.to_string(),
            mime_type: mime_type.to_string(),
            size_bytes: file.map(|f| f.size_bytes).unwrap_or(0),
            content_url: format!("/api/v1/drive/files/{}", photo.file_id),
            thumbnail_url,
            is_starred: photo.is_starred,
            is_archived: photo.is_archived,
            capture_date: photo.capture_date.map(|d| d.and_utc().to_rfc3339()),
            created_at: photo.created_at.and_utc().to_rfc3339(),
            updated_at: photo.updated_at.and_utc().to_rfc3339(),
            deleted_at: photo.deleted_at.map(|d| d.and_utc().to_rfc3339()),
            metadata,
        }
    }

    // ---- 6.7.1 Photo Map ----

    pub async fn get_photo_map(
        &self,
        user: &AuthenticatedUser,
        bbox: Option<&str>,
        limit: i64,
    ) -> Result<PhotoMapResponse, ApiError> {
        let records = self.repo.list_photos_with_gps(&user.user_id, limit)?;

        // Parse optional bbox: "minLat,minLon,maxLat,maxLon"
        let bbox_coords = bbox.and_then(|b| {
            let parts: Vec<f64> = b.split(',').filter_map(|s| s.trim().parse().ok()).collect();
            if parts.len() == 4 {
                Some((parts[0], parts[1], parts[2], parts[3]))
            } else {
                None
            }
        });

        let mut items = Vec::new();
        for record in records {
            if let Some(meta_str) = &record.metadata {
                if let Ok(meta) = serde_json::from_str::<serde_json::Value>(meta_str) {
                    let lat = meta.get("latitude").and_then(|v| v.as_f64());
                    let lon = meta.get("longitude").and_then(|v| v.as_f64());
                    if let (Some(lat), Some(lon)) = (lat, lon) {
                        // Apply bbox filter if provided
                        if let Some((min_lat, min_lon, max_lat, max_lon)) = bbox_coords {
                            if lat < min_lat || lat > max_lat || lon < min_lon || lon > max_lon {
                                continue;
                            }
                        }
                        items.push(MapPhotoItem {
                            id: record.id.clone(),
                            thumbnail_url: self.thumbnail_url(user, &record).await,
                            latitude: lat,
                            longitude: lon,
                            capture_date: record.capture_date.map(|d| d.and_utc().to_rfc3339()),
                        });
                    }
                }
            }
        }

        Ok(PhotoMapResponse { items })
    }

    // ---- 6.7.2 Photo Edits ----

    pub fn save_photo_edits(
        &self,
        user: &AuthenticatedUser,
        photo_id: &str,
        params: PhotoEditParams,
    ) -> Result<PhotoEditResponse, ApiError> {
        let photo = self.repo.get_photo(photo_id)?;
        if photo.user_id != user.user_id {
            return Err(ApiError::new(403, "FORBIDDEN", "Access denied"));
        }
        let edits_json = serde_json::to_string(&params)
            .map_err(|_| ApiError::internal("Serialization error"))?;
        let now = Utc::now().naive_utc();
        let new_edit = NewPhotoEdit {
            photo_id: photo_id.to_string(),
            edits_json,
            preview_storage_path: None,
            created_at: now,
            updated_at: now,
        };
        let edit = self.repo.upsert_photo_edit(new_edit)?;
        let edits: PhotoEditParams = serde_json::from_str(&edit.edits_json)
            .map_err(|_| ApiError::internal("Deserialization error"))?;
        Ok(PhotoEditResponse {
            photo_id: edit.photo_id,
            edits,
            created_at: edit.created_at.and_utc().to_rfc3339(),
            updated_at: edit.updated_at.and_utc().to_rfc3339(),
        })
    }

    pub fn get_photo_edits(
        &self,
        user: &AuthenticatedUser,
        photo_id: &str,
        unlock: &UnlockToken,
    ) -> Result<Option<PhotoEditResponse>, ApiError> {
        let photo = self.repo.get_photo(photo_id)?;
        ensure_owner(&photo, user)?;
        self.ensure_not_locked(&photo, unlock)?;
        let edit = self.repo.get_photo_edit(photo_id)?;
        match edit {
            None => Ok(None),
            Some(e) => {
                let edits: PhotoEditParams = serde_json::from_str(&e.edits_json)
                    .map_err(|_| ApiError::internal("Deserialization error"))?;
                Ok(Some(PhotoEditResponse {
                    photo_id: e.photo_id,
                    edits,
                    created_at: e.created_at.and_utc().to_rfc3339(),
                    updated_at: e.updated_at.and_utc().to_rfc3339(),
                }))
            }
        }
    }

    pub fn delete_photo_edits(
        &self,
        user: &AuthenticatedUser,
        photo_id: &str,
    ) -> Result<(), ApiError> {
        let photo = self.repo.get_photo(photo_id)?;
        if photo.user_id != user.user_id {
            return Err(ApiError::new(403, "FORBIDDEN", "Access denied"));
        }
        self.repo.delete_photo_edit(photo_id)?;
        Ok(())
    }

    // ---- 6.7.3 Memories ----

    pub async fn get_memories(&self, user: &AuthenticatedUser) -> Result<MemoriesResponse, ApiError> {
        let today = Utc::now().naive_utc().date();
        let month = today.month();
        let day = today.day();

        let records = self
            .repo
            .list_photos_by_month_day(&user.user_id, month, day)?;

        // Newest year first; this year isn't a memory.
        let mut by_year: std::collections::BTreeMap<i32, Vec<PhotoRecord>> = Default::default();
        for r in records {
            let year = r.capture_date.unwrap_or(r.created_at).year();
            if year != today.year() {
                by_year.entry(year).or_default().push(r);
            }
        }
        let mut memories = Vec::with_capacity(by_year.len());
        for (year, mut records) in by_year.into_iter().rev() {
            records.truncate(10);
            memories.push(MemoryYear {
                year,
                photos: self.memory_items(user, records).await,
            });
        }

        Ok(MemoriesResponse { memories })
    }

    pub async fn get_year_in_review(
        &self,
        user: &AuthenticatedUser,
        year: Option<i32>,
    ) -> Result<YearInReviewResponse, ApiError> {
        let target_year = year.unwrap_or_else(|| Utc::now().naive_utc().year());
        let records = self
            .repo
            .list_photos_by_year(&user.user_id, target_year, 20)?;
        let photos = self.memory_items(user, records).await;
        Ok(YearInReviewResponse {
            year: target_year,
            photos,
        })
    }

    async fn memory_items(
        &self,
        user: &AuthenticatedUser,
        records: Vec<PhotoRecord>,
    ) -> Vec<MemoryPhotoItem> {
        let mut items = Vec::with_capacity(records.len());
        for r in records {
            items.push(MemoryPhotoItem {
                thumbnail_url: self.thumbnail_url(user, &r).await,
                capture_date: r.capture_date.map(|d| d.and_utc().to_rfc3339()),
                id: r.id,
            });
        }
        items
    }

    async fn thumbnail_url(&self, user: &AuthenticatedUser, photo: &PhotoRecord) -> Option<String> {
        let file = self.drive.get_file(user, &photo.file_id, "File not found").await;
        file.ok()?.cover_thumbnail_url
    }

    // ---- 6.7.4 Locked Folder ----

    /// Set the PIN, or change it, which takes the current one.
    pub fn setup_locked_folder(
        &self,
        user: &AuthenticatedUser,
        pin: &str,
        current_pin: Option<&str>,
    ) -> Result<(), ApiError> {
        if pin.is_empty() {
            return Err(ApiError::bad_request("PIN must not be empty"));
        }
        if let Some(stored) = self.stored_pin(user)? {
            let current = current_pin.ok_or_else(|| {
                ApiError::new(403, "CURRENT_PIN_REQUIRED", "Enter your current PIN to change it")
            })?;
            self.unlocks.check_pin(&user.user_id, current, &stored)?;
        }
        let now = Utc::now().naive_utc();
        self.repo.upsert_locked_folder_settings(NewLockedFolderSettings {
            user_id: user.user_id.clone(),
            is_enabled: 1,
            pin_hash: Some(locked::hash_pin(pin)?),
            created_at: now,
            updated_at: now,
        })?;
        self.unlocks.close(&user.user_id);
        Ok(())
    }

    fn stored_pin(&self, user: &AuthenticatedUser) -> Result<Option<String>, ApiError> {
        let settings = self.repo.get_locked_folder_settings(&user.user_id)?;
        Ok(settings.and_then(|s| s.pin_hash))
    }

    pub fn unlock_locked_folder(
        &self,
        user: &AuthenticatedUser,
        pin: &str,
    ) -> Result<UnlockTokenResponse, ApiError> {
        let stored = self
            .stored_pin(user)?
            .ok_or_else(|| ApiError::not_found("Locked folder not set up"))?;
        self.unlocks.check_pin(&user.user_id, pin, &stored)?;
        Ok(UnlockTokenResponse {
            unlock_token: self.unlocks.issue(&user.user_id),
            expires_at: (Utc::now() + locked::UNLOCKED_FOR).to_rfc3339(),
        })
    }

    /// The locked folder's contents, for someone who has given its PIN.
    pub async fn list_locked(
        &self,
        user: &AuthenticatedUser,
        unlock: &UnlockToken,
    ) -> Result<ListPhotosResponse, ApiError> {
        self.unlocks.require(&user.user_id, unlock)?;
        let mut photos = Vec::new();
        for record in self.repo.list_locked(&user.user_id)? {
            let file = self.drive.get_file(user, &record.file_id, "File not found").await.ok();
            photos.push(self.to_response(record, file.as_ref()));
        }
        Ok(ListPhotosResponse { total: photos.len(), photos })
    }

    /// Refused until there is a PIN, or there would be no way to see the photo again.
    pub fn lock_photo(&self, user: &AuthenticatedUser, photo_id: &str) -> Result<(), ApiError> {
        ensure_owner(&self.repo.get_photo(photo_id)?, user)?;
        if self.stored_pin(user)?.is_none() {
            return Err(ApiError::new(
                409,
                "LOCKED_FOLDER_NOT_SET_UP",
                "Set a PIN for the locked folder first",
            ));
        }
        self.repo.set_locked(photo_id, true)
    }

    pub fn unlock_photo(
        &self,
        user: &AuthenticatedUser,
        photo_id: &str,
        unlock: &UnlockToken,
    ) -> Result<(), ApiError> {
        ensure_owner(&self.repo.get_photo(photo_id)?, user)?;
        self.unlocks.require(&user.user_id, unlock)?;
        self.repo.set_locked(photo_id, false)
    }

    /// 404 for a locked photo, as if it weren't there, unless the folder is open.
    fn ensure_not_locked(&self, photo: &PhotoRecord, unlock: &UnlockToken) -> Result<(), ApiError> {
        if photo.is_locked != 0 && !self.unlocks.is_open(&photo.user_id, unlock) {
            return Err(ApiError::not_found("Photo not found"));
        }
        Ok(())
    }

    // ---- 6.7.5 Location Privacy ----

    pub fn update_share_settings(
        &self,
        user: &AuthenticatedUser,
        photo_id: &str,
        req: ShareSettingsRequest,
    ) -> Result<(), ApiError> {
        let photo = self.repo.get_photo(photo_id)?;
        if photo.user_id != user.user_id {
            return Err(ApiError::new(403, "FORBIDDEN", "Access denied"));
        }
        self.repo.set_strip_gps(photo_id, req.strip_gps)
    }

    // ---- 6.7.6 Free Up Space ----

    pub async fn get_backed_up_photos(
        &self,
        user: &AuthenticatedUser,
    ) -> Result<BackedUpPhotosResponse, ApiError> {
        let records = self.repo.list_backed_up_photos(&user.user_id)?;
        let mut photos = Vec::with_capacity(records.len());
        for r in records {
            let file = self
                .drive
                .get_file(user, &r.file_id, "File not found")
                .await
                .ok();
            let name = file
                .map(|f| f.name)
                .unwrap_or_else(|| "Unknown".to_string());
            photos.push(BackedUpPhotoItem {
                id: r.id.clone(),
                name,
                size_bytes: 0,
                capture_date: r.capture_date.map(|d| d.and_utc().to_rfc3339()),
            });
        }
        Ok(BackedUpPhotosResponse { photos })
    }
}

/// 403 unless the photo is the caller's. Photos are never shared through this API, so there is no
/// second kind of access to consider.
fn ensure_owner(photo: &PhotoRecord, user: &AuthenticatedUser) -> Result<(), ApiError> {
    if photo.user_id != user.user_id {
        return Err(ApiError::new(403, "FORBIDDEN", "Access denied"));
    }
    Ok(())
}

/// An edited capture date: RFC 3339 with any offset, stored as the UTC instant it names.
///
/// Stricter than registration, which tolerates an unparseable date by storing none. There the date
/// came out of a file and a bad one is the file's problem; here a person typed it, and silently
/// dropping it would leave them looking at the old date with no idea why.
fn parse_edited_capture_date(value: &str) -> Result<chrono::NaiveDateTime, ApiError> {
    chrono::DateTime::parse_from_rfc3339(value)
        .map(|date| date.naive_utc())
        .map_err(|_| ApiError::bad_request("captureDate must be an RFC 3339 date-time"))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn user(id: &str) -> AuthenticatedUser {
        AuthenticatedUser {
            user_id: id.to_string(),
            email: format!("{}@example.com", id),
            token: String::new(),
            is_admin: false,
        }
    }

    fn photo_owned_by(user_id: &str) -> PhotoRecord {
        let now = Utc::now().naive_utc();
        PhotoRecord {
            id: "photo-1".to_string(),
            user_id: user_id.to_string(),
            file_id: "file-1".to_string(),
            is_starred: false,
            is_archived: false,
            deleted_at: None,
            capture_date: None,
            created_at: now,
            updated_at: now,
            metadata: None,
            is_locked: 0,
            strip_gps: 0,
        }
    }

    #[test]
    fn only_the_owner_passes() {
        assert!(ensure_owner(&photo_owned_by("u1"), &user("u1")).is_ok());
        let refused = ensure_owner(&photo_owned_by("u1"), &user("u2")).unwrap_err();
        assert_eq!(refused.status, 403);
    }

    #[test]
    fn an_edited_date_is_stored_as_its_utc_instant() {
        let parsed = parse_edited_capture_date("2024-06-01T09:30:00-07:00").expect("parses");
        assert_eq!(parsed.to_string(), "2024-06-01 16:30:00");
        let utc = parse_edited_capture_date("2024-06-01T09:30:00Z").expect("parses");
        assert_eq!(utc.to_string(), "2024-06-01 09:30:00");
    }

    #[test]
    fn a_date_that_is_not_rfc_3339_is_refused_rather_than_dropped() {
        assert_eq!(
            parse_edited_capture_date("June 2024").unwrap_err().status,
            400
        );
        assert_eq!(
            parse_edited_capture_date("2024-06-01").unwrap_err().status,
            400
        );
    }
}
