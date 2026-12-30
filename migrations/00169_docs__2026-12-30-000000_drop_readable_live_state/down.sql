CREATE TABLE doc_yjs_state (
    file_id TEXT PRIMARY KEY NOT NULL,
    state BLOB NOT NULL,
    updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
    content_version INTEGER
);
CREATE TABLE diagram_yjs_state (
    file_id TEXT PRIMARY KEY NOT NULL,
    state BLOB NOT NULL,
    updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
    content_version INTEGER
);
