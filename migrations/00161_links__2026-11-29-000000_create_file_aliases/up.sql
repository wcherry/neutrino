-- file_aliases: a note's front-matter `aliases:` (issue #257), so a [[wiki link]] naming an
-- alias resolves to the note and counts as a backlink, the same way one naming its title does.
--
-- The note body is end-to-end encrypted; the aliases are copied here in plaintext by the client
-- on save, as the note's title already is (it is the file name). That trade-off was chosen on the
-- issue. Shaped like `file_links`: no foreign key, and rows for a deleted file are inert because
-- every resolution path starts from the caller's live files.
CREATE TABLE file_aliases (
    file_id     TEXT NOT NULL,
    alias       TEXT NOT NULL,
    -- Resolution is case-insensitive, as it is for titles; one row per case-folded alias.
    alias_lower TEXT NOT NULL,
    created_at  TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (file_id, alias_lower)
);
CREATE INDEX idx_file_aliases_alias_lower ON file_aliases(alias_lower);
