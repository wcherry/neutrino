# Autosave after a "changed somewhere else" conflict (#413)

## Problem

When a file changed elsewhere, the first save was refused with a warning, and the next save was sent
with `force`, whoever started it. Autosave runs seconds later, so it overwrote the newer file. The
server also rewrote the newer version's bytes in place, so it was gone from the history too.

## What changes

- **Nothing is saved until the user chooses.** After a refusal `useContentVersionGuard.check()` throws
  the refusal again. `VersionConflictDialog` asks: Reload, or Keep my copy. Only the second sends
  `force`, once. Used by Docs, Sheets, Slides, Notes, Diagrams and Drawing. Lists merges instead, and
  is unchanged.
- **Leaving** through Back (or a link, in Sheets) stays on the page if its save is refused this way.
- **Co-editors are not a conflict.** Everyone in a live session saves the same file, and the old
  `force` hid that they refused each other. They now announce saves on their socket
  (`MESSAGE_SAVED` = 4: the version held before, the version made), relayed only from people who can
  write. A refused save waits up to 3 s for such a message, then saves again with the merged content.
  - Docs and Diagrams: everyone holds the room's copy, so any announced version counts.
  - Sheets and Slides: only if the editor held the version that was saved over. Otherwise it has not
    seen some change, and is asked.
- **A forced save is a new version** on the server, so the copy it replaces stays in the history.
- **The guard only learns versions whose content is in the editor.** Slides and Notes took the
  version from file details refreshed in the background, so the next save overwrote content the user
  had never seen.
- Notes put the text from before the last save back on screen when the window got focus again.
- Sheets' named versions now update the guard, and restoring a version in Docs reloads the page.

## Known limits

- Someone who leaves a live session through a link, within seconds of an edit, saves after their
  socket has closed. The others may then be asked although it was a co-editor.
- A session with a tab from before this release in it can ask in the same way.
- Sheets shares cell edits live, but not column widths, charts or formatting rules. As before, the
  last of two co-editors to save decides those.

## Checking by hand

1. Open a document in two windows signed in as different people, with one window offline
   (devtools). Edit and save in the online one, then edit in the other and bring it back online. It
   asks; wait a minute, and the newer file is still there.
2. Choose "Keep my copy". The file is yours, and Version history has the other one.
3. Repeat with "Reload". You get the other copy.
4. Repeat for Sheets, Slides, Notes, Diagrams and Drawing. In each, press Back while the change is
   unsaved: you stay and are asked.
5. Two people type in the same spreadsheet, deck, document and diagram for a minute. Nobody is asked.
6. In Notes, edit, wait for "Saved", switch to another window and back. The edit is still there.
