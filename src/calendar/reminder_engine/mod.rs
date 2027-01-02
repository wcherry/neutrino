//! Pushes reminders when they are due (`agent_docs/push-notifications.md`).
//!
//! The phones schedule their own, and an open page shows its own; this is what reaches a browser
//! with the app closed. A repeating reminder is due again once the one before it is dealt with,
//! which clears `notified_at`. One on a repeating event moves on by itself (`reminders::following`).

use std::sync::Arc;

use chrono::{Duration, NaiveDateTime, Utc};
use diesel::prelude::*;

use crate::calendar::reminders::following;
use crate::calendar::reminders::model::ReminderRecord;
use crate::push::sender::Push;
use crate::push::store::{self as push_store, Category, News};
use crate::schema::{calendars, events, reminders};
use crate::shared::ApiError;

const PERIOD: std::time::Duration = std::time::Duration::from_secs(10);
/// How often the reminders on repeating events are brought up to date, in rounds: every five
/// minutes, and when the server starts.
const FOLLOW_EVERY: u64 = 30;
/// A reminder found later than this, because the server was down, is no longer news.
const TOO_LATE: Duration = Duration::hours(12);

pub async fn run(push: Arc<Push>) {
    let mut tick = tokio::time::interval(PERIOD);
    tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    for n in 0u64.. {
        tick.tick().await;
        let push = push.clone();
        let done = tokio::task::spawn_blocking(move || {
            push.db(|c| {
                let now = Utc::now().naive_utc();
                round(c, now)?;
                if n % FOLLOW_EVERY == 0 {
                    following::round(c, now)?;
                }
                Ok(())
            })
        })
        .await;
        match done {
            Ok(Ok(())) => {}
            Ok(Err(e)) => tracing::error!(error = ?e, "reminders: a round failed"),
            Err(e) => tracing::error!(error = %e, "reminders: a round failed"),
        }
    }
}

/// Queue every reminder that has come due, once.
pub fn round(conn: &mut SqliteConnection, now: NaiveDateTime) -> Result<(), ApiError> {
    let due: Vec<ReminderRecord> = reminders::table
        .filter(reminders::due_time.le(now))
        .filter(reminders::completed.eq(false))
        .filter(reminders::notified_at.is_null())
        .select(ReminderRecord::as_select())
        .load(conn)?;
    for reminder in due {
        if now - reminder.due_time < TOO_LATE && is_shown(conn, &reminder)? {
            let news = News {
                // The id, as the calendar page tags its own: with it open, the two are one.
                tag: reminder.id.clone(),
                title: reminder.title.clone(),
                body: "Reminder".into(),
                path: "/calendar".into(),
            };
            push_store::queue(conn, &reminder.user_id, Category::Reminder, &news, now)?;
        }
        // Not `updated_at`: nothing about the reminder has changed for the user.
        diesel::update(reminders::table.find(&reminder.id))
            .set(reminders::notified_at.eq(Some(now)))
            .execute(conn)?;
    }
    Ok(())
}

/// Not for an event that is gone, or in a calendar the user has hidden. The phones do the same.
fn is_shown(conn: &mut SqliteConnection, reminder: &ReminderRecord) -> Result<bool, ApiError> {
    let Some(event_id) = &reminder.linked_event_id else {
        return Ok(true);
    };
    let event: Option<(Option<String>, Option<NaiveDateTime>, bool)> = events::table
        .find(event_id)
        .select((events::calendar_id, events::deleted_at, events::cancelled))
        .first(conn)
        .optional()?;
    let Some((calendar_id, None, false)) = event else {
        return Ok(false);
    };
    let visible: Option<bool> = match calendar_id {
        Some(id) => calendars::table.find(id).select(calendars::visible).first(conn).optional()?,
        None => None,
    };
    Ok(visible.unwrap_or(true))
}
