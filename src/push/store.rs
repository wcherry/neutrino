//! Devices, messages and settings.

use chrono::{Duration, NaiveDateTime, NaiveTime, TimeZone, Timelike, Utc};
use chrono_tz::Tz;
use diesel::prelude::*;
use rand::RngCore;
use sha2::{Digest, Sha256};
use uuid::Uuid;

use crate::schema::{push_devices, push_messages, push_settings};
use crate::shared::ApiError;

/// Messages a device never fetched are dropped after this.
pub const KEEP: Duration = Duration::days(3);
/// More devices than anyone has; it stops a script filling the table.
const MAX_DEVICES: i64 = 30;
/// Messages one fetch returns. A device that was off for a week isn't sent a week of them.
const FETCH: i64 = 20;

/// What a message is about, which is what a user turns on and off.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Category {
    /// Never held back by quiet hours: its time is one the user picked.
    Reminder,
    Share,
    Comment,
    Request,
    Invitation,
}

impl Category {
    /// Of a notification in the inbox. `None`: not one that is pushed.
    pub fn of_event(event_type: &str) -> Option<Category> {
        Some(match event_type {
            "file_shared" | "folder_shared" | "file_access_revoked" | "folder_access_revoked" => Category::Share,
            "mention" | "comment_reply" | "action_item_assigned" => Category::Comment,
            "access_requested" | "access_request_approved" | "access_request_denied" => Category::Request,
            "event_invited" | "event_changed" | "event_cancelled" | "event_reply" => Category::Invitation,
            _ => return None,
        })
    }
}

#[derive(Debug, Clone, Queryable, Selectable, Insertable, AsChangeset)]
#[diesel(table_name = push_settings, treat_none_as_null = true)]
pub struct Settings {
    pub user_id: String,
    pub reminders: bool,
    pub shares: bool,
    pub comments: bool,
    pub requests: bool,
    pub invitations: bool,
    pub quiet_from: Option<i32>,
    pub quiet_to: Option<i32>,
    pub timezone: String,
}

impl Settings {
    fn default_for(user_id: &str) -> Settings {
        Settings {
            user_id: user_id.to_string(),
            reminders: true,
            shares: true,
            comments: true,
            requests: true,
            invitations: true,
            quiet_from: None,
            quiet_to: None,
            timezone: "UTC".to_string(),
        }
    }

    pub fn wants(&self, category: Category) -> bool {
        match category {
            Category::Reminder => self.reminders,
            Category::Share => self.shares,
            Category::Comment => self.comments,
            Category::Request => self.requests,
            Category::Invitation => self.invitations,
        }
    }

    /// When the quiet hours `now` is in are over; `None` outside them.
    pub fn quiet_until(&self, now: NaiveDateTime) -> Option<NaiveDateTime> {
        let (from, to) = (self.quiet_from?, self.quiet_to?);
        let tz: Tz = self.timezone.parse().unwrap_or(Tz::UTC);
        let local = tz.from_utc_datetime(&now).naive_local();
        let minute = (local.hour() * 60 + local.minute()) as i32;
        // 22:00 to 07:00 goes over midnight; 13:00 to 14:00 doesn't.
        let over_midnight = from > to;
        let quiet = if over_midnight { minute >= from || minute < to } else { minute >= from && minute < to };
        if !quiet {
            return None;
        }
        let day = if over_midnight && minute >= from { local.date() + Duration::days(1) } else { local.date() };
        let end = day.and_time(NaiveTime::from_hms_opt(to as u32 / 60, to as u32 % 60, 0)?);
        // An hour the clocks skip: the end is then an hour later.
        let end = tz
            .from_local_datetime(&end)
            .earliest()
            .or_else(|| tz.from_local_datetime(&(end + Duration::hours(1))).earliest())?;
        Some(end.with_timezone(&Utc).naive_utc())
    }
}

#[derive(Debug, Clone, Queryable, Selectable, Insertable)]
#[diesel(table_name = push_devices)]
pub struct Device {
    pub id: String,
    pub user_id: String,
    pub kind: String,
    pub address: String,
    pub app: Option<String>,
    pub token_hash: String,
    pub name: String,
    pub created_at: NaiveDateTime,
    pub seen_seq: i64,
    pub told_seq: i64,
    pub attempts: i32,
    pub next_try_at: Option<NaiveDateTime>,
}

#[derive(Debug, Clone, Queryable, Selectable)]
#[diesel(table_name = push_messages)]
pub struct Message {
    pub seq: i64,
    pub tag: String,
    pub title: String,
    pub body: String,
    pub path: String,
}

/// A message as it is queued.
#[derive(Debug, Clone)]
pub struct News {
    pub tag: String,
    pub title: String,
    pub body: String,
    pub path: String,
}

pub fn settings(conn: &mut SqliteConnection, user_id: &str) -> Result<Settings, ApiError> {
    Ok(push_settings::table
        .find(user_id)
        .select(Settings::as_select())
        .first(conn)
        .optional()?
        .unwrap_or_else(|| Settings::default_for(user_id)))
}

pub fn save_settings(conn: &mut SqliteConnection, settings: &Settings) -> Result<(), ApiError> {
    diesel::replace_into(push_settings::table).values(settings).execute(conn)?;
    Ok(())
}

pub fn devices(conn: &mut SqliteConnection, user_id: &str) -> Result<Vec<Device>, ApiError> {
    Ok(push_devices::table
        .filter(push_devices::user_id.eq(user_id))
        .order(push_devices::created_at.asc())
        .select(Device::as_select())
        .load(conn)?)
}

fn hash(token: &str) -> String {
    hex::encode(Sha256::digest(token.as_bytes()))
}

fn last_seq(conn: &mut SqliteConnection) -> Result<i64, ApiError> {
    Ok(push_messages::table
        .select(diesel::dsl::max(push_messages::seq))
        .first::<Option<i64>>(conn)?
        .unwrap_or(0))
}

/// Add a device, or give one that is already here to this user: whoever is signed in on a browser
/// is the one it notifies. Returns its id and the token it fetches with, which isn't kept.
pub fn add_device(
    conn: &mut SqliteConnection,
    user_id: &str,
    kind: &str,
    address: &str,
    app: Option<&str>,
    name: &str,
) -> Result<(String, String), ApiError> {
    diesel::delete(push_devices::table.filter(push_devices::address.eq(address))).execute(conn)?;
    let count: i64 = push_devices::table.filter(push_devices::user_id.eq(user_id)).count().get_result(conn)?;
    if count >= MAX_DEVICES {
        return Err(ApiError::bad_request("Too many devices. Remove one you no longer use first."));
    }
    let mut secret = [0u8; 32];
    rand::rngs::OsRng.fill_bytes(&mut secret);
    let token = hex::encode(secret);
    let now_at = last_seq(conn)?;
    let device = Device {
        id: Uuid::new_v4().to_string(),
        user_id: user_id.to_string(),
        kind: kind.to_string(),
        address: address.to_string(),
        app: app.map(str::to_string),
        token_hash: hash(&token),
        name: name.to_string(),
        created_at: Utc::now().naive_utc(),
        seen_seq: now_at,
        told_seq: now_at,
        attempts: 0,
        next_try_at: None,
    };
    diesel::insert_into(push_devices::table).values(&device).execute(conn)?;
    Ok((device.id, token))
}

pub fn remove_device(conn: &mut SqliteConnection, user_id: &str, id: &str) -> Result<bool, ApiError> {
    Ok(diesel::delete(push_devices::table.filter(push_devices::id.eq(id).and(push_devices::user_id.eq(user_id))))
        .execute(conn)?
        > 0)
}

pub fn remove_all(conn: &mut SqliteConnection, user_id: &str) -> Result<(), ApiError> {
    diesel::delete(push_devices::table.filter(push_devices::user_id.eq(user_id))).execute(conn)?;
    Ok(())
}

pub fn device_by_token(conn: &mut SqliteConnection, token: &str) -> Result<Device, ApiError> {
    push_devices::table
        .filter(push_devices::token_hash.eq(hash(token)))
        .select(Device::as_select())
        .first(conn)
        .optional()?
        .ok_or_else(|| ApiError::unauthorized("This device is not signed up for notifications"))
}

/// The browser moved to a new endpoint by itself.
pub fn move_device(conn: &mut SqliteConnection, device: &Device, address: &str) -> Result<(), ApiError> {
    diesel::delete(
        push_devices::table.filter(push_devices::address.eq(address).and(push_devices::id.ne(&device.id))),
    )
    .execute(conn)?;
    diesel::update(push_devices::table.find(&device.id))
        .set((
            push_devices::address.eq(address),
            push_devices::attempts.eq(0),
            push_devices::next_try_at.eq(None::<NaiveDateTime>),
        ))
        .execute(conn)?;
    Ok(())
}

/// What the device hasn't fetched yet, oldest first. They count as fetched from here on.
pub fn fetch(conn: &mut SqliteConnection, device: &Device) -> Result<Vec<Message>, ApiError> {
    let mut found: Vec<Message> = push_messages::table
        .filter(push_messages::user_id.eq(&device.user_id))
        .filter(push_messages::seq.gt(device.seen_seq))
        .filter(push_messages::hold_until.is_null())
        .order(push_messages::seq.desc())
        .limit(FETCH)
        .select(Message::as_select())
        .load(conn)?;
    found.reverse();
    if let Some(last) = found.last() {
        diesel::update(push_devices::table.find(&device.id))
            .set(push_devices::seen_seq.eq(last.seq))
            .execute(conn)?;
    }
    Ok(found)
}

/// Queue a message for the user's devices, if they have any and want it.
pub fn queue(
    conn: &mut SqliteConnection,
    user_id: &str,
    category: Category,
    news: &News,
    now: NaiveDateTime,
) -> Result<bool, ApiError> {
    let has_device: bool = diesel::select(diesel::dsl::exists(
        push_devices::table.filter(push_devices::user_id.eq(user_id)),
    ))
    .get_result(conn)?;
    if !has_device {
        return Ok(false);
    }
    let settings = settings(conn, user_id)?;
    if !settings.wants(category) {
        return Ok(false);
    }
    let hold = if category == Category::Reminder { None } else { settings.quiet_until(now) };
    insert(conn, user_id, news, now, hold)?;
    Ok(true)
}

pub fn insert(
    conn: &mut SqliteConnection,
    user_id: &str,
    news: &News,
    now: NaiveDateTime,
    hold: Option<NaiveDateTime>,
) -> Result<(), ApiError> {
    diesel::insert_into(push_messages::table)
        .values((
            push_messages::user_id.eq(user_id),
            push_messages::tag.eq(&news.tag),
            push_messages::title.eq(&news.title),
            push_messages::body.eq(&news.body),
            push_messages::path.eq(&news.path),
            push_messages::created_at.eq(now),
            push_messages::hold_until.eq(hold),
        ))
        .execute(conn)?;
    Ok(())
}

/// Let go of messages whose quiet hours are over, and forget old ones.
pub fn tidy(conn: &mut SqliteConnection, now: NaiveDateTime) -> Result<(), ApiError> {
    let due: Vec<(i64, String, Message)> = push_messages::table
        .filter(push_messages::hold_until.le(now))
        .order(push_messages::seq.asc())
        .select((push_messages::seq, push_messages::user_id, Message::as_select()))
        .load(conn)?;
    for (seq, user_id, m) in due {
        diesel::delete(push_messages::table.find(seq)).execute(conn)?;
        let news = News { tag: m.tag, title: m.title, body: m.body, path: m.path };
        // A new number, so that it is news to a device that has fetched later ones since.
        insert(conn, &user_id, &news, now, None)?;
    }
    diesel::delete(
        push_messages::table
            .filter(push_messages::created_at.lt(now - KEEP))
            .filter(push_messages::hold_until.is_null()),
    )
    .execute(conn)?;
    Ok(())
}

/// Devices with something to fetch that haven't been told, each with the message it is told up to.
pub fn to_tell(conn: &mut SqliteConnection, now: NaiveDateTime, limit: i64) -> Result<Vec<(Device, i64)>, ApiError> {
    let newest = diesel::dsl::sql::<diesel::sql_types::BigInt>(
        "(SELECT MAX(m.seq) FROM push_messages m WHERE m.user_id = push_devices.user_id AND m.hold_until IS NULL)",
    );
    Ok(push_devices::table
        .filter(push_devices::next_try_at.is_null().or(push_devices::next_try_at.le(now)))
        .filter(diesel::dsl::sql::<diesel::sql_types::Bool>(
            "EXISTS (SELECT 1 FROM push_messages m WHERE m.user_id = push_devices.user_id AND m.hold_until IS NULL \
             AND m.seq > MAX(push_devices.seen_seq, push_devices.told_seq))",
        ))
        .limit(limit)
        .select((Device::as_select(), newest))
        .load(conn)?)
}

pub fn told(conn: &mut SqliteConnection, id: &str, seq: i64) -> Result<(), ApiError> {
    diesel::update(push_devices::table.find(id))
        .set((
            push_devices::told_seq.eq(seq),
            push_devices::attempts.eq(0),
            push_devices::next_try_at.eq(None::<NaiveDateTime>),
        ))
        .execute(conn)?;
    Ok(())
}

pub fn try_later(conn: &mut SqliteConnection, id: &str, attempts: i32, at: NaiveDateTime) -> Result<(), ApiError> {
    diesel::update(push_devices::table.find(id))
        .set((push_devices::attempts.eq(attempts), push_devices::next_try_at.eq(at)))
        .execute(conn)?;
    Ok(())
}

pub fn forget(conn: &mut SqliteConnection, id: &str) -> Result<(), ApiError> {
    diesel::delete(push_devices::table.find(id)).execute(conn)?;
    Ok(())
}
