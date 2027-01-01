//! `calendar_links`: which event here is which at the provider, and what both last were.

use super::fields::Fields;
use crate::calendar::events::model::EventRecord;
use crate::schema::{calendar_connections, calendar_links, events};
use crate::shared::ApiError;
use diesel::prelude::*;
use std::collections::{HashMap, HashSet};

#[derive(Debug, Clone, Queryable, Selectable, Insertable, AsChangeset)]
#[diesel(table_name = calendar_links)]
#[diesel(treat_none_as_null = true)]
#[diesel(check_for_backend(diesel::sqlite::Sqlite))]
pub struct Link {
    pub event_id: String,
    pub user_id: String,
    pub provider: String,
    pub external_id: Option<String>,
    pub series_external_id: Option<String>,
    pub create_key: String,
    pub read_only: bool,
    pub local_base: Option<String>,
    pub remote_base: Option<String>,
    pub href: Option<String>,
}

impl Link {
    /// What the event was here when both sides last agreed.
    pub fn ours(&self) -> Option<Fields> {
        Fields::parse(self.local_base.as_deref())
    }

    /// What it was at the provider.
    pub fn theirs(&self) -> Option<Fields> {
        Fields::parse(self.remote_base.as_deref())
    }
}

pub fn save(conn: &mut SqliteConnection, link: &Link) -> Result<(), ApiError> {
    diesel::replace_into(calendar_links::table).values(link).execute(conn)?;
    Ok(())
}

pub fn drop(conn: &mut SqliteConnection, event_id: &str) -> Result<(), ApiError> {
    diesel::delete(calendar_links::table.find(event_id)).execute(conn)?;
    Ok(())
}

/// Every link of an account's.
pub fn of_account(conn: &mut SqliteConnection, user_id: &str, provider: &str) -> Result<Vec<Link>, ApiError> {
    Ok(calendar_links::table
        .filter(calendar_links::user_id.eq(user_id))
        .filter(calendar_links::provider.eq(provider))
        .select(Link::as_select())
        .load(conn)?)
}

/// The ids of an account's events, and whether each is a series.
pub fn series_or_not(conn: &mut SqliteConnection, user_id: &str, provider: &str) -> Result<HashMap<String, bool>, ApiError> {
    Ok(of_account(conn, user_id, provider)?
        .into_iter()
        .filter(|l| l.series_external_id.is_none())
        .filter_map(|l| {
            let series = l.theirs().is_some_and(|f| f.when.rrule.is_some());
            Some((l.external_id?, series))
        })
        .collect())
}

/// Where a CalDAV account's events and series are, by their UIDs.
pub fn hrefs(conn: &mut SqliteConnection, user_id: &str, provider: &str) -> Result<HashMap<String, String>, ApiError> {
    Ok(of_account(conn, user_id, provider)?
        .into_iter()
        .filter(|l| l.series_external_id.is_none())
        .filter_map(|l| Some((l.external_id?, l.href?)))
        .collect())
}

pub fn drop_account(conn: &mut SqliteConnection, user_id: &str, provider: &str) -> Result<(), ApiError> {
    diesel::delete(
        calendar_links::table
            .filter(calendar_links::user_id.eq(user_id))
            .filter(calendar_links::provider.eq(provider)),
    )
    .execute(conn)?;
    Ok(())
}

pub fn by_external(
    conn: &mut SqliteConnection,
    user_id: &str,
    provider: &str,
    external_id: &str,
) -> Result<Option<Link>, ApiError> {
    Ok(calendar_links::table
        .filter(calendar_links::user_id.eq(user_id))
        .filter(calendar_links::provider.eq(provider))
        .filter(calendar_links::external_id.eq(external_id))
        .select(Link::as_select())
        .first(conn)
        .optional()?)
}

/// The link of an event that was sent under `key` and whose answer never came.
pub fn unanswered(
    conn: &mut SqliteConnection,
    user_id: &str,
    provider: &str,
    key: &str,
) -> Result<Option<Link>, ApiError> {
    Ok(calendar_links::table
        .filter(calendar_links::user_id.eq(user_id))
        .filter(calendar_links::provider.eq(provider))
        .filter(calendar_links::create_key.eq(key))
        .filter(calendar_links::external_id.is_null())
        .filter(calendar_links::series_external_id.is_null())
        .select(Link::as_select())
        .first(conn)
        .optional()?)
}

/// The user's events that their providers don't let them change.
pub fn read_only_events(conn: &mut SqliteConnection, user_id: &str) -> Result<HashSet<String>, ApiError> {
    // Joined to the connection: what a disconnected account had to say no longer counts.
    Ok(calendar_links::table
        .inner_join(
            calendar_connections::table.on(calendar_connections::user_id
                .eq(calendar_links::user_id)
                .and(calendar_connections::provider.eq(calendar_links::provider))),
        )
        .filter(calendar_links::user_id.eq(user_id))
        .filter(calendar_links::read_only.eq(true))
        .filter(calendar_connections::two_way.eq(true))
        .select(calendar_links::event_id)
        .load::<String>(conn)?
        .into_iter()
        .collect())
}

/// Refuses a change to an event whose provider would refuse it.
pub fn ensure_writable(conn: &mut SqliteConnection, event: &EventRecord) -> Result<(), ApiError> {
    let ids: Vec<&str> = std::iter::once(event.id.as_str()).chain(event.recurring_event_id.as_deref()).collect();
    let refused = calendar_links::table
        .inner_join(
            calendar_connections::table.on(calendar_connections::user_id
                .eq(calendar_links::user_id)
                .and(calendar_connections::provider.eq(calendar_links::provider))),
        )
        .filter(calendar_links::event_id.eq_any(ids))
        .filter(calendar_links::read_only.eq(true))
        .filter(calendar_connections::two_way.eq(true))
        .count()
        .get_result::<i64>(conn)?;
    if refused > 0 {
        return Err(ApiError::forbidden(
            "This event can only be changed by whoever organises it, or where it was made",
        ));
    }
    Ok(())
}

/// Forgets events that are gone for good.
pub fn purge(conn: &mut SqliteConnection) -> Result<(), ApiError> {
    diesel::delete(calendar_links::table.filter(diesel::dsl::not(diesel::dsl::exists(
        events::table.filter(events::id.eq(calendar_links::event_id)),
    ))))
    .execute(conn)?;
    Ok(())
}
