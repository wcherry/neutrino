//! Google Calendar, both ways. The primary calendar only, as one-way sync has it.

use super::fields::{Fields, When};
use super::{Change, Found, Pull, Remote, RemoteEvent, WriteError};
use crate::calendar::connections::google::{self, GoogleDateTime, GoogleEvent};
use crate::calendar::dav::ical;
use crate::calendar::events::availability::Availability;
use crate::calendar::events::series::MATCH_WINDOW;
use crate::shared::ApiError;
use chrono::{Duration, NaiveDateTime};
use reqwest::{Method, StatusCode};
use serde::Deserialize;
use serde_json::{json, Map, Value};
use url::Url;

pub struct Google<'a> {
    pub http: &'a reqwest::Client,
    pub api: &'a str,
    pub access_token: String,
}

impl Google<'_> {
    fn url(&self, path: &[&str], query: &[(&str, &str)]) -> Result<Url, ApiError> {
        let mut url = Url::parse(&format!("{}/calendars/primary/events", self.api))
            .map_err(|_| ApiError::internal("Invalid Google API address"))?;
        url.path_segments_mut()
            .map_err(|_| ApiError::internal("Invalid Google API address"))?
            .extend(path);
        if !query.is_empty() {
            url.query_pairs_mut().extend_pairs(query);
        }
        Ok(url)
    }

    async fn read(&self, url: Url) -> Result<Option<String>, ApiError> {
        let resp = self.http.get(url).bearer_auth(&self.access_token).send().await.map_err(unreachable)?;
        let status = resp.status();
        let body = resp.text().await.map_err(unreachable)?;
        match status {
            StatusCode::NOT_FOUND | StatusCode::GONE => Ok(None),
            s if s.is_success() => Ok(Some(body)),
            s => {
                tracing::error!("Google event read failed: HTTP {} {}", s.as_u16(), short(&body));
                Err(provider_error(s))
            }
        }
    }

    /// Guests are told of a change as they are of one made in Google Calendar: otherwise those
    /// who don't use Google would never hear that a meeting moved.
    async fn write(&self, method: Method, url: Url, etag: Option<&str>, body: Option<&Value>) -> Result<String, WriteError> {
        let mut req = self.http.request(method, url).bearer_auth(&self.access_token);
        if let Some(etag) = etag {
            req = req.header("If-Match", etag);
        }
        if let Some(body) = body {
            req = req.json(body);
        }
        let resp = req.send().await.map_err(unreachable)?;
        let status = resp.status();
        let text = resp.text().await.map_err(unreachable)?;
        if status.is_success() {
            return Ok(text);
        }
        Err(refusal(status, &text))
    }
}

const TELL_GUESTS: (&str, &str) = ("sendUpdates", "all");

impl Remote for Google<'_> {
    const NAME: &'static str = "Google Calendar";

    async fn pull(&self, cursor: Option<&str>) -> Result<Pull, ApiError> {
        let fetched = match google::fetch_events(self.http, self.api, &self.access_token, cursor, false).await {
            Err(e) if e.code == google::SYNC_TOKEN_EXPIRED => {
                google::fetch_events(self.http, self.api, &self.access_token, None, false).await?
            }
            r => r?,
        };
        Ok(Pull {
            changes: fetched.events.iter().flat_map(changes).collect(),
            cursor: fetched.next_sync_token,
            everything_in: fetched.window,
            whole_series: false,
        })
    }

    async fn get(&self, id: &str) -> Result<Option<Found>, ApiError> {
        match self.read(self.url(&[id], &[])?).await? {
            Some(body) => found(body),
            None => Ok(None),
        }
    }

    async fn occurrence(&self, series: &str, original: NaiveDateTime) -> Result<Option<Found>, ApiError> {
        #[derive(Deserialize)]
        struct Instances {
            #[serde(default)]
            items: Vec<Value>,
        }
        let stamp = |t: NaiveDateTime| t.format("%Y-%m-%dT%H:%M:%SZ").to_string();
        let at = stamp(original);
        // Asked for by its original start, and if that finds nothing, by looking around then.
        // `MATCH_WINDOW` is why the second is needed: the clients may put it an hour off.
        let (from, to) = (stamp(original - Duration::days(1)), stamp(original + Duration::days(2)));
        let asks: [&[(&str, &str)]; 2] = [
            &[("showDeleted", "true"), ("originalStart", &at)],
            &[("showDeleted", "true"), ("timeMin", &from), ("timeMax", &to)],
        ];
        for query in asks {
            let Some(body) = self.read(self.url(&[series, "instances"], query)?).await? else {
                return Ok(None);
            };
            let page: Instances = serde_json::from_str(&body).map_err(unreadable)?;
            for item in page.items {
                let Some(f) = found(item.to_string())? else { continue };
                let matches = f
                    .event
                    .series
                    .as_ref()
                    .is_some_and(|(_, at)| (*at - original).abs() < MATCH_WINDOW);
                if matches {
                    return Ok(Some(f));
                }
            }
        }
        Ok(None)
    }

    async fn create(&self, key: &str, event: &Fields) -> Result<RemoteEvent, WriteError> {
        let mut body = parts(None, event, &[]);
        body.insert("id".into(), json!(key));
        let url = self.url(&[], &[TELL_GUESTS])?;
        match self.write(Method::POST, url, None, Some(&Value::Object(body))).await {
            Ok(made) => Ok(read_back(&made)?),
            Err(WriteError::Refused { reason, forbidden }) if reason == DUPLICATE => {
                // Made by an earlier try whose answer never came.
                match self.get(key).await? {
                    Some(f) => Ok(f.event),
                    None => Err(WriteError::Refused { reason, forbidden }),
                }
            }
            Err(e) => Err(e),
        }
    }

    async fn update(&self, found: &Found, from: &Fields, to: &Fields) -> Result<RemoteEvent, WriteError> {
        let now: GoogleEvent = serde_json::from_str(&found.raw).map_err(unreadable)?;
        let mut kept: Vec<String> = now.recurrence.unwrap_or_default();
        kept.retain(|line| !line.starts_with("RRULE"));
        let mut body = parts((!from.cancelled).then_some(from), to, &kept);
        if found.event.series.is_some() {
            // An occurrence has no rule of its own.
            body.remove("recurrence");
        }
        if from.cancelled {
            body.insert("status".into(), json!("confirmed"));
        }
        if body.is_empty() {
            return Ok(found.event.clone());
        }
        let url = self.url(&[&found.event.id], &[TELL_GUESTS])?;
        let made = self.write(Method::PATCH, url, found.etag.as_deref(), Some(&Value::Object(body))).await?;
        Ok(read_back(&made)?)
    }

    async fn delete(&self, found: &Found) -> Result<(), WriteError> {
        let url = self.url(&[&found.event.id], &[TELL_GUESTS])?;
        match self.write(Method::DELETE, url, found.etag.as_deref(), None).await {
            Ok(_) => Ok(()),
            Err(WriteError::Refused { reason, .. }) if reason == ALREADY_GONE => Ok(()),
            Err(e) => Err(e),
        }
    }
}

// ── Errors ────────────────────────────────────────────────────────────────────

const DUPLICATE: &str = "duplicate";
const ALREADY_GONE: &str = "gone";

fn short(body: &str) -> String {
    body.chars().take(500).collect()
}

fn unreachable(e: reqwest::Error) -> ApiError {
    tracing::error!("Google request error: {:?}", e);
    ApiError::new(502, "PROVIDER_ERROR", "Google could not be reached")
}

fn unreadable(e: serde_json::Error) -> ApiError {
    tracing::error!("Google event parse error: {:?}", e);
    ApiError::new(502, "PROVIDER_ERROR", "Google sent an event that could not be read")
}

fn provider_error(status: StatusCode) -> ApiError {
    ApiError::new(502, "PROVIDER_ERROR", format!("Google refused the request (HTTP {})", status.as_u16()))
}

fn refusal(status: StatusCode, body: &str) -> WriteError {
    #[derive(Deserialize, Default)]
    struct Reason {
        #[serde(default)]
        reason: String,
    }
    #[derive(Deserialize, Default)]
    struct Inner {
        #[serde(default)]
        errors: Vec<Reason>,
    }
    #[derive(Deserialize, Default)]
    struct Body {
        #[serde(default)]
        error: Inner,
    }
    let reason = serde_json::from_str::<Body>(body)
        .ok()
        .and_then(|b| b.error.errors.into_iter().next())
        .map(|r| r.reason)
        .unwrap_or_default();
    tracing::warn!("Google event write refused: HTTP {} {}", status.as_u16(), short(body));
    let refused = |reason: &str| WriteError::Refused { forbidden: false, reason: reason.to_string() };
    match status.as_u16() {
        412 => WriteError::Changed,
        409 => refused(DUPLICATE),
        404 | 410 => refused(ALREADY_GONE),
        // A 403 is also how Google says "slow down" and "this sign-in can't do that". Neither is
        // about the event, so neither may undo what the user did to it.
        403 if reason.to_ascii_lowercase().contains("limit")
            || reason == "insufficientPermissions"
            || reason == "accessNotConfigured" =>
        {
            WriteError::Failed(provider_error(status))
        }
        403 => WriteError::Refused { forbidden: true, reason },
        400 => refused(if reason.is_empty() { "invalid" } else { &reason }),
        _ => WriteError::Failed(provider_error(status)),
    }
}

// ── Reading ───────────────────────────────────────────────────────────────────

fn time(t: &GoogleDateTime) -> Option<NaiveDateTime> {
    google::parse_google_dt(t).map(|(at, _)| at)
}

fn changes(ev: &GoogleEvent) -> Vec<Change> {
    let cancelled = ev.status.as_deref() == Some("cancelled");
    if cancelled {
        return match (&ev.recurring_event_id, ev.original_start_time.as_ref().and_then(time)) {
            (Some(series), Some(original)) => {
                vec![Change::Cancelled { id: ev.id.clone(), series: series.clone(), original }]
            }
            _ => vec![Change::Gone(ev.id.clone())],
        };
    }
    let Some(event) = read(ev) else {
        return vec![];
    };
    let mut out = vec![Change::Event(event)];
    // Occurrences deleted before an event came to Google, by the calendar it was imported from.
    for line in ev.recurrence.iter().flatten().filter(|l| l.starts_with("EXDATE")) {
        let text = format!("BEGIN:VCALENDAR\r\nBEGIN:VEVENT\r\n{line}\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n");
        let Some(prop) = ical::parse(&text).ok().and_then(|c| c.children.first()?.prop("EXDATE").cloned()) else {
            continue;
        };
        for value in prop.value.split(',') {
            if let Some((original, _)) = ical::read_time_value(value.trim(), prop.param("TZID"), prop.param("VALUE")) {
                out.push(Change::Cancelled {
                    id: format!("{}#{}", ev.id, ical::utc_stamp(original)),
                    series: ev.id.clone(),
                    original,
                });
            }
        }
    }
    out
}

fn read(ev: &GoogleEvent) -> Option<RemoteEvent> {
    let series = ev
        .recurring_event_id
        .clone()
        .zip(ev.original_start_time.as_ref().and_then(time));
    let cancelled = ev.status.as_deref() == Some("cancelled");
    let (start, end, all_day, zone) = match (&ev.start, &ev.end) {
        (Some(s), Some(e)) => {
            let (start, all_day) = google::parse_google_dt(s)?;
            (start, time(e)?, all_day, s.time_zone.clone())
        }
        // A deleted occurrence may have no times left but the one it was to start at.
        _ => {
            let (_, at) = series.as_ref().filter(|_| cancelled)?;
            (*at, *at, false, None)
        }
    };
    let zone = zone.filter(|z| z.parse::<chrono_tz::Tz>().is_ok());
    let rrule = ev.recurrence.iter().flatten().find_map(|r| {
        let rule = r.strip_prefix("RRULE:")?;
        Some(ical::normalize_rrule(rule, zone.as_deref().and_then(ical::zone)))
    });
    let mine = ev.organizer.as_ref().is_none_or(|o| o.is_self);
    let made_by_google = matches!(ev.event_type.as_deref(), Some("birthday" | "fromGmail"));
    let read_only = ev.locked == Some(true) || made_by_google || !(mine || ev.guests_can_modify == Some(true));
    Some(RemoteEvent {
        id: ev.id.clone(),
        key: Some(ev.id.clone()),
        series,
        fields: Fields {
            title: ev.summary.clone().unwrap_or_else(|| "(No title)".to_string()),
            description: ev.description.clone().filter(|d| !d.is_empty()),
            location: ev.location.clone().filter(|l| !l.is_empty()),
            availability: Availability::from_google(
                ev.transparency.as_deref(),
                ev.event_type.as_deref(),
                ev.own_response(),
            )
            .as_str()
            .to_string(),
            when: When::new(start, end, all_day, zone, rrule),
            cancelled,
        },
        read_only,
        updated: ev
            .updated
            .as_deref()
            .and_then(|u| u.parse::<chrono::DateTime<chrono::Utc>>().ok())
            .map(|u| u.naive_utc()),
        href: None,
    })
}

fn read_back(body: &str) -> Result<RemoteEvent, ApiError> {
    let ev: GoogleEvent = serde_json::from_str(body).map_err(unreadable)?;
    read(&ev).ok_or_else(|| ApiError::new(502, "PROVIDER_ERROR", "Google sent an event with no time"))
}

/// `None` for an event that was deleted. A deleted occurrence is still found: it can come back.
fn found(raw: String) -> Result<Option<Found>, ApiError> {
    let ev: GoogleEvent = serde_json::from_str(&raw).map_err(unreadable)?;
    if ev.status.as_deref() == Some("cancelled") && ev.recurring_event_id.is_none() {
        return Ok(None);
    }
    Ok(read(&ev).map(|event| Found { event, etag: ev.etag, raw }))
}

// ── Writing ───────────────────────────────────────────────────────────────────

/// The parts of `to` that differ from `from`, or all of them. `kept` is what stays in the
/// recurrence beside the rule, while the dates are the same.
fn parts(from: Option<&Fields>, to: &Fields, kept: &[String]) -> Map<String, Value> {
    let mut out = Map::new();
    if from.is_none_or(|f| f.title != to.title) {
        out.insert("summary".into(), json!(to.title));
    }
    if from.is_none_or(|f| f.description != to.description) {
        out.insert("description".into(), json!(to.description.as_deref().unwrap_or_default()));
    }
    if from.is_none_or(|f| f.location != to.location) {
        out.insert("location".into(), json!(to.location.as_deref().unwrap_or_default()));
    }
    if from.is_none_or(|f| f.availability != to.availability) {
        let free = to.availability == Availability::Free.as_str();
        out.insert("transparency".into(), json!(if free { "transparent" } else { "opaque" }));
    }
    if from.is_none_or(|f| f.when != to.when) {
        let w = &to.when;
        if w.all_day {
            // The other form's fields are cleared, or switching to it is refused.
            let day = |d: chrono::NaiveDate| json!({ "date": d.to_string(), "dateTime": null, "timeZone": null });
            out.insert("start".into(), day(w.start.date()));
            out.insert("end".into(), day(w.day_after()));
        } else {
            // A repeating event has to have a zone.
            let zone = w.timezone.as_deref().unwrap_or("UTC");
            let at = |t: NaiveDateTime| json!({ "date": null, "dateTime": t.format("%Y-%m-%dT%H:%M:%SZ").to_string(), "timeZone": zone });
            out.insert("start".into(), at(w.start));
            out.insert("end".into(), at(w.end));
        }
        let old_rule = from.and_then(|f| f.when.rrule.as_ref());
        if w.rrule.is_some() || old_rule.is_some() {
            let mut lines = vec![];
            if let Some(rule) = &w.rrule {
                lines.push(format!("RRULE:{}", rule_out(rule, w.all_day)));
                if from.is_some_and(|f| f.when.start == w.start && f.when.all_day == w.all_day) {
                    lines.extend(kept.iter().cloned());
                }
            }
            out.insert("recurrence".into(), json!(lines));
        }
    }
    out
}

/// An `UNTIL` is written the way the event's start is: a date, for an all-day event.
pub fn rule_out(rule: &str, all_day: bool) -> String {
    if !all_day {
        return rule.to_string();
    }
    rule.split(';')
        .map(|part| match part.split_once('=') {
            Some((k, v)) if k.eq_ignore_ascii_case("UNTIL") && v.len() > 8 => format!("UNTIL={}", &v[..8]),
            _ => part.to_string(),
        })
        .collect::<Vec<_>>()
        .join(";")
}
