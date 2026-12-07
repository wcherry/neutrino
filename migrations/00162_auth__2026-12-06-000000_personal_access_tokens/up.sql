-- personal_access_tokens: scoped, resource-bound tokens for agents and scripts (#361).
-- Design: agent_docs/personal-access-tokens.md.
--
-- The token is `ntp_<id>_<secret>` with a 256-bit random secret, so a plain SHA-256 is stored
-- rather than a slow hash: it is checked on every request. `scopes` is a JSON array of
-- `{ "permission", "resources" }`; a Drive scope needs `agent_public_key`, the X25519 key the
-- agent made off the server, which file keys are sealed to under the subject `pat:<id>`.
CREATE TABLE personal_access_tokens (
    id               TEXT PRIMARY KEY NOT NULL,
    user_id          TEXT NOT NULL,
    name             TEXT NOT NULL,
    token_prefix     TEXT NOT NULL,
    token_hash       TEXT NOT NULL,
    scopes           TEXT NOT NULL,
    agent_public_key TEXT,
    expires_at       TIMESTAMP,
    last_used_at     TIMESTAMP,
    last_used_ip     TEXT,
    created_at       TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
    revoked_at       TIMESTAMP
);
CREATE INDEX idx_personal_access_tokens_user ON personal_access_tokens (user_id);
