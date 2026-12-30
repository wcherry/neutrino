-- The file version a stored live copy of a document or diagram holds. The copy is only used while
-- the file is still at that version: once anything else has written the file, the file wins.
-- NULL (every copy stored before this) means unknown, and is never used.
ALTER TABLE doc_yjs_state ADD COLUMN content_version INTEGER;
ALTER TABLE diagram_yjs_state ADD COLUMN content_version INTEGER;
