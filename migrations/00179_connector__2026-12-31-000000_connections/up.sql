-- connector_connections: an app such as Claude, connected to an account at /mcp.
-- Design: agent_docs/claude-connector.md.
--
-- A row starts when the person approves the connection, holding the hash of the one-time code the
-- app swaps for its tokens; it is a connection once `refresh_hash` is set. Tokens are random or
-- derived with a server secret, so plain SHA-256 hashes are kept, as for personal access tokens.
-- `previous_refresh_hash` recognises a refresh token that was already used: the app retrying, or
-- somebody else holding a copy.
CREATE TABLE connector_connections (
    id                    TEXT PRIMARY KEY NOT NULL,
    user_id               TEXT NOT NULL,
    app                   TEXT NOT NULL,
    scopes                TEXT NOT NULL,
    redirect_uri          TEXT NOT NULL,
    code_hash             TEXT NOT NULL,
    code_challenge        TEXT NOT NULL,
    code_expires_at       TIMESTAMP NOT NULL,
    access_hash           TEXT,
    access_expires_at     TIMESTAMP,
    refresh_hash          TEXT,
    previous_refresh_hash TEXT,
    rotated_at            TIMESTAMP,
    confirmed_at          TIMESTAMP,
    last_used_at          TIMESTAMP,
    last_used_ip          TEXT,
    created_at            TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
    revoked_at            TIMESTAMP
);
CREATE INDEX idx_connector_connections_user ON connector_connections (user_id);
