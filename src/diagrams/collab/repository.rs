use crate::schema::diagram_yjs_state;
use crate::shared::live_room::StateStore;
use crate::shared::DbPool;
use chrono::Utc;
use diesel::prelude::*;

#[derive(Queryable, Insertable, AsChangeset)]
#[diesel(table_name = diagram_yjs_state)]
struct DiagramYjsStateRow {
    file_id: String,
    state: Vec<u8>,
    updated_at: chrono::NaiveDateTime,
    content_version: Option<i32>,
}

pub struct DiagramCollabRepository {
    pool: DbPool,
}

impl DiagramCollabRepository {
    pub fn new(pool: DbPool) -> Self {
        DiagramCollabRepository { pool }
    }
}

impl StateStore for DiagramCollabRepository {
    fn load_state(&self, file_id: &str, content_version: i32) -> Option<Vec<u8>> {
        let mut conn = self.pool.get().ok()?;
        diagram_yjs_state::table
            .find(file_id)
            .filter(diagram_yjs_state::content_version.eq(content_version))
            .select(diagram_yjs_state::state)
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
        let row = DiagramYjsStateRow {
            file_id: file_id.to_string(),
            state,
            updated_at: Utc::now().naive_utc(),
            content_version: Some(content_version),
        };
        diesel::replace_into(diagram_yjs_state::table)
            .values(&row)
            .execute(&mut conn)
            .map(|_| ())
            .map_err(|e| e.to_string())
    }
}
