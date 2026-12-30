//! Who may join a file's live-editing socket, and what they may do there.
//!
//! A live channel is governed by the same Drive rules as the file's body: owners and editors
//! write, everyone else who can open the file follows, and nobody else gets in. The question is
//! asked again while the socket is open, so unsharing a file closes its live channel too.

use actix_web::{web, HttpRequest, HttpResponse};
use actix_ws::{CloseCode, CloseReason};
use std::sync::Arc;
use std::time::{Duration, Instant};
use tracing::warn;

use crate::drive::permissions::service::PermissionsService;
use crate::drive::storage::service::StorageService;
use crate::shared::collab_protocol::{write_var_bytes, write_varint};
use crate::shared::{ApiError, TokenService};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Access {
    Read,
    Write,
}

/// Writing matches the autosave endpoint: owners and editors. Everyone else who can open the
/// file follows along read-only.
pub fn access_for_role(role: &str) -> Access {
    match role {
        "owner" | "editor" => Access::Write,
        _ => Access::Read,
    }
}

/// How often an open socket re-reads the caller's access.
const RECHECK: Duration = Duration::from_secs(60);
/// A write re-reads it too when the last check is older than this.
const WRITE_RECHECK: Duration = Duration::from_secs(5);
/// How long an open socket may go on its last answer while the question can't be answered (the
/// database is failing). The editors don't reconnect, so a passing error must not end a session.
const GRACE: Duration = Duration::from_secs(5 * 60);

/// Answers "may this user open this file, and may they change it?" from Drive's own rules.
pub struct FileAccess {
    permissions: Arc<PermissionsService>,
    storage: Arc<StorageService>,
    recheck: Duration,
    write_recheck: Duration,
}

impl FileAccess {
    pub fn new(permissions: Arc<PermissionsService>, storage: Arc<StorageService>) -> Self {
        FileAccess {
            permissions,
            storage,
            recheck: RECHECK,
            write_recheck: WRITE_RECHECK,
        }
    }

    /// Sockets that re-read access this often, for tests that can't wait a minute.
    #[cfg(test)]
    pub fn rechecking_every(mut self, every: Duration) -> Self {
        self.recheck = every;
        self.write_recheck = every;
        self
    }

    /// `Ok(None)` when the file does not exist, is in the trash, or the user has no access to it.
    /// `Err` when the question could not be answered: that is not a refusal, and the caller must
    /// not end anyone's access over it.
    pub fn check(&self, user_id: &str, file_id: &str) -> Result<Option<Access>, ApiError> {
        self.check_kind(user_id, file_id, |_| true)
    }

    /// `check`, with a file whose MIME type is not `allowed` treated as not there.
    pub fn check_kind(
        &self,
        user_id: &str,
        file_id: &str,
        allowed: impl Fn(&str) -> bool,
    ) -> Result<Option<Access>, ApiError> {
        let Some(file) = self.storage.find_file_any_user(file_id)? else {
            return Ok(None);
        };
        if file.deleted_at.is_some() || !allowed(&file.mime_type) {
            return Ok(None);
        }
        let role = self
            .permissions
            .get_effective_role(user_id, "file", file_id)?;
        Ok(role.as_deref().map(access_for_role))
    }
}

fn refuse(mut response: actix_web::HttpResponseBuilder, code: &str, message: &str) -> HttpResponse {
    response.json(serde_json::json!({"error": {"code": code, "message": message}}))
}

/// One open socket's standing with its file.
pub struct LiveAccess {
    checker: Arc<FileAccess>,
    user_id: String,
    file_id: String,
    access: Access,
    checked_at: Instant,
    ticks: tokio::time::Interval,
    told_read_only: bool,
}

impl LiveAccess {
    /// Let a handshake in, or answer it with the refusal. Authenticates from `?token=<jwt>`, since
    /// a browser cannot set headers on a WebSocket. "No such file" and "not yours" are one answer,
    /// as the file endpoints give.
    pub async fn open(
        req: &HttpRequest,
        file_id: &str,
        tokens: &TokenService,
        checker: &Arc<FileAccess>,
    ) -> Result<Self, HttpResponse> {
        let token = req
            .uri()
            .query()
            .and_then(|q| q.split('&').find_map(|kv| kv.strip_prefix("token=")));
        let Some(token) = token else {
            return Err(refuse(HttpResponse::Unauthorized(), "UNAUTHORIZED", "Token required"));
        };
        let Ok(claims) = tokens.validate_access_token(token) else {
            return Err(refuse(HttpResponse::Unauthorized(), "UNAUTHORIZED", "Invalid token"));
        };

        let access = match ask(checker, &claims.sub, file_id).await {
            Ok(Some(access)) => access,
            Ok(None) => {
                return Err(refuse(HttpResponse::NotFound(), "NOT_FOUND", "File not found"));
            }
            Err(e) => {
                warn!("live access check failed for {}: {}", file_id, e);
                return Err(refuse(
                    HttpResponse::ServiceUnavailable(),
                    "UNAVAILABLE",
                    "Try again shortly",
                ));
            }
        };
        let mut ticks = tokio::time::interval_at(
            tokio::time::Instant::now() + checker.recheck,
            checker.recheck,
        );
        ticks.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        Ok(LiveAccess {
            checker: checker.clone(),
            user_id: claims.sub,
            file_id: file_id.to_string(),
            access,
            checked_at: Instant::now(),
            ticks,
            told_read_only: false,
        })
    }

    /// The file's version now. `Err` is the refusal to answer the handshake with.
    pub async fn file_version(&self) -> Result<i32, HttpResponse> {
        let (checker, file_id) = (self.checker.clone(), self.file_id.clone());
        match web::block(move || checker.storage.find_file_any_user(&file_id)).await {
            Ok(Ok(Some(file))) => Ok(file.content_version),
            Ok(Ok(None)) => Err(refuse(
                HttpResponse::NotFound(),
                "NOT_FOUND",
                "File not found",
            )),
            Ok(Err(_)) | Err(_) => Err(refuse(
                HttpResponse::ServiceUnavailable(),
                "UNAVAILABLE",
                "Try again shortly",
            )),
        }
    }

    /// Resolves when access is due another look; follow it with `recheck`.
    pub async fn due(&mut self) {
        self.ticks.tick().await;
    }

    /// Read access again. `Err` is the reason to close the socket with.
    pub async fn recheck(&mut self) -> Result<(), CloseReason> {
        match ask(&self.checker, &self.user_id, &self.file_id).await {
            Ok(Some(access)) => {
                self.access = access;
                self.checked_at = Instant::now();
                Ok(())
            }
            Ok(None) => Err(CloseReason {
                code: CloseCode::Policy,
                description: Some("Access to this file has ended".into()),
            }),
            Err(e) => {
                warn!("live access recheck failed for {}: {}", self.file_id, e);
                if self.checked_at.elapsed() < GRACE {
                    return Ok(());
                }
                Err(CloseReason {
                    code: CloseCode::Error,
                    description: Some("Try again shortly".into()),
                })
            }
        }
    }

    /// Whether a change this socket sent may be passed on.
    pub async fn may_write(&mut self) -> Result<bool, CloseReason> {
        if self.checked_at.elapsed() >= self.checker.write_recheck {
            self.recheck().await?;
        }
        Ok(self.access == Access::Write)
    }

    /// The message telling the client it may only follow, the first time that is so. It is
    /// y-protocols' `permissionDenied`: the editor stops offering edits that would go nowhere.
    pub fn read_only_notice(&mut self) -> Option<Vec<u8>> {
        if self.access == Access::Write || self.told_read_only {
            return None;
        }
        self.told_read_only = true;
        let mut buf = Vec::new();
        write_varint(&mut buf, 2); // messageAuth
        write_varint(&mut buf, 0); // permissionDenied
        write_var_bytes(&mut buf, b"read-only");
        Some(buf)
    }
}

/// `FileAccess::check` on the blocking pool: Diesel and SQLite are synchronous.
async fn ask(
    checker: &Arc<FileAccess>,
    user_id: &str,
    file_id: &str,
) -> Result<Option<Access>, String> {
    let checker = checker.clone();
    let (user_id, file_id) = (user_id.to_string(), file_id.to_string());
    match web::block(move || checker.check(&user_id, &file_id)).await {
        Ok(answer) => answer.map_err(|e| format!("{e:?}")),
        Err(e) => Err(e.to_string()),
    }
}

#[cfg(test)]
#[path = "live_access_tests.rs"]
mod tests;
