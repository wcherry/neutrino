//! The relay's log: encrypted updates, numbered per file.
//!
//! Every value stored here is ciphertext the server cannot read. The only things it knows are
//! the order updates arrived in (their `seq`), who sent each, and how far clients have folded the
//! log into a snapshot.

use chrono::Utc;
use diesel::prelude::*;

use crate::schema::{relay_heads, relay_updates};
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

    /// Store an update and return the number it was given. Numbering happens inside an
    /// immediate transaction, so two writers on one file can never be handed the same `seq`.
    pub fn append(&self, file_id: &str, sender_id: &str, ciphertext: &[u8]) -> Result<i64, String> {
        let mut conn = self.pool.get().map_err(|e| e.to_string())?;
        conn.immediate_transaction::<i64, diesel::result::Error, _>(|conn| {
            diesel::insert_or_ignore_into(relay_heads::table)
                .values(relay_heads::file_id.eq(file_id))
                .execute(conn)?;
            diesel::update(relay_heads::table.find(file_id))
                .set(relay_heads::last_seq.eq(relay_heads::last_seq + 1))
                .execute(conn)?;
            let seq: i64 = relay_heads::table
                .find(file_id)
                .select(relay_heads::last_seq)
                .first(conn)?;
            diesel::insert_into(relay_updates::table)
                .values(NewUpdate {
                    file_id,
                    seq,
                    sender_id,
                    ciphertext,
                    created_at: Utc::now().naive_utc(),
                })
                .execute(conn)?;
            Ok(seq)
        })
        .map_err(|e| e.to_string())
    }

    /// `(last_seq, compacted_through)`, or zeros for a file nobody has written to.
    pub fn head(&self, file_id: &str) -> Result<(i64, i64), String> {
        let mut conn = self.pool.get().map_err(|e| e.to_string())?;
        relay_heads::table
            .find(file_id)
            .select((relay_heads::last_seq, relay_heads::compacted_through))
            .first::<(i64, i64)>(&mut conn)
            .optional()
            .map(|h| h.unwrap_or((0, 0)))
            .map_err(|e| e.to_string())
    }

    /// Everything after `since`, or a [`Catchup::Gap`] when part of it is gone.
    ///
    /// The head and the updates are read in one transaction: a compaction landing between two
    /// separate reads could delete updates the head said were still there, and the client would
    /// be sent a `Sync` with a hole in it instead of a `Gap`.
    pub fn since(&self, file_id: &str, since: i64) -> Result<Catchup, String> {
        let mut conn = self.pool.get().map_err(|e| e.to_string())?;
        conn.transaction::<Catchup, diesel::result::Error, _>(|conn| {
            let (head, compacted_through) = relay_heads::table
                .find(file_id)
                .select((relay_heads::last_seq, relay_heads::compacted_through))
                .first::<(i64, i64)>(conn)
                .optional()?
                .unwrap_or((0, 0));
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
    /// Clamped to the head, and never moves backwards. Returns the new `compacted_through`.
    pub fn compact(&self, file_id: &str, through: i64) -> Result<i64, String> {
        let mut conn = self.pool.get().map_err(|e| e.to_string())?;
        conn.immediate_transaction::<i64, diesel::result::Error, _>(|conn| {
            let Some((last_seq, compacted)) = relay_heads::table
                .find(file_id)
                .select((relay_heads::last_seq, relay_heads::compacted_through))
                .first::<(i64, i64)>(conn)
                .optional()?
            else {
                return Ok(0);
            };
            let through = through.min(last_seq);
            if through <= compacted {
                return Ok(compacted);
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
            Ok(through)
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
        assert_eq!(r.append("a", "u1", b"x").unwrap(), 1);
        assert_eq!(r.append("a", "u2", b"y").unwrap(), 2);
        assert_eq!(r.append("b", "u1", b"z").unwrap(), 1);
        assert_eq!(r.head("a").unwrap(), (2, 0));
        assert_eq!(r.head("never").unwrap(), (0, 0));
    }

    #[test]
    fn catches_up_from_a_number_in_order() {
        let r = repo();
        for body in [b"1", b"2", b"3"] {
            r.append("a", "u1", body).unwrap();
        }
        let Catchup::Updates { updates, head } = r.since("a", 1).unwrap() else {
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
            r.append("a", "u1", b"x").unwrap();
        }
        assert_eq!(r.compact("a", 3).unwrap(), 3);
        assert_eq!(r.pending("a").unwrap(), 2);
        // A client whose snapshot is at 3 or later is fine…
        let Catchup::Updates { updates, .. } = r.since("a", 3).unwrap() else {
            panic!("gap")
        };
        assert_eq!(
            updates.iter().map(|u| u.seq).collect::<Vec<_>>(),
            vec![4, 5]
        );
        // …one at 1 has lost 2..=3 and must reload the snapshot.
        assert_eq!(
            r.since("a", 1).unwrap(),
            Catchup::Gap {
                compacted_through: 3,
                head: 5
            }
        );
    }

    #[test]
    fn compaction_never_runs_backwards_or_past_the_head() {
        let r = repo();
        r.append("a", "u1", b"x").unwrap();
        r.append("a", "u1", b"x").unwrap();
        assert_eq!(r.compact("a", 99).unwrap(), 2);
        assert_eq!(r.compact("a", 1).unwrap(), 2);
        assert_eq!(r.compact("unknown", 5).unwrap(), 0);
        // Numbering carries on after compaction rather than reusing numbers.
        assert_eq!(r.append("a", "u1", b"x").unwrap(), 3);
    }
}
