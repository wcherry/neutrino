# Diagrams and Docs: live editing

Several people can edit one diagram or document at once. Their edits travel over the same encrypted
relay as Lists: the server numbers and stores sealed updates and can't read them. The relay's
protocol and its epochs are described in [lists-app.md](lists-app.md); this page covers what
Diagrams and Docs add.

Both sit on `web/apps/web/src/hooks/useLiveFile.ts`, which does the loading, sending, merging, saving
and presence for any file that has a Yjs form. An editor tells it how its bytes become a live state
and back. "The stored body" and "Saving" below hold for both; the rest of the first part is about
Diagrams, and [Documents](#documents) is about Docs. [Sheets](live-sheets.md) and
[Slides](live-slides.md) have pages of their own.

| File (under `web/apps/web/src/app/(apps)/diagrams/editor/`) | What it does |
|---|---|
| `live/liveDiagram.ts` | The live document: a diagram as separate live fields |
| `live/diagramFile.ts` | Reads and writes the stored body |
| `hooks/useLiveDiagram.ts` | `useLiveFile` for a diagram, plus undo |
| `hooks/useDiagramEditor.ts` | The editor's commands, each one a change to the document |

## The live document

Every page, shape, connector and stroke is its own entry, and every property of it its own field
(each style property too). So two people can move and recolour one shape at the same moment and
both changes stay. If both set the same property, one of the two wins everywhere.

- The editor works on plain documents. A change is a function from the document to the next one, and
  only the difference between the two is written.
- Order is a position on each entry, so restacking one shape touches only that shape.
- An entry somebody deleted stays deleted, even if somebody else was changing it. The one exception
  is the last page.
- A connector whose shape is gone, and which has no point of its own to end at, isn't shown.
- Undo takes back only your own edits. Edits within half a second of each other are one step.
- The viewport is not part of it. Panning and zooming are yours alone: not shared, not undoable, and
  not a reason to save. The file holds the view of whoever saved it last.

## The stored body

The body keeps its form, JSON or an SVG with the document inside, so every other reader still
works. It has one more field:

```json
"live": { "file": "<file id>", "epoch": 7, "savedAs": 12, "seq": 340, "state": "<base64>" }
```

`state` is the live document, with deleted content stripped from it first. `seq` is the relay number
it includes. `savedAs` is the version this save expected to become.

- **`savedAs` is the file's version, and `file` its id:** the live state is good, and editing goes on
  from it.
- **Anything else:** something that knows nothing of live editing wrote the file since, such as a
  restored version or a synced folder, or this is a copy of another file. The plain content counts. A new live state is made from it,
  the same bytes in every browser, and its epoch is the file's version.

Copies ("Save as") are written without `live`.

A body that can't be read as a diagram opens as an error, never as a blank canvas. A blank canvas
would be saved over the real file with the next edit.

## Saving

A save happens 2 s after your last edit, and at most 10 s after the first unsaved one. Only your own
edits cause one. When the save is refused because the file is newer, the editor reads the file:

- **Same epoch:** the two states merge, and it saves again.
- **A new epoch:** the live document starts again from the file, and the edits made here that no save
  has taken are made again on top. Undo starts afresh.
- **Not readable as a diagram:** this is the only case where the user is asked which copy to keep.

An edit too large for the relay, such as a big pasted picture, is saved to the file at once. The
others are told through presence which version to read.

If live editing is not available, the diagram still opens and saves.

Closing the window sends what is waiting to the relay, which keeps it until a save holds it. If the relay
isn't connected and the last edits are not saved yet, the browser asks before it closes.

## Documents

| File (under `web/apps/web/src/`) | What it does |
|---|---|
| `app/(apps)/docs/editor/live/liveDoc.ts` | The live document, and making edits again on a rewritten file |
| `app/(apps)/docs/editor/live/docFile.ts` | Reads the stored `.docx` |
| `lib/ooxmlContainer.ts` | The live state inside the package |
| `app/(apps)/docs/editor/DocEditor.tsx` | The editor, and what it hands `useLiveFile` |

- **The live document** is the text, as Tiptap's Collaboration extension keeps it, and a map with one
  field per layout setting (page setup, header and footer, watermark, theme, properties). So layout
  changes reach the others too.
- **In the file**, the live state is a part of its own, `neutrino/live.json`, in the `.docx`. Word
  ignores it, and drops it when it saves, which is right: the text it wrote is then what counts. Only
  the editor's own saves carry it. Exports, duplicates and documents made from a template don't.
- **A document nothing live has written** (from a phone, or Word) is turned into a live one the same
  way in every browser, under a client id made from its content. Two people opening it at once see
  it once. This writes nothing.
- **A file rewritten by something else** is compared with the document as it was when the editor
  last matched the file. That difference is merged with the unsaved edits like any two people's
  edits, so an edit in one paragraph survives a rewrite of another, and even of the same one.
- **Any editor saves.** Nobody is "the active writer" any more.
- **Named versions** are checked against the file's version as autosaves are, so one from a stale
  copy can't hide someone else's edits. The query parameter is optional, and other clients that do
  not send it are served as before.
- **Other people's cursors** are markers without text: the stylesheet draws the name. When the
  spelling underline wraps a word that is being typed, the caret is put back into the word
  (`caretIntoText`). Without both, Chrome sent letters to the start of a word with a marker in front.

## Tests

- `__tests__/diagrams/liveDiagram.test.ts`, `__tests__/docs/liveDoc.test.ts`: two copies of one
  document, edited apart and merged; edits made again on a rewritten file.
- `__tests__/diagrams/useLiveDiagram.test.ts`: several editors over a stand-in relay and file. It
  covers `useLiveFile` for Docs too.
- `e2e/tests/diagrams/diagram-live-editing.spec.ts`, `e2e/tests/docs/doc-live-editing.spec.ts`: two
  browser windows and the real server.

## What it replaced

The server used to hold an open document or diagram in the clear and keep a copy between sessions, in
`doc_yjs_state` and `diagram_yjs_state`. Migration `00169` drops both tables. A migration alone would
leave the text in unused pages of the database file, so `src/shared/readable_copies.rs` overwrites
the rows before it and rebuilds the file after it. The rebuild needs free disk space the size of the
database, once.

- A copy written after its file's last save may hold an edit the file doesn't have. The server can't
  tell, because the file is encrypted. The log names those files at the upgrade. Such an edit can
  only be rescued before the web app moves to the relay: that version no longer reads the copies. So
  run this first, then open each file in the old web app, change something, and wait for the save:

  ```sql
  SELECT s.file_id, f.name FROM doc_yjs_state s JOIN files f ON f.id = s.file_id
   WHERE s.content_version = f.content_version AND s.updated_at > f.updated_at
  UNION ALL
  SELECT s.file_id, f.name FROM diagram_yjs_state s JOIN files f ON f.id = s.file_id
   WHERE s.content_version = f.content_version AND s.updated_at > f.updated_at;
  ```

- Database backups made before the upgrade still hold the copies. Delete them when they are no longer
  needed.
