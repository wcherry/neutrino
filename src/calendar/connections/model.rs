use chrono::NaiveDateTime;
use diesel::prelude::*;

#[derive(Debug, Clone, Queryable, Selectable)]
#[diesel(table_name = crate::schema::calendar_connections)]
#[diesel(check_for_backend(diesel::sqlite::Sqlite))]
#[allow(dead_code)]
pub struct ConnectionRecord {
    pub id: String,
    pub user_id: String,
    pub provider: String,
    pub access_token: String,
    pub refresh_token: Option<String>,
    pub expires_at: Option<NaiveDateTime>,
    pub sync_cursor: Option<String>,
    pub created_at: NaiveDateTime,
    pub updated_at: NaiveDateTime,
    pub email: Option<String>,
    pub caldav_url: Option<String>,
    /// Changes made here go back to the provider.
    pub two_way: bool,
    /// The sign-in allows changing events, not only reading them.
    pub can_write: bool,
    /// When changes to send were last looked for.
    pub pushed_at: Option<NaiveDateTime>,
    /// The last change the provider wouldn't take.
    pub write_error: Option<String>,
}

#[derive(Debug, Insertable)]
#[diesel(table_name = crate::schema::calendar_connections)]
pub struct NewConnectionRecord {
    pub id: String,
    pub user_id: String,
    pub provider: String,
    pub access_token: String,
    pub refresh_token: Option<String>,
    pub expires_at: Option<NaiveDateTime>,
    pub sync_cursor: Option<String>,
    pub created_at: NaiveDateTime,
    pub updated_at: NaiveDateTime,
    pub email: Option<String>,
    pub caldav_url: Option<String>,
    pub two_way: bool,
    pub can_write: bool,
}

#[derive(Debug, AsChangeset)]
#[diesel(table_name = crate::schema::calendar_connections)]
pub struct UpdateConnectionTokens {
    pub access_token: String,
    pub refresh_token: Option<String>,
    pub expires_at: Option<NaiveDateTime>,
    pub updated_at: NaiveDateTime,
}

#[derive(Debug, AsChangeset)]
#[diesel(table_name = crate::schema::calendar_connections)]
pub struct UpdateSyncCursor {
    pub sync_cursor: Option<String>,
    pub updated_at: NaiveDateTime,
}
