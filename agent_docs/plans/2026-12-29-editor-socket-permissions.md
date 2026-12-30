# Plan: Editor sockets check who may open the file (#381)

## Summary
The Docs, Diagrams, Sheets and Slides sockets accepted any valid sign-in, whoever the file belonged
to. The Docs and Diagrams sockets send the whole document on connecting, so any signed-in user who
knew a file's id could read it and change it. All four now follow Drive's own rules.

## Affected Repos
- `neutrino` only: server and web app. No other client uses these sockets.

## Tasks
1. `src/shared/live_access.rs`: one gate for the four sockets. No access, no such file and a file in
   the trash are all 404. Owners and editors write; anyone else who can open the file follows.
   Access is read again every minute, and before a write if the last check is over 5 seconds old.
   Losing access closes the socket with 1008.
2. The editors don't reconnect, so a check that *fails* (a busy database) keeps the last answer for
   up to 5 minutes, then closes with an error. New connections get a 503 meanwhile.
3. The relay uses the same rules instead of its own copy.
4. Docs and Diagrams tell a follower so before sending any content (y-protocols' permission denied).
   Web: they send no changes, are never elected the writer, and Docs is not editable for them. A
   follower who was shown the stored file from their own copy drops it when the room's arrives, or
   the document would appear twice.

## Test Plan
- `src/shared/live_access_tests.rs`: real connections to all four sockets.
- `web/apps/web/src/__tests__/collab/soloSync.test.ts`: following without edit access.
- Manual, with two accounts:
  1. Share a document as **viewer**. Open it as the viewer first, then as the owner. The viewer sees
     the text once, sees the owner's typing, and can't type.
  2. Make them an **editor** and reload: both can type.
  3. With both open, stop sharing. The other person's cursor disappears within about a minute.
  4. Repeat 1 with a diagram.

## Limits
- Someone made an editor while the document is open has to reload to start editing.
- Docs and Diagrams still keep readable text on the server; that is #382.
