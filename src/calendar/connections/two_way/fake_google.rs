//! A Google Calendar that behaves as Google documents: sync tokens that rule out other filters,
//! etags, deleted events that are little more than an id, instances of a series, and ids that can
//! be used once. Series repeat daily or weekly, which is all the tests need.

use super::google::rule_out;
use actix_web::{web, App, HttpRequest, HttpResponse, HttpServer};
use chrono::{Duration, NaiveDateTime};
use serde_json::{json, Map, Value};
use std::collections::BTreeMap;
use std::sync::{Arc, Mutex};

pub const ME: &str = "ada@example.com";

#[derive(Default)]
pub struct State {
    /// By id: events, series, and the instances that differ from their series.
    pub events: BTreeMap<String, Value>,
    version: u64,
    /// Every write that was asked for, as "METHOD id".
    pub writes: Vec<String>,
    pub reads: usize,
    /// Do the next write, and then lose the answer to it.
    pub lose_answer: bool,
    /// Refuse writes to events with this title.
    pub refuse: Option<String>,
    /// The next sync token given is forgotten at once.
    pub forget_tokens: bool,
}

pub type Fake = Arc<Mutex<State>>;

pub fn stamp(t: NaiveDateTime) -> String {
    t.format("%Y-%m-%dT%H:%M:%SZ").to_string()
}

pub fn at(s: &str) -> NaiveDateTime {
    NaiveDateTime::parse_from_str(s, "%Y-%m-%dT%H:%M:%SZ").unwrap()
}

fn start_of(e: &Value) -> NaiveDateTime {
    match e["start"]["dateTime"].as_str() {
        Some(s) => at(s),
        None => at(&format!("{}T00:00:00Z", e["start"]["date"].as_str().unwrap())),
    }
}

/// The starts of a daily or weekly rule.
pub fn starts(start: NaiveDateTime, rule: Option<&str>) -> Vec<NaiveDateTime> {
    let Some(rule) = rule else { return vec![start] };
    let days = if rule.contains("FREQ=DAILY") { 1 } else { 7 };
    assert!(days == 1 || rule.contains("FREQ=WEEKLY"), "{rule}");
    let part = |k: &str| rule.split(';').find_map(|p| p.strip_prefix(k)).map(str::to_string);
    let count: usize = part("COUNT=").map_or(6, |c| c.parse().unwrap());
    let until = part("UNTIL=").map(|u| {
        let u = if u.len() == 8 { format!("{u}T235959Z") } else { u };
        NaiveDateTime::parse_from_str(&u, "%Y%m%dT%H%M%SZ").unwrap()
    });
    (0..count as i64)
        .map(|n| start + Duration::days(days * n))
        .filter(|t| until.is_none_or(|u| *t <= u))
        .collect()
}

fn rule_of(e: &Value) -> Option<String> {
    e["recurrence"].as_array()?.iter().find_map(|r| r.as_str()?.strip_prefix("RRULE:").map(str::to_string))
}

impl State {
    fn touch(&mut self, id: &str) {
        self.version += 1;
        let v = self.version;
        let e = self.events.get_mut(id).unwrap();
        e["etag"] = json!(format!("\"{v}\""));
        e["v"] = json!(v);
        e["updated"] = json!(chrono::Utc::now().format("%Y-%m-%dT%H:%M:%S%.3fZ").to_string());
    }

    /// As if done in Google Calendar itself.
    pub fn put(&mut self, id: &str, event: Value) {
        let mut e = json!({ "id": id, "status": "confirmed", "organizer": { "email": ME, "self": true } });
        merge(&mut e, &event);
        self.events.insert(id.into(), e);
        self.touch(id);
    }

    pub fn edit(&mut self, id: &str, changes: Value) {
        self.instance(id);
        merge(self.events.get_mut(id).unwrap(), &changes);
        self.touch(id);
    }

    pub fn delete(&mut self, id: &str) {
        self.instance(id);
        self.events.get_mut(id).unwrap()["status"] = json!("cancelled");
        self.touch(id);
    }

    /// Makes `series_time` an event of its own if it isn't yet.
    fn instance(&mut self, id: &str) -> bool {
        if self.events.contains_key(id) {
            return true;
        }
        let Some((series, _)) = id.split_once('_') else { return false };
        let Some(made) = self.instances(series).into_iter().find(|i| i["id"] == id) else { return false };
        self.events.insert(id.into(), made);
        true
    }

    fn instances(&self, series: &str) -> Vec<Value> {
        let Some(s) = self.events.get(series).filter(|s| s["status"] != "cancelled") else { return vec![] };
        let length = match s["end"]["dateTime"].as_str() {
            Some(e) => at(e) - start_of(s),
            None => Duration::days(1),
        };
        let mut out = vec![];
        for t in starts(start_of(s), rule_of(s).as_deref()) {
            let id = format!("{series}_{}", t.format("%Y%m%dT%H%M%SZ"));
            if let Some(own) = self.events.get(&id) {
                out.push(own.clone());
                continue;
            }
            let mut i = s.clone();
            let o = i.as_object_mut().unwrap();
            o.remove("recurrence");
            o.insert("id".into(), json!(id));
            o.insert("recurringEventId".into(), json!(series));
            let timed = s["start"]["dateTime"].is_string();
            let time = |t: NaiveDateTime| {
                if timed {
                    json!({ "dateTime": stamp(t), "timeZone": s["start"]["timeZone"] })
                } else {
                    json!({ "date": t.date().to_string() })
                }
            };
            o.insert("originalStartTime".into(), time(t));
            o.insert("start".into(), time(t));
            o.insert("end".into(), time(t + length));
            out.push(i);
        }
        out
    }

    /// What Google Calendar shows: every occurrence, as "title @ start".
    pub fn shown(&self) -> Vec<String> {
        let mut out: Vec<String> = self
            .events
            .iter()
            .filter(|(_, e)| e["recurringEventId"].is_null() && e["status"] != "cancelled")
            .flat_map(|(id, e)| if rule_of(e).is_some() { self.instances(id) } else { vec![e.clone()] })
            .filter(|e| e["status"] != "cancelled")
            .map(|e| format!("{} @ {}", e["summary"].as_str().unwrap_or("?"), stamp(start_of(&e))))
            .collect();
        out.sort();
        out
    }

    pub fn ids(&self) -> Vec<String> {
        self.events.iter().filter(|(_, e)| e["status"] != "cancelled").map(|(id, _)| id.clone()).collect()
    }
}

/// JSON merge: `null` clears.
fn merge(into: &mut Value, from: &Value) {
    let (Some(a), Some(b)) = (into.as_object_mut(), from.as_object()) else {
        *into = from.clone();
        return;
    };
    for (k, v) in b {
        if v.is_null() {
            a.remove(k);
        } else if v.is_object() {
            merge(a.entry(k).or_insert(Value::Object(Map::new())), v);
        } else {
            a.insert(k.clone(), v.clone());
        }
    }
}

fn refused(status: u16, reason: &str) -> HttpResponse {
    HttpResponse::build(actix_web::http::StatusCode::from_u16(status).unwrap())
        .json(json!({ "error": { "code": status, "errors": [{ "reason": reason }] } }))
}

/// A deleted event, as a list gives it.
fn bare(e: &Value) -> Value {
    if e["status"] != "cancelled" {
        return e.clone();
    }
    let mut out = json!({ "id": e["id"], "status": "cancelled", "etag": e["etag"] });
    if !e["recurringEventId"].is_null() {
        out["recurringEventId"] = e["recurringEventId"].clone();
        out["originalStartTime"] = e["originalStartTime"].clone();
    }
    out
}

async fn answer(req: HttpRequest, body: web::Bytes, fake: web::Data<Fake>) -> HttpResponse {
    let mut g = fake.lock().unwrap();
    let query: BTreeMap<String, String> =
        web::Query::<BTreeMap<String, String>>::from_query(req.query_string()).unwrap().into_inner();
    let path = req.path().strip_prefix("/calendars/primary/events").expect("the primary calendar").to_string();
    let path: Vec<&str> = path.split('/').filter(|p| !p.is_empty()).collect();
    let method = req.method().as_str().to_string();
    if method == "GET" {
        g.reads += 1;
        return match path.as_slice() {
            [] => list(&mut g, &query),
            [id] => match g.instance(id).then(|| g.events[*id].clone()) {
                Some(e) => HttpResponse::Ok().json(e),
                None => refused(404, "notFound"),
            },
            [series, "instances"] => {
                let items: Vec<Value> = g
                    .instances(series)
                    .into_iter()
                    .filter(|i| query.get("originalStart").is_none_or(|at| i["originalStartTime"]["dateTime"] == **at))
                    .collect();
                HttpResponse::Ok().json(json!({ "items": items }))
            }
            _ => refused(404, "notFound"),
        };
    }

    assert_eq!(query.get("sendUpdates").map(String::as_str), Some("all"), "guests hear of changes");
    let sent: Value = if body.is_empty() { Value::Null } else { serde_json::from_slice(&body).unwrap() };
    let id = path.first().map_or_else(|| sent["id"].as_str().unwrap().to_string(), |id| id.to_string());
    g.writes.push(format!("{method} {id}"));
    if method == "POST" {
        assert!(id.len() >= 5 && id.chars().all(|c| matches!(c, 'a'..='v' | '0'..='9')), "{id}");
        if g.events.contains_key(&id) {
            return refused(409, "duplicate");
        }
    } else if !g.instance(&id) || g.events[&id]["status"] == "cancelled" && g.events[&id]["recurringEventId"].is_null() {
        return refused(410, "deleted");
    }
    let title = g.events.get(&id).map_or(sent["summary"].clone(), |e| e["summary"].clone());
    if g.refuse.is_some() && title.as_str() == g.refuse.as_deref() {
        return refused(403, "forbiddenForNonOrganizer");
    }
    if let (Some(v), Some(e)) = (req.headers().get("If-Match"), g.events.get(&id)) {
        if !e["etag"].is_null() && e["etag"].as_str() != v.to_str().ok() {
            return refused(412, "conditionNotMet");
        }
    }
    match method.as_str() {
        "POST" => g.put(&id, sent),
        "PATCH" => {
            if let Some(rule) = rule_of(&sent) {
                let all_day = !sent["start"]["date"].is_null();
                assert_eq!(rule_out(&rule, all_day), rule, "UNTIL is written as the start is");
                assert!(all_day || sent["start"]["timeZone"].is_string(), "a series has a zone");
            }
            g.edit(&id, sent)
        }
        "DELETE" => g.delete(&id),
        other => panic!("{other}"),
    }
    if std::mem::take(&mut g.lose_answer) {
        return refused(503, "backendError");
    }
    if method == "DELETE" {
        return HttpResponse::NoContent().finish();
    }
    HttpResponse::Ok().json(&g.events[&id])
}

fn list(g: &mut State, query: &BTreeMap<String, String>) -> HttpResponse {
    let occurrences = query["singleEvents"] == "true";
    let mode = if occurrences { "o" } else { "s" };
    let since = match query.get("syncToken") {
        Some(token) => {
            for no in ["orderBy", "timeMin", "timeMax"] {
                assert!(!query.contains_key(no), "{no} can't go with a sync token");
            }
            if std::mem::take(&mut g.forget_tokens) {
                return refused(410, "fullSyncRequired");
            }
            let (made_for, v) = token.split_once(':').unwrap();
            assert_eq!(made_for, mode, "a token works for the kind of list it came from");
            Some(v.parse::<u64>().unwrap())
        }
        None => None,
    };
    let mut items = vec![];
    for (id, e) in &g.events {
        let is_instance = !e["recurringEventId"].is_null();
        if let Some(since) = since {
            if e["v"].as_u64().unwrap_or(0) <= since {
                continue;
            }
        } else if e["status"] == "cancelled" && (!is_instance || occurrences) {
            continue;
        }
        if occurrences && !is_instance && rule_of(e).is_some() {
            items.extend(g.instances(id).iter().filter(|i| i["status"] != "cancelled").cloned());
        } else if !(occurrences && is_instance && since.is_none()) {
            items.push(bare(e));
        }
    }
    HttpResponse::Ok().json(json!({ "items": items, "nextSyncToken": format!("{mode}:{}", g.version) }))
}

/// Starts one. Returns it and the address of its API.
pub fn start() -> (Fake, String) {
    let fake = Fake::default();
    let data = web::Data::new(fake.clone());
    let server = HttpServer::new(move || {
        App::new().app_data(data.clone()).default_service(web::to(answer))
    })
    .workers(1)
    .bind(("127.0.0.1", 0))
    .unwrap();
    let url = format!("http://{}", server.addrs()[0]);
    actix_web::rt::spawn(server.run());
    (fake, url)
}
