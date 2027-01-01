//! Brings a provider's changes in and sends Neutrino's out.
//!
//! For each event, `calendar_links` remembers what it was on each side when the two last agreed.
//! A side that differs from that has changed since. So:
//!
//! - only one side changed: the other takes the change;
//! - both did: part by part, and a part that both changed goes to the later change (`merge`);
//! - one side deleted what the other changed: the change wins, since it can be deleted again and
//!   a lost change can't be got back;
//! - nothing changed: nothing is written, which is why a change sent out doesn't come back as one.
//!
//! No database connection is held while waiting for the provider.

use super::fields::{merge, Fields};
use super::links::{self, Link};
use super::{Change, Found, Remote, RemoteEvent, WriteError};
use crate::calendar::events::model::{EventRecord, NewEventRecord, UpdateEventRecord};
use crate::calendar::events::repository::EventsRepository;
use crate::calendar::events::series;
use crate::schema::{calendar_links, events};
use crate::shared::ApiError;
use chrono::{NaiveDateTime, Utc};
use diesel::prelude::*;
use std::collections::{HashMap, HashSet};
use uuid::Uuid;

pub struct Account {
    pub user_id: String,
    /// As `events.source` has it.
    pub provider: String,
    /// The calendar here that holds the provider's events.
    pub calendar_id: String,
    pub connected_at: NaiveDateTime,
}

#[derive(Debug, Default)]
pub struct Outcome {
    /// How many events came in or went out.
    pub synced: usize,
    /// What the provider wouldn't take, for the user.
    pub refused: Option<String>,
    /// Something changed there in the meantime: the provider has to be read first.
    pub behind: bool,
}

// ── In ────────────────────────────────────────────────────────────────────────

/// Applies what a pull brought. Returns how many events it touched.
pub fn receive(repo: &EventsRepository, account: &Account, pull: &super::Pull) -> Result<usize, ApiError> {
    let now = Utc::now().naive_utc();
    // Series before their occurrences, which need them to belong to.
    let (mut first, mut then) = (vec![], vec![]);
    for c in &pull.changes {
        match c {
            Change::Event(e) if e.series.is_some() => then.push(c),
            Change::Cancelled { .. } => then.push(c),
            _ => first.push(c),
        }
    }
    first.append(&mut then);

    let mut touched = 0;
    for some in first.chunks(100) {
        touched += repo.transaction(|conn| {
            let mut n = 0;
            for change in some {
                n += usize::from(match change {
                    Change::Event(e) => {
                        let series = e.series.as_ref().map(|(s, at)| (s.as_str(), *at));
                        incoming(conn, account, &e.id, series, Some(e), now)?
                    }
                    Change::Cancelled { id, series, original } => {
                        incoming(conn, account, id, Some((series, *original)), None, now)?
                    }
                    Change::Gone(id) => gone(conn, account, id, now)?,
                });
            }
            Ok(n)
        })?;
    }

    if pull.whole_series {
        touched += reset(repo, account, &pull.changes, now)?;
    }
    if let Some(window) = pull.everything_in {
        let present: HashSet<String> = pull
            .changes
            .iter()
            .filter_map(|c| match c {
                Change::Event(e) => Some(e.id.clone()),
                Change::Cancelled { id, .. } => Some(id.clone()),
                Change::Gone(_) => None,
            })
            .collect();
        touched += missing(repo, account, window, present, now)?;
    }
    Ok(touched)
}

/// One event, or one occurrence of a series. `event` is `None` for an occurrence that was deleted.
fn incoming(
    conn: &mut SqliteConnection,
    account: &Account,
    id: &str,
    series: Option<(&str, NaiveDateTime)>,
    event: Option<&RemoteEvent>,
    now: NaiveDateTime,
) -> Result<bool, ApiError> {
    if let Some(link) = links::by_external(conn, &account.user_id, &account.provider, id)? {
        if let Some(row) = any_row(conn, &link.event_id)? {
            let was = link.theirs();
            let is = match (event, &was) {
                (Some(e), _) => e.fields.clone(),
                (None, Some(was)) => Fields { cancelled: true, ..was.clone() },
                (None, None) => Fields { cancelled: true, ..Fields::of(&row) },
            };
            let was = was.unwrap_or_else(|| is.clone());
            let ours = link.ours().unwrap_or_else(|| Fields::of(&row));
            let changed_at = event.and_then(|e| e.updated);
            let read_only = event.map_or(link.read_only, |e| e.read_only);
            let href = event.and_then(|e| e.href.clone()).or_else(|| link.href.clone());
            return bring_together(conn, &row, Link { read_only, href, ..link }, &ours, &was, is, changed_at, now);
        }
        links::drop(conn, &link.event_id)?;
    }

    if let Some(e) = event {
        let sent = match &e.key {
            Some(key) => links::unanswered(conn, &account.user_id, &account.provider, key)?,
            None => None,
        };
        if let Some(link) = sent {
            // It was made from here, though the answer never came. If it has been changed or
            // deleted here since, the next thing to be sent is that.
            adopt(conn, &link.event_id, account, id)?;
            links::save(conn, &agreed(link, e, &e.fields))?;
            return Ok(false);
        }
    }

    // Not known as linked. It may still be here: from before two-way sync was turned on, or an
    // occurrence that was changed here as well.
    let parent = match series {
        Some((series_id, _)) => row_by_external(conn, account, series_id)?.filter(|p| p.deleted_at.is_none()),
        None => None,
    };
    if series.is_some() && parent.is_none() && event.is_none() {
        // A deleted occurrence of a series that isn't here.
        return Ok(false);
    }
    let original = series.map(|(_, at)| at).filter(|_| parent.is_some());
    let is = match (event, &parent, original) {
        (Some(e), _, _) => e.fields.clone(),
        (None, Some(p), Some(at)) => {
            let whole = Fields::of(p);
            if whole.when.has_occurrence(at) == Some(false) {
                // Left over from before the series was moved or cut short: there is nothing then.
                return Ok(false);
            }
            Fields { cancelled: true, ..whole.occurrence(at) }
        }
        _ => return Ok(false),
    };
    let calendar_id = match &parent {
        Some(p) => p.calendar_id.clone(),
        None => Some(account.calendar_id.clone()),
    };
    let link = |event_id: &str| Link {
        event_id: event_id.to_string(),
        user_id: account.user_id.clone(),
        provider: account.provider.clone(),
        external_id: Some(id.to_string()),
        series_external_id: series.filter(|_| parent.is_some()).map(|(s, _)| s.to_string()),
        create_key: new_key(),
        read_only: event.is_some_and(|e| e.read_only),
        local_base: Some(is.json()),
        remote_base: Some(is.json()),
        href: event.and_then(|e| e.href.clone()),
    };

    if let (Some(p), Some(at)) = (&parent, original) {
        if let Some(row) = unlinked_exception(conn, &p.id, at)? {
            // Changed on both sides, neither of which knew: both started from the series.
            let ours = Fields::of(p).occurrence(at);
            let was = links::by_external(conn, &account.user_id, &account.provider, series.unwrap().0)?
                .and_then(|l| l.theirs())
                .map_or_else(|| ours.clone(), |s| s.occurrence(at));
            adopt(conn, &row.id, account, id)?;
            let link = link(&row.id);
            return bring_together(conn, &row, link, &ours, &was, is, event.and_then(|e| e.updated), now);
        }
    }

    let existing = row_by_external(conn, account, id)?;
    let id_here = match &existing {
        Some(row) => {
            let mut changes = is.as_update(now);
            changes.deleted_at = Some(None);
            changes.recurring_event_id = Some(parent.as_ref().map(|p| p.id.clone()));
            changes.original_start_time = Some(original);
            if row.calendar_id.is_none() {
                changes.calendar_id = Some(calendar_id.clone());
            }
            series::update(conn, &row.id, &changes)?.id
        }
        None => {
            let id_here = Uuid::new_v4().to_string();
            series::insert(
                conn,
                NewEventRecord {
                    id: id_here.clone(),
                    user_id: account.user_id.clone(),
                    title: is.title.clone(),
                    description: is.description.clone(),
                    start_time: is.when.start,
                    end_time: is.when.end,
                    all_day: is.when.all_day,
                    location: is.location.clone(),
                    recurrence_rule: is.when.rrule.clone(),
                    external_id: Some(id.to_string()),
                    source: account.provider.clone(),
                    created_at: now,
                    updated_at: now,
                    timezone: is.when.timezone.clone(),
                    recurring_event_id: parent.as_ref().map(|p| p.id.clone()),
                    original_start_time: original,
                    cancelled: is.cancelled,
                    calendar_id: calendar_id.clone(),
                    availability: is.availability.clone(),
                },
            )?;
            id_here
        }
    };
    // An event that was moved to another calendar before sync went both ways stays there, and goes
    // on following the provider as it did. Changes to it aren't sent.
    let lives_in = existing.and_then(|r| r.calendar_id).or(calendar_id);
    if lives_in.as_deref() == Some(account.calendar_id.as_str()) {
        links::save(conn, &link(&id_here))?;
    }
    Ok(true)
}

/// A provider's version `is` of an event that is here, where both last agreed on `ours` here and
/// `was` there. Returns whether anything here changed.
#[allow(clippy::too_many_arguments)]
fn bring_together(
    conn: &mut SqliteConnection,
    row: &EventRecord,
    mut link: Link,
    ours: &Fields,
    was: &Fields,
    is: Fields,
    changed_at: Option<NaiveDateTime>,
    now: NaiveDateTime,
) -> Result<bool, ApiError> {
    let local = Fields::of(row);
    let deleted = row.deleted_at.is_some();
    let (event, base) = if *was == is {
        (local.clone(), ours.clone())
    } else if deleted || link.read_only {
        (is.clone(), is.clone())
    } else {
        let ours_is_later = changed_at.is_some_and(|t| row.updated_at > t);
        let m = merge(&local, ours, was, &is, ours_is_later);
        (m.event, m.local_base)
    };
    let changes = event != local || (deleted && *was != is);
    if changes {
        let mut update = event.as_update(now);
        update.deleted_at = Some(None);
        series::update(conn, &row.id, &update)?;
    }
    link.local_base = Some(base.json());
    link.remote_base = Some(is.json());
    links::save(conn, &link)?;
    Ok(changes)
}

/// Occurrences that were changed or deleted at the provider and no longer are: its series came
/// without them.
fn reset(repo: &EventsRepository, account: &Account, changes: &[Change], now: NaiveDateTime) -> Result<usize, ApiError> {
    let (mut series, mut present) = (HashSet::new(), HashSet::new());
    for c in changes {
        match c {
            Change::Event(e) if e.series.is_none() => series.insert(e.id.as_str()),
            Change::Event(e) => present.insert(e.id.as_str()),
            Change::Cancelled { id, .. } => present.insert(id.as_str()),
            Change::Gone(_) => false,
        };
    }
    repo.transaction(|conn| {
        let mut n = 0;
        for link in links::of_account(conn, &account.user_id, &account.provider)? {
            let is_reset = link.series_external_id.as_deref().is_some_and(|s| series.contains(s))
                && link.external_id.as_deref().is_some_and(|id| !present.contains(id));
            if !is_reset {
                continue;
            }
            links::drop(conn, &link.event_id)?;
            let Some(row) = any_row(conn, &link.event_id)?.filter(|r| r.deleted_at.is_none()) else {
                continue;
            };
            if link.ours().is_some_and(|f| f != Fields::of(&row)) {
                // Changed here since: it is sent as a change to the ordinary occurrence.
                diesel::update(events::table.find(&row.id))
                    .set(events::external_id.eq(None::<String>))
                    .execute(conn)?;
            } else {
                soft_delete(conn, &row.id, now)?;
                n += 1;
            }
        }
        Ok(n)
    })
}

/// The provider deleted an event, or a whole series.
fn gone(conn: &mut SqliteConnection, account: &Account, id: &str, now: NaiveDateTime) -> Result<bool, ApiError> {
    let link = links::by_external(conn, &account.user_id, &account.provider, id)?;
    let row = match &link {
        Some(l) => any_row(conn, &l.event_id)?,
        None => row_by_external(conn, account, id)?,
    };
    let Some(row) = row else {
        if let Some(l) = link {
            links::drop(conn, &l.event_id)?;
        }
        return Ok(false);
    };
    if row.deleted_at.is_some() {
        unlink_series(conn, &row.id)?;
        return Ok(false);
    }
    if let Some(link) = &link {
        let moved = row.calendar_id.as_deref() != Some(account.calendar_id.as_str());
        if moved || (!link.read_only && changed_here(conn, &row, link)?) {
            // Kept: it is sent as a new event, or stays in the calendar it was moved to.
            detach(conn, &row.id)?;
            return Ok(false);
        }
    }
    soft_delete(conn, &row.id, now)?;
    unlink_series(conn, &row.id)?;
    Ok(true)
}

/// Whether an event, or any occurrence of it, was changed here since both sides agreed.
fn changed_here(conn: &mut SqliteConnection, row: &EventRecord, link: &Link) -> Result<bool, ApiError> {
    if link.ours().is_some_and(|f| f != Fields::of(row)) {
        return Ok(true);
    }
    for e in series::exceptions_of(conn, &row.id)? {
        let base = calendar_links::table
            .find(&e.id)
            .select(calendar_links::local_base)
            .first::<Option<String>>(conn)
            .optional()?
            .flatten();
        if Fields::parse(base.as_deref()).is_none_or(|f| f != Fields::of(&e)) {
            return Ok(true);
        }
    }
    Ok(false)
}

/// Deletes what a pull of everything didn't bring.
fn missing(
    repo: &EventsRepository,
    account: &Account,
    window: (NaiveDateTime, NaiveDateTime),
    mut present: HashSet<String>,
    now: NaiveDateTime,
) -> Result<usize, ApiError> {
    // A day in from each end, so that a time zone can't put an event on the wrong side.
    let (from, until) = (window.0 + chrono::Duration::days(1), window.1 - chrono::Duration::days(1));
    let linked = repo.read(|conn| links::of_account(conn, &account.user_id, &account.provider))?;
    let mut n = 0;
    for link in linked {
        let Some(id) = link.external_id.clone() else { continue };
        let expected = link.series_external_id.is_none()
            && link.theirs().is_some_and(|f| {
                let ends = f.when.rrule.as_ref().is_none_or(|r| r.contains("UNTIL=") || r.contains("COUNT="));
                f.when.start < until && (!ends || f.when.end > from)
            });
        if expected && !present.contains(&id) {
            n += usize::from(repo.transaction(|conn| gone(conn, account, &id, now))?);
        } else {
            present.insert(id);
        }
    }
    // And rows that were never linked: the separate events that a one-way sync made of each
    // occurrence of a series.
    n += repo.delete_missing_from_sync(&account.user_id, &account.provider, account.connected_at, window, &present)?;
    Ok(n)
}

// ── Out ───────────────────────────────────────────────────────────────────────

struct Plan {
    /// Events and series that have a link, whatever has become of them.
    linked: Vec<(Link, Option<EventRecord>)>,
    /// Events and series in the provider's calendar that the provider hasn't been told of.
    new: Vec<EventRecord>,
}

/// Sends what changed here since both sides agreed.
pub async fn send<R: Remote>(repo: &EventsRepository, remote: &R, account: &Account) -> Result<Outcome, ApiError> {
    let mut out = Outcome::default();
    let plan = repo.read(|conn| plan(conn, account))?;

    let mut series: Vec<(EventRecord, Link, bool)> = vec![];
    for (link, row) in plan.linked {
        let Some(row) = row else {
            repo.transaction(|conn| links::drop(conn, &link.event_id))?;
            continue;
        };
        let moved = row.calendar_id.as_deref() != Some(account.calendar_id.as_str());
        if row.deleted_at.is_some() || moved {
            remove(repo, remote, &row, link, moved, &mut out).await?;
        } else if let Some(sent) = send_event(repo, remote, account, row, Some(link), &mut out).await? {
            series.push(sent);
        }
    }
    for row in plan.new {
        if let Some(sent) = send_event(repo, remote, account, row, None, &mut out).await? {
            series.push(sent);
        }
    }
    for (row, link, reshaped) in series {
        send_occurrences(repo, remote, &row, &link, reshaped, &mut out).await?;
    }
    Ok(out)
}

fn plan(conn: &mut SqliteConnection, account: &Account) -> Result<Plan, ApiError> {
    let linked: Vec<Link> = links::of_account(conn, &account.user_id, &account.provider)?
        .into_iter()
        .filter(|l| l.series_external_id.is_none())
        .collect();
    let ids: Vec<&String> = linked.iter().map(|l| &l.event_id).collect();
    let mut rows: HashMap<String, EventRecord> = HashMap::new();
    for some in ids.chunks(500) {
        let found = events::table
            .filter(events::id.eq_any(some.iter().copied()))
            .select(EventRecord::as_select())
            .load(conn)?;
        rows.extend(found.into_iter().map(|r| (r.id.clone(), r)));
    }
    let new = events::table
        .filter(events::user_id.eq(&account.user_id))
        .filter(events::calendar_id.eq(&account.calendar_id))
        .filter(events::deleted_at.is_null())
        .filter(events::recurring_event_id.is_null())
        .filter(events::external_id.is_null())
        .filter(events::id.ne_all(calendar_links::table.select(calendar_links::event_id)))
        .select(EventRecord::as_select())
        .load(conn)?;
    let linked = linked
        .into_iter()
        .map(|l| {
            // An occurrence whose link lost its series' id is sent with its series.
            let row = rows.remove(&l.event_id);
            (l, row)
        })
        .filter(|(_, row)| !row.as_ref().is_some_and(|r| r.is_exception()))
        .collect();
    Ok(Plan { linked, new })
}

/// Creates or changes one event or series. Returns it when its occurrences are to be looked at,
/// with whether its dates changed, which puts every occurrence somewhere new.
async fn send_event<R: Remote>(
    repo: &EventsRepository,
    remote: &R,
    account: &Account,
    row: EventRecord,
    link: Option<Link>,
    out: &mut Outcome,
) -> Result<Option<(EventRecord, Link, bool)>, ApiError> {
    let local = Fields::of(&row);
    let link = link.unwrap_or_else(|| Link {
        event_id: row.id.clone(),
        user_id: account.user_id.clone(),
        provider: account.provider.clone(),
        external_id: None,
        series_external_id: None,
        create_key: new_key(),
        read_only: false,
        local_base: None,
        remote_base: None,
        href: None,
    });

    let Some(external_id) = link.external_id.clone() else {
        if link.ours().as_ref() == Some(&local) {
            // Refused as it is.
            return Ok(None);
        }
        // Kept before asking: if the answer is lost, the same key asks for the same event.
        repo.transaction(|conn| links::save(conn, &link))?;
        return match remote.create(&link.create_key, &local).await {
            Ok(made) => {
                let link = agreed(link, &made, &local);
                repo.transaction(|conn| {
                    adopt(conn, &row.id, account, &made.id)?;
                    links::save(conn, &link)
                })?;
                out.synced += 1;
                Ok(Some((row, link, false)))
            }
            Err(WriteError::Refused { reason, .. }) => {
                tracing::warn!("{} refused an event: {}", R::NAME, reason);
                out.refused = Some(format!(
                    "{} didn’t accept “{}”, so it is only in Neutrino.",
                    R::NAME, row.title
                ));
                let link = Link { local_base: Some(local.json()), ..link };
                repo.transaction(|conn| links::save(conn, &link))?;
                Ok(None)
            }
            Err(WriteError::Changed) => {
                out.behind = true;
                Ok(None)
            }
            Err(WriteError::Failed(e)) => Err(e),
        };
    };

    let ours = link.ours().unwrap_or_else(|| local.clone());
    if ours == local {
        return Ok(Some((row, link, false)));
    }
    let Some(found) = remote.get(&external_id).await? else {
        // Deleted there, changed here: the change wins, as a new event.
        repo.transaction(|conn| detach(conn, &row.id))?;
        out.behind = true;
        return Ok(None);
    };
    if !same(&found, &link) {
        out.behind = true;
        return Ok(None);
    }
    match remote.update(&found, &ours, &local).await {
        Ok(now_there) => {
            let link = agreed(link, &now_there, &local);
            repo.transaction(|conn| links::save(conn, &link))?;
            out.synced += 1;
            let reshaped = ours.when != local.when;
            Ok(Some((row, link, reshaped)))
        }
        Err(e) => {
            put_back(repo, R::NAME, &row, link, &found, e, out)?;
            Ok(None)
        }
    }
}

/// Deletes at the provider what was deleted here, or moved to another calendar.
async fn remove<R: Remote>(
    repo: &EventsRepository,
    remote: &R,
    row: &EventRecord,
    link: Link,
    moved: bool,
    out: &mut Outcome,
) -> Result<(), ApiError> {
    // One that was sent and not answered for may be there under its key.
    if let Some(id) = link.external_id.as_ref().or(link.local_base.is_none().then_some(&link.create_key)) {
        if let Some(found) = remote.get(id).await? {
            if !same(&found, &link) {
                out.behind = true;
                return Ok(());
            }
            if let Err(e) = remote.delete(&found).await {
                return put_back(repo, R::NAME, row, link, &found, e, out);
            }
            out.synced += 1;
        }
    }
    repo.transaction(|conn| if moved { detach(conn, &row.id) } else { unlink_series(conn, &row.id) })
}

/// The changed and deleted occurrences of a series that the provider has.
async fn send_occurrences<R: Remote>(
    repo: &EventsRepository,
    remote: &R,
    parent: &EventRecord,
    series_link: &Link,
    reshaped: bool,
    out: &mut Outcome,
) -> Result<(), ApiError> {
    let Some(series_id) = series_link.external_id.as_deref() else {
        return Ok(());
    };
    let rows: Vec<(EventRecord, Option<Link>)> = repo.read(|conn| {
        Ok(events::table
            .left_join(calendar_links::table.on(calendar_links::event_id.eq(events::id)))
            .filter(events::recurring_event_id.eq(&parent.id))
            // A deleted one that the provider doesn't have is nobody's business.
            .filter(events::deleted_at.is_null().or(calendar_links::event_id.is_not_null()))
            .order(events::original_start_time.asc())
            .select((EventRecord::as_select(), Option::<Link>::as_select()))
            .load(conn)?)
    })?;
    let whole = Fields::of(parent);
    if reshaped {
        clear_old_slots(remote, &whole, series_id, &rows).await?;
    }

    for (row, link) in rows {
        let Some(original) = row.original_start_time else { continue };
        let unchanged = whole.occurrence(original);
        let in_place = link.as_ref().is_some_and(|l| {
            !reshaped && l.series_external_id.as_deref() == Some(series_id)
        });

        if row.deleted_at.is_some() {
            // No longer an exception: the occurrence is the series' own again, if it still is one.
            if let (Some(l), true) = (&link, in_place) {
                if let Some(found) = remote.occurrence(series_id, original).await? {
                    let from = l.ours().unwrap_or_else(|| found.event.fields.clone());
                    if let Err(e) = remote.update(&found, &from, &unchanged).await {
                        // Outlook can't bring back an occurrence that was deleted, for one.
                        put_back(repo, R::NAME, &row, l.clone(), &found, e, out)?;
                        continue;
                    }
                    out.synced += 1;
                }
            }
            repo.transaction(|conn| links::drop(conn, &row.id))?;
            continue;
        }

        let local = Fields::of(&row);
        let mut ours = link.as_ref().and_then(|l| l.ours()).filter(|_| in_place);
        if ours.as_ref() == Some(&local) {
            continue;
        }
        let old_id = link.as_ref().and_then(|l| l.external_id.clone());
        let mut found = None;
        if let (Some(id), Some(l), true) = (&old_id, &link, in_place) {
            found = remote.get(id).await?;
            if found.as_ref().is_some_and(|f| !same(f, l)) {
                out.behind = true;
                continue;
            }
            if found.is_none() {
                // An ordinary occurrence again there: all of it is a change now.
                ours = None;
            }
        }
        if found.is_none() {
            found = remote.occurrence(series_id, original).await?;
        }
        let mut link = Link {
            event_id: row.id.clone(),
            user_id: row.user_id.clone(),
            provider: series_link.provider.clone(),
            external_id: None,
            series_external_id: Some(series_id.to_string()),
            create_key: link.map_or_else(new_key, |l| l.create_key),
            read_only: false,
            local_base: Some(local.json()),
            remote_base: None,
            href: None,
        };
        let Some(found) = found else {
            // The series has nothing then, so there is nothing to change.
            repo.transaction(|conn| links::save(conn, &link))?;
            continue;
        };
        let sent = if !local.cancelled {
            let from = match ours {
                Some(ours) => ours,
                None if found.event.fields.cancelled => Fields { cancelled: true, ..unchanged },
                // It may still be there as it was changed before the series was.
                None if reshaped => found.event.fields.clone(),
                None => unchanged,
            };
            remote.update(&found, &from, &local).await
        } else if found.event.fields.cancelled {
            Ok(found.event.clone())
        } else {
            remote.delete(&found).await.map(|()| RemoteEvent {
                fields: Fields { cancelled: true, ..found.event.fields.clone() },
                ..found.event.clone()
            })
        };
        match sent {
            Ok(now_there) => {
                link = agreed(link, &now_there, &local);
                repo.transaction(|conn| {
                    diesel::update(events::table.find(&row.id))
                        .set(events::external_id.eq(&now_there.id))
                        .execute(conn)?;
                    links::save(conn, &link)
                })?;
                out.synced += 1;
            }
            Err(e) => {
                link.external_id = Some(found.event.id.clone());
                put_back(repo, R::NAME, &row, link, &found, e, out)?;
            }
        }
    }
    Ok(())
}

/// After a series was moved: its changed occurrences are still where they were. What was at each
/// old time becomes the series' own occurrence, if it has one then, and otherwise goes. An old
/// time that another changed occurrence has moved to is left for that one to be written to.
async fn clear_old_slots<R: Remote>(
    remote: &R,
    whole: &Fields,
    series_id: &str,
    rows: &[(EventRecord, Option<Link>)],
) -> Result<(), ApiError> {
    let taken: HashSet<NaiveDateTime> = rows
        .iter()
        .filter(|(r, _)| r.deleted_at.is_none())
        .filter_map(|(r, _)| r.original_start_time)
        .collect();
    for (_, link) in rows {
        let Some(link) = link.as_ref().filter(|l| l.series_external_id.as_deref() == Some(series_id)) else {
            continue;
        };
        let Some(id) = &link.external_id else { continue };
        let Some(old) = remote.get(id).await? else { continue };
        let Some(at) = old.event.series.as_ref().map(|(_, at)| *at).filter(|at| !taken.contains(at)) else {
            continue;
        };
        let was = &old.event.fields;
        let done = if whole.when.has_occurrence(at) == Some(true) {
            let own = whole.occurrence(at);
            if *was == own { continue }
            remote.update(&old, was, &own).await.map(|_| ())
        } else if was.cancelled {
            Ok(())
        } else {
            remote.delete(&old).await
        };
        if let Err(WriteError::Failed(e)) = done {
            return Err(e);
        }
    }
    Ok(())
}

/// A change that didn't go through. One the provider won't have is undone here, so that the two
/// sides don't quietly differ from then on; the user is told.
fn put_back(
    repo: &EventsRepository,
    name: &str,
    row: &EventRecord,
    link: Link,
    found: &Found,
    error: WriteError,
    out: &mut Outcome,
) -> Result<(), ApiError> {
    match error {
        WriteError::Changed => {
            out.behind = true;
            Ok(())
        }
        WriteError::Failed(e) => Err(e),
        WriteError::Refused { forbidden, reason } => {
            tracing::warn!("{} refused a change: {}", name, reason);
            out.refused = Some(format!(
                "{} didn’t accept the change to “{}”, so it was put back.",
                name, found.event.fields.title
            ));
            let there = &found.event.fields;
            repo.transaction(|conn| {
                let now = Utc::now().naive_utc();
                let mut back = there.as_update(now);
                if row.deleted_at.is_some() {
                    back.deleted_at = Some(None);
                    revive_exceptions(conn, &row.id, row.deleted_at, now)?;
                }
                series::update(conn, &row.id, &back)?;
                let link = agreed(Link { read_only: forbidden, ..link }, &found.event, there);
                links::save(conn, &link)
            })
        }
    }
}

// ── Rows ──────────────────────────────────────────────────────────────────────

fn new_key() -> String {
    Uuid::new_v4().simple().to_string()
}

fn agreed(link: Link, there: &RemoteEvent, here: &Fields) -> Link {
    Link {
        external_id: Some(there.id.clone()),
        local_base: Some(here.json()),
        remote_base: Some(there.fields.json()),
        href: there.href.clone().or(link.href),
        ..link
    }
}

/// Whether the provider's event is still what both sides last agreed on.
fn same(found: &Found, link: &Link) -> bool {
    link.theirs().is_none_or(|was| {
        // Of a deleted occurrence, that it is deleted is all there is to compare.
        was == found.event.fields || (was.cancelled && found.event.fields.cancelled)
    })
}

fn any_row(conn: &mut SqliteConnection, id: &str) -> Result<Option<EventRecord>, ApiError> {
    Ok(events::table.find(id).select(EventRecord::as_select()).first(conn).optional()?)
}

fn row_by_external(conn: &mut SqliteConnection, account: &Account, id: &str) -> Result<Option<EventRecord>, ApiError> {
    Ok(events::table
        .filter(events::user_id.eq(&account.user_id))
        .filter(events::source.eq(&account.provider))
        .filter(events::external_id.eq(id))
        .select(EventRecord::as_select())
        .first(conn)
        .optional()?)
}

/// A live exception that was made here and the provider hasn't been told of.
fn unlinked_exception(
    conn: &mut SqliteConnection,
    series_id: &str,
    original: NaiveDateTime,
) -> Result<Option<EventRecord>, ApiError> {
    Ok(events::table
        .filter(events::recurring_event_id.eq(series_id))
        .filter(events::original_start_time.eq(original))
        .filter(events::deleted_at.is_null())
        .filter(events::external_id.is_null())
        .select(EventRecord::as_select())
        .first(conn)
        .optional()?)
}

/// Marks a row as the provider's event `id`. `updated_at` stays: nothing the user made changed.
fn adopt(conn: &mut SqliteConnection, event_id: &str, account: &Account, id: &str) -> Result<(), ApiError> {
    diesel::update(events::table.find(event_id))
        .set((events::source.eq(&account.provider), events::external_id.eq(id)))
        .execute(conn)?;
    Ok(())
}

/// Makes an event and its occurrences Neutrino's own again, as if never synced.
fn detach(conn: &mut SqliteConnection, event_id: &str) -> Result<(), ApiError> {
    unlink_series(conn, event_id)?;
    diesel::update(events::table.filter(events::id.eq(event_id).or(events::recurring_event_id.eq(event_id))))
        .set((events::source.eq("local"), events::external_id.eq(None::<String>)))
        .execute(conn)?;
    Ok(())
}

/// Drops the links of an event and its occurrences.
fn unlink_series(conn: &mut SqliteConnection, event_id: &str) -> Result<(), ApiError> {
    let ids: Vec<String> = events::table
        .filter(events::id.eq(event_id).or(events::recurring_event_id.eq(event_id)))
        .select(events::id)
        .load(conn)?;
    for some in ids.chunks(500) {
        diesel::delete(calendar_links::table.filter(calendar_links::event_id.eq_any(some))).execute(conn)?;
    }
    Ok(())
}

fn soft_delete(conn: &mut SqliteConnection, id: &str, now: NaiveDateTime) -> Result<(), ApiError> {
    let deleted = UpdateEventRecord { deleted_at: Some(Some(now)), updated_at: now, ..Default::default() };
    series::update(conn, id, &deleted)?;
    series::delete_exceptions(conn, id, None, now)
}

/// Brings back the occurrences that went with their series.
fn revive_exceptions(
    conn: &mut SqliteConnection,
    series_id: &str,
    deleted_at: Option<NaiveDateTime>,
    now: NaiveDateTime,
) -> Result<(), ApiError> {
    diesel::update(events::table)
        .filter(events::recurring_event_id.eq(series_id))
        .filter(events::deleted_at.eq(deleted_at))
        .set((events::deleted_at.eq(None::<NaiveDateTime>), events::updated_at.eq(now)))
        .execute(conn)?;
    Ok(())
}
