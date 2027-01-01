//! Who is invited to what, and what they said.

use std::collections::{HashMap, HashSet};

use chrono::NaiveDateTime;
use diesel::prelude::*;
use diesel::SqliteConnection;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use utoipa::ToSchema;
use uuid::Uuid;

use crate::auth::email_verification::policy::VerificationMode;
use crate::calendar::calendars::store as calendars;
use crate::calendar::connections::two_way::links;
use crate::calendar::dav::store::{self as dav, Series};
use crate::calendar::events::dto::UpdateEventRequest;
use crate::calendar::events::model::{EventRecord, NewEventRecord, UpdateEventRecord};
use crate::calendar::events::series;
use crate::schema::{event_invitations, events, invitation_blocks, users};
use crate::shared::ApiError;

/// Guests one event can invite.
pub const MAX_GUESTS: usize = 100;
/// Failed attempts to tell a guest something before giving up on them.
pub const MAX_ATTEMPTS: i32 = 6;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "lowercase")]
pub enum Reply {
    Pending,
    Accepted,
    Declined,
    /// Maybe.
    Tentative,
}

impl Reply {
    pub fn as_str(self) -> &'static str {
        match self {
            Reply::Pending => "pending",
            Reply::Accepted => "accepted",
            Reply::Declined => "declined",
            Reply::Tentative => "tentative",
        }
    }

    pub fn from_stored(s: &str) -> Reply {
        match s {
            "accepted" => Reply::Accepted,
            "declined" => Reply::Declined,
            "tentative" => Reply::Tentative,
            _ => Reply::Pending,
        }
    }

    /// Whether the event belongs in the guest's calendar.
    pub fn coming(self) -> bool {
        matches!(self, Reply::Accepted | Reply::Tentative)
    }
}

#[derive(Debug, Clone, Queryable, Selectable, Insertable)]
#[diesel(table_name = event_invitations)]
#[diesel(check_for_backend(diesel::sqlite::Sqlite))]
pub struct Invitation {
    pub id: String,
    pub event_id: String,
    pub organizer_id: String,
    pub email: String,
    pub user_id: Option<String>,
    pub reply: String,
    pub told_reply: String,
    pub guest_event_id: Option<String>,
    pub sent_hash: Option<String>,
    pub sequence: i32,
    pub checked_at: Option<NaiveDateTime>,
    pub attempts: i32,
    pub next_try_at: Option<NaiveDateTime>,
    pub withdrawn_at: Option<NaiveDateTime>,
    pub created_at: NaiveDateTime,
}

impl Invitation {
    pub fn reply(&self) -> Reply {
        Reply::from_stored(&self.reply)
    }
}

/// An event as its guests are told of it, whoever they are.
#[derive(Debug, Clone, PartialEq, Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct EventSummary {
    pub title: String,
    pub description: Option<String>,
    pub location: Option<String>,
    /// ISO 8601 UTC.
    pub start_time: String,
    pub end_time: String,
    pub all_day: bool,
    pub timezone: Option<String>,
    pub recurrence_rule: Option<String>,
}

pub fn summary(e: &EventRecord) -> EventSummary {
    let some = |v: &Option<String>| v.clone().filter(|s| !s.is_empty());
    let iso = |t: NaiveDateTime| t.format("%Y-%m-%dT%H:%M:%SZ").to_string();
    EventSummary {
        title: e.title.clone(),
        description: some(&e.description),
        location: some(&e.location),
        start_time: iso(e.start_time),
        end_time: iso(e.end_time),
        all_day: e.all_day,
        timezone: some(&e.timezone),
        recurrence_rule: some(&e.recurrence_rule),
    }
}

/// Changes when anything a guest was told of changes, and only then.
pub fn content_hash(series: &Series) -> String {
    let exceptions: Vec<_> = series
        .exceptions
        .iter()
        .map(|e| (e.original_start_time.map(|t| t.to_string()), e.cancelled, summary(e)))
        .collect();
    let json = serde_json::json!([summary(&series.master), exceptions]).to_string();
    hex::encode(Sha256::digest(json.as_bytes()))
}

/// Whether there is nothing left of the event to tell anybody about.
pub fn is_over(e: &EventRecord, now: NaiveDateTime) -> bool {
    !e.is_recurring() && e.end_time < now
}

// ── Reading ──────────────────────────────────────────────────────────────────

pub fn find(conn: &mut SqliteConnection, id: &str) -> Result<Option<Invitation>, ApiError> {
    Ok(event_invitations::table
        .filter(event_invitations::id.eq(id))
        .select(Invitation::as_select())
        .first(conn)
        .optional()?)
}

fn of_event(conn: &mut SqliteConnection, event_id: &str) -> Result<Vec<Invitation>, ApiError> {
    Ok(event_invitations::table
        .filter(event_invitations::event_id.eq(event_id))
        .select(Invitation::as_select())
        .load(conn)?)
}

/// The event row, deleted or not.
pub fn event_row(conn: &mut SqliteConnection, id: &str) -> Result<Option<EventRecord>, ApiError> {
    Ok(events::table
        .filter(events::id.eq(id))
        .select(EventRecord::as_select())
        .first(conn)
        .optional()?)
}

/// `(name, email)`.
pub fn person(conn: &mut SqliteConnection, user_id: &str) -> Result<Option<(String, String)>, ApiError> {
    Ok(users::table
        .filter(users::id.eq(user_id))
        .select((users::name, users::email))
        .first(conn)
        .optional()?)
}

/// The invitation `event` is a guest's copy for, if it is one. An exception goes by its series.
pub fn behind_copy(conn: &mut SqliteConnection, event: &EventRecord) -> Result<Option<Invitation>, ApiError> {
    let id = event.recurring_event_id.as_deref().unwrap_or(&event.id);
    Ok(event_invitations::table
        .filter(event_invitations::guest_event_id.eq(id))
        .select(Invitation::as_select())
        .first(conn)
        .optional()?)
}

/// One of an organiser's guests.
#[derive(Debug, Clone, Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct Guest {
    pub email: String,
    pub reply: Reply,
    /// The invitation could not be delivered.
    pub failed: bool,
}

/// On an event somebody else invited the user to.
#[derive(Debug, Clone, Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct InvitedBy {
    /// For `POST /calendar/invitations/{id}/reply`.
    pub invitation_id: String,
    pub organizer_name: String,
    pub organizer_email: String,
    pub reply: Reply,
}

/// What a user's events need said about invitations, read once for a whole listing.
#[derive(Default)]
pub struct Decorations {
    guests: HashMap<String, Vec<Guest>>,
    invited_by: HashMap<String, InvitedBy>,
    /// Those whose providers don't let the user change them.
    read_only: HashSet<String>,
}

impl Decorations {
    pub fn load(conn: &mut SqliteConnection, user_id: &str) -> Result<Decorations, ApiError> {
        let mut out = Decorations { read_only: links::read_only_events(conn, user_id)?, ..Default::default() };
        let mine: Vec<Invitation> = event_invitations::table
            .filter(event_invitations::organizer_id.eq(user_id))
            .filter(event_invitations::withdrawn_at.is_null())
            .order(event_invitations::created_at.asc())
            .select(Invitation::as_select())
            .load(conn)?;
        for i in mine {
            out.guests.entry(i.event_id.clone()).or_default().push(Guest {
                reply: i.reply(),
                failed: i.sent_hash.is_none() && i.attempts >= MAX_ATTEMPTS,
                email: i.email,
            });
        }
        let invited: Vec<(Invitation, String, String)> = event_invitations::table
            .inner_join(users::table.on(users::id.eq(event_invitations::organizer_id)))
            .filter(event_invitations::user_id.eq(user_id))
            .filter(event_invitations::guest_event_id.is_not_null())
            .select((Invitation::as_select(), users::name, users::email))
            .load(conn)?;
        for (i, organizer_name, organizer_email) in invited {
            let reply = i.reply();
            if let Some(copy) = i.guest_event_id {
                out.invited_by.insert(
                    copy,
                    InvitedBy { invitation_id: i.id, organizer_name, organizer_email, reply },
                );
            }
        }
        Ok(out)
    }

    pub fn is_read_only(&self, event: &EventRecord) -> bool {
        self.read_only.contains(&event.id)
            || event.recurring_event_id.as_ref().is_some_and(|s| self.read_only.contains(s))
    }

    pub fn of(&self, event: &EventRecord) -> (Vec<Guest>, Option<InvitedBy>) {
        let id = event.recurring_event_id.as_deref().unwrap_or(&event.id);
        (self.guests.get(id).cloned().unwrap_or_default(), self.invited_by.get(id).cloned())
    }
}

// ── Inviting ─────────────────────────────────────────────────────────────────

/// Invites everybody on the event who has not been. They hear of it from the engine.
pub fn invite(
    conn: &mut SqliteConnection,
    verification: VerificationMode,
    event: &EventRecord,
    now: NaiveDateTime,
) -> Result<(), ApiError> {
    if behind_copy(conn, event)?.is_some() {
        return Err(not_yours());
    }
    if event.is_exception() {
        return Err(ApiError::bad_request("Invite guests to the whole series, not to one occurrence"));
    }
    if event.source != "local" {
        return Err(ApiError::bad_request(
            "This event comes from another calendar service. Invite guests there",
        ));
    }
    let emails = series::attendees_of(conn, &event.id)?;
    if emails.is_empty() {
        return Ok(());
    }
    if emails.len() > MAX_GUESTS {
        return Err(ApiError::bad_request(format!("An event can invite {MAX_GUESTS} guests at most")));
    }
    let organizer: crate::auth::repository::User = users::table
        .filter(users::id.eq(&event.user_id))
        .select(crate::auth::repository::User::as_select())
        .first(conn)?;
    verification.require_verified(&organizer, "invite people")?;

    let known = of_event(conn, &event.id)?;
    let mut seen = HashSet::new();
    for email in emails {
        let email = email.trim().to_lowercase();
        if email == organizer.email.to_lowercase() || !seen.insert(email.clone()) {
            continue;
        }
        if !is_address(&email) {
            return Err(ApiError::bad_request(format!("“{email}” is not an email address")));
        }
        match known.iter().find(|i| i.email == email) {
            Some(i) if i.withdrawn_at.is_none() && i.attempts < MAX_ATTEMPTS => {}
            // Taken off and put back, or undeliverable and tried again.
            Some(i) => {
                diesel::update(event_invitations::table.filter(event_invitations::id.eq(&i.id)))
                    .set((
                        event_invitations::user_id.eq(account_for(conn, verification, &email)?),
                        event_invitations::reply.eq(Reply::Pending.as_str()),
                        event_invitations::told_reply.eq(Reply::Pending.as_str()),
                        event_invitations::guest_event_id.eq(None::<String>),
                        event_invitations::sent_hash.eq(None::<String>),
                        event_invitations::attempts.eq(0),
                        event_invitations::next_try_at.eq(None::<NaiveDateTime>),
                        event_invitations::withdrawn_at.eq(None::<NaiveDateTime>),
                    ))
                    .execute(conn)?;
            }
            None => {
                let user_id = account_for(conn, verification, &email)?;
                insert(conn, &event.id, &event.user_id, email, user_id, Reply::Pending, now)?;
            }
        }
    }
    Ok(())
}

fn insert(
    conn: &mut SqliteConnection,
    event_id: &str,
    organizer_id: &str,
    email: String,
    user_id: Option<String>,
    reply: Reply,
    now: NaiveDateTime,
) -> Result<(), ApiError> {
    diesel::insert_into(event_invitations::table)
        .values(Invitation {
            id: Uuid::new_v4().to_string(),
            event_id: event_id.to_string(),
            organizer_id: organizer_id.to_string(),
            email,
            user_id,
            reply: reply.as_str().to_string(),
            told_reply: reply.as_str().to_string(),
            guest_event_id: None,
            sent_hash: None,
            sequence: 0,
            checked_at: None,
            attempts: 0,
            next_try_at: None,
            withdrawn_at: None,
            created_at: now,
        })
        .execute(conn)?;
    Ok(())
}

/// The account an address belongs to. Not one that never proved it does: that would let somebody
/// sign up with another person's address and be sent their invitations.
fn account_for(
    conn: &mut SqliteConnection,
    verification: VerificationMode,
    email: &str,
) -> Result<Option<String>, ApiError> {
    let mut query = users::table
        .filter(diesel::dsl::sql::<diesel::sql_types::Bool>("LOWER(users.email) = ").bind::<diesel::sql_types::Text, _>(email.to_string()))
        .filter(users::deleted_at.is_null())
        .filter(users::disabled_at.is_null())
        .select(users::id)
        .into_boxed();
    if verification != VerificationMode::Off {
        query = query.filter(users::email_verified_at.is_not_null());
    }
    Ok(query.first(conn).optional()?)
}

fn is_address(s: &str) -> bool {
    s.len() <= 254 && s.matches('@').count() == 1 && s.parse::<lettre::Address>().is_ok()
}

/// "This and following" made `created` out of `series_id`: whoever was invited to the one is
/// invited to the other, and has already said whether they come.
pub fn carry_over(
    conn: &mut SqliteConnection,
    series_id: &str,
    created: &EventRecord,
    now: NaiveDateTime,
) -> Result<(), ApiError> {
    let still: HashSet<String> =
        series::attendees_of(conn, &created.id)?.iter().map(|e| e.trim().to_lowercase()).collect();
    for i in of_event(conn, series_id)? {
        if i.withdrawn_at.is_none() && still.contains(&i.email) {
            let reply = i.reply();
            insert(conn, &created.id, &created.user_id, i.email, i.user_id, reply, now)?;
        }
    }
    Ok(())
}

// ── A guest's own copy ───────────────────────────────────────────────────────

pub fn not_yours() -> ApiError {
    ApiError::new(
        403,
        "NOT_THE_ORGANIZER",
        "Only the organiser can change this event. You can change your reply, or delete it from your calendar",
    )
}

/// Refuses a change to what the organiser decides, and says whether `event` is a guest's copy. A
/// client sends every field, changed or not, so it is the values that count; the zone is not
/// compared, since a form sends its own with times that are the same moment.
pub fn guard_edit(conn: &mut SqliteConnection, event: &EventRecord, req: &UpdateEventRequest) -> Result<bool, ApiError> {
    if behind_copy(conn, event)?.is_none() {
        return Ok(false);
    }
    let text = |new: &Option<String>, old: &Option<String>| {
        new.as_deref().is_none_or(|n| n == old.as_deref().unwrap_or(""))
    };
    let time = |new: &Option<String>, old: NaiveDateTime| match new.as_deref() {
        None => Ok(true),
        Some(n) => crate::calendar::events::service::parse_dt(n).map(|n| (n - old).num_seconds() == 0),
    };
    let guests = match &req.attendees {
        None => true,
        Some(new) => {
            let set = |v: Vec<String>| v.into_iter().map(|e| e.to_lowercase()).collect::<HashSet<_>>();
            set(new.clone()) == set(series::attendees_of(conn, &event.id)?)
        }
    };
    let same = req.title.as_deref().is_none_or(|t| t == event.title)
        && text(&req.description, &event.description)
        && text(&req.location, &event.location)
        && text(&req.recurrence_rule, &event.recurrence_rule)
        && req.all_day.is_none_or(|a| a == event.all_day)
        && time(&req.start_time, event.start_time)?
        && time(&req.end_time, event.end_time)?
        && guests;
    if same { Ok(true) } else { Err(not_yours()) }
}

/// Refuses any change to one occurrence of a guest's copy: a reply is to the whole series.
pub fn guard_occurrence(conn: &mut SqliteConnection, event: &EventRecord) -> Result<(), ApiError> {
    match behind_copy(conn, event)? {
        Some(_) => Err(not_yours()),
        None => Ok(()),
    }
}

/// The guest deleted their copy, which says they are not coming.
pub fn copy_deleted(conn: &mut SqliteConnection, event: &EventRecord, now: NaiveDateTime) -> Result<(), ApiError> {
    if let Some(i) = behind_copy(conn, event)? {
        set_reply(conn, &i, Reply::Declined, None, now)?;
    }
    Ok(())
}

fn set_reply(
    conn: &mut SqliteConnection,
    i: &Invitation,
    reply: Reply,
    copy: Option<String>,
    now: NaiveDateTime,
) -> Result<(), ApiError> {
    diesel::update(event_invitations::table.filter(event_invitations::id.eq(&i.id)))
        .set((
            event_invitations::reply.eq(reply.as_str()),
            event_invitations::guest_event_id.eq(copy),
        ))
        .execute(conn)?;
    // So the organiser's apps hear of it from the changes feed.
    diesel::update(events::table.filter(events::id.eq(&i.event_id)).filter(events::deleted_at.is_null()))
        .set(events::updated_at.eq(now))
        .execute(conn)?;
    Ok(())
}

/// Records a guest's answer and puts the event in their calendar, or takes it out. Answering
/// again changes it.
pub fn reply(conn: &mut SqliteConnection, id: &str, reply: Reply, now: NaiveDateTime) -> Result<(), ApiError> {
    if reply == Reply::Pending {
        return Err(ApiError::bad_request("Say accepted, declined or tentative"));
    }
    let i = find(conn, id)?.ok_or_else(|| ApiError::not_found("Invitation not found"))?;
    let Some(series) = open_event(conn, &i)? else {
        return Err(ApiError::new(410, "INVITATION_WITHDRAWN", "This event was cancelled, or you are no longer invited to it"));
    };
    let copy = match (&i.user_id, reply.coming()) {
        (Some(user_id), true) => Some(sync_copy(conn, &series, user_id, i.guest_event_id.as_deref(), Some(reply), now)?),
        _ => {
            if let Some(copy) = &i.guest_event_id {
                remove_copy(conn, copy, now)?;
            }
            None
        }
    };
    set_reply(conn, &i, reply, copy, now)
}

/// The event behind an invitation, unless it was deleted or the guest taken off it.
pub fn open_event(conn: &mut SqliteConnection, i: &Invitation) -> Result<Option<Series>, ApiError> {
    if i.withdrawn_at.is_some() {
        return Ok(None);
    }
    let Some(series) = dav::live_series(conn, &i.event_id)? else {
        return Ok(None);
    };
    let still = series
        .attendees
        .get(&series.master.id)
        .is_some_and(|a| a.iter().any(|e| e.trim().eq_ignore_ascii_case(&i.email)));
    Ok(still.then_some(series))
}

/// Makes the guest's copy like the organiser's event, making one if there is none. The calendar
/// it is in and how it shows their time are the guest's own; a new `reply` sets the latter.
pub fn sync_copy(
    conn: &mut SqliteConnection,
    from: &Series,
    user_id: &str,
    copy: Option<&str>,
    reply: Option<Reply>,
    now: NaiveDateTime,
) -> Result<String, ApiError> {
    let shows = reply.map(|r| if r == Reply::Tentative { "tentative" } else { "busy" }.to_string());
    let existing = match copy {
        Some(id) => event_row(conn, id)?.filter(|e| e.deleted_at.is_none()),
        None => None,
    };
    let m = &from.master;
    let guests = from.attendees.get(&m.id).cloned().unwrap_or_default();
    let (copy_id, calendar_id) = match existing {
        Some(e) => {
            series::update(conn, &e.id, &UpdateEventRecord { availability: shows.clone(), ..fields_of(m, now) })?;
            (e.id, e.calendar_id)
        }
        None => {
            let calendar_id = Some(calendars::for_new_event(conn, user_id, None, now)?);
            let made = series::insert(conn, new_like(m, user_id, &calendar_id, shows.clone(), None, now))?;
            (made.id, calendar_id)
        }
    };
    series::replace_attendees(conn, &copy_id, &guests)?;

    let mut old = series::exceptions_of(conn, &copy_id)?;
    for ex in &from.exceptions {
        let id = match old.iter().position(|o| o.original_start_time == ex.original_start_time) {
            Some(at) => {
                let o = old.swap_remove(at);
                series::update(conn, &o.id, &UpdateEventRecord { availability: shows.clone(), ..fields_of(ex, now) })?;
                o.id
            }
            None => {
                series::insert(conn, new_like(ex, user_id, &calendar_id, shows.clone(), Some(&copy_id), now))?.id
            }
        };
        series::replace_attendees(conn, &id, &guests)?;
    }
    for gone in old {
        let deleted = UpdateEventRecord { deleted_at: Some(Some(now)), updated_at: now, ..Default::default() };
        series::update(conn, &gone.id, &deleted)?;
    }
    Ok(copy_id)
}

fn fields_of(e: &EventRecord, now: NaiveDateTime) -> UpdateEventRecord {
    UpdateEventRecord {
        title: Some(e.title.clone()),
        description: Some(e.description.clone()),
        start_time: Some(e.start_time),
        end_time: Some(e.end_time),
        all_day: Some(e.all_day),
        location: Some(e.location.clone()),
        recurrence_rule: Some(e.recurrence_rule.clone()),
        timezone: Some(e.timezone.clone()),
        cancelled: Some(e.cancelled),
        updated_at: now,
        ..Default::default()
    }
}

fn new_like(
    e: &EventRecord,
    user_id: &str,
    calendar_id: &Option<String>,
    shows: Option<String>,
    series_id: Option<&str>,
    now: NaiveDateTime,
) -> NewEventRecord {
    NewEventRecord {
        id: Uuid::new_v4().to_string(),
        user_id: user_id.to_string(),
        title: e.title.clone(),
        description: e.description.clone(),
        start_time: e.start_time,
        end_time: e.end_time,
        all_day: e.all_day,
        location: e.location.clone(),
        recurrence_rule: e.recurrence_rule.clone(),
        external_id: None,
        source: "local".to_string(),
        created_at: now,
        updated_at: now,
        timezone: e.timezone.clone(),
        recurring_event_id: series_id.map(str::to_string),
        original_start_time: e.original_start_time,
        cancelled: e.cancelled,
        calendar_id: calendar_id.clone(),
        availability: shows.unwrap_or_else(|| "busy".to_string()),
    }
}

pub fn remove_copy(conn: &mut SqliteConnection, id: &str, now: NaiveDateTime) -> Result<(), ApiError> {
    diesel::update(events::table.filter(events::id.eq(id)).filter(events::deleted_at.is_null()))
        .set((events::deleted_at.eq(Some(now)), events::updated_at.eq(now)))
        .execute(conn)?;
    series::delete_exceptions(conn, id, None, now)
}

// ── Not wanting any ──────────────────────────────────────────────────────────

pub fn block(conn: &mut SqliteConnection, email: &str, now: NaiveDateTime) -> Result<(), ApiError> {
    diesel::insert_or_ignore_into(invitation_blocks::table)
        .values((invitation_blocks::email.eq(email), invitation_blocks::created_at.eq(now)))
        .execute(conn)?;
    Ok(())
}

pub fn is_blocked(conn: &mut SqliteConnection, email: &str) -> Result<bool, ApiError> {
    Ok(diesel::select(diesel::dsl::exists(
        invitation_blocks::table.filter(invitation_blocks::email.eq(email)),
    ))
    .get_result(conn)?)
}
