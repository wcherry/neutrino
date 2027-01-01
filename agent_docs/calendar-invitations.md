# Calendar invitations and replies

Issue #405. Code: `src/calendar/invitations/`, tables from migration `00174`; web in
`app/(apps)/calendar/invitations.tsx` and the public page `/invitation`.

## Inviting is asked for

An event's `attendees` are a list of addresses and always were: imports, connected calendars, CalDAV
clients and older apps write them, and none of that may send anybody mail. Someone is invited only
when a request says `inviteGuests: true` (create, update, or "this and following"). The web form
has a box for it: ticked for guests added there, not ticked for ones that came with the event.

Once invited, a guest is told of later changes and of a cancellation without asking again, whoever
makes the change, CalDAV included.

## Two kinds of guest

**The address belongs to a Neutrino account** that has verified it (an unverified account could
otherwise collect invitations meant for the address's real owner). They get a notification, and an
email about it under their notification settings, and answer in the calendar's Invitations list. The
event goes into their default calendar only once they say yes or maybe. Putting it there at once is
what makes calendar spam work.

Their copy follows the organiser's event. They can change which calendar it is in and whether it
shows them as busy; anything else is refused with `403 NOT_THE_ORGANIZER`. Deleting the copy says no.

**Anyone else** gets an email with a calendar file (`.ics`, `METHOD:REQUEST`, later `CANCEL`) and
links for yes, maybe and no. The email goes to one guest and names no other guest.

- The link is `/invitation#t=<token>&r=<reply>`. The token is the invitation's id with an HMAC, and
  comes after the `#` so that it reaches no server log; the page sends it in `X-Invitation-Token`.
- Opening the link answers nothing. Mail scanners open links, so the page asks for a click.
- Each email also has a link that stops invitations from this server to that address.

### Why a mail program's own Yes button does not count

There is no mailbox that reads replies; running one would mean receiving and parsing mail from
anyone. The file therefore says `RSVP=FALSE`, so most programs show no reply button. If one is used
anyway, its reply goes to the organiser's own mailbox (the `Reply-To`), where a person can read it,
but Neutrino does not record it. The email says to use its links.

## Sending

`engine` runs every few seconds and works only from rows, so a restart loses nothing. It compares
what each guest was last told with how the event stands now, waits 30 seconds for edits to settle,
and tries a failed email six times, further apart each time. After that the organiser sees "Could
not be reached".

Limits against spam:

| Limit | Value |
|---|---|
| Emails an organiser can cause in a day | 200, or `INVITATION_DAILY_LIMIT` |
| Emails one address gets in a day | 30 |
| Guests on an event | 100 |

What goes over a daily limit waits; it is not dropped.

## Not covered

- A reply is for the whole series. A guest cannot decline one occurrence, and nobody can be invited
  to one occurrence only (`400`). A change to one occurrence does reach guests.
- "This and following" carries the guests and their replies over to the new series.
- Guests cannot propose another time or invite others.

## API

| Route (under `/api/v1/calendar`) | |
|---|---|
| `GET /invitations` | The user's invitations to things still to come |
| `POST /invitations/{id}/reply` | `{"reply": "accepted" \| "tentative" \| "declined"}` |
| `GET /invitation-link`, `POST /invitation-link/reply`, `POST /invitation-link/stop` | The same by the token in `X-Invitation-Token`, signed in or not |

An event carries `guests` (address, reply, failed) for its organiser, and `invitation` (who invited,
the user's reply) on a guest's copy. A cancelled invitation answers `410 INVITATION_WITHDRAWN`.
