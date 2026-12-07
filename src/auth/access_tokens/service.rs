//! Personal access tokens: create, list, revoke, and the check every token request goes through.
//! Design: `agent_docs/personal-access-tokens.md`.
//!
//! Unlike app passwords there is no verified-credential cache: the secret is 256-bit random, so
//! one SHA-256 and a row lookup by the id embedded in the token is the whole check, and revoking
//! takes effect on the next request with nothing to clear.

use std::collections::HashMap;
use std::sync::Mutex;
use std::time::{Duration, Instant};

use base64::engine::general_purpose::{URL_SAFE, URL_SAFE_NO_PAD};
use base64::Engine;
use chrono::{NaiveDateTime, Utc};
use diesel::prelude::*;
use uuid::Uuid;

use super::dto::{
    AccessTokenResponse, AuditEventResponse, CreateAccessTokenRequest, CreatedAccessTokenResponse,
    ListAuditEventsResponse,
};
use super::principal::{key_subject, TokenPrincipal};
use super::scopes::{Permission, Resources, Scope, ScopeSet};
use super::token;
use crate::schema::{audit_events, calendars, file_key_refs, folders, personal_access_tokens, task_lists, users};
use crate::shared::{ApiError, AuthenticatedUser, DbPool};

const MAX_NAME_LEN: usize = 100;
const MAX_SCOPES: usize = 50;
const MAX_RESOURCES: usize = 200;
const MAX_EXPIRY_DAYS: u32 = 3650;
const TOUCH_EVERY: Duration = Duration::from_secs(60);
const ACTIVITY_PAGE: i64 = 50;
/// Token buckets and touch times kept in memory before idle ones are swept out.
const MAX_TRACKED: usize = 10_000;
pub const DEFAULT_RATE_PER_MINUTE: u32 = 600;

#[allow(dead_code)]
#[derive(Debug, Clone, Queryable, Selectable)]
#[diesel(table_name = crate::schema::personal_access_tokens)]
#[diesel(check_for_backend(diesel::sqlite::Sqlite))]
pub struct AccessTokenRecord {
    pub id: String,
    pub user_id: String,
    pub name: String,
    pub token_prefix: String,
    pub token_hash: String,
    pub scopes: String,
    pub agent_public_key: Option<String>,
    pub expires_at: Option<NaiveDateTime>,
    pub last_used_at: Option<NaiveDateTime>,
    pub last_used_ip: Option<String>,
    pub created_at: NaiveDateTime,
    pub revoked_at: Option<NaiveDateTime>,
}

impl AccessTokenRecord {
    pub fn is_live(&self, now: NaiveDateTime) -> bool {
        self.revoked_at.is_none() && self.expires_at.map_or(true, |at| at > now)
    }
}

#[derive(Insertable)]
#[diesel(table_name = crate::schema::personal_access_tokens)]
struct NewAccessToken {
    id: String,
    user_id: String,
    name: String,
    token_prefix: String,
    token_hash: String,
    scopes: String,
    agent_public_key: Option<String>,
    expires_at: Option<NaiveDateTime>,
    created_at: NaiveDateTime,
}

/// One row for the audit log.
pub struct AuditEvent {
    pub user_id: String,
    pub actor_type: &'static str,
    pub actor_id: String,
    pub action: String,
    pub resource_type: Option<String>,
    pub resource_id: Option<String>,
    pub status: i32,
    pub ip: Option<String>,
}

pub struct AccessTokensService {
    pool: DbPool,
    rate_per_minute: u32,
    /// Per token: tokens left in the bucket, and when it was last topped up.
    buckets: Mutex<HashMap<String, (f64, Instant)>>,
    /// Per token: when `last_used_at` was last written.
    touched: Mutex<HashMap<String, Instant>>,
}

impl AccessTokensService {
    pub fn new(pool: DbPool, rate_per_minute: u32) -> Self {
        AccessTokensService {
            pool,
            rate_per_minute: rate_per_minute.max(1),
            buckets: Mutex::new(HashMap::new()),
            touched: Mutex::new(HashMap::new()),
        }
    }

    pub fn from_env(pool: DbPool) -> Self {
        let rate = std::env::var("PAT_RATE_LIMIT_PER_MINUTE")
            .ok()
            .and_then(|v| v.trim().parse().ok())
            .unwrap_or(DEFAULT_RATE_PER_MINUTE);
        Self::new(pool, rate)
    }

    fn conn(
        &self,
    ) -> Result<diesel::r2d2::PooledConnection<diesel::r2d2::ConnectionManager<SqliteConnection>>, ApiError>
    {
        self.pool.get().map_err(|e| {
            tracing::error!("DB pool error: {:?}", e);
            ApiError::internal("Database error")
        })
    }

    // ── Managing tokens (the account holder, signed in) ─────────────────────────

    pub fn list(&self, user: &AuthenticatedUser) -> Result<Vec<AccessTokenResponse>, ApiError> {
        let mut conn = self.conn()?;
        let rows = personal_access_tokens::table
            .filter(personal_access_tokens::user_id.eq(&user.user_id))
            .filter(personal_access_tokens::revoked_at.is_null())
            .order(personal_access_tokens::created_at.desc())
            .select(AccessTokenRecord::as_select())
            .load(&mut conn)
            .map_err(db_error)?;
        let now = Utc::now().naive_utc();
        Ok(rows.into_iter().map(|r| to_response(r, now)).collect())
    }

    /// One of the caller's live (unrevoked) tokens, or `404`.
    pub fn find_own(&self, user_id: &str, id: &str) -> Result<AccessTokenRecord, ApiError> {
        let mut conn = self.conn()?;
        personal_access_tokens::table
            .filter(personal_access_tokens::id.eq(id))
            .filter(personal_access_tokens::user_id.eq(user_id))
            .filter(personal_access_tokens::revoked_at.is_null())
            .select(AccessTokenRecord::as_select())
            .first(&mut conn)
            .optional()
            .map_err(db_error)?
            .ok_or_else(|| ApiError::not_found("Access token not found"))
    }

    /// Makes a token and returns it in the clear, the only time it is ever available.
    pub fn create(
        &self,
        user: &AuthenticatedUser,
        req: CreateAccessTokenRequest,
    ) -> Result<CreatedAccessTokenResponse, ApiError> {
        let name = req.name.trim().to_string();
        if name.is_empty() {
            return Err(ApiError::bad_request("Give the token a name"));
        }
        if name.chars().count() > MAX_NAME_LEN {
            return Err(ApiError::bad_request("That name is too long"));
        }
        let mut conn = self.conn()?;
        let scopes = validate_scopes(&mut conn, &user.user_id, req.scopes)?;
        let agent_public_key = match req.agent_public_key.as_deref().map(str::trim) {
            Some(k) if !k.is_empty() => Some(validate_public_key(k)?),
            _ => None,
        };
        if scopes.needs_agent_key() && agent_public_key.is_none() {
            return Err(ApiError::bad_request(
                "Reading or writing Drive files needs the agent's public key",
            ));
        }
        let expires_at = match req.expires_in_days {
            None => None,
            Some(0) => return Err(ApiError::bad_request("A token must last at least a day")),
            Some(d) if d > MAX_EXPIRY_DAYS => {
                return Err(ApiError::bad_request("A token can last at most ten years"))
            }
            Some(d) => Some((Utc::now() + chrono::Duration::days(d as i64)).naive_utc()),
        };

        let id = Uuid::new_v4();
        let (secret, hash) = token::mint(id);
        let record = NewAccessToken {
            id: id.to_string(),
            user_id: user.user_id.clone(),
            name,
            token_prefix: secret[..token::DISPLAY_PREFIX_LEN].to_string(),
            token_hash: hash,
            scopes: scopes.to_json(),
            agent_public_key,
            expires_at,
            created_at: Utc::now().naive_utc(),
        };
        diesel::insert_into(personal_access_tokens::table)
            .values(&record)
            .execute(&mut conn)
            .map_err(db_error)?;
        let saved = personal_access_tokens::table
            .filter(personal_access_tokens::id.eq(&record.id))
            .select(AccessTokenRecord::as_select())
            .first(&mut conn)
            .map_err(db_error)?;
        Ok(CreatedAccessTokenResponse {
            access_token: to_response(saved, Utc::now().naive_utc()),
            token: secret,
        })
    }

    /// Revokes one token: it stops working at once, and the file keys sealed to its agent key
    /// are deleted.
    pub fn revoke(&self, user: &AuthenticatedUser, id: &str) -> Result<(), ApiError> {
        let mut conn = self.conn()?;
        let n = diesel::update(
            personal_access_tokens::table
                .filter(personal_access_tokens::id.eq(id))
                .filter(personal_access_tokens::user_id.eq(&user.user_id))
                .filter(personal_access_tokens::revoked_at.is_null()),
        )
        .set(personal_access_tokens::revoked_at.eq(Some(Utc::now().naive_utc())))
        .execute(&mut conn)
        .map_err(db_error)?;
        if n == 0 {
            return Err(ApiError::not_found("Access token not found"));
        }
        delete_key_refs(&mut conn, &[id.to_string()])?;
        self.forget(&[id.to_string()]);
        Ok(())
    }

    /// Revokes every token the user has: "Sign out everywhere".
    pub fn revoke_all(&self, user_id: &str) -> Result<(), ApiError> {
        let mut conn = self.conn()?;
        let ids: Vec<String> = personal_access_tokens::table
            .filter(personal_access_tokens::user_id.eq(user_id))
            .filter(personal_access_tokens::revoked_at.is_null())
            .select(personal_access_tokens::id)
            .load(&mut conn)
            .map_err(db_error)?;
        if ids.is_empty() {
            return Ok(());
        }
        diesel::update(personal_access_tokens::table.filter(personal_access_tokens::id.eq_any(&ids)))
            .set(personal_access_tokens::revoked_at.eq(Some(Utc::now().naive_utc())))
            .execute(&mut conn)
            .map_err(db_error)?;
        delete_key_refs(&mut conn, &ids)?;
        self.forget(&ids);
        Ok(())
    }

    /// A page of what one of the caller's tokens did, newest first.
    pub fn activity(
        &self,
        user: &AuthenticatedUser,
        id: &str,
        before: Option<&str>,
    ) -> Result<ListAuditEventsResponse, ApiError> {
        // Activity stays readable for a revoked token, so it isn't `find_own`.
        let mut conn = self.conn()?;
        let owned: i64 = personal_access_tokens::table
            .filter(personal_access_tokens::id.eq(id))
            .filter(personal_access_tokens::user_id.eq(&user.user_id))
            .count()
            .get_result(&mut conn)
            .map_err(db_error)?;
        if owned == 0 {
            return Err(ApiError::not_found("Access token not found"));
        }
        let mut query = audit_events::table
            .filter(audit_events::actor_type.eq("pat"))
            .filter(audit_events::actor_id.eq(id))
            .filter(audit_events::user_id.eq(&user.user_id))
            .into_boxed();
        if let Some(before) = before {
            let anchor: Option<(NaiveDateTime, String)> = audit_events::table
                .filter(audit_events::id.eq(before))
                .filter(audit_events::actor_id.eq(id))
                .select((audit_events::created_at, audit_events::id))
                .first(&mut conn)
                .optional()
                .map_err(db_error)?;
            if let Some((at, anchor_id)) = anchor {
                query = query.filter(
                    audit_events::created_at
                        .lt(at)
                        .or(audit_events::created_at.eq(at).and(audit_events::id.lt(anchor_id))),
                );
            }
        }
        let rows: Vec<(String, String, Option<String>, Option<String>, i32, Option<String>, NaiveDateTime)> = query
            .order((audit_events::created_at.desc(), audit_events::id.desc()))
            .limit(ACTIVITY_PAGE + 1)
            .select((
                audit_events::id,
                audit_events::action,
                audit_events::resource_type,
                audit_events::resource_id,
                audit_events::status,
                audit_events::ip,
                audit_events::created_at,
            ))
            .load(&mut conn)
            .map_err(db_error)?;
        let has_more = rows.len() as i64 > ACTIVITY_PAGE;
        let events: Vec<AuditEventResponse> = rows
            .into_iter()
            .take(ACTIVITY_PAGE as usize)
            .map(|(id, action, resource_type, resource_id, status, ip, at)| AuditEventResponse {
                id,
                action,
                resource_type,
                resource_id,
                status,
                ip,
                created_at: iso(at),
            })
            .collect();
        let next_before = if has_more { events.last().map(|e| e.id.clone()) } else { None };
        Ok(ListAuditEventsResponse { events, next_before })
    }

    // ── Authenticating a request ─────────────────────────────────────────────────

    /// Checks a token presented as a bearer token. `ip` is the caller's address, recorded as
    /// last used. `401 PAT_INVALID` for anything that isn't a live token of a live account,
    /// `429 PAT_RATE_LIMITED` past the per-token rate.
    pub fn authenticate(&self, presented: &str, ip: &str) -> Result<TokenPrincipal, ApiError> {
        let invalid = || ApiError::new(401, "PAT_INVALID", "Invalid, expired or revoked access token");
        let id = token::parse_id(presented).ok_or_else(invalid)?.to_string();
        let mut conn = self.conn()?;
        let found: Option<(AccessTokenRecord, String)> = personal_access_tokens::table
            .inner_join(users::table)
            .filter(personal_access_tokens::id.eq(&id))
            .filter(users::deleted_at.is_null())
            .filter(users::disabled_at.is_null())
            .filter(users::locked_out_at.is_null())
            .select((AccessTokenRecord::as_select(), users::email))
            .first(&mut conn)
            .optional()
            .map_err(db_error)?;
        let Some((record, email)) = found else {
            return Err(invalid());
        };
        if !token::hashes_match(&token::hash(presented), &record.token_hash)
            || !record.is_live(Utc::now().naive_utc())
        {
            return Err(invalid());
        }
        let scopes = ScopeSet::from_json(&record.scopes).map_err(|e| {
            tracing::error!("Access token {} has unreadable scopes: {:?}", record.id, e);
            invalid()
        })?;
        self.take_from_bucket(&record.id)?;
        self.touch(&mut conn, &record.id, ip);
        Ok(TokenPrincipal {
            token_id: record.id,
            user_id: record.user_id,
            email,
            name: record.name,
            scopes,
            agent_public_key: record.agent_public_key,
            audit: None,
        })
    }

    /// Checks a token presented as an HTTP Basic password (CalDAV): the user name must be the
    /// owner's email.
    pub fn authenticate_basic(&self, email: &str, presented: &str, ip: &str) -> Result<TokenPrincipal, ApiError> {
        let principal = self.authenticate(presented, ip)?;
        if !principal.email.trim().eq_ignore_ascii_case(email.trim()) {
            return Err(ApiError::new(401, "PAT_INVALID", "Invalid, expired or revoked access token"));
        }
        Ok(principal)
    }

    /// Live tokens of `owner_id` whose `wanted` scope names one of `folder_ids`, with their
    /// agent keys: who a new file in those folders must also be sealed to.
    pub fn agents_covering(
        &self,
        owner_id: &str,
        folder_ids: &[String],
        wanted: Permission,
    ) -> Result<Vec<(String, String, String)>, ApiError> {
        let mut conn = self.conn()?;
        let rows = personal_access_tokens::table
            .filter(personal_access_tokens::user_id.eq(owner_id))
            .filter(personal_access_tokens::revoked_at.is_null())
            .filter(personal_access_tokens::agent_public_key.is_not_null())
            .select(AccessTokenRecord::as_select())
            .load(&mut conn)
            .map_err(db_error)?;
        let now = Utc::now().naive_utc();
        let mut out = Vec::new();
        for r in rows.into_iter().filter(|r| r.is_live(now)) {
            let Ok(scopes) = ScopeSet::from_json(&r.scopes) else { continue };
            let roots = scopes.drive_roots(wanted);
            if let Some(root) = folder_ids.iter().find(|f| roots.contains(f)) {
                out.push((r.id.clone(), r.agent_public_key.clone().unwrap_or_default(), root.clone()));
            }
        }
        Ok(out)
    }

    pub fn record_audit(&self, event: AuditEvent) {
        let Ok(mut conn) = self.conn() else { return };
        let result = diesel::insert_into(audit_events::table)
            .values((
                audit_events::id.eq(Uuid::new_v4().to_string()),
                audit_events::user_id.eq(&event.user_id),
                audit_events::actor_type.eq(event.actor_type),
                audit_events::actor_id.eq(&event.actor_id),
                audit_events::action.eq(&event.action),
                audit_events::resource_type.eq(&event.resource_type),
                audit_events::resource_id.eq(&event.resource_id),
                audit_events::status.eq(event.status),
                audit_events::ip.eq(&event.ip),
                audit_events::created_at.eq(Utc::now().naive_utc()),
            ))
            .execute(&mut conn);
        if let Err(e) = result {
            tracing::warn!("Could not write audit event: {:?}", e);
        }
    }

    /// Deletes audit rows older than `cutoff`. Returns how many went.
    pub fn purge_audit(&self, cutoff: NaiveDateTime) -> Result<usize, ApiError> {
        let mut conn = self.conn()?;
        diesel::delete(audit_events::table.filter(audit_events::created_at.lt(cutoff)))
            .execute(&mut conn)
            .map_err(db_error)
    }

    fn take_from_bucket(&self, token_id: &str) -> Result<(), ApiError> {
        let capacity = self.rate_per_minute as f64;
        let per_sec = capacity / 60.0;
        let now = Instant::now();
        let mut buckets = self.buckets.lock().unwrap();
        if buckets.len() >= MAX_TRACKED && !buckets.contains_key(token_id) {
            // A bucket idle for a minute is full again, so forgetting it loses nothing.
            buckets.retain(|_, (_, at)| now.duration_since(*at) < Duration::from_secs(60));
        }
        let (left, at) = buckets.entry(token_id.to_string()).or_insert((capacity, now));
        *left = (*left + now.duration_since(*at).as_secs_f64() * per_sec).min(capacity);
        *at = now;
        if *left < 1.0 {
            let wait = ((1.0 - *left) / per_sec).ceil().max(1.0) as u64;
            return Err(ApiError::new(
                429,
                "PAT_RATE_LIMITED",
                format!("Too many requests with this access token; retry in {wait}s"),
            ));
        }
        *left -= 1.0;
        Ok(())
    }

    fn touch(&self, conn: &mut SqliteConnection, token_id: &str, ip: &str) {
        let now = Instant::now();
        {
            let mut touched = self.touched.lock().unwrap();
            if let Some(at) = touched.get(token_id) {
                if now.duration_since(*at) < TOUCH_EVERY {
                    return;
                }
            }
            if touched.len() >= MAX_TRACKED {
                touched.retain(|_, at| now.duration_since(*at) < TOUCH_EVERY);
            }
            touched.insert(token_id.to_string(), now);
        }
        let ip = Some(ip.to_string()).filter(|s| !s.is_empty());
        if let Err(e) = diesel::update(personal_access_tokens::table.filter(personal_access_tokens::id.eq(token_id)))
            .set((
                personal_access_tokens::last_used_at.eq(Some(Utc::now().naive_utc())),
                personal_access_tokens::last_used_ip.eq(ip),
            ))
            .execute(conn)
        {
            tracing::warn!("Could not record access token use: {:?}", e);
        }
    }

    fn forget(&self, ids: &[String]) {
        let mut buckets = self.buckets.lock().unwrap();
        let mut touched = self.touched.lock().unwrap();
        for id in ids {
            buckets.remove(id);
            touched.remove(id);
        }
    }
}

/// Checks every scope: a known permission, ids that are the owner's own, no `*` for Drive, and
/// no more than a sane number of either. Returns the normalised set (duplicates merged).
fn validate_scopes(conn: &mut SqliteConnection, user_id: &str, scopes: Vec<Scope>) -> Result<ScopeSet, ApiError> {
    if scopes.is_empty() {
        return Err(ApiError::bad_request("A token needs at least one scope"));
    }
    if scopes.len() > MAX_SCOPES {
        return Err(ApiError::bad_request("Too many scopes"));
    }
    let mut merged: Vec<Scope> = Vec::new();
    for scope in scopes {
        let resources = match scope.resources {
            Resources::All if scope.permission.is_drive() => {
                return Err(ApiError::bad_request(format!(
                    "{} needs a list of folders, not \"*\"",
                    scope.permission
                )))
            }
            Resources::All => Resources::All,
            Resources::Ids(ids) => {
                let mut ids: Vec<String> = ids.into_iter().map(|i| i.trim().to_string()).collect();
                ids.sort();
                ids.dedup();
                if ids.is_empty() || ids.iter().any(String::is_empty) {
                    return Err(ApiError::bad_request(format!(
                        "{} names no resources",
                        scope.permission
                    )));
                }
                if ids.len() > MAX_RESOURCES {
                    return Err(ApiError::bad_request("A scope names too many resources"));
                }
                check_owned(conn, user_id, scope.permission, &ids)?;
                Resources::Ids(ids)
            }
        };
        match merged.iter_mut().find(|s| s.permission == scope.permission) {
            Some(existing) => {
                existing.resources = match (&existing.resources, resources) {
                    (Resources::All, _) | (_, Resources::All) => Resources::All,
                    (Resources::Ids(a), Resources::Ids(b)) => {
                        let mut all: Vec<String> = a.iter().cloned().chain(b).collect();
                        all.sort();
                        all.dedup();
                        Resources::Ids(all)
                    }
                }
            }
            None => merged.push(Scope { permission: scope.permission, resources }),
        }
    }
    Ok(ScopeSet(merged))
}

/// Every id must be the owner's own, live calendar, task list or folder. One that isn't is
/// reported as not found, whether it doesn't exist or is someone else's.
fn check_owned(conn: &mut SqliteConnection, user_id: &str, permission: Permission, ids: &[String]) -> Result<(), ApiError> {
    let found: i64 = match permission {
        Permission::CalendarRead | Permission::CalendarWrite => calendars::table
            .filter(calendars::user_id.eq(user_id))
            .filter(calendars::id.eq_any(ids))
            .count()
            .get_result(conn),
        Permission::TasksRead | Permission::TasksWrite => task_lists::table
            .filter(task_lists::user_id.eq(user_id))
            .filter(task_lists::id.eq_any(ids))
            .count()
            .get_result(conn),
        Permission::DriveList | Permission::DriveRead | Permission::DriveWrite => folders::table
            .filter(folders::user_id.eq(user_id))
            .filter(folders::deleted_at.is_null())
            .filter(folders::id.eq_any(ids))
            .count()
            .get_result(conn),
    }
    .map_err(db_error)?;
    if found as usize != ids.len() {
        return Err(ApiError::bad_request(format!(
            "{permission}: one of the resources was not found"
        )));
    }
    Ok(())
}

fn delete_key_refs(conn: &mut SqliteConnection, token_ids: &[String]) -> Result<(), ApiError> {
    let subjects: Vec<String> = token_ids.iter().map(|id| key_subject(id)).collect();
    diesel::delete(file_key_refs::table.filter(file_key_refs::user_id.eq_any(&subjects)))
        .execute(conn)
        .map_err(db_error)?;
    Ok(())
}

fn validate_public_key(key: &str) -> Result<String, ApiError> {
    let bytes = URL_SAFE_NO_PAD
        .decode(key.trim_end_matches('='))
        .or_else(|_| URL_SAFE.decode(key))
        .map_err(|_| ApiError::bad_request("agentPublicKey must be base64url"))?;
    if bytes.len() != 32 {
        return Err(ApiError::bad_request("agentPublicKey must be a 32-byte X25519 key"));
    }
    Ok(URL_SAFE_NO_PAD.encode(bytes))
}

fn iso(t: NaiveDateTime) -> String {
    t.format("%Y-%m-%dT%H:%M:%SZ").to_string()
}

fn to_response(r: AccessTokenRecord, now: NaiveDateTime) -> AccessTokenResponse {
    let expired = !r.is_live(now);
    AccessTokenResponse {
        key_subject: key_subject(&r.id),
        scopes: ScopeSet::from_json(&r.scopes).map(|s| s.0).unwrap_or_default(),
        id: r.id,
        name: r.name,
        token_prefix: r.token_prefix,
        agent_public_key: r.agent_public_key,
        created_at: iso(r.created_at),
        expires_at: r.expires_at.map(iso),
        expired,
        last_used_at: r.last_used_at.map(iso),
        last_used_ip: r.last_used_ip,
    }
}

fn db_error(e: diesel::result::Error) -> ApiError {
    tracing::error!("Access tokens DB error: {:?}", e);
    ApiError::internal("Database error")
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    use diesel::r2d2::{ConnectionManager, Pool};
    use diesel_migrations::MigrationHarness;

    pub(crate) fn pool() -> DbPool {
        let manager = ConnectionManager::<SqliteConnection>::new(":memory:");
        let pool = Pool::builder().max_size(1).build(manager).expect("pool");
        pool.get()
            .expect("conn")
            .run_pending_migrations(crate::MIGRATIONS)
            .expect("migrations");
        pool
    }

    pub(crate) fn user(pool: &DbPool, id: &str, email: &str) -> AuthenticatedUser {
        diesel::sql_query(format!(
            "INSERT INTO users (id, email, name, password_hash, created_at, role) \
             VALUES ('{id}', '{email}', 'Test', 'x', CURRENT_TIMESTAMP, 'user')"
        ))
        .execute(&mut pool.get().unwrap())
        .unwrap();
        AuthenticatedUser {
            user_id: id.into(),
            email: email.into(),
            token: String::new(),
            is_admin: false,
        }
    }

    pub(crate) fn exec(pool: &DbPool, sql: &str) {
        diesel::sql_query(sql).execute(&mut pool.get().unwrap()).unwrap();
    }

    pub(crate) fn calendar(pool: &DbPool, id: &str, user_id: &str) {
        exec(pool, &format!(
            "INSERT INTO calendars (id, user_id, name, color, visible, read_only, kind, is_default, include_observances, created_at, updated_at) \
             VALUES ('{id}', '{user_id}', '{id}', '#000', 1, 0, 'local', 0, 0, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)"
        ));
    }

    pub(crate) fn folder(pool: &DbPool, id: &str, user_id: &str, parent: Option<&str>) {
        let parent = parent.map(|p| format!("'{p}'")).unwrap_or_else(|| "NULL".into());
        exec(pool, &format!(
            "INSERT INTO folders (id, user_id, parent_id, name, is_starred, created_at, updated_at) \
             VALUES ('{id}', '{user_id}', {parent}, '{id}', 0, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)"
        ));
    }

    pub(crate) fn scope(permission: &str, resources: &str) -> Scope {
        serde_json::from_str(&format!(r#"{{"permission":"{permission}","resources":{resources}}}"#)).unwrap()
    }

    pub(crate) fn request(scopes: Vec<Scope>) -> CreateAccessTokenRequest {
        CreateAccessTokenRequest {
            name: "Agent".into(),
            scopes,
            expires_in_days: Some(90),
            agent_public_key: None,
        }
    }

    const KEY: &str = "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";

    #[test]
    fn a_token_is_shown_once_and_authenticates_with_its_scopes() {
        let pool = pool();
        let service = AccessTokensService::new(pool.clone(), 600);
        let ada = user(&pool, "u1", "ada@example.com");
        calendar(&pool, "c1", "u1");
        let created = service
            .create(&ada, request(vec![scope("calendar:read", r#"["c1"]"#)]))
            .unwrap();
        assert!(created.token.starts_with(&created.access_token.token_prefix));
        assert!(created.access_token.expires_at.is_some());
        let principal = service.authenticate(&created.token, "1.2.3.4").unwrap();
        assert_eq!(principal.user_id, "u1");
        assert_eq!(principal.email, "ada@example.com");
        assert!(principal.scopes.allows(Permission::CalendarRead, "c1"));
        assert!(!principal.scopes.allows(Permission::CalendarWrite, "c1"));
        let listed = service.list(&ada).unwrap();
        assert_eq!(listed[0].last_used_ip.as_deref(), Some("1.2.3.4"));
    }

    #[test]
    fn a_wrong_secret_for_a_real_id_is_refused() {
        let pool = pool();
        let service = AccessTokensService::new(pool.clone(), 600);
        let ada = user(&pool, "u1", "ada@example.com");
        let created = service.create(&ada, request(vec![scope("calendar:read", "\"*\"")])).unwrap();
        let mut forged = created.token.clone();
        let last = forged.pop().unwrap();
        forged.push(if last == 'a' { 'b' } else { 'a' });
        assert_eq!(service.authenticate(&forged, "ip").unwrap_err().code, "PAT_INVALID");
    }

    #[test]
    fn revoked_expired_and_disabled_tokens_stop_working() {
        let pool = pool();
        let service = AccessTokensService::new(pool.clone(), 600);
        let ada = user(&pool, "u1", "ada@example.com");
        let one = service.create(&ada, request(vec![scope("calendar:read", "\"*\"")])).unwrap();
        service.revoke(&ada, &one.access_token.id).unwrap();
        assert!(service.authenticate(&one.token, "ip").is_err());
        assert!(service.list(&ada).unwrap().is_empty());

        let two = service.create(&ada, request(vec![scope("calendar:read", "\"*\"")])).unwrap();
        exec(&pool, "UPDATE personal_access_tokens SET expires_at = '2000-01-01 00:00:00'");
        assert!(service.authenticate(&two.token, "ip").is_err());

        let three = service.create(&ada, request(vec![scope("calendar:read", "\"*\"")])).unwrap();
        exec(&pool, "UPDATE users SET disabled_at = CURRENT_TIMESTAMP WHERE id = 'u1'");
        assert!(service.authenticate(&three.token, "ip").is_err());
    }

    #[test]
    fn revoke_all_ends_every_token_and_drops_their_file_keys() {
        let pool = pool();
        let service = AccessTokensService::new(pool.clone(), 600);
        let ada = user(&pool, "u1", "ada@example.com");
        folder(&pool, "f1", "u1", None);
        let mut req = request(vec![scope("drive:read", r#"["f1"]"#)]);
        req.agent_public_key = Some(KEY.into());
        let one = service.create(&ada, req).unwrap();
        exec(&pool, &format!(
            "INSERT INTO file_key_refs (id, file_id, user_id, encrypted_file_key, created_at, key_version) \
             VALUES ('k1', 'file', 'pat:{}', 'x', CURRENT_TIMESTAMP, 1)",
            one.access_token.id
        ));
        service.revoke_all("u1").unwrap();
        assert!(service.authenticate(&one.token, "ip").is_err());
        let left: i64 = file_key_refs::table.count().get_result(&mut pool.get().unwrap()).unwrap();
        assert_eq!(left, 0);
    }

    #[test]
    fn another_users_token_cannot_be_revoked() {
        let pool = pool();
        let service = AccessTokensService::new(pool.clone(), 600);
        let ada = user(&pool, "u1", "ada@example.com");
        let bob = user(&pool, "u2", "bob@example.com");
        let created = service.create(&ada, request(vec![scope("calendar:read", "\"*\"")])).unwrap();
        assert_eq!(service.revoke(&bob, &created.access_token.id).unwrap_err().status, 404);
    }

    #[test]
    fn scopes_must_name_the_owners_own_resources() {
        let pool = pool();
        let service = AccessTokensService::new(pool.clone(), 600);
        let ada = user(&pool, "u1", "ada@example.com");
        user(&pool, "u2", "bob@example.com");
        calendar(&pool, "bobs", "u2");
        folder(&pool, "bobs-folder", "u2", None);
        assert!(service.create(&ada, request(vec![scope("calendar:read", r#"["bobs"]"#)])).is_err());
        let mut drive = request(vec![scope("drive:list", r#"["bobs-folder"]"#)]);
        drive.agent_public_key = Some(KEY.into());
        assert!(service.create(&ada, drive).is_err());
        assert!(service.create(&ada, request(vec![])).is_err());
        assert!(service.create(&ada, request(vec![scope("drive:list", "\"*\"")])).is_err());
    }

    #[test]
    fn drive_content_scopes_need_an_agent_key_and_list_does_not() {
        let pool = pool();
        let service = AccessTokensService::new(pool.clone(), 600);
        let ada = user(&pool, "u1", "ada@example.com");
        folder(&pool, "f1", "u1", None);
        assert!(service.create(&ada, request(vec![scope("notes:read", r#"["f1"]"#)])).is_err());
        assert!(service.create(&ada, request(vec![scope("drive:list", r#"["f1"]"#)])).is_ok());
        let mut bad = request(vec![scope("drive:write", r#"["f1"]"#)]);
        bad.agent_public_key = Some("not-a-key".into());
        assert!(service.create(&ada, bad).is_err());
        let mut good = request(vec![scope("notes:write", r#"["f1"]"#)]);
        good.agent_public_key = Some(KEY.into());
        let created = service.create(&ada, good).unwrap();
        assert_eq!(created.access_token.scopes[0].permission, Permission::DriveWrite);
    }

    #[test]
    fn duplicate_scopes_are_merged() {
        let pool = pool();
        let service = AccessTokensService::new(pool.clone(), 600);
        let ada = user(&pool, "u1", "ada@example.com");
        calendar(&pool, "c1", "u1");
        calendar(&pool, "c2", "u1");
        let created = service
            .create(&ada, request(vec![
                scope("calendar:read", r#"["c2"]"#),
                scope("calendar:read", r#"["c1","c2"]"#),
            ]))
            .unwrap();
        assert_eq!(created.access_token.scopes.len(), 1);
        assert_eq!(
            created.access_token.scopes[0].resources,
            Resources::Ids(vec!["c1".into(), "c2".into()])
        );
    }

    #[test]
    fn the_rate_limit_refuses_past_the_bucket() {
        let pool = pool();
        let service = AccessTokensService::new(pool.clone(), 3);
        let ada = user(&pool, "u1", "ada@example.com");
        let created = service.create(&ada, request(vec![scope("calendar:read", "\"*\"")])).unwrap();
        for _ in 0..3 {
            service.authenticate(&created.token, "ip").unwrap();
        }
        assert_eq!(service.authenticate(&created.token, "ip").unwrap_err().status, 429);
    }

    #[test]
    fn basic_auth_needs_the_owners_email() {
        let pool = pool();
        let service = AccessTokensService::new(pool.clone(), 600);
        let ada = user(&pool, "u1", "ada@example.com");
        let created = service.create(&ada, request(vec![scope("calendar:read", "\"*\"")])).unwrap();
        assert!(service.authenticate_basic("ADA@example.com", &created.token, "ip").is_ok());
        assert!(service.authenticate_basic("bob@example.com", &created.token, "ip").is_err());
    }

    #[test]
    fn activity_pages_newest_first_and_only_for_the_owner() {
        let pool = pool();
        let service = AccessTokensService::new(pool.clone(), 600);
        let ada = user(&pool, "u1", "ada@example.com");
        let bob = user(&pool, "u2", "bob@example.com");
        let created = service.create(&ada, request(vec![scope("calendar:read", "\"*\"")])).unwrap();
        let id = created.access_token.id.clone();
        for i in 0..(ACTIVITY_PAGE + 5) {
            service.record_audit(AuditEvent {
                user_id: "u1".into(),
                actor_type: "pat",
                actor_id: id.clone(),
                action: format!("GET /x/{i}"),
                resource_type: None,
                resource_id: None,
                status: 200,
                ip: None,
            });
        }
        let first = service.activity(&ada, &id, None).unwrap();
        assert_eq!(first.events.len() as i64, ACTIVITY_PAGE);
        let second = service.activity(&ada, &id, first.next_before.as_deref()).unwrap();
        assert_eq!(second.events.len(), 5);
        assert!(second.next_before.is_none());
        assert!(service.activity(&bob, &id, None).is_err());
    }
}
