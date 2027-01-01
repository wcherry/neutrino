-- Which starting copy a file's relay updates build on (agent_docs/lists-app.md, "Epochs"): the file
-- version that copy was. Updates only make sense on top of the copy they were made to, so a file
-- rewritten outside live editing (a phone, Word, a restored version) starts a new epoch.
-- 0 is a file that never does, which is every list.
ALTER TABLE relay_heads ADD COLUMN epoch BIGINT NOT NULL DEFAULT 0;

-- Live-editing rows used to outlive their file when it was deleted for good. For Docs and Diagrams
-- they hold readable text. Deleting a file now takes them with it; this clears the ones left behind.
DELETE FROM relay_updates WHERE file_id NOT IN (SELECT id FROM files);
DELETE FROM relay_heads WHERE file_id NOT IN (SELECT id FROM files);
DELETE FROM doc_yjs_state WHERE file_id NOT IN (SELECT id FROM files);
DELETE FROM diagram_yjs_state WHERE file_id NOT IN (SELECT id FROM files);
