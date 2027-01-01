use crate::calendar::connections::model::{
    ConnectionRecord, NewConnectionRecord, UpdateConnectionTokens, UpdateSyncCursor,
};
use crate::calendar::connections::two_way::links;
use crate::schema::calendar_connections;
use crate::shared::ApiError;
use chrono::NaiveDateTime;
use diesel::prelude::*;
use diesel::r2d2::{ConnectionManager, Pool};

pub type DbPool = Pool<ConnectionManager<SqliteConnection>>;

pub struct ConnectionsRepository {
    pool: DbPool,
}

impl ConnectionsRepository {
    pub fn new(pool: DbPool) -> Self {
        ConnectionsRepository { pool }
    }

    fn get_conn(
        &self,
    ) -> Result<diesel::r2d2::PooledConnection<ConnectionManager<SqliteConnection>>, ApiError> {
        self.pool.get().map_err(|e| {
            tracing::error!("DB pool error: {:?}", e);
            ApiError::internal("Database connection unavailable")
        })
    }

    pub fn upsert(&self, record: NewConnectionRecord) -> Result<ConnectionRecord, ApiError> {
        let mut conn = self.get_conn()?;

        // Delete existing connection for this user+provider if any (SQLite lacks UPSERT on unique index cleanly)
        diesel::delete(
            calendar_connections::table.filter(
                calendar_connections::user_id
                    .eq(&record.user_id)
                    .and(calendar_connections::provider.eq(&record.provider)),
            ),
        )
        .execute(&mut conn)
        .map_err(|e| {
            tracing::error!("DB delete old connection error: {:?}", e);
            ApiError::internal("Database error")
        })?;

        let id = record.id.clone();
        diesel::insert_into(calendar_connections::table)
            .values(&record)
            .execute(&mut conn)
            .map_err(|e| {
                tracing::error!("DB insert connection error: {:?}", e);
                ApiError::internal("Database error")
            })?;

        self.find_by_id_internal(&id, &mut conn)
    }

    pub fn find_by_user(&self, user_id: &str) -> Result<Vec<ConnectionRecord>, ApiError> {
        let mut conn = self.get_conn()?;
        calendar_connections::table
            .filter(calendar_connections::user_id.eq(user_id))
            .order(calendar_connections::created_at.asc())
            .select(ConnectionRecord::as_select())
            .load(&mut conn)
            .map_err(|e| {
                tracing::error!("DB list connections error: {:?}", e);
                ApiError::internal("Database error")
            })
    }

    /// Every user's connections, for the background sync.
    pub fn find_all(&self) -> Result<Vec<ConnectionRecord>, ApiError> {
        let mut conn = self.get_conn()?;
        calendar_connections::table
            .order(calendar_connections::created_at.asc())
            .select(ConnectionRecord::as_select())
            .load(&mut conn)
            .map_err(|e| {
                tracing::error!("DB list all connections error: {:?}", e);
                ApiError::internal("Database error")
            })
    }

    pub fn find_by_id(&self, id: &str, user_id: &str) -> Result<ConnectionRecord, ApiError> {
        let mut conn = self.get_conn()?;
        calendar_connections::table
            .filter(
                calendar_connections::id
                    .eq(id)
                    .and(calendar_connections::user_id.eq(user_id)),
            )
            .select(ConnectionRecord::as_select())
            .first(&mut conn)
            .map_err(|e| match e {
                diesel::result::Error::NotFound => ApiError::not_found("Connection not found"),
                _ => {
                    tracing::error!("DB get connection error: {:?}", e);
                    ApiError::internal("Database error")
                }
            })
    }

    #[allow(dead_code)]
    pub fn find_by_user_provider(
        &self,
        user_id: &str,
        provider: &str,
    ) -> Result<Option<ConnectionRecord>, ApiError> {
        let mut conn = self.get_conn()?;
        calendar_connections::table
            .filter(
                calendar_connections::user_id
                    .eq(user_id)
                    .and(calendar_connections::provider.eq(provider)),
            )
            .select(ConnectionRecord::as_select())
            .first(&mut conn)
            .optional()
            .map_err(|e| {
                tracing::error!("DB find connection by provider error: {:?}", e);
                ApiError::internal("Database error")
            })
    }

    pub fn update_tokens(
        &self,
        id: &str,
        access_token: String,
        refresh_token: Option<String>,
        expires_at: Option<NaiveDateTime>,
    ) -> Result<(), ApiError> {
        let mut conn = self.get_conn()?;
        let changes = UpdateConnectionTokens {
            access_token,
            refresh_token,
            expires_at,
            updated_at: chrono::Utc::now().naive_utc(),
        };
        diesel::update(calendar_connections::table.filter(calendar_connections::id.eq(id)))
            .set(&changes)
            .execute(&mut conn)
            .map_err(|e| {
                tracing::error!("DB update connection tokens error: {:?}", e);
                ApiError::internal("Database error")
            })?;
        Ok(())
    }

    pub fn update_sync_cursor(&self, id: &str, cursor: Option<String>) -> Result<(), ApiError> {
        let mut conn = self.get_conn()?;
        let changes = UpdateSyncCursor {
            sync_cursor: cursor,
            updated_at: chrono::Utc::now().naive_utc(),
        };
        diesel::update(calendar_connections::table.filter(calendar_connections::id.eq(id)))
            .set(&changes)
            .execute(&mut conn)
            .map_err(|e| {
                tracing::error!("DB update sync cursor error: {:?}", e);
                ApiError::internal("Database error")
            })?;
        Ok(())
    }

    /// Turns two-way sync on or off. Either way the next sync reads everything: a series is one
    /// event in one mode and many in the other, and a cursor belongs to the mode it came from.
    pub fn set_two_way(&self, conn: &ConnectionRecord, on: bool) -> Result<(), ApiError> {
        let mut db = self.get_conn()?;
        links::drop_account(&mut db, &conn.user_id, &conn.provider)?;
        diesel::update(calendar_connections::table.find(&conn.id))
            .set((
                calendar_connections::two_way.eq(on),
                calendar_connections::sync_cursor.eq(None::<String>),
                calendar_connections::pushed_at.eq(None::<NaiveDateTime>),
                calendar_connections::write_error.eq(None::<String>),
                calendar_connections::updated_at.eq(chrono::Utc::now().naive_utc()),
            ))
            .execute(&mut db)?;
        Ok(())
    }

    pub fn set_pushed_at(&self, id: &str, at: NaiveDateTime) -> Result<(), ApiError> {
        let mut db = self.get_conn()?;
        diesel::update(calendar_connections::table.find(id))
            .set(calendar_connections::pushed_at.eq(Some(at)))
            .execute(&mut db)?;
        Ok(())
    }

    pub fn set_write_error(&self, id: &str, error: Option<&str>) -> Result<(), ApiError> {
        let mut db = self.get_conn()?;
        diesel::update(calendar_connections::table.find(id))
            .set(calendar_connections::write_error.eq(error))
            .execute(&mut db)?;
        Ok(())
    }

    /// The two-way connections with an event that was changed since changes were last looked for.
    pub fn with_changes(&self) -> Result<Vec<ConnectionRecord>, ApiError> {
        #[derive(QueryableByName)]
        struct Id {
            #[diesel(sql_type = diesel::sql_types::Text)]
            id: String,
        }
        let mut db = self.get_conn()?;
        let ids: Vec<Id> = diesel::sql_query(
            "SELECT c.id FROM calendar_connections c
             WHERE c.two_way = 1 AND (c.pushed_at IS NULL OR EXISTS (
                 SELECT 1 FROM events e
                 WHERE e.user_id = c.user_id AND e.updated_at >= c.pushed_at
                   AND (e.calendar_id IN (SELECT k.id FROM calendars k
                                          WHERE k.user_id = c.user_id AND k.kind = 'connection'
                                            AND k.source = c.provider)
                        OR e.id IN (SELECT l.event_id FROM calendar_links l
                                    WHERE l.user_id = c.user_id AND l.provider = c.provider))))",
        )
        .load(&mut db)?;
        let ids: Vec<String> = ids.into_iter().map(|i| i.id).collect();
        Ok(calendar_connections::table
            .filter(calendar_connections::id.eq_any(ids))
            .select(ConnectionRecord::as_select())
            .load(&mut db)?)
    }

    pub fn delete(&self, id: &str, user_id: &str) -> Result<(), ApiError> {
        let mut conn = self.get_conn()?;
        let affected = diesel::delete(
            calendar_connections::table.filter(
                calendar_connections::id
                    .eq(id)
                    .and(calendar_connections::user_id.eq(user_id)),
            ),
        )
        .execute(&mut conn)
        .map_err(|e| {
            tracing::error!("DB delete connection error: {:?}", e);
            ApiError::internal("Database error")
        })?;
        if affected == 0 {
            return Err(ApiError::not_found("Connection not found"));
        }
        Ok(())
    }

    fn find_by_id_internal(
        &self,
        id: &str,
        conn: &mut diesel::r2d2::PooledConnection<ConnectionManager<SqliteConnection>>,
    ) -> Result<ConnectionRecord, ApiError> {
        calendar_connections::table
            .filter(calendar_connections::id.eq(id))
            .select(ConnectionRecord::as_select())
            .first(conn)
            .map_err(|e| {
                tracing::error!("DB query after connection insert error: {:?}", e);
                ApiError::internal("Database error")
            })
    }
}
