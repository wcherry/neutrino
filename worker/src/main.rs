//! Background worker service.
//!
//! Runs as a standalone process alongside the main app, on the same SQLite database and storage,
//! and does what needs doing whether or not anybody asks: erasing accounts whose grace period is
//! over, and deleting file versions past what is kept.

use std::path::PathBuf;
use std::{env, thread, time::Duration};

use diesel::prelude::*;
use diesel::r2d2::{
    ConnectionManager, CustomizeConnection, Error as R2D2Error, Pool, PooledConnection,
};
use diesel::sqlite::SqliteConnection;

mod logger;
mod purge;
mod versions;

/// How often both sweeps run. What they look for is measured in days.
const SWEEP_INTERVAL: Duration = Duration::from_secs(3600);

pub type DbPool = Pool<ConnectionManager<SqliteConnection>>;
type Conn = PooledConnection<ConnectionManager<SqliteConnection>>;

/// Sets pragmas so the worker cooperates with the main app on the shared file.
#[derive(Debug)]
struct SqliteConnectionInit;

impl CustomizeConnection<SqliteConnection, R2D2Error> for SqliteConnectionInit {
    fn on_acquire(&self, conn: &mut SqliteConnection) -> Result<(), R2D2Error> {
        diesel::sql_query("PRAGMA busy_timeout = 5000")
            .execute(conn)
            .map_err(R2D2Error::QueryError)?;
        diesel::sql_query("PRAGMA journal_mode = WAL")
            .execute(conn)
            .map_err(R2D2Error::QueryError)?;
        Ok(())
    }
}

fn main() {
    // The same `.env` the main app loads, and for a stronger reason: every
    // variable below has a default, so a worker that never read the file starts
    // cleanly and quietly does its work against the wrong database and the
    // wrong storage root — see `storage_root` below for what that costs. In a
    // container the variables are already in the environment and this finds no
    // file, which is fine: dotenv never overrides what is already set.
    // `dotenv()` searches upward from the working directory, so which file it
    // finds depends on where this was started; the app prints the same line for
    // the same reason. Printed rather than logged because logging is configured
    // from what this loads.
    match dotenvy::dotenv() {
        Ok(path) => println!("worker: loaded environment from {}", path.display()),
        Err(_) => println!("worker: no .env found; using the environment as it stands"),
    }

    // Same `LOG_LEVEL` / `LOG_PATH` pair the main app reads, so one set of
    // variables configures both processes. Held for the whole of `main`: the
    // file writer is non-blocking, and dropping the guard would cut the flush.
    let log_level = env::var("LOG_LEVEL").unwrap_or_else(|_| "info".to_string());
    let _log_guard = logger::init_logging(&log_level, env::var("LOG_PATH").ok());

    let database_url =
        env::var("DATABASE_URL").unwrap_or_else(|_| "./data/neutrino.db".to_string());
    // Same variable and same default as the main app's `Config::storage_path`;
    // the purge and version-retention sweeps delete blobs under it. Pointing
    // the worker at a different root than the app makes them no-ops that still
    // delete the rows, so the bytes would be left orphaned.
    let storage_root = PathBuf::from(
        env::var("STORAGE_PATH").unwrap_or_else(|_| "./storage".to_string()),
    );

    // Both paths default, so a missing or misspelled variable puts the worker
    // on a different database and storage root than the app with nothing said
    // about it — the failure the comment above describes. Reported here so the
    // two processes' first log lines can be compared.
    tracing::info!(
        "worker: database={} storage={}",
        database_url,
        storage_root.display()
    );

    let pool = Pool::builder()
        .max_size(1)
        .test_on_check_out(true)
        .connection_customizer(Box::new(SqliteConnectionInit))
        .build(ConnectionManager::<SqliteConnection>::new(&database_url))
        .unwrap_or_else(|e| {
            tracing::error!("failed to open database {database_url}: {e}");
            std::process::exit(1);
        });

    tracing::info!("background worker started");

    // At once, so a restart catches up on anything that came due while this was not running.
    loop {
        match purge::sweep(&pool, &storage_root) {
            Ok(0) => {}
            Ok(n) => tracing::info!("purged {n} expired account(s)"),
            Err(e) => tracing::error!("account purge sweep failed: {e}"),
        }
        match versions::sweep(&pool, &storage_root) {
            Ok(r) if r.deleted == 0 => {}
            Ok(r) => tracing::info!(
                "pruned {} file version(s), freeing {} bytes",
                r.deleted,
                r.bytes_freed,
            ),
            Err(e) => tracing::error!("version retention sweep failed: {e}"),
        }
        thread::sleep(SWEEP_INTERVAL);
    }
}
