//! Microsoft's way of writing how an event repeats, to and from an RRULE.

use super::fields::When;
use crate::calendar::dav::ical;
use chrono::{Datelike, Duration, NaiveDate, NaiveDateTime, NaiveTime, TimeZone};
use chrono_tz::Tz;
use serde_json::{json, Value};

const DAYS: [(&str, &str); 7] = [
    ("MO", "monday"),
    ("TU", "tuesday"),
    ("WE", "wednesday"),
    ("TH", "thursday"),
    ("FR", "friday"),
    ("SA", "saturday"),
    ("SU", "sunday"),
];
const INDEXES: [(i32, &str); 5] = [(1, "first"), (2, "second"), (3, "third"), (4, "fourth"), (-1, "last")];

fn local_date(at: NaiveDateTime, zone: Tz) -> NaiveDate {
    zone.from_utc_datetime(&at).date_naive()
}

/// The RRULE of a Graph `recurrence`. `None` for one that isn't understood.
pub fn to_rrule(recurrence: &Value, all_day: bool, zone: Tz) -> Option<String> {
    let (pattern, range) = (&recurrence["pattern"], &recurrence["range"]);
    let number = |v: &Value| v.as_i64().filter(|n| *n > 0);
    let mut out = vec![];
    let days: Vec<&str> = pattern["daysOfWeek"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|d| DAYS.iter().find(|(_, name)| Some(*name) == d.as_str()).map(|(short, _)| *short))
        .collect();
    let interval = number(&pattern["interval"]).unwrap_or(1);
    let every = |freq: &str| {
        let mut parts = vec![format!("FREQ={freq}")];
        if interval > 1 {
            parts.push(format!("INTERVAL={interval}"));
        }
        parts
    };
    // "The second Tuesday", or with several days "the first of these to come round".
    let relative = || -> Option<Vec<String>> {
        let index = INDEXES.iter().find(|(_, name)| Some(*name) == pattern["index"].as_str()).map_or(1, |(n, _)| *n);
        match days.as_slice() {
            [] => None,
            [day] => Some(vec![format!("BYDAY={index}{day}")]),
            several => Some(vec![format!("BYDAY={}", several.join(",")), format!("BYSETPOS={index}")]),
        }
    };
    let month = || number(&pattern["month"]).map(|m| format!("BYMONTH={m}"));
    let day_of_month = || number(&pattern["dayOfMonth"]).map(|d| format!("BYMONTHDAY={d}"));
    match pattern["type"].as_str()? {
        "daily" => out.extend(every("DAILY")),
        "weekly" => {
            out.extend(every("WEEKLY"));
            if !days.is_empty() {
                out.push(format!("BYDAY={}", days.join(",")));
            }
            // It matters only when weeks are skipped, and Monday is what an RRULE means by nothing.
            let first = DAYS.iter().find(|(_, name)| Some(*name) == pattern["firstDayOfWeek"].as_str());
            if let Some((day, _)) = first.filter(|(day, _)| interval > 1 && *day != "MO") {
                out.push(format!("WKST={day}"));
            }
        }
        "absoluteMonthly" => {
            out.extend(every("MONTHLY"));
            out.push(day_of_month()?);
        }
        "relativeMonthly" => {
            out.extend(every("MONTHLY"));
            out.extend(relative()?);
        }
        "absoluteYearly" => {
            out.extend(every("YEARLY"));
            out.extend([month()?, day_of_month()?]);
        }
        "relativeYearly" => {
            out.extend(every("YEARLY"));
            out.push(month()?);
            out.extend(relative()?);
        }
        _ => return None,
    }
    match range["type"].as_str() {
        Some("endDate") => {
            let last: NaiveDate = range["endDate"].as_str()?.parse().ok()?;
            let until = if all_day {
                last.and_hms_opt(23, 59, 59)?
            } else {
                ical::from_local(zone, (last + Duration::days(1)).and_time(NaiveTime::MIN))? - Duration::seconds(1)
            };
            out.push(format!("UNTIL={}", ical::utc_stamp(until)));
        }
        Some("numbered") => out.push(format!("COUNT={}", number(&range["numberOfOccurrences"])?)),
        _ => {}
    }
    Some(out.join(";"))
}

/// The Graph `recurrence` of an event that repeats. An error, in words, for a rule that Outlook has
/// no way of saying.
pub fn from_rrule(when: &When, zone: Tz) -> Result<Value, String> {
    let rule = when.rrule.as_deref().unwrap_or_default().to_ascii_uppercase();
    let unsaid = || format!("Outlook can’t repeat an event by {rule}");
    let first = if when.all_day { when.start.date() } else { local_date(when.start, zone) };
    let (mut freq, mut interval, mut until, mut count) = (String::new(), 1, None, None);
    let (mut by_day, mut position, mut month_day, mut month, mut week_start) = (vec![], None, None, None, "MO".to_string());
    for part in rule.split(';').filter(|p| !p.is_empty()) {
        let (key, value) = part.split_once('=').ok_or_else(unsaid)?;
        let number = || value.parse::<i32>().map_err(|_| unsaid());
        match key {
            "FREQ" => freq = value.to_string(),
            "INTERVAL" => interval = number()?,
            "COUNT" => count = Some(number()?),
            "UNTIL" => until = Some(ical::read_time_value(value, None, None).ok_or_else(unsaid)?.0),
            "BYDAY" => {
                for day in value.split(',') {
                    let (n, name) = day.split_at(day.len().saturating_sub(2));
                    let (_, long) = DAYS.iter().find(|(short, _)| *short == name).ok_or_else(unsaid)?;
                    let n = if n.is_empty() { None } else { Some(n.parse::<i32>().map_err(|_| unsaid())?) };
                    by_day.push((n, *long));
                }
            }
            "BYSETPOS" => position = Some(number()?),
            "BYMONTHDAY" => month_day = Some(number()?),
            "BYMONTH" => month = Some(number()?),
            "WKST" => week_start = value.to_string(),
            _ => return Err(unsaid()),
        }
    }
    let days: Vec<&str> = by_day.iter().map(|(_, day)| *day).collect();
    let numbered: Vec<i32> = by_day.iter().filter_map(|(n, _)| *n).collect();
    // Which of the days in a month: "2TU", or "TU" with a position beside it.
    let index = || -> Result<&str, String> {
        let n = match (numbered.as_slice(), position) {
            ([n], None) if days.len() == 1 => *n,
            ([], Some(n)) => n,
            _ => return Err(unsaid()),
        };
        INDEXES.iter().find(|(i, _)| *i == n).map(|(_, name)| *name).ok_or_else(unsaid)
    };
    let own_day = DAYS[first.weekday().num_days_from_monday() as usize].1;
    let day_of_month = || match month_day {
        Some(d) if d < 1 => Err(unsaid()),
        d => Ok(d.unwrap_or(first.day() as i32)),
    };
    let plain_days = numbered.is_empty() && position.is_none() && month_day.is_none() && month.is_none();
    let mut pattern = match freq.as_str() {
        "DAILY" if plain_days && days.is_empty() => json!({ "type": "daily" }),
        // Every weekday, as some write it.
        "DAILY" if plain_days && interval == 1 => json!({ "type": "weekly", "daysOfWeek": days, "firstDayOfWeek": "monday" }),
        "WEEKLY" if plain_days => {
            let (_, start) = DAYS.iter().find(|(short, _)| *short == week_start).ok_or_else(unsaid)?;
            let days = if days.is_empty() { vec![own_day] } else { days.clone() };
            json!({ "type": "weekly", "daysOfWeek": days, "firstDayOfWeek": start })
        }
        "MONTHLY" if month.is_none() && days.is_empty() && position.is_none() => {
            json!({ "type": "absoluteMonthly", "dayOfMonth": day_of_month()? })
        }
        "MONTHLY" if month.is_none() && month_day.is_none() => {
            json!({ "type": "relativeMonthly", "daysOfWeek": days, "index": index()? })
        }
        "YEARLY" if days.is_empty() && position.is_none() => {
            json!({ "type": "absoluteYearly", "month": month.unwrap_or(first.month() as i32), "dayOfMonth": day_of_month()? })
        }
        "YEARLY" if month_day.is_none() && month.is_some() => {
            json!({ "type": "relativeYearly", "month": month, "daysOfWeek": days, "index": index()? })
        }
        _ => return Err(unsaid()),
    };
    pattern["interval"] = json!(interval);
    let mut range = json!({ "startDate": first.to_string(), "recurrenceTimeZone": zone.name() });
    match (count, until) {
        (Some(n), _) => {
            range["type"] = json!("numbered");
            range["numberOfOccurrences"] = json!(n);
        }
        (None, Some(at)) => {
            range["type"] = json!("endDate");
            // An occurrence later that day than the rule ends isn't in it.
            let day = if when.all_day { at.date() } else { local_date(at, zone) };
            let last = ical::from_local(zone, day.and_time(zone.from_utc_datetime(&when.start).time()));
            let over = !when.all_day && last.is_some_and(|t| t > at);
            range["endDate"] = json!((day - Duration::days(i64::from(over))).to_string());
        }
        (None, None) => range["type"] = json!("noEnd"),
    }
    Ok(json!({ "pattern": pattern, "range": range }))
}

/// The start of the occurrence of a series that is on `day`.
pub fn on_day(when: &When, day: NaiveDate, zone: Tz) -> Option<NaiveDateTime> {
    if when.all_day {
        return Some(day.and_time(NaiveTime::MIN));
    }
    ical::from_local(zone, day.and_time(zone.from_utc_datetime(&when.start).time()))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn when(rule: &str, all_day: bool) -> When {
        // Tuesday 6 October 2026, 18:00 in Los Angeles, which is Wednesday in UTC.
        let start = NaiveDate::from_ymd_opt(2026, 10, 7).unwrap().and_hms_opt(1, 0, 0).unwrap();
        let start = if all_day { NaiveDate::from_ymd_opt(2026, 10, 6).unwrap().and_hms_opt(0, 0, 0).unwrap() } else { start };
        When::new(start, start + Duration::hours(1), all_day, Some("America/Los_Angeles".into()), Some(rule.into()))
    }

    const LA: Tz = chrono_tz::America::Los_Angeles;

    #[test]
    fn rules_come_back_as_they_went() {
        for rule in [
            "FREQ=DAILY",
            "FREQ=DAILY;INTERVAL=3;COUNT=5",
            "FREQ=WEEKLY;BYDAY=TU,TH",
            "FREQ=WEEKLY;INTERVAL=2;BYDAY=TU;WKST=SU",
            "FREQ=MONTHLY;BYMONTHDAY=6",
            "FREQ=MONTHLY;INTERVAL=2;BYDAY=1TU",
            "FREQ=MONTHLY;BYDAY=-1FR",
            "FREQ=MONTHLY;BYDAY=MO,TU,WE,TH,FR;BYSETPOS=-1",
            "FREQ=YEARLY;BYMONTH=10;BYMONTHDAY=6",
            "FREQ=YEARLY;BYMONTH=11;BYDAY=4TH",
            // The end of 31 December in Los Angeles.
            "FREQ=WEEKLY;BYDAY=TU;UNTIL=20270101T075959Z",
        ] {
            let there = from_rrule(&when(rule, false), LA).unwrap();
            assert_eq!(to_rrule(&there, false, LA).as_deref(), Some(rule), "{there}");
        }
        let there = from_rrule(&when("FREQ=DAILY;UNTIL=20261231T235959Z", true), LA).unwrap();
        assert_eq!(there["range"]["endDate"], "2026-12-31");
        assert_eq!(to_rrule(&there, true, LA).as_deref(), Some("FREQ=DAILY;UNTIL=20261231T235959Z"));
    }

    #[test]
    fn what_a_rule_leaves_to_the_start_is_said_in_the_events_own_zone() {
        let weekly = from_rrule(&when("FREQ=WEEKLY", false), LA).unwrap();
        assert_eq!(weekly["pattern"]["daysOfWeek"], json!(["tuesday"]));
        assert_eq!(weekly["range"]["startDate"], "2026-10-06");
        let monthly = from_rrule(&when("FREQ=MONTHLY", false), LA).unwrap();
        assert_eq!(monthly["pattern"]["dayOfMonth"], 6);
        let yearly = from_rrule(&when("FREQ=YEARLY", false), LA).unwrap();
        assert_eq!((&yearly["pattern"]["month"], &yearly["pattern"]["dayOfMonth"]), (&json!(10), &json!(6)));
        // Ends at noon on a day whose occurrence is at six in the evening: the day before is the last.
        let ends = from_rrule(&when("FREQ=DAILY;UNTIL=20261020T190000Z", false), LA).unwrap();
        assert_eq!(ends["range"]["endDate"], "2026-10-19");
    }

    #[test]
    fn a_rule_outlook_cannot_say_is_an_error_and_not_another_rule() {
        for rule in [
            "FREQ=HOURLY",
            "FREQ=MONTHLY;BYMONTHDAY=-1",
            "FREQ=MONTHLY;BYMONTHDAY=1,15",
            "FREQ=MONTHLY;BYDAY=1MO,3MO",
            "FREQ=MONTHLY;BYDAY=MO",
            "FREQ=MONTHLY;BYDAY=5MO",
            "FREQ=YEARLY;BYDAY=20MO",
            "FREQ=DAILY;BYMONTH=1",
            "FREQ=YEARLY;BYWEEKNO=20",
        ] {
            assert!(from_rrule(&when(rule, false), LA).is_err(), "{rule}");
        }
        assert_eq!(to_rrule(&json!({ "pattern": { "type": "lunar" }, "range": {} }), false, LA), None);
    }
}
