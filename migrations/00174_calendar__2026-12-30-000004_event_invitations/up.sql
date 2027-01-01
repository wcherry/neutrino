-- Calendar invitations (agent_docs/calendar-invitations.md).
--
-- One row per guest an organiser chose to invite. `event_attendees` stays what it was, a list of
-- addresses that nobody is ever written to about: imported and synced events have those too.
CREATE TABLE event_invitations (
    id             TEXT PRIMARY KEY NOT NULL,
    -- The organiser's one-off event or whole series; never one occurrence.
    event_id       TEXT NOT NULL,
    organizer_id   TEXT NOT NULL,
    -- Lower case.
    email          TEXT NOT NULL,
    -- The guest's account, when a verified one has this address.
    user_id        TEXT,
    reply          TEXT NOT NULL DEFAULT 'pending'
                   CHECK (reply IN ('pending', 'accepted', 'declined', 'tentative')),
    -- The reply the organiser was last notified of.
    told_reply     TEXT NOT NULL DEFAULT 'pending',
    -- The event in the guest's own calendar, once they said yes or maybe.
    guest_event_id TEXT,
    -- A hash of what the guest was last told about the event. NULL: not invited yet.
    sent_hash      TEXT,
    -- iCalendar's SEQUENCE of the last message.
    sequence       INTEGER NOT NULL DEFAULT 0,
    -- The event's changes up to this one have been looked at.
    checked_at     TIMESTAMP,
    attempts       INTEGER NOT NULL DEFAULT 0,
    next_try_at    TIMESTAMP,
    -- The guest was taken off, or the event cancelled, and they have been told.
    withdrawn_at   TIMESTAMP,
    created_at     TIMESTAMP NOT NULL,
    UNIQUE (event_id, email)
);
CREATE INDEX idx_event_invitations_organizer ON event_invitations (organizer_id);
CREATE INDEX idx_event_invitations_user ON event_invitations (user_id);
CREATE INDEX idx_event_invitations_guest_event ON event_invitations (guest_event_id);

-- What was sent in the last day, for the limits on it.
CREATE TABLE invitation_messages (
    id           TEXT PRIMARY KEY NOT NULL,
    organizer_id TEXT NOT NULL,
    email        TEXT NOT NULL,
    sent_at      TIMESTAMP NOT NULL
);
CREATE INDEX idx_invitation_messages_organizer ON invitation_messages (organizer_id, sent_at);
CREATE INDEX idx_invitation_messages_email ON invitation_messages (email, sent_at);

-- Addresses whose owner asked not to be sent invitations.
CREATE TABLE invitation_blocks (
    email      TEXT PRIMARY KEY NOT NULL,
    created_at TIMESTAMP NOT NULL
);
