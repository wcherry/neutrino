# Slides: live editing

Several people can edit one presentation at once, over the encrypted relay. The server sees only sealed
updates. Loading, sending, saving, merging and presence are `hooks/useLiveFile.ts`, as for Diagrams, Docs
and Sheets: read [diagrams-live-editing.md](diagrams-live-editing.md) first. This page is what Slides adds.

| File (under `web/apps/web/src/app/(apps)/slides/editor/`) | What it does |
|---|---|
| `live/liveDeck.ts` | The live document |
| `live/deckFile.ts` | Reads and writes the stored `.pptx` |
| `hooks/useLiveDeck.ts` | `useLiveFile` for a presentation, and its title |
| `SharedTextArea.tsx` | A text box or the speaker notes, while others type in the same text |

## The live document

The editor works on plain presentations, as Diagrams does. `write` puts the difference one edit made into
the live document, field by field, and `read` gives the result back. What did not change is the same object
as before, so it is not drawn again.

| Two people at once | Result |
|---|---|
| Change different elements, or different settings of one element | Both stay |
| Set the same setting of one element | One of the two wins, everywhere |
| Type in one text box, or in the notes of one slide | Both texts stay |
| Add, move and edit slides | All of it stays; a moved slide keeps what is edited on it |
| Delete a slide or an element that the other is changing | It stays deleted |
| Pick a theme | One theme wins as a whole; the slide master merges setting by setting |

**Text is shared as it is typed.** A text area hands over a change ("these letters, here"), not the whole
text, so two people can type in one box. What the other types appears without moving the cursor off its word.

**The selected slide is remembered by id,** so it stays selected when somebody adds a slide before it. If it
is deleted, the one that took its place is shown.

**Looking is not editing.** An embedded sheet reads its cells again whenever its slide is shown. That is
written only if the cells are different.

## The stored file

A `.pptx` holds the slides, complete, as PowerPoint reads them (`pptx-format.md`), the live state
(`neutrino/live.json`) and for now the editor's own model (`neutrino/model.json`), because phone apps
released before the slides were complete read that.

The model records what the rest of the package was when it was written, and is ignored if that has changed.
So it goes in last. `setPackageKind`, which turns a template into a presentation and back, writes it again.

A deck from elsewhere is imported, and its slides and elements get ids by their place, so that everybody who
opens it starts from the same live state. A picture inside such a deck is kept in the live state too, which
makes the file larger. One added in the editor is stored as its own file.

## Undo

Each window undoes its own edits, never anybody else's: a Yjs undo manager over the edits made through
`apply`. Changes within half a second of each other are one step, so a drag is undone at once. A step
remembers the slide it was made from, and undoing it goes there. What the editor does by itself (`quietly`)
is no step. In a text field the keys are the field's own; the buttons and the menu undo the presentation.
The history is not stored, and starts again when another program has saved the file.

## Phones, and other programs

The phone app saves whole files and takes no part in the live session. A save from a phone, PowerPoint or a
restored version starts a new epoch: everyone moves to that file, and the edits made here that no save had
taken are made again on top. Slides and elements keep their ids in PowerPoint, so an unsaved edit is lost
only if what it changed was deleted there.

## Tests

- `__tests__/slides/liveDeck.test.ts`: the model and text merging, with random edits in three windows.
  `FUZZ=5000` runs more of them.
- `__tests__/slides/persistence.test.tsx`: `useLiveDeck` over a stand-in server and relay
  (`__tests__/support/liveServer.ts`, which Sheets uses too).
- `__tests__/slides/SharedTextArea.test.tsx`: typing while others type.
- `e2e/tests/slides/slide-live-editing.spec.ts`: two browser windows and the real server.
