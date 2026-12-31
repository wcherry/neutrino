-- Push notifications (agent_docs/push-notifications.md).
--
-- A push carries nothing but the news that there is something to fetch. The device then asks for
-- its messages with a token of its own, so the push services never see any of them.
CREATE TABLE push_devices (
    id          TEXT PRIMARY KEY NOT NULL,
    user_id     TEXT NOT NULL,
    kind        TEXT NOT NULL CHECK (kind IN ('web', 'apns', 'fcm')),
    -- The browser's push endpoint, or the phone's push token.
    address     TEXT NOT NULL UNIQUE,
    -- For a phone, the app it is for: an APNs topic or an Android package.
    app         TEXT,
    -- SHA-256 of what the device shows to fetch its messages.
    token_hash  TEXT NOT NULL UNIQUE,
    name        TEXT NOT NULL,
    created_at  TIMESTAMP NOT NULL,
    -- The last message the device has fetched, and the last it was told of.
    seen_seq    BIGINT NOT NULL,
    told_seq    BIGINT NOT NULL,
    attempts    INTEGER NOT NULL DEFAULT 0,
    next_try_at TIMESTAMP
);
CREATE INDEX idx_push_devices_user ON push_devices(user_id);

CREATE TABLE push_messages (
    seq        INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
    user_id    TEXT NOT NULL,
    -- Two messages with one tag are one notification: the later replaces the earlier.
    tag        TEXT NOT NULL,
    title      TEXT NOT NULL,
    body       TEXT NOT NULL,
    -- Where in the web app it leads: '/calendar'.
    path       TEXT NOT NULL,
    created_at TIMESTAMP NOT NULL,
    -- Held back by quiet hours until then. It gets a new seq when it is let go.
    hold_until TIMESTAMP
);
CREATE INDEX idx_push_messages_user ON push_messages(user_id, seq);

-- No row: everything is on, and there are no quiet hours.
CREATE TABLE push_settings (
    user_id     TEXT PRIMARY KEY NOT NULL,
    reminders   BOOLEAN NOT NULL,
    shares      BOOLEAN NOT NULL,
    comments    BOOLEAN NOT NULL,
    requests    BOOLEAN NOT NULL,
    invitations BOOLEAN NOT NULL,
    -- Minutes after midnight in `timezone`. Both or neither.
    quiet_from  INTEGER,
    quiet_to    INTEGER,
    timezone    TEXT NOT NULL
);

-- Keys the server made for itself. 'vapid': the P-256 key browsers know this server's pushes by.
CREATE TABLE server_keys (
    name  TEXT PRIMARY KEY NOT NULL,
    value TEXT NOT NULL
);
