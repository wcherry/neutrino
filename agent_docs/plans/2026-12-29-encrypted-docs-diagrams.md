# Plan: Docs and Diagrams on the encrypted relay (#382)

Status: approved 2026-12-29. Parts 1 and 2 are done; parts 3 and 4 are to do. Builds on #381 (PR #411).

## Goal
The server only ever receives and stores ciphertext for live document content, and no old readable
state is left in the database.

## What was found (before part 1)
1. **The server's live copy beats the saved file.** Opening a document on the web uses the room's
   copy whenever it isn't empty (`DocEditor.tsx`, "skipping stored body load"). Nothing updates or
   clears that copy when the file is written another way: the iOS or Android app, a synced folder,
   Word, or restoring a version. So the web can show the old text, and its next save replaces the
   newer file. The version guard doesn't catch it, because the editor has read the newer version
   number. Rooms also stay in the server's memory after everyone leaves. Diagrams also apply the room's copy on opening.
2. **Two people editing a diagram at once can break its live copy.** Each edit deletes and
   rewrites the whole JSON text. Two at once merge into two documents back to back, which isn't
   valid JSON and is silently ignored (reproduced with the same Yjs calls).
3. **A Docs session has one writer.** Everyone else's work is saved by that browser alone.

## Affected repos
`neutrino` only (server, worker, web). The phone apps keep reading and writing ordinary `.docx`
files and don't use live editing.

## Delivery: four pull requests

### PR 1: the saved file wins (server and web; a bug fix)
- Every room knows the newest file version its copy holds (`src/shared/live_room.rs`). The server
  can't read the file, so an editor tells it: when it puts the file in an empty room, when asked,
  and before leaving.
- A stored copy is used only while the file is still at that version. Copies stored before this
  have no version and are never used.
- When someone joins an open room that is behind the file, the server asks its editors. If nobody
  has the current file within 3 seconds, the newcomer starts from the file, and the others are
  disconnected (4409) and told to reload.
- A room leaves memory with its last socket.
- Saving a named version now answers with the file's `contentVersion`; before, the editor's next
  save looked like a change made elsewhere.
- The privacy page says what the server can read until parts 3 and 4 ship.
- Manual: edit a document on the web and close it, change it on a phone, reopen it on the web: the
  phone's text is there. Repeat with the web tab left open and a second browser. Repeat with a
  restored version, and with a diagram and a restored version.

### PR 2: relay support for documents that change outside it (server)
- Allow the Docs and Diagrams file types in `RELAYED_MIME_TYPES`.
- Add an **epoch** to the relay log: which starting copy its updates build on. Additive; Lists is
  unchanged. A file rewritten elsewhere starts a new epoch, and sockets on the old one are told to
  reload. Without this, updates would refer to text the new file doesn't have.
  The epoch is the file version the live state started from; the rules clients must follow are in
  `agent_docs/lists-app.md`, "Epochs".
- Remove a file's relay rows when its account is purged (`worker/src/purge.rs`); they are left
  behind today. The same goes for deleting a file for good and emptying the trash, which also left
  the readable `doc_yjs_state` and `diagram_yjs_state` rows. Migration `00168` clears those already
  left behind.

### PR 3: Diagrams (web)
Done; the design is in `agent_docs/diagrams-live-editing.md`.
- Hold shapes, connectors and pages as separate live fields, as Lists does with items, so edits to
  different shapes both survive. Undo only takes back your own edits.
- Merge on a version conflict instead of asking the user to reload.
- The body keeps its current JSON or SVG form, plus the encrypted-at-rest live state.

### PR 4: Docs (web)
Done; the design is in `agent_docs/diagrams-live-editing.md`, "Documents". Two things differ from the
plan below: the live state is a loose part of the package rather than a custom XML part, which leaves
other programs' custom XML alone, and the file's version, not a hash, shows that another program
wrote it.
- Docs moves to the relay through `useLiveFile`; cursors are encrypted too.
- The live state is saved **inside the `.docx`**, in its own custom XML part, so the text and its
  live state are always written together. Before saving, deleted text is stripped from that state,
  so a shared or downloaded file doesn't carry it. A hash of the body shows whether another program
  changed the text; if so, the text wins and the difference is applied as an edit.
- A file with no live state (from a phone or Word) is turned into one the same way in every
  browser, so two people opening it together don't see it twice.
- Any editor can save, and conflicts merge, so the single writer goes away.

### PR 5: Removal
Done; see "What it replaced" in `agent_docs/diagrams-live-editing.md`.
- Remove the old sockets, rooms and `yrs`, and drop `doc_yjs_state` and `diagram_yjs_state`.
- Restore the privacy page wording.

## Not losing edits
- After PR 1 the server's copy is only ever used when it matches the file, so the edits that exist
  only there are those whose last save failed.
- The final migration can't tell whether such edits exist, because it can't read encrypted files.
  So the first release (PR 3 and 4) stops using the tables, and a second (PR 5) deletes them, after
  a report of how many rows match a file's current version and are newer than its last save.
- SQLite keeps deleted data in free pages. The second release needs `secure_delete` or a `VACUUM`,
  and old backups still hold readable text until they expire. The release notes must say so.

## Risks
- Word and LibreOffice must open files carrying the new part without a warning. Check this first
  in PR 4; the fallback is an encrypted snapshot kept by the relay.
- One update is limited to 1 MiB; a very large paste has to be split or saved first.
- Tabs left open across the release lose live editing until reloaded; their saves still work and
  still check the version.

## Test plan
- Server: epochs, access, limits, and that stored rows are ciphertext.
- Web: two replicas editing at once, a phone edit between and during sessions, version restore,
  offline and reconnect, a viewer following, and no doubled text.
- Browser: two contexts for each editor, as in `e2e/tests/lists/list-live-editing.spec.ts`,
  including that no typed text appears in socket frames or the database.
- Manual: open saved files in Word, and on both phone apps.
