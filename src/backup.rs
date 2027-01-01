//! Backups of a whole install (#390): `neutrino backup`, `restore` and `verify`, and the same thing
//! on a schedule when `BACKUP_DIR` is set.
//!
//! A backup is a folder named for when it was made, holding `neutrino.db` and `storage/`. Each one
//! is complete and can be deleted without affecting the others. A file that hasn't changed since the
//! previous backup is a hard link to it, so it takes no more space, and one that has is a new copy.
//! See `agent_docs/backups.md`.

use std::collections::HashSet;
use std::fs;
use std::io::{self, ErrorKind};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use chrono::{NaiveDateTime, Utc};
use diesel::prelude::*;
use diesel::sqlite::SqliteConnection;
use diesel_migrations::MigrationHarness;

use crate::drive::storage::store::{TEMP_PREFIX, THUMBNAIL_NAME};

const DATABASE: &str = "neutrino.db";
const STORAGE: &str = "storage";
const STAMP: &str = "%Y%m%d-%H%M%S";
const PARTIAL: &str = ".partial-";
const BEFORE_UPGRADE: &str = "before-upgrade-";
/// How many database copies taken before upgrades to keep.
const UPGRADES_KEPT: usize = 3;
pub const DEFAULT_KEEP: usize = 7;

type Result<T> = std::result::Result<T, String>;

/// Where an install keeps its data.
#[derive(Clone)]
pub struct Install {
    pub database: PathBuf,
    pub storage: PathBuf,
}

#[derive(Debug, Default, PartialEq)]
pub struct Report {
    pub files: u64,
    pub copied: u64,
    pub copied_bytes: u64,
}

trait Context<T> {
    fn context(self, what: impl FnOnce() -> String) -> Result<T>;
}
impl<T, E: std::fmt::Display> Context<T> for std::result::Result<T, E> {
    fn context(self, what: impl FnOnce() -> String) -> Result<T> {
        self.map_err(|e| format!("{}: {e}", what()))
    }
}

// ── Making one ───────────────────────────────────────────────────────────────

/// Adds a backup of `install` to `root`, then deletes all but the `keep` newest. Safe while the
/// server is running.
pub fn backup(install: &Install, root: &Path, keep: usize) -> Result<(PathBuf, Report)> {
    if !install.database.is_file() {
        return Err(format!("There is no database at {}", install.database.display()));
    }
    fs::create_dir_all(root).context(|| format!("Could not create {}", root.display()))?;
    let (inside, storage) = (root.canonicalize(), install.storage.canonicalize());
    if let (Ok(inside), Ok(storage)) = (inside, storage) {
        if inside.starts_with(&storage) || storage.starts_with(&inside) {
            return Err("The backup folder and the storage folder must not be inside each other".into());
        }
    }
    let lock = fs::File::create(root.join(".lock")).context(|| "Could not lock the backup folder".into())?;
    lock.try_lock().map_err(|_| "Another backup to this folder is running".to_string())?;

    // What an interrupted run left.
    for entry in fs::read_dir(root).context(|| "Could not read the backup folder".into())?.flatten() {
        if entry.file_name().to_string_lossy().starts_with(PARTIAL) {
            let _ = fs::remove_dir_all(entry.path());
        }
    }
    let previous = snapshots(root).pop();
    let mut now = Utc::now().naive_utc();
    while root.join(now.format(STAMP).to_string()).exists() {
        now += chrono::Duration::seconds(1);
    }
    let name = now.format(STAMP).to_string();
    let partial = root.join(format!("{PARTIAL}{name}"));

    let made: Result<Report> = (|| {
        fs::create_dir(&partial).context(|| format!("Could not create {}", partial.display()))?;
        // The database first: a file added meanwhile is then only an extra, never a missing one.
        copy_database(&install.database, &partial.join(DATABASE))?;
        let mut report = Report::default();
        let to = partial.join(STORAGE);
        fs::create_dir(&to).context(|| format!("Could not create {}", to.display()))?;
        if install.storage.exists() {
            let linked = previous.as_ref().map(|p| p.join(STORAGE));
            copy_tree(&install.storage, &to, linked.as_deref(), &mut report)?;
        }
        fs::rename(&partial, root.join(&name)).context(|| "Could not finish the backup".into())?;
        Ok(report)
    })();
    let report = made.inspect_err(|_| {
        let _ = fs::remove_dir_all(&partial);
    })?;

    let all = snapshots(root);
    for old in &all[..all.len().saturating_sub(keep.max(1))] {
        fs::remove_dir_all(old).context(|| format!("Could not delete the old backup {}", old.display()))?;
    }
    Ok((root.join(name), report))
}

/// A consistent copy of a database that may be in use.
fn copy_database(from: &Path, to: &Path) -> Result<()> {
    let mut conn = open(from)?;
    diesel::sql_query("VACUUM INTO ?")
        .bind::<diesel::sql_types::Text, _>(to.to_string_lossy())
        .execute(&mut conn)
        .context(|| "Could not copy the database".into())?;
    Ok(())
}

fn open(database: &Path) -> Result<SqliteConnection> {
    let mut conn = SqliteConnection::establish(&database.to_string_lossy())
        .context(|| format!("Could not open {}", database.display()))?;
    diesel::sql_query("PRAGMA busy_timeout = 30000")
        .execute(&mut conn)
        .context(|| format!("Could not open {}", database.display()))?;
    Ok(conn)
}

/// Copies `from` into `to`, linking what is unchanged in `linked`. Leaves out uploads in progress.
fn copy_tree(from: &Path, to: &Path, linked: Option<&Path>, report: &mut Report) -> Result<()> {
    let cannot = |path: &Path| format!("Could not back up {}", path.display());
    for entry in fs::read_dir(from).context(|| cannot(from))? {
        let source = entry.context(|| cannot(from))?.path();
        let name = source.file_name().unwrap_or_default().to_owned();
        let text = name.to_string_lossy();
        if text.starts_with(TEMP_PREFIX) || (text.starts_with(THUMBNAIL_NAME) && text != THUMBNAIL_NAME) {
            continue;
        }
        let target = to.join(&name);
        let before = linked.map(|l| l.join(&name));
        let meta = match fs::metadata(&source) {
            Ok(meta) => meta,
            // Deleted since the folder was read.
            Err(e) if e.kind() == ErrorKind::NotFound => continue,
            Err(e) => return Err(format!("{}: {e}", cannot(&source))),
        };
        if meta.is_dir() {
            fs::create_dir(&target).context(|| cannot(&source))?;
            match copy_tree(&source, &target, before.as_deref(), report) {
                Err(_) if !source.exists() => continue,
                done => done?,
            }
            continue;
        }
        let unchanged = before.filter(|b| {
            fs::metadata(b).is_ok_and(|b| b.len() == meta.len() && b.modified().ok() == meta.modified().ok())
        });
        // Not every disk can hold links; a copy is always right.
        if !unchanged.is_some_and(|b| fs::hard_link(b, &target).is_ok()) {
            match copy_file(&source, &target, &meta) {
                Ok(()) => {}
                Err(e) if e.kind() == ErrorKind::NotFound => continue,
                Err(e) => return Err(format!("{}: {e}", cannot(&source))),
            }
            report.copied += 1;
            report.copied_bytes += meta.len();
        }
        report.files += 1;
    }
    Ok(())
}

/// A copy with the same modified time, which is how the next backup knows it is unchanged.
fn copy_file(from: &Path, to: &Path, meta: &fs::Metadata) -> io::Result<()> {
    fs::copy(from, to)?;
    let copy = fs::OpenOptions::new().write(true).open(to)?;
    copy.set_modified(meta.modified()?)?;
    copy.sync_all()
}

/// The finished backups in `root`, oldest first.
fn snapshots(root: &Path) -> Vec<PathBuf> {
    let mut found: Vec<PathBuf> = fs::read_dir(root)
        .into_iter()
        .flatten()
        .flatten()
        .map(|e| e.path())
        .filter(|p| made_at(p).is_some() && p.join(DATABASE).is_file())
        .collect();
    found.sort();
    found
}

fn made_at(snapshot: &Path) -> Option<NaiveDateTime> {
    NaiveDateTime::parse_from_str(snapshot.file_name()?.to_str()?, STAMP).ok()
}

// ── Checking one ─────────────────────────────────────────────────────────────

#[derive(QueryableByName)]
struct Row {
    #[diesel(sql_type = diesel::sql_types::Text)]
    text: String,
}

/// Everything wrong with a database and the files it says it has. Empty when all is well.
pub fn verify(install: &Install) -> Result<(u64, Vec<String>)> {
    if !install.database.is_file() {
        return Err(format!("There is no database at {}", install.database.display()));
    }
    let mut conn = open(&install.database)?;
    let mut rows = |sql: &str| {
        diesel::sql_query(sql)
            .load::<Row>(&mut conn)
            .map(|rows| rows.into_iter().map(|r| r.text).collect::<Vec<_>>())
            .context(|| "Could not read the database".into())
    };
    let mut problems: Vec<String> = rows("SELECT integrity_check AS text FROM pragma_integrity_check")?
        .into_iter()
        .filter(|line| line != "ok")
        .map(|line| format!("The database is damaged: {line}"))
        .collect();
    let paths: HashSet<String> = rows(
        "SELECT storage_path AS text FROM files WHERE storage_path <> '' \
         UNION SELECT storage_path FROM file_versions WHERE storage_path <> '' \
         UNION SELECT storage_key FROM custom_fonts",
    )?
    .into_iter()
    .collect();
    let mut missing: Vec<&String> = paths.iter().filter(|p| !install.storage.join(p).is_file()).collect();
    missing.sort();
    problems.extend(missing.iter().map(|p| format!("Missing file: {p}")));
    Ok((paths.len() as u64, problems))
}

/// A backup as an install, given its own folder or the one all of them are in, which means the
/// newest.
fn find(folder: &Path) -> Result<Install> {
    let snapshot = if folder.join(DATABASE).is_file() {
        folder.to_path_buf()
    } else {
        snapshots(folder).pop().ok_or_else(|| format!("There is no backup in {}", folder.display()))?
    };
    Ok(Install { database: snapshot.join(DATABASE), storage: snapshot.join(STORAGE) })
}

// ── Putting one back ─────────────────────────────────────────────────────────

/// Puts a backup into `install`, which has to be empty. With `replace`, what is there is moved
/// aside, not deleted. The server must be stopped.
pub fn restore(folder: &Path, install: &Install, replace: bool) -> Result<(PathBuf, Vec<PathBuf>)> {
    let from = find(folder)?;
    let (_, problems) = verify(&from)?;
    if let Some(problem) = problems.iter().find(|p| !p.starts_with("Missing file")) {
        return Err(format!("This backup can't be used. {problem}"));
    }
    let beside = |path: &Path, suffix: &str| {
        let mut name = path.as_os_str().to_owned();
        name.push(suffix);
        PathBuf::from(name)
    };
    // `-wal` and `-shm` belong to the old database and would corrupt the new one.
    let mut existing: Vec<PathBuf> = ["", "-wal", "-shm"]
        .iter()
        .map(|suffix| beside(&install.database, suffix))
        .filter(|p| p.exists())
        .collect();
    if fs::read_dir(&install.storage).is_ok_and(|mut d| d.next().is_some()) {
        existing.push(install.storage.clone());
    }
    let mut moved = Vec::new();
    if !existing.is_empty() {
        if !replace {
            return Err(format!(
                "There is already data at {}. Stop the server and add --replace to move it aside first",
                existing[0].display()
            ));
        }
        let suffix = format!(".before-restore-{}", Utc::now().format(STAMP));
        for path in existing {
            let aside = beside(&path, &suffix);
            fs::rename(&path, &aside).context(|| format!("Could not move {} aside", path.display()))?;
            moved.push(aside);
        }
    }
    fs::create_dir_all(&install.storage).context(|| format!("Could not create {}", install.storage.display()))?;
    if let Some(parent) = install.database.parent() {
        fs::create_dir_all(parent).context(|| format!("Could not create {}", parent.display()))?;
    }
    copy_tree(&from.storage, &install.storage, None, &mut Report::default())?;
    // The database last, so an interrupted restore isn't mistaken for a finished one.
    let half = beside(&install.database, ".restoring");
    fs::copy(&from.database, &half)
        .and_then(|_| fs::rename(&half, &install.database))
        .context(|| "Could not put the database back".into())?;
    Ok((from.database.parent().unwrap_or(folder).to_path_buf(), moved))
}

// ── Before an upgrade ────────────────────────────────────────────────────────

/// Copies the database into `root` if this version is about to change it, since a migration can't be
/// undone.
pub fn before_migrating(database: &Path, root: &Path) -> Result<Option<PathBuf>> {
    let pending = open(database)?
        .has_pending_migration(crate::MIGRATIONS)
        .context(|| "Could not read the database's version".into())?;
    if !pending {
        return Ok(None);
    }
    fs::create_dir_all(root).context(|| format!("Could not create {}", root.display()))?;
    let to = root.join(format!("{BEFORE_UPGRADE}{}.db", Utc::now().format(STAMP)));
    copy_database(database, &to)?;
    let mut copies: Vec<PathBuf> = fs::read_dir(root)
        .into_iter()
        .flatten()
        .flatten()
        .filter(|e| e.file_name().to_string_lossy().starts_with(BEFORE_UPGRADE))
        .map(|e| e.path())
        .collect();
    copies.sort();
    for old in &copies[..copies.len().saturating_sub(UPGRADES_KEPT)] {
        let _ = fs::remove_file(old);
    }
    Ok(Some(to))
}

// ── On a schedule ────────────────────────────────────────────────────────────

/// What the admin page shows.
#[derive(Debug, Clone, Default, serde::Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct BackupStatus {
    /// Whether `BACKUP_DIR` is set.
    pub configured: bool,
    /// Hours between backups. `0` when they are only made by hand.
    pub every_hours: u64,
    #[schema(value_type = Option<String>)]
    pub last_success: Option<chrono::DateTime<Utc>>,
    /// Why the last scheduled one failed, if it did.
    pub last_error: Option<String>,
}

#[derive(Clone)]
pub struct Schedule {
    install: Install,
    root: Option<PathBuf>,
    every_hours: u64,
    keep: usize,
    last_error: Arc<Mutex<Option<String>>>,
}

impl Schedule {
    pub fn new(install: Install, root: Option<PathBuf>, every_hours: u64, keep: usize) -> Self {
        Schedule { install, root, every_hours, keep, last_error: Arc::default() }
    }

    /// The newest backup, made by the schedule or by hand.
    fn last_success(&self) -> Option<NaiveDateTime> {
        snapshots(self.root.as_deref()?).last().and_then(|p| made_at(p))
    }

    pub fn status(&self) -> BackupStatus {
        BackupStatus {
            configured: self.root.is_some(),
            every_hours: self.every_hours,
            last_success: self.last_success().map(|t| t.and_utc()),
            last_error: self.last_error.lock().unwrap_or_else(|e| e.into_inner()).clone(),
        }
    }

    fn due(&self, now: NaiveDateTime) -> bool {
        self.last_success().is_none_or(|last| now - last >= chrono::Duration::hours(self.every_hours as i64))
    }

    fn run_if_due(&self) {
        let Some(root) = &self.root else { return };
        if !self.due(Utc::now().naive_utc()) {
            return;
        }
        let result = backup(&self.install, root, self.keep);
        match &result {
            Ok((path, r)) => tracing::info!("Backed up to {} ({} of {} files were new)", path.display(), r.copied, r.files),
            Err(e) => tracing::error!("The scheduled backup failed: {e}"),
        }
        *self.last_error.lock().unwrap_or_else(|e| e.into_inner()) = result.err();
    }

    /// Checks every quarter of an hour, so a restart neither skips a backup nor makes an extra one.
    pub async fn run(self) {
        if self.root.is_none() || self.every_hours == 0 {
            return;
        }
        let mut tick = tokio::time::interval(Duration::from_secs(15 * 60));
        loop {
            tick.tick().await;
            let schedule = self.clone();
            let _ = tokio::task::spawn_blocking(move || schedule.run_if_due()).await;
        }
    }
}

// ── The command line ─────────────────────────────────────────────────────────

const USAGE: &str = "\
neutrino                              Run the server
neutrino backup [FOLDER] [--keep N]   Add a backup to FOLDER (or BACKUP_DIR), keeping the N newest (7)
neutrino verify [FOLDER]              Check this install, or the newest backup in FOLDER
neutrino restore FOLDER [--replace]   Put the newest backup in FOLDER into an empty install.
                                      With --replace, what is there is moved aside. Stop the server first.

FOLDER can also be one backup inside it. DATABASE_URL and STORAGE_PATH say where the install is.";

/// Runs a command given on the command line and answers its exit code, or `None` to run the server.
pub fn command(args: &[String]) -> Option<i32> {
    let (name, rest) = args.split_first()?;
    let install = Install {
        database: std::env::var("DATABASE_URL").unwrap_or_else(|_| "./data/neutrino.db".into()).into(),
        storage: std::env::var("STORAGE_PATH").unwrap_or_else(|_| "./storage".into()).into(),
    };
    Some(match run_command(name, rest, &install) {
        Ok(said) => {
            println!("{said}");
            0
        }
        Err(e) => {
            eprintln!("{e}");
            1
        }
    })
}

fn run_command(name: &str, args: &[String], install: &Install) -> Result<String> {
    let mut folder = None;
    let mut keep = env_number("BACKUP_KEEP", DEFAULT_KEEP as u64)? as usize;
    let mut replace = false;
    let mut args = args.iter();
    while let Some(arg) = args.next() {
        match arg.as_str() {
            "--replace" if name == "restore" => replace = true,
            "--keep" if name == "backup" => {
                keep = args.next().and_then(|n| n.parse().ok()).filter(|n| *n > 0).ok_or("--keep needs a number")?;
            }
            other if !other.starts_with('-') && folder.is_none() => folder = Some(PathBuf::from(other)),
            other => return Err(format!("Unknown option {other}\n\n{USAGE}")),
        }
    }
    match name {
        "backup" => {
            let root = folder.or_else(backup_dir).ok_or("Say which folder to back up to, or set BACKUP_DIR")?;
            let (path, r) = backup(install, &root, keep)?;
            Ok(format!(
                "Backed up {} files to {} ({} new or changed, {} MB)",
                r.files, path.display(), r.copied, r.copied_bytes / 1_000_000
            ))
        }
        "verify" => {
            let checked = folder.as_deref().map(find).transpose()?.unwrap_or_else(|| install.clone());
            let (files, problems) = verify(&checked)?;
            if problems.is_empty() {
                return Ok(format!("{} is fine: all {files} files are there", checked.database.display()));
            }
            Err(format!("{}\n\n{} problem(s) found", problems.join("\n"), problems.len()))
        }
        "restore" => {
            let folder = folder.ok_or("Say which backup to restore")?;
            let (from, moved) = restore(&folder, install, replace)?;
            let aside: String = moved.iter().map(|p| format!("\nMoved aside: {}", p.display())).collect();
            Ok(format!("Restored {}{aside}\nUse the same JWT_SECRET as before, or everyone has to sign in again.", from.display()))
        }
        "help" | "--help" | "-h" => Ok(USAGE.into()),
        other => Err(format!("Unknown command {other}\n\n{USAGE}")),
    }
}

/// `BACKUP_DIR`, if it is set to something.
pub fn backup_dir() -> Option<PathBuf> {
    std::env::var("BACKUP_DIR").ok().filter(|d| !d.trim().is_empty()).map(PathBuf::from)
}

pub fn env_number(name: &str, default: u64) -> Result<u64> {
    match std::env::var(name) {
        Ok(text) if !text.trim().is_empty() => text.trim().parse().context(|| format!("Invalid {name}")),
        _ => Ok(default),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use diesel::connection::SimpleConnection;

    /// An install with two files, one of them with an older version, in a folder of its own.
    fn install() -> (PathBuf, Install) {
        let root = std::env::temp_dir().join(format!("neutrino-backup-{}", uuid::Uuid::new_v4()));
        let at = Install { database: root.join("live/neutrino.db"), storage: root.join("live/storage") };
        for (path, text) in [("u1/f1/v1", "old"), ("u1/f1/v2", "new"), ("u1/f1/.thumb", "NTH1"), ("u1/f2/v3", "second")] {
            write(&at, path, text);
        }
        let mut conn = open(&at.database).unwrap();
        conn.run_pending_migrations(crate::MIGRATIONS).unwrap();
        conn.batch_execute(
            "PRAGMA journal_mode = WAL; PRAGMA foreign_keys = OFF;
             INSERT INTO files (id, user_id, name, size_bytes, mime_type, storage_path, created_at, updated_at) VALUES
               ('f1', 'u1', 'a.txt', 3, 'text/plain', 'u1/f1/v2', '2026-01-01 00:00:00', '2026-01-01 00:00:00'),
               ('f2', 'u1', 'b.txt', 6, 'text/plain', 'u1/f2/v3', '2026-01-01 00:00:00', '2026-01-01 00:00:00'),
               ('f3', 'u1', 'empty', 0, 'text/plain', '', '2026-01-01 00:00:00', '2026-01-01 00:00:00');
             INSERT INTO file_versions (id, file_id, user_id, version_number, size_bytes, storage_path, created_at, is_named) VALUES
               ('v1', 'f1', 'u1', 1, 3, 'u1/f1/v1', '2026-01-01 00:00:00', 0);",
        )
        .unwrap();
        (root, at)
    }

    fn write(install: &Install, path: &str, text: &str) {
        let path = install.storage.join(path);
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(path, text).unwrap();
    }

    fn read(install: &Install, path: &str) -> String {
        fs::read_to_string(install.storage.join(path)).unwrap()
    }

    #[test]
    fn a_backup_restores_into_an_empty_install_with_every_file() {
        let (root, live) = install();
        write(&live, "u1/tmp_upload", "half an upload");
        // Still open, as it is while the server runs, with the newest rows only in its `-wal`.
        let _running = open(&live.database).unwrap();
        let (_, report) = backup(&live, &root.join("backups"), 7).unwrap();
        assert_eq!((report.files, report.copied), (4, 4));

        let new = Install { database: root.join("new/data/neutrino.db"), storage: root.join("new/storage") };
        restore(&root.join("backups"), &new, false).unwrap();
        assert_eq!(verify(&new).unwrap(), (3, vec![]));
        for (path, text) in [("u1/f1/v1", "old"), ("u1/f1/v2", "new"), ("u1/f1/.thumb", "NTH1"), ("u1/f2/v3", "second")] {
            assert_eq!(read(&new, path), text);
        }
        assert!(!new.storage.join("u1/tmp_upload").exists());
        let names: Vec<Row> = diesel::sql_query("SELECT name AS text FROM files ORDER BY name")
            .load(&mut open(&new.database).unwrap())
            .unwrap();
        assert_eq!(names.iter().map(|r| r.text.as_str()).collect::<Vec<_>>(), ["a.txt", "b.txt", "empty"]);
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn a_second_backup_copies_only_what_changed_and_leaves_the_first_as_it_was() {
        let (root, live) = install();
        let backups = root.join("backups");
        let (first, _) = backup(&live, &backups, 7).unwrap();
        write(&live, "u1/f1/.thumb", "NTH1 newer");
        write(&live, "u1/f2/v4", "added");
        let (second, report) = backup(&live, &backups, 7).unwrap();
        assert_eq!((report.files, report.copied), (5, 2));
        assert_eq!(read(&find(&first).unwrap(), "u1/f1/.thumb"), "NTH1");
        assert_eq!(read(&find(&second).unwrap(), "u1/f1/.thumb"), "NTH1 newer");

        // Only the newest is kept, and what it shared with the others is still there.
        let (third, _) = backup(&live, &backups, 1).unwrap();
        assert_eq!(snapshots(&backups), [third.clone()]);
        assert_eq!(verify(&find(&third).unwrap()).unwrap().1, Vec::<String>::new());
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn restoring_over_an_install_needs_asking_for_and_deletes_nothing() {
        let (root, live) = install();
        let backups = root.join("backups");
        backup(&live, &backups, 7).unwrap();
        write(&live, "u1/f1/v2", "written since");
        assert!(restore(&backups, &live, false).unwrap_err().contains("--replace"));
        assert_eq!(read(&live, "u1/f1/v2"), "written since");

        let (_, moved) = restore(&backups, &live, true).unwrap();
        assert_eq!(read(&live, "u1/f1/v2"), "new");
        let old_storage = moved.iter().find(|p| p.is_dir()).unwrap();
        assert_eq!(fs::read_to_string(old_storage.join("u1/f1/v2")).unwrap(), "written since");
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn verifying_names_the_files_that_are_missing() {
        let (root, live) = install();
        fs::remove_file(live.storage.join("u1/f1/v1")).unwrap();
        assert_eq!(verify(&live).unwrap(), (3, vec!["Missing file: u1/f1/v1".to_string()]));
        fs::write(&live.database, "not a database").unwrap();
        assert!(verify(&live).is_err());
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn a_backup_folder_inside_the_storage_folder_is_refused() {
        let (root, live) = install();
        assert!(backup(&live, &live.storage.join("backups"), 7).is_err());
        assert!(backup(&live, &root, 7).is_err());
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn only_an_upgrade_that_changes_the_database_copies_it_first() {
        let (root, live) = install();
        let backups = root.join("backups");
        assert_eq!(before_migrating(&live.database, &backups).unwrap(), None);
        open(&live.database).unwrap().revert_last_migration(crate::MIGRATIONS).unwrap();
        for _ in 0..2 {
            let copy = before_migrating(&live.database, &backups).unwrap().unwrap();
            assert_eq!(verify(&Install { database: copy.clone(), ..live.clone() }).unwrap().1.len(), 0);
            // Not mistaken for a whole backup.
            assert!(snapshots(&backups).is_empty());
            fs::rename(&copy, backups.join("before-upgrade-20200101-000000.db")).unwrap();
        }
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn a_scheduled_backup_waits_its_turn_and_reports_a_failure() {
        let (root, live) = install();
        let schedule = Schedule::new(live.clone(), Some(root.join("backups")), 24, 7);
        assert!(schedule.status().last_success.is_none());
        schedule.run_if_due();
        schedule.run_if_due();
        assert_eq!(snapshots(&root.join("backups")).len(), 1);
        let status = schedule.status();
        assert!(status.configured && status.last_success.is_some() && status.last_error.is_none());
        assert!(schedule.due(Utc::now().naive_utc() + chrono::Duration::hours(25)));

        let broken = Schedule::new(live, Some("/dev/null/backups".into()), 24, 7);
        broken.run_if_due();
        assert!(broken.status().last_error.is_some());
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn commands_report_what_they_did() {
        let (root, live) = install();
        let run = |line: &str| {
            let words: Vec<String> = line.replace("$", root.to_str().unwrap()).split(' ').map(String::from).collect();
            run_command(&words[0], &words[1..], &live)
        };
        assert!(run("backup $/backups --keep 3").unwrap().contains("Backed up 4 files"));
        assert!(run("verify").unwrap().contains("all 3 files"));
        assert!(run("verify $/backups").unwrap().contains("all 3 files"));
        assert!(run("restore $/backups").unwrap_err().contains("--replace"));
        assert!(run("backup $/backups --kep 3").unwrap_err().contains("--kep"));
        assert!(run("bakcup $/backups").unwrap_err().contains("Unknown command"));
        fs::remove_dir_all(root).unwrap();
    }
}
