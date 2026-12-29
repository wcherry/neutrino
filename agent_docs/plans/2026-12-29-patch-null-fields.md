# Plan: `null` clears a field in a PATCH (#407)

## Summary
A patch request tells "leave it alone" (field missing) from "clear it" (`null`) with an
`Option<Option<T>>`. Serde reads both as the outer `None` unless the field names a deserializer, so
several documented `null`s returned 200 and changed nothing. They now work.

## Affected Repos
- `neutrino` only. No response shape, route or migration changes.

| Request | Fields |
|---|---|
| `PATCH /drive/files/{id}` | `folderId` (move to the top level) |
| `PATCH /drive/folders/{id}` | `color` |
| `PATCH /drive/{files,folders}/{id}/share-link` | `expiresAt` |
| `PATCH /teams/{id}` | `description`, `avatarColor`, `avatarEmoji` |
| `PATCH` a team page | `icon`, `coverImage`, `parentPageId` |
| `PATCH` a slide theme | `backgroundImage`, `gradientBackground` |

A client that sent one of these `null`s by accident would now have it obeyed, so every client was
checked. None does: the web app, iOS Drive's Files extension and Windows Drive send it to mean
exactly this, and the rest leave the fields out.

An access token limited to some folders gets a 403 for `folderId: null`, as it already did for other
moves out of reach. Before, the request returned 200 and moved nothing.

## Tasks
1. `src/shared/double_option.rs`: one shared deserializer, replacing the private copies in
   `calendar/tasks/dto.rs` and `drive/sharing/dto.rs`.
2. Use it on every `Option<Option<_>>` request field in the table above.

## Test Plan
- Unit: requests parsed from JSON, for `null`, missing and (for files) a real folder.
- Manual:
  1. Web Drive: open a folder, **Move** a file to My Drive. It leaves the folder.
  2. Share a file by link, set an expiry, then remove it. Reopen the dialog: no expiry.
  3. Team settings: clear the description, save, reload. It stays empty.

## Not covered
`PATCH /drive/folders/{id}` has no `parentId` at all, though the web app and the iOS Files extension
send one, so moving a folder that way does nothing. That is a separate bug: it needs an ownership
check and a guard against moving a folder into itself.
