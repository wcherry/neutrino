use crate::shared::live_room::StateStore;
use crate::shared::DbPool;
use chrono::Utc;
use diesel::prelude::*;

use crate::schema::doc_yjs_state;

#[derive(Queryable, Insertable, AsChangeset)]
#[diesel(table_name = doc_yjs_state)]
struct YjsStateRow {
    file_id: String,
    state: Vec<u8>,
    updated_at: chrono::NaiveDateTime,
    content_version: Option<i32>,
}

pub struct CollabRepository {
    pool: DbPool,
}

impl CollabRepository {
    pub fn new(pool: DbPool) -> Self {
        CollabRepository { pool }
    }
}

impl StateStore for CollabRepository {
    fn load_state(&self, file_id: &str, content_version: i32) -> Option<Vec<u8>> {
        let mut conn = self.pool.get().ok()?;
        doc_yjs_state::table
            .find(file_id)
            .filter(doc_yjs_state::content_version.eq(content_version))
            .select(doc_yjs_state::state)
            .first::<Vec<u8>>(&mut conn)
            .ok()
    }

    fn save_state(
        &self,
        file_id: &str,
        state: Vec<u8>,
        content_version: i32,
    ) -> Result<(), String> {
        let mut conn = self.pool.get().map_err(|e| e.to_string())?;
        let row = YjsStateRow {
            file_id: file_id.to_string(),
            state,
            updated_at: Utc::now().naive_utc(),
            content_version: Some(content_version),
        };
        diesel::replace_into(doc_yjs_state::table)
            .values(&row)
            .execute(&mut conn)
            .map(|_| ())
            .map_err(|e| e.to_string())
    }
}
