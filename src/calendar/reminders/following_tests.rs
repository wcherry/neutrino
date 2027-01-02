//! A reminder on a repeating event, from one occurrence to the next.

use std::sync::Arc;

use super::*;
use crate::auth::access_tokens::service::tests::{calendar, exec, pool, user};
use crate::calendar::events::attendees::AttendeesRepository;
use crate::calendar::events::dto::{SplitEventRequest, UpdateEventRequest};
use crate::calendar::events::{repository::EventsRepository, service::EventsService};
use crate::calendar::reminders::dto::UpdateReminderRequest;
use crate::calendar::reminders::{repository::RemindersRepository, service::RemindersService};
use crate::shared::{AuthenticatedUser, DbPool};

fn at(s: &str) -> NaiveDateTime {
    NaiveDateTime::parse_from_str(s, "%Y-%m-%d %H:%M").unwrap()
}

struct World {
    pool: DbPool,
    ada: AuthenticatedUser,
    events: EventsService,
    reminders: RemindersService,
}

/// An event from `start`, an hour long, with a reminder `r` due at `due`.
fn world(start: &str, rule: &str, zone: &str, due: &str) -> World {
    let pool = pool();
    let ada = user(&pool, "u1", "ada@example.com");
    calendar(&pool, "c", "u1");
    let end = at(start) + Duration::hours(1);
    exec(&pool, &format!(
        "INSERT INTO events (id, user_id, title, start_time, end_time, all_day, source, recurrence_rule, timezone, created_at, updated_at, cancelled, calendar_id, availability) \
         VALUES ('e', 'u1', 'Standup', '{start}:00', '{end}', 0, 'local', '{rule}', '{zone}', '2026-01-01 00:00:00', '2026-01-01 00:00:00', 0, 'c', 'busy')"
    ));
    exec(&pool, &format!(
        "INSERT INTO reminders (id, user_id, title, due_time, completed, linked_event_id, created_at, updated_at) \
         VALUES ('r', 'u1', 'Standup', '{due}:00', 0, 'e', '2026-01-01 00:00:00', '2026-01-01 00:00:00')"
    ));
    World {
        events: EventsService::new(Arc::new(EventsRepository::new(pool.clone())), Arc::new(AttendeesRepository::new(pool.clone()))),
        reminders: RemindersService::new(Arc::new(RemindersRepository::new(pool.clone()))),
        pool,
        ada,
    }
}

impl World {
    /// Where `r` is due after a round at `now`.
    fn after(&self, now: &str) -> String {
        let c = &mut self.pool.get().unwrap();
        round(c, at(now)).unwrap();
        let r: ReminderRecord = reminders::table.find("r").select(ReminderRecord::as_select()).first(c).unwrap();
        assert!(!r.completed);
        r.due_time.format("%Y-%m-%d %H:%M").to_string()
    }

    fn all(&self) -> Vec<(String, String)> {
        let c = &mut self.pool.get().unwrap();
        let rows: Vec<ReminderRecord> =
            reminders::table.order(reminders::due_time.asc()).select(ReminderRecord::as_select()).load(c).unwrap();
        rows.into_iter().map(|r| (r.linked_event_id.unwrap(), r.due_time.format("%Y-%m-%d %H:%M").to_string())).collect()
    }
}

#[test]
fn it_moves_to_the_next_occurrence_once_the_one_it_was_about_is_over() {
    // Mondays at nine in Los Angeles; the clocks go forward on 14 March.
    let w = world("2027-03-01 17:00", "FREQ=WEEKLY;BYDAY=MO", "America/Los_Angeles", "2027-03-01 16:45");
    assert_eq!(w.after("2027-02-20 00:00"), "2027-03-01 16:45");
    assert_eq!(w.after("2027-03-01 17:59"), "2027-03-01 16:45", "still on");
    exec(&w.pool, "UPDATE reminders SET notified_at = '2027-03-01 16:45:00'");
    assert_eq!(w.after("2027-03-01 18:00"), "2027-03-08 16:45");
    let c = &mut w.pool.get().unwrap();
    let pending: i64 = reminders::table.filter(reminders::notified_at.is_null()).count().get_result(c).unwrap();
    assert_eq!(pending, 1, "goes off again");
}

#[test]
fn it_keeps_to_the_time_of_day_and_passes_over_what_was_missed() {
    let w = world("2027-03-01 17:00", "FREQ=WEEKLY;BYDAY=MO", "America/Los_Angeles", "2027-03-01 16:45");
    assert_eq!(w.after("2027-03-10 00:00"), "2027-03-15 15:45");
}

#[test]
fn one_further_ahead_than_the_next_occurrence_still_comes_every_time() {
    // A week's notice of a daily event.
    let w = world("2027-03-08 09:00", "FREQ=DAILY", "UTC", "2027-03-01 09:00");
    assert_eq!(w.after("2027-03-01 20:59"), "2027-03-01 09:00");
    assert_eq!(w.after("2027-03-01 21:00"), "2027-03-02 09:00");
}

#[test]
fn after_the_last_occurrence_it_stays() {
    let w = world("2027-03-01 09:00", "FREQ=DAILY;COUNT=2", "UTC", "2027-03-01 08:45");
    assert_eq!(w.after("2027-03-01 10:00"), "2027-03-02 08:45");
    assert_eq!(w.after("2027-03-05 00:00"), "2027-03-02 08:45");
}

#[test]
fn it_follows_changed_and_cancelled_occurrences_and_a_moved_series() {
    let w = world("2027-03-01 09:00", "FREQ=WEEKLY", "UTC", "2027-03-01 08:45");
    w.after("2027-02-20 00:00");
    w.events.cancel_occurrence(&w.ada, "e", "2027-03-08T09:00:00Z").unwrap();
    let later = UpdateEventRequest {
        start_time: Some("2027-03-16T14:00:00Z".into()),
        end_time: Some("2027-03-16T15:00:00Z".into()),
        ..Default::default()
    };
    w.events.edit_occurrence(&w.ada, "e", "2027-03-15T09:00:00Z", later).unwrap();
    assert_eq!(w.after("2027-03-01 10:00"), "2027-03-16 13:45");
    // Cancelled while the reminder was waiting for it.
    w.events.cancel_occurrence(&w.ada, "e", "2027-03-15T09:00:00Z").unwrap();
    assert_eq!(w.after("2027-03-10 00:00"), "2027-03-22 08:45");
    // All of them an hour earlier, on the day itself.
    let earlier = UpdateEventRequest {
        start_time: Some("2027-03-01T08:00:00Z".into()),
        end_time: Some("2027-03-01T09:00:00Z".into()),
        ..Default::default()
    };
    w.events.update_event(&w.ada, "e", earlier).unwrap();
    assert_eq!(w.after("2027-03-22 07:00"), "2027-03-22 07:45");
}

#[test]
fn this_and_following_takes_the_reminder_along() {
    let split = |w: &World| {
        let changes = UpdateEventRequest {
            start_time: Some("2027-03-15T11:00:00Z".into()),
            end_time: Some("2027-03-15T12:00:00Z".into()),
            ..Default::default()
        };
        let req = SplitEventRequest { original_start_time: "2027-03-15T09:00:00Z".into(), changes };
        w.events.split_event(&w.ada, "e", req).unwrap().id
    };
    // Waiting for the first week: that one stays, and the new series has its own.
    let w = world("2027-03-01 09:00", "FREQ=WEEKLY", "UTC", "2027-03-01 08:45");
    let new = split(&w);
    assert_eq!(w.all(), [("e".into(), "2027-03-01 08:45".into()), (new, "2027-03-15 10:45".into())]);
    // Waiting for the week of the split: it goes along.
    let w = world("2027-03-01 09:00", "FREQ=WEEKLY", "UTC", "2027-03-15 08:45");
    let new = split(&w);
    assert_eq!(w.all(), [(new, "2027-03-15 10:45".into())]);
}

#[test]
fn ticking_it_off_moves_it_on_only_once_it_was_due() {
    let now = chrono::Utc::now().naive_utc();
    let minute = |t: NaiveDateTime| t.format("%Y-%m-%d %H:%M").to_string();
    let start = now - Duration::minutes(5);
    let w = world(&minute(start), "FREQ=DAILY", "UTC", &minute(start - Duration::minutes(15)));
    let done = || {
        let req = UpdateReminderRequest { completed: Some(true), ..Default::default() };
        w.reminders.update_reminder(&w.ada, "r", req).unwrap()
    };
    let tomorrow = (start - Duration::minutes(15) + Duration::days(1)).format("%Y-%m-%dT%H:%M:00Z").to_string();
    let first = done();
    assert_eq!((first.completed, &first.due_time), (false, &tomorrow));
    // The notification of today's, acted on afterwards.
    let again = done();
    assert_eq!((again.completed, &again.due_time), (false, &tomorrow));
}

#[test]
fn another_time_for_it_is_kept_from_then_on() {
    let w = world("2027-03-01 09:00", "FREQ=WEEKLY", "UTC", "2027-03-01 08:45");
    w.after("2027-02-20 00:00");
    let req = UpdateReminderRequest { due_time: Some("2027-03-01T08:00:00Z".into()), ..Default::default() };
    w.reminders.update_reminder(&w.ada, "r", req).unwrap();
    assert_eq!(w.after("2027-03-01 10:00"), "2027-03-08 08:00");
}

#[test]
fn a_reminder_of_its_own_or_of_an_event_that_does_not_repeat_is_left_alone() {
    let w = world("2027-03-01 09:00", "", "UTC", "2027-03-01 08:45");
    exec(&w.pool, "UPDATE events SET recurrence_rule = NULL");
    assert_eq!(w.after("2027-04-01 10:00"), "2027-03-01 08:45");
    let w = world("2027-03-01 09:00", "FREQ=WEEKLY", "UTC", "2027-03-01 08:45");
    exec(&w.pool, "UPDATE reminders SET recurrence_rule = 'FREQ=DAILY'");
    assert_eq!(w.after("2027-04-01 10:00"), "2027-03-01 08:45");
}
