//! Connections: approving one, swapping its code for tokens, renewing them, and checking them.
//!
//! A connection's tokens work only at `/mcp`. They are not personal access tokens (`ntp_…`) and
//! not sessions, so every other endpoint refuses them.

use std::sync::Arc;

use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine;
use chrono::{Duration, NaiveDateTime};
use diesel::prelude::*;
use hmac::{Hmac, Mac};
use rand::RngCore;
use sha2::{Digest, Sha256};
use uuid::Uuid;

use super::dto::{ApproveConnectionRequest, ConnectionResponse};
use crate::auth::access_tokens::dto::ListAuditEventsResponse;
use crate::auth::access_tokens::principal::TokenPrincipal;
use crate::auth::access_tokens::scopes::{Permission, ScopeSet};
use crate::auth::access_tokens::service::{iso, validate_scopes, AccessTokensService};
use crate::auth::access_tokens::token::{hash, hashes_match};
use crate::schema::{connector_connections as connections, users};
use crate::shared::{ApiError, AuthenticatedUser, DbPool};

/// Every app gets the same client id. It is public and proves nothing: what is trusted is the
/// address the code is sent to (`app_at`) and PKCE. So registering stores nothing.
pub const CLIENT_ID: &str = "neutrino-connector";
/// Who `audit_events.actor_id` is.
pub const ACTOR: &str = "connector";
/// What a connection may be given. Never what is in files: that is end-to-end encrypted.
pub const PERMISSIONS: [Permission; 7] = [
    Permission::CalendarRead,
    Permission::CalendarWrite,
    Permission::CalendarDelete,
    Permission::TasksRead,
    Permission::TasksWrite,
    Permission::TasksDelete,
    Permission::DriveList,
];

const CODE: &str = "ntcc";
const ACCESS: &str = "ntc";
const REFRESH: &str = "ntcr";
const CODE_MINUTES: i64 = 5;
pub const ACCESS_SECONDS: i64 = 3600;
/// A connection nobody uses for this long has to be made again.
const IDLE_DAYS: i64 = 90;
/// How long after a renewal the same refresh token may be sent again, once the new tokens are in
/// use: two requests at once.
const RETRY_SECONDS: i64 = 60;

/// The apps that can be connected, by where the browser is sent back to.
///
/// Only these. An open list would let anyone put up a "Connect Claude to Neutrino" link that hands
/// them the calendar.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum App {
    Claude,
    /// A program on the same computer, such as Claude Code.
    ThisComputer,
}

impl App {
    fn as_str(self) -> &'static str {
        match self {
            App::Claude => "claude",
            App::ThisComputer => "this-computer",
        }
    }

    pub fn name(self) -> &'static str {
        match self {
            App::Claude => "Claude",
            App::ThisComputer => "An app on this computer",
        }
    }

    fn name_of(stored: &str) -> &'static str {
        if stored == "claude" { App::Claude.name() } else { App::ThisComputer.name() }
    }
}

/// The app whose address `redirect_uri` is, if it is one that can be connected.
pub fn app_at(redirect_uri: &str) -> Option<App> {
    if ["https://claude.ai/api/mcp/auth_callback", "https://claude.com/api/mcp/auth_callback"].contains(&redirect_uri) {
        return Some(App::Claude);
    }
    let url = url::Url::parse(redirect_uri).ok()?;
    let here = matches!(url.host_str(), Some("localhost" | "127.0.0.1" | "[::1]"));
    let plain = url.username().is_empty() && url.password().is_none() && url.fragment().is_none();
    (url.scheme() == "http" && here && plain).then_some(App::ThisComputer)
}

/// Why the token endpoint said no, in OAuth's words.
#[derive(Debug, PartialEq, Eq)]
pub enum Refused {
    /// The code or refresh token is wrong, used up or expired: connect again.
    InvalidGrant(&'static str),
    InvalidRequest(&'static str),
    Unavailable,
}

impl From<ApiError> for Refused {
    fn from(_: ApiError) -> Self {
        Refused::Unavailable
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Tokens {
    pub access: String,
    pub refresh: String,
    pub scope: String,
}

#[derive(Debug, Clone, Queryable, Selectable)]
#[diesel(table_name = connections)]
#[diesel(check_for_backend(diesel::sqlite::Sqlite))]
struct Connection {
    id: String,
    user_id: String,
    app: String,
    scopes: String,
    redirect_uri: String,
    code_hash: String,
    code_challenge: String,
    code_expires_at: NaiveDateTime,
    access_hash: Option<String>,
    access_expires_at: Option<NaiveDateTime>,
    refresh_hash: Option<String>,
    previous_refresh_hash: Option<String>,
    rotated_at: Option<NaiveDateTime>,
    confirmed_at: Option<NaiveDateTime>,
    last_used_at: Option<NaiveDateTime>,
    last_used_ip: Option<String>,
    created_at: NaiveDateTime,
}

impl Connection {
    fn idle(&self, now: NaiveDateTime) -> bool {
        self.last_used_at.unwrap_or(self.created_at) < now - Duration::days(IDLE_DAYS)
    }

    fn scopes(&self) -> ScopeSet {
        ScopeSet::from_json(&self.scopes).unwrap_or_default()
    }
}

type Conn = diesel::r2d2::PooledConnection<diesel::r2d2::ConnectionManager<SqliteConnection>>;

pub struct ConnectorService {
    pool: DbPool,
    /// `{PUBLIC_URL}`, no slash at the end.
    public_url: String,
    secret: String,
    /// Shares its per-token rate limit and the audit log.
    access_tokens: Arc<AccessTokensService>,
}

impl ConnectorService {
    pub fn new(pool: DbPool, public_url: &str, secret: String, access_tokens: Arc<AccessTokensService>) -> Self {
        ConnectorService { pool, public_url: public_url.trim_end_matches('/').to_string(), secret, access_tokens }
    }

    pub fn public_url(&self) -> &str {
        &self.public_url
    }

    /// The address people paste into the app.
    pub fn resource(&self) -> String {
        format!("{}/mcp", self.public_url)
    }

    fn is_this_server(&self, resource: Option<&str>) -> bool {
        resource.map_or(true, |r| r.trim_end_matches('/') == self.resource())
    }

    fn conn(&self) -> Result<Conn, ApiError> {
        self.pool.get().map_err(|e| {
            tracing::error!("DB pool error: {:?}", e);
            ApiError::internal("Database error")
        })
    }

    // ── The account holder, signed in ──────────────────────────────────────────

    /// Who is asking to connect.
    pub fn app(&self, client_id: &str, redirect_uri: &str) -> Result<App, ApiError> {
        app_at(redirect_uri)
            .filter(|_| client_id == CLIENT_ID)
            .ok_or_else(|| ApiError::bad_request("This link isn't from an app that can be connected to Neutrino"))
    }

    /// Approves a connection. The answer is where to send the browser.
    pub fn approve(
        &self,
        user: &AuthenticatedUser,
        req: ApproveConnectionRequest,
        now: NaiveDateTime,
    ) -> Result<String, ApiError> {
        let app = self.app(&req.client_id, &req.redirect_uri)?;
        let challenge = URL_SAFE_NO_PAD.decode(&req.code_challenge).is_ok_and(|b| b.len() == 32);
        if req.code_challenge_method != "S256" || !challenge {
            return Err(ApiError::bad_request("The app's request is missing its code challenge"));
        }
        if !self.is_this_server(req.resource.as_deref()) {
            return Err(ApiError::bad_request("The app asked for a different server"));
        }
        if req.scopes.iter().any(|s| !PERMISSIONS.contains(&s.permission)) {
            return Err(ApiError::bad_request("A connected app can't be given that"));
        }
        let mut conn = self.conn()?;
        let scopes = validate_scopes(&mut conn, &user.user_id, req.scopes)?;
        let id = Uuid::new_v4();
        let code = self.random_token(CODE, id);
        // Approved, but the app never came for its tokens.
        diesel::delete(
            connections::table
                .filter(connections::refresh_hash.is_null())
                .filter(connections::code_expires_at.lt(now)),
        )
        .execute(&mut conn)
        .map_err(db_error)?;
        diesel::insert_into(connections::table)
            .values((
                connections::id.eq(id.to_string()),
                connections::user_id.eq(&user.user_id),
                connections::app.eq(app.as_str()),
                connections::scopes.eq(scopes.to_json()),
                connections::redirect_uri.eq(&req.redirect_uri),
                connections::code_hash.eq(hash(&code)),
                connections::code_challenge.eq(&req.code_challenge),
                connections::code_expires_at.eq(now + Duration::minutes(CODE_MINUTES)),
                connections::created_at.eq(now),
            ))
            .execute(&mut conn)
            .map_err(db_error)?;
        let mut url = url::Url::parse(&req.redirect_uri).map_err(|_| ApiError::bad_request("Bad address"))?;
        {
            let mut query = url.query_pairs_mut();
            query.append_pair("code", &code);
            if let Some(state) = &req.state {
                query.append_pair("state", state);
            }
            query.append_pair("iss", &self.public_url);
        }
        Ok(url.into())
    }

    pub fn list(&self, user: &AuthenticatedUser, now: NaiveDateTime) -> Result<Vec<ConnectionResponse>, ApiError> {
        let rows: Vec<Connection> = live()
            .filter(connections::user_id.eq(&user.user_id))
            .order(connections::created_at.desc())
            .select(Connection::as_select())
            .load(&mut self.conn()?)
            .map_err(db_error)?;
        Ok(rows
            .into_iter()
            .filter(|c| !c.idle(now))
            .map(|c| ConnectionResponse {
                app_name: App::name_of(&c.app).to_string(),
                scopes: c.scopes().0,
                created_at: iso(c.created_at),
                last_used_at: c.last_used_at.map(iso),
                last_used_ip: c.last_used_ip,
                id: c.id,
            })
            .collect())
    }

    /// Disconnects an app. Its next request is refused.
    pub fn disconnect(&self, user: &AuthenticatedUser, id: &str, now: NaiveDateTime) -> Result<(), ApiError> {
        let ended = diesel::update(
            connections::table
                .filter(connections::id.eq(id))
                .filter(connections::user_id.eq(&user.user_id))
                .filter(connections::revoked_at.is_null()),
        )
        .set(connections::revoked_at.eq(now))
        .execute(&mut self.conn()?)
        .map_err(db_error)?;
        if ended == 0 {
            return Err(ApiError::not_found("Connected app not found"));
        }
        Ok(())
    }

    /// "Sign out everywhere".
    pub fn disconnect_all(&self, user_id: &str, now: NaiveDateTime) -> Result<(), ApiError> {
        diesel::update(
            connections::table
                .filter(connections::user_id.eq(user_id))
                .filter(connections::revoked_at.is_null()),
        )
        .set(connections::revoked_at.eq(now))
        .execute(&mut self.conn()?)
        .map(|_| ())
        .map_err(db_error)
    }

    /// What a connected app did, newest first.
    pub fn activity(
        &self,
        user: &AuthenticatedUser,
        id: &str,
        before: Option<&str>,
    ) -> Result<ListAuditEventsResponse, ApiError> {
        let owned: i64 = connections::table
            .filter(connections::id.eq(id))
            .filter(connections::user_id.eq(&user.user_id))
            .count()
            .get_result(&mut self.conn()?)
            .map_err(db_error)?;
        if owned == 0 {
            return Err(ApiError::not_found("Connected app not found"));
        }
        self.access_tokens.audit_page(ACTOR, id, &user.user_id, before)
    }

    // ── The app ────────────────────────────────────────────────────────────────

    /// Swaps the code from `approve` for tokens. Once: a second try ends the connection.
    pub fn exchange(
        &self,
        code: &str,
        redirect_uri: &str,
        verifier: &str,
        resource: Option<&str>,
        now: NaiveDateTime,
    ) -> Result<Tokens, Refused> {
        const WRONG: Refused = Refused::InvalidGrant("The code is wrong, used or expired");
        if !self.is_this_server(resource) {
            return Err(Refused::InvalidRequest("That resource is not on this server"));
        }
        let mut conn = self.conn()?;
        let found = find(&mut conn, code, CODE)?.ok_or(WRONG)?;
        if !hashes_match(&hash(code), &found.code_hash) {
            return Err(WRONG);
        }
        if found.refresh_hash.is_some() {
            revoke(&mut conn, &found.id, now)?;
            return Err(WRONG);
        }
        let answers = URL_SAFE_NO_PAD.encode(Sha256::digest(verifier)) == found.code_challenge;
        if found.code_expires_at <= now || found.redirect_uri != redirect_uri || !answers {
            return Err(WRONG);
        }
        let refresh = self.random_token(REFRESH, parse(code, CODE).ok_or(WRONG)?);
        let tokens = self.tokens(refresh, &found);
        let taken = diesel::update(
            connections::table
                .filter(connections::id.eq(&found.id))
                .filter(connections::refresh_hash.is_null()),
        )
        .set((
            connections::refresh_hash.eq(hash(&tokens.refresh)),
            connections::access_hash.eq(hash(&tokens.access)),
            connections::access_expires_at.eq(now + Duration::seconds(ACCESS_SECONDS)),
            connections::rotated_at.eq(now),
        ))
        .execute(&mut conn)
        .map_err(db_error)?;
        if taken == 0 { Err(WRONG) } else { Ok(tokens) }
    }

    /// New tokens for a refresh token, which can't be used again.
    ///
    /// The new ones are worked out from the old, so an app that never got the answer, or asked
    /// twice at once, gets the same ones. A used refresh token that turns up after its successors
    /// are in use is a copy: the connection ends.
    pub fn renew(&self, presented: &str, resource: Option<&str>, now: NaiveDateTime) -> Result<Tokens, Refused> {
        const WRONG: Refused = Refused::InvalidGrant("Not connected any more");
        if !self.is_this_server(resource) {
            return Err(Refused::InvalidRequest("That resource is not on this server"));
        }
        let id = parse(presented, REFRESH).ok_or(WRONG)?;
        let presented_hash = hash(presented);
        let mut conn = self.conn()?;
        let found = find(&mut conn, presented, REFRESH)?.filter(|c| !c.idle(now)).ok_or(WRONG)?;
        let next = self.tokens(format!("{REFRESH}_{}_{}", id.simple(), self.derive(REFRESH, presented)), &found);

        let is = |stored: &Option<String>| stored.as_ref().is_some_and(|s| hashes_match(s, &presented_hash));
        if !is(&found.refresh_hash) && !is(&found.previous_refresh_hash) {
            return Err(WRONG);
        }
        let renewed = diesel::update(
            connections::table
                .filter(connections::id.eq(&found.id))
                .filter(connections::refresh_hash.eq(&presented_hash)),
        )
        .set((
            connections::refresh_hash.eq(hash(&next.refresh)),
            connections::previous_refresh_hash.eq(&presented_hash),
            connections::access_hash.eq(hash(&next.access)),
            connections::access_expires_at.eq(now + Duration::seconds(ACCESS_SECONDS)),
            connections::rotated_at.eq(now),
            connections::confirmed_at.eq(None::<NaiveDateTime>),
        ))
        .execute(&mut conn)
        .map_err(db_error)?;
        if renewed == 1 {
            return Ok(next);
        }
        // Already used, by this request's twin or some time ago.
        let retry = found.confirmed_at.is_none()
            || is(&found.refresh_hash)
            || found.rotated_at.is_some_and(|at| now - at < Duration::seconds(RETRY_SECONDS));
        if !retry {
            tracing::warn!("Connection {} ended: a used refresh token was sent again", found.id);
            revoke(&mut conn, &found.id, now)?;
            return Err(WRONG);
        }
        diesel::update(connections::table.filter(connections::id.eq(&found.id)))
            .set(connections::access_expires_at.eq(now + Duration::seconds(ACCESS_SECONDS)))
            .execute(&mut conn)
            .map_err(db_error)?;
        Ok(next)
    }

    /// The app disconnecting itself, with either of its tokens. Says nothing about whether the
    /// token was any good.
    pub fn hand_back(&self, token: &str, now: NaiveDateTime) -> Result<(), ApiError> {
        let mut conn = self.conn()?;
        for kind in [REFRESH, ACCESS] {
            if let Some(found) = find(&mut conn, token, kind)? {
                let stored = if kind == REFRESH { &found.refresh_hash } else { &found.access_hash };
                if stored.as_ref().is_some_and(|s| hashes_match(s, &hash(token))) {
                    revoke(&mut conn, &found.id, now)?;
                }
            }
        }
        Ok(())
    }

    /// Checks the token a request to `/mcp` carries. `401` when it isn't a live one, `429` past
    /// the rate a personal access token gets.
    pub fn authenticate(&self, token: &str, ip: &str, now: NaiveDateTime) -> Result<TokenPrincipal, ApiError> {
        let invalid = || ApiError::unauthorized("Not connected, or the token has expired");
        let mut conn = self.conn()?;
        let found = find(&mut conn, token, ACCESS)?.ok_or_else(invalid)?;
        let matches = found.access_hash.as_ref().is_some_and(|s| hashes_match(s, &hash(token)));
        if !matches || !found.access_expires_at.is_some_and(|at| at > now) {
            return Err(invalid());
        }
        let email: String = users::table
            .filter(users::id.eq(&found.user_id))
            .filter(users::deleted_at.is_null())
            .filter(users::disabled_at.is_null())
            .filter(users::locked_out_at.is_null())
            .select(users::email)
            .first(&mut conn)
            .optional()
            .map_err(db_error)?
            .ok_or_else(invalid)?;
        self.access_tokens.take_from_bucket(&found.id)?;
        let stale = found.last_used_at.map_or(true, |at| now - at > Duration::minutes(1));
        if stale || found.confirmed_at.is_none() {
            diesel::update(connections::table.filter(connections::id.eq(&found.id)))
                .set((
                    connections::confirmed_at.eq(found.confirmed_at.or(Some(now))),
                    connections::last_used_at.eq(now),
                    connections::last_used_ip.eq(Some(ip).filter(|i| !i.is_empty())),
                ))
                .execute(&mut conn)
                .map_err(db_error)?;
        }
        Ok(TokenPrincipal { scopes: found.scopes(), token_id: found.id, user_id: found.user_id, email, audit: None })
    }

    fn tokens(&self, refresh: String, of: &Connection) -> Tokens {
        let id = Uuid::parse_str(&of.id).unwrap_or_default();
        let scope: Vec<String> = of.scopes().0.iter().map(|s| s.permission.to_string()).collect();
        Tokens {
            access: format!("{ACCESS}_{}_{}", id.simple(), self.derive(ACCESS, &refresh)),
            refresh,
            scope: scope.join(" "),
        }
    }

    fn random_token(&self, kind: &str, id: Uuid) -> String {
        let mut bytes = [0u8; 32];
        rand::rngs::OsRng.fill_bytes(&mut bytes);
        format!("{kind}_{}_{}", id.simple(), URL_SAFE_NO_PAD.encode(bytes))
    }

    fn derive(&self, kind: &str, from: &str) -> String {
        let mut mac = Hmac::<Sha256>::new_from_slice(self.secret.as_bytes()).expect("any length of key");
        mac.update(format!("neutrino connector {kind} {from}").as_bytes());
        URL_SAFE_NO_PAD.encode(mac.finalize().into_bytes())
    }
}

/// The connection id in `<kind>_<id>_<secret>`.
fn parse(token: &str, kind: &str) -> Option<Uuid> {
    let (id, secret) = token.strip_prefix(kind)?.strip_prefix('_')?.split_once('_')?;
    if secret.len() != 43 {
        return None;
    }
    Uuid::try_parse(id).ok()
}

#[diesel::dsl::auto_type]
fn live() -> _ {
    connections::table
        .filter(connections::revoked_at.is_null())
        .filter(connections::refresh_hash.is_not_null())
}

/// The unrevoked row `token` names. Its secret is still to be checked.
fn find(conn: &mut SqliteConnection, token: &str, kind: &str) -> Result<Option<Connection>, ApiError> {
    let Some(id) = parse(token, kind) else { return Ok(None) };
    connections::table
        .filter(connections::id.eq(id.to_string()))
        .filter(connections::revoked_at.is_null())
        .select(Connection::as_select())
        .first(conn)
        .optional()
        .map_err(db_error)
}

fn revoke(conn: &mut SqliteConnection, id: &str, now: NaiveDateTime) -> Result<(), ApiError> {
    diesel::update(connections::table.filter(connections::id.eq(id)))
        .set(connections::revoked_at.eq(now))
        .execute(conn)
        .map(|_| ())
        .map_err(db_error)
}

fn db_error(e: diesel::result::Error) -> ApiError {
    tracing::error!("Connector DB error: {:?}", e);
    ApiError::internal("Database error")
}
