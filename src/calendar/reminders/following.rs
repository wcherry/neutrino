//! Reminders on a repeating event, which follow it from one time it takes place to the next.
//! Design: "Reminders of a repeating event" in `agent_docs/recurrence-exceptions.md`.
//!
//! Such a reminder is one row, due before one occurrence. Once it has gone off and that occurrence
//! is over, it is moved to the next. Every client then shows and schedules it like any reminder
//! that was moved, so none of them has to know.

use chrono::{Duration, NaiveDateTime};
use diesel::prelude::*;

use crate::calendar::events::model::EventRecord;
use crate::calendar::events::series;
use crate::calendar::recurrence::Rule;
use crate::calendar::reminders::model::ReminderRecord;
use crate::schema::{events, reminders};
use crate::shared::ApiError;

/// How far ahead the next occurrence is looked for: first a little over a year, which nearly every
/// event has one in, then as far as a rule can reasonably reach.
const AHEAD: [Duration; 2] = [Duration::days(400), Duration::days(366 * 12)];

/// When a repeating event takes place, and until when.
struct Taking {
    start: NaiveDateTime,
    end: NaiveDateTime,
}

/// What a reminder follows: its event, if that repeats, is there, and the reminder has no rule of
/// its own.
pub fn followed(conn: &mut SqliteConnection, reminder: &ReminderRecord) -> Result<Option<EventRecord>, ApiError> {
    if reminder.recurrence_rule.as_deref().is_some_and(|r| !r.is_empty()) {
        return Ok(None);
    }
    let Some(event_id) = &reminder.linked_event_id else { return Ok(None) };
    Ok(events::table
        .find(event_id)
        .filter(events::deleted_at.is_null())
        .filter(events::cancelled.eq(false))
        .select(EventRecord::as_select())
        .first(conn)
        .optional()?
        .filter(|e| e.recurrence_rule.as_deref().is_some_and(|r| !r.is_empty())))
}

/// Brings every open reminder on a repeating event to where it should be.
pub fn round(conn: &mut SqliteConnection, now: NaiveDateTime) -> Result<(), ApiError> {
    let open: Vec<ReminderRecord> = reminders::table
        .inner_join(events::table.on(reminders::linked_event_id.eq(events::id.nullable())))
        .filter(reminders::completed.eq(false))
        .filter(events::recurrence_rule.is_not_null())
        .filter(events::deleted_at.is_null())
        .select(ReminderRecord::as_select())
        .load(conn)?;
    for reminder in open {
        if let Some(event) = followed(conn, &reminder)? {
            bring_up_to_date(conn, &reminder, &event, now)?;
        }
    }
    Ok(())
}

fn bring_up_to_date(
    conn: &mut SqliteConnection,
    reminder: &ReminderRecord,
    event: &EventRecord,
    now: NaiveDateTime,
) -> Result<(), ApiError> {
    let lead = lead_of(conn, reminder, event)?;
    let about = reminder.due_time + lead;
    let occurrence = taking_place(conn, event, about)?.into_iter().find(|t| t.start == about);
    // Moved or cancelled, its event may now take place before the time the reminder was due.
    let after = if occurrence.is_some() { reminder.due_time.max(now) } else { now };
    let next = next_due(conn, event, lead, after)?;
    let over = match (&occurrence, next) {
        // It has gone off. It stays where it is until what it was about is over, so that a page
        // opened meanwhile still shows it, but moves in good time for a phone to hear of the next:
        // a week's notice of a daily event is due again tomorrow.
        (Some(o), Some(next)) if reminder.due_time <= now => {
            now >= o.end.min(reminder.due_time + (next - reminder.due_time) / 2)
        }
        (Some(_), _) => false,
        // The event was moved, or this time was cancelled.
        (None, _) => true,
    };
    match next {
        Some(due) if over => move_to(conn, reminder, due, lead, now),
        _ if reminder.lead_seconds != Some(lead.num_seconds()) => {
            diesel::update(reminders::table.find(&reminder.id))
                .set(reminders::lead_seconds.eq(Some(lead.num_seconds())))
                .execute(conn)?;
            Ok(())
        }
        _ => Ok(()),
    }
}

/// Ticking one off is for the time it has just gone off for, and moves it to the next. Returns
/// whether it stays open. One that isn't due yet stays as it is: "Mark as done" on yesterday's
/// notification arrives after the reminder has moved on, and must not lose tomorrow's.
pub fn done(
    conn: &mut SqliteConnection,
    reminder: &ReminderRecord,
    event: &EventRecord,
    now: NaiveDateTime,
) -> Result<bool, ApiError> {
    if reminder.due_time > now {
        return Ok(true);
    }
    let lead = lead_of(conn, reminder, event)?;
    let Some(due) = next_due(conn, event, lead, now)? else { return Ok(false) };
    move_to(conn, reminder, due, lead, now)?;
    Ok(true)
}

/// "This and following": the reminders go on with the new series. One whose next time is before the
/// split stays with the old series too, for the times that are left there.
pub fn carry_over(
    conn: &mut SqliteConnection,
    before: &EventRecord,
    at: NaiveDateTime,
    after: &EventRecord,
    now: NaiveDateTime,
) -> Result<(), ApiError> {
    let linked: Vec<ReminderRecord> = reminders::table
        .filter(reminders::linked_event_id.eq(&before.id))
        .filter(reminders::completed.eq(false))
        .select(ReminderRecord::as_select())
        .load(conn)?;
    for reminder in linked {
        if reminder.recurrence_rule.as_deref().is_some_and(|r| !r.is_empty()) {
            continue;
        }
        let lead = lead_of(conn, &reminder, before)?;
        let due = after.start_time - lead;
        let due = if due > now { Some(due) } else { next_due(conn, after, lead, now)? };
        let Some(due) = due else { continue };
        let moves = reminder.due_time + lead >= at - series::MATCH_WINDOW;
        if moves {
            diesel::update(reminders::table.find(&reminder.id))
                .set(reminders::linked_event_id.eq(Some(&after.id)))
                .execute(conn)?;
            move_to(conn, &reminder, due, lead, now)?;
        } else {
            diesel::insert_into(reminders::table)
                .values((
                    reminders::id.eq(uuid::Uuid::new_v4().to_string()),
                    reminders::user_id.eq(&reminder.user_id),
                    reminders::title.eq(&reminder.title),
                    reminders::due_time.eq(due),
                    reminders::completed.eq(false),
                    reminders::linked_event_id.eq(Some(&after.id)),
                    reminders::lead_seconds.eq(Some(lead.num_seconds())),
                    reminders::created_at.eq(now),
                    reminders::updated_at.eq(now),
                ))
                .execute(conn)?;
        }
    }
    Ok(())
}

fn move_to(
    conn: &mut SqliteConnection,
    reminder: &ReminderRecord,
    due: NaiveDateTime,
    lead: Duration,
    now: NaiveDateTime,
) -> Result<(), ApiError> {
    diesel::update(reminders::table.find(&reminder.id))
        .set((
            reminders::due_time.eq(due),
            reminders::lead_seconds.eq(Some(lead.num_seconds())),
            reminders::notified_at.eq(None::<NaiveDateTime>),
            reminders::updated_at.eq(now),
        ))
        .execute(conn)?;
    Ok(())
}

/// How long before its occurrence the reminder is due. Worked out the first time from the due time
/// alone, since that is all a client sends: it is for the first time the event takes place from then
/// on. (Or for the very first one, which a reminder made with the event is for, however early.)
fn lead_of(conn: &mut SqliteConnection, reminder: &ReminderRecord, event: &EventRecord) -> Result<Duration, ApiError> {
    if let Some(seconds) = reminder.lead_seconds {
        return Ok(Duration::seconds(seconds));
    }
    let due = reminder.due_time;
    if due <= event.start_time {
        return Ok(event.start_time - due);
    }
    for ahead in AHEAD {
        if let Some(t) = taking_place(conn, event, due + ahead)?.into_iter().find(|t| t.start >= due) {
            return Ok(t.start - due);
        }
    }
    Ok(Duration::zero())
}

/// The next time after `after` that a reminder with this lead is due.
fn next_due(
    conn: &mut SqliteConnection,
    event: &EventRecord,
    lead: Duration,
    after: NaiveDateTime,
) -> Result<Option<NaiveDateTime>, ApiError> {
    for ahead in AHEAD {
        if let Some(t) = taking_place(conn, event, after + lead + ahead)?.into_iter().find(|t| t.start - lead > after) {
            return Ok(Some(t.start - lead));
        }
    }
    Ok(None)
}

/// Every time a repeating event takes place up to `to`, in order, with the ones changed or cancelled
/// on their own put right. What `expandRecurringEvents` does on the web.
fn taking_place(conn: &mut SqliteConnection, event: &EventRecord, to: NaiveDateTime) -> Result<Vec<Taking>, ApiError> {
    let length = event.end_time - event.start_time;
    let Some(rule) = event.recurrence_rule.as_deref().and_then(Rule::parse) else {
        return Ok(vec![Taking { start: event.start_time, end: event.end_time }]);
    };
    let tz = series::zone(event.timezone.as_deref());
    let mut starts: Vec<NaiveDateTime> =
        crate::calendar::recurrence::occurrences(event.start_time.and_utc(), &rule, tz, to.and_utc())
            .into_iter()
            .map(|t| t.naive_utc())
            .collect();
    let mut out = Vec::new();
    for change in series::exceptions_of(conn, &event.id)? {
        let Some(original) = change.original_start_time else { continue };
        let nearest = (0..starts.len())
            .min_by_key(|i| (starts[*i] - original).abs())
            .filter(|i| (starts[*i] - original).abs() <= series::MATCH_WINDOW);
        let Some(i) = nearest else { continue };
        starts.swap_remove(i);
        if !change.cancelled {
            out.push(Taking { start: change.start_time, end: change.end_time });
        }
    }
    out.extend(starts.into_iter().map(|start| Taking { start, end: start + length }));
    out.sort_by_key(|t| t.start);
    Ok(out)
}

#[cfg(test)]
#[path = "following_tests.rs"]
mod tests;
