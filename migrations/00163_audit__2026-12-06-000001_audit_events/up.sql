-- audit_events: who did what to an account, platform-wide. Personal access tokens (#361) are the
-- first writer (`actor_type = 'pat'`); other actors can be added without a new table.
-- Rows are purged after AUDIT_RETENTION_DAYS by the worker.
CREATE TABLE audit_events (
    id            TEXT PRIMARY KEY NOT NULL,
    user_id       TEXT NOT NULL,
    actor_type    TEXT NOT NULL,
    actor_id      TEXT NOT NULL,
    action        TEXT NOT NULL,
    resource_type TEXT,
    resource_id   TEXT,
    status        INTEGER NOT NULL,
    ip            TEXT,
    created_at    TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX idx_audit_events_actor ON audit_events (actor_type, actor_id, created_at);
CREATE INDEX idx_audit_events_user ON audit_events (user_id, created_at);
CREATE INDEX idx_audit_events_created ON audit_events (created_at);
