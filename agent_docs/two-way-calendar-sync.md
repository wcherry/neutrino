# Two-way calendar sync

Issue #404. Changes made in Neutrino to the events of a connected calendar go back to the provider.
It is off until somebody turns it on, per account, in Settings → Calendar.

| Provider | Both ways |
|---|---|
| Google | yes |
| Apple, Yahoo (CalDAV) | yes |
| Outlook | yes |

Code: `src/calendar/connections/two_way/`. `engine.rs` decides what to do and knows no provider;
each provider implements `Remote` (`mod.rs`).

## What is remembered

`calendar_links` (migration `00176`) has a row for each event that is kept the same on both sides,
one for each changed or deleted occurrence included. It holds the event's id at the provider and
**two bases**: what the event was here, and what it was there, when the two last agreed.

A side that differs from its own base has changed since. Two bases rather than one because
providers rewrite what they are given (Google knows only busy and free; Outlook shortens notes).
With one base, that rewriting would look like a change by somebody and go back and forth.

## The rules

- **Only one side changed**: the other takes the change. Only the parts that changed are sent, so
  a video link or a guest list that Neutrino doesn't show is left alone.
- **Both changed**: part by part. The parts are title, notes, place, availability, and when it is
  (start, end, all-day, zone and rule together). A part both changed goes to the later change.
- **Changed on one side, deleted on the other**: the change wins. It can be deleted again; a lost
  change can't be got back.
- **Nothing changed**: nothing is written. This is why a change doesn't come back as an echo.

Before every write the event is read again and compared with the base. If it has changed there,
nothing is written until that change has been brought in. The write also carries the version that
was read (`If-Match`), where the provider honours it.

A new event is stored with its key before it is sent. If the answer is lost, the same key asks for
the same event, or the event is recognised when it comes in: never two.

**Turning it on changes nothing at the provider** except to add the events that were made here in
that calendar, which the dialog says. Where the sides differ at that moment the provider's version
is kept. A one-way Google sync stores each occurrence of a series as an event of its own; two-way
stores the series, so turning it on or off reads everything again and replaces one with the other.
Reminders set on those single occurrences go with them.

## Repeating events

- One occurrence changed or deleted here becomes that instance's change there.
- "This and following" ends the old series and creates a new one.
- Moving a whole series moves its changed occurrences. At the provider each is still where it was:
  that time goes back to being an ordinary occurrence if the series still has one then, and is
  deleted if not. The server expands rules (the `rrule` crate) for this alone.

## Moving between calendars

Out of the provider's calendar: deleted there, and the event is Neutrino's own. Into it: created
there. An event moved out *before* two-way sync was turned on stays as it was, following the
provider one way.

## What can't be changed

An event the account may not change (somebody else's meeting whose organiser doesn't allow it, a
locked event) is `readOnly: true` in responses, and writes to it are 403, as in a read-only
calendar. Clients show it so.

If a provider refuses a change anyway, the event is put back here as it is there, and the account
in Settings says so (`writeError`). Limits and server errors are not refusals: they are tried again.

`GET /calendar/calendars` has `twoWay` on each calendar. The phones let people change a synced
event only when it is true: they never offered an edit that wouldn't reach the provider.

## Apple and Yahoo

A CalDAV server keeps a file per event; a series, its deleted dates and its changed occurrences are
one file. `two_way/caldav.rs` reads the file, replaces the lines that a change is about, and writes
it back with `If-Match`. Alarms, guests and whatever else is in it stay as they were, and times stay
in the zone they were written in, even one that only the file explains.

- **Ids.** An event is its `UID`; an occurrence is `UID#20261006T190000Z`, when it was to start. Both
  are what one-way sync used, so turning two-way sync on finds the rows that are there. A file is
  asked for by its path (`calendar_links.href`). One that isn't there any more is looked for in
  every calendar before the event counts as deleted: moving an event to another calendar moves it.
- **Reading** is all of it every time, as one-way sync does. A change that was made there comes in
  with the 15-minute sweep or "Sync now".
- **An occurrence that was changed and is ordinary again** is just not in the file any more
  (`Pull::whole_series`).
- **Moving or re-dating a series** drops the changed and deleted occurrences from its file, since
  they are named by when they were to start, and writes them anew. What only the file knew about
  one of them (an alarm of its own, a guest's answer for that day) goes.
- **Which calendar.** Every calendar of the account is in one calendar here, so a new event goes to
  the account's first one that can be written to. Changed events stay where they are.
- **Read-only**: events in calendars that this account may only look at (`current-user-privilege-set`),
  meetings that somebody else called, and single occurrences of a series it wasn't invited to.
- **Guests** are told by the server, if it does that for changes made in its own apps. Neutrino
  raises `SEQUENCE` when an event moves, so that their calendars know which version is newer.

There is no further permission to ask for: an app password can always write.

## Outlook

`two_way/outlook.rs`, over Microsoft Graph v1.0. Much of what matters here Microsoft doesn't
document, so the code relies on as little as it can:

- **Reading.** `calendarView/delta` says which events may have changed, and each is then read whole:
  a series with `cancelledOccurrences` and `exceptionOccurrences`. An id that a delta says is gone and
  that nobody here knows may be a deleted occurrence, so every known series is read again. With no
  changes a sync is one request.
- **A delta link goes on covering the time it was first asked about.** The saved cursor starts with
  a date, 180 days on, after which everything is read afresh.
- **Ids.** An occurrence is `<series id>#20261006T190000Z` here. Outlook's own id for it changes when
  it does, and a deleted one has none.
- **Repeat rules** are converted in `recurrence.rs`, both ways. Outlook can't say every rule (the 1st
  and the 15th of each month, for one): an event with such a rule stays only in Neutrino, and
  Settings says so. A series there that repeats in a way we don't know is read-only.
- **Zones** come by their Windows names; `windows_zones.rs` has the IANA zone of each, from CLDR.
- **A deleted occurrence can't be brought back** in Graph. It is deleted here again, and Settings
  says so.
- **`If-Match` isn't documented** for events, so it isn't used. The event is read just before it is
  written, which leaves a moment in which a change to *the same part* there could be written over.
- **Notes** are asked for as text. Writing them replaces the formatted ones, so they are only
  written when it is the notes that changed: a meeting's join link lives there.
- An event's id changes when it is moved to another calendar in Outlook. It counts as deleted, since
  only the default calendar is synced.

Permission is `Calendars.Read` at first, and `Calendars.ReadWrite` when two-way sync is turned on.
Accounts connected before this have both.

## When

`ConnectionsService::run_sender` looks every 10 seconds for two-way accounts with a changed event.
It looks rather than being told, so nothing that writes events needs to know about this. The
15-minute sweep and "Sync now" both read and send. One sync of an account runs at a time.

## Permission

Connecting Google asks only to read events (`calendar.events.readonly`). Turning two-way sync on
asks for `calendar.events`. Accounts connected before this asked for full access from the start, so
they are not asked again (`calendar_connections.can_write`). `openid email` is asked for too: the
address is how Neutrino tells "the same account again" from another one.

**Before deploying**, add `calendar.events.readonly`, `calendar.events`, `openid` and `email` to the
scopes of the Google Cloud project's consent screen. Google may ask for the app to be verified again.

## Signing in again

To the same account: two-way sync stays on, and changes made in the meantime are sent. To another
account: it is off, and nothing known about the first account's events is used, so they can't be
looked for or deleted in the second.

The `state` of a sign-in is a one-time random value that the server keeps for an hour. It used to
name the user, and the callback believed it: anybody could have put their own Google account on
somebody else's Neutrino, which two-way sync would have turned into a copy of their calendar.
Restarting the server ends the sign-ins under way.

## Limits

- Guests are never sent from here. Neutrino has its own invitations (`calendar-invitations.md`).
- Google's primary calendar only, as before.
- Changes to an event of a *previous* account that is still in the calendar stay in Neutrino.
- Tentative and out of office go to Google as busy. The others know them.
