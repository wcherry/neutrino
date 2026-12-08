# Lists app

A simple list-making app on the web. A list is a native Drive file. It is end-to-end
encrypted like Notes and edited live by everyone it is shared with, using an encrypted Yjs
relay that does not exist yet and that this work adds (see "Phase 3").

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

The design sketch in `end-to-end-encryption.md` ("Real-time editing"), built for real:

1. The client keeps the list in a `Y.Doc` that mirrors the JSON body. Each local update is
   encrypted with the file's DEK (XChaCha20-Poly1305, the same AEAD as file chunks) and sent.
2. The server (`src/relay/`) stores opaque `(file_id, seq, sender, ciphertext)` rows in an
   append-only `encrypted_updates` table, forwards them over a WebSocket to the file's other
   subscribers, and never decodes them. Access is the file's own ACL: read to subscribe,
   write to send.
3. On join, a client loads the encrypted file body (the snapshot), then the updates after its
   `snapshot_seq`, and decrypts and applies them.
4. Compaction is client-side, because only clients can read state. When the log passes N
   updates, a writer saves the merged state as the file body with `snapshot_seq`, and the
   server deletes updates at or below it.
5. Awareness (cursors, who is here) goes through the relay encrypted too, and is never stored.

The relay is deliberately not list-specific, so Notes can move onto it later. The format of
an encrypted update is a wire-format change in the sense of rule 5 of the root `CLAUDE.md`. iOS
and Android do not edit lists yet, but they must use this envelope when they do.

## Not yet

Mobile apps, server-side due-date reminders (which E2EE rules out without a client-side
scheduler), and search inside item text (client-side only).
