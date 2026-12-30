-- Two-way calendar sync (agent_docs/two-way-calendar-sync.md).
ALTER TABLE calendar_connections ADD COLUMN two_way BOOLEAN NOT NULL DEFAULT 0;
-- The account's sign-in allows changing events, not only reading them.
ALTER TABLE calendar_connections ADD COLUMN can_write BOOLEAN NOT NULL DEFAULT 0;
-- When changes were last looked for. NULL: they never were.
ALTER TABLE calendar_connections ADD COLUMN pushed_at TIMESTAMP;
-- The last change the provider would not take, for the user to read.
ALTER TABLE calendar_connections ADD COLUMN write_error TEXT;

-- Until now every sign-in asked for write access, used or not.
UPDATE calendar_connections SET can_write = 1;

-- One row per event that is kept the same here and at its provider.
CREATE TABLE calendar_links (
    event_id           TEXT PRIMARY KEY NOT NULL,
    user_id            TEXT NOT NULL,
    provider           TEXT NOT NULL,
    -- The event's id at the provider. NULL until the provider has it.
    external_id        TEXT,
    -- For one occurrence: its series' id at the provider.
    series_external_id TEXT,
    -- What the event was, or will be, created with, so that a retry can't make a second one.
    create_key         TEXT NOT NULL,
    -- The provider doesn't let this account change it.
    read_only          BOOLEAN NOT NULL DEFAULT 0,
    -- What the event was on each side when the two last agreed, as JSON. A side that differs
    -- from its own has changed since.
    local_base         TEXT,
    remote_base        TEXT
);
CREATE INDEX idx_calendar_links_external ON calendar_links (user_id, provider, external_id);
