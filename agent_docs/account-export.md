# Exporting an account

**Issue:** #396. **Where:** Settings → Account → Download your data.

The files are encrypted and the server has no keys, so nobody but the user can export them. The
export therefore runs in the browser: it reads each file, decrypts it, and saves it.

## What is saved

| Path | What |
|---|---|
| `Drive/…` | Every file, in its folder. Docs, Sheets and Slides are stored as Office files and notes as Markdown, so they are saved as they are. |
| `Photos/<year>/<month>/…` | Pictures and videos that are in no folder, which is where the Photos apps put them. One in a folder stays in it, so no file is saved twice. |
| `photos.csv` | For each photo, wherever it is saved: the date, albums, place, camera, starred, archived. |
| `files.csv` | When each file was created and changed. A browser can't set the dates of a file it writes to a folder. |
| `Calendars/*.ics`, `Tasks/*.ics` | One file for each calendar and task list, and one for reminders. |
| `Calendars/saved places.csv` | The places tasks remind at. |
| `README.txt` | What is here, each file that couldn't be saved and why, and what is left out. |

Three kinds of file are converted (`lib/accountExport/convert.ts`): lists to Markdown, diagrams to
SVG (a picture for each page, each still holding the diagram for Neutrino to open), and drawings to
OpenRaster. A note's pictures are stored as Drive ids; they become links to the exported files.

**Left out**, and named in the README: the locked folder, the trash, earlier versions, files owned by
others (shared files, team spaces), comments outside documents, shortcuts, tags, people and settings.

## Where it is saved

- **A folder**, in browsers with `showDirectoryPicker` (Chrome, Edge). Each export makes its own
  `Neutrino export <date>` folder in the one chosen and never writes over an earlier one.
- **ZIP files** of about 250 MB, in every browser. A larger file gets a ZIP to itself.

## Carrying on after an interruption

A folder export keeps `unfinished-export.json` in the folder: which Drive files are done and where.
Choosing the same folder again continues it. The file is removed at the end.

A ZIP export keeps the same list in IndexedDB, and adds to it only when a ZIP has been handed to the
browser. Files that were in an unfinished ZIP are fetched again. The browser doesn't say whether a
download was kept, so "Start again" is offered beside "Continue".

While the server can't be reached the export waits, for about ten minutes, and then stops. A full
disk or a sign-out stops it at once. One unreadable file never does: it goes in the README.

## Memory

`decryptFileInPieces` (`packages/e2e-crypto`) decrypts a chunked body a chunk at a time from a
`Blob`, which the browser can keep on disk. The older layout is a single message and has to be
decrypted whole, so a very large file in it needs that much memory. Up to four files are handled at
once, and no more than 96 MB between them unless one is larger by itself.

## The server's part

`GET /api/v1/calendar/export` (`src/calendar/export.rs`) returns the `.ics` files as JSON. Calendars
aren't encrypted, and the CalDAV server already writes events and tasks as iCalendar, so it uses
those writers and merges each calendar's events into one file.
