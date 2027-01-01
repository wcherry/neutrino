# Locked photos

A locked photo appears nowhere but in the locked folder, which opens with a PIN (#372).
No app has a screen for this yet. The server side is ready for one.

It hides photos from someone looking at your screen. It isn't a second lock on the file: anyone
signed in to the account who knows a file's id can still download it, which sync relies on.

## How it works

| Call | What it does |
|---|---|
| `POST /photos/locked-folder/setup` `{pin, currentPin?}` | Sets the PIN. Changing it takes the current one, and closes the folder everywhere. |
| `POST /photos/locked-folder/unlock` `{pin}` | Returns an unlock token, good for an hour or until the server restarts. Repeated wrong PINs have to wait. |
| `PUT /photos/{id}/lock` | Locks a photo. `409` if there is no PIN yet. |
| `GET /photos/locked` | The locked folder. Needs the token. |
| `PUT /photos/{id}/unlock-photo` | Takes a photo out. Needs the token. |

The token goes in the header `X-Photos-Unlock`. Without it, `GET /photos/{id}` and its edits answer
`404` for a locked photo.

**Every other listing leaves locked photos out, with or without a token**, so a new screen can't show
one by mistake. That covers the timeline, albums, covers, people, faces, suggestions, the map,
memories, year in review, trash and free up space, and in Drive the folders, recent, starred, tagged,
trash, `GET /drive/files` and folder links. The clip of a Live Photo goes with its photo.
`src/photos/photos/locked_tests.rs` checks each one. A new query on `photos` or `files` that ends up
on a screen needs `is_locked = 0` or `file_is_not_locked()`, and a line in that test.

## Two listings still say they exist

- **A folder's own listing** gives their ids in `lockedFileIds`. A client that keeps a copy of the
  folder would otherwise take them for deleted, and remove the copies.
- **`GET /drive/files` for the whole drive, oldest first**, still includes them. That is how phones
  go through every file to seal its key again after the account's key changes. A photo missed there
  could never be opened again. Don't use that order for a screen.

## Before adding a screen

- The Mac and Windows apps must be out with support for `lockedFileIds`.
- Decide what happens when someone forgets the PIN. Today nothing resets it.
