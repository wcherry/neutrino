use crate::drive::private_store::PrivateStore;
use crate::schema::photo_people;
use crate::shared::ApiError;
use chrono::Utc;
use diesel::prelude::*;
use diesel::r2d2::{ConnectionManager, Pool, PooledConnection};
use std::sync::Arc;

pub type DbPool = Pool<ConnectionManager<SqliteConnection>>;

#[derive(Debug, Clone, PartialEq, Queryable, Selectable, Insertable, AsChangeset)]
#[diesel(table_name = photo_people)]
#[diesel(check_for_backend(diesel::sqlite::Sqlite))]
pub struct PeopleRecord {
    pub user_id: String,
    pub version: i32,
    pub size_bytes: i64,
    pub wrapped_key: String,
    pub key_version: i32,
    pub updated_at: String,
}

#[derive(Debug, PartialEq)]
pub enum Saved {
    Stored { version: i32 },
    /// Something else was saved since the version the caller started from.
    Conflict,
}

pub struct PeopleService {
    pool: DbPool,
    store: Arc<PrivateStore>,
}

/// Each version is its own file, so a reader that has just read the row for version 4 cannot be
/// handed version 5's bytes with version 4's key.
fn path(user_id: &str, version: i32) -> String {
    format!("photo-people/{user_id}/{version}")
}

impl PeopleService {
    pub fn new(pool: DbPool, store: Arc<PrivateStore>) -> Self {
        Self { pool, store }
    }

    fn conn(&self) -> Result<PooledConnection<ConnectionManager<SqliteConnection>>, ApiError> {
        self.pool.get().map_err(|_| ApiError::internal("DB connection unavailable"))
    }

    pub fn find(&self, user_id: &str) -> Result<Option<PeopleRecord>, ApiError> {
        photo_people::table
            .find(user_id)
            .select(PeopleRecord::as_select())
            .first(&mut self.conn()?)
            .optional()
            .map_err(db_error)
    }

    pub fn read(&self, record: &PeopleRecord) -> Result<Vec<u8>, ApiError> {
        self.store.read_bytes(&path(&record.user_id, record.version))
    }

    /// Stores `sealed` as the version after `base` (0 for the first), unless the stored one is no
    /// longer `base`.
    pub fn save(
        &self,
        user_id: &str,
        base: i32,
        wrapped_key: &str,
        key_version: i32,
        sealed: &[u8],
    ) -> Result<Saved, ApiError> {
        if sealed.is_empty() || wrapped_key.is_empty() || base < 0 {
            return Err(ApiError::bad_request("Nothing to save"));
        }
        let record = PeopleRecord {
            user_id: user_id.to_string(),
            version: base + 1,
            size_bytes: sealed.len() as i64,
            wrapped_key: wrapped_key.to_string(),
            key_version,
            updated_at: Utc::now().to_rfc3339(),
        };
        // Immediate, so of two devices saving over the same version the second waits and then sees
        // the first one's. The bytes go in before the row that points at them is committed.
        let stored = self
            .conn()?
            .immediate_transaction(|conn| {
                let current: Option<i32> = photo_people::table
                    .find(user_id)
                    .select(photo_people::version)
                    .first(conn)
                    .optional()?;
                if current.unwrap_or(0) != base {
                    return Ok(false);
                }
                self.store
                    .write_bytes(&path(user_id, record.version), sealed)
                    .map_err(|_| diesel::result::Error::RollbackTransaction)?;
                diesel::replace_into(photo_people::table).values(&record).execute(conn)?;
                Ok(true)
            })
            .map_err(db_error)?;
        if !stored {
            return Ok(Saved::Conflict);
        }
        // The one just replaced stays for a reader part-way through; the one before it goes.
        if base > 1 {
            let _ = self.store.delete(&path(user_id, base - 1));
        }
        Ok(Saved::Stored { version: record.version })
    }
}

fn db_error(e: diesel::result::Error) -> ApiError {
    tracing::error!("photo people: {:?}", e);
    ApiError::internal("Could not read or save the people in your photos")
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::search::repository::{insert_test_user, test_file_pool, TestDbFile};

    struct World {
        service: Arc<PeopleService>,
        dir: std::path::PathBuf,
        _db: TestDbFile,
    }

    impl Drop for World {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.dir);
        }
    }

    fn world() -> World {
        let dir = std::env::temp_dir().join(format!("neutrino-people-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let (pool, db) = test_file_pool("people");
        insert_test_user(&pool, "u1");
        insert_test_user(&pool, "u2");
        let store = Arc::new(PrivateStore::new(&dir).unwrap());
        World { service: Arc::new(PeopleService::new(pool, store)), dir, _db: db }
    }

    fn read(w: &World, user: &str) -> Vec<u8> {
        w.service.read(&w.service.find(user).unwrap().unwrap()).unwrap()
    }

    #[test]
    fn a_document_comes_back_as_it_was_saved_with_the_key_it_was_sealed_with() {
        let w = world();
        assert_eq!(w.service.find("u1").unwrap(), None);
        assert_eq!(w.service.save("u1", 0, "k1", 2, b"one").unwrap(), Saved::Stored { version: 1 });
        let row = w.service.find("u1").unwrap().unwrap();
        assert_eq!((row.wrapped_key.as_str(), row.key_version, row.size_bytes), ("k1", 2, 3));
        assert_eq!(read(&w, "u1"), b"one");
        assert_eq!(w.service.find("u2").unwrap(), None);
    }

    #[test]
    fn a_save_over_a_version_that_is_no_longer_there_changes_nothing() {
        let w = world();
        w.service.save("u1", 0, "k1", 1, b"one").unwrap();
        w.service.save("u1", 1, "k2", 1, b"two").unwrap();
        for stale in [0, 1, 7] {
            assert_eq!(w.service.save("u1", stale, "k3", 1, b"stale").unwrap(), Saved::Conflict);
        }
        assert_eq!(read(&w, "u1"), b"two");
        assert_eq!(w.service.find("u1").unwrap().unwrap().wrapped_key, "k2");
    }

    #[test]
    fn of_two_devices_saving_at_once_one_is_told_to_try_again() {
        let w = world();
        w.service.save("u1", 0, "k", 1, b"start").unwrap();
        let saves: Vec<_> = (0..6u8)
            .map(|n| {
                let service = w.service.clone();
                std::thread::spawn(move || service.save("u1", 1, &format!("k{n}"), 1, &[n]).unwrap())
            })
            .collect();
        let stored = saves.into_iter().map(|t| t.join().unwrap()).filter(|s| *s != Saved::Conflict).count();
        assert_eq!(stored, 1);
        // The bytes are the winner's, not the last one's to arrive.
        let row = w.service.find("u1").unwrap().unwrap();
        assert_eq!(row.wrapped_key, format!("k{}", read(&w, "u1")[0]));
    }

    #[test]
    fn old_versions_are_not_kept() {
        let w = world();
        for base in 0..5 {
            w.service.save("u1", base, "k", 1, b"x").unwrap();
        }
        let kept = std::fs::read_dir(w.dir.join(".Private/photo-people/u1")).unwrap().count();
        assert_eq!(kept, 2);
    }

    #[test]
    fn nothing_is_not_saved_over_something() {
        let w = world();
        assert_eq!(w.service.save("u1", 0, "k", 1, b"").unwrap_err().status, 400);
        assert_eq!(w.service.save("u1", 0, "", 1, b"x").unwrap_err().status, 400);
    }
}

#[cfg(test)]
mod server_copy_tests {
    use diesel::connection::SimpleConnection;
    use diesel::prelude::*;
    use diesel_migrations::MigrationHarness;

    #[derive(diesel::QueryableByName)]
    struct Count {
        #[diesel(sql_type = diesel::sql_types::BigInt)]
        n: i64,
    }

    fn count(conn: &mut SqliteConnection, from: &str) -> i64 {
        diesel::sql_query(format!("SELECT COUNT(*) AS n FROM {from}")).get_result::<Count>(conn).expect(from).n
    }

    /// The server's copy of who is in the photos goes, with the albums named after them. The photos,
    /// the sealed copy and albums people made themselves stay.
    #[test]
    fn deleting_it_leaves_everything_else() {
        let mut conn = SqliteConnection::establish(":memory:").unwrap();
        conn.run_pending_migrations(crate::MIGRATIONS).unwrap();
        // Back to before it, with something in every table.
        conn.batch_execute(include_str!(
            "../../../migrations/00173_photos__2026-12-30-000003_drop_server_faces/down.sql"
        ))
        .unwrap();
        conn.batch_execute(
            "INSERT INTO users (id, email, name, password_hash, created_at, role, totp_enabled)
                 VALUES ('u', 'u@example.com', 'U', 'x', '2026-01-01 00:00:00', 'user', 0);
             INSERT INTO photos (id, user_id, file_id, is_starred, is_archived, created_at, updated_at)
                 VALUES ('p', 'u', 'f', 0, 0, '2026-01-01 00:00:00', '2026-01-01 00:00:00');
             INSERT INTO persons (id, user_id, name) VALUES ('ann', 'u', 'Ann');
             INSERT INTO faces (id, photo_id, bounding_box, person_id) VALUES ('face', 'p', '{}', 'ann');
             INSERT INTO face_suggestions (id, face_id, person_id, confidence) VALUES ('s', 'face', 'ann', 0.5);
             INSERT INTO training_signals (id, user_id, face_id, person_id, action) VALUES ('t', 'u', 'face', 'ann', 'accepted');
             INSERT INTO user_recognition_thresholds (user_id) VALUES ('u');
             INSERT INTO photo_people (user_id, version, size_bytes, wrapped_key, key_version, updated_at)
                 VALUES ('u', 1, 1, 'k', 1, '2026-01-01');
             INSERT INTO albums (id, user_id, title, is_auto, person_id) VALUES ('auto', 'u', 'Photos of Ann', 1, 'ann');
             INSERT INTO albums (id, user_id, title) VALUES ('mine', 'u', 'Trip');
             INSERT INTO album_photos (album_id, photo_id, added_at)
                 VALUES ('auto', 'p', '2026-01-01 00:00:00'), ('mine', 'p', '2026-01-01 00:00:00');",
        )
        .unwrap();

        conn.batch_execute(include_str!(
            "../../../migrations/00173_photos__2026-12-30-000003_drop_server_faces/up.sql"
        ))
        .unwrap();

        let gone = "sqlite_master WHERE name IN ('persons', 'faces', 'face_suggestions', \
                    'training_signals', 'user_recognition_thresholds')";
        assert_eq!(count(&mut conn, gone), 0);
        assert_eq!(count(&mut conn, "albums"), 1);
        assert_eq!(count(&mut conn, "albums WHERE id = 'mine'"), 1);
        assert_eq!(count(&mut conn, "album_photos"), 1);
        assert_eq!(count(&mut conn, "photos"), 1);
        assert_eq!(count(&mut conn, "photo_people"), 1);
    }
}
