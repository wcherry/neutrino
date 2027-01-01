use crate::calendar::events::model::{EventRecord, NewEventRecord, UpdateEventRecord};
use crate::schema::events;
use crate::shared::ApiError;
use chrono::NaiveDateTime;
use diesel::prelude::*;
use diesel::r2d2::{ConnectionManager, Pool};

pub type DbPool = Pool<ConnectionManager<SqliteConnection>>;

pub struct EventsRepository {
    pool: DbPool,
}

impl EventsRepository {
    pub fn new(pool: DbPool) -> Self {
        EventsRepository { pool }
    }

    fn get_conn(
        &self,
    ) -> Result<diesel::r2d2::PooledConnection<ConnectionManager<SqliteConnection>>, ApiError> {
        self.pool.get().map_err(|e| {
            tracing::error!("DB pool error: {:?}", e);
            ApiError::internal("Database connection unavailable")
        })
    }

    /// Runs `f` in one transaction: everything it writes lands together or not at all.
    ///
    /// `BEGIN IMMEDIATE`, for the reason `AuthRepository::publish_public_key` gives: every body
    /// here reads before it writes (the default calendar, the series), and a deferred
    /// transaction upgrading to a write lock gets `SQLITE_BUSY` at once rather than waiting out
    /// `busy_timeout`. Two creates at once — an `.ics` import beside a Drive upload — were a 500.
    pub fn transaction<T>(
        &self,
        f: impl FnOnce(&mut SqliteConnection) -> Result<T, ApiError>,
    ) -> Result<T, ApiError> {
        let mut conn = self.get_conn()?;
        let conn: &mut SqliteConnection = &mut conn;
        conn.immediate_transaction(f)
    }

    pub fn read<T>(&self, f: impl FnOnce(&mut SqliteConnection) -> Result<T, ApiError>) -> Result<T, ApiError> {
        f(&mut *self.get_conn()?)
    }

    pub fn find_by_user(
        &self,
        user_id: &str,
        from: Option<NaiveDateTime>,
        to: Option<NaiveDateTime>,
    ) -> Result<Vec<EventRecord>, ApiError> {
        let mut conn = self.get_conn()?;
        let mut query = events::table
            .filter(events::user_id.eq(user_id))
            .filter(events::deleted_at.is_null())
            // Exceptions are read with their series (`find_exceptions_of`), never on their own
            // dates: a client that can't apply one would show it as a separate event.
            .filter(events::recurring_event_id.is_null())
            .into_boxed();
        if let Some(f) = from {
            // Events that end at or after the range start, OR are recurring masters
            // (recurring masters have their start in the past but generate future occurrences)
            query = query.filter(
                events::end_time
                    .ge(f)
                    .or(events::recurrence_rule.is_not_null()),
            );
        }
        if let Some(t) = to {
            // Events that start at or before the range end
            query = query.filter(events::start_time.le(t));
        }
        query
            .order(events::start_time.asc())
            .select(EventRecord::as_select())
            .load(&mut conn)
            .map_err(|e| {
                tracing::error!("DB list events error: {:?}", e);
                ApiError::internal("Database error")
            })
    }

    /// The live exceptions, cancelled ones included, of the series `series_ids`.
    pub fn find_exceptions_of(&self, series_ids: &[String]) -> Result<Vec<EventRecord>, ApiError> {
        if series_ids.is_empty() {
            return Ok(vec![]);
        }
        let mut conn = self.get_conn()?;
        events::table
            .filter(events::recurring_event_id.eq_any(series_ids))
            .filter(events::deleted_at.is_null())
            .order(events::original_start_time.asc())
            .select(EventRecord::as_select())
            .load(&mut conn)
            .map_err(|e| {
                tracing::error!("DB list exceptions error: {:?}", e);
                ApiError::internal("Database error")
            })
    }

    pub fn find_by_id(&self, id: &str, user_id: &str) -> Result<EventRecord, ApiError> {
        let mut conn = self.get_conn()?;
        events::table
            .filter(events::id.eq(id).and(events::user_id.eq(user_id)))
            .filter(events::deleted_at.is_null())
            .select(EventRecord::as_select())
            .first(&mut conn)
            .map_err(|e| match e {
                diesel::result::Error::NotFound => ApiError::not_found("Event not found"),
                _ => {
                    tracing::error!("DB get event error: {:?}", e);
                    ApiError::internal("Database error")
                }
            })
    }

    /// Soft-deletes: the row stays, with `deleted_at` set and `updated_at` bumped, so the changes
    /// feed reports the deletion. Deleting an event that is already deleted is a 404, as before.
    /// The service deletes through `series`, which takes a series' exceptions with it; this is
    /// for tests that need a deletion at a given time.
    #[cfg(test)]
    pub fn delete(&self, id: &str, user_id: &str, now: NaiveDateTime) -> Result<(), ApiError> {
        let mut conn = self.get_conn()?;
        let affected = diesel::update(
            events::table
                .filter(events::id.eq(id).and(events::user_id.eq(user_id)))
                .filter(events::deleted_at.is_null()),
        )
        .set((events::deleted_at.eq(Some(now)), events::updated_at.eq(now)))
        .execute(&mut conn)
        .map_err(|e| {
            tracing::error!("DB delete event error: {:?}", e);
            ApiError::internal("Database error")
        })?;
        if affected == 0 {
            return Err(ApiError::not_found("Event not found"));
        }
        Ok(())
    }

    /// The calendar `provider`'s synced events land in, made on the first sync.
    pub fn provider_calendar_id(&self, user_id: &str, provider: &str) -> Result<String, ApiError> {
        let now = chrono::Utc::now().naive_utc();
        self.transaction(|conn| {
            Ok(
                crate::calendar::calendars::store::provider_calendar(conn, user_id, provider, now)?
                    .id,
            )
        })
    }

    /// Insert-or-update an event coming from an external sync source.
    /// Lookup key is (user_id, source, external_id). If found, updates mutable fields;
    /// otherwise inserts a new row. Returns the row's id, which a series' exceptions point at.
    pub fn upsert_from_sync(
        &self,
        user_id: &str,
        source: &str,
        record: NewEventRecord,
    ) -> Result<String, ApiError> {
        let mut conn = self.get_conn()?;

        let existing: Option<(String, Option<String>)> = events::table
            .filter(
                events::user_id
                    .eq(user_id)
                    .and(events::source.eq(source))
                    .and(events::external_id.eq(&record.external_id)),
            )
            .select((events::id, events::calendar_id))
            .first::<(String, Option<String>)>(&mut conn)
            .optional()
            .map_err(|e| {
                tracing::error!("DB upsert_from_sync lookup error: {:?}", e);
                ApiError::internal("Database error")
            })?;

        if let Some((existing, calendar_id)) = existing {
            let changes = UpdateEventRecord {
                title: Some(record.title),
                description: Some(record.description),
                start_time: Some(record.start_time),
                end_time: Some(record.end_time),
                all_day: Some(record.all_day),
                location: Some(record.location),
                recurrence_rule: Some(record.recurrence_rule),
                updated_at: record.updated_at,
                timezone: Some(record.timezone),
                availability: Some(record.availability),
                // The provider says the event exists, so a soft-deleted copy comes back, as a
                // hard-deleted one used to be inserted again.
                deleted_at: Some(None),
                // Into the provider's calendar only if it is in none; one the user moved it to
                // stays.
                calendar_id: calendar_id.is_none().then_some(record.calendar_id),
                // An occurrence the provider deleted and then restored, or the reverse.
                cancelled: Some(record.cancelled),
                recurring_event_id: Some(record.recurring_event_id),
                original_start_time: Some(record.original_start_time),
                ..Default::default()
            };
            diesel::update(events::table.filter(events::id.eq(&existing)))
                .set(&changes)
                .execute(&mut conn)
                .map_err(|e| {
                    tracing::error!("DB upsert_from_sync update error: {:?}", e);
                    ApiError::internal("Database error")
                })?;
            Ok(existing)
        } else {
            diesel::insert_into(events::table)
                .values(&record)
                .execute(&mut conn)
                .map_err(|e| {
                    tracing::error!("DB upsert_from_sync insert error: {:?}", e);
                    ApiError::internal("Database error")
                })?;
            Ok(record.id)
        }
    }

    /// Soft-deletes an externally-sourced event by its external ID, when the provider reports it
    /// gone, so the deletion reaches clients through the changes feed.
    pub fn delete_by_external(
        &self,
        user_id: &str,
        source: &str,
        external_id: &str,
    ) -> Result<(), ApiError> {
        let mut conn = self.get_conn()?;
        let now = chrono::Utc::now().naive_utc();
        diesel::update(
            events::table
                .filter(
                    events::user_id
                        .eq(user_id)
                        .and(events::source.eq(source))
                        .and(events::external_id.eq(external_id)),
                )
                .filter(events::deleted_at.is_null()),
        )
        .set((events::deleted_at.eq(Some(now)), events::updated_at.eq(now)))
        .execute(&mut conn)
        .map_err(|e| {
            tracing::error!("DB delete_by_external error: {:?}", e);
            ApiError::internal("Database error")
        })?;
        Ok(())
    }

    /// Soft-deletes the events a complete sync should have returned and didn't, given the ids it
    /// did return (`present`). Returns how many went.
    ///
    /// Only rows a sync has touched since `connected_at` are considered. Every sync touches every
    /// row it returns, so that leaves out what an account the user has since disconnected put here.
    /// Rows the sync may not have been asked for are left alone too: anything outside `window`, and
    /// a series from before it whose rule comes to an end.
    pub fn delete_missing_from_sync(
        &self,
        user_id: &str,
        source: &str,
        connected_at: NaiveDateTime,
        window: (NaiveDateTime, NaiveDateTime),
        present: &std::collections::HashSet<String>,
    ) -> Result<usize, ApiError> {
        // A day in from each end, so a time zone can't put an event on the wrong side.
        let (from, until) = (
            window.0 + chrono::Duration::days(1),
            window.1 - chrono::Duration::days(1),
        );
        let now = chrono::Utc::now().naive_utc();
        self.transaction(|conn| {
            let rows = events::table
                .filter(events::user_id.eq(user_id).and(events::source.eq(source)))
                .filter(events::deleted_at.is_null())
                .filter(events::updated_at.ge(connected_at))
                .select(EventRecord::as_select())
                .load(conn)?;
            let gone: Vec<String> = rows
                .into_iter()
                .filter(|e| e.external_id.as_ref().is_some_and(|id| !present.contains(id)))
                .filter(|e| {
                    let endless = e
                        .recurrence_rule
                        .as_ref()
                        .is_some_and(|r| !r.contains("UNTIL=") && !r.contains("COUNT="));
                    e.start_time < until && (endless || e.end_time > from)
                })
                .map(|e| e.id)
                .collect();
            for ids in gone.chunks(500) {
                diesel::update(events::table.filter(events::id.eq_any(ids)))
                    .set((events::deleted_at.eq(Some(now)), events::updated_at.eq(now)))
                    .execute(conn)?;
            }
            Ok(gone.len())
        })
    }

    /// Every row of `user_id`'s, live or deleted, changed at or after `since`, oldest first. At or
    /// after rather than after: timestamps are to the second, and an edit in the same second as
    /// the last read must not be missed. Clients apply changes idempotently.
    pub fn find_changed_since(
        &self,
        user_id: &str,
        since: NaiveDateTime,
    ) -> Result<Vec<EventRecord>, ApiError> {
        let mut conn = self.get_conn()?;
        events::table
            .filter(events::user_id.eq(user_id))
            .filter(events::updated_at.ge(since))
            .order(events::updated_at.asc())
            .select(EventRecord::as_select())
            .load(&mut conn)
            .map_err(|e| {
                tracing::error!("DB changed events error: {:?}", e);
                ApiError::internal("Database error")
            })
    }

    /// Removes rows deleted before `cutoff` for good. Returns how many went.
    pub fn purge_deleted_before(&self, cutoff: NaiveDateTime) -> Result<usize, ApiError> {
        let mut conn = self.get_conn()?;
        // Their guests were told long ago.
        diesel::sql_query(
            "DELETE FROM event_invitations WHERE event_id IN (SELECT id FROM events WHERE deleted_at < ?)",
        )
        .bind::<diesel::sql_types::Timestamp, _>(cutoff)
        .execute(&mut conn)?;
        let purged = diesel::delete(events::table.filter(events::deleted_at.lt(cutoff)))
            .execute(&mut conn)
            .map_err(|e| {
                tracing::error!("DB purge deleted events error: {:?}", e);
                ApiError::internal("Database error")
            })?;
        crate::calendar::connections::two_way::links::purge(&mut conn)?;
        Ok(purged)
    }
}
