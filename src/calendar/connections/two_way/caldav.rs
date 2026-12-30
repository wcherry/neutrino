//! Apple and Yahoo calendars, both ways, over CalDAV.
//!
//! A CalDAV server keeps a file per event: a series with its rule, its deleted dates and its
//! changed occurrences is one file. So a change here is a change to a file that was just read:
//! only the lines it is about are replaced, and what Neutrino doesn't know (alarms, guests, a
//! travel time) is sent back as it was. `If-Match` keeps a file changed in between from being
//! written over.

use super::fields::{Fields, When};
use super::google::rule_out;
use super::{Change, Found, Pull, Remote, RemoteEvent, WriteError};
use crate::calendar::connections::caldav::{self, Account};
use crate::calendar::dav::ical::{self, Component, Prop, TimeForm};
use crate::calendar::dav::vevent::{self, PRODID};
use crate::calendar::events::availability::Availability;
use crate::calendar::events::series::MATCH_WINDOW;
use crate::shared::ApiError;
use chrono::{Datelike, NaiveDateTime, TimeZone, Utc};
use reqwest::{Method, StatusCode};
use std::collections::{HashMap, HashSet};
use std::marker::PhantomData;
use std::sync::Mutex;
use tokio::sync::OnceCell;
use url::Url;

pub trait Server {
    const NAME: &'static str;
}
pub struct Apple;
impl Server for Apple {
    const NAME: &'static str = "Apple Calendar";
}
pub struct Yahoo;
impl Server for Yahoo {
    const NAME: &'static str = "Yahoo Calendar";
}

pub struct CalDav<'a, S> {
    http: &'a reqwest::Client,
    server: String,
    home: Option<Url>,
    access_token: String,
    /// The user's own addresses, as far as they are known before the server is asked.
    emails: Vec<String>,
    /// Where events are, by UID.
    hrefs: Mutex<HashMap<String, String>>,
    account: OnceCell<Account>,
    name: PhantomData<S>,
}

/// A file as it is at the server now.
struct File {
    href: String,
    etag: Option<String>,
    raw: String,
    cal: Component,
}

impl<'a, S: Server> CalDav<'a, S> {
    pub fn new(
        http: &'a reqwest::Client,
        server: String,
        home: Option<Url>,
        access_token: String,
        emails: Vec<String>,
        hrefs: HashMap<String, String>,
    ) -> Self {
        CalDav {
            http,
            server,
            home,
            access_token,
            emails,
            hrefs: Mutex::new(hrefs),
            account: OnceCell::new(),
            name: PhantomData,
        }
    }

    async fn account(&self) -> Result<&Account, ApiError> {
        self.account
            .get_or_try_init(|| caldav::find_account(self.http, &self.server, &self.access_token, self.home.clone()))
            .await
    }

    /// The calendar whose folder `path` is in.
    async fn url(&self, path: &str) -> Result<(Url, bool), ApiError> {
        let account = self.account().await?;
        let within = account
            .calendars
            .iter()
            .find(|c| path.starts_with(&format!("{}/", c.url.path().trim_end_matches('/'))));
        // One that is in no calendar any more is asked for all the same, to be told that it's gone.
        let base = within.or(account.calendars.first()).ok_or_else(|| error("There is no calendar in this account"))?;
        let url = base.url.join(path).map_err(|_| error("The calendar server gave an address that can’t be read"))?;
        Ok((url, within.is_some_and(|c| c.writable)))
    }

    async fn request(&self, method: Method, url: Url, headers: &[(&str, &str)], body: Option<String>) -> Result<reqwest::Response, ApiError> {
        let mut req = self.http.request(method, url).header("Authorization", format!("Basic {}", self.access_token));
        for (k, v) in headers {
            req = req.header(*k, *v);
        }
        if let Some(body) = body {
            req = req.header("Content-Type", "text/calendar; charset=utf-8").body(body);
        }
        req.send().await.map_err(|e| {
            tracing::error!("CalDAV request error: {:?}", e);
            error("The calendar server could not be reached")
        })
    }

    async fn fetch(&self, href: &str) -> Result<Option<File>, ApiError> {
        let (url, _) = self.url(href).await?;
        let resp = self.request(Method::GET, url, &[], None).await?;
        let status = resp.status();
        if matches!(status, StatusCode::NOT_FOUND | StatusCode::GONE) {
            return Ok(None);
        }
        if !status.is_success() {
            tracing::error!("CalDAV GET {} failed: HTTP {}", href, status.as_u16());
            return Err(refused_request(status));
        }
        let etag = resp.headers().get("etag").and_then(|v| v.to_str().ok()).map(str::to_string);
        let raw = resp.text().await.map_err(|_| error("The calendar server could not be reached"))?;
        let cal = ical::parse(&raw).map_err(|e| {
            tracing::error!("CalDAV {}: {}", href, e.0);
            error("The calendar server sent an event that could not be read")
        })?;
        Ok(Some(File { href: href.to_string(), etag, raw, cal }))
    }

    /// The file of the event `uid`: where it was last, or else wherever it is now. Moving an event
    /// to another calendar moves its file, which must not be taken for a deletion.
    async fn file(&self, uid: &str) -> Result<Option<File>, ApiError> {
        let known = self.hrefs.lock().unwrap().get(uid).cloned();
        let first = match known {
            Some(href) => Some(href),
            None => self.new_href(uid).await?,
        };
        if let Some(href) = first {
            if let Some(file) = self.fetch(&href).await?.filter(|f| uid_of(&f.cal).as_deref() == Some(uid)) {
                return Ok(Some(file));
            }
        }
        let read = caldav::fetch_objects(self.http, self.account().await?, &self.access_token).await?;
        if !read.complete {
            return Err(error("Some of the account’s calendars could not be read"));
        }
        let mut hrefs = self.hrefs.lock().unwrap().clone();
        hrefs.remove(uid);
        for o in read.objects {
            if let (Some(found), Some(href)) = (ical::parse(&o.ics).ok().as_ref().and_then(uid_of), o.href) {
                hrefs.insert(found, href);
            }
        }
        let href = hrefs.get(uid).cloned();
        *self.hrefs.lock().unwrap() = hrefs;
        match href {
            Some(href) => self.fetch(&href).await,
            None => Ok(None),
        }
    }

    /// Where an event made here goes: the account's first calendar that can be written to.
    async fn new_href(&self, uid: &str) -> Result<Option<String>, ApiError> {
        let Some(calendar) = self.account().await?.calendars.iter().find(|c| c.writable) else {
            return Ok(None);
        };
        let mut url = calendar.url.clone();
        if let Ok(mut path) = url.path_segments_mut() {
            path.pop_if_empty().push(&format!("{uid}.ics"));
        }
        Ok(Some(url.path().to_string()))
    }

    fn whose(&self, account: &Account, writable: bool) -> Whose {
        let mine = account.addresses.iter().chain(&self.emails).map(|a| address(a)).collect();
        Whose { writable, mine }
    }

    async fn reader(&self, href: &str) -> Result<Whose, ApiError> {
        let (_, writable) = self.url(href).await?;
        Ok(self.whose(self.account().await?, writable))
    }

    async fn find(&self, uid: &str, at: Option<NaiveDateTime>, ordinary: bool) -> Result<Option<Found>, ApiError> {
        let Some(file) = self.file(uid).await? else { return Ok(None) };
        let whose = self.reader(&file.href).await?;
        let event = whose.pick(&file.cal, at, ordinary, &file.href);
        Ok(event.map(|event| Found { event, etag: file.etag, raw: file.raw }))
    }

    /// Writes a changed file back, and reads what became of it.
    async fn put(&self, found: &Found, mut cal: Component) -> Result<RemoteEvent, WriteError> {
        let href = found.event.href.as_deref().ok_or_else(|| error("The event’s place is not known"))?;
        let now = ical::utc_stamp(Utc::now().naive_utc());
        for v in cal.children.iter_mut().filter(|c| c.name == "VEVENT") {
            set(v, "DTSTAMP", &[], &now);
        }
        self.write(Method::PUT, href, if_match(&found.etag), Some(cal.to_ics())).await?;
        let (uid, at) = (uid_of(&cal).unwrap_or_default(), found.event.series.as_ref().map(|(_, at)| *at));
        self.find(&uid, at, true)
            .await?
            .map(|f| f.event)
            .ok_or_else(|| WriteError::Failed(error("The event was written and then could not be found")))
    }

    async fn write(&self, method: Method, href: &str, header: Option<(&str, &str)>, body: Option<String>) -> Result<(), WriteError> {
        let (url, _) = self.url(href).await?;
        let resp = self.request(method, url, header.as_slice(), body).await?;
        let status = resp.status();
        if status.is_success() {
            return Ok(());
        }
        let text: String = resp.text().await.unwrap_or_default().chars().take(500).collect();
        tracing::warn!("CalDAV write to {} refused: HTTP {} {}", href, status.as_u16(), text);
        Err(match status.as_u16() {
            404 | 410 | 412 => WriteError::Changed,
            // A 403 is about permission, unless it names something wrong with the event itself.
            403 => {
                let about_event = ["valid-", "supported-", "max-", "min-", "no-uid-conflict"].iter().any(|p| text.contains(p));
                WriteError::Refused { forbidden: !about_event, reason: text }
            }
            400 | 405 | 409 | 413 | 415 | 422 => WriteError::Refused { forbidden: false, reason: text },
            _ => WriteError::Failed(refused_request(status)),
        })
    }
}

impl<S: Server> Remote for CalDav<'_, S> {
    const NAME: &'static str = S::NAME;

    /// Everything, each time: Apple and Yahoo are read in full by one-way sync too.
    async fn pull(&self, _cursor: Option<&str>) -> Result<Pull, ApiError> {
        let account = self.account().await?;
        let mut read = caldav::fetch_objects(self.http, account, &self.access_token).await?;
        // An event can be in two calendars, one of them shared to be looked at. The other is meant.
        read.objects.sort_by_key(|o| !o.writable);
        let mut hrefs = HashMap::new();
        let mut seen = HashSet::new();
        let mut changes = vec![];
        for object in &read.objects {
            let whose = self.whose(account, object.writable);
            let Some((uid, found)) = whose.read(&object.ics, object.href.as_deref().unwrap_or_default()) else {
                // It may be the one that is missing.
                read.complete = false;
                continue;
            };
            if !seen.insert(uid.clone()) {
                continue;
            }
            if let Some(href) = &object.href {
                hrefs.insert(uid, href.clone());
            }
            changes.extend(found);
        }
        self.hrefs.lock().unwrap().extend(hrefs);
        Ok(Pull {
            changes,
            // Only says that the calendar has been read.
            cursor: Some("read".into()),
            everything_in: read.complete.then_some((read.from, read.until)),
            whole_series: true,
        })
    }

    async fn get(&self, id: &str) -> Result<Option<Found>, ApiError> {
        let known = self.hrefs.lock().unwrap().contains_key(id);
        match split_id(id).filter(|_| !known) {
            Some((uid, at)) => self.find(uid, Some(at), false).await,
            None => self.find(id, None, false).await,
        }
    }

    async fn occurrence(&self, series: &str, original: NaiveDateTime) -> Result<Option<Found>, ApiError> {
        self.find(series, Some(original), true).await
    }

    async fn create(&self, key: &str, event: &Fields) -> Result<RemoteEvent, WriteError> {
        let Some(href) = self.new_href(key).await? else {
            return Err(WriteError::Refused { forbidden: false, reason: "no calendar can be written to".into() });
        };
        let mut v = Component::new("VEVENT");
        v.push_text("UID", key);
        let now = ical::utc_stamp(Utc::now().naive_utc());
        v.push("DTSTAMP", &[], &now);
        v.push("CREATED", &[], &now);
        apply(&mut v, None, event);
        let mut cal = Component::new("VCALENDAR");
        cal.push("VERSION", &[], "2.0");
        cal.push("PRODID", &[], PRODID);
        cal.children.push(v);
        add_zones(&mut cal, &event.when);
        match self.write(Method::PUT, &href, Some(("If-None-Match", "*")), Some(cal.to_ics())).await {
            // Made by an earlier try whose answer never came.
            Ok(()) | Err(WriteError::Changed) => {}
            Err(e) => return Err(e),
        }
        self.hrefs.lock().unwrap().insert(key.to_string(), href);
        match self.find(key, None, false).await? {
            Some(f) => Ok(f.event),
            None => Err(WriteError::Failed(error("The event was made and then could not be found"))),
        }
    }

    async fn update(&self, found: &Found, from: &Fields, to: &Fields) -> Result<RemoteEvent, WriteError> {
        let mut cal = ical::parse(&found.raw).map_err(|e| error(e.0))?;
        match &found.event.series {
            Some((_, at)) => change_occurrence(&mut cal, *at, from, to)?,
            None => change_event(&mut cal, from, to)?,
        }
        add_zones(&mut cal, &to.when);
        self.put(found, cal).await
    }

    async fn delete(&self, found: &Found) -> Result<(), WriteError> {
        let Some((_, at)) = &found.event.series else {
            let href = found.event.href.as_deref().ok_or_else(|| error("The event’s place is not known"))?;
            return self.write(Method::DELETE, href, if_match(&found.etag), None).await;
        };
        let mut cal = ical::parse(&found.raw).map_err(|e| error(e.0))?;
        cal.children.retain(|c| !is_occurrence(c, *at));
        let whole = master_mut(&mut cal)?;
        let start = whole.prop("DTSTART").cloned();
        push_like(whole, "EXDATE", *at, start.as_ref(), None);
        self.put(found, cal).await.map(|_| ())
    }
}

// ── Errors ────────────────────────────────────────────────────────────────────

fn error(message: impl Into<String>) -> ApiError {
    ApiError::new(502, "CALDAV_ERROR", message.into())
}

fn refused_request(status: StatusCode) -> ApiError {
    match status.as_u16() {
        401 => ApiError::new(
            502,
            caldav::PASSWORD_REFUSED,
            "The calendar server no longer accepts the saved password; reconnect the account",
        ),
        code => error(format!("The calendar server refused the request (HTTP {code})")),
    }
}

/// A weak etag can't be asked for by `If-Match`.
fn if_match(etag: &Option<String>) -> Option<(&'static str, &str)> {
    etag.as_deref().filter(|e| !e.starts_with("W/")).map(|e| ("If-Match", e))
}

// ── Reading ───────────────────────────────────────────────────────────────────

/// One occurrence's id: its series' UID and when it was to start, as one-way sync has it.
fn occurrence_id(uid: &str, at: NaiveDateTime) -> String {
    format!("{uid}#{}", ical::utc_stamp(at))
}

fn split_id(id: &str) -> Option<(&str, NaiveDateTime)> {
    let (uid, at) = id.rsplit_once('#')?;
    Some((uid, NaiveDateTime::parse_from_str(at, "%Y%m%dT%H%M%SZ").ok()?))
}

fn uid_of(cal: &Component) -> Option<String> {
    cal.children_named("VEVENT").next()?.text("UID").filter(|u| !u.trim().is_empty())
}

/// An address in one form: `mailto:Ada@Example.com` and `ada@example.com` are the same person.
fn address(a: &str) -> String {
    let a = a.trim().to_lowercase();
    a.strip_prefix("mailto:").unwrap_or(&a).trim_end_matches('/').to_string()
}

fn is_cancelled(v: &Component) -> bool {
    v.text("STATUS").is_some_and(|s| s.eq_ignore_ascii_case("CANCELLED"))
}

fn original_of(v: &Component) -> Option<NaiveDateTime> {
    v.prop("RECURRENCE-ID").and_then(ical::read_time).map(|(at, _)| at)
}

fn near(a: NaiveDateTime, b: NaiveDateTime) -> bool {
    (a - b).abs() < MATCH_WINDOW
}

fn is_occurrence(v: &Component, at: NaiveDateTime) -> bool {
    v.name == "VEVENT" && original_of(v).is_some_and(|o| near(o, at))
}

fn is_master(v: &Component) -> bool {
    v.name == "VEVENT" && v.prop("RECURRENCE-ID").is_none()
}

/// The dates in a `VEVENT`'s `EXDATE`s.
fn deleted_dates(v: &Component) -> Vec<NaiveDateTime> {
    v.props_named("EXDATE").flat_map(dates_of).collect()
}

fn dates_of(p: &Prop) -> Vec<NaiveDateTime> {
    p.value
        .split(',')
        .filter_map(|d| ical::read_time_value(d.trim(), p.param("TZID"), p.param("VALUE")))
        .map(|(at, _)| at)
        .collect()
}

fn fields(v: &Component) -> Option<Fields> {
    let f = vevent::fields(v).ok()?;
    let zone = f.timezone.as_deref().and_then(ical::zone);
    let rrule = v.prop("RRULE").map(|p| ical::normalize_rrule(p.value.trim(), zone));
    Some(Fields {
        title: if f.title.is_empty() { "(No title)".into() } else { f.title },
        description: f.description,
        location: f.location,
        availability: f.availability.as_str().to_string(),
        when: When::new(f.start, f.end, f.all_day, f.timezone, rrule),
        cancelled: is_cancelled(v),
    })
}

/// Tells what the account may change.
struct Whose {
    writable: bool,
    mine: HashSet<String>,
}

impl Whose {
    /// A meeting that somebody else called is theirs to change. A server takes a guest's change to
    /// it at most as a change to the guest's own copy, which the next word from them undoes.
    fn may_change(&self, v: &Component) -> bool {
        let called_by = v.prop("ORGANIZER").filter(|_| v.prop("ATTENDEE").is_some());
        self.writable
            && called_by.is_none_or(|o| {
                self.mine.contains(&address(&o.value)) || o.param("EMAIL").is_some_and(|e| self.mine.contains(&address(e)))
            })
    }

    fn event(&self, v: &Component, uid: &str, at: Option<NaiveDateTime>, fields: Fields, href: &str) -> RemoteEvent {
        RemoteEvent {
            id: at.map_or_else(|| uid.to_string(), |at| occurrence_id(uid, at)),
            key: Some(uid.to_string()).filter(|_| at.is_none()),
            series: at.map(|at| (uid.to_string(), at)),
            read_only: !self.may_change(v),
            updated: v.prop("LAST-MODIFIED").and_then(ical::read_time).map(|(at, _)| at),
            href: Some(href.to_string()).filter(|h| !h.is_empty()),
            fields,
        }
    }

    /// Everything in one file, and its UID. `None` when some of it can't be read.
    fn read(&self, ics: &str, href: &str) -> Option<(String, Vec<Change>)> {
        let cal = ical::parse(ics).ok()?;
        let uid = uid_of(&cal)?;
        let whole = cal.children.iter().find(|c| is_master(c));
        let mut out = vec![];
        if let Some(v) = whole {
            if is_cancelled(v) {
                return Some((uid.clone(), vec![Change::Gone(uid)]));
            }
            out.push(Change::Event(self.event(v, &uid, None, fields(v)?, href)));
            if v.prop("RRULE").is_some() {
                out.extend(deleted_dates(v).into_iter().map(|original| Change::Cancelled {
                    id: occurrence_id(&uid, original),
                    series: uid.clone(),
                    original,
                }));
            }
        }
        for v in cal.children_named("VEVENT").filter(|v| !is_master(v)) {
            let at = original_of(v)?;
            if is_cancelled(v) {
                out.push(Change::Cancelled { id: occurrence_id(&uid, at), series: uid.clone(), original: at });
                continue;
            }
            let mut event = self.event(v, &uid, Some(at), fields(v)?, href);
            // Invited to this one occurrence, and not told of the rest: nothing to change it in.
            event.read_only |= whole.is_none();
            out.push(Change::Event(event));
        }
        Some((uid, out))
    }

    /// The event in a file, or its occurrence at `at`. With `ordinary`, also one that is as the
    /// series has it, and so isn't in the file.
    fn pick(&self, cal: &Component, at: Option<NaiveDateTime>, ordinary: bool, href: &str) -> Option<RemoteEvent> {
        let uid = uid_of(cal)?;
        let whole = cal.children.iter().find(|c| is_master(c)).filter(|v| !is_cancelled(v));
        let Some(at) = at else {
            let v = whole?;
            return Some(self.event(v, &uid, None, fields(v)?, href));
        };
        if let Some(v) = cal.children.iter().find(|c| is_occurrence(c, at)) {
            return Some(self.event(v, &uid, original_of(v), fields(v)?, href));
        }
        let v = whole?;
        let series = fields(v)?;
        if let Some(gone) = deleted_dates(v).into_iter().find(|d| near(*d, at)) {
            let deleted = Fields { cancelled: true, ..series.occurrence(gone) };
            return Some(self.event(v, &uid, Some(gone), deleted, href));
        }
        if !ordinary {
            return None;
        }
        let exactly = series.when.occurrence_near(at).unwrap_or(Some(at))?;
        let as_is = series.occurrence(exactly);
        Some(self.event(v, &uid, Some(exactly), as_is, href))
    }
}

// ── Writing ───────────────────────────────────────────────────────────────────

fn master_mut(cal: &mut Component) -> Result<&mut Component, ApiError> {
    cal.children.iter_mut().find(|c| is_master(c)).ok_or_else(|| error("The series is not at the calendar server"))
}

fn remove(v: &mut Component, names: &[&str]) {
    v.props.retain(|p| !names.contains(&p.name.as_str()));
}

/// Puts a property where the old one was, or at the end.
fn set(v: &mut Component, name: &str, params: &[(&str, &str)], value: &str) {
    v.push(name, params, value);
    let new = v.props.pop().expect("just pushed");
    let at = v.props.iter().position(|p| p.name == name).unwrap_or(v.props.len());
    remove(v, &[name]);
    v.props.insert(at.min(v.props.len()), new);
}

/// Writes a time the way `like` is written, zone and all, or else as `when` says. An event in no
/// zone, or in one that nobody can name, stays in it.
fn push_like(v: &mut Component, name: &str, at: NaiveDateTime, like: Option<&Prop>, when: Option<&When>) {
    let Some(like) = like else {
        return ical::push_time(v, name, at, when.map_or(TimeForm::Utc, form));
    };
    let params: Vec<(&str, &str)> = like.params.iter().map(|(k, v)| (k.as_str(), v.as_str())).collect();
    let value = like.value.trim();
    let date = like.param("VALUE").is_some_and(|t| t.eq_ignore_ascii_case("DATE")) || !value.contains('T');
    let text = if date {
        at.format("%Y%m%d").to_string()
    } else if value.ends_with('Z') {
        ical::utc_stamp(at)
    } else {
        let local = like.param("TZID").and_then(ical::zone).map_or(at, |z| z.from_utc_datetime(&at).naive_local());
        local.format("%Y%m%dT%H%M%S").to_string()
    };
    v.push(name, &params, &text);
}

fn form(when: &When) -> TimeForm {
    match when.timezone.as_deref().and_then(ical::zone) {
        _ if when.all_day => TimeForm::Date,
        Some(zone) => TimeForm::Zoned(zone),
        None => TimeForm::Utc,
    }
}

fn set_times(v: &mut Component, when: &When, like: Option<&Prop>) {
    remove(v, &["DTSTART", "DTEND", "DURATION"]);
    let end = if when.all_day { when.day_after().and_hms_opt(0, 0, 0).unwrap() } else { when.end };
    push_like(v, "DTSTART", when.start, like, Some(when));
    push_like(v, "DTEND", end, like, Some(when));
}

/// Changes what differs between `from` and `to` in one `VEVENT`, or writes all of `to`.
fn apply(v: &mut Component, from: Option<&Fields>, to: &Fields) {
    let mut text = |name: &str, value: Option<&str>, others: &[&str]| {
        // Other forms of the same thing, which would go on saying what it was.
        remove(v, others);
        match value {
            Some(value) => set(v, name, &[], &ical::escape(value)),
            None => remove(v, &[name]),
        }
    };
    if from.is_none_or(|f| f.title != to.title) {
        text("SUMMARY", Some(&to.title), &[]);
    }
    if from.is_none_or(|f| f.description != to.description) {
        text("DESCRIPTION", to.description.as_deref(), &["X-ALT-DESC"]);
    }
    if from.is_none_or(|f| f.location != to.location) {
        text("LOCATION", to.location.as_deref(), &["X-APPLE-STRUCTURED-LOCATION", "GEO"]);
    }
    if from.is_none_or(|f| f.availability != to.availability) {
        let (transp, status) = Availability::from_stored(&to.availability).to_ical();
        set(v, "TRANSP", &[], transp);
        match status {
            Some(status) => set(v, "X-MICROSOFT-CDO-BUSYSTATUS", &[], status),
            None => remove(v, &["X-MICROSOFT-CDO-BUSYSTATUS"]),
        }
    }
    if from.is_none_or(|f| f.when != to.when) {
        let same_form = from.is_some_and(|f| f.when.all_day == to.when.all_day && f.when.timezone == to.when.timezone);
        let like = v.prop("DTSTART").filter(|_| same_form).cloned();
        set_times(v, &to.when, like.as_ref());
        if from.is_none_or(|f| f.when.rrule != to.when.rrule || f.when.all_day != to.when.all_day) {
            match &to.when.rrule {
                Some(rule) => set(v, "RRULE", &[], &rule_out(rule, to.when.all_day)),
                None => remove(v, &["RRULE"]),
            }
        }
        if from.is_some() {
            // How guests' calendars know which of two invitations is the newer.
            let n: u32 = v.prop("SEQUENCE").and_then(|p| p.value.trim().parse().ok()).unwrap_or(0);
            set(v, "SEQUENCE", &[], &(n + 1).to_string());
        }
    }
    set(v, "LAST-MODIFIED", &[], &ical::utc_stamp(Utc::now().naive_utc()));
}

fn change_event(cal: &mut Component, from: &Fields, to: &Fields) -> Result<(), ApiError> {
    let (a, b) = (&from.when, &to.when);
    if (a.start, a.all_day, &a.rrule) != (b.start, b.all_day, &b.rrule) {
        // Its changed and deleted occurrences are named by when they were to start, which is no
        // longer so. The engine writes them anew.
        cal.children.retain(|c| c.name != "VEVENT" || is_master(c));
        remove(master_mut(cal)?, &["EXDATE", "RDATE", "EXRULE"]);
    }
    apply(master_mut(cal)?, Some(from), to);
    Ok(())
}

fn change_occurrence(cal: &mut Component, at: NaiveDateTime, from: &Fields, to: &Fields) -> Result<(), ApiError> {
    let series = master_mut(cal)?;
    let start = series.prop("DTSTART").cloned();
    // It is no longer deleted, if it was.
    let mut kept = vec![];
    series.props.retain(|p| {
        let dates = if p.name == "EXDATE" { dates_of(p) } else { vec![] };
        if !dates.iter().any(|d| near(*d, at)) {
            return true;
        }
        kept.extend(dates.into_iter().filter(|d| !near(*d, at)));
        false
    });
    for date in kept {
        push_like(series, "EXDATE", date, start.as_ref(), None);
    }

    let whole = series.clone();
    let as_series = fields(&whole).map(|f| f.occurrence(at));
    let own = cal.children.iter().position(|c| is_occurrence(c, at)).map(|i| cal.children.remove(i));
    let mut v = match own.filter(|v| !is_cancelled(v)) {
        Some(v) => v,
        None => {
            let mut v = whole;
            remove(&mut v, &["RRULE", "EXDATE", "RDATE", "EXRULE"]);
            if let Some(f) = &as_series {
                set_times(&mut v, &f.when, start.as_ref());
            }
            push_like(&mut v, "RECURRENCE-ID", at, start.as_ref(), None);
            v
        }
    };
    // Back from having been deleted, it is as the series has it, whatever it was before.
    let from = if from.cancelled { as_series.as_ref().unwrap_or(from) } else { from };
    apply(&mut v, Some(from), to);
    if fields(&v) != as_series {
        cal.children.push(v);
    }
    Ok(())
}

/// Adds the `VTIMEZONE` of a zone that the file has come to use.
fn add_zones(cal: &mut Component, when: &When) {
    let TimeForm::Zoned(zone) = form(when) else { return };
    let used = cal.children_named("VEVENT").any(|v| v.props.iter().any(|p| p.param("TZID") == Some(zone.name())));
    let there = cal.children_named("VTIMEZONE").any(|z| z.text("TZID").as_deref() == Some(zone.name()));
    if used && !there {
        let first = when.start.year();
        let last = if when.rrule.is_some() { first.max(Utc::now().year()) + 5 } else { when.end.year() };
        cal.children.insert(0, ical::vtimezone(zone, first, last));
    }
}
