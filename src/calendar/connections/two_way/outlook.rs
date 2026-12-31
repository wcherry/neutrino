//! Outlook, both ways, over Microsoft Graph. The default calendar only, as one-way sync has it.
//!
//! Microsoft doesn't say whether `calendarView/delta` reports a series or only its occurrences, or
//! what it says of an occurrence that was deleted. So it is used only to learn *which* events may
//! have changed, and each of those is then read whole: a series with its changed occurrences and
//! deleted dates.

use super::fields::{Fields, When};
use super::windows_zones::ZONES;
use super::{recurrence, Change, Found, Pull, Remote, RemoteEvent, WriteError};
use crate::calendar::dav::ical;
use crate::calendar::events::availability::Availability;
use crate::calendar::events::series::MATCH_WINDOW;
use crate::shared::ApiError;
use chrono::{DateTime, Duration, NaiveDate, NaiveDateTime, NaiveTime, TimeZone, Utc};
use chrono_tz::Tz;
use reqwest::{Method, StatusCode};
use serde_json::{json, Map, Value};
use std::collections::{HashMap, HashSet};
use url::Url;

pub struct Outlook<'a> {
    pub http: &'a reqwest::Client,
    pub api: &'a str,
    pub access_token: String,
    /// The ids of the events that are here, and whether each is a series.
    pub known: HashMap<String, bool>,
}

/// Times in UTC, and notes as text: what Neutrino has.
const PREFER: &str = "outlook.timezone=\"UTC\", outlook.body-content-type=\"text\"";
const FIELDS: &str = "id,type,subject,body,location,showAs,start,end,isAllDay,originalStartTimeZone,recurrence,\
                      seriesMasterId,originalStart,isOrganizer,isCancelled,lastModifiedDateTime,transactionId";

/// What came of asking for something.
enum Answer {
    Found(Value),
    Gone,
    /// The delta link is no longer good.
    Expired,
}

impl Outlook<'_> {
    fn url(&self, path: &[&str], query: &[(&str, &str)]) -> Result<Url, ApiError> {
        let mut url = Url::parse(self.api).map_err(|_| error("Invalid Outlook API address"))?;
        url.path_segments_mut().map_err(|_| error("Invalid Outlook API address"))?.push("me").extend(path);
        if !query.is_empty() {
            url.query_pairs_mut().extend_pairs(query);
        }
        Ok(url)
    }

    async fn read(&self, url: Url) -> Result<Answer, ApiError> {
        let resp = self
            .http
            .get(url)
            .bearer_auth(&self.access_token)
            .header("Prefer", PREFER)
            .send()
            .await
            .map_err(unreachable)?;
        let status = resp.status();
        let body = resp.text().await.map_err(unreachable)?;
        if status.is_success() {
            return serde_json::from_str(&body).map(Answer::Found).map_err(|_| error("Outlook sent an answer that could not be read"));
        }
        let code = code_of(&body);
        match status.as_u16() {
            404 => Ok(Answer::Gone),
            410 => Ok(Answer::Expired),
            400 if code.contains("syncstate") || code.contains("resync") => Ok(Answer::Expired),
            // An id that isn't one of Outlook's.
            400 if code.contains("invalidid") => Ok(Answer::Gone),
            _ => {
                tracing::error!("Outlook read failed: HTTP {} {}", status.as_u16(), short(&body));
                Err(refused_request(status))
            }
        }
    }

    /// Every page of a list, and the delta link that comes with the last. `None` when it expired.
    async fn pages(&self, first: Url) -> Result<Option<(Vec<Value>, Option<String>)>, ApiError> {
        let (mut items, mut url) = (vec![], first);
        loop {
            let mut page = match self.read(url).await? {
                Answer::Found(page) => page,
                Answer::Expired => return Ok(None),
                Answer::Gone => return Err(error("The Outlook calendar was not found")),
            };
            if let Value::Array(some) = page["value"].take() {
                items.extend(some);
            }
            match page["@odata.nextLink"].as_str() {
                Some(next) => url = Url::parse(next).map_err(|_| error("Outlook sent an address that could not be read"))?,
                None => return Ok(Some((items, page["@odata.deltaLink"].as_str().map(str::to_string)))),
            }
        }
    }

    /// An event as it is now, a series with its changed occurrences and deleted dates.
    async fn event(&self, id: &str) -> Result<Option<Value>, ApiError> {
        let fields = format!("{FIELDS},cancelledOccurrences,exceptionOccurrences");
        let url = self.url(&["events", id], &[("$select", &fields), ("$expand", "exceptionOccurrences")])?;
        Ok(match self.read(url).await? {
            Answer::Found(event) => Some(event),
            _ => None,
        })
    }

    async fn find(&self, id: &str, ordinary: bool) -> Result<Option<Found>, ApiError> {
        let Some((series, at)) = split_id(id) else {
            let event = self.event(id).await?;
            return Ok(event.and_then(|e| Some(Found { event: read(&e, None)?, etag: None, raw: e.to_string() })));
        };
        self.find_occurrence(series, at, ordinary).await
    }

    async fn find_occurrence(&self, series: &str, at: NaiveDateTime, ordinary: bool) -> Result<Option<Found>, ApiError> {
        let Some(whole) = self.event(series).await? else { return Ok(None) };
        let Some(own) = read(&whole, None) else { return Ok(None) };
        let as_found = |event: RemoteEvent, raw: &Value| Some(Found { event, etag: None, raw: raw.to_string() });
        let near = |e: &RemoteEvent| e.series.as_ref().is_some_and(|(_, o)| (*o - at).abs() < MATCH_WINDOW);
        for e in whole["exceptionOccurrences"].as_array().into_iter().flatten() {
            if let Some(event) = read(e, Some(&own)).filter(near) {
                return Ok(as_found(event, e));
            }
        }
        if let Some(gone) = deleted_dates(&whole, &own).into_iter().find(|d| (*d - at).abs() < MATCH_WINDOW) {
            return Ok(as_found(deleted(&own, gone), &Value::Null));
        }
        if !ordinary {
            return Ok(None);
        }
        // An ordinary one has an id of its own too, which is what it is changed by.
        let (from, to) = (iso(at - Duration::days(1)), iso(at + Duration::days(1)));
        let url = self.url(&["events", series, "instances"], &[("startDateTime", &from), ("endDateTime", &to), ("$select", FIELDS)])?;
        let Some((items, _)) = self.pages(url).await? else { return Ok(None) };
        for e in &items {
            if let Some(event) = read(e, Some(&own)).filter(near) {
                return Ok(as_found(event, e));
            }
        }
        Ok(None)
    }

    async fn write(&self, method: Method, path: &[&str], body: Option<&Value>) -> Result<Option<Value>, WriteError> {
        let mut req = self.http.request(method, self.url(path, &[])?).bearer_auth(&self.access_token).header("Prefer", PREFER);
        if let Some(body) = body {
            req = req.json(body);
        }
        let resp = req.send().await.map_err(unreachable)?;
        let status = resp.status();
        let text = resp.text().await.map_err(unreachable)?;
        if status.is_success() {
            return Ok(serde_json::from_str(&text).ok());
        }
        tracing::warn!("Outlook event write refused: HTTP {} {}", status.as_u16(), short(&text));
        let reason = code_of(&text);
        Err(match status.as_u16() {
            404 | 409 | 412 => WriteError::Changed,
            403 => WriteError::Refused { forbidden: true, reason },
            400 | 405 | 413 | 422 => WriteError::Refused { forbidden: false, reason },
            _ => WriteError::Failed(refused_request(status)),
        })
    }
}

/// How far back and ahead events are read, as with every provider.
fn window() -> (NaiveDateTime, NaiveDateTime) {
    let now = Utc::now().naive_utc();
    (now - Duration::days(365), now + Duration::days(730))
}

impl Remote for Outlook<'_> {
    const NAME: &'static str = "Outlook Calendar";

    /// The cursor is a delta link with the day it stops being worth using: a link goes on
    /// answering for the time it was first asked about, which has to move along.
    async fn pull(&self, cursor: Option<&str>) -> Result<Pull, ApiError> {
        let today = Utc::now().date_naive();
        let link = cursor
            .and_then(|c| c.split_once('|'))
            .filter(|(until, _)| until.parse::<NaiveDate>().is_ok_and(|d| d > today))
            .map(|(until, link)| (until.to_string(), link));
        if let Some((until, link)) = link {
            let url = Url::parse(link).map_err(|_| error("The saved Outlook address could not be read"))?;
            if let Some((items, next)) = self.pages(url).await? {
                return Ok(Pull {
                    changes: self.changed(&items).await?,
                    cursor: next.map(|link| format!("{until}|{link}")),
                    everything_in: None,
                    whole_series: true,
                });
            }
        }

        // Everything. The link first, so that a change made while the rest is read comes again.
        let (from, to) = window();
        let range = [("startDateTime", iso(from)), ("endDateTime", iso(to))];
        let range: Vec<(&str, &str)> = range.iter().map(|(k, v)| (*k, v.as_str())).collect();
        let (items, next) = self
            .pages(self.url(&["calendarView", "delta"], &range)?)
            .await?
            .ok_or_else(|| error("Outlook could not say what is in the calendar"))?;
        let within: HashSet<&str> = items.iter().filter_map(whose).collect();
        let all = self.url(&["calendar", "events"], &[("$select", FIELDS), ("$top", "100")])?;
        let (events, _) = self.pages(all).await?.ok_or_else(|| error("The Outlook calendar could not be read"))?;
        let mut changes = vec![];
        for e in events.iter().filter(|e| e["id"].as_str().is_some_and(|id| within.contains(id))) {
            match e["recurrence"].is_null() {
                true => changes.extend(read(e, None).map(Change::Event)),
                false => changes.extend(self.whole(e["id"].as_str().unwrap_or_default()).await?),
            }
        }
        Ok(Pull {
            changes,
            cursor: next.map(|link| format!("{}|{link}", today + Duration::days(180))),
            everything_in: Some((from, to)),
            whole_series: true,
        })
    }

    async fn get(&self, id: &str) -> Result<Option<Found>, ApiError> {
        if let Some(found) = self.find(id, false).await? {
            return Ok(Some(found));
        }
        // What an event was made with, when Outlook's answer never came.
        if self.known.contains_key(id) || id.len() != 32 || !id.chars().all(|c| c.is_ascii_hexdigit()) {
            return Ok(None);
        }
        let all = self.url(&["calendar", "events"], &[("$select", "id,transactionId"), ("$top", "100")])?;
        let Some((events, _)) = self.pages(all).await? else { return Ok(None) };
        match events.iter().find(|e| e["transactionId"] == id).and_then(|e| e["id"].as_str()) {
            Some(id) => self.find(id, false).await,
            None => Ok(None),
        }
    }

    async fn occurrence(&self, series: &str, original: NaiveDateTime) -> Result<Option<Found>, ApiError> {
        self.find_occurrence(series, original, true).await
    }

    async fn create(&self, key: &str, event: &Fields) -> Result<RemoteEvent, WriteError> {
        let mut body = parts(None, event)?;
        body.insert("transactionId".into(), json!(key));
        let made = self.write(Method::POST, &["calendar", "events"], Some(&Value::Object(body))).await?;
        let id = made.as_ref().and_then(|e| e["id"].as_str()).ok_or_else(|| error("Outlook made an event and didn’t say which"))?;
        let found = self.find(id, false).await?;
        found.map(|f| f.event).ok_or_else(|| WriteError::Failed(error("The event was made and then could not be found")))
    }

    async fn update(&self, found: &Found, from: &Fields, to: &Fields) -> Result<RemoteEvent, WriteError> {
        if from.cancelled || found.event.fields.cancelled {
            // Graph has no way to bring back an occurrence.
            return Err(WriteError::Refused { forbidden: false, reason: "a deleted occurrence can’t be brought back".into() });
        }
        let mut body = parts(Some(from), to)?;
        if found.event.series.is_some() {
            body.remove("recurrence");
        }
        if !body.is_empty() {
            self.write(Method::PATCH, &["events", &own_id(found)?], Some(&Value::Object(body))).await?;
        }
        let now = match &found.event.series {
            Some((series, at)) => self.find_occurrence(series, *at, true).await?,
            None => self.find(&found.event.id, false).await?,
        };
        now.map(|f| f.event).ok_or_else(|| WriteError::Failed(error("The event was written and then could not be found")))
    }

    async fn delete(&self, found: &Found) -> Result<(), WriteError> {
        if found.event.fields.cancelled {
            return Ok(());
        }
        self.write(Method::DELETE, &["events", &own_id(found)?], None).await.map(|_| ())
    }
}

impl Outlook<'_> {
    /// What became of the events that a delta names.
    async fn changed(&self, items: &[Value]) -> Result<Vec<Change>, ApiError> {
        let mut ids: Vec<&str> = vec![];
        let mut unknown = false;
        for item in items {
            let Some(id) = whose(item) else { continue };
            // An id that isn't here may be that of an occurrence, of some series that is.
            unknown |= !item["@removed"].is_null() && !self.known.contains_key(id);
            ids.push(id);
        }
        if unknown {
            ids.extend(self.known.iter().filter(|(_, series)| **series).map(|(id, _)| id.as_str()));
        }
        let mut seen = HashSet::new();
        let mut out = vec![];
        for id in ids.into_iter().filter(|id| seen.insert(*id)) {
            out.extend(self.whole(id).await?);
        }
        Ok(out)
    }

    /// An event with everything that belongs to it, or that it is gone.
    async fn whole(&self, id: &str) -> Result<Vec<Change>, ApiError> {
        let Some(e) = self.event(id).await? else {
            return Ok(vec![Change::Gone(id.to_string())]);
        };
        let Some(own) = read(&e, None) else { return Ok(vec![]) };
        let mut out = vec![];
        for original in deleted_dates(&e, &own) {
            out.push(Change::Cancelled { id: occurrence_id(id, original), series: id.to_string(), original });
        }
        let changed = e["exceptionOccurrences"].as_array().into_iter().flatten();
        out.extend(changed.filter_map(|x| read(x, Some(&own))).map(Change::Event));
        out.push(Change::Event(own));
        Ok(out)
    }
}

// ── Errors ────────────────────────────────────────────────────────────────────

fn error(message: impl Into<String>) -> ApiError {
    ApiError::new(502, "PROVIDER_ERROR", message.into())
}

fn unreachable(e: reqwest::Error) -> ApiError {
    tracing::error!("Outlook request error: {:?}", e);
    error("Outlook could not be reached")
}

fn refused_request(status: StatusCode) -> ApiError {
    error(format!("Outlook refused the request (HTTP {})", status.as_u16()))
}

fn short(body: &str) -> String {
    body.chars().take(500).collect()
}

fn code_of(body: &str) -> String {
    let body: Value = serde_json::from_str(body).unwrap_or_default();
    body["error"]["code"].as_str().unwrap_or_default().to_ascii_lowercase()
}

// ── Reading ───────────────────────────────────────────────────────────────────

/// One occurrence's id here. Outlook's own changes when an ordinary occurrence is changed, and a
/// deleted one has none.
fn occurrence_id(series: &str, at: NaiveDateTime) -> String {
    format!("{series}#{}", ical::utc_stamp(at))
}

fn split_id(id: &str) -> Option<(&str, NaiveDateTime)> {
    let (series, at) = id.rsplit_once('#')?;
    Some((series, NaiveDateTime::parse_from_str(at, "%Y%m%dT%H%M%SZ").ok()?))
}

/// The event that something in a list belongs to: its series, or itself.
fn whose(item: &Value) -> Option<&str> {
    item["seriesMasterId"].as_str().or(item["id"].as_str())
}

fn own_id(found: &Found) -> Result<String, ApiError> {
    let raw: Value = serde_json::from_str(&found.raw).unwrap_or_default();
    raw["id"].as_str().map(str::to_string).ok_or_else(|| error("Outlook has no such event"))
}

/// A zone as Outlook names it: the Windows way, or the way everybody else does.
fn zone(name: &str) -> Option<Tz> {
    let iana = ZONES.binary_search_by_key(&name, |(windows, _)| windows).map_or(name, |i| ZONES[i].1);
    iana.parse().ok()
}

fn time(v: &Value) -> Option<NaiveDateTime> {
    // "2026-10-06T19:00:00.0000000", in UTC, which was asked for.
    v["dateTime"].as_str()?.parse().ok()
}

fn iso(t: NaiveDateTime) -> String {
    t.format("%Y-%m-%dT%H:%M:%SZ").to_string()
}

/// The dates in a series' `cancelledOccurrences`, which are ids that end in one.
fn deleted_dates(event: &Value, own: &RemoteEvent) -> Vec<NaiveDateTime> {
    let when = &own.fields.when;
    let zone = when.timezone.as_deref().and_then(zone).unwrap_or(Tz::UTC);
    event["cancelledOccurrences"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|id| id.as_str()?.rsplit('.').next()?.parse().ok())
        .filter_map(|day| recurrence::on_day(when, day, zone))
        .collect()
}

fn deleted(series: &RemoteEvent, at: NaiveDateTime) -> RemoteEvent {
    RemoteEvent {
        id: occurrence_id(&series.id, at),
        series: Some((series.id.clone(), at)),
        fields: Fields { cancelled: true, ..series.fields.occurrence(at) },
        ..series.clone()
    }
}

/// When an occurrence was to start. For an all-day event it is a day, though it is written as the
/// moment that day begins, in the event's zone or in UTC.
fn original(e: &Value, all_day: bool, tz: Option<Tz>, start: NaiveDateTime) -> NaiveDateTime {
    let Some(at) = e["originalStart"].as_str().and_then(|s| s.parse::<DateTime<Utc>>().ok()) else {
        return start;
    };
    let utc = at.naive_utc();
    match tz {
        _ if !all_day => utc,
        _ if utc.time() == NaiveTime::MIN => utc,
        Some(tz) => tz.from_utc_datetime(&utc).date_naive().and_time(NaiveTime::MIN),
        None => (utc + Duration::hours(12)).date().and_time(NaiveTime::MIN),
    }
}

/// `series` is what `e` is an occurrence of.
fn read(e: &Value, series: Option<&RemoteEvent>) -> Option<RemoteEvent> {
    let (start, end) = (time(&e["start"])?, time(&e["end"])?);
    let all_day = e["isAllDay"].as_bool().unwrap_or(false);
    let tz = e["originalStartTimeZone"].as_str().and_then(zone);
    let rrule = Some(&e["recurrence"])
        .filter(|r| !r.is_null() && series.is_none())
        .and_then(|r| recurrence::to_rrule(r, all_day, tz.unwrap_or(Tz::UTC)));
    let text = |v: &Value| v.as_str().map(|s| s.replace("\r\n", "\n").trim_end().to_string()).filter(|s| !s.is_empty());
    let description = match e["body"]["contentType"].as_str() {
        Some("html") => text(&e["body"]["content"]).map(|h| plain(&h)).filter(|s| !s.is_empty()),
        _ => text(&e["body"]["content"]),
    };
    let occurrence = series.map(|s| (s.id.clone(), original(e, all_day, tz, start)));
    let id = match &occurrence {
        Some((series, at)) => occurrence_id(series, *at),
        None => e["id"].as_str()?.to_string(),
    };
    Some(RemoteEvent {
        id,
        key: e["transactionId"].as_str().map(str::to_string).filter(|_| series.is_none()),
        series: occurrence,
        fields: Fields {
            title: text(&e["subject"]).unwrap_or_else(|| "(No title)".into()),
            description,
            location: text(&e["location"]["displayName"]),
            availability: Availability::from_outlook(e["showAs"].as_str()).as_str().to_string(),
            when: When::new(start, end, all_day, tz.map(|z| z.name().to_string()), rrule),
            cancelled: false,
        },
        // A change that a guest makes to a meeting reaches nobody, and is lost at the next update.
        // One that repeats in a way that can't be shown could only be spoiled.
        read_only: e["isOrganizer"] == false || series.is_none() && !e["recurrence"].is_null() && !understood(e, all_day, tz),
        updated: e["lastModifiedDateTime"].as_str().and_then(|s| s.parse::<DateTime<Utc>>().ok()).map(|t| t.naive_utc()),
        href: None,
    })
}

fn understood(e: &Value, all_day: bool, tz: Option<Tz>) -> bool {
    recurrence::to_rrule(&e["recurrence"], all_day, tz.unwrap_or(Tz::UTC)).is_some()
}

/// The words of an HTML note, for when Outlook sends one although text was asked for.
fn plain(html: &str) -> String {
    let (mut out, mut rest) = (String::new(), html);
    while let Some(i) = rest.find('<') {
        out.push_str(&rest[..i]);
        let tag = rest[i + 1..].to_ascii_lowercase();
        let end = match ["style", "head", "script"].iter().find(|t| tag.starts_with(**t)) {
            Some(t) => rest[i..].to_ascii_lowercase().find(&format!("</{t}>")).map(|n| i + n + t.len() + 3),
            None => rest[i..].find('>').map(|n| i + n + 1),
        };
        if ["br", "/p", "/div", "/li"].iter().any(|t| tag.starts_with(t)) {
            out.push('\n');
        }
        rest = end.map_or("", |e| &rest[e..]);
    }
    out.push_str(rest);
    for (from, to) in [("&nbsp;", " "), ("&lt;", "<"), ("&gt;", ">"), ("&quot;", "\""), ("&#39;", "'"), ("&amp;", "&")] {
        out = out.replace(from, to);
    }
    out.trim().to_string()
}

// ── Writing ───────────────────────────────────────────────────────────────────

/// The parts of `to` that differ from `from`, or all of them.
fn parts(from: Option<&Fields>, to: &Fields) -> Result<Map<String, Value>, WriteError> {
    let mut out = Map::new();
    if from.is_none_or(|f| f.title != to.title) {
        out.insert("subject".into(), json!(to.title));
    }
    if from.is_none_or(|f| f.description != to.description) {
        let content = to.description.as_deref().unwrap_or_default();
        out.insert("body".into(), json!({ "contentType": "text", "content": content }));
    }
    if from.is_none_or(|f| f.location != to.location) {
        out.insert("location".into(), json!({ "displayName": to.location.as_deref().unwrap_or_default() }));
    }
    if from.is_none_or(|f| f.availability != to.availability) {
        out.insert("showAs".into(), json!(Availability::from_stored(&to.availability).to_outlook()));
    }
    if from.is_none_or(|f| f.when != to.when) {
        let w = &to.when;
        let tz = w.timezone.as_deref().and_then(zone).unwrap_or(Tz::UTC);
        let at = |t: NaiveDateTime| {
            let local = if w.all_day { t } else { tz.from_utc_datetime(&t).naive_local() };
            json!({ "dateTime": local.format("%Y-%m-%dT%H:%M:%S").to_string(), "timeZone": tz.name() })
        };
        let end = if w.all_day { w.day_after().and_time(NaiveTime::MIN) } else { w.end };
        out.insert("isAllDay".into(), json!(w.all_day));
        out.insert("start".into(), at(w.start));
        out.insert("end".into(), at(end));
        if w.rrule.is_some() {
            let rule = recurrence::from_rrule(w, tz).map_err(|reason| WriteError::Refused { forbidden: false, reason })?;
            out.insert("recurrence".into(), rule);
        } else if from.is_some_and(|f| f.when.rrule.is_some()) {
            out.insert("recurrence".into(), Value::Null);
        }
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn windows_zones_are_real_ones() {
        assert!(ZONES.windows(2).all(|w| w[0].0 < w[1].0), "sorted, to be searched");
        for (windows, iana) in ZONES {
            assert_eq!(zone(windows).map(|z| z.name().to_string()).as_deref(), Some(*iana));
        }
        assert_eq!(zone("Pacific Standard Time"), Some(chrono_tz::America::Los_Angeles));
        assert_eq!(zone("Europe/Paris"), Some(chrono_tz::Europe::Paris));
        assert_eq!(zone("tzone://Microsoft/Custom"), None);
    }

    #[test]
    fn an_all_day_occurrence_is_named_by_its_day_however_that_is_written() {
        let day = NaiveDate::from_ymd_opt(2026, 10, 6).unwrap().and_time(NaiveTime::MIN);
        let of = |at: &str, tz: Option<Tz>| original(&json!({ "originalStart": at }), true, tz, day - Duration::days(9));
        assert_eq!(of("2026-10-06T00:00:00Z", Some(chrono_tz::America::Los_Angeles)), day);
        assert_eq!(of("2026-10-06T07:00:00Z", Some(chrono_tz::America::Los_Angeles)), day);
        assert_eq!(of("2026-10-05T11:00:00Z", Some(chrono_tz::Pacific::Auckland)), day);
        assert_eq!(of("2026-10-05T15:00:00Z", None), day);
    }

    #[test]
    fn a_note_in_html_is_read_as_its_words() {
        let note = "<html><head><style>p {color: red}</style></head><body><p>Bring &lt;ID&gt;</p><div>Tom &amp; Bo</div></body></html>";
        assert_eq!(plain(note), "Bring <ID>\nTom & Bo");
    }
}
