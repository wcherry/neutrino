# Sheets: live editing

Several people can edit one spreadsheet at once, over the encrypted relay. The server sees only sealed
updates. Loading, sending, saving, merging and presence are `hooks/useLiveFile.ts`, as for Diagrams and
Docs: read [diagrams-live-editing.md](diagrams-live-editing.md) first. This page is what Sheets adds.

| File (under `web/apps/web/src/app/(apps)/sheets/editor/`) | What it does |
|---|---|
| `live/liveWorkbook.ts` | The live document, what others changed, and undo |
| `live/axis.ts` | Ids for rows and columns, and where each one is now |
| `live/sheetFile.ts` | Reads the stored `.xlsx` |
| `hooks/usePersistence.ts` | Keeps the editor and the live document the same; saves |
| `hooks/useSheets.ts` | Tabs, and everything each tab has its own of |

## The live document

**It holds only what has changed since the epoch began.** The rest is the file's own content, which
everybody in the session has read. A big workbook would otherwise be stored twice and take seconds to
turn into a Yjs document. Two rules follow:

- Nothing is ever removed from it. An emptied cell is an entry that says "empty", and a deleted row an
  entry that hides it. Removing the entry would bring the file's old value back.
- A save writes the plain sheets and the live state of the same moment. Whoever opens that file has the
  sheets with the changes already in them, and applies the later ones by the ids in the live state.

Tabs, charts, formatting rules and table styles are few, so all of them are in it.

**Cells are kept by row and column id, not by address.** "B7" stops being the same cell as soon as
somebody inserts a row. So do the references in a formula, a rule's range, a chart's range and a
table's bounds. `axis.ts` works out where each id is; two insertions in one place both stay, in an order
every window agrees on. Text, style and merging are separate values: one person can type in a cell
while another colours it. If two people type in the same cell, one of the two texts wins everywhere.

**Formulas are calculated in each window.** Results are not sent.

## Between the editor and the live document

The editor's state is the editor's. After every commit `sync` writes the difference into the live
document. What others do goes into the state at once (`applyRemote`, with `flushSync`), and before it
does, `settle` writes whatever the editor has that the live document has not. So neither can undo the other.

- **Half-typed text** is not shared until it is entered, but it is saved. Someone else's change to that
  cell does not replace it; a row inserted above moves it.
- **Inserting and deleting rows or columns** is told to the live document (`structure`) before the
  editor shows the result. It can't be worked out from the cells afterwards.
- **Undo** is kept in the live document by id, and takes back your own edits only. A cell somebody else
  has changed since is left alone. Switching tabs clears it, as it always has.

## Phones, and other programs

The phone apps save whole files and take no part in the live session. A save from a phone, Excel or a
restored version starts a new epoch: everyone moves to that file, and the edits made here that no save
had taken are made again on top. Nobody is asked, unless the new file can't be read.

The phone is the one that can be asked: it saves against a version, and if a browser saved
meanwhile it shows its usual conflict message.

## Not covered

- Renaming a tab does not rewrite formulas that name it. It never has.
- Two people sorting one range at the same moment get a mix of the two orders.

## Tests

- `__tests__/sheets/liveWorkbook.test.ts`: the model, with random edits in several copies merged in
  random order. `FUZZ=5000` runs more of them.
- `__tests__/sheets/persistence.test.tsx`: the editor's hooks over a stand-in server and relay.
- `e2e/tests/sheets/sheet-live-editing.spec.ts`: two browser windows and the real server.
