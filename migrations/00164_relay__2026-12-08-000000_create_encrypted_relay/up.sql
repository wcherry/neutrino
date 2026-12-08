-- The encrypted relay (agent_docs/lists-app.md, Phase 3): live editing of an end-to-end encrypted
-- file without the server reading it. Clients send CRDT updates encrypted with the file's key;
-- the server numbers them, keeps them here until a client has folded them into an encrypted
-- snapshot (the file body), and forwards them to the file's other editors. It never decodes one.
--
-- No foreign key to files, like file_links and file_aliases. Rows for a deleted file are inert:
-- every socket checks the caller's access to a live file first. Like doc_yjs_state they are not
-- yet removed when a file is purged; that cleanup belongs with the purge, for all of these tables.

-- One row per update, numbered per file from 1.
CREATE TABLE relay_updates (
    file_id    TEXT    NOT NULL,
    seq        BIGINT  NOT NULL,
    sender_id  TEXT    NOT NULL,
    -- The base64 text the client sent, stored and sent back unchanged.
    ciphertext BLOB    NOT NULL,
    created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (file_id, seq)
);

-- Per file: the last number handed out, and how far the log has been compacted (every update at
-- or below `compacted_through` is in a snapshot and has been deleted). A client that asks for
-- updates from below it has fallen behind the log and reloads the snapshot.
CREATE TABLE relay_heads (
    file_id           TEXT   NOT NULL PRIMARY KEY,
    last_seq          BIGINT NOT NULL DEFAULT 0,
    compacted_through BIGINT NOT NULL DEFAULT 0
);
