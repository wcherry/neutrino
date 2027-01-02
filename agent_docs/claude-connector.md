# The Claude connector

Lets Claude, in chat or in Claude Duet, use a person's Neutrino account through a **custom
connector**: they paste `https://<server>/mcp` into Claude, sign in to Neutrino, choose what
Claude may do, and can see and stop it in Settings → Security → Connected apps.

It reads the calendar, reminders and tasks, adds and changes them, deletes them (a separate
permission, off unless ticked), and sees names of files and folders in the folders ticked.

What is in files, documents and notes is not planned. It is end-to-end encrypted: for Claude to
read it, the server or Anthropic would have to hold a key.

## Connecting

Plain OAuth 2.1 with PKCE, as MCP asks. `src/connector/`.

| | |
|---|---|
| `POST /mcp` without a token | `401`, `WWW-Authenticate: Bearer resource_metadata="…"` |
| `GET /.well-known/oauth-protected-resource[/mcp]` | names this server as the one to ask |
| `GET /.well-known/oauth-authorization-server` | where the rest is |
| `POST /mcp/register` | says which client id to use; stores nothing |
| `/connect` (web page) | sign in, see who asks, choose, Connect or Cancel |
| `POST /mcp/token` | code → tokens, refresh token → new tokens |
| `POST /mcp/revoke` | the app disconnecting itself |

The page talks to `/api/v1/auth/connections`, which takes a signed-in session only.

**Only Claude, and apps on the same computer, can be connected.** The code goes only to Claude's
two callback addresses or to `http://localhost`, `127.0.0.1` or `[::1]` on any port, which is what
Claude Code uses (`app_at` in `service.rs`). With an open list, anyone could send people a "Connect
Claude to Neutrino" link that gave *them* the calendar. For the same reason the page names the app
from where the answer goes, never from what the app calls itself. Another assistant means another
line in `app_at`.

So a client id has nothing to say, and every app gets the same one. There is no table of
registered clients to fill up.

**This is not `/api/v1/oauth`,** which our own apps sign in with. Its tokens are whole sessions.
Never point a connector at it.

## Tokens

One row per connection in `connector_connections` (migration 00179), which starts as an approved
code that lasts five minutes.

* `ntc_…` access token, one hour, good only at `/mcp`. Every other endpoint refuses it, and `/mcp`
  refuses sessions and personal access tokens.
* `ntcr_…` refresh token, replaced each time it is used. A connection unused for 90 days ends.
* Only SHA-256 hashes are stored.

New tokens are worked out from the old refresh token with a server secret. An app that never got
the answer, or asked twice at once, therefore gets the same new tokens instead of being thrown
out. Once the new ones are in use and a minute has passed, the old one turning up again means
somebody holds a copy, and the connection ends. A code used twice ends it too.

A connection also ends when it is disconnected in Settings, with "Sign out everywhere", and with a
password reset. A disabled, locked or deleted account's stop working at once.

Scopes, the limit of 600 requests a minute and the activity log are those of personal access
tokens (`personal-access-tokens.md`). In `audit_events` the actor is `connector` and the action is
the tool's name.

What a connection may be given is `PERMISSIONS` in `service.rs`: `calendar:` and `tasks:` with
`read`, `write` and `delete`, and `drive:list`. `calendar:delete` and `tasks:delete` exist for
connections alone. A personal access token is refused them, because its `write` has always deleted
too. Unlike there, `write` here does not delete.

A connection keeps what it was given. To change that, the person disconnects and connects again.
One made before a tool existed doesn't have it.

## `/mcp`

Each request is answered whole, in JSON, and nothing is kept between two: no sessions, no streams.
`mcp.rs` is written by hand because so little of the protocol applies.

Both kinds of client are served, since Anthropic doesn't say which Claude is:

* the current version, `2026-07-28`: every request names its version in `_meta` and in headers
  that must agree;
* `2025-11-25`, `2025-06-18` and `2025-03-26`, which open with `initialize`.

A request from a web page of another site (`Origin`) is refused.

## Tools

In `tools/`. Each checks its permission and what was ticked with the code the API uses, and a
connection lists only the tools it can use.

| Tool | Needs | |
|---|---|---|
| `list_calendars`, `list_events` | `calendar:read` | |
| `create_event`, `update_event` | `calendar:write` | |
| `delete_event` | `calendar:delete` | |
| `list_reminders` | `calendar:read` | a task's reminders also need `tasks:read` |
| `create_reminder`, `update_reminder` | `calendar:write` | the same with `tasks:write`; one of its own needs all calendars |
| `delete_reminder` | `calendar:delete` | the same with `tasks:delete` |
| `list_task_lists`, `list_tasks` | `tasks:read` | |
| `create_task`, `update_task` | `tasks:write` | finishing a task is `update_task` |
| `delete_task` | `tasks:delete` | |
| `list_folder`, `find_files` | `drive:list` | names, types, sizes and dates; locked files left out |

What the writing tools do differently from the API, because an assistant guesses where an app
doesn't:

* **Times.** A time without an offset is refused unless `time_zone` is given, never taken for UTC.
  What repeats at a time needs the time zone.
* **Repeating events.** A change or deletion must say `occurrence` or `whole_series`. An
  `occurrence` the event doesn't have is refused; the service would make an event out of it. A whole
  series can be moved to another time of day, not to other days.
* **Notes.** Only the first 500 characters are shown, so longer ones can be added to but not
  replaced.
* **Guests.** Nobody can be invited. Guests who were already invited do hear of a change.

`list_events` works out repeating events itself, with their changed and cancelled occurrences, as
the calendar shows them: an assistant left to read a repeat rule gets days wrong. It gives at most
200 events and the first 500 characters of notes.

Rules for a new tool, from Anthropic's directory: a title, `readOnlyHint` or `destructiveHint`,
reading and changing in separate tools, a name of at most 64 characters, and no tool that passes
on any request. Text in events may come from other people, and the server's instructions say to
treat it as information.

## Putting it live

1. `PUBLIC_URL` must be the address people paste, without `/mcp`, and its certificate must cover
   it. For the hosted service that is `https://www.getneutrino.app`: the bare `getneutrino.app`
   has a certificate for another name (2026-12-31), and Claude would refuse it.
2. A proxy in front must pass on `/mcp`, `/connect` and `/.well-known/oauth-*`, and the
   `Authorization`, `WWW-Authenticate` and `Mcp-*` headers.
3. Check: `curl -i https://www.getneutrino.app/mcp` answers `401` with a `www-authenticate` line
   that names the same address.
4. In Claude: Settings → Connectors → Add custom connector, with the address. Then ask "What's on my
   calendar this week?", in chat first and then in Duet.

Not checked by any test here: Claude itself, and Duet.

## Tests

`src/connector/tests.rs` (who can be connected, codes, renewals, both protocols, activity),
`src/connector/tools_tests.rs` (what each tool reaches and changes),
`web/apps/web/src/__tests__/connect/`, and `e2e/tests/settings/connected-apps.spec.ts`, which
connects as an app on this computer would, through the browser.
