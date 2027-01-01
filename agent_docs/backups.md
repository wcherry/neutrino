# Backups

`src/backup.rs` (#390). `neutrino backup`, `verify` and `restore` work on the install that
`DATABASE_URL` and `STORAGE_PATH` name. With `BACKUP_DIR` set, the server also makes one every
`BACKUP_INTERVAL_HOURS`, and copies the database there before running migrations.

    $BACKUP_DIR/
      20261230-020000/            one backup, complete on its own
        neutrino.db               made with VACUUM INTO, so it is consistent while the server runs
        storage/                  the same tree as STORAGE_PATH
      before-upgrade-….db         the database alone, as it was before a migration; the newest 3

- **Unchanged files are hard links** to the previous backup, decided by size and modified time.
  A disk that has no hard links gets copies. So never edit a file inside a backup.
- **The database is copied before the files.** A file added in between is an extra; the other order
  could name one that isn't there.
- **`restore` never deletes.** It refuses an install that has data, and with `--replace` renames that
  data to `….before-restore-<time>`. It doesn't check that the server is stopped.
- **Secrets are not in a backup.** Without the old `JWT_SECRET` everyone signs in again. The
  encryption keys were never on the server.
- Upgrading stops if the copy before it fails, since a migration can't be undone.
