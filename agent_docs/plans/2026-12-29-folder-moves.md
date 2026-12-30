# Plan: Folders move when asked to (#408)

## Summary
The web app and the iOS Files extension move a folder with `PATCH /drive/folders/{id}` and a
`parentId`. The server had no such field, so it answered 200 and moved nothing, and the web app said
"Folder moved". The web app also dropped the `null` that means the top level.

## Affected Repos
- `neutrino`: server and web app. `neutrino_drive_ios_mobile` already sends the right request, so
  its installed versions start working once the server is deployed.

## Tasks
1. `UpdateFolderRequest.parentId`: `null` = top level, missing = unchanged.
2. `FilesystemService::move_destination`, one check for every move (`PATCH` folder, `PATCH` file,
   `bulk/move`). The destination must be a live folder of the caller's own (404), and a folder may
   not go into itself or anything inside it (400). A bulk move is refused whole. The caller's own id
   means the top level, as it does when listing.
3. Access tokens: the destination must be inside the token's folders, as for a file.
4. Shared-link guests use the same path instead of a separate move followed by a rename.
5. Web: send `null` for the top level, and leave the folders being moved out of the picker.

## Behaviour change
`bulk/move` and a file `PATCH` used to accept any destination id: a trashed folder, someone else's,
or one that never existed, which left the item out of sight. They now return 404. Every client picks
from the user's own folders, so none relies on the old behaviour.

## Test Plan
- Unit: `drive::filesystem::service::tests`, the token test in `drive::link_folders::tests`, and
  `web/apps/web/src/__tests__/drive/moveFolder.test.tsx`.
- Manual:
  1. Web Drive: folder menu > **Move to** > another folder. It leaves the listing and is in the
     other folder, contents included.
  2. Move it back to My Drive.
  3. Select a file and a folder together and **Move to** another folder. Both move.
  4. iOS Files app: move a folder in Neutrino Drive, then check it in the web app.
