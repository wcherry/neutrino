# Lists app

A simple list-making app on the web. A list is a native Drive file. It is end-to-end
encrypted like Notes and edited live by everyone it is shared with, through an encrypted Yjs
relay the server cannot read (see "Phase 3").

Decisions (2026-12-08):

| Question | Decision |
|---|---|
| Storage | A JSON document, its own mime type, not Markdown |
| Owner / completed by | A Neutrino user **or** free text |
| Encryption | E2EE, sealed to the folder's key recipients like Notes |
| Editing | Real-time, through an encrypted relay the server cannot read |
| List types | Checklist, numbered/ranked, bulleted, board (kanban) |
| Style settings | Color, icon/emoji, density, where completed items go |
| Collage view | Masonry by thumbnail aspect ratio, in every `FileGrid` |

## The file

- Mime type `application/x-neutrino-list`, registered in
  `src/drive/storage/native_types.rs` and **unseeded**, for the same reason as Drawing. Items
  carry generated ids, and a server seed would be plaintext until the first save sealed it.
  The editor opens a zero-byte body as a new list and saves it encrypted straight away.
- The list's **name is the Drive file name**, with no second copy inside the body to drift
  out of step.
- The body (decrypted) is:

```jsonc
{
  "version": 1,
  "frontMatter": { "tags": ["home"], "aliases": [], "…": "any scalar or string[]" },
  "settings": {
    "type": "checklist",            // checklist | numbered | bulleted | board
    "color": "teal",                // a palette token name, not a hex
    "icon": "🛒",                   // optional emoji
    "density": "comfortable",       // compact | comfortable
    "completed": "inline",          // inline | bottom | hidden
    "columns": [                    // board only; defaults to To do / Doing / Done
      { "id": "todo", "name": "To do" }
    ]
  },
  "items": [
    {
      "id": "uuid",                 // required
      "name": "Milk",               // required, may be empty while typing
      "description": "…",           // optional, long plain text
      "due": "2026-12-10",          // optional, date or RFC 3339 date-time
      "completedAt": "2026-12-09T…",// optional; present ⇔ completed
      "completedBy": { "userId": "…" } | { "name": "Bob" },
      "owner":       { "userId": "…" } | { "name": "Bob" },
      "column": "todo"              // board only
    }
  ]
}
```

Item order is array order. Unknown keys are kept when the list is saved, so a newer client's
fields survive an older one. A `bulleted` list hides completion but keeps `completedAt`, so
switching the type is lossless.

`completedBy` is set automatically to the signed-in user when someone checks an item off. You
can choose a user for `owner` from the people the list is shared with, or type any name.

## Phase 1: collage view mode (`packages/ui`)

`ViewMode` becomes `'large' | 'small' | 'collage' | 'list'`, with a fourth button on the shared
toggle. Collage is a CSS-columns masonry layout. A tile keeps its thumbnail's natural aspect
ratio, and a file with no thumbnail gets a compact icon card. The mode is saved through the same
`useListingView` preference as the others, so it shows up in Drive, every app library and Teams
files with no per-page code.

## Phase 2: Lists app, E2EE save-on-edit (web + backend registry)

- Backend: the mime type in the registry, a `list` value in the Drive type filter, and
  `routeForFile` / file icons / share previews / links on the web side.
- `/lists` is `FileLibrary library="lists"`. `/lists/editor?id=` is the editor, with the header
  (icon, name, tags), item rows, an item detail panel (description, due, owner, completed by)
  and a settings popover. The board type renders columns with drag between them.
- Saving reuses the Notes path: `encryptionApi` file keys, version guard, autosave.

As built: `@neutrino/api-lists` holds the model (`model.ts`, pure, with tests) and the Drive
adapter. The editor is `app/(apps)/lists/editor/`. `useListDocument` owns load, decrypt, autosave
and undo, so Phase 3 changes only that hook. `lists` is in `apps.enabled`, `onboarding.toursSeen`
(it has a tour), the command catalog (`lists.undo` / `lists.redo`), search, the New menu and
`?type=list` (Office chip).

An organisation that already saved an `apps.enabled` value does not get Lists until an admin turns
it on in Admin › Organisation. The stored set is the admin's choice, and adding an app to it
silently would override that.

## Phase 3: encrypted live relay (backend + web)

The design sketch in `end-to-end-encryption.md` ("Real-time editing"), built for real.

### The list as a Y.Doc (`packages/api-lists/src/live.ts`)

The editor keeps working on plain `ListDocument`s. `writeList` folds each change into a `Y.Doc`
as field-level writes, and `readList` reads the doc back. The layout is:

- `meta`: `version`, and `extra` (unknown top-level fields).
- `settings` and `frontMatter`: one key per setting or property.
- `items`: a map from item id to a map of that item's fields, plus `pos`.

Every field is last-writer-wins on its own. Two people editing different items, or different
fields of one item, both keep their change. Two people retyping the same item name concurrently
get one of the two names; text is not merged character by character. Order is a fractional
index (`pos`, base-62, ties broken by id). A move rewrites only the moved items' positions, so it
merges with concurrent edits.

A list that has never been live has no Yjs state. Its state is built from the JSON under the
fixed client id `1`. Two people opening such a list at once therefore build byte-identical
histories, which merge into one copy rather than two.

### The saved body

The body keeps the plain JSON above, which every reader can use, and gains one top-level field:

```jsonc
"relay": { "seq": 41, "state": "<base64 of Y.encodeStateAsUpdate>" }
```

`seq` is the highest relay number whose updates (and every earlier one) the state contains. A
body whose plain fields disagree with its own `state` was written by something that does not keep
the state. On load the plain fields win: the correction is worked out against the saved state
alone and sent on as an edit, so it never undoes anyone's unsaved work.

A version conflict on save is merged, not reported: both copies are CRDT states. The client
reads the newer body, merges it in, and saves the union. A list never sends a forced save: the
version guard's conflict is dropped before the merge, so if the merge fails the next save conflicts
again and merges again. Only the user's own edits mark the list dirty, so an open list does not
save on every keystroke someone else makes.

### The relay (`src/relay/`, migrations `00164` and `00168`)

`GET /api/v1/relay/{fileId}?token=<jwt>` upgrades to a WebSocket of JSON text frames. Every
`data` field is base64 of `encryptFile(kind ‖ payload, fileKey)`, the existing v0 secretstream
format with a fresh header per frame. The first plaintext byte is the kind: `1` for a Yjs update,
`2` for presence. Because no new primitive is involved, the other crypto implementations need no
change to read these frames. They must use this envelope when they edit lists.

| Client → server | Answer |
|---|---|
| `{"t":"hello","since":N,"epoch":E}` | `sync` (every update after N, and `head`), `gap` or `epoch`. Lists leave `epoch` out |
| `{"t":"update","id":"c1","data":…}` | `ack` with its `seq`; the other sockets get `update` |
| `{"t":"compact","through":N}` | `compacted`; updates ≤ N are deleted |
| `{"t":"awareness","data":…}` | relayed to the other sockets as `awareness` with `conn` and `from`; never stored |

The server's `relay_updates` table stores `(file_id, seq, sender_id, ciphertext)`, and
`relay_heads` stores `(last_seq, compacted_through, epoch)` per file. Updates are numbered and broadcast
under one per-file lock, so every socket sees them in log order. A socket that falls behind the
broadcast channel is resent from the log. Every database call runs on the blocking pool, the
per-file lock included, so a write waiting on SQLite's busy timeout never stalls an async worker.
A catch-up reads the head and the updates in one transaction, so a compaction between them cannot
leave a hole that should have been a `gap`.

- **Access** is Drive's: owners and editors write, and anyone else who can open the file follows
  read-only. A socket re-reads access every minute, and before a write if its last check is more
  than 5 s old. Losing access closes the socket with code 1008, which the client takes as final.
  A check that fails (a database error) is not a refusal: it answers 503 at connect, and closes an
  open socket with 1011, and the client reconnects. Lists, diagrams (SVG ones too) and Word
  documents and templates are relayed, and all of those editors use it. Another kind joins
  through `RELAYED_MIME_TYPES` in `src/relay/state.rs`.
- **Limits**: 1 MiB per update and 16 KiB per presence message. Writes are refused (`LOG_FULL`)
  at 5,000 updates that have not been compacted, until a client compacts.
- **Gaps**: a `hello` from below `compacted_through` gets `gap`. The client reloads the body,
  merges it in, and resumes from `max(body seq, compacted_through)`. After three gaps in a row it
  stops and asks for a reload. If the reload itself fails, the client drops the socket and
  reconnects with backoff.
- **Errors**: `INTERNAL` (the server could not read or store) is temporary. The client keeps the
  update, reconnects with a backoff that a sync does not reset, and resends the outbox once synced.
  `LOG_FULL` keeps the update until `compacted`. `WRONG_EPOCH` means "say `hello` again" (below). Any other refusal of an update is final.
- **Compaction** is client-side, because only clients can read state. A client compacts through
  `seq` after every successful save, since the body it just saved holds every update up to `seq`.

A file deleted for good takes its rows with it (`delete_live_rows` in
`src/drive/filesystem/repository.rs`), and so does a purged account (`worker/src/purge.rs`).

#### Epochs

Lists are only ever written through live editing. A document or diagram can also be rewritten by a
phone, a synced folder, Word, or restoring a version. Updates made to the old content mean nothing
on top of the new one, so each log belongs to an **epoch**: the file's `contentVersion` when its
live state was started from the plain content. Everybody who opens the same rewritten file works out
the same number, with nothing to agree on first.

- A client saves its epoch and the `contentVersion` it expects its save to get (the current one plus
  one, as every content write adds one) inside the encrypted body. On opening, a body whose recorded
  version isn't the file's was written by something else, or has no live state: the client starts a
  fresh one, and its epoch is the file's version. Otherwise it carries on with the recorded epoch.
- An editor's `hello` with a later epoch than the log's empties the log, starts it from 1 again, and
  sends `{"t":"epoch","epoch":E}` to the sockets on the old one. They get nothing more until they
  have loaded the file again and said `hello`. The epoch can't be later than the file's version
  (`BAD_EPOCH`), and never goes back.
- A viewer's `hello` with a later epoch starts nothing. The viewer gets an empty `sync`, and hears
  updates once an editor starts that epoch.
- An update or `compact` from a socket on another epoch is refused with `WRONG_EPOCH`. Presence is
  only passed between sockets on the same one.
- Updates of the old epoch that no saved body holds are dropped with it. The browser that made them
  still has them, and its next save is refused as stale, so the client must handle them there.

### The client (`apps/web/src/lib/relayClient.ts`)

`RelayClient` tracks `seq`, which only moves over numbers it holds contiguously, since an `ack`
can beat an earlier broadcast. It keeps an outbox of unacknowledged updates, resent after a
reconnect; a CRDT ignores duplicates. It reconnects with backoff, reading the access token again
on each connect. The list editor's undo is a `Y.UndoManager` over the user's own origin, so
undoing never takes back someone else's edit. Presence shows who else is here and which item each
person has open. A window answers a connection's first presence message with its own, so someone
who opens the list sees who is already there at once rather than at the next 20 s heartbeat.

A viewer or commenter (`canEdit` false, from the `/info` role) gets the list read-only: edits,
undo and saving are off, nothing is sent to the relay, and item details open with their fields
disabled. Others' edits still arrive live.

`e2e/tests/lists/list-live-editing.spec.ts` runs the whole path in a browser: one account in two
browser contexts, with presence, edits both ways, concurrent adds converging, merge on save, and
no typed text in relay frames or the stored file.

## Phones

Lists are a section of the Notes apps on iOS and Android (#398). An open list there is run by the web's own
code, `lists/editor/phoneSession.ts` over `live.ts` and `RelayClient`, bundled as one script. The app does the
requests, the socket, the encryption, the storage and the screen. `specs/lists/README.md` is the contract.

A list is kept on the phone, encrypted with its own key like the stored file. It opens and can be changed without
a signal. What wasn't sent goes out when the list is opened again, or when the app next has a connection: first
over the relay, so an open window shows it at once, then into the stored list. Changes merge as they do between
two browsers.

A new list needs a connection, since its key has to be registered. Tags and other properties are kept, and
can only be changed on the web.

## Not yet

Server-side due-date reminders (which E2EE rules out without a client-side
scheduler), and search inside item text (client-side only).
