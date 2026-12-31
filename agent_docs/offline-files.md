# Files without a connection

Docs, Sheets and Notes open and edit files offline (#391). `web/apps/web/src/lib/offlineFiles.ts` is
the one place they read and save through. Another editor should use it too.

## What the user sees

- **File → Make available offline** keeps a file on this device. It needs a secure (https) address,
  because browsers only allow service workers there.
- A save that can't reach the server shows "Saved on this device" and is tried again by itself.
- A file that is open when the connection goes is held too, without having been kept. That copy is
  deleted once its edits are sent.
- Off the editors, a notice lists the kept files while offline, and any edits that were refused.

## What is stored

IndexedDB `neutrino_offline`, store `copies`, one record per file (`packages/offline`):

| Field | |
|---|---|
| `content`, `info` | The file's bytes and details at one version, encrypted as they are on the server |
| `key` | The file's key **sealed to the user's own public key**, never raw |
| `kept` | The user asked for it; otherwise it goes when `unsent` does |
| `unsent` | A whole newer body, the version it was made to (`basedOn`), and which tab holds it |

`info` holds the file's name in readable form, as the server does. Records belong to one user id.
Signing out deletes them all, and asks first if there are edits that can't be sent. A session that
expires doesn't delete them.

## Rules

- **Only "no answer" counts as offline** (`isUnreachable`): a network failure or a 502, 503 or 504. A
  refusal such as 403 or 409 is an answer and is never papered over with a copy.
- **A save never overwrites a newer file.** An unsent save goes out with `basedOn` as its expected
  version. A 409 marks it `refused`, and opening the file settles it: a document merges both sides, a
  spreadsheet and a note ask which copy to keep.
- **Unsent edits are opened first**, even with a connection. Otherwise the next save would lose them.
- **An open file is saved only by its editor.** `holdOpen` takes a Web Lock, and the background sync
  (`syncOffline`) leaves locked files alone.
- **`VersionConflictDialog`'s `onReload` must call `discardUnsent`**, or the reload opens the edits the
  user just gave up.
- A new file key is never made while the server can't say whether there is one.

## Opening the app itself

The service worker (`public/sw.js`) never caches `/api`. Once a file is kept, the page asks it to
fetch everything in `offline-files.json`, about 22 MB, which the build writes
(`scripts/list-offline-files.mjs`: add a page there to open it offline). After a deploy it does so again.

`authApi.getProfile` answers with the last profile seen when the server can't be reached, so being
offline doesn't look like being signed out.

Tests: `offlineFiles.test.ts`, `packages/offline`, and `e2e/tests/cross-cutting/offline-editing.spec.ts`.
