//! What two-way sync keeps the same on both sides, and how two versions of it are compared.

use crate::calendar::events::model::{EventRecord, UpdateEventRecord};
use crate::calendar::events::series::MATCH_WINDOW;
use chrono::{Duration, NaiveDateTime, NaiveTime, TimeZone};
use serde::{Deserialize, Serialize};

/// When an event is. One thing, not five: taking a start from one side and an end from the other
/// makes a time nobody chose.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct When {
    pub start: NaiveDateTime,
    /// An all-day event ends on its last day at 23:59:59, as events do everywhere in Neutrino.
    pub end: NaiveDateTime,
    pub all_day: bool,
    pub timezone: Option<String>,
    pub rrule: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Fields {
    pub title: String,
    pub description: Option<String>,
    pub location: Option<String>,
    pub availability: String,
    pub when: When,
    /// An occurrence that was deleted from its series.
    pub cancelled: bool,
}

fn filled(s: &Option<String>) -> Option<String> {
    s.clone().filter(|s| !s.is_empty())
}

impl When {
    /// All-day times put in the one form; no zone on a date.
    pub fn new(
        start: NaiveDateTime,
        end: NaiveDateTime,
        all_day: bool,
        timezone: Option<String>,
        rrule: Option<String>,
    ) -> When {
        let rrule = rrule.filter(|r| !r.is_empty());
        if !all_day {
            let timezone = timezone.filter(|z| !z.is_empty());
            return When { start, end: end.max(start), all_day, timezone, rrule };
        }
        // Midnight after the last day, or some time on it: both are written here.
        let last = if end.time() == NaiveTime::MIN && end.date() > start.date() {
            end.date() - Duration::days(1)
        } else {
            end.date().max(start.date())
        };
        When {
            start: start.date().and_time(NaiveTime::MIN),
            end: last.and_hms_opt(23, 59, 59).unwrap(),
            all_day,
            timezone: None,
            rrule,
        }
    }

    /// Whether this series has an occurrence at `at`, give or take what `MATCH_WINDOW` is for.
    /// `None` when its rule can't be read.
    pub fn has_occurrence(&self, at: NaiveDateTime) -> Option<bool> {
        self.occurrence_near(at).map(|found| found.is_some())
    }

    /// When exactly the occurrence that a client puts at `at` starts.
    pub fn occurrence_near(&self, at: NaiveDateTime) -> Option<Option<NaiveDateTime>> {
        let Some(rule) = &self.rrule else { return Some((at == self.start).then_some(at)) };
        let zone: chrono_tz::Tz = self.timezone.as_deref().and_then(|z| z.parse().ok()).unwrap_or(chrono_tz::UTC);
        let local = zone.from_utc_datetime(&self.start).format("%Y%m%dT%H%M%S");
        let text = format!("DTSTART;TZID={}:{local}\nRRULE:{rule}", zone.name());
        let set = text.parse::<rrule::RRuleSet>().ok()?;
        let near = |t: NaiveDateTime| rrule::Tz::UTC.from_utc_datetime(&t);
        let found = set.after(near(at - MATCH_WINDOW)).before(near(at + MATCH_WINDOW)).all(1);
        Some(found.dates.first().map(|t| t.naive_utc()))
    }

    /// The day after an all-day event's last, which is how every provider writes its end.
    pub fn day_after(&self) -> chrono::NaiveDate {
        self.end.date() + Duration::days(1)
    }
}

impl Fields {
    pub fn of(e: &EventRecord) -> Fields {
        Fields {
            title: e.title.clone(),
            description: filled(&e.description),
            location: filled(&e.location),
            availability: e.availability.clone(),
            when: When::new(
                e.start_time,
                e.end_time,
                e.all_day,
                e.timezone.clone(),
                e.recurrence_rule.clone(),
            ),
            cancelled: e.cancelled,
        }
    }

    pub fn parse(json: Option<&str>) -> Option<Fields> {
        serde_json::from_str(json?).ok()
    }

    pub fn json(&self) -> String {
        serde_json::to_string(self).expect("fields are plain data")
    }

    /// The occurrence of this series that started at `original`, before anybody changed it.
    pub fn occurrence(&self, original: NaiveDateTime) -> Fields {
        let length = self.when.end - self.when.start;
        let when = When { start: original, end: original + length, rrule: None, ..self.when.clone() };
        Fields { when, cancelled: false, ..self.clone() }
    }

    /// This, as a change to an event's row.
    pub fn as_update(&self, now: NaiveDateTime) -> UpdateEventRecord {
        UpdateEventRecord {
            title: Some(self.title.clone()),
            description: Some(self.description.clone()),
            start_time: Some(self.when.start),
            end_time: Some(self.when.end),
            all_day: Some(self.when.all_day),
            location: Some(self.location.clone()),
            recurrence_rule: Some(self.when.rrule.clone()),
            updated_at: now,
            timezone: Some(self.when.timezone.clone()),
            cancelled: Some(self.cancelled),
            availability: Some(self.availability.clone()),
            ..Default::default()
        }
    }
}

/// Both sides brought together.
pub struct Merged {
    /// What the event is now.
    pub event: Fields,
    /// What to remember the local side as having been: a change that the provider doesn't have
    /// yet still differs from this, so it is sent.
    pub local_base: Fields,
}

/// Brings the provider's changes, `was` to `is`, into `local`, which was last in agreement at
/// `local_base`. Something only one side changed keeps that change. Something both changed goes to
/// whoever changed the event last.
pub fn merge(local: &Fields, local_base: &Fields, was: &Fields, is: &Fields, local_is_later: bool) -> Merged {
    let mut event = local.clone();
    let mut base = local_base.clone();
    macro_rules! part {
        ($f:ident) => {
            let theirs = was.$f != is.$f;
            let ours = local.$f != local_base.$f;
            // The same change on both sides is a change that has already been sent.
            if theirs && (local.$f == is.$f || !(ours && local_is_later)) {
                event.$f = is.$f.clone();
                base.$f = is.$f.clone();
            }
        };
    }
    part!(title);
    part!(description);
    part!(location);
    part!(availability);
    part!(when);
    part!(cancelled);
    Merged { event, local_base: base }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn at(s: &str) -> NaiveDateTime {
        NaiveDateTime::parse_from_str(s, "%Y-%m-%d %H:%M:%S").unwrap()
    }

    fn event() -> Fields {
        Fields {
            title: "Standup".into(),
            description: None,
            location: None,
            availability: "busy".into(),
            when: When::new(at("2026-10-06 19:00:00"), at("2026-10-06 20:00:00"), false, None, None),
            cancelled: false,
        }
    }

    #[test]
    fn every_way_of_writing_an_all_day_end_is_the_same_event() {
        let start = at("2026-10-06 00:00:00");
        let written = [at("2026-10-08 00:00:00"), at("2026-10-07 23:59:59")]
            .map(|end| When::new(start, end, true, Some("Europe/Paris".into()), Some(String::new())));
        assert_eq!(written[0], written[1]);
        assert_eq!(written[0].end, at("2026-10-07 23:59:59"));
        assert_eq!(written[0].day_after().to_string(), "2026-10-08");
        assert_eq!((written[0].timezone.clone(), written[0].rrule.clone()), (None, None));
        // One that gives its own first day as its end lasts that day.
        assert_eq!(When::new(start, start, true, None, None).end, at("2026-10-06 23:59:59"));
    }

    #[test]
    fn a_series_knows_its_own_occurrences() {
        let series = |rule: &str, zone: Option<&str>| {
            When::new(at("2026-10-06 19:00:00"), at("2026-10-06 20:00:00"), false, zone.map(String::from), Some(rule.into()))
        };
        let weekly = series("FREQ=WEEKLY;BYDAY=TU,TH;UNTIL=20261231T235959Z", Some("America/Los_Angeles"));
        assert_eq!(weekly.has_occurrence(at("2026-10-06 19:00:00")), Some(true));
        assert_eq!(weekly.has_occurrence(at("2026-10-08 19:00:00")), Some(true));
        assert_eq!(weekly.has_occurrence(at("2026-10-07 19:00:00")), Some(false));
        assert_eq!(weekly.has_occurrence(at("2026-10-01 19:00:00")), Some(false), "before it starts");
        // The clocks go back on 1 November: noon there is an hour later in UTC.
        assert_eq!(weekly.has_occurrence(at("2026-11-03 20:00:00")), Some(true));
        assert_eq!(weekly.has_occurrence(at("2027-01-05 20:00:00")), Some(false), "after it ends");
        assert_eq!(series("FREQ=DAILY;COUNT=3", None).has_occurrence(at("2026-10-08 19:00:00")), Some(true));
        assert_eq!(series("FREQ=DAILY;COUNT=3", None).has_occurrence(at("2026-10-09 19:00:00")), Some(false));
        assert_eq!(series("FREQ=SOMETIMES", None).has_occurrence(at("2026-10-06 19:00:00")), None);
    }

    #[test]
    fn changes_to_different_parts_are_both_kept() {
        let was = event();
        let local = Fields { title: "Daily".into(), ..was.clone() };
        let is = Fields { location: Some("Room 2".into()), ..was.clone() };
        let m = merge(&local, &was, &was, &is, false);
        assert_eq!((m.event.title.as_str(), m.event.location.as_deref()), ("Daily", Some("Room 2")));
        // The title still has to go out; the room doesn't have to come back.
        assert_eq!((m.local_base.title.as_str(), m.local_base.location.as_deref()), ("Standup", Some("Room 2")));
    }

    #[test]
    fn the_later_change_to_one_part_wins() {
        let was = event();
        let local = Fields { title: "Ours".into(), ..was.clone() };
        let is = Fields { title: "Theirs".into(), ..was.clone() };
        let later = merge(&local, &was, &was, &is, true);
        assert_eq!((later.event.title.as_str(), later.local_base.title.as_str()), ("Ours", "Standup"));
        let earlier = merge(&local, &was, &was, &is, false);
        assert_eq!((earlier.event.title.as_str(), earlier.local_base.title.as_str()), ("Theirs", "Theirs"));
    }

    #[test]
    fn what_a_provider_rewrote_is_not_a_change_by_anybody() {
        // The provider keeps "Standup" as "STANDUP". Its own later change is all that comes in.
        let local = event();
        let was = Fields { title: "STANDUP".into(), ..event() };
        let is = Fields { location: Some("Room 2".into()), ..was.clone() };
        let m = merge(&local, &local, &was, &is, false);
        assert_eq!((m.event.title.as_str(), m.event.location.as_deref()), ("Standup", Some("Room 2")));
        assert_eq!(m.event, m.local_base);
    }
}
