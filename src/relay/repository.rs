//! The relay's log: encrypted updates, numbered per file.
//!
//! Every value stored here is ciphertext the server cannot read. The only things it knows are
//! the order updates arrived in (their `seq`), who sent each, and how far clients have folded the
//! log into a snapshot.
//!
//! A log belongs to one **epoch**: the file version whose content its updates build on. Every call
//! names the caller's epoch, so an update made to a copy that has since been replaced can neither
//! be stored in the new copy's log nor delete anything from it.

use chrono::Utc;
use diesel::prelude::*;

use crate::schema::{files, relay_heads, relay_updates};
use crate::shared::DbPool;

/// One stored update, as sent back to a client catching up.
#[derive(Debug, Clone, PartialEq, Eq, Queryable)]
pub struct StoredUpdate {
    pub seq: i64,
    pub sender_id: String,
    pub ciphertext: Vec<u8>,
}

/// What a client catching up from `since` gets.
#[derive(Debug, PartialEq, Eq)]
pub enum Catchup {
    /// Every update after `since`, in order, and the newest number handed out.
    Updates {
        updates: Vec<StoredUpdate>,
        head: i64,
    },
    /// Some updates after `since` have been compacted away: the client's snapshot is older than
    /// the log, and it must reload the snapshot before it can catch up.
    Gap { compacted_through: i64, head: i64 },
    /// The log has moved on to this later epoch: the client's copy has been replaced.
    Superseded { epoch: i64 },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Started {
    /// The log was emptied and now belongs to the epoch asked for.
    New,
    /// It already belongs to that epoch or a later one.
    Already,
    /// The file has not reached that version, so no copy of it can have started there.
    NotYet,
}

/// `(last_seq, compacted_through, epoch)`, zeros for a file nobody has written to.
fn head_row(conn: &mut SqliteConnection, file_id: &str) -> QueryResult<(i64, i64, i64)> {
    relay_heads::table
        .find(file_id)
        .select((
            relay_heads::last_seq,
            relay_heads::compacted_through,
            relay_heads::epoch,
        ))
        .first(conn)
        .optional()
        .map(|h| h.unwrap_or((0, 0, 0)))
}

#[derive(Insertable)]
#[diesel(table_name = relay_updates)]
struct NewUpdate<'a> {
    file_id: &'a str,
    seq: i64,
    sender_id: &'a str,
    ciphertext: &'a [u8],
    created_at: chrono::NaiveDateTime,
}

pub struct RelayRepository {
    pool: DbPool,
}

impl RelayRepository {
    pub fn new(pool: DbPool) -> Self {
        RelayRepository { pool }
    }

    /// Move a file's log to `epoch`, dropping the updates of an earlier one: they refer to content
    /// the file no longer has. Never moves back.
    pub fn start_epoch(&self, file_id: &str, epoch: i64) -> Result<Started, String> {
        let mut conn = self.pool.get().map_err(|e| e.to_string())?;
        conn.immediate_transaction::<Started, diesel::result::Error, _>(|conn| {
            if epoch <= head_row(conn, file_id)?.2 {
                return Ok(Started::Already);
            }
            let version: Option<i32> = files::table
                .find(file_id)
                .select(files::content_version)
                .first(conn)
                .optional()?;
            // Otherwise one wrong number would shut every correct client out for good.
            if version.is_none_or(|v| epoch > i64::from(v)) {
                return Ok(Started::NotYet);
            }
            diesel::delete(relay_updates::table.filter(relay_updates::file_id.eq(file_id)))
                .execute(conn)?;
            diesel::replace_into(relay_heads::table)
                .values((
                    relay_heads::file_id.eq(file_id),
                    relay_heads::last_seq.eq(0),
                    relay_heads::compacted_through.eq(0),
                    relay_heads::epoch.eq(epoch),
                ))
                .execute(conn)?;
            Ok(Started::New)
        })
        .map_err(|e| e.to_string())
    }

    /// Store an update and return the number it was given, or `None` if the log is not on `epoch`.
    /// Numbering happens inside an immediate transaction, so two writers on one file can never be
    /// handed the same `seq`.
    pub fn append(
        &self,
        file_id: &str,
        epoch: i64,
        sender_id: &str,
        ciphertext: &[u8],
    ) -> Result<Option<i64>, String> {
        let mut conn = self.pool.get().map_err(|e| e.to_string())?;
        conn.immediate_transaction::<Option<i64>, diesel::result::Error, _>(|conn| {
            let (last_seq, _, current) = head_row(conn, file_id)?;
            if current != epoch {
                return Ok(None);
            }
            let seq = last_seq + 1;
            diesel::insert_into(relay_heads::table)
                .values((
                    relay_heads::file_id.eq(file_id),
                    relay_heads::last_seq.eq(seq),
                ))
                .on_conflict(relay_heads::file_id)
                .do_update()
                .set(relay_heads::last_seq.eq(seq))
                .execute(conn)?;
            diesel::insert_into(relay_updates::table)
                .values(NewUpdate {
                    file_id,
                    seq,
                    sender_id,
                    ciphertext,
                    created_at: Utc::now().naive_utc(),
                })
                .execute(conn)?;
            Ok(Some(seq))
        })
        .map_err(|e| e.to_string())
    }

    /// `(last_seq, compacted_through)`, or zeros for a file nobody has written to.
    pub fn head(&self, file_id: &str) -> Result<(i64, i64), String> {
        let mut conn = self.pool.get().map_err(|e| e.to_string())?;
        head_row(&mut conn, file_id)
            .map(|(last_seq, compacted, _)| (last_seq, compacted))
            .map_err(|e| e.to_string())
    }

    /// Everything after `since`, or a [`Catchup::Gap`] when part of it is gone.
    ///
    /// The head and the updates are read in one transaction: a compaction landing between two
    /// separate reads could delete updates the head said were still there, and the client would
    /// be sent a `Sync` with a hole in it instead of a `Gap`.
    pub fn since(&self, file_id: &str, epoch: i64, since: i64) -> Result<Catchup, String> {
        let mut conn = self.pool.get().map_err(|e| e.to_string())?;
        conn.transaction::<Catchup, diesel::result::Error, _>(|conn| {
            let (head, compacted_through, current) = head_row(conn, file_id)?;
            if epoch < current {
                return Ok(Catchup::Superseded { epoch: current });
            }
            // A follower may read the rewritten file before any editor opens it. Nothing has been
            // written to its epoch yet; it hears about it from here on.
            if epoch > current {
                return Ok(Catchup::Updates {
                    updates: Vec::new(),
                    head: 0,
                });
            }
            if since < compacted_through {
                return Ok(Catchup::Gap {
                    compacted_through,
                    head,
                });
            }
            let updates = relay_updates::table
                .filter(relay_updates::file_id.eq(file_id))
                .filter(relay_updates::seq.gt(since))
                .order(relay_updates::seq.asc())
                .select((
                    relay_updates::seq,
                    relay_updates::sender_id,
                    relay_updates::ciphertext,
                ))
                .load::<StoredUpdate>(conn)?;
            Ok(Catchup::Updates { updates, head })
        })
        .map_err(|e| e.to_string())
    }

    /// Drop every update at or below `through`, which a client has just saved into a snapshot.
    /// Clamped to the head, and never moves backwards. Returns the new `compacted_through`, or
    /// `None` if the log is not on `epoch`.
    pub fn compact(&self, file_id: &str, epoch: i64, through: i64) -> Result<Option<i64>, String> {
        let mut conn = self.pool.get().map_err(|e| e.to_string())?;
        conn.immediate_transaction::<Option<i64>, diesel::result::Error, _>(|conn| {
            let (last_seq, compacted, current) = head_row(conn, file_id)?;
            if current != epoch {
                return Ok(None);
            }
            let through = through.min(last_seq);
            if through <= compacted {
                return Ok(Some(compacted));
            }
            diesel::delete(
                relay_updates::table
                    .filter(relay_updates::file_id.eq(file_id))
                    .filter(relay_updates::seq.le(through)),
            )
            .execute(conn)?;
            diesel::update(relay_heads::table.find(file_id))
                .set(relay_heads::compacted_through.eq(through))
                .execute(conn)?;
            Ok(Some(through))
        })
        .map_err(|e| e.to_string())
    }

    /// How many updates are waiting to be compacted — the log's size, for the write cap.
    pub fn pending(&self, file_id: &str) -> Result<i64, String> {
        let (head, compacted) = self.head(file_id)?;
        Ok(head - compacted)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn repo() -> RelayRepository {
        use crate::MIGRATIONS;
        use diesel::SqliteConnection;
        use diesel::r2d2::{ConnectionManager, Pool};
        use diesel_migrations::MigrationHarness;

        let manager = ConnectionManager::<SqliteConnection>::new(":memory:");
        let pool = Pool::builder()
            .max_size(1)
            .build(manager)
            .expect("test pool");
        pool.get()
            .expect("conn")
            .run_pending_migrations(MIGRATIONS)
            .expect("migrations");
        RelayRepository::new(pool)
    }

    #[test]
    fn numbers_updates_per_file_from_one() {
        let r = repo();
        assert_eq!(r.append("a", 0, "u1", b"x").unwrap(), Some(1));
        assert_eq!(r.append("a", 0, "u2", b"y").unwrap(), Some(2));
        assert_eq!(r.append("b", 0, "u1", b"z").unwrap(), Some(1));
        assert_eq!(r.head("a").unwrap(), (2, 0));
        assert_eq!(r.head("never").unwrap(), (0, 0));
    }

    #[test]
    fn catches_up_from_a_number_in_order() {
        let r = repo();
        for body in [b"1", b"2", b"3"] {
            r.append("a", 0, "u1", body).unwrap();
        }
        let Catchup::Updates { updates, head } = r.since("a", 0, 1).unwrap() else {
            panic!("gap")
        };
        assert_eq!(head, 3);
        assert_eq!(
            updates.iter().map(|u| u.seq).collect::<Vec<_>>(),
            vec![2, 3]
        );
        assert_eq!(updates[0].ciphertext, b"2");
        assert_eq!(updates[0].sender_id, "u1");
    }

    #[test]
    fn compaction_drops_the_folded_updates_and_reports_a_gap_to_a_stale_reader() {
        let r = repo();
        for _ in 0..5 {
            r.append("a", 0, "u1", b"x").unwrap();
        }
        assert_eq!(r.compact("a", 0, 3).unwrap(), Some(3));
        assert_eq!(r.pending("a").unwrap(), 2);
        // A client whose snapshot is at 3 or later is fine…
        let Catchup::Updates { updates, .. } = r.since("a", 0, 3).unwrap() else {
            panic!("gap")
        };
        assert_eq!(
            updates.iter().map(|u| u.seq).collect::<Vec<_>>(),
            vec![4, 5]
        );
        // …one at 1 has lost 2..=3 and must reload the snapshot.
        assert_eq!(
            r.since("a", 0, 1).unwrap(),
            Catchup::Gap {
                compacted_through: 3,
                head: 5
            }
        );
    }

    #[test]
    fn compaction_never_runs_backwards_or_past_the_head() {
        let r = repo();
        r.append("a", 0, "u1", b"x").unwrap();
        r.append("a", 0, "u1", b"x").unwrap();
        assert_eq!(r.compact("a", 0, 99).unwrap(), Some(2));
        assert_eq!(r.compact("a", 0, 1).unwrap(), Some(2));
        assert_eq!(r.compact("unknown", 0, 5).unwrap(), Some(0));
        // Numbering carries on after compaction rather than reusing numbers.
        assert_eq!(r.append("a", 0, "u1", b"x").unwrap(), Some(3));
    }

    /// A file at `version`.
    fn file(r: &RelayRepository, id: &str, version: i32) {
        diesel::insert_into(files::table)
            .values((
                files::id.eq(id),
                files::user_id.eq("u1"),
                files::name.eq(id),
                files::size_bytes.eq(1),
                files::mime_type.eq("application/octet-stream"),
                files::storage_path.eq(id),
                files::content_version.eq(version),
            ))
            .execute(&mut r.pool.get().unwrap())
            .unwrap();
    }

    #[test]
    fn a_new_epoch_starts_an_empty_log_and_shuts_out_the_old_one() {
        let r = repo();
        file(&r, "a", 9);
        assert_eq!(r.start_epoch("a", 4).unwrap(), Started::New);
        for _ in 0..3 {
            r.append("a", 4, "u1", b"old").unwrap();
        }
        r.compact("a", 4, 2).unwrap();

        assert_eq!(r.start_epoch("a", 9).unwrap(), Started::New);
        assert_eq!(r.head("a").unwrap(), (0, 0));
        assert_eq!(r.append("a", 9, "u1", b"new").unwrap(), Some(1));
        let Catchup::Updates { updates, head } = r.since("a", 9, 0).unwrap() else {
            panic!("no updates")
        };
        assert_eq!((updates.len(), head), (1, 1));
        assert_eq!(updates[0].ciphertext, b"new");

        assert_eq!(r.append("a", 4, "u1", b"late").unwrap(), None);
        assert_eq!(r.compact("a", 4, 1).unwrap(), None);
        assert_eq!(
            r.since("a", 4, 3).unwrap(),
            Catchup::Superseded { epoch: 9 }
        );
        assert_eq!(r.head("a").unwrap(), (1, 0));
    }

    #[test]
    fn an_epoch_never_restarts_or_runs_backwards_or_ahead_of_the_file() {
        let r = repo();
        file(&r, "a", 9);
        assert_eq!(r.start_epoch("a", 10).unwrap(), Started::NotYet);
        assert_eq!(r.start_epoch("gone", 1).unwrap(), Started::NotYet);
        r.start_epoch("a", 9).unwrap();
        r.append("a", 9, "u1", b"x").unwrap();
        assert_eq!(r.start_epoch("a", 9).unwrap(), Started::Already);
        assert_eq!(r.start_epoch("a", 4).unwrap(), Started::Already);
        assert_eq!(r.head("a").unwrap(), (1, 0));
    }

    #[test]
    fn someone_ahead_of_the_log_sees_none_of_the_old_epoch() {
        let r = repo();
        r.append("a", 0, "u1", b"old").unwrap();
        assert_eq!(
            r.since("a", 5, 0).unwrap(),
            Catchup::Updates {
                updates: vec![],
                head: 0
            }
        );
    }
}
