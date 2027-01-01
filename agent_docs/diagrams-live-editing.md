# Diagrams: live editing

Several people can edit one diagram at once. Their edits travel over the same encrypted relay as
Lists: the server numbers and stores sealed updates and can't read them. The relay's protocol and
its epochs are described in [lists-app.md](lists-app.md); this page covers what Diagrams adds.

| File (under `web/apps/web/src/app/(apps)/diagrams/editor/`) | What it does |
|---|---|
| `live/liveDiagram.ts` | The live document: a diagram as separate live fields |
| `live/diagramFile.ts` | Reads and writes the stored body |
| `hooks/useLiveDiagram.ts` | Loading, sending, merging, saving, undo, presence |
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
"live": { "epoch": 7, "savedAs": 12, "seq": 340, "state": "<base64>" }
```

`state` is the live document, with deleted content stripped from it first. `seq` is the relay number
it includes. `savedAs` is the version this save expected to become.

- **`savedAs` is the file's version:** the live state is good, and editing goes on from it.
- **Anything else:** something that knows nothing of live editing wrote the file since, such as a
  restored version or a synced folder. The plain content counts. A new live state is made from it,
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

## Tests

- `__tests__/diagrams/liveDiagram.test.ts`: two copies of one document, edited apart and merged.
- `__tests__/diagrams/useLiveDiagram.test.ts`: several editors over a stand-in relay and file.
- `e2e/tests/diagrams/diagram-live-editing.spec.ts`: two browser windows and the real server.

## Not yet

The server's old diagrams socket, its rooms and `diagram_yjs_state` are unused by the web app, and
go in the last part of issue #382.
