//! The email an outside guest gets, and the calendar file in it.

use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine;
use chrono::{NaiveDateTime, TimeZone};
use hmac::{Hmac, Mac};
use sha2::Sha256;

use super::store::Reply;
use crate::calendar::dav::ical;
use crate::calendar::dav::store::Series;
use crate::calendar::dav::vevent;
use crate::calendar::events::model::EventRecord;
use crate::calendar::events::series::zone;
use crate::shared::mail::Message;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Kind {
    Invited,
    Changed,
    Cancelled,
}

pub struct Organizer {
    pub name: String,
    pub email: String,
}

/// Domain separation for the link's HMAC.
const TOKEN_CONTEXT: &str = "neutrino-event-invitation:";

fn mac(secret: &str, id: &str) -> Hmac<Sha256> {
    // HMAC takes a key of any length, so this cannot fail.
    let mut mac = <Hmac<Sha256> as Mac>::new_from_slice(secret.as_bytes()).expect("HMAC accepts any key length");
    mac.update(TOKEN_CONTEXT.as_bytes());
    mac.update(id.as_bytes());
    mac
}

/// What the link carries: whoever has it can answer this one invitation. Derived rather than
/// stored, so every message about an event has the same one.
pub fn token(secret: &str, invitation_id: &str) -> String {
    format!("{invitation_id}.{}", URL_SAFE_NO_PAD.encode(mac(secret, invitation_id).finalize().into_bytes()))
}

/// The invitation a token is for.
pub fn open_token(secret: &str, token: &str) -> Option<String> {
    let (id, sig) = token.split_once('.')?;
    let sig = URL_SAFE_NO_PAD.decode(sig).ok()?;
    mac(secret, id).verify_slice(&sig).ok()?;
    Some(id.to_string())
}

/// "Tuesday 5 January 2027, 10:00 to 11:00 (Europe/London)".
pub fn when(e: &EventRecord) -> String {
    const DAY: &str = "%A %-d %B %Y";
    let repeats = e.recurrence_rule.as_deref().and_then(repeats).map(|r| format!(", {r}")).unwrap_or_default();
    if e.all_day {
        let (first, last) = (e.start_time.date(), e.end_time.date());
        let days = if last > first {
            format!("{} to {}", first.format(DAY), last.format(DAY))
        } else {
            first.format(DAY).to_string()
        };
        return format!("{days}{repeats}");
    }
    let tz = zone(e.timezone.as_deref());
    let (from, to) = (tz.from_utc_datetime(&e.start_time), tz.from_utc_datetime(&e.end_time));
    let end = if from.date_naive() == to.date_naive() {
        to.format("%H:%M").to_string()
    } else {
        to.format(&format!("{DAY}, %H:%M")).to_string()
    };
    format!("{} to {end} ({}){repeats}", from.format(&format!("{DAY}, %H:%M")), tz.name())
}

fn repeats(rule: &str) -> Option<&'static str> {
    let rule = rule.to_uppercase();
    let freq = rule.split([';', ':']).find_map(|p| p.strip_prefix("FREQ="))?;
    // An interval is in the calendar file; the words only say that it repeats.
    if rule.contains("INTERVAL=") && !rule.contains("INTERVAL=1;") && !rule.ends_with("INTERVAL=1") {
        return Some("repeating");
    }
    match freq {
        "DAILY" => Some("every day"),
        "WEEKLY" => Some("every week"),
        "MONTHLY" => Some("every month"),
        "YEARLY" => Some("every year"),
        _ => Some("repeating"),
    }
}

/// The event as a calendar file for one guest. The others are left out of it: an outside guest
/// is not shown who else was asked.
pub fn calendar_file(
    series: &Series,
    kind: Kind,
    organizer: &Organizer,
    guest: &str,
    reply: Reply,
    sequence: i32,
    now: NaiveDateTime,
) -> String {
    let bare = Series { attendees: Default::default(), ..series.clone() };
    let uid = format!("{}@neutrino", series.master.id);
    let Ok(mut cal) = ical::parse(&vevent::render(&bare, &uid, None)) else {
        return String::new();
    };
    cal.push("METHOD", &[], if kind == Kind::Cancelled { "CANCEL" } else { "REQUEST" });
    let partstat = match reply {
        Reply::Pending => "NEEDS-ACTION",
        Reply::Accepted => "ACCEPTED",
        Reply::Declined => "DECLINED",
        Reply::Tentative => "TENTATIVE",
    };
    for ev in cal.children.iter_mut().filter(|c| c.name == "VEVENT") {
        ev.props.retain(|p| !matches!(p.name.as_str(), "DTSTAMP" | "TRANSP" | "X-MICROSOFT-CDO-BUSYSTATUS"));
        ev.push("DTSTAMP", &[], &ical::utc_stamp(now));
        ev.push("SEQUENCE", &[], &sequence.to_string());
        ev.push("STATUS", &[], if kind == Kind::Cancelled { "CANCELLED" } else { "CONFIRMED" });
        ev.push("ORGANIZER", &[("CN", &param(&organizer.name))], &format!("mailto:{}", organizer.email));
        // RSVP=FALSE: a mail program's own Yes and No would write to the organiser's mailbox,
        // where Neutrino never sees it. The links in the message are what is counted.
        ev.push(
            "ATTENDEE",
            &[("ROLE", "REQ-PARTICIPANT"), ("PARTSTAT", partstat), ("RSVP", "FALSE")],
            &format!("mailto:{guest}"),
        );
    }
    cal.to_ics()
}


/// A name fit for a parameter: no quotes or line breaks.
fn param(s: &str) -> String {
    s.chars().filter(|c| !c.is_control() && *c != '"').collect()
}

fn one_line(s: &str) -> String {
    s.split_whitespace().collect::<Vec<_>>().join(" ")
}

pub struct Letter<'a> {
    pub kind: Kind,
    pub series: &'a Series,
    pub organizer: &'a Organizer,
    pub guest: &'a str,
    pub reply: Reply,
    pub token: &'a str,
    pub base_url: &'a str,
    pub sequence: i32,
    pub now: NaiveDateTime,
}

pub fn compose(l: &Letter) -> Message {
    let e = &l.series.master;
    let title = match one_line(&e.title) {
        t if t.is_empty() => "Untitled event".to_string(),
        t => t,
    };
    let who = match one_line(&l.organizer.name) {
        n if n.is_empty() => l.organizer.email.clone(),
        n => n,
    };
    let when = when(e);
    let (subject, line) = match l.kind {
        Kind::Invited => (
            format!("Invitation: {title}"),
            format!("{who} ({}) invited you to “{title}”.", l.organizer.email),
        ),
        Kind::Changed => (
            format!("Changed: {title}"),
            format!("{who} ({}) changed “{title}”. This is how it stands now.", l.organizer.email),
        ),
        Kind::Cancelled => (
            format!("Cancelled: {title}"),
            format!("“{title}” is off, or {who} ({}) took you off it.", l.organizer.email),
        ),
    };
    // After the #, so it is never sent to a server or kept in its logs. The page asks before it
    // answers: mail scanners open links too.
    let link = |r: &str| format!("{}/invitation#t={}{r}", l.base_url.trim_end_matches('/'), l.token);
    let answers = [("Yes", link("&r=accepted")), ("Maybe", link("&r=tentative")), ("No", link("&r=declined"))];
    let said = match l.reply {
        Reply::Pending => None,
        Reply::Accepted => Some("You said yes. If that has changed:"),
        Reply::Tentative => Some("You said maybe. If that has changed:"),
        Reply::Declined => Some("You said no. If that has changed:"),
    };

    let details: Vec<(&str, String)> = [
        Some(("When", when)),
        e.location.as_deref().map(one_line).filter(|v| !v.is_empty()).map(|v| ("Where", v)),
        (l.kind != Kind::Cancelled)
            .then(|| e.description.as_deref().unwrap_or("").trim().chars().take(2000).collect::<String>())
            .filter(|v| !v.is_empty())
            .map(|v| ("Notes", v)),
    ]
    .into_iter()
    .flatten()
    .collect();

    let mut text = format!("{line}\n\n");
    for (name, value) in &details {
        text.push_str(&format!("{name}: {value}\n"));
    }
    if l.kind != Kind::Cancelled {
        text.push_str(&format!("\n{}\n", said.unwrap_or("Are you coming?")));
        for (name, url) in &answers {
            text.push_str(&format!("{name}: {url}\n"));
        }
    }
    let footer = "Sent by Neutrino Calendar for the person named above. Answer with the links; replying to this email writes to them.";
    let stop = link("&stop");
    text.push_str(&format!("\n—\n{footer}\nDon't want invitations from Neutrino? {stop}\n"));

    let h = |s: &str| {
        s.replace('&', "&amp;").replace('<', "&lt;").replace('>', "&gt;").replace('"', "&quot;").replace('\'', "&#39;")
    };
    let rows: String = details
        .iter()
        .map(|(name, value)| {
            format!(
                r#"<tr><td style="padding:4px 16px 4px 0;color:#656d76;vertical-align:top">{name}</td><td style="padding:4px 0;white-space:pre-wrap">{}</td></tr>"#,
                h(value)
            )
        })
        .collect();
    let buttons = if l.kind == Kind::Cancelled {
        String::new()
    } else {
        let all: String = answers
            .iter()
            .map(|(name, url)| {
                format!(
                    r#"<a href="{}" style="display:inline-block;margin-right:8px;background:#2f6feb;color:#ffffff;text-decoration:none;padding:10px 18px;border-radius:8px;font-weight:600">{name}</a>"#,
                    h(url)
                )
            })
            .collect();
        format!(r#"<p style="margin:0 0 12px">{}</p><p style="margin:0 0 24px">{all}</p>"#, said.unwrap_or("Are you coming?"))
    };
    let html = format!(
        r#"<!doctype html>
<html><body style="margin:0;padding:24px;background:#f6f7f9;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;color:#1f2328">
<div style="max-width:520px;margin:0 auto;background:#ffffff;border-radius:12px;padding:28px">
<p style="margin:0 0 16px;line-height:1.5">{line}</p>
<table style="margin:0 0 24px;border-collapse:collapse;font-size:14px;line-height:1.5">{rows}</table>
{buttons}<p style="margin:0;font-size:12px;color:#656d76;line-height:1.5">{footer} <a href="{stop}" style="color:#656d76">Stop invitations from Neutrino</a></p>
</div>
</body></html>
"#,
        line = h(&line),
        footer = h(footer),
        stop = h(&stop),
    );
    Message {
        to: l.guest.to_string(),
        subject,
        body: text,
        html: Some(html),
        headers: vec![("Reply-To".into(), l.organizer.email.clone())],
        calendar: Some((
            if l.kind == Kind::Cancelled { "CANCEL" } else { "REQUEST" },
            calendar_file(l.series, l.kind, l.organizer, l.guest, l.reply, l.sequence, l.now),
        )),
    }
}
