-- Live editing of documents and diagrams goes through the encrypted relay now. These held their text
-- where the server could read it. `src/shared/readable_copies.rs` erases the rows before this runs.
DROP TABLE IF EXISTS doc_yjs_state;
DROP TABLE IF EXISTS diagram_yjs_state;
