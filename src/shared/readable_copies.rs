//! Erasing the readable copies of documents and diagrams that live editing used to keep.
//!
//! Live editing now goes through the encrypted relay, and migration `00169` drops the tables. That
//! alone would leave the text in the database file's unused pages, so before it runs the rows are
//! deleted with their pages overwritten, and after it the file is rebuilt.

use crate::shared::DbPool;
use diesel::prelude::*;
use diesel::sql_types::{BigInt, Text};
use diesel::sqlite::SqliteConnection;

const TABLES: [&str; 2] = ["doc_yjs_state", "diagram_yjs_state"];

#[derive(QueryableByName)]
struct Count {
    #[diesel(sql_type = BigInt)]
    n: i64,
}

#[derive(QueryableByName)]
struct FileId {
    #[diesel(sql_type = Text)]
    file_id: String,
}

/// Delete every readable copy. Says whether there were tables to clear, so that the caller
/// follows up with [`vacuum`]. Never fails the boot: the migration drops the tables regardless.
pub fn erase(pool: &DbPool) -> bool {
    let mut conn = match pool.get() {
        Ok(c) => c,
        Err(e) => {
            tracing::error!("readable live copies: could not get db connection: {e}");
            return false;
        }
    };
    match erase_with(&mut conn) {
        Ok(found) => found,
        Err(e) => {
            tracing::error!("readable live copies: could not erase them: {e}");
            true
        }
    }
}

fn erase_with(conn: &mut SqliteConnection) -> QueryResult<bool> {
    let mut found = false;
    for table in TABLES {
        let there = diesel::sql_query("SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'table' AND name = ?")
            .bind::<Text, _>(table)
            .get_result::<Count>(conn)?;
        if there.n == 0 {
            continue;
        }
        found = true;
        report_unsaved(conn, table);
        diesel::sql_query("PRAGMA secure_delete = ON").execute(conn)?;
        let erased = diesel::sql_query(format!("DELETE FROM {table}")).execute(conn);
        diesel::sql_query("PRAGMA secure_delete = OFF").execute(conn)?;
        tracing::info!(table, rows = erased?, "readable live copies: erased");
    }
    Ok(found)
}

/// Name the files whose copy was written after their last save, and so may hold an edit the file
/// doesn't. The server can't compare the two, since the file is encrypted.
fn report_unsaved(conn: &mut SqliteConnection, table: &str) {
    let newer = diesel::sql_query(format!(
        "SELECT s.file_id FROM {table} s JOIN files f ON f.id = s.file_id \
         WHERE s.content_version = f.content_version AND s.updated_at > f.updated_at"
    ))
    .load::<FileId>(conn);
    match newer {
        Ok(rows) if rows.is_empty() => {}
        Ok(rows) => {
            let ids: Vec<String> = rows.into_iter().map(|r| r.file_id).collect();
            tracing::warn!(table, count = ids.len(), files = %ids.join(","), "readable live copies: written after the file's last save");
        }
        // A database from before 00167 has no version to go by.
        Err(e) => tracing::warn!(table, "readable live copies: could not compare with the files: {e}"),
    }
}

/// Rebuild the database file, which drops what deleted rows left in it and gives the space back.
///
/// It can't run in a transaction, so it can't be part of a migration.
pub fn vacuum(pool: &DbPool) {
    let mut conn = match pool.get() {
        Ok(c) => c,
        Err(e) => {
            tracing::error!("could not get db connection to vacuum: {e}");
            return;
        }
    };
    let rebuilt = diesel::sql_query("VACUUM")
        .execute(&mut conn)
        // The write-ahead log still has the old pages until it is emptied.
        .and_then(|_| diesel::sql_query("PRAGMA wal_checkpoint(TRUNCATE)").execute(&mut conn));
    match rebuilt {
        Ok(_) => tracing::info!("vacuumed the database"),
        Err(e) => tracing::error!("vacuum failed, so the database file may still hold deleted data; run VACUUM by hand: {e}"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use diesel::connection::SimpleConnection;
    use diesel::r2d2::{ConnectionManager, Pool};
    use diesel_migrations::MigrationHarness;

    #[test]
    fn nothing_readable_is_left_in_the_database_file() {
        let dir = std::env::temp_dir().join(format!("neutrino-erase-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("n.db");
        let pool: DbPool = Pool::builder()
            .max_size(1)
            .build(ConnectionManager::<SqliteConnection>::new(path.to_str().unwrap()))
            .unwrap();
        let on_disk = || {
            std::fs::read_dir(&dir)
                .unwrap()
                .flat_map(|f| std::fs::read(f.unwrap().path()).unwrap())
                .collect::<Vec<u8>>()
        };
        let holds = |text: &str| on_disk().windows(text.len()).any(|w| w == text.as_bytes());
        {
            let mut conn = pool.get().unwrap();
            conn.batch_execute("PRAGMA journal_mode = WAL").unwrap();
            conn.run_pending_migrations(crate::MIGRATIONS).unwrap();
            // Back to before the tables were dropped, whatever migrations have followed.
            while !conn.revert_last_migration(crate::MIGRATIONS).unwrap().to_string().starts_with("00169") {}
            conn.batch_execute(
                "INSERT INTO doc_yjs_state (file_id, state) VALUES ('old', 'EARLIER-TEXT');
                 DELETE FROM doc_yjs_state;
                 INSERT INTO doc_yjs_state (file_id, state) VALUES ('d', 'SECRET-TEXT');
                 INSERT INTO diagram_yjs_state (file_id, state) VALUES ('g', 'SECRET-SHAPE');",
            )
            .unwrap();
        }
        assert!(holds("SECRET-TEXT") && holds("SECRET-SHAPE"));

        assert!(erase(&pool));
        pool.get().unwrap().run_pending_migrations(crate::MIGRATIONS).unwrap();
        vacuum(&pool);
        for text in ["SECRET-TEXT", "SECRET-SHAPE", "EARLIER-TEXT"] {
            assert!(!holds(text), "{text}");
        }
        assert!(!erase(&pool), "once is enough");
        std::fs::remove_dir_all(&dir).unwrap();
    }
}
