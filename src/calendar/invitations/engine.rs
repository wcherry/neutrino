//! Tells guests how an event stands whenever that is not what they were last told, and organisers
//! what guests replied.
//!
//! It works from the rows rather than from the edits: each round finds guests whose event has
//! changed since it was last looked at, and compares what they were told with how it is now. So it
//! makes no difference who made the change (the web, a phone, CalDAV, an access token), several
//! quick edits make one message, and stopping the server loses none.

use std::sync::Arc;

use chrono::{Duration, NaiveDateTime, Utc};
use diesel::prelude::*;
use diesel::sql_types::{Integer, Nullable, Text, Timestamp};
use uuid::Uuid;

use super::message::{self, Kind, Letter, Organizer};
use super::store::{self, Invitation, Reply, MAX_ATTEMPTS};
use crate::calendar::dav::store::Series;
use crate::drive::notifications::service::NotificationService;
use crate::schema::{event_invitations, invitation_messages};
use crate::shared::mail::Mailer;
use crate::shared::{ApiError, DbPool};

const PERIOD: std::time::Duration = std::time::Duration::from_secs(5);
/// How long an event must have been left alone before guests are told of a change.
const SETTLE: Duration = Duration::seconds(30);
/// Messages one organiser can cause in a day, unless `INVITATION_DAILY_LIMIT` says otherwise.
const DAILY_LIMIT: i64 = 200;
/// Messages one address is sent in a day, from every organiser here together.
const DAILY_LIMIT_PER_ADDRESS: i64 = 30;

pub struct Engine {
    pool: DbPool,
    mailer: Arc<Mailer>,
    notifications: Arc<NotificationService>,
    base_url: String,
    secret: String,
    daily_limit: i64,
}

/// Something to tell one guest.
struct Notice {
    invitation: Invitation,
    kind: Kind,
    series: Series,
    organizer: Organizer,
    hash: String,
    /// The event's last change when it was read.
    as_of: Option<NaiveDateTime>,
}

struct ReplyNews {
    organizer_id: String,
    event_id: String,
    title: String,
    who: String,
    reply: Reply,
}

#[derive(QueryableByName)]
struct Candidate {
    #[diesel(sql_type = Text)]
    id: String,
    #[diesel(sql_type = Nullable<Timestamp>)]
    changed_at: Option<NaiveDateTime>,
}

impl Engine {
    pub fn new(
        pool: DbPool,
        mailer: Arc<Mailer>,
        notifications: Arc<NotificationService>,
        base_url: String,
        secret: String,
    ) -> Engine {
        let daily_limit = std::env::var("INVITATION_DAILY_LIMIT")
            .ok()
            .and_then(|v| v.parse().ok())
            .unwrap_or(DAILY_LIMIT);
        Engine { pool, mailer, notifications, base_url, secret, daily_limit }
    }

    #[cfg(test)]
    pub fn with_daily_limit(mut self, limit: i64) -> Engine {
        self.daily_limit = limit;
        self
    }

    pub async fn run(self) {
        let engine = Arc::new(self);
        let mut tick = tokio::time::interval(PERIOD);
        tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        loop {
            tick.tick().await;
            if let Err(e) = engine.clone().round(Utc::now().naive_utc()).await {
                tracing::error!(error = ?e, "calendar invitations: a round failed");
            }
        }
    }

    async fn blocking<T: Send + 'static>(
        self: &Arc<Self>,
        f: impl FnOnce(&Engine, &mut SqliteConnection) -> Result<T, ApiError> + Send + 'static,
    ) -> Result<T, ApiError> {
        let engine = self.clone();
        tokio::task::spawn_blocking(move || {
            let mut conn = engine.pool.get().map_err(|e| ApiError::internal(format!("DB pool: {e}")))?;
            let conn: &mut SqliteConnection = &mut conn;
            conn.immediate_transaction(|c| f(&engine, c))
        })
        .await
        .map_err(|e| ApiError::internal(format!("invitations task: {e}")))?
    }

    /// Everything due at `now`.
    pub async fn round(self: Arc<Self>, now: NaiveDateTime) -> Result<(), ApiError> {
        for id in self.blocking(move |_, c| candidates(c, now)).await? {
            // One at a time: each is recorded before the next is sent.
            if let Some(notice) = self.blocking(move |e, c| e.prepare(c, &id, now)).await? {
                let sent = self.deliver(&notice, now).await;
                self.blocking(move |_, c| record(c, &notice, sent, now)).await?;
            }
        }
        for news in self.blocking(|_, c| replies(c)).await? {
            let payload = serde_json::json!({
                "actorName": news.who,
                "eventTitle": news.title,
                "eventId": news.event_id,
                "reply": news.reply.as_str(),
            });
            self.notifications.notify(vec![news.organizer_id], "event_reply", payload).await?;
        }
        Ok(())
    }

    /// What to tell a guest, after bringing their own copy up to date. `None` when they already
    /// know how things stand, or are not to be told.
    fn prepare(&self, c: &mut SqliteConnection, id: &str, now: NaiveDateTime) -> Result<Option<Notice>, ApiError> {
        let Some(i) = store::find(c, id)? else { return Ok(None) };
        let told = i.sent_hash.is_some();
        let Some((name, email)) = store::person(c, &i.organizer_id)? else {
            return Ok(None);
        };
        let organizer = Organizer { name, email };

        let Some(series) = store::open_event(c, &i)? else {
            if let Some(copy) = &i.guest_event_id {
                store::remove_copy(c, copy, now)?;
            }
            let row = store::event_row(c, &i.event_id)?;
            return match row {
                // They were told of it, and it is still to come: they are told it is off.
                Some(e) if told && i.reply() != Reply::Declined && !store::is_over(&e, now) => {
                    let series = Series { master: e, exceptions: vec![], attendees: Default::default() };
                    self.within_limits(c, Notice { invitation: i, kind: Kind::Cancelled, series, organizer, hash: String::new(), as_of: None }, now)
                }
                _ => {
                    withdraw(c, &i.id, now)?;
                    Ok(None)
                }
            };
        };

        // The last change that was read, not the time of reading: an edit takes its time before it
        // is committed, and one that lands just after this would otherwise be passed over.
        let as_of = last_change(c, &i.event_id)?;
        let hash = store::content_hash(&series);
        if i.sent_hash.as_deref() == Some(&hash) {
            looked_at(c, &i.id, &hash, as_of)?;
            return Ok(None);
        }
        let kind = if told || i.reply() != Reply::Pending { Kind::Changed } else { Kind::Invited };
        if let (Some(user_id), true) = (&i.user_id, i.reply().coming()) {
            // A series split in two gives its guests a second copy, showing what the first did.
            let new = i.guest_event_id.is_none().then(|| i.reply());
            let copy = store::sync_copy(c, &series, user_id, i.guest_event_id.as_deref(), new, now)?;
            diesel::update(event_invitations::table.filter(event_invitations::id.eq(&i.id)))
                .set(event_invitations::guest_event_id.eq(Some(copy)))
                .execute(c)?;
        }
        // Nothing to say about what has been, or to somebody who is not coming anyway.
        let quiet = store::is_over(&series.master, now) || i.reply() == Reply::Declined;
        if quiet || (i.user_id.is_none() && store::is_blocked(c, &i.email)?) {
            looked_at(c, &i.id, &hash, as_of)?;
            return Ok(None);
        }
        self.within_limits(c, Notice { invitation: i, kind, series, organizer, hash, as_of }, now)
    }

    /// The notice, or `None` and another try in an hour when a limit is reached.
    fn within_limits(&self, c: &mut SqliteConnection, n: Notice, now: NaiveDateTime) -> Result<Option<Notice>, ApiError> {
        use invitation_messages::dsl;
        let since = now - Duration::days(1);
        diesel::delete(dsl::invitation_messages.filter(dsl::sent_at.lt(since))).execute(c)?;
        let by: i64 = dsl::invitation_messages
            .filter(dsl::organizer_id.eq(&n.invitation.organizer_id))
            .count()
            .get_result(c)?;
        let to: i64 = dsl::invitation_messages.filter(dsl::email.eq(&n.invitation.email)).count().get_result(c)?;
        if by < self.daily_limit && to < DAILY_LIMIT_PER_ADDRESS {
            return Ok(Some(n));
        }
        tracing::warn!(organizer_id = %n.invitation.organizer_id, "calendar invitations: daily limit reached");
        diesel::update(event_invitations::table.filter(event_invitations::id.eq(&n.invitation.id)))
            .set(event_invitations::next_try_at.eq(Some(now + Duration::hours(1))))
            .execute(c)?;
        Ok(None)
    }

    async fn deliver(&self, n: &Notice, now: NaiveDateTime) -> bool {
        let i = &n.invitation;
        if let Some(user_id) = &i.user_id {
            let event_type = match n.kind {
                Kind::Invited => "event_invited",
                Kind::Changed => "event_changed",
                Kind::Cancelled => "event_cancelled",
            };
            let payload = serde_json::json!({
                "actorName": n.organizer.name,
                "eventTitle": n.series.master.title,
                "when": message::when(&n.series.master),
                "invitationId": i.id,
            });
            return self.notifications.notify(vec![user_id.clone()], event_type, payload).await.is_ok();
        }
        let letter = message::compose(&Letter {
            kind: n.kind,
            series: &n.series,
            organizer: &n.organizer,
            guest: &i.email,
            reply: i.reply(),
            token: &message::token(&self.secret, &i.id),
            base_url: &self.base_url,
            sequence: next_sequence(n),
            now,
        });
        match self.mailer.send(letter).await {
            Ok(()) => true,
            Err(e) => {
                tracing::warn!(invitation_id = %i.id, error = %e, "calendar invitation not sent");
                false
            }
        }
    }
}

fn next_sequence(n: &Notice) -> i32 {
    if n.invitation.sent_hash.is_some() { n.invitation.sequence + 1 } else { n.invitation.sequence }
}

/// Guests whose event changed since it was last looked at, once it has settled, and guests not
/// invited yet.
fn candidates(c: &mut SqliteConnection, now: NaiveDateTime) -> Result<Vec<String>, ApiError> {
    let rows: Vec<Candidate> = diesel::sql_query(
        "SELECT i.id, CASE WHEN i.sent_hash IS NULL THEN NULL ELSE (
                    SELECT MAX(e.updated_at) FROM events e
                    WHERE e.id = i.event_id OR e.recurring_event_id = i.event_id
                ) END AS changed_at
         FROM event_invitations i
         WHERE i.withdrawn_at IS NULL AND i.attempts < ?
           AND (i.next_try_at IS NULL OR i.next_try_at <= ?)
           AND (i.sent_hash IS NULL OR i.checked_at IS NULL OR EXISTS (
                    SELECT 1 FROM events e
                    WHERE (e.id = i.event_id OR e.recurring_event_id = i.event_id)
                      AND e.updated_at > i.checked_at))
         ORDER BY i.created_at LIMIT 200",
    )
    .bind::<Integer, _>(MAX_ATTEMPTS)
    .bind::<Timestamp, _>(now)
    .load(c)?;
    Ok(rows
        .into_iter()
        .filter(|r| r.changed_at.is_none_or(|at| at <= now - SETTLE))
        .map(|r| r.id)
        .collect())
}

/// The newest change to an event or any of its occurrences, deleted ones included.
fn last_change(c: &mut SqliteConnection, event_id: &str) -> Result<Option<NaiveDateTime>, ApiError> {
    use crate::schema::events;
    Ok(events::table
        .filter(events::id.eq(event_id).or(events::recurring_event_id.eq(event_id)))
        .select(diesel::dsl::max(events::updated_at))
        .first(c)?)
}

fn looked_at(c: &mut SqliteConnection, id: &str, hash: &str, as_of: Option<NaiveDateTime>) -> Result<(), ApiError> {
    diesel::update(event_invitations::table.filter(event_invitations::id.eq(id)))
        .set((event_invitations::sent_hash.eq(Some(hash)), event_invitations::checked_at.eq(as_of)))
        .execute(c)?;
    Ok(())
}

fn withdraw(c: &mut SqliteConnection, id: &str, now: NaiveDateTime) -> Result<(), ApiError> {
    diesel::update(event_invitations::table.filter(event_invitations::id.eq(id)))
        .set((event_invitations::withdrawn_at.eq(Some(now)), event_invitations::guest_event_id.eq(None::<String>)))
        .execute(c)?;
    Ok(())
}

fn record(c: &mut SqliteConnection, n: &Notice, sent: bool, now: NaiveDateTime) -> Result<(), ApiError> {
    let i = &n.invitation;
    let row = event_invitations::table.filter(event_invitations::id.eq(&i.id));
    if !sent {
        let attempts = i.attempts + 1;
        // 1, 4, 16, 64, 256 minutes.
        let wait = Duration::minutes(4i64.pow(i.attempts.clamp(0, 5) as u32));
        diesel::update(row)
            .set((event_invitations::attempts.eq(attempts), event_invitations::next_try_at.eq(Some(now + wait))))
            .execute(c)?;
        return Ok(());
    }
    diesel::insert_into(invitation_messages::table)
        .values((
            invitation_messages::id.eq(Uuid::new_v4().to_string()),
            invitation_messages::organizer_id.eq(&i.organizer_id),
            invitation_messages::email.eq(&i.email),
            invitation_messages::sent_at.eq(now),
        ))
        .execute(c)?;
    diesel::update(row)
        .set((
            event_invitations::sequence.eq(next_sequence(n)),
            event_invitations::attempts.eq(0),
            event_invitations::next_try_at.eq(None::<NaiveDateTime>),
        ))
        .execute(c)?;
    if n.kind == Kind::Cancelled {
        withdraw(c, &i.id, now)
    } else {
        // The hash is of what was sent: if the event changed meanwhile, that is still to be told.
        looked_at(c, &i.id, &n.hash, n.as_of)
    }
}

/// Replies the organisers have not been notified of, marked as told.
fn replies(c: &mut SqliteConnection) -> Result<Vec<ReplyNews>, ApiError> {
    let rows: Vec<Invitation> = event_invitations::table
        .filter(event_invitations::reply.ne(event_invitations::told_reply))
        .select(Invitation::as_select())
        .limit(200)
        .load(c)?;
    let mut out = vec![];
    for i in rows {
        diesel::update(event_invitations::table.filter(event_invitations::id.eq(&i.id)))
            .set(event_invitations::told_reply.eq(&i.reply))
            .execute(c)?;
        let Some(event) = store::event_row(c, &i.event_id)?.filter(|e| e.deleted_at.is_none()) else {
            continue;
        };
        let name = match &i.user_id {
            Some(id) => store::person(c, id)?.map(|p| p.0).filter(|n| !n.trim().is_empty()),
            None => None,
        };
        out.push(ReplyNews {
            organizer_id: i.organizer_id.clone(),
            event_id: i.event_id.clone(),
            title: event.title,
            who: name.unwrap_or_else(|| i.email.clone()),
            reply: i.reply(),
        });
    }
    Ok(out)
}
