//! The locked folder: photos that appear nowhere else until its PIN is given.
//!
//! Every listing leaves locked photos out, whoever asks. `GET /photos/locked` is the one that
//! shows them, and it wants an unlock token. See `agent_docs/locked-photos.md`.

use crate::auth::attempts::AttemptLimiter;
use crate::shared::ApiError;
use actix_web::{dev::Payload, FromRequest, HttpRequest};
use argon2::password_hash::{rand_core::OsRng, PasswordHash, PasswordHasher, PasswordVerifier, SaltString};
use argon2::Argon2;
use diesel::expression::SqlLiteral;
use diesel::sql_types::Bool;
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::sync::Mutex;
use std::time::{Duration, Instant};
use uuid::Uuid;

/// How long the folder stays open once unlocked.
pub const UNLOCKED_FOR: Duration = Duration::from_secs(60 * 60);

/// Keeps a query on `files` to those that aren't a locked photo, nor the clip of a locked Live
/// Photo. Only the owner's own mark counts: someone a file is shared with can't hide it from them.
pub fn file_is_not_locked() -> SqlLiteral<Bool> {
    diesel::dsl::sql(&format!("files.id NOT IN ({LOCKED_FILES})"))
}

/// The opposite of [`file_is_not_locked`].
pub fn file_is_locked() -> SqlLiteral<Bool> {
    diesel::dsl::sql(&format!("files.id IN ({LOCKED_FILES})"))
}

// `coalesce`, because one NULL would make every `NOT IN` unknown and empty the listing.
const LOCKED_FILES: &str = "\
    SELECT locked.file_id FROM photos locked JOIN files owned \
        ON owned.id = locked.file_id AND owned.user_id = locked.user_id \
        WHERE locked.is_locked <> 0 \
    UNION ALL \
    SELECT coalesce(CASE WHEN json_valid(clip_of.metadata) \
        THEN json_extract(clip_of.metadata, '$.device.liveVideoFileID') END, '') \
        FROM photos clip_of JOIN files still \
        ON still.id = clip_of.file_id AND still.user_id = clip_of.user_id \
        WHERE clip_of.is_locked <> 0";

/// The unlock token sent with a request, if any, in `X-Photos-Unlock`. A header, because addresses
/// end up in logs.
#[derive(Debug, Default)]
pub struct UnlockToken(pub Option<String>);

pub const UNLOCK_HEADER: &str = "X-Photos-Unlock";

impl FromRequest for UnlockToken {
    type Error = ApiError;
    type Future = std::future::Ready<Result<Self, ApiError>>;

    fn from_request(req: &HttpRequest, _: &mut Payload) -> Self::Future {
        let token = req.headers().get(UNLOCK_HEADER).and_then(|v| v.to_str().ok());
        std::future::ready(Ok(UnlockToken(token.map(str::to_owned))))
    }
}

/// Who has their folder open, and guesses at the PIN. In memory: a restart closes every folder.
#[derive(Default)]
pub struct Unlocks {
    open: Mutex<HashMap<String, (String, Instant)>>,
    attempts: AttemptLimiter,
}

impl Unlocks {
    fn open(&self) -> std::sync::MutexGuard<'_, HashMap<String, (String, Instant)>> {
        self.open.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// Check a PIN against its stored hash, making repeated wrong ones wait.
    pub fn check_pin(&self, user_id: &str, pin: &str, stored: &str) -> Result<(), ApiError> {
        let attempt = self.attempts.begin(user_id, Some(user_id), || false)?;
        if !pin_matches(pin, stored) {
            return Err(ApiError::new(403, "INVALID_PIN", "Incorrect PIN"));
        }
        attempt.succeeded();
        Ok(())
    }

    pub fn issue(&self, user_id: &str) -> String {
        let token = Uuid::new_v4().to_string();
        let mut open = self.open();
        open.retain(|_, (_, until)| *until > Instant::now());
        open.insert(token.clone(), (user_id.to_string(), Instant::now() + UNLOCKED_FOR));
        token
    }

    pub fn is_open(&self, user_id: &str, token: &UnlockToken) -> bool {
        let Some(token) = &token.0 else { return false };
        self.open()
            .get(token)
            .is_some_and(|(owner, until)| owner == user_id && *until > Instant::now())
    }

    pub fn require(&self, user_id: &str, token: &UnlockToken) -> Result<(), ApiError> {
        if self.is_open(user_id, token) {
            return Ok(());
        }
        Err(ApiError::new(
            403,
            "PHOTOS_LOCKED",
            "Enter your PIN to open the locked folder",
        ))
    }

    /// Close the folder everywhere it is open for this account.
    pub fn close(&self, user_id: &str) {
        self.open().retain(|_, (owner, _)| owner != user_id);
    }
}

pub fn hash_pin(pin: &str) -> Result<String, ApiError> {
    Argon2::default()
        .hash_password(pin.as_bytes(), &SaltString::generate(&mut OsRng))
        .map(|h| h.to_string())
        .map_err(|_| ApiError::internal("Could not store the PIN"))
}

fn pin_matches(pin: &str, stored: &str) -> bool {
    match PasswordHash::new(stored) {
        Ok(hash) => Argon2::default().verify_password(pin.as_bytes(), &hash).is_ok(),
        // PINs set before they were salted.
        Err(_) => format!("{:x}", Sha256::digest(pin.as_bytes())) == stored,
    }
}
