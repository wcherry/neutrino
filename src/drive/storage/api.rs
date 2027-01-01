use crate::auth::access_tokens::{Permission, Principal};
use crate::drive::encryption::repository::EncryptionRepository;
use crate::drive::sharing::model::file_key_subject;
use crate::drive::token_scope;
use crate::drive::filesystem::dto::DriveFileType;
use crate::drive::filesystem::repository::FilesystemRepository;
use crate::drive::permissions::service::PermissionsService;
use crate::drive::storage::{
    dto::{
        parse_import_timestamp, AutosaveMetadata, CoverThumbnailResponse, CreateFileRequest, DocFileMetadataResponse,
        FileMetadataResponse, FileOrderField, FileVersionResponse, ImportMetadataRequest,
        ListFilesResponse, ListVersionsResponse, QuotaResponse, ReadableThumbnailsResponse, FindImportsRequest, FindImportsResponse, ImportedFile, SaveVersionRequest,
        UpdateVersionLabelRequest, VersionOrderField, ZipContentsResponse, ZipEntry,
        ZipEntryOrderField,
    },
    model::{cover_thumbnail_url, UploadExtras, UploadFileKey},
    native_types,
    service::{StorageService, UploadAllowance},
    store::TempUpload,
};
use crate::drive::tags::service::TagsService;
use crate::shared::{
    apply_list_query, ApiError, DbPool, AuthenticatedUser, ContentVersionCheck, ContentVersionQuery,
    ListQuery, ListQueryParams, OrderDirection,
};
use actix_files::NamedFile;
use actix_web::http::header::{HeaderName, HeaderValue};
use actix_multipart::{Field, Multipart};
use base64::engine::general_purpose::STANDARD as BASE64;
use base64::Engine as _;
use actix_web::{delete, get, patch, post, put, web, HttpRequest, HttpResponse};
use futures_util::StreamExt;
use std::path::Path;
use std::sync::Arc;
use tokio::io::{AsyncWriteExt, BufWriter};
use utoipa::OpenApi;
use uuid::Uuid;

pub struct StorageApiState {
    pub storage_service: Arc<StorageService>,
    pub permissions_service: Arc<PermissionsService>,
    pub tags_service: Arc<TagsService>,
    /// Used by autosave to apply a rename carried in the multipart `metadata`
    /// part; renames are filesystem metadata, which this repo owns.
    pub filesystem_repo: Arc<FilesystemRepository>,
    /// `MAX_UPLOAD_BYTES`, the ceiling on any single streamed body.
    pub max_upload_bytes: u64,
}

/// Stream one multipart file field onto disk at `path`, stopping the moment
/// the running total crosses what `allowance` permits, and return the number
/// of bytes written.
///
/// Every route in this module that accepts bytes goes through here, so the
/// ceiling cannot be forgotten by a fourth one. It is the only thing bounding
/// a streamed body at all: `MAX_UPLOAD_BYTES` is installed as an actix
/// `PayloadConfig`, which bounds the `Bytes`/`String` extractors but is never
/// consulted by `actix_multipart::Multipart` — that streams whatever arrives.
///
/// `label` names the operation in the log lines only; the errors returned to
/// the client are deliberately uniform.
async fn stream_field_to_file(
    field: &mut Field,
    path: &Path,
    allowance: &UploadAllowance,
    label: &str,
) -> Result<i64, ApiError> {
    let raw_file = tokio::fs::File::create(path).await.map_err(|e| {
        tracing::error!("Failed to create temp file for {}: {:?}", label, e);
        ApiError::internal("Failed to initialize upload")
    })?;
    // Buffer writes to reduce backpressure on the network stream.
    // Without this, each ~32 KB chunk causes a blocking disk syscall, stalling
    // the TCP receive window and potentially triggering client/proxy timeouts.
    let mut file = BufWriter::with_capacity(1 << 20, raw_file); // 1 MB write buffer

    let mut size: i64 = 0;
    // Held rather than returned, so that every exit closes the handle below
    // before the caller's `TempUpload` guard unlinks the partial file.
    let mut outcome: Result<(), ApiError> = Ok(());

    while let Some(chunk) = field.next().await {
        let data = match chunk {
            Ok(data) => data,
            Err(e) => {
                tracing::error!("Chunk read error during {}: {:?}", label, e);
                outcome = Err(ApiError::bad_request("Upload interrupted"));
                break;
            }
        };
        size += data.len() as i64;
        // Checked per chunk rather than at the end: an upload that cannot be
        // committed is refused at the first byte over the line, instead of
        // being written out in full and rejected once it is already on disk.
        if let Err(e) = allowance.check(size) {
            tracing::info!("Refused {} at {} bytes: {}", label, size, e.code);
            outcome = Err(e);
            break;
        }
        if let Err(e) = file.write_all(&data).await {
            tracing::error!("Write error during {}: {:?}", label, e);
            outcome = Err(ApiError::internal("Failed to write upload data"));
            break;
        }
    }

    let flushed = file.flush().await;
    drop(file);
    outcome?;
    flushed.map_err(|e| {
        tracing::error!("Flush error during {}: {:?}", label, e);
        ApiError::internal("Failed to finalize upload")
    })?;

    Ok(size)
}

/// Upload a file as multipart form data.
///
/// Streams the body to disk, charges it against the caller's storage quota (413 when it would
/// not fit) and the daily upload allowance (429), and returns the new file's metadata.
///
/// Optional text fields let one request carry everything a file needs, so a client uploading
/// from the background has no follow-up call to stay awake for (drive-ios#38):
///
/// - `encrypted_file_key` + `key_version`: the uploader's sealed DEK, stored as if by
///   `PUT /files/{id}/key`. `key_version` defaults to 1 and may name any keyring version the
///   uploader has published, retired ones included.
/// - `created_at`, `updated_at`: the file's own dates (ISO 8601), from any client.
/// - `import_source`: records the file as imported, as `PATCH /files/{id}/import-metadata` does.
///
/// All of them are written in the same transaction as the file row. Like every other text
/// field, they must come before the file part.
#[utoipa::path(
    post,
    path = "/api/v1/drive/files/upload",
    responses(
        (status = 201, description = "File uploaded successfully", body = FileMetadataResponse),
        (status = 400, description = "No file provided, invalid multipart data, an unreadable date, or a key_version the account never published"),
        (status = 413, description = "File too large, or storage quota exceeded"),
        (status = 429, description = "Daily upload limit exceeded"),
    ),
    security(("bearer_auth" = []), ("pat_auth" = ["drive:write"])),
    tag = "storage"
)]
#[post("/files/upload")]
pub async fn upload_file(
    state: web::Data<StorageApiState>,
    principal: Principal,
    pool: web::Data<DbPool>,
    payload: Multipart,
) -> Result<web::Json<FileMetadataResponse>, ApiError> {
    principal.require(Permission::DriveWrite)?;
    let owner = principal.acting_user();
    // A token uploads only into its folders, checked before a byte of the file is read. Its
    // `encrypted_file_key` field is the DEK sealed to the owner, whose Drive the file is in.
    let uploaded = receive_upload(&state, &owner, payload, |folder| {
        token_scope::ensure_destination(&pool, &principal, Permission::DriveWrite, folder)
    })
    .await?;
    principal.record("file", &uploaded.id);
    Ok(web::Json(uploaded))
}

/// The multipart upload itself, stored in `user`'s Drive and charged to `user`'s quota.
///
/// `authorize_folder` sees the `folder_id` field (None for the root) before a byte of the file
/// part is read, and can refuse it. The account route allows anything, as it always has; the link
/// guest route (#321) passes the folder owner as `user` and checks the folder is inside the link.
pub async fn receive_upload(
    state: &StorageApiState,
    user: &AuthenticatedUser,
    mut payload: Multipart,
    authorize_folder: impl Fn(Option<&str>) -> Result<(), ApiError>,
) -> Result<FileMetadataResponse, ApiError> {
    let mut folder_id: Option<String> = None;
    let mut encrypted_metadata: Option<String> = None;
    let mut explicit_mime_type: Option<String> = None;
    let mut thumbnail_b64: Option<String> = None;
    let mut encrypted_file_key: Option<String> = None;
    let mut key_version: Option<i32> = None;
    let mut extras = UploadExtras::default();

    // Settled before the body is touched, so a file that was never going to
    // fit is refused as it streams rather than after it has all been written.
    let allowance = state
        .storage_service
        .upload_allowance(&user.user_id, state.max_upload_bytes)?;

    while let Some(field) = payload.next().await {
        let mut field = field.map_err(|e| {
            tracing::error!("Multipart error: {:?}", e);
            ApiError::bad_request("Invalid multipart data")
        })?;

        let field_name = field
            .content_disposition()
            .and_then(|cd| cd.get_name().map(|s| s.to_string()))
            .unwrap_or_default();

        // Non-file text field — read scalar value
        if field
            .content_disposition()
            .and_then(|cd| cd.get_filename())
            .is_none()
        {
            if matches!(
                field_name.as_str(),
                "folder_id"
                    | "encrypted_metadata"
                    | "mime_type"
                    | "thumbnail_b64"
                    | "encrypted_file_key"
                    | "key_version"
                    | "created_at"
                    | "updated_at"
                    | "import_source"
            ) {
                let mut buf = Vec::new();
                while let Some(chunk) = field.next().await {
                    let data = chunk.map_err(|e| {
                        tracing::error!("Chunk read error: {:?}", e);
                        ApiError::bad_request("Upload interrupted")
                    })?;
                    buf.extend_from_slice(&data);
                }
                let value = String::from_utf8_lossy(&buf).trim().to_string();
                if !value.is_empty() {
                    match field_name.as_str() {
                        "folder_id" => folder_id = Some(value),
                        "encrypted_metadata" => encrypted_metadata = Some(value),
                        "mime_type" => explicit_mime_type = Some(value),
                        "thumbnail_b64" => {
                            tracing::info!("thumbnail_b64 received, length: {}", value.len());
                            thumbnail_b64 = Some(value);
                        }
                        "encrypted_file_key" => encrypted_file_key = Some(value),
                        "key_version" => {
                            key_version = Some(value.parse().map_err(|_| {
                                ApiError::bad_request("key_version must be an integer")
                            })?)
                        }
                        "created_at" => extras.created_at = Some(parse_import_timestamp(&value)?),
                        "updated_at" => extras.updated_at = Some(parse_import_timestamp(&value)?),
                        "import_source" => extras.import_source = Some(value),
                        _ => {}
                    }
                }
            }
            continue;
        }

        authorize_folder(folder_id.as_deref())?;

        let file_name = field
            .content_disposition()
            .and_then(|cd| cd.get_filename())
            .unwrap_or("untitled")
            .to_string();

        let mime_type = explicit_mime_type.take().unwrap_or_else(|| {
            field
                .content_type()
                .map(|m| m.to_string())
                .unwrap_or_else(|| {
                    mime_guess::from_path(&file_name)
                        .first_or_octet_stream()
                        .to_string()
                })
        });

        extras.file_key = match (encrypted_file_key.take(), key_version) {
            (Some(encrypted_file_key), version) => Some(UploadFileKey {
                encrypted_file_key,
                // As on `PUT /files/{id}/key`: a client that predates rotation
                // only ever had version 1.
                key_version: version.unwrap_or(1),
            }),
            (None, Some(_)) => {
                return Err(ApiError::bad_request(
                    "key_version was sent without encrypted_file_key",
                ))
            }
            (None, None) => None,
        };
        // Before the body streams: a key that can never be stored should cost
        // the client a 400, not a full upload and then a 400.
        state
            .storage_service
            .validate_upload_extras(&user.user_id, &extras)?;

        let temp_id = Uuid::new_v4().to_string();
        state
            .storage_service
            .store()
            .ensure_user_dir(&user.user_id)
            .map_err(ApiError::internal)?;

        // Guarded: every exit from here on removes the staged bytes unless the
        // upload commits, including a client disconnect that drops this future
        // outright.
        let temp = state
            .storage_service
            .store()
            .temp_upload(&user.user_id, &temp_id);

        let size = stream_field_to_file(&mut field, temp.path(), &allowance, "upload").await?;

        let mut response = state
            .storage_service
            .finalize_upload(
                user,
                temp.path(),
                &file_name,
                &mime_type,
                size,
                folder_id.as_deref(),
                encrypted_metadata.as_deref(),
                std::mem::take(&mut extras),
            )
            .await?;
        temp.commit();

        // Save client-generated thumbnail if provided. The wire format is
        // still base64 — every shipped client sends `thumbnail_b64` — but it is
        // decoded here and stored as bytes rather than kept as text in the row
        // (issue #175). A thumbnail is a nicety: nothing about it, not even
        // base64 the client got wrong, may fail an upload whose content has
        // already been committed.
        if let Some(b64) = thumbnail_b64.take() {
            match BASE64.decode(b64.as_bytes()) {
                Ok(bytes) => match state.storage_service.set_cover_thumbnail(
                    &response.id,
                    &bytes,
                    sniff_thumbnail(&bytes).unwrap_or("image/jpeg"),
                    false,
                ) {
                    // Filled in here rather than left null: the record was
                    // built before the thumbnail existed, and a client that
                    // renders straight from this response would otherwise show
                    // an icon until something refetched the file.
                    Ok(url) => {
                        tracing::info!(
                            "stored a {} byte thumbnail for file {}",
                            bytes.len(),
                            response.id
                        );
                        response.cover_thumbnail_url = Some(url);
                    }
                    Err(e) => {
                        tracing::warn!("failed to save thumbnail for {}: {:?}", response.id, e)
                    }
                },
                Err(e) => tracing::warn!(
                    "discarding malformed thumbnail for {}: {:?}",
                    response.id,
                    e
                ),
            }
        }

        return Ok(response);
    }

    Err(ApiError::bad_request("No file provided in multipart body"))
}

/// Create an empty file record without uploading bytes.
///
/// How the editors make a new document: the client picks the ID, and a native Neutrino type is
/// seeded with its default content so a new spreadsheet opens as a valid empty workbook rather
/// than a zero-byte read.
#[utoipa::path(
    post,
    path = "/api/v1/drive/files",
    request_body = CreateFileRequest,
    responses(
        (status = 201, description = "File record created", body = DocFileMetadataResponse),
        (status = 400, description = "Invalid request"),
    ),
    security(("bearer_auth" = [])),
    tag = "storage"
)]
#[post("/files")]
pub async fn create_file_record(
    state: web::Data<StorageApiState>,
    user: AuthenticatedUser,
    body: web::Json<CreateFileRequest>,
) -> Result<HttpResponse, ApiError> {
    let req = body.into_inner();
    let name = req.name.trim().to_string();
    if name.is_empty() {
        return Err(ApiError::bad_request("File name cannot be empty"));
    }
    let mut file = state
        .storage_service
        .save_file(
            &user,
            &req.id,
            &name,
            &req.mime_type,
            req.folder_id.as_deref(),
        )
        .await?;

    // Seed the body in the same request that creates the record. An explicit
    // `initialContent` wins; otherwise a native type falls back to its
    // registered default so a new document is never a zero-byte read.
    let seed = req.initial_content.as_deref().or_else(|| {
        native_types::lookup(&req.mime_type).map(|t| t.default_content)
    });
    if let Some(content) = seed.filter(|c| !c.is_empty()) {
        state.storage_service.write_text_content(
            &file.id,
            content,
            ContentVersionCheck::UNCHECKED,
        )?;
        // Re-read so the response carries the post-write size and version
        // rather than the empty record we inserted a moment ago.
        file = state
            .storage_service
            .find_file_any_user(&file.id)?
            .ok_or_else(|| ApiError::internal("File vanished after creation"))?;
    }

    let cover_thumbnail_url = file.cover_thumbnail_url();
    let response = DocFileMetadataResponse {
        id: file.id,
        name: file.name,
        size_bytes: file.size_bytes,
        folder_id: file.folder_id,
        deleted_at: file.deleted_at,
        your_role: "owner".to_string(),
        storage_path: match file.storage_path.len() > 1 {
            true => Some(file.storage_path),
            _ => None,
        }, //TODO: Storage path can be None
        mime_type: match file.mime_type.len() > 1 {
            true => Some(file.mime_type),
            _ => None,
        }, //TODO: Mime type can be None
        created_at: file.created_at,
        updated_at: file.updated_at,
        cover_thumbnail_url,
        tags: vec![],
        encrypted_metadata: file.encrypted_metadata,
        content_version: file.content_version,
    };
    Ok(HttpResponse::Created().json(response))
}

/// Record the original dates and provenance of an imported file.
///
/// Called once per file *after* its content is written, since the write is what stamps
/// `updatedAt` — setting the dates at creation would only have them overwritten a moment
/// later.
#[utoipa::path(
    patch,
    path = "/api/v1/drive/files/{id}/import-metadata",
    params(("id" = String, Path, description = "File ID")),
    request_body = ImportMetadataRequest,
    responses(
        (status = 200, description = "Dates and provenance recorded", body = FileMetadataResponse),
        (status = 400, description = "Missing importSource, or a timestamp that could not be read"),
        (status = 404, description = "File not found"),
    ),
    security(("bearer_auth" = [])),
    tag = "storage"
)]
#[patch("/files/{id}/import-metadata")]
pub async fn set_import_metadata(
    state: web::Data<StorageApiState>,
    user: AuthenticatedUser,
    path: web::Path<String>,
    body: web::Json<ImportMetadataRequest>,
) -> Result<web::Json<FileMetadataResponse>, ApiError> {
    let response = state.storage_service.apply_import_metadata(
        &user.user_id,
        &path.into_inner(),
        body.into_inner(),
    )?;
    Ok(web::Json(response))
}

/// Fetch a file's metadata together with the caller's effective role on it.
///
/// The variant the editors open with, because it answers both "what is this file" and "may I
/// edit it" in one round trip.
#[utoipa::path(
    get,
    path = "/api/v1/drive/files/{id}/info",
    params(("id" = String, Path, description = "File ID")),
    responses(
        (status = 200, description = "File info with caller's role", body = DocFileMetadataResponse),
        (status = 403, description = "Access denied"),
        (status = 404, description = "File not found"),
    ),
    security(("bearer_auth" = []), ("pat_auth" = ["drive:list"])),
    tag = "storage"
)]
#[get("/files/{id}/info")]
pub async fn get_file_info(
    state: web::Data<StorageApiState>,
    principal: Principal,
    pool: web::Data<DbPool>,
    path: web::Path<String>,
) -> Result<web::Json<DocFileMetadataResponse>, ApiError> {
    let file_id = path.into_inner();
    token_scope::ensure(&pool, &principal, Permission::DriveList, "file", &file_id)?;
    let user = principal.acting_user();
    let file = state
        .storage_service
        .find_file_any_user(&file_id)?
        .ok_or_else(|| ApiError::not_found("File not found"))?;
    let role = state
        .permissions_service
        .get_effective_role(&user.user_id, "file", &file_id)?
        .ok_or_else(|| ApiError::new(403, "FORBIDDEN", "Access denied"))?;
    let tags = state
        .tags_service
        .get_tag_names_for_file(&file_id, &user.user_id)
        .unwrap_or_default();
    let cover_thumbnail_url = file.cover_thumbnail_url();
    Ok(web::Json(DocFileMetadataResponse {
        id: file.id,
        name: file.name,
        size_bytes: file.size_bytes,
        folder_id: file.folder_id,
        deleted_at: file.deleted_at,
        your_role: role,
        storage_path: match file.storage_path.len() > 1 {
            true => Some(file.storage_path),
            _ => None,
        }, //TODO: Storage path can be None
        mime_type: match file.mime_type.len() > 1 {
            true => Some(file.mime_type),
            _ => None,
        }, //TODO: Mime type can be None
        created_at: file.created_at,
        updated_at: file.updated_at,
        cover_thumbnail_url,
        tags,
        encrypted_metadata: file.encrypted_metadata,
        content_version: file.content_version,
    }))
}

/// List the caller's files, flat and paginated.
///
/// Ignores folder structure — use the filesystem endpoints to walk the tree — and sorts by the
/// requested field, defaulting to 50 per page.
///
/// `type` is the same category filter the folder listing takes, answered in SQL against the same
/// `MimeFilter` patterns, and it is what makes this the endpoint an app-wide library should read:
/// asking one folder for its pictures shows nothing for a library whose files live somewhere
/// else in the drive.
#[utoipa::path(
    get,
    path = "/api/v1/drive/files",
    params(
        ("limit" = Option<i64>, Query, description = "Max results per page (default 50)"),
        ("offset" = Option<i64>, Query, description = "Pagination offset"),
        ("orderBy" = Option<FileOrderField>, Query, description = "Sort field"),
        ("direction" = Option<String>, Query, description = "asc or desc"),
        ("type" = Option<DriveFileType>, Query, description = "Narrow to one kind of file, e.g. `photo`"),
        ("mimeType" = Option<String>, Query, description = "Comma-separated exact MIME types; ANDs with `type`"),
    ),
    responses(
        (status = 200, description = "List of files", body = ListFilesResponse),
        (status = 400, description = "Unrecognised `type`"),
    ),
    security(("bearer_auth" = [])),
    tag = "storage"
)]
#[get("/files")]
pub async fn list_files(
    state: web::Data<StorageApiState>,
    user: AuthenticatedUser,
    query: web::Query<ListQuery<FileOrderField>>,
) -> Result<web::Json<ListFilesResponse>, ApiError> {
    let query = query.into_inner();
    let file_type = parse_file_type(query.filters.get("type"))?;
    let response = state
        .storage_service
        .list_files(&user.user_id, &query, file_type)?;
    Ok(web::Json(response))
}

/// Read `?type=` off a flat listing query.
///
/// `ListQuery` collects unknown parameters as strings, so the value is handed
/// back to serde rather than matched by hand — `DriveFileType`'s own
/// `rename_all` is then the single spelling of every category, and a new
/// variant needs nothing here.
///
/// An unrecognised value is a 400 rather than a silently unfiltered listing:
/// a client asking for photos and being given the whole drive is a worse
/// answer than an error naming what it got wrong.
fn parse_file_type(raw: Option<&String>) -> Result<Option<DriveFileType>, ApiError> {
    let Some(raw) = raw.map(String::as_str).filter(|s| !s.is_empty()) else {
        return Ok(None);
    };
    serde_json::from_value(serde_json::Value::String(raw.to_string()))
        .map(Some)
        .map_err(|_| ApiError::bad_request(&format!("Unknown file type filter: {raw}")))
}

/// Fetch one file's metadata.
///
/// Name, size, mime type, folder and timestamps, without the permission role that
/// `/files/{id}/info` adds.
#[utoipa::path(
    get,
    path = "/api/v1/drive/files/{id}/metadata",
    params(("id" = String, Path, description = "File ID")),
    responses(
        (status = 200, description = "File metadata", body = FileMetadataResponse),
        (status = 404, description = "File not found"),
    ),
    security(("bearer_auth" = []), ("pat_auth" = ["drive:list"])),
    tag = "storage"
)]
#[get("/files/{id}/metadata")]
pub async fn get_file_metadata(
    state: web::Data<StorageApiState>,
    principal: Principal,
    pool: web::Data<DbPool>,
    path: web::Path<String>,
) -> Result<web::Json<FileMetadataResponse>, ApiError> {
    let file_id = path.into_inner();
    token_scope::ensure(&pool, &principal, Permission::DriveList, "file", &file_id)?;
    let metadata = state
        .storage_service
        .get_file_metadata(principal.user_id(), &file_id)?;
    Ok(web::Json(metadata))
}

/// Download a file's bytes.
///
/// Serves the stored content as an attachment and honours HTTP `Range` requests, so an
/// interrupted download can resume. For end-to-end encrypted files this is ciphertext — the
/// client decrypts it.
#[utoipa::path(
    get,
    path = "/api/v1/drive/files/{id}",
    params(("id" = String, Path, description = "File ID")),
    responses(
        (status = 200, description = "File content (supports Range requests for resume)"),
        (status = 404, description = "File not found"),
    ),
    security(("bearer_auth" = []), ("pat_auth" = ["drive:read"])),
    tag = "storage"
)]
#[get("/files/{id}")]
pub async fn download_file(
    state: web::Data<StorageApiState>,
    principal: Principal,
    pool: web::Data<DbPool>,
    path: web::Path<String>,
    req: HttpRequest,
) -> Result<HttpResponse, ApiError> {
    let file_id = path.into_inner();
    token_scope::ensure(&pool, &principal, Permission::DriveRead, "file", &file_id)?;
    state
        .permissions_service
        .get_effective_role(principal.user_id(), "file", &file_id)?
        .ok_or_else(|| ApiError::new(403, "FORBIDDEN", "Access denied"))?;

    let (file_path, mime_type, file_name) =
        state.storage_service.resolve_file_path_by_id(&file_id)?;

    let content_type: mime::Mime = mime_type.parse().unwrap_or(mime::APPLICATION_OCTET_STREAM);

    let disposition = actix_web::http::header::ContentDisposition {
        disposition: actix_web::http::header::DispositionType::Attachment,
        parameters: vec![actix_web::http::header::DispositionParam::Filename(
            file_name,
        )],
    };

    let named_file = NamedFile::open(&file_path)
        .map_err(|e| {
            tracing::error!("Failed to open file {:?}: {:?}", file_path, e);
            ApiError::internal("Failed to serve file")
        })?
        .set_content_type(content_type)
        .set_content_disposition(disposition)
        .use_etag(false)
        .use_last_modified(false);

    let mut response = named_file.into_response(&req);
    response.headers_mut().insert(
        actix_web::http::header::CACHE_CONTROL,
        actix_web::http::header::HeaderValue::from_static("no-store"),
    );
    Ok(response)
}

/// Serve a file's bytes inline for in-browser preview.
///
/// The same content as the download endpoint but with a `Content-Disposition` the browser will
/// render rather than save.
#[utoipa::path(
    get,
    path = "/api/v1/drive/files/{id}/preview",
    params(("id" = String, Path, description = "File ID")),
    responses(
        (status = 200, description = "File content served inline for in-browser preview"),
        (status = 404, description = "File not found"),
    ),
    security(("bearer_auth" = [])),
    tag = "storage"
)]
#[get("/files/{id}/preview")]
pub async fn preview_file(
    state: web::Data<StorageApiState>,
    user: AuthenticatedUser,
    path: web::Path<String>,
    req: HttpRequest,
) -> Result<HttpResponse, ApiError> {
    let file_id = path.into_inner();

    state
        .permissions_service
        .get_effective_role(&user.user_id, "file", &file_id)?
        .ok_or_else(|| ApiError::new(403, "FORBIDDEN", "Access denied"))?;

    let (file_path, mime_type, _) = state.storage_service.resolve_file_path_by_id(&file_id)?;

    let content_type: mime::Mime = mime_type.parse().unwrap_or(mime::APPLICATION_OCTET_STREAM);

    let disposition = actix_web::http::header::ContentDisposition {
        disposition: actix_web::http::header::DispositionType::Inline,
        parameters: vec![],
    };

    let named_file = NamedFile::open(&file_path)
        .map_err(|e| {
            tracing::error!("Failed to open file {:?}: {:?}", file_path, e);
            ApiError::internal("Failed to serve file")
        })?
        .set_content_type(content_type)
        .set_content_disposition(disposition)
        .use_etag(false)
        .use_last_modified(false);

    let mut response = named_file.into_response(&req);
    response.headers_mut().insert(
        actix_web::http::header::CACHE_CONTROL,
        actix_web::http::header::HeaderValue::from_static("no-store"),
    );
    Ok(response)
}

/// Serve a file's cover thumbnail.
///
/// The grid's picture, split out of the listing that used to carry it inline as base64 (issue
/// #175). Answered from the file store, and cached hard: the URL a listing hands out carries a
/// `v` taken from the file's `updatedAt`, so a replaced thumbnail arrives under a URL the browser
/// has never seen and the year-long `max-age` never serves a stale one.
///
/// A file with no thumbnail is a 404, not an empty 200 — the client draws its type icon instead.
///
/// A thumbnail sealed with the file's key starts with `NTH1` (`agent_docs/sealed-thumbnails.md`). The
/// caller's own sealed copy of that key comes with it, so a page of them needs no second request each.
#[utoipa::path(
    get,
    path = "/api/v1/drive/files/{id}/thumbnail",
    params(
        ("id" = String, Path, description = "File ID"),
        ("v" = Option<String>, Query, description = "Cache-busting token from `coverThumbnailUrl`; ignored by the server"),
    ),
    responses(
        (status = 200, description = "Thumbnail image, cacheable for a year", headers(
            ("x-file-key" = Option<String>, description = "Only with a sealed thumbnail: the file's key, sealed to the caller"),
            ("x-file-key-version" = Option<i32>, description = "Which of the caller's keys opens it"),
        )),
        (status = 403, description = "Access denied"),
        (status = 404, description = "File not found, or it has no thumbnail"),
    ),
    security(("bearer_auth" = [])),
    tag = "storage"
)]
#[get("/files/{id}/thumbnail")]
pub async fn get_file_thumbnail(
    state: web::Data<StorageApiState>,
    user: AuthenticatedUser,
    pool: web::Data<DbPool>,
    path: web::Path<String>,
    req: HttpRequest,
) -> Result<HttpResponse, ApiError> {
    let file_id = path.into_inner();

    state
        .permissions_service
        .get_effective_role(&user.user_id, "file", &file_id)?
        .ok_or_else(|| ApiError::new(403, "FORBIDDEN", "Access denied"))?;

    let (thumbnail_path, mime_type) = state
        .storage_service
        .resolve_thumbnail_by_id(&file_id)?
        .ok_or_else(|| ApiError::not_found("File has no thumbnail"))?;

    let content_type: mime::Mime = mime_type.parse().unwrap_or(mime::IMAGE_JPEG);

    let named_file = NamedFile::open(&thumbnail_path)
        .map_err(|e| {
            tracing::error!("Failed to open thumbnail {:?}: {:?}", thumbnail_path, e);
            ApiError::internal("Failed to serve thumbnail")
        })?
        .set_content_type(content_type)
        .set_content_disposition(actix_web::http::header::ContentDisposition {
            disposition: actix_web::http::header::DispositionType::Inline,
            parameters: vec![],
        });

    let mut response = named_file.into_response(&req);
    // `private` because a thumbnail is one user's picture and the URL carries
    // their token: it belongs in that browser's cache and in no shared one.
    response.headers_mut().insert(
        actix_web::http::header::CACHE_CONTROL,
        actix_web::http::header::HeaderValue::from_static("private, max-age=31536000, immutable"),
    );
    if mime_type == SEALED_THUMBNAIL {
        let key = EncryptionRepository::new(pool.get_ref().clone())
            .get_file_key(&file_id, &file_key_subject(&user.user_id))?;
        if let Some(key) = key {
            if let Ok(value) = HeaderValue::from_str(&key.encrypted_file_key) {
                response.headers_mut().insert(HeaderName::from_static("x-file-key"), value);
                response.headers_mut().insert(
                    HeaderName::from_static("x-file-key-version"),
                    HeaderValue::from(key.key_version),
                );
            }
        }
    }
    Ok(response)
}

/// What a thumbnail sealed with its file's key is stored and served as.
pub const SEALED_THUMBNAIL: &str = "application/vnd.neutrino.sealed-thumbnail";

/// The largest preview a client may store. A 512px JPEG of a document page is
/// tens of kilobytes; this leaves room for a busy PNG and refuses anything that
/// is plainly not a thumbnail.
pub const MAX_THUMBNAIL_BYTES: usize = 512 * 1024;

/// What a stored thumbnail may be, told from its first bytes rather than from a
/// header the client could get wrong: an image, or one sealed with the file's key.
fn sniff_thumbnail(bytes: &[u8]) -> Option<&'static str> {
    if bytes.starts_with(&[0xFF, 0xD8, 0xFF]) {
        Some("image/jpeg")
    } else if bytes.starts_with(b"\x89PNG\r\n\x1a\n") {
        Some("image/png")
    } else if bytes.len() >= 12 && &bytes[0..4] == b"RIFF" && &bytes[8..12] == b"WEBP" {
        Some("image/webp")
    } else if bytes.starts_with(b"NTH1") {
        Some(SEALED_THUMBNAIL)
    } else {
        None
    }
}

/// The caller's encrypted files whose thumbnail the server can still read.
///
/// For a client to seal, a few at a time: each one it seals drops off the list.
#[utoipa::path(
    get,
    path = "/api/v1/drive/readable-thumbnails",
    responses((status = 200, description = "Up to 50 file IDs, and none once all are sealed", body = ReadableThumbnailsResponse)),
    security(("bearer_auth" = [])),
    tag = "storage"
)]
#[get("/readable-thumbnails")]
pub async fn list_readable_thumbnails(
    state: web::Data<StorageApiState>,
    user: AuthenticatedUser,
) -> Result<web::Json<ReadableThumbnailsResponse>, ApiError> {
    let file_ids = state.storage_service.readable_thumbnails(&user.user_id)?;
    Ok(web::Json(ReadableThumbnailsResponse { file_ids }))
}

/// Which of these the caller has uploaded already.
///
/// The server can't compare encrypted files, so an app that backs up photos names where each came
/// from (`photo-sync:<the photo's ID on the device>`) and asks before uploading. It keeps the
/// Drive and Photos apps on one phone from both sending the same photo, and lets an app pick up
/// an upload that finished after it was closed.
#[utoipa::path(
    post,
    path = "/api/v1/drive/imported-files/find",
    request_body = FindImportsRequest,
    responses(
        (status = 200, description = "Those that were found", body = FindImportsResponse),
        (status = 400, description = "More than 500 sources"),
    ),
    security(("bearer_auth" = [])),
    tag = "storage"
)]
#[post("/imported-files/find")]
pub async fn find_imported_files(
    state: web::Data<StorageApiState>,
    user: AuthenticatedUser,
    body: web::Json<FindImportsRequest>,
) -> Result<web::Json<FindImportsResponse>, ApiError> {
    let files = state.storage_service.find_imports(&user.user_id, &body.import_sources)?;
    Ok(web::Json(FindImportsResponse { files }))
}

#[derive(serde::Deserialize)]
pub struct SetThumbnailQuery {
    #[serde(default)]
    same_picture: bool,
}

/// Replace a file's cover thumbnail.
///
/// The editors' half of the preview: a document's content is end-to-end encrypted, so the server
/// cannot draw one, and the client that holds the plaintext renders the first page and sends it
/// here — only when that page has changed, not on every autosave. The body is the image itself
/// (JPEG, PNG or WebP, told from its bytes), or that image sealed with the file's key. With
/// `same_picture`, which replaces a readable thumbnail with the same one sealed, the file doesn't count
/// as changed, and a thumbnail that is already sealed is left as it is: it may be a newer one.
#[utoipa::path(
    put,
    path = "/api/v1/drive/files/{id}/thumbnail",
    params(
        ("id" = String, Path, description = "File ID"),
        ("same_picture" = Option<bool>, Query, description = "Only the sealing is new: leave the file's modified time alone"),
    ),
    request_body(content = Vec<u8>, content_type = "image/jpeg", description = "The thumbnail image"),
    responses(
        (status = 200, description = "Thumbnail stored", body = CoverThumbnailResponse),
        (status = 400, description = "Empty, larger than 512 KB, or not a JPEG, PNG or WebP image"),
        (status = 403, description = "Edit access required"),
        (status = 404, description = "File not found"),
    ),
    security(("bearer_auth" = [])),
    tag = "storage"
)]
#[put("/files/{id}/thumbnail")]
pub async fn set_file_thumbnail(
    state: web::Data<StorageApiState>,
    user: AuthenticatedUser,
    path: web::Path<String>,
    query: web::Query<SetThumbnailQuery>,
    body: web::Bytes,
) -> Result<web::Json<CoverThumbnailResponse>, ApiError> {
    let file_id = path.into_inner();

    let role = state
        .permissions_service
        .get_effective_role(&user.user_id, "file", &file_id)?
        .ok_or_else(|| ApiError::new(403, "FORBIDDEN", "Access denied"))?;
    if role != "owner" && role != "editor" {
        return Err(ApiError::new(403, "FORBIDDEN", "Edit access required"));
    }

    let existing = state
        .storage_service
        .find_file_any_user(&file_id)?
        .ok_or_else(|| ApiError::not_found("File not found"))?;
    if existing.deleted_at.is_some() {
        return Err(ApiError::not_found("File is in trash"));
    }

    if body.is_empty() {
        return Err(ApiError::bad_request("No thumbnail provided"));
    }
    if body.len() > MAX_THUMBNAIL_BYTES {
        return Err(ApiError::bad_request("Thumbnail is larger than 512 KB"));
    }
    let mime_type = sniff_thumbnail(&body)
        .ok_or_else(|| ApiError::bad_request("Thumbnail must be a JPEG, PNG or WebP image"))?;

    if query.same_picture && existing.cover_thumbnail_mime_type.as_deref() == Some(SEALED_THUMBNAIL) {
        return Ok(web::Json(CoverThumbnailResponse {
            cover_thumbnail_url: cover_thumbnail_url(&file_id, existing.updated_at),
        }));
    }
    let cover_thumbnail_url = state
        .storage_service
        .set_cover_thumbnail(&file_id, &body, mime_type, query.same_picture)?;
    Ok(web::Json(CoverThumbnailResponse { cover_thumbnail_url }))
}

/// List the entries inside a stored ZIP archive.
///
/// Reads the archive's central directory without extracting it, so a client can show what is
/// inside before deciding to download. Paginated and sortable.
#[utoipa::path(
    get,
    path = "/api/v1/drive/files/{id}/zip-contents",
    params(
        ("id" = String, Path, description = "File ID (must be a ZIP archive)"),
        ("limit" = Option<i64>, Query, description = "Max results per page"),
        ("offset" = Option<i64>, Query, description = "Pagination offset"),
        ("orderBy" = Option<ZipEntryOrderField>, Query, description = "Sort field"),
        ("direction" = Option<String>, Query, description = "asc or desc"),
    ),
    responses(
        (status = 200, description = "ZIP archive entry listing", body = ZipContentsResponse),
        (status = 400, description = "File is not a valid ZIP archive"),
        (status = 404, description = "File not found"),
    ),
    security(("bearer_auth" = [])),
    tag = "storage"
)]
#[get("/files/{id}/zip-contents")]
pub async fn zip_contents(
    state: web::Data<StorageApiState>,
    user: AuthenticatedUser,
    path: web::Path<String>,
    query: web::Query<ListQueryParams<ZipEntryOrderField>>,
) -> Result<web::Json<ZipContentsResponse>, ApiError> {
    let file_id = path.into_inner();

    state
        .permissions_service
        .get_effective_role(&user.user_id, "file", &file_id)?
        .ok_or_else(|| ApiError::new(403, "FORBIDDEN", "Access denied"))?;

    let (file_path, _, _) = state.storage_service.resolve_file_path_by_id(&file_id)?;

    let entries = web::block(move || {
        let file = std::fs::File::open(&file_path).map_err(|e| {
            tracing::error!("Failed to open ZIP file {:?}: {:?}", file_path, e);
            ApiError::internal("Failed to open file")
        })?;
        let mut archive = zip::ZipArchive::new(file)
            .map_err(|_| ApiError::new(400, "INVALID_ZIP", "File is not a valid ZIP archive"))?;
        let entries = (0..archive.len())
            .map(|i| {
                archive.by_index(i).map(|entry| ZipEntry {
                    name: entry.name().to_string(),
                    size: entry.size(),
                    compressed_size: entry.compressed_size(),
                    is_dir: entry.is_dir(),
                })
            })
            .collect::<Result<Vec<_>, _>>()
            .map_err(|_| ApiError::internal("Failed to read ZIP entries"))?;
        Ok::<Vec<ZipEntry>, ApiError>(entries)
    })
    .await
    .map_err(|_| ApiError::internal("Failed to read ZIP archive"))??;

    let entries = apply_list_query(
        entries,
        &query,
        ZipEntryOrderField::Name,
        OrderDirection::Asc,
        |a, b, order_by| match order_by {
            ZipEntryOrderField::Name => a.name.cmp(&b.name),
            ZipEntryOrderField::Size => a.size.cmp(&b.size),
            ZipEntryOrderField::CompressedSize => a.compressed_size.cmp(&b.compressed_size),
            ZipEntryOrderField::IsDir => a.is_dir.cmp(&b.is_dir),
        },
    );

    Ok(web::Json(ZipContentsResponse { entries }))
}

/// Report the caller's storage usage and limit.
///
/// What the storage meter reads, and what an upload is checked against before it is accepted.
#[utoipa::path(
    get,
    path = "/api/v1/drive/quota",
    responses(
        (status = 200, description = "Current user quota usage", body = QuotaResponse),
    ),
    security(("bearer_auth" = [])),
    tag = "storage"
)]
#[get("/quota")]
pub async fn get_quota(
    state: web::Data<StorageApiState>,
    user: AuthenticatedUser,
) -> Result<web::Json<QuotaResponse>, ApiError> {
    let quota = state.storage_service.get_quota(&user.user_id)?;
    Ok(web::Json(quota))
}

/// Overwrite a file's content from the editor's autosave loop.
///
/// Optimistic concurrency: pass `expectedContentVersion` and the write is rejected with 409 if
/// the file moved on server-side, so a stale tab cannot clobber a newer save. A rename sent
/// alongside the body is applied only once the content lands.
///
/// Two optional text parts ride along for a write that changes what the file *is* (issue #317,
/// a Live Photo's HEIC still replaced by a JPEG frame): `mime_type`, the file's new type, and
/// `thumbnail_b64`, its new cover thumbnail in the same base64 form an upload sends. Both are
/// applied only once the content lands, like the rename. Callers that send neither are
/// unaffected.
#[utoipa::path(
    put,
    path = "/api/v1/drive/files/{id}/autosave",
    params(("id" = String, Path, description = "File ID"), ContentVersionQuery),
    responses(
        (status = 200, description = "File autosaved", body = FileMetadataResponse),
        (status = 403, description = "Edit access required"),
        (status = 404, description = "File not found"),
        (status = 409, description = "File changed on the server since expectedContentVersion"),
    ),
    security(("bearer_auth" = []), ("pat_auth" = ["drive:write"])),
    tag = "storage"
)]
#[put("/files/{id}/autosave")]
pub async fn autosave_file(
    state: web::Data<StorageApiState>,
    principal: Principal,
    pool: web::Data<DbPool>,
    path: web::Path<String>,
    version_check: web::Query<ContentVersionQuery>,
    mut payload: Multipart,
) -> Result<web::Json<FileMetadataResponse>, ApiError> {
    let file_id = path.into_inner();
    token_scope::ensure(&pool, &principal, Permission::DriveWrite, "file", &file_id)?;
    let user = principal.acting_user();

    let role = state
        .permissions_service
        .get_effective_role(&user.user_id, "file", &file_id)?
        .ok_or_else(|| ApiError::new(403, "FORBIDDEN", "Access denied"))?;
    if role != "owner" && role != "editor" {
        return Err(ApiError::new(403, "FORBIDDEN", "Edit access required"));
    }

    let existing = state
        .storage_service
        .find_file_any_user(&file_id)?
        .ok_or_else(|| ApiError::not_found("File not found"))?;
    if existing.deleted_at.is_some() {
        return Err(ApiError::not_found("File is in trash"));
    }

    // A rename arriving with the content write is applied only after the
    // content lands, so a rejected save (stale version, quota) can't leave the
    // file renamed to match a body that was never written.
    let mut new_title: Option<String> = None;
    let mut new_mime_type: Option<String> = None;
    let mut new_thumbnail_b64: Option<String> = None;
    let mut staged: Option<(TempUpload, i64)> = None;

    while let Some(field) = payload.next().await {
        let mut field = field.map_err(|e| {
            tracing::error!("Multipart error: {:?}", e);
            ApiError::bad_request("Invalid multipart data")
        })?;

        if field
            .content_disposition()
            .and_then(|cd| cd.get_filename())
            .is_none()
        {
            let part = field
                .content_disposition()
                .and_then(|cd| cd.get_name())
                .map(str::to_string)
                .unwrap_or_default();
            if !matches!(part.as_str(), "metadata" | "mime_type" | "thumbnail_b64") {
                continue;
            }
            let mut bytes = Vec::new();
            while let Some(chunk) = field.next().await {
                let data = chunk.map_err(|_| ApiError::bad_request("Upload interrupted"))?;
                bytes.extend_from_slice(&data);
                if bytes.len() > MAX_AUTOSAVE_TEXT_PART_BYTES {
                    return Err(ApiError::bad_request("Autosave text part is too large"));
                }
            }
            match part.as_str() {
                "metadata" => {
                    if let Ok(parsed) = serde_json::from_slice::<AutosaveMetadata>(&bytes) {
                        new_title = parsed
                            .title
                            .map(|t| t.trim().to_string())
                            .filter(|t| !t.is_empty());
                    }
                }
                "mime_type" => {
                    let value = String::from_utf8_lossy(&bytes).trim().to_string();
                    if !value.is_empty() {
                        new_mime_type = Some(validate_mime_type(&value)?);
                    }
                }
                _ => {
                    let value = String::from_utf8_lossy(&bytes).trim().to_string();
                    if !value.is_empty() {
                        new_thumbnail_b64 = Some(value);
                    }
                }
            }
            continue;
        }

        let temp_id = Uuid::new_v4().to_string();
        state
            .storage_service
            .store()
            .ensure_user_dir(&user.user_id)
            .map_err(ApiError::internal)?;

        let temp = state
            .storage_service
            .store()
            .temp_upload(&user.user_id, &temp_id);

        // Bounded by the configured ceiling but not by quota: a save from an
        // open editor is a write the user has already made, and failing it
        // over a full disk quota would lose their work rather than prevent it.
        // Quota is enforced where new bytes are claimed, on upload.
        let size = stream_field_to_file(
            &mut field,
            temp.path(),
            &UploadAllowance::unmetered(state.max_upload_bytes),
            "autosave",
        )
        .await?;

        // Don't commit yet — the `metadata` part carrying a rename may still
        // be ahead of us in the body, and clients append it after the file.
        // The guard rides along in `staged`, so abandoning the request between
        // here and the autosave below still cleans up.
        staged = Some((temp, size));
    }

    let (temp, size) =
        staged.ok_or_else(|| ApiError::bad_request("No file provided in multipart body"))?;

    let mut response = state
        .storage_service
        .autosave(&file_id, temp.path(), size, version_check.into_inner().into())?;
    temp.commit();

    if let Some(title) = new_title.filter(|t| *t != response.name) {
        // Scoped to the owner's id, not the caller's: an editor on a shared
        // file may rename it, and the `files` row is always keyed by owner.
        state
            .filesystem_repo
            .update_file(&file_id, &existing.user_id, Some(&title), None, None)
            .inspect_err(|e| {
                // The content is already committed and is what the client
                // cares about; report the save as successful rather than
                // failing a landed write over its label.
                tracing::error!("Autosave rename of {} failed: {:?}", file_id, e);
            })
            .ok();
        response.name = title;
    }

    if let Some(mime_type) = new_mime_type.filter(|m| *m != response.mime_type) {
        // Unlike the rename, a failure here is reported: a file whose bytes are
        // a JPEG but whose row still says HEIC opens wrong everywhere, and the
        // caller is about to tell the user the change worked.
        state.storage_service.set_mime_type(&file_id, &mime_type)?;
        response.mime_type = mime_type;
    }

    if let Some(b64) = new_thumbnail_b64 {
        // A thumbnail is a nicety, as on upload: the content has landed, so a
        // bad one is logged and dropped rather than failing the save.
        match BASE64.decode(b64.as_bytes()) {
            Ok(bytes) => match sniff_thumbnail(&bytes) {
                Some(mime) if bytes.len() <= MAX_THUMBNAIL_BYTES => {
                    match state.storage_service.set_cover_thumbnail(&file_id, &bytes, mime, false) {
                        Ok(url) => response.cover_thumbnail_url = Some(url),
                        Err(e) => tracing::warn!("autosave thumbnail for {} not stored: {:?}", file_id, e),
                    }
                }
                _ => tracing::warn!("discarding an autosave thumbnail for {} that is not a small image", file_id),
            },
            Err(e) => tracing::warn!("discarding malformed autosave thumbnail for {}: {:?}", file_id, e),
        }
    }

    Ok(web::Json(response))
}

/// The largest text part (`metadata`, `mime_type`, `thumbnail_b64`) an autosave accepts. A
/// base64 thumbnail of the 512 KB ceiling is about 700 KB.
const MAX_AUTOSAVE_TEXT_PART_BYTES: usize = 1024 * 1024;

/// A MIME type an autosave may set: `type/subtype`, short, printable, no parameters.
fn validate_mime_type(value: &str) -> Result<String, ApiError> {
    let ok = value.len() <= 127
        && value.split('/').count() == 2
        && value.split('/').all(|p| !p.is_empty())
        && value
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '/' | '-' | '+' | '.'));
    if ok {
        Ok(value.to_ascii_lowercase())
    } else {
        Err(ApiError::bad_request("mime_type must be a plain type/subtype"))
    }
}

/// Save the uploaded bytes as a named version in the file's history.
///
/// Snapshots the content under an optional label, leaving the live file as it is. Requires edit
/// access. Pass `expectedContentVersion` and a stale save is rejected with 409, as for autosave.
#[utoipa::path(
    post,
    path = "/api/v1/drive/files/{id}/versions",
    params(("id" = String, Path, description = "File ID"), ContentVersionQuery),
    responses(
        (status = 201, description = "Named version saved", body = FileVersionResponse),
        (status = 403, description = "Edit access required"),
        (status = 404, description = "File not found"),
        (status = 409, description = "File changed on the server since expectedContentVersion"),
    ),
    security(("bearer_auth" = [])),
    tag = "versioning"
)]
#[post("/files/{id}/versions")]
pub async fn save_version(
    state: web::Data<StorageApiState>,
    user: AuthenticatedUser,
    path: web::Path<String>,
    version_check: web::Query<ContentVersionQuery>,
    mut payload: Multipart,
) -> Result<web::Json<FileVersionResponse>, ApiError> {
    let file_id = path.into_inner();

    let role = state
        .permissions_service
        .get_effective_role(&user.user_id, "file", &file_id)?
        .ok_or_else(|| ApiError::new(403, "FORBIDDEN", "Access denied"))?;
    if role != "owner" && role != "editor" {
        return Err(ApiError::new(403, "FORBIDDEN", "Edit access required"));
    }

    let mut label: Option<String> = None;

    while let Some(field) = payload.next().await {
        let mut field = field.map_err(|e| {
            tracing::error!("Multipart error: {:?}", e);
            ApiError::bad_request("Invalid multipart data")
        })?;

        let field_name = field
            .content_disposition()
            .and_then(|cd| cd.get_name().map(|s| s.to_string()))
            .unwrap_or_default();

        // Non-file text field — read scalar value
        if field
            .content_disposition()
            .and_then(|cd| cd.get_filename())
            .is_none()
        {
            if field_name == "label" {
                let mut buf = Vec::new();
                while let Some(chunk) = field.next().await {
                    let data = chunk.map_err(|e| {
                        tracing::error!("Chunk read error: {:?}", e);
                        ApiError::bad_request("Upload interrupted")
                    })?;
                    buf.extend_from_slice(&data);
                }
                let value = String::from_utf8_lossy(&buf).trim().to_string();
                if !value.is_empty() {
                    label = Some(value);
                }
            }
            continue;
        }

        let temp_id = Uuid::new_v4().to_string();
        state
            .storage_service
            .store()
            .ensure_user_dir(&user.user_id)
            .map_err(ApiError::internal)?;

        let temp = state
            .storage_service
            .store()
            .temp_upload(&user.user_id, &temp_id);

        // Unmetered for the same reason autosave is: a named version is a
        // snapshot of content that already exists.
        let size = stream_field_to_file(
            &mut field,
            temp.path(),
            &UploadAllowance::unmetered(state.max_upload_bytes),
            "version save",
        )
        .await?;

        let response =
            state
                .storage_service
                .save_named_version(&file_id, temp.path(), size, label.as_deref(), version_check.into_inner().into())?;
        temp.commit();

        return Ok(web::Json(response));
    }

    Err(ApiError::bad_request("No file provided in multipart body"))
}

/// List a file's saved versions, paginated.
///
/// Backs the version-history panel; each entry carries its label, size and when it was saved.
#[utoipa::path(
    get,
    path = "/api/v1/drive/files/{id}/versions",
    params(
        ("id" = String, Path, description = "File ID"),
        ("limit" = Option<i64>, Query, description = "Max results per page"),
        ("offset" = Option<i64>, Query, description = "Pagination offset"),
        ("orderBy" = Option<VersionOrderField>, Query, description = "Sort field"),
        ("direction" = Option<String>, Query, description = "asc or desc"),
    ),
    responses(
        (status = 200, description = "Version history", body = ListVersionsResponse),
        (status = 404, description = "File not found"),
    ),
    security(("bearer_auth" = [])),
    tag = "versioning"
)]
#[get("/files/{id}/versions")]
pub async fn list_versions(
    state: web::Data<StorageApiState>,
    user: AuthenticatedUser,
    path: web::Path<String>,
    query: web::Query<ListQueryParams<VersionOrderField>>,
) -> Result<web::Json<ListVersionsResponse>, ApiError> {
    let file_id = path.into_inner();
    let response = state
        .storage_service
        .list_versions(&user.user_id, &file_id, &query)?;
    Ok(web::Json(response))
}

/// Fetch one saved version's metadata.
///
/// The metadata only — use the download endpoint for the version's bytes.
#[utoipa::path(
    get,
    path = "/api/v1/drive/files/{id}/versions/{vid}",
    params(
        ("id" = String, Path, description = "File ID"),
        ("vid" = String, Path, description = "Version ID"),
    ),
    responses(
        (status = 200, description = "Version metadata", body = FileVersionResponse),
        (status = 404, description = "File or version not found"),
    ),
    security(("bearer_auth" = [])),
    tag = "versioning"
)]
#[get("/files/{id}/versions/{vid}")]
pub async fn get_version(
    state: web::Data<StorageApiState>,
    user: AuthenticatedUser,
    path: web::Path<(String, String)>,
) -> Result<web::Json<FileVersionResponse>, ApiError> {
    let (file_id, version_id) = path.into_inner();
    let response = state
        .storage_service
        .get_version(&user.user_id, &file_id, &version_id)?;
    Ok(web::Json(response))
}

/// Rename a saved version.
///
/// Changes only the human-readable label; the snapshot's content is immutable.
#[utoipa::path(
    patch,
    path = "/api/v1/drive/files/{id}/versions/{vid}",
    params(
        ("id" = String, Path, description = "File ID"),
        ("vid" = String, Path, description = "Version ID"),
    ),
    request_body = UpdateVersionLabelRequest,
    responses(
        (status = 200, description = "Version label updated", body = FileVersionResponse),
        (status = 404, description = "File or version not found"),
    ),
    security(("bearer_auth" = [])),
    tag = "versioning"
)]
#[patch("/files/{id}/versions/{vid}")]
pub async fn update_version_label(
    state: web::Data<StorageApiState>,
    user: AuthenticatedUser,
    path: web::Path<(String, String)>,
    body: web::Json<UpdateVersionLabelRequest>,
) -> Result<web::Json<FileVersionResponse>, ApiError> {
    let (file_id, version_id) = path.into_inner();
    let response = state.storage_service.update_version_label(
        &user.user_id,
        &file_id,
        &version_id,
        body.into_inner().label,
    )?;
    Ok(web::Json(response))
}

/// Roll a file back to one of its saved versions.
///
/// Snapshots the current content as a new version first, then copies the chosen snapshot over
/// the live file — so a restore is itself undoable. The restored version stays in the history.
#[utoipa::path(
    post,
    path = "/api/v1/drive/files/{id}/versions/{vid}/restore",
    params(
        ("id" = String, Path, description = "File ID"),
        ("vid" = String, Path, description = "Version ID"),
    ),
    responses(
        (status = 200, description = "File restored to version", body = FileMetadataResponse),
        (status = 404, description = "File or version not found"),
    ),
    security(("bearer_auth" = [])),
    tag = "versioning"
)]
#[post("/files/{id}/versions/{vid}/restore")]
pub async fn restore_version(
    state: web::Data<StorageApiState>,
    user: AuthenticatedUser,
    path: web::Path<(String, String)>,
) -> Result<web::Json<FileMetadataResponse>, ApiError> {
    let (file_id, version_id) = path.into_inner();
    let response = state
        .storage_service
        .restore_version(&user.user_id, &file_id, &version_id)?;
    Ok(web::Json(response))
}

/// Download the bytes of one saved version.
///
/// Serves the snapshot rather than the live file, so an older revision can be exported without
/// disturbing the current one.
#[utoipa::path(
    get,
    path = "/api/v1/drive/files/{id}/versions/{vid}/download",
    params(
        ("id" = String, Path, description = "File ID"),
        ("vid" = String, Path, description = "Version ID"),
    ),
    responses(
        (status = 200, description = "Version content as file download"),
        (status = 404, description = "File or version not found"),
    ),
    security(("bearer_auth" = [])),
    tag = "versioning"
)]
#[get("/files/{id}/versions/{vid}/download")]
pub async fn download_version(
    state: web::Data<StorageApiState>,
    user: AuthenticatedUser,
    path: web::Path<(String, String)>,
    req: HttpRequest,
) -> Result<HttpResponse, ApiError> {
    let (file_id, version_id) = path.into_inner();
    let (file_path, mime_type, file_name) =
        state
            .storage_service
            .resolve_version_path(&user.user_id, &file_id, &version_id)?;

    let content_type: mime::Mime = mime_type.parse().unwrap_or(mime::APPLICATION_OCTET_STREAM);

    let disposition = actix_web::http::header::ContentDisposition {
        disposition: actix_web::http::header::DispositionType::Attachment,
        parameters: vec![actix_web::http::header::DispositionParam::Filename(
            file_name,
        )],
    };

    let named_file = NamedFile::open(&file_path)
        .map_err(|e| {
            tracing::error!("Failed to open version file {:?}: {:?}", file_path, e);
            ApiError::internal("Failed to serve version content")
        })?
        .set_content_type(content_type)
        .set_content_disposition(disposition)
        .use_etag(false)
        .use_last_modified(false);

    let mut response = named_file.into_response(&req);
    response.headers_mut().insert(
        actix_web::http::header::CACHE_CONTROL,
        actix_web::http::header::HeaderValue::from_static("no-store"),
    );
    Ok(response)
}

/// Delete a saved version from a file's history.
///
/// Removes that snapshot only; the live file and the remaining versions are untouched.
#[utoipa::path(
    delete,
    path = "/api/v1/drive/files/{id}/versions/{vid}",
    params(
        ("id" = String, Path, description = "File ID"),
        ("vid" = String, Path, description = "Version ID"),
    ),
    responses(
        (status = 204, description = "Version deleted"),
        (status = 404, description = "File or version not found"),
    ),
    security(("bearer_auth" = [])),
    tag = "versioning"
)]
#[delete("/files/{id}/versions/{vid}")]
pub async fn delete_version(
    state: web::Data<StorageApiState>,
    user: AuthenticatedUser,
    path: web::Path<(String, String)>,
) -> Result<HttpResponse, ApiError> {
    let (file_id, version_id) = path.into_inner();
    state
        .storage_service
        .delete_version(&user.user_id, &file_id, &version_id)?;
    Ok(HttpResponse::NoContent().finish())
}

pub fn configure(conf: &mut web::ServiceConfig) {
    conf.service(upload_file)
        .service(create_file_record)
        .service(set_import_metadata)
        .service(get_file_info)
        .service(list_files)
        .service(get_file_metadata)
        .service(preview_file)
        .service(get_file_thumbnail)
        .service(set_file_thumbnail)
        .service(list_readable_thumbnails)
        .service(find_imported_files)
        .service(zip_contents)
        .service(download_file)
        .service(get_quota)
        .service(autosave_file)
        .service(save_version)
        .service(list_versions)
        .service(get_version)
        .service(update_version_label)
        .service(restore_version)
        .service(download_version)
        .service(delete_version);
}

#[derive(OpenApi)]
#[openapi(
    paths(
        upload_file, create_file_record, set_import_metadata, get_file_info, list_files, get_file_metadata,
        preview_file, get_file_thumbnail, set_file_thumbnail, list_readable_thumbnails, find_imported_files, zip_contents, download_file, get_quota, autosave_file, save_version,
        list_versions, get_version, update_version_label, restore_version, download_version, delete_version,
    ),
    components(schemas(
        CoverThumbnailResponse,
        FindImportsRequest,
        FindImportsResponse,
        ImportedFile,
        FileMetadataResponse,
        FileOrderField,
        ListFilesResponse,
        QuotaResponse,
        ZipContentsResponse,
        ZipEntry,
        ZipEntryOrderField,
        FileVersionResponse,
        ListVersionsResponse,
        VersionOrderField,
        UpdateVersionLabelRequest,
        SaveVersionRequest,
        CreateFileRequest,
        ImportMetadataRequest,
        DocFileMetadataResponse,
    )),
    tags(
        (
            name = "storage",
            description = "The bytes behind a Drive file: multipart upload, download and inline preview, quota accounting, editor autosave, and conversion of an uploaded office file into a native Neutrino document. Content is encrypted client-side, so what these endpoints store and serve is ciphertext the server cannot read."
        ),
        (
            name = "versioning",
            description = "Point-in-time snapshots of a file's content. Versions are saved explicitly or captured automatically before a restore, can be labelled, downloaded and deleted independently of the live file, and restoring one snapshots the current content first so the restore is itself undoable."
        ),
    ),
    modifiers(&SecurityAddon)
)]
pub struct StorageApiDoc;

struct SecurityAddon;
impl utoipa::Modify for SecurityAddon {
    fn modify(&self, openapi: &mut utoipa::openapi::OpenApi) {
        if let Some(components) = openapi.components.as_mut() {
            components.add_security_scheme(
                "bearer_auth",
                utoipa::openapi::security::SecurityScheme::Http(
                    utoipa::openapi::security::HttpBuilder::new()
                        .scheme(utoipa::openapi::security::HttpAuthScheme::Bearer)
                        .bearer_format("JWT")
                        .build(),
                ),
            );
        }
    }
}

#[cfg(test)]
mod tests {
    use super::{sniff_thumbnail, validate_mime_type, SEALED_THUMBNAIL};

    #[test]
    fn an_autosave_mime_type_must_be_a_plain_type_and_subtype() {
        assert_eq!(validate_mime_type("image/jpeg").unwrap(), "image/jpeg");
        assert_eq!(validate_mime_type("Image/JPEG").unwrap(), "image/jpeg");
        assert_eq!(validate_mime_type("application/vnd.apple+xml").unwrap(), "application/vnd.apple+xml");
        for bad in ["jpeg", "image/", "/jpeg", "image/jpeg; charset=x", "a/b/c", "image/<script>"] {
            assert!(validate_mime_type(bad).is_err(), "{bad} must be refused");
        }
    }

    #[test]
    fn sniffs_the_image_types_a_thumbnail_may_be() {
        assert_eq!(sniff_thumbnail(&[0xFF, 0xD8, 0xFF, 0xE0, 0]), Some("image/jpeg"));
        assert_eq!(sniff_thumbnail(b"\x89PNG\r\n\x1a\n\0\0"), Some("image/png"));
        assert_eq!(sniff_thumbnail(b"RIFF\0\0\0\0WEBPVP8 "), Some("image/webp"));
        assert_eq!(sniff_thumbnail(b"NTH1sealed"), Some(SEALED_THUMBNAIL));
    }

    #[test]
    fn refuses_anything_else() {
        assert_eq!(sniff_thumbnail(b"<svg xmlns=\"http://www.w3.org/2000/svg\"/>"), None);
        assert_eq!(sniff_thumbnail(b"GIF89a"), None);
        assert_eq!(sniff_thumbnail(b""), None);
    }
}

/// The autosave route's optional `mime_type` and `thumbnail_b64` parts (issue #317), end to end
/// through the real multipart handler.
#[cfg(test)]
mod autosave_route_tests {
    use super::*;
    use crate::auth::{repository::AuthRepository, service::AuthService};
    use crate::drive::encryption::repository::EncryptionRepository;
    use crate::drive::feature_flags::gate::FeatureGate;
    use crate::drive::feature_flags::repository::FeatureFlagsRepository;
    use crate::drive::permissions::repository::PermissionsRepository;
    use crate::drive::storage::repository::{DbPool, StorageRepository};
    use crate::drive::storage::store::LocalFileStore;
    use crate::drive::storage::model::UploadExtras;
    use crate::drive::tags::{repository::TagsRepository, service::TagsService};
    use crate::drive::workspace::{repository::WorkspaceRepository, service::WorkspaceService};
    use crate::shared::TokenService;
    use actix_web::{test, App};
    use diesel::r2d2::{ConnectionManager, Pool};
    use diesel::SqliteConnection;
    use diesel_migrations::MigrationHarness;

    const BOUNDARY: &str = "X-AUTOSAVE-BOUNDARY";
    /// The smallest thing `sniff_thumbnail` accepts as a JPEG.
    const JPEG_THUMB: &[u8] = &[0xFF, 0xD8, 0xFF, 0xE0, 0, 0x10, b'J', b'F', b'I', b'F', 0, 1];

    fn test_pool() -> DbPool {
        use crate::MIGRATIONS;
        let manager = ConnectionManager::<SqliteConnection>::new(":memory:");
        let pool = Pool::builder().max_size(1).build(manager).expect("test pool");
        pool.get().expect("conn").run_pending_migrations(MIGRATIONS).expect("migrations");
        pool
    }

    struct Fixture {
        state: web::Data<StorageApiState>,
        tokens: Arc<TokenService>,
        repo: StorageRepository,
        pool: DbPool,
        base: std::path::PathBuf,
    }

    fn fixture() -> Fixture {
        let pool = test_pool();
        let base = std::env::temp_dir().join(format!("neutrino_autosave_route_{}", Uuid::new_v4()));
        let store = Arc::new(LocalFileStore::new(&base).expect("store"));
        let tokens = Arc::new(TokenService::new("test-secret".to_string()));
        let auth_service = Arc::new(AuthService::new(
            Arc::new(AuthRepository::new(pool.clone())),
            tokens.clone(),
            Arc::new(crate::auth::password_policy::PasswordPolicyRepository::new(pool.clone())),
        ));
        let permissions_service = Arc::new(PermissionsService::new(
            Arc::new(PermissionsRepository::new(pool.clone())),
            Arc::new(WorkspaceService::new(Arc::new(WorkspaceRepository::new(pool.clone())))),
            Arc::new(EncryptionRepository::new(pool.clone())),
            auth_service,
            FeatureGate::new(Arc::new(FeatureFlagsRepository::new(pool.clone()))),
        ));
        let storage_service = Arc::new(StorageService::new(
            Arc::new(StorageRepository::new(pool.clone())),
            store,
            permissions_service.clone(),
        ));
        let state = web::Data::new(StorageApiState {
            storage_service,
            permissions_service: permissions_service.clone(),
            tags_service: Arc::new(TagsService::new(
                Arc::new(TagsRepository::new(pool.clone())),
                permissions_service,
            )),
            filesystem_repo: Arc::new(FilesystemRepository::new(pool.clone())),
            max_upload_bytes: 10 * 1024 * 1024,
        });
        Fixture { state, tokens, repo: StorageRepository::new(pool.clone()), pool, base }
    }

    async fn upload_heic(f: &Fixture) -> FileMetadataResponse {
        let user = AuthenticatedUser {
            user_id: "user-1".into(),
            email: "user-1@example.com".into(),
            token: String::new(),
            is_admin: false,
        };
        let service = &f.state.storage_service;
        service.store().ensure_user_dir("user-1").expect("mkdir");
        let temp = service.store().temp_upload("user-1", &Uuid::new_v4().to_string());
        std::fs::write(temp.path(), b"heic bytes").expect("stage");
        let saved = service
            .finalize_upload(&user, temp.path(), "IMG_1234.HEIC", "image/heic", 10, None, None, UploadExtras::default())
            .await
            .expect("upload");
        temp.commit();
        saved
    }

    fn body(parts: &[(&str, &str)], file: &[u8]) -> Vec<u8> {
        let mut out = Vec::new();
        out.extend_from_slice(format!("--{BOUNDARY}\r\n").as_bytes());
        out.extend_from_slice(b"Content-Disposition: form-data; name=\"file\"; filename=\"blob\"\r\n");
        out.extend_from_slice(b"Content-Type: application/octet-stream\r\n\r\n");
        out.extend_from_slice(file);
        out.extend_from_slice(b"\r\n");
        for (name, value) in parts {
            out.extend_from_slice(format!("--{BOUNDARY}\r\n").as_bytes());
            out.extend_from_slice(format!("Content-Disposition: form-data; name=\"{name}\"\r\n\r\n").as_bytes());
            out.extend_from_slice(value.as_bytes());
            out.extend_from_slice(b"\r\n");
        }
        out.extend_from_slice(format!("--{BOUNDARY}--\r\n").as_bytes());
        out
    }

    async fn autosave(f: &Fixture, file_id: &str, parts: &[(&str, &str)]) -> actix_web::dev::ServiceResponse {
        let app = test::init_service(
            App::new()
                .app_data(f.state.clone())
                .app_data(web::Data::new(f.tokens.clone()))
                .app_data(web::Data::new(f.pool.clone()))
                .configure(configure),
        )
        .await;
        let token = f.tokens.generate_access_token("user-1", "user-1@example.com").expect("token");
        let req = test::TestRequest::put()
            .uri(&format!("/files/{file_id}/autosave"))
            .insert_header(("Authorization", format!("Bearer {token}")))
            .insert_header(("Content-Type", format!("multipart/form-data; boundary={BOUNDARY}")))
            .set_payload(body(parts, b"jpeg bytes"))
            .to_request();
        test::call_service(&app, req).await
    }

    #[actix_web::test]
    async fn a_named_version_from_a_stale_copy_is_rejected_and_changes_nothing() {
        let f = fixture();
        let file = upload_heic(&f).await;
        let app = test::init_service(
            App::new()
                .app_data(f.state.clone())
                .app_data(web::Data::new(f.tokens.clone()))
                .app_data(web::Data::new(f.pool.clone()))
                .configure(configure),
        )
        .await;
        let token = f.tokens.generate_access_token("user-1", "user-1@example.com").expect("token");
        let current = f.repo.find_file_by_id(&file.id).unwrap().unwrap().content_version;
        let save = |query: String| {
            test::TestRequest::post()
                .uri(&format!("/files/{}/versions{query}", file.id))
                .insert_header(("Authorization", format!("Bearer {token}")))
                .insert_header(("Content-Type", format!("multipart/form-data; boundary={BOUNDARY}")))
                .set_payload(body(&[], b"a version"))
                .to_request()
        };

        let stale = test::call_service(&app, save(format!("?expectedContentVersion={}", current - 1))).await;
        assert_eq!(stale.status(), 409);
        let refused: serde_json::Value = test::read_body_json(stale).await;
        assert!(refused.to_string().contains("CONTENT_VERSION_CONFLICT"), "{refused}");
        let row = f.repo.find_file_by_id(&file.id).unwrap().unwrap();
        assert_eq!(row.content_version, current);
        assert_eq!(f.repo.list_versions(&file.id).unwrap().iter().filter(|v| v.is_named).count(), 0);

        // The version it does name, and none at all, both save.
        for query in [format!("?expectedContentVersion={current}"), String::new()] {
            assert!(test::call_service(&app, save(query)).await.status().is_success());
        }
        assert_eq!(f.repo.find_file_by_id(&file.id).unwrap().unwrap().content_version, current + 2);
        let _ = std::fs::remove_dir_all(&f.base);
    }

    #[actix_web::test]
    async fn the_new_type_name_and_thumbnail_land_with_the_content() {
        let f = fixture();
        let file = upload_heic(&f).await;
        let thumb = BASE64.encode(JPEG_THUMB);

        let resp = autosave(
            &f,
            &file.id,
            &[("metadata", r#"{"title":"IMG_1234.JPG"}"#), ("mime_type", "image/jpeg"), ("thumbnail_b64", &thumb)],
        )
        .await;

        assert_eq!(resp.status(), 200);
        let saved: serde_json::Value = test::read_body_json(resp).await;
        assert_eq!(saved["name"], "IMG_1234.JPG");
        assert_eq!(saved["mimeType"], "image/jpeg");
        assert!(saved["coverThumbnailUrl"].as_str().is_some(), "the new thumbnail is reported");
        let row = f.repo.find_file_by_id(&file.id).unwrap().unwrap();
        assert_eq!(row.mime_type, "image/jpeg");
        assert_eq!(row.cover_thumbnail_mime_type.as_deref(), Some("image/jpeg"));
        let _ = std::fs::remove_dir_all(&f.base);
    }

    #[actix_web::test]
    async fn an_autosave_without_the_new_parts_leaves_the_type_alone() {
        let f = fixture();
        let file = upload_heic(&f).await;

        let resp = autosave(&f, &file.id, &[]).await;

        assert_eq!(resp.status(), 200);
        let row = f.repo.find_file_by_id(&file.id).unwrap().unwrap();
        assert_eq!(row.mime_type, "image/heic");
        let _ = std::fs::remove_dir_all(&f.base);
    }

    #[actix_web::test]
    async fn a_malformed_mime_type_is_refused_before_anything_is_written() {
        let f = fixture();
        let file = upload_heic(&f).await;
        let before = f.repo.find_file_by_id(&file.id).unwrap().unwrap();

        let resp = autosave(&f, &file.id, &[("mime_type", "not a type")]).await;

        assert_eq!(resp.status(), 400);
        let after = f.repo.find_file_by_id(&file.id).unwrap().unwrap();
        assert_eq!(after.content_version, before.content_version, "no content was written");
        assert_eq!(after.mime_type, "image/heic");
        let _ = std::fs::remove_dir_all(&f.base);
    }

    #[actix_web::test]
    async fn a_sealed_thumbnail_comes_with_the_readers_own_key() {
        let f = fixture();
        let file = upload_heic(&f).await;
        let keys = EncryptionRepository::new(f.pool.clone());
        for (user, key, key_version) in [("user-1", "sealed-to-1", 3), ("user-2", "sealed-to-2", 1)] {
            keys.upsert_file_key(crate::drive::encryption::model::NewFileKeyRef {
                id: user,
                file_id: &file.id,
                user_id: user,
                encrypted_file_key: key,
                key_version,
            })
            .unwrap();
        }
        let app = test::init_service(
            App::new()
                .app_data(f.state.clone())
                .app_data(web::Data::new(f.tokens.clone()))
                .app_data(web::Data::new(f.pool.clone()))
                .service(set_file_thumbnail)
                .service(get_file_thumbnail),
        )
        .await;
        let auth = ("Authorization", format!("Bearer {}", f.tokens.generate_access_token("user-1", "a@b.c").unwrap()));
        let uri = format!("/files/{}/thumbnail", file.id);
        let changed = || f.repo.find_file_by_id(&file.id).unwrap().unwrap().updated_at;
        let before = changed();

        for (query, body, key) in [
            ("", JPEG_THUMB, None),
            ("?same_picture=true", b"NTH1sealed".as_slice(), Some("sealed-to-1")),
        ] {
            let last = changed();
            assert_eq!(f.state.storage_service.readable_thumbnails("user-1").unwrap().len(), usize::from(!query.is_empty()));
            let put = test::TestRequest::put()
                .uri(&format!("{uri}{query}"))
                .insert_header(auth.clone())
                .set_payload(body.to_vec());
            assert_eq!(test::call_service(&app, put.to_request()).await.status(), 200);
            assert_eq!(changed() == last, !query.is_empty(), "only a new picture changes the file");
            let get = test::TestRequest::get().uri(&uri).insert_header(auth.clone());
            let answer = test::call_service(&app, get.to_request()).await;
            let header = |name: &str| answer.headers().get(name).map(|v| v.to_str().unwrap().to_string());
            assert_eq!(header("x-file-key").as_deref(), key);
            assert_eq!(header("x-file-key-version").as_deref(), key.map(|_| "3"));
            assert_eq!(test::read_body(answer).await, body);
        }
        assert!(changed() > before);
        assert!(f.state.storage_service.readable_thumbnails("user-1").unwrap().is_empty());

        // Someone sealing an older picture they had already read doesn't replace this one.
        let late = test::TestRequest::put()
            .uri(&format!("{uri}?same_picture=true"))
            .insert_header(auth.clone())
            .set_payload(b"NTH1older".as_slice());
        assert_eq!(test::call_service(&app, late.to_request()).await.status(), 200);
        let get = test::TestRequest::get().uri(&uri).insert_header(auth.clone());
        assert_eq!(test::call_and_read_body(&app, get.to_request()).await, b"NTH1sealed".as_slice());
        let _ = std::fs::remove_dir_all(&f.base);
    }

    #[actix_web::test]
    async fn a_thumbnail_that_is_not_an_image_is_dropped_but_the_save_lands() {
        let f = fixture();
        let file = upload_heic(&f).await;
        let not_an_image = BASE64.encode(b"<svg/>");

        let resp = autosave(&f, &file.id, &[("mime_type", "image/jpeg"), ("thumbnail_b64", &not_an_image)]).await;

        assert_eq!(resp.status(), 200);
        let row = f.repo.find_file_by_id(&file.id).unwrap().unwrap();
        assert_eq!(row.mime_type, "image/jpeg");
        assert_eq!(row.cover_thumbnail_mime_type, None);
        let _ = std::fs::remove_dir_all(&f.base);
    }
}
