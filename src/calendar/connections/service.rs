use crate::calendar::connections::dto::{
    ConnectAppleRequest, ConnectYahooRequest, ConnectionResponse, ListConnectionsResponse, OAuthInitResponse,
    TriggerSyncRequest, TwoWayResponse,
};
use crate::calendar::connections::model::{ConnectionRecord, NewConnectionRecord};
use crate::calendar::connections::repository::ConnectionsRepository;
use crate::calendar::connections::two_way::{self, engine, links};
use crate::calendar::connections::{caldav, google, outlook};
use crate::calendar::events::availability::Availability;
use crate::calendar::events::model::NewEventRecord;
use crate::calendar::events::repository::EventsRepository;
use crate::config::OAuthConfig;
use crate::shared::{ApiError, AuthenticatedUser};
use chrono::Utc;
use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use uuid::Uuid;

pub struct ConnectionsService {
    repo: Arc<ConnectionsRepository>,
    events_repo: Arc<EventsRepository>,
    oauth: OAuthConfig,
    http: reqwest::Client,
    google_api: String,
    outlook_api: String,
    /// One sync of an account at a time: two at once would each send the same new event.
    running: Mutex<HashMap<String, Arc<tokio::sync::Mutex<()>>>>,
    /// The sign-ins under way, by the `state` each was sent off with.
    sign_ins: Mutex<HashMap<String, SignIn>>,
}

/// A sign-in at Google or Microsoft that a user started here.
struct SignIn {
    user_id: String,
    started: std::time::Instant,
    /// It was started to turn two-way sync on.
    turn_on: bool,
}

/// How long somebody may take over a provider's consent screens.
const SIGN_IN_TIME: std::time::Duration = std::time::Duration::from_secs(60 * 60);

/// The providers whose calendars sync both ways.
fn two_way_available(provider: &str) -> bool {
    matches!(provider, "google" | "outlook" | "apple" | "yahoo")
}

impl ConnectionsService {
    pub fn new(
        repo: Arc<ConnectionsRepository>,
        events_repo: Arc<EventsRepository>,
        oauth: OAuthConfig,
    ) -> Self {
        ConnectionsService {
            repo,
            events_repo,
            oauth,
            http: reqwest::Client::new(),
            google_api: google::API.to_string(),
            outlook_api: outlook::API.to_string(),
            running: Mutex::default(),
            sign_ins: Mutex::default(),
        }
    }

    #[cfg(test)]
    pub(super) fn with_google_api(mut self, api: &str) -> Self {
        self.google_api = api.to_string();
        self
    }

    #[cfg(test)]
    pub(super) fn with_outlook_api(mut self, api: &str) -> Self {
        self.outlook_api = api.to_string();
        self
    }

    // ── List ─────────────────────────────────────────────────────────────────

    pub fn list_connections(
        &self,
        user: &AuthenticatedUser,
    ) -> Result<ListConnectionsResponse, ApiError> {
        let records = self.repo.find_by_user(&user.user_id)?;
        let connections = records.into_iter().map(conn_to_response).collect();
        Ok(ListConnectionsResponse { connections })
    }

    // ── Signing in ────────────────────────────────────────────────────────────

    /// The `state` to send a user off to a provider with. It comes back with them, and is what
    /// shows that this user asked for the sign-in: an authorization code alone could be anybody's,
    /// and would put their account where this user's events are read from and sent to.
    pub(super) fn start_sign_in(&self, user_id: &str, turn_on: bool) -> String {
        let state = format!("{}{}", Uuid::new_v4().simple(), Uuid::new_v4().simple());
        let mut under_way = self.sign_ins.lock().unwrap();
        under_way.retain(|_, s| s.started.elapsed() < SIGN_IN_TIME);
        under_way.insert(
            state.clone(),
            SignIn { user_id: user_id.to_string(), started: std::time::Instant::now(), turn_on },
        );
        state
    }

    /// The sign-in that `state` was made for, which must be `user_id`'s when that is known. Good
    /// for one use.
    fn finish_sign_in(&self, state: Option<&str>, user_id: Option<&str>) -> Result<SignIn, ApiError> {
        self.sign_ins
            .lock()
            .unwrap()
            .remove(state.unwrap_or_default())
            .filter(|s| s.started.elapsed() < SIGN_IN_TIME)
            .filter(|s| user_id.is_none_or(|id| id == s.user_id))
            .ok_or_else(|| ApiError::bad_request("That sign-in has expired. Connect the account again"))
    }

    // ── Google OAuth ──────────────────────────────────────────────────────────

    /// `origin` is the origin the browser reached us on; it decides the redirect
    /// URI when the deployment has not pinned one. `connect_google` must be
    /// called with the same origin, or the code exchange will not match.
    pub fn initiate_google(
        &self,
        user_id: &str,
        origin: Option<&str>,
    ) -> Result<OAuthInitResponse, ApiError> {
        // Signing in again to an account that syncs both ways has to allow both again.
        let write = self
            .repo
            .find_by_user_provider(user_id, "google")?
            .is_some_and(|c| c.two_way);
        let auth_url = self.google_auth_url(user_id, origin, write, false)?;
        Ok(OAuthInitResponse { auth_url })
    }

    fn google_auth_url(
        &self,
        user_id: &str,
        origin: Option<&str>,
        write: bool,
        turn_on: bool,
    ) -> Result<String, ApiError> {
        let state = self.start_sign_in(user_id, turn_on);
        let redirect_uri = self.oauth.google_redirect_uri(origin);
        google::build_auth_url(&self.oauth, &redirect_uri, &state, write)
    }

    /// `user_id` is the caller's, when they are signed in; the redirect endpoint, which the browser
    /// reaches with no JWT, goes by `state` alone.
    pub async fn connect_google(
        &self,
        user_id: Option<&str>,
        origin: Option<&str>,
        code: &str,
        state: Option<&str>,
    ) -> Result<ConnectionResponse, ApiError> {
        let sign_in = self.finish_sign_in(state, user_id)?;
        let redirect_uri = self.oauth.google_redirect_uri(origin);
        let tokens = google::exchange_code(&self.oauth, &self.http, &redirect_uri, code).await?;

        let can_write = google::can_write(&tokens);
        let email = google::fetch_user_email(&self.http, &tokens.access_token).await;
        let expires_at = tokens
            .expires_in
            .map(|secs| Utc::now().naive_utc() + chrono::Duration::seconds(secs));

        let record = NewConnectionRecord {
            id: Uuid::new_v4().to_string(),
            user_id: sign_in.user_id,
            provider: "google".to_string(),
            access_token: tokens.access_token,
            refresh_token: tokens.refresh_token,
            expires_at,
            sync_cursor: None,
            created_at: Utc::now().naive_utc(),
            updated_at: Utc::now().naive_utc(),
            email,
            caldav_url: None,
            two_way: can_write && sign_in.turn_on,
            can_write,
        };

        self.save(record)
    }

    // ── Outlook OAuth ─────────────────────────────────────────────────────────

    /// As [`ConnectionsService::initiate_google`].
    pub fn initiate_outlook(
        &self,
        user_id: &str,
        origin: Option<&str>,
    ) -> Result<OAuthInitResponse, ApiError> {
        let write = self
            .repo
            .find_by_user_provider(user_id, "outlook")?
            .is_some_and(|c| c.two_way);
        let auth_url = self.outlook_auth_url(user_id, origin, write, false)?;
        Ok(OAuthInitResponse { auth_url })
    }

    fn outlook_auth_url(
        &self,
        user_id: &str,
        origin: Option<&str>,
        write: bool,
        turn_on: bool,
    ) -> Result<String, ApiError> {
        let state = self.start_sign_in(user_id, turn_on);
        let redirect_uri = self.oauth.outlook_redirect_uri(origin);
        outlook::build_auth_url(&self.oauth, &redirect_uri, &state, write)
    }

    pub async fn connect_outlook(
        &self,
        user_id: Option<&str>,
        origin: Option<&str>,
        code: &str,
        state: Option<&str>,
    ) -> Result<ConnectionResponse, ApiError> {
        let sign_in = self.finish_sign_in(state, user_id)?;
        let redirect_uri = self.oauth.outlook_redirect_uri(origin);
        let tokens = outlook::exchange_code(&self.oauth, &self.http, &redirect_uri, code).await?;

        let can_write = outlook::can_write(&tokens);
        let email = outlook::fetch_user_email(&self.http, &tokens.access_token).await;
        let expires_at = tokens
            .expires_in
            .map(|secs| Utc::now().naive_utc() + chrono::Duration::seconds(secs));

        let record = NewConnectionRecord {
            id: Uuid::new_v4().to_string(),
            user_id: sign_in.user_id,
            provider: "outlook".to_string(),
            access_token: tokens.access_token,
            refresh_token: tokens.refresh_token,
            expires_at,
            sync_cursor: None,
            created_at: Utc::now().naive_utc(),
            updated_at: Utc::now().naive_utc(),
            email,
            caldav_url: None,
            two_way: can_write && sign_in.turn_on,
            can_write,
        };

        self.save(record)
    }

    // ── Apple CalDAV ──────────────────────────────────────────────────────────

    pub async fn connect_apple(
        &self,
        user: &AuthenticatedUser,
        req: ConnectAppleRequest,
    ) -> Result<ConnectionResponse, ApiError> {
        let token = caldav::encode_credentials(&req.username, &req.password);

        // Verify connectivity before saving
        let display_name = caldav::verify_connection(&self.http, &req.caldav_url, &token).await?;
        let email = display_name.or(Some(req.username.clone()));

        let record = NewConnectionRecord {
            id: Uuid::new_v4().to_string(),
            user_id: user.user_id.clone(),
            provider: "apple".to_string(),
            access_token: token,
            refresh_token: None,
            expires_at: None,
            sync_cursor: None,
            created_at: Utc::now().naive_utc(),
            updated_at: Utc::now().naive_utc(),
            email,
            caldav_url: Some(req.caldav_url),
            two_way: false,
            can_write: true,
        };

        self.save(record)
    }

    // ── Yahoo CalDAV ──────────────────────────────────────────────────────────

    pub async fn connect_yahoo(
        &self,
        user: &AuthenticatedUser,
        req: ConnectYahooRequest,
    ) -> Result<ConnectionResponse, ApiError> {
        self.connect_yahoo_at(caldav::YAHOO_URL, &user.user_id, req).await
    }

    async fn connect_yahoo_at(
        &self,
        server: &str,
        user_id: &str,
        req: ConnectYahooRequest,
    ) -> Result<ConnectionResponse, ApiError> {
        let username = req.username.trim();
        // Yahoo shows an app password in groups; the spaces aren't part of it.
        let password: String = req.password.split_whitespace().collect();
        if username.is_empty() || password.is_empty() {
            return Err(ApiError::bad_request("Enter your Yahoo email address and an app password"));
        }
        let token = caldav::encode_credentials(username, &password);

        // Listing the calendars is the check, and shows that a sync will find them.
        caldav::find_account(&self.http, server, &token, caldav::yahoo_home(server, username))
            .await
            .map_err(|e| match e.code.as_ref() {
                caldav::PASSWORD_REFUSED => ApiError::bad_request(
                    "Yahoo didn't accept that password. It has to be an app password, which you \
                     make in Yahoo's Account Security settings; your normal Yahoo password won't work.",
                ),
                _ => e,
            })?;

        let now = Utc::now().naive_utc();
        self.save(NewConnectionRecord {
            id: Uuid::new_v4().to_string(),
            user_id: user_id.to_string(),
            provider: "yahoo".to_string(),
            access_token: token,
            refresh_token: None,
            expires_at: None,
            sync_cursor: None,
            created_at: now,
            updated_at: now,
            email: Some(username.to_string()),
            caldav_url: Some(server.to_string()),
            two_way: false,
            can_write: true,
        })
    }

    /// Stores a new connection and makes the calendar its events will sync into. Made now rather
    /// than on the first sync so the account shows up at once, in the calendar list and in
    /// Settings, with a colour the user can change before any event has arrived.
    ///
    /// Signing in again to the same account leaves two-way sync as it was, and what was changed
    /// here in the meantime is still sent. Anything known about a different account is forgotten:
    /// its events must not be looked for, or deleted, in this one.
    pub(super) fn save(&self, mut record: NewConnectionRecord) -> Result<ConnectionResponse, ApiError> {
        let before = self.repo.find_by_user_provider(&record.user_id, &record.provider)?;
        match before.filter(|b| same_account(b, &record)) {
            Some(before) if before.two_way => {
                record.two_way = record.can_write;
                record.created_at = before.created_at;
            }
            _ => self.events_repo.transaction(|conn| {
                links::drop_account(conn, &record.user_id, &record.provider)
            })?,
        }
        let saved = self.repo.upsert(record)?;
        self.events_repo
            .provider_calendar_id(&saved.user_id, &saved.provider)?;
        Ok(conn_to_response(saved))
    }

    // ── Disconnect ────────────────────────────────────────────────────────────

    pub fn disconnect(
        &self,
        user: &AuthenticatedUser,
        connection_id: &str,
    ) -> Result<(), ApiError> {
        let conn = self.repo.find_by_id(connection_id, &user.user_id)?;
        self.repo.delete(connection_id, &user.user_id)?;
        self.events_repo
            .transaction(|db| links::drop_account(db, &conn.user_id, &conn.provider))
    }

    // ── Two-way sync ──────────────────────────────────────────────────────────

    /// Turns two-way sync on or off. Without permission to change events, answers with where to
    /// ask for it, and it is turned on when that comes back.
    pub async fn set_two_way(
        &self,
        user: &AuthenticatedUser,
        connection_id: &str,
        enabled: bool,
        origin: Option<&str>,
    ) -> Result<TwoWayResponse, ApiError> {
        let running = self.lock_for(connection_id);
        let _one = running.lock().await;
        let conn = self.repo.find_by_id(connection_id, &user.user_id)?;
        if enabled && !two_way_available(&conn.provider) {
            return Err(ApiError::bad_request("This account’s calendar can’t be synced both ways yet"));
        }
        if enabled && !conn.can_write {
            let auth_url = match conn.provider.as_str() {
                "outlook" => self.outlook_auth_url(&user.user_id, origin, true, true)?,
                _ => self.google_auth_url(&user.user_id, origin, true, true)?,
            };
            return Ok(TwoWayResponse { connection: conn_to_response(conn), auth_url: Some(auth_url) });
        }
        if conn.two_way != enabled {
            self.repo.set_two_way(&conn, enabled)?;
        }
        let conn = self.repo.find_by_id(connection_id, &user.user_id)?;
        Ok(TwoWayResponse { connection: conn_to_response(conn), auth_url: None })
    }

    fn lock_for(&self, connection_id: &str) -> Arc<tokio::sync::Mutex<()>> {
        let mut running = self.running.lock().unwrap();
        // Nobody holds these any more.
        running.retain(|_, lock| Arc::strong_count(lock) > 1);
        running.entry(connection_id.to_string()).or_default().clone()
    }

    /// Syncs one connection, after any sync of it already running. `None` if it has been
    /// disconnected since `conn` was read.
    async fn sync_alone(&self, conn: ConnectionRecord, only_send: bool) -> Result<Option<usize>, ApiError> {
        let running = self.lock_for(&conn.id);
        let _one = running.lock().await;
        // The sync that was running may have changed its tokens and cursor.
        let conn = match self.repo.find_by_id(&conn.id, &conn.user_id) {
            Ok(conn) => conn,
            Err(e) if e.status == 404 => return Ok(None),
            Err(e) => return Err(e),
        };
        if only_send {
            if !conn.two_way {
                return Ok(None);
            }
            return self.sync_two_way(conn, true).await.map(Some);
        }
        self.sync_connection(conn).await.map(Some)
    }

    /// Sends changes made here a few seconds after they are made, for as long as the server runs.
    /// It looks for changed events rather than being told of them, so that nothing that changes
    /// an event has to know about this.
    pub async fn run_sender(self: Arc<Self>) {
        let mut tick = tokio::time::interval(std::time::Duration::from_secs(10));
        tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        loop {
            tick.tick().await;
            self.send_changes().await;
        }
    }

    pub(super) async fn send_changes(&self) {
        let waiting = match self.repo.with_changes() {
            Ok(waiting) => waiting,
            Err(e) => return tracing::error!("Looking for calendar changes to send failed: {:?}", e),
        };
        for conn in waiting {
            let (id, provider) = (conn.id.clone(), conn.provider.clone());
            if let Err(e) = self.sync_alone(conn, true).await {
                // Tried again by the next sweep, or after the next change.
                tracing::warn!(connection_id = %id, "Sending changes to {} failed: {}", provider, e);
            }
        }
    }

    async fn sync_two_way(&self, conn: ConnectionRecord, only_send: bool) -> Result<usize, ApiError> {
        // First, so that a failure isn't tried again every few seconds, and so that a change made
        // while this runs is.
        self.repo.set_pushed_at(&conn.id, Utc::now().naive_utc())?;
        match conn.provider.as_str() {
            "google" => {
                let remote = two_way::google::Google {
                    http: &self.http,
                    api: &self.google_api,
                    access_token: self.google_token(&conn).await?,
                };
                self.both_ways(conn, &remote, only_send).await
            }
            "outlook" => {
                let remote = two_way::outlook::Outlook {
                    http: &self.http,
                    api: &self.outlook_api,
                    access_token: self.outlook_token(&conn).await?,
                    known: self.events_repo.read(|db| links::series_or_not(db, &conn.user_id, &conn.provider))?,
                };
                self.both_ways(conn, &remote, only_send).await
            }
            "apple" => self.caldav_both_ways::<two_way::caldav::Apple>(conn, only_send).await,
            "yahoo" => self.caldav_both_ways::<two_way::caldav::Yahoo>(conn, only_send).await,
            other => {
                tracing::warn!("{} doesn't sync both ways", other);
                Ok(0)
            }
        }
    }

    async fn caldav_both_ways<S: two_way::caldav::Server>(
        &self,
        conn: ConnectionRecord,
        only_send: bool,
    ) -> Result<usize, ApiError> {
        let (server, home) = caldav_server(&conn);
        let hrefs = self.events_repo.read(|db| links::hrefs(db, &conn.user_id, &conn.provider))?;
        let emails = [caldav::decode_credentials(&conn.access_token).map(|(username, _)| username), conn.email.clone()];
        let remote = two_way::caldav::CalDav::<S>::new(
            &self.http,
            server,
            home,
            conn.access_token.clone(),
            emails.into_iter().flatten().collect(),
            hrefs,
        );
        self.both_ways(conn, &remote, only_send).await
    }

    async fn both_ways<R: two_way::Remote>(
        &self,
        conn: ConnectionRecord,
        remote: &R,
        only_send: bool,
    ) -> Result<usize, ApiError> {
        let account = engine::Account {
            calendar_id: self.events_repo.provider_calendar_id(&conn.user_id, &conn.provider)?,
            user_id: conn.user_id.clone(),
            provider: conn.provider.clone(),
            connected_at: conn.created_at,
        };
        let mut cursor = conn.sync_cursor.clone();
        let mut synced = 0;
        let mut refused = None;
        // With no cursor nothing has come in yet, and what is there has to be known first.
        let mut read_first = !only_send || cursor.is_none();
        // Again when something changed there in between. If it keeps changing, the next sync goes on.
        for _ in 0..3 {
            if read_first {
                let pull = remote.pull(cursor.as_deref()).await?;
                synced += engine::receive(&self.events_repo, &account, &pull)?;
                if pull.cursor.is_some() {
                    self.repo.update_sync_cursor(&conn.id, pull.cursor.clone())?;
                    cursor = pull.cursor;
                }
            }
            let sent = engine::send(&self.events_repo, remote, &account).await?;
            synced += sent.synced;
            refused = sent.refused.or(refused);
            if !sent.behind {
                break;
            }
            read_first = true;
        }
        if refused.is_some() || (synced > 0 && conn.write_error.is_some()) {
            self.repo.set_write_error(&conn.id, refused.as_deref())?;
        }
        Ok(synced)
    }

    // ── Sync trigger ──────────────────────────────────────────────────────────

    pub async fn trigger_sync(
        &self,
        user: &AuthenticatedUser,
        req: TriggerSyncRequest,
    ) -> Result<usize, ApiError> {
        let connections = if let Some(id) = req.connection_id {
            vec![self.repo.find_by_id(&id, &user.user_id)?]
        } else {
            self.repo.find_by_user(&user.user_id)?
        };

        // Every connection is tried, but a failure is returned rather than a count: reporting
        // "Synced 0 events" for a sync that never reached the server is how a broken one hid.
        let mut total = 0usize;
        let mut failure = None;
        for conn in connections {
            let provider = conn.provider.clone();
            match self.sync_alone(conn, false).await {
                Ok(n) => total += n.unwrap_or(0),
                Err(e) => {
                    tracing::error!("{} sync error: {:?}", provider, e);
                    failure = Some(e);
                }
            }
        }

        match failure {
            Some(e) => Err(e),
            None => Ok(total),
        }
    }

    // ── Background sync ───────────────────────────────────────────────────────

    /// Pulls every user's connections, as the periodic sweep does. One that fails is logged and
    /// the rest carry on; nobody is waiting on the answer, so a dead sign-in is only a warning
    /// until its owner reconnects it. Returns the events synced and the connections that failed.
    pub async fn sync_all(&self) -> Result<(usize, usize), ApiError> {
        let mut synced = 0usize;
        let mut failed = 0usize;
        for conn in self.repo.find_all()? {
            let (id, user_id, provider) =
                (conn.id.clone(), conn.user_id.clone(), conn.provider.clone());
            match self.sync_alone(conn, false).await {
                Ok(n) => synced += n.unwrap_or(0),
                Err(e) => {
                    failed += 1;
                    tracing::warn!(
                        connection_id = %id,
                        user_id = %user_id,
                        "Background {} sync failed: {}",
                        provider,
                        e
                    );
                }
            }
        }
        Ok((synced, failed))
    }

    // ── Internal sync ─────────────────────────────────────────────────────────

    async fn sync_connection(&self, conn: ConnectionRecord) -> Result<usize, ApiError> {
        if conn.two_way {
            return self.sync_two_way(conn, false).await;
        }
        match conn.provider.as_str() {
            "google" => self.sync_google(conn).await,
            "outlook" => self.sync_outlook(conn).await,
            "apple" | "yahoo" => self.sync_caldav(conn).await,
            other => {
                tracing::warn!("Unknown provider: {}", other);
                Ok(0)
            }
        }
    }

    /// An access token that works, refreshed if it has to be.
    async fn google_token(&self, conn: &ConnectionRecord) -> Result<String, ApiError> {
        let (access_token, new_expiry, new_refresh) = google::ensure_valid_token(
            &self.oauth,
            &self.http,
            &conn.access_token,
            conn.refresh_token.as_deref(),
            conn.expires_at,
        )
        .await?;

        if new_expiry.is_some() || new_refresh.is_some() {
            self.repo.update_tokens(
                &conn.id,
                access_token.clone(),
                new_refresh.or(conn.refresh_token.clone()),
                new_expiry.or(conn.expires_at),
            )?;
        }
        Ok(access_token)
    }

    async fn sync_google(&self, conn: ConnectionRecord) -> Result<usize, ApiError> {
        let access_token = self.google_token(&conn).await?;
        let fetch = |cursor| google::fetch_events(&self.http, &self.google_api, &access_token, cursor, true);
        let google::Fetched { events, next_sync_token: next_cursor, window } =
            match fetch(conn.sync_cursor.as_deref()).await {
                Ok(r) => r,
                Err(e) if e.code == google::SYNC_TOKEN_EXPIRED => {
                    // Reset cursor and do full sync
                    self.repo.update_sync_cursor(&conn.id, None)?;
                    fetch(None).await?
                }
                Err(e) => return Err(e),
            };
        let present: std::collections::HashSet<String> = events.iter().map(|e| e.id.clone()).collect();

        tracing::info!(
            "Google sync: {} events for user {}",
            events.len(),
            conn.user_id
        );

        let calendar_id = self
            .events_repo
            .provider_calendar_id(&conn.user_id, "google")?;
        let now = Utc::now().naive_utc();
        let mut count = 0usize;
        for ev in events {
            if ev.status.as_deref() == Some("cancelled") {
                self.events_repo
                    .delete_by_external(&conn.user_id, "google", &ev.id)
                    .ok();
                continue;
            }

            let Some((start, all_day)) = ev.start.as_ref().and_then(google::parse_google_dt) else {
                continue;
            };
            let Some((end, _)) = ev.end.as_ref().and_then(google::parse_google_dt) else {
                continue;
            };

            let availability = Availability::from_google(
                ev.transparency.as_deref(),
                ev.event_type.as_deref(),
                ev.own_response(),
            );
            let rrule = ev.recurrence.and_then(|rules| {
                rules
                    .into_iter()
                    .find(|r| r.starts_with("RRULE:"))
                    .map(|r| r["RRULE:".len()..].to_string())
            });

            let record = NewEventRecord {
                id: Uuid::new_v4().to_string(),
                user_id: conn.user_id.clone(),
                title: ev.summary.unwrap_or_else(|| "(No title)".to_string()),
                description: ev.description,
                start_time: start,
                end_time: end,
                all_day,
                location: ev.location,
                recurrence_rule: rrule,
                external_id: Some(ev.id),
                source: "google".to_string(),
                created_at: now,
                updated_at: now,
                timezone: None,
                recurring_event_id: None,
                original_start_time: None,
                cancelled: false,
                calendar_id: Some(calendar_id.clone()),
                availability: availability.as_str().to_string(),
            };

            self.events_repo
                .upsert_from_sync(&conn.user_id, "google", record)?;
            count += 1;
        }

        // Read in full, whatever isn't there has been deleted: while a sync token had expired, or
        // as the one event for a series that two-way sync kept.
        if let Some(window) = window {
            self.events_repo.delete_missing_from_sync(
                &conn.user_id,
                "google",
                conn.created_at,
                window,
                &present,
            )?;
        }

        if next_cursor.is_some() {
            self.repo.update_sync_cursor(&conn.id, next_cursor)?;
        }

        Ok(count)
    }

    /// An access token that works, refreshed if it has to be.
    async fn outlook_token(&self, conn: &ConnectionRecord) -> Result<String, ApiError> {
        let (access_token, new_expiry, new_refresh) = outlook::ensure_valid_token(
            &self.oauth,
            &self.http,
            &conn.access_token,
            conn.refresh_token.as_deref(),
            conn.expires_at,
            conn.can_write,
        )
        .await?;

        if new_expiry.is_some() || new_refresh.is_some() {
            self.repo.update_tokens(
                &conn.id,
                access_token.clone(),
                new_refresh.or(conn.refresh_token.clone()),
                new_expiry.or(conn.expires_at),
            )?;
        }
        Ok(access_token)
    }

    async fn sync_outlook(&self, conn: ConnectionRecord) -> Result<usize, ApiError> {
        let access_token = self.outlook_token(&conn).await?;
        let outlook::Fetched { events, next_link: next_cursor, window } =
            outlook::fetch_events(&self.http, &self.outlook_api, &access_token, conn.sync_cursor.as_deref()).await?;

        tracing::info!(
            "Outlook sync: {} events for user {}",
            events.len(),
            conn.user_id
        );

        let calendar_id = self
            .events_repo
            .provider_calendar_id(&conn.user_id, "outlook")?;
        let now = Utc::now().naive_utc();
        let mut count = 0usize;
        let present: std::collections::HashSet<String> = events.iter().map(|e| e.id.clone()).collect();
        for ev in events {
            if outlook::is_removed(&ev) {
                self.events_repo
                    .delete_by_external(&conn.user_id, "outlook", &ev.id)
                    .ok();
                continue;
            }

            let Some(start) = ev.start.as_ref().and_then(outlook::parse_outlook_dt) else {
                continue;
            };
            let Some(end) = ev.end.as_ref().and_then(outlook::parse_outlook_dt) else {
                continue;
            };

            let availability = Availability::from_outlook(ev.show_as.as_deref());
            let record = NewEventRecord {
                id: Uuid::new_v4().to_string(),
                user_id: conn.user_id.clone(),
                title: ev.subject.unwrap_or_else(|| "(No title)".to_string()),
                description: ev.body_preview,
                start_time: start,
                end_time: end,
                all_day: ev.is_all_day.unwrap_or(false),
                location: ev.location.and_then(|l| l.display_name),
                recurrence_rule: None, // Outlook uses structured recurrence, not RRULE
                external_id: Some(ev.id),
                source: "outlook".to_string(),
                created_at: now,
                updated_at: now,
                timezone: None,
                recurring_event_id: None,
                original_start_time: None,
                cancelled: false,
                calendar_id: Some(calendar_id.clone()),
                availability: availability.as_str().to_string(),
            };

            self.events_repo
                .upsert_from_sync(&conn.user_id, "outlook", record)?;
            count += 1;
        }

        // As for Google.
        if let Some(window) = window {
            self.events_repo.delete_missing_from_sync(
                &conn.user_id,
                "outlook",
                conn.created_at,
                window,
                &present,
            )?;
        }

        if next_cursor.is_some() {
            self.repo.update_sync_cursor(&conn.id, next_cursor)?;
        }

        Ok(count)
    }

    async fn sync_caldav(&self, conn: ConnectionRecord) -> Result<usize, ApiError> {
        let (server, home) = caldav_server(&conn);
        let fetched = caldav::fetch_events(&self.http, &server, &conn.access_token, home).await?;

        tracing::info!(
            "{} CalDAV sync: {} events for user {}",
            conn.provider,
            fetched.events.len(),
            conn.user_id
        );

        let present: std::collections::HashSet<String> =
            fetched.events.iter().flat_map(external_ids).collect();
        let count = self.store_caldav(&conn.user_id, &conn.provider, fetched.events)?;

        // CalDAV has no word for a deleted event: it is just no longer there.
        if fetched.complete {
            let gone = self.events_repo.delete_missing_from_sync(
                &conn.user_id,
                &conn.provider,
                conn.created_at,
                (fetched.from, fetched.until),
                &present,
            )?;
            if gone > 0 {
                tracing::info!("{} CalDAV sync: {} events are gone", conn.provider, gone);
            }
        }
        Ok(count)
    }

    /// Writes what a CalDAV sync fetched: series and one-offs, then their exceptions.
    fn store_caldav(
        &self,
        user_id: &str,
        provider: &str,
        events: Vec<caldav::CalDavEvent>,
    ) -> Result<usize, ApiError> {
        let calendar_id = self.events_repo.provider_calendar_id(user_id, provider)?;
        let now = Utc::now().naive_utc();
        let SyncedSeries { events, exceptions } = caldav_records(user_id, provider, &calendar_id, events, now);

        // Series and one-off events first, so their exceptions have a row to point at.
        let mut count = 0usize;
        let mut ids = std::collections::HashMap::new();
        for (uid, record) in events {
            match record {
                Some(record) => {
                    let id = self
                        .events_repo
                        .upsert_from_sync(user_id, provider, record)?;
                    ids.insert(uid, id);
                    count += 1;
                }
                None => {
                    self.events_repo
                        .delete_by_external(user_id, provider, &uid)
                        .ok();
                }
            }
        }
        for (uid, mut record) in exceptions {
            // One whose series the server didn't send is kept as an event of its own.
            match ids.get(&uid) {
                Some(series) => record.recurring_event_id = Some(series.clone()),
                None => {
                    record.original_start_time = None;
                    if record.cancelled {
                        continue;
                    }
                }
            }
            self.events_repo
                .upsert_from_sync(user_id, provider, record)?;
        }

        Ok(count)
    }
}

// ── CalDAV records ────────────────────────────────────────────────────────────

/// A CalDAV account's events as rows: each series or one-off by its UID (`None` for one the server
/// reports cancelled), then the series' exceptions. An exception shares its series' UID, as RFC
/// 5545 has it, so it is keyed by the UID and the occurrence it replaces; without that, every
/// edited occurrence overwrote its whole series. Its `recurring_event_id` is left for the caller,
/// who knows the series' row.
struct SyncedSeries {
    events: Vec<(String, Option<NewEventRecord>)>,
    exceptions: Vec<(String, NewEventRecord)>,
}

/// The key of one occurrence of the series `uid`.
fn occurrence_key(uid: &str, at: chrono::NaiveDateTime) -> String {
    format!("{}#{}", uid, at.format("%Y%m%dT%H%M%SZ"))
}

/// Every key `caldav_records` files `ev` under.
fn external_ids(ev: &caldav::CalDavEvent) -> Vec<String> {
    match ev.recurrence_id {
        Some(original) => vec![occurrence_key(&ev.uid, original)],
        None => std::iter::once(ev.uid.clone())
            .chain(ev.exdates.iter().map(|&at| occurrence_key(&ev.uid, at)))
            .collect(),
    }
}

fn caldav_records(
    user_id: &str,
    provider: &str,
    calendar_id: &str,
    synced: Vec<caldav::CalDavEvent>,
    now: chrono::NaiveDateTime,
) -> SyncedSeries {
    let record = |ev: &caldav::CalDavEvent, external_id: String| NewEventRecord {
        id: Uuid::new_v4().to_string(),
        user_id: user_id.to_string(),
        title: ev.summary.clone().unwrap_or_else(|| "(No title)".to_string()),
        description: ev.description.clone(),
        start_time: ev.start,
        end_time: ev.end,
        all_day: ev.all_day,
        location: ev.location.clone(),
        recurrence_rule: None,
        external_id: Some(external_id),
        source: provider.to_string(),
        created_at: now,
        updated_at: now,
        timezone: ev.timezone.clone(),
        recurring_event_id: None,
        original_start_time: None,
        cancelled: false,
        calendar_id: Some(calendar_id.to_string()),
        availability: ev.availability.as_str().to_string(),
    };

    let mut out = SyncedSeries {
        events: Vec::new(),
        exceptions: Vec::new(),
    };
    for ev in &synced {
        if let Some(original) = ev.recurrence_id {
            let mut exception = record(ev, occurrence_key(&ev.uid, original));
            exception.original_start_time = Some(original);
            exception.cancelled = ev.cancelled;
            out.exceptions.push((ev.uid.clone(), exception));
            continue;
        }
        if ev.cancelled {
            out.events.push((ev.uid.clone(), None));
            continue;
        }
        let mut series = record(ev, ev.uid.clone());
        series.recurrence_rule = ev.rrule.clone();
        out.events.push((ev.uid.clone(), Some(series)));

        // A deleted occurrence is a cancelled exception, as the clients' own deletes are; it
        // keeps the series' fields and length, moved to the occurrence.
        if ev.rrule.is_some() {
            let length = ev.end - ev.start;
            for &at in &ev.exdates {
                let mut cancelled = record(ev, occurrence_key(&ev.uid, at));
                cancelled.start_time = at;
                cancelled.end_time = at + length;
                cancelled.original_start_time = Some(at);
                cancelled.cancelled = true;
                out.exceptions.push((ev.uid.clone(), cancelled));
            }
        }
    }
    out
}

// ── Helper ────────────────────────────────────────────────────────────────────

/// A CalDAV account's server, and where to look for its calendars if the server doesn't say.
fn caldav_server(conn: &ConnectionRecord) -> (String, Option<url::Url>) {
    let yahoo = conn.provider == "yahoo";
    let default = if yahoo { caldav::YAHOO_URL } else { caldav::ICLOUD_URL };
    let server = conn.caldav_url.clone().unwrap_or_else(|| default.to_string());
    let home = caldav::decode_credentials(&conn.access_token)
        .filter(|_| yahoo)
        .and_then(|(username, _)| caldav::yahoo_home(&server, &username));
    (server, home)
}

/// Whether `new` signs in to the account that `old` did. When that can't be told, it doesn't.
fn same_account(old: &ConnectionRecord, new: &NewConnectionRecord) -> bool {
    let who = |token: &str, email: &Option<String>| match caldav::decode_credentials(token) {
        Some((username, _)) if matches!(new.provider.as_str(), "apple" | "yahoo") => Some(username),
        _ => email.clone(),
    };
    let old_one = who(&old.access_token, &old.email);
    old_one.is_some() && old_one == who(&new.access_token, &new.email)
}

fn conn_to_response(r: ConnectionRecord) -> ConnectionResponse {
    let two_way_available = two_way_available(&r.provider);
    ConnectionResponse {
        id: r.id,
        provider: r.provider,
        email: r.email,
        caldav_url: r.caldav_url,
        two_way: r.two_way,
        two_way_available,
        write_error: r.write_error,
        expires_at: r
            .expires_at
            .map(|dt| dt.format("%Y-%m-%dT%H:%M:%SZ").to_string()),
        sync_cursor: r.sync_cursor,
        created_at: r.created_at.format("%Y-%m-%dT%H:%M:%SZ").to_string(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::calendar::calendars::model::{CONNECTION, CalendarRecord};
    use crate::schema::calendars;
    use diesel::prelude::*;
    use diesel::r2d2::{ConnectionManager, Pool};
    use diesel_migrations::MigrationHarness;

    type TestPool = Pool<ConnectionManager<SqliteConnection>>;

    fn service() -> (ConnectionsService, TestPool) {
        // One connection, so the `:memory:` database persists across calls.
        let pool = Pool::builder()
            .max_size(1)
            .build(ConnectionManager::<SqliteConnection>::new(":memory:"))
            .expect("pool");
        pool.get()
            .unwrap()
            .run_pending_migrations(crate::MIGRATIONS)
            .expect("migrations");
        let oauth = OAuthConfig {
            google_client_id: None,
            google_client_secret: None,
            google_redirect_uri: None,
            outlook_client_id: None,
            outlook_client_secret: None,
            outlook_redirect_uri: None,
            base_url: "http://localhost:8080".into(),
        };
        let svc = ConnectionsService::new(
            Arc::new(ConnectionsRepository::new(pool.clone())),
            Arc::new(EventsRepository::new(pool.clone())),
            oauth,
        );
        (svc, pool)
    }

    fn record(user_id: &str, provider: &str) -> NewConnectionRecord {
        let now = Utc::now().naive_utc();
        NewConnectionRecord {
            id: Uuid::new_v4().to_string(),
            user_id: user_id.into(),
            provider: provider.into(),
            access_token: "token".into(),
            refresh_token: None,
            expires_at: None,
            sync_cursor: None,
            created_at: now,
            updated_at: now,
            email: None,
            caldav_url: None,
            two_way: false,
            can_write: true,
        }
    }

    fn provider_calendars(pool: &TestPool, user_id: &str) -> Vec<CalendarRecord> {
        calendars::table
            .filter(calendars::user_id.eq(user_id))
            .filter(calendars::kind.eq(CONNECTION))
            .select(CalendarRecord::as_select())
            .load(&mut pool.get().unwrap())
            .unwrap()
    }

    #[test]
    fn connecting_makes_the_providers_calendar_before_any_sync() {
        let (svc, pool) = service();
        svc.save(record("u1", "apple")).unwrap();
        let made = provider_calendars(&pool, "u1");
        assert_eq!(made.len(), 1);
        assert_eq!(made[0].source.as_deref(), Some("apple"));
        assert_eq!(made[0].name, "Apple Calendar");
    }

    #[test]
    fn reconnecting_keeps_the_calendar_and_its_colour() {
        let (svc, pool) = service();
        svc.save(record("u1", "google")).unwrap();
        let id = provider_calendars(&pool, "u1")[0].id.clone();
        diesel::update(calendars::table.filter(calendars::id.eq(&id)))
            .set(calendars::color.eq("#8b5cf6"))
            .execute(&mut pool.get().unwrap())
            .unwrap();

        svc.save(record("u1", "google")).unwrap();
        let after = provider_calendars(&pool, "u1");
        assert_eq!(after.len(), 1);
        assert_eq!(after[0].id, id);
        assert_eq!(after[0].color, "#8b5cf6");
    }

    #[test]
    fn the_background_sync_sees_every_users_connections() {
        let (svc, _pool) = service();
        svc.save(record("u1", "google")).unwrap();
        svc.save(record("u1", "apple")).unwrap();
        svc.save(record("u2", "outlook")).unwrap();
        let mut all: Vec<_> = svc
            .repo
            .find_all()
            .unwrap()
            .into_iter()
            .map(|c| (c.user_id, c.provider))
            .collect();
        all.sort();
        assert_eq!(
            all,
            [("u1", "apple"), ("u1", "google"), ("u2", "outlook")]
                .map(|(u, p)| (u.to_string(), p.to_string()))
        );
    }

    fn at(s: &str) -> chrono::NaiveDateTime {
        chrono::NaiveDateTime::parse_from_str(s, "%Y-%m-%d %H:%M").unwrap()
    }

    fn caldav(uid: &str, title: &str, start: &str, end: &str) -> caldav::CalDavEvent {
        caldav::CalDavEvent {
            uid: uid.into(),
            summary: Some(title.into()),
            description: None,
            location: None,
            start: at(start),
            end: at(end),
            all_day: false,
            rrule: None,
            cancelled: false,
            timezone: Some("America/Los_Angeles".into()),
            recurrence_id: None,
            exdates: Vec::new(),
            availability: Default::default(),
        }
    }

    fn icloud() -> Vec<caldav::CalDavEvent> {
        let mut series = caldav("s", "Standup", "2026-10-06 19:00", "2026-10-06 20:00");
        series.rrule = Some("FREQ=WEEKLY".into());
        series.exdates = vec![at("2026-10-13 19:00")];
        let mut moved = caldav("s", "Standup (moved)", "2026-10-20 22:00", "2026-10-20 23:00");
        moved.recurrence_id = Some(at("2026-10-20 19:00"));
        vec![series, moved, caldav("one", "Dentist", "2026-10-22 17:00", "2026-10-22 18:00")]
    }

    #[test]
    fn an_icloud_series_keeps_its_rule_and_its_exceptions_point_at_it() {
        use crate::schema::events;
        let (svc, pool) = service();
        // Twice: a second sync updates the same rows rather than adding more.
        assert_eq!(svc.store_caldav("u1", "apple", icloud()).unwrap(), 2);
        assert_eq!(svc.store_caldav("u1", "apple", icloud()).unwrap(), 2);

        type Row = (
            String,
            String,
            Option<String>,
            Option<String>,
            Option<chrono::NaiveDateTime>,
            bool,
        );
        let rows: Vec<Row> = events::table
            .filter(events::user_id.eq("u1"))
            .order(events::start_time.asc())
            .select((
                events::id,
                events::title,
                events::recurrence_rule,
                events::recurring_event_id,
                events::original_start_time,
                events::cancelled,
            ))
            .load(&mut pool.get().unwrap())
            .unwrap();
        assert_eq!(rows.len(), 4, "{rows:?}");
        let series = rows.iter().find(|r| r.2.is_some()).unwrap();
        assert_eq!(series.1, "Standup", "the edited occurrence didn't overwrite its series");

        let deleted = rows.iter().find(|r| r.5).unwrap();
        assert_eq!(deleted.3.as_ref(), Some(&series.0));
        assert_eq!(deleted.4, Some(at("2026-10-13 19:00")));

        let moved = rows.iter().find(|r| r.1 == "Standup (moved)").unwrap();
        assert_eq!(moved.3.as_ref(), Some(&series.0));
        assert_eq!(moved.4, Some(at("2026-10-20 19:00")));
        assert!(moved.2.is_none(), "an exception never repeats");

        let one_off = rows.iter().find(|r| r.1 == "Dentist").unwrap();
        assert!(one_off.3.is_none() && one_off.4.is_none());
    }

    #[test]
    fn the_backfill_gives_an_unsynced_connection_its_calendar_once() {
        let (svc, pool) = service();
        // Connected before calendars were made on connect: a row and no calendar.
        svc.repo.upsert(record("u1", "apple")).unwrap();
        svc.save(record("u2", "google")).unwrap();
        assert!(provider_calendars(&pool, "u1").is_empty());

        let backfill = include_str!(
            "../../../migrations/00144_calendar__2026-10-21-000000_backfill_connection_calendars/up.sql"
        );
        for _ in 0..2 {
            diesel::sql_query(backfill)
                .execute(&mut pool.get().unwrap())
                .unwrap();
        }
        let made = provider_calendars(&pool, "u1");
        assert_eq!(made.len(), 1);
        assert_eq!(made[0].source.as_deref(), Some("apple"));
        assert_eq!(made[0].color, "#f97316");
        assert_eq!(
            provider_calendars(&pool, "u2").len(),
            1,
            "one it already had is left alone"
        );
    }

    // ── Yahoo, over HTTP ──────────────────────────────────────────────────────

    /// A stand-in for Yahoo: `ada@yahoo.com` with the app password `abcdefgh`, one calendar whose
    /// events are whatever `ics` holds. With `walkable` off it answers only below the calendar
    /// home, as a server that doesn't name one would.
    #[derive(Clone)]
    struct Yahoo {
        ics: Arc<std::sync::Mutex<Vec<String>>>,
        walkable: bool,
        broken: Arc<std::sync::atomic::AtomicBool>,
    }

    async fn yahoo_answers(
        req: actix_web::HttpRequest,
        yahoo: actix_web::web::Data<Yahoo>,
    ) -> actix_web::HttpResponse {
        use actix_web::HttpResponse;
        let auth = req.headers().get("authorization").and_then(|h| h.to_str().ok());
        let expected = format!("Basic {}", caldav::encode_credentials("ada@yahoo.com", "abcdefgh"));
        if auth != Some(expected.as_str()) {
            return HttpResponse::Unauthorized().finish();
        }
        let answer = |inner: String| {
            HttpResponse::build(actix_web::http::StatusCode::from_u16(207).unwrap()).body(format!(
                r#"<?xml version="1.0"?><D:multistatus xmlns:D="DAV:" xmlns:C="urn:ietf:params:xml:ns:caldav">{inner}</D:multistatus>"#
            ))
        };
        let response = |href: &str, prop: &str| {
            format!("<D:response><D:href>{href}</D:href><D:propstat><D:prop>{prop}</D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response>")
        };
        let home = "/dav/ada%40yahoo.com/Calendar/";
        let path = req.path().replace('@', "%40");
        match (req.method().as_str(), path.as_str()) {
            ("PROPFIND", "/") if yahoo.walkable => answer(response(
                "/",
                "<D:current-user-principal><D:href>/principals/users/ada</D:href></D:current-user-principal>",
            )),
            ("PROPFIND", "/principals/users/ada") if yahoo.walkable => answer(response(
                "/principals/users/ada",
                &format!("<C:calendar-home-set><D:href>{home}</D:href></C:calendar-home-set>"),
            )),
            ("PROPFIND", p) if p == home => answer(
                response(home, "<D:resourcetype><D:collection/></D:resourcetype>")
                    + &response(
                        &format!("{home}ada/"),
                        r#"<D:resourcetype><D:collection/><C:calendar/></D:resourcetype><C:supported-calendar-component-set><C:comp name="VEVENT"/></C:supported-calendar-component-set>"#,
                    ),
            ),
            ("REPORT", _) if yahoo.broken.load(std::sync::atomic::Ordering::Relaxed) => {
                HttpResponse::InternalServerError().finish()
            }
            ("REPORT", _) => answer(
                yahoo.ics.lock().unwrap()
                    .iter()
                    .enumerate()
                    .map(|(i, ics)| response(&format!("{home}ada/{i}.ics"), &format!("<C:calendar-data><![CDATA[{ics}]]></C:calendar-data>")))
                    .collect(),
            ),
            _ => HttpResponse::NotFound().finish(),
        }
    }

    fn yahoo(walkable: bool) -> (Yahoo, String) {
        use actix_web::{web, App, HttpServer};
        let state = Yahoo {
            ics: Arc::new(std::sync::Mutex::new(Vec::new())),
            walkable,
            broken: Default::default(),
        };
        let shared = state.clone();
        let server = HttpServer::new(move || {
            App::new()
                .app_data(web::Data::new(shared.clone()))
                .default_service(web::to(yahoo_answers))
        })
        .workers(1)
        // It refuses requests without reading them, which closes the connection: a client about to
        // use that one again would find it gone.
        .keep_alive(actix_web::http::KeepAlive::Disabled)
        .bind("127.0.0.1:0")
        .unwrap();
        let url = format!("http://{}", server.addrs()[0]);
        actix_web::rt::spawn(server.run());
        (state, url)
    }

    fn ics(uid: &str, title: &str, day: chrono::NaiveDate, extra: &str) -> String {
        let d = day.format("%Y%m%d");
        format!("BEGIN:VCALENDAR\r\nVERSION:2.0\r\nBEGIN:VEVENT\r\nUID:{uid}\r\nSUMMARY:{title}\r\nDTSTART:{d}T170000Z\r\nDTEND:{d}T180000Z\r\n{extra}END:VEVENT\r\nEND:VCALENDAR\r\n")
    }

    fn sign_in(password: &str) -> ConnectYahooRequest {
        ConnectYahooRequest {
            username: " ada@yahoo.com ".into(),
            password: password.into(),
        }
    }

    fn live_titles(pool: &TestPool) -> Vec<String> {
        use crate::schema::events;
        events::table
            .filter(events::user_id.eq("u1").and(events::deleted_at.is_null()))
            .order(events::title.asc())
            .select(events::title)
            .load(&mut pool.get().unwrap())
            .unwrap()
    }

    async fn sync(svc: &ConnectionsService) -> Result<usize, ApiError> {
        let conn = svc.repo.find_all().unwrap().remove(0);
        svc.sync_connection(conn).await
    }

    #[actix_web::test]
    async fn yahoos_events_follow_what_yahoo_holds() {
        let (svc, pool) = service();
        let (yahoo, url) = yahoo(true);
        let made = svc.connect_yahoo_at(&url, "u1", sign_in("abcd efgh")).await.unwrap();
        assert_eq!((made.provider.as_str(), made.email.as_deref()), ("yahoo", Some("ada@yahoo.com")));
        let calendars = provider_calendars(&pool, "u1");
        assert_eq!((calendars.len(), calendars[0].name.as_str()), (1, "Yahoo Calendar"));

        let today = Utc::now().date_naive();
        let old = today - chrono::Duration::days(500);
        *yahoo.ics.lock().unwrap() = vec![
            ics("a", "Dentist", today, ""),
            ics("b", "Lunch", today, ""),
            ics("c", "Standup", old, "RRULE:FREQ=WEEKLY\r\n"),
            ics("d", "Old course", old, "RRULE:FREQ=WEEKLY;COUNT=60\r\n"),
        ];
        assert_eq!(sync(&svc).await.unwrap(), 4);
        assert_eq!(live_titles(&pool), ["Dentist", "Lunch", "Old course", "Standup"]);

        // Renamed and deleted in Yahoo. The course has run out of the window, so Yahoo stops
        // sending it, and that isn't a deletion.
        *yahoo.ics.lock().unwrap() = vec![ics("a", "Dentist (moved)", today, "")];
        sync(&svc).await.unwrap();
        assert_eq!(live_titles(&pool), ["Dentist (moved)", "Old course"]);
    }

    #[actix_web::test]
    async fn an_incomplete_answer_deletes_nothing() {
        let (svc, pool) = service();
        let (yahoo, url) = yahoo(true);
        svc.connect_yahoo_at(&url, "u1", sign_in("abcdefgh")).await.unwrap();
        let today = Utc::now().date_naive();
        *yahoo.ics.lock().unwrap() = vec![ics("a", "Dentist", today, "")];
        sync(&svc).await.unwrap();

        yahoo.broken.store(true, std::sync::atomic::Ordering::Relaxed);
        assert!(sync(&svc).await.is_err());
        assert_eq!(live_titles(&pool), ["Dentist"]);

        // An event that can't be read may be the one that is missing.
        yahoo.broken.store(false, std::sync::atomic::Ordering::Relaxed);
        *yahoo.ics.lock().unwrap() = vec!["BEGIN:VCALENDAR\r\nBEGIN:VEVENT\r\nUID:a\r\nDTSTART:soon\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n".into()];
        sync(&svc).await.unwrap();
        assert_eq!(live_titles(&pool), ["Dentist"]);
    }

    #[actix_web::test]
    async fn another_accounts_events_outlive_a_reconnect() {
        let (svc, pool) = service();
        let (yahoo, url) = yahoo(true);
        svc.connect_yahoo_at(&url, "u1", sign_in("abcdefgh")).await.unwrap();
        *yahoo.ics.lock().unwrap() = vec![ics("a", "From the old account", Utc::now().date_naive(), "")];
        sync(&svc).await.unwrap();

        let mut conn = svc.repo.find_all().unwrap().remove(0);
        conn.created_at += chrono::Duration::hours(1);
        yahoo.ics.lock().unwrap().clear();
        svc.sync_connection(conn).await.unwrap();
        assert_eq!(live_titles(&pool), ["From the old account"]);
    }

    #[actix_web::test]
    async fn yahoos_calendars_are_found_when_it_does_not_say_where_they_are() {
        let (svc, pool) = service();
        let (yahoo, url) = yahoo(false);
        svc.connect_yahoo_at(&url, "u1", sign_in("abcdefgh")).await.unwrap();
        *yahoo.ics.lock().unwrap() = vec![ics("a", "Dentist", Utc::now().date_naive(), "")];
        assert_eq!(sync(&svc).await.unwrap(), 1);
        assert_eq!(live_titles(&pool), ["Dentist"]);
    }

    #[actix_web::test]
    async fn a_normal_yahoo_password_is_refused_with_what_to_use_instead() {
        let (svc, pool) = service();
        let (_yahoo, url) = yahoo(true);
        let err = svc.connect_yahoo_at(&url, "u1", sign_in("my usual password")).await.err().unwrap();
        assert_eq!(err.status, 400);
        assert!(err.message.contains("app password"), "{}", err.message);
        assert!(svc.repo.find_all().unwrap().is_empty());
        assert!(provider_calendars(&pool, "u1").is_empty());
    }

}
