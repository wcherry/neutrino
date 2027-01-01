# Personal access tokens (#361)

A **personal access token** (PAT) lets an agent or script act for one account with **scoped,
resource-bound** access: read one calendar, manage one task list, list and read one Drive folder,
write reports into another. It is the supported way for automation to reach Neutrino. Before PATs
an automated client had three bad options: a browser login (full access and a 900 s token), an app
password (CalDAV only, every calendar), or nothing for E2EE content.

PATs are **deny by default**. An endpoint answers a PAT only after it opts in, names the
permission it needs, and checks the resource.

## 1. The token

### Table: `personal_access_tokens` (migration `00162_auth__…`)

| Column | |
|---|---|
| `id` | UUID |
| `user_id` | owner |
| `name` | "Home assistant agent", ≤ 100 chars |
| `token_prefix` | the first 12 characters of the token (`ntp_` + 8), shown in the list |
| `token_hash` | hex SHA-256 of the whole token |
| `scopes` | JSON array of `{ "permission": "...", "resources": "*" \| ["id", …] }` |
| `agent_public_key` | base64url X25519 public key; required when any scope is `drive:read` or `drive:write` |
| `expires_at` | nullable. The UI defaults to 90 days. The API accepts `null` (never). |
| `last_used_at`, `last_used_ip` | written at most once a minute per token |
| `created_at`, `revoked_at` | |

### Format

`ntp_<id>_<secret>`. `<id>` is the row's UUID as 22 base62 characters and `<secret>` is 32 random
bytes as 43 base62 characters. The `ntp_` prefix is greppable, so secret scanners and log
redaction can find tokens. The token is shown **once**, in the create response.

The secret is 256-bit random, so a single SHA-256 is enough. Lookup goes by the embedded id, then
compares the hash in constant time, with no cache and no Argon2.

### Presenting it

* `Authorization: Bearer ntp_…` on `/api/v1`.
* HTTP Basic on `/dav`, with the account email as the user and the token as the password.
* **Never** in `?token=`. The JWT extractor's query fallback rejects anything starting with `ntp_`,
  so a PAT can't end up in an access log.

### Lifecycle

* Create, list and revoke: `POST|GET /api/v1/auth/access-tokens`, `DELETE /api/v1/auth/access-tokens/{id}`.
  These take `AuthenticatedUser`, so a PAT can never mint or revoke a PAT.
  `GET /api/v1/auth/access-tokens/routes` lists every endpoint open to tokens (from `PAT_ROUTES`)
  for the Settings UI.
* An expired or revoked token answers `401` with code `PAT_INVALID`.
* "Sign out everywhere" and password reset revoke every PAT. A disabled, locked or deleted
  account's tokens stop working, because every request re-checks the user row.
* Revoking deletes the token's `pat:{id}` file key refs (§4).

## 2. Scopes

| Permission | Resources | Grants |
|---|---|---|
| `calendar:read` | calendar ids or `*` | calendars list (filtered), events, changes feed, reminders (see below) |
| `calendar:write` | calendar ids or `*` | create, update and delete events and their occurrences; reminders on those events |
| `tasks:read` | task list ids or `*` | task lists (filtered), tasks in a list in scope |
| `tasks:write` | task list ids or `*` | create, update, complete, delete and reorder tasks, and add or remove list membership, all within lists in scope |
| `drive:list` | folder ids (subtree) | folder contents, file and folder metadata |
| `drive:read` | folder ids (subtree) | everything in `drive:list`, plus download content and this token's own file key (needs an agent key) |
| `drive:write` | folder ids (subtree) | upload and new versions into the folder, create subfolders, rename, trash only (needs an agent key) |
| `notes:read` / `notes:write` | folder ids | aliases, normalised to `drive:read` / `drive:write` when stored |

Rules:

* `write` does not imply `read` for calendars and tasks. The UI offers "read" and "read & write"
  and stores both permissions.
* `drive:read` implies `drive:list`. `drive:write` implies nothing more: an agent that writes
  reports but never reads anything back gets only `drive:write`.
* `*` is not allowed for Drive scopes. A Drive scope names folders.
* A reminder is reached through what it belongs to. One linked to an event follows the event's
  calendar. One linked to a task follows the task's lists under `tasks:read` / `tasks:write`. A
  standalone reminder needs `calendar:*` with resources `*`.
* A task is reached when **any** of its lists is in scope. A task in no list needs resources `*`.
* Creating an event or a task with a token must name the target: `calendarId`, or `listId` (an
  additive field on `POST /calendar/tasks`), unless the scope is `*`. "The default calendar" is
  whichever one the owner picked, which may not be one the token can write to.
* Creating or editing calendars and task lists, sharing, share links, keys, sessions, the account,
  admin and PATs are **never** grantable.
* Every scoped id must belong to the owner when the token is created. A folder or calendar deleted
  later is simply not found.

### Folder subtrees

A folder scope covers the folder and everything below it **as it is now**. Every Drive check walks
the item's current ancestry. A file moved out of a scoped folder disappears from the token, and
one moved in appears. A moved-in file can't be opened until the owner seals it (§4), which is the
same rule folder links follow.

## 3. Enforcement

### Principals

`src/auth/access_tokens/principal.rs`:

```rust
pub enum Principal { User(AuthenticatedUser), Token(TokenPrincipal) }
```

* **`AuthenticatedUser` refuses PATs.** A bearer or query token starting with `ntp_` answers `403
  PAT_NOT_ALLOWED`: "This endpoint can't be used with an access token". Every existing endpoint
  stays closed to tokens, and nothing has to remember to check.
* A handler opts in by taking `Principal` instead, and calls
  `principal.require(Permission::CalendarRead)` for the coarse check. It then calls
  `principal.allows(Permission::CalendarRead, &calendar_id)`, or uses a filter, for the resource.
  A user principal passes every check.
* Out-of-scope resources answer **`404`**, the same as another user's, so a token learns nothing
  about what it can't see.

### The route registry and its test

`src/auth/access_tokens/routes.rs` holds `PAT_ROUTES` (handler, method, path, permission), the list
of every opted-in endpoint. Three things use it:

1. **`every_route_open_to_tokens_is_declared_and_documented`** scans `src/**/api.rs` for handlers whose arguments include
   `Principal`. The test fails if one is missing from `PAT_ROUTES`, or if `PAT_ROUTES` names a route
   no handler takes a `Principal` on. This plays the role `noPlaintextWrites.test.ts` plays for E2EE.
   The same test checks that each listed handler's `#[utoipa::path]` declares
   `("pat_auth" = ["<permission>"])`.
2. OpenAPI: so each opted-in path shows the `pat_auth` scheme with its permission as the scope.
3. `GET /auth/access-tokens/routes`, for the UI.

Calendar and task resource lookups live in `calendar::token_scope`.

### Rate limit

A token bucket per token id, held in memory: 600 requests a minute by default
(`PAT_RATE_LIMIT_PER_MINUTE`), then `429` with `Retry-After`. It is checked in the PAT
authentication path, so it applies to REST and CalDAV alike.

## 4. E2EE: the agent key

Drive content is end-to-end encrypted, so an agent needs its own key pair. This works the way
folder links do (#321):

* **The agent's key pair is generated off the server.** The Create dialog takes either a pasted
  X25519 public key (base64url, 32 bytes), or a key the browser generates. In the second case the
  browser offers `neutrino-agent-key.json` for download once the token exists, and then forgets
  it. The private key never reaches the server. The file (`@neutrino/e2e-crypto` `agentKey.ts`):
  `{ "type": "neutrino-agent-key", "version": 1, "keySubject": "pat:…", "publicKey", "secretKey" }`,
  both keys base64url without padding. An agent opens a key from `GET /drive/files/{id}/key` with
  `crypto_box_seal_open(encryptedFileKey, publicKey, secretKey)`.
* **Recipient subject `pat:{token id}`**, stored in `file_key_refs.user_id`, exactly as folder
  links store `guest:{link id}`. Key version is always `1`. An agent key is never rotated in place:
  a new key means a new token.
* **Existing files.** `GET /auth/access-tokens/{id}/unkeyed-files` pages through encrypted files
  under the token's `drive:read` folders that have no `pat:` key ref yet. The owner's browser opens
  each DEK and seals it to the agent key with the existing `POST /drive/files/{id}/key/share`. The
  web does this right after creating the token (`sealAgentKeys` in `@neutrino/api-drive`), when the
  owner's key is unlocked, and each token's row in Settings has the same action. Moving something
  into a folder an agent covers runs it too (`sealLinksCoveringFolder` handles links and agents).
* **Files added later.** `GET /drive/folders/{id}/key-recipients` adds recipients of kind `"agent"`
  for every live token whose `drive:read` covers the folder. Every writing client already seals a
  new file to everyone in that list, or will once it fans out (§4.1).
* **Files the agent writes.** The agent encrypts locally and uploads into a scoped folder. The
  upload's `encrypted_file_key` field is the DEK **sealed to the owner** (with the owner's
  `keyVersion`), because the file lands in the owner's Drive and that field is the uploader-account's
  copy. The agent stores its own copy with `PUT /drive/files/{id}/key`, which is filed under
  `pat:{id}` when the caller is a token, and seals to every other `key-recipients` entry with
  `POST …/key/share`. A token's `key-recipients` lists the owner (with their active key) as well,
  so an agent can always find it. The owner can always open what an agent wrote. `POST …/key/share`
  from a token is accepted only for a recipient that `key-recipients` lists for the file's folder:
  a token never shares a file onward.
* **Reading.** `GET /drive/files/{id}/key` from a token returns the copy filed under `pat:{id}`,
  never the owner's. Permission checks treat a `pat:{id}` subject as `viewer` inside its live
  `drive:read` folders, so the owner's `key/share` to it passes the usual "recipient has access"
  check, and fails outside them.
* **Revoking** deletes every `pat:{id}` key ref. Owner key rotation doesn't touch agent wraps.
* `drive:list` needs no key. File and folder names are plaintext server-side. `encrypted_metadata`
  is returned as stored and stays opaque without a key.
* Calendar and tasks are plaintext server-side (`caldav.md`), so their scopes need no key.

The agent's crypto is the existing sealed box (`crypto_box_seal` to an X25519 key) and the
existing NEB1 file format. **No wire format changes.** Agents decrypt the same bytes the other
clients do. Sealing a DEK to a link or an agent is the same `crypto_box_seal` every client already
uses for its own key (`end-to-end-encryption.md`, "Folder links"). What's new is one more recipient
subject, `pat:`.

### 4.1 Client fan-out

`key-recipients` is a server list, so a client that honours it seals to folder links and agents
alike. Before #361 only the web did. The Drive clients and Notes were brought level in the same
change, one PR per repo, branch `feature/personal-access-tokens`:

| Client | Where |
|---|---|
| web | `api-drive/src/client.ts`, `sealToFolderRecipients` (already). The kind union gains `'agent'`; `sealLinksCoveringFolder` also seals to agents after a move. |
| shared, Apple | `neutrino_shared_ios` `NeutrinoCrypto/FolderKeyRecipients.swift`: `sealNewFile(fileID:dek:folderID:…)` |
| iOS Drive | `E2EEUploader.finish`, which reopens the DEK from the pending-key record, so collected background transfers are covered |
| iOS Notes | `NoteContentService.createNote` |
| iOS Docs | `DocContentService`, for a new document and for a picture put in one |
| iOS Sheets, iOS Slides | `SheetContentService` / `SlideContentService`, on create and when a file that had no key is given one |
| macOS Drive | `SyncEngine.upload` through `DriveAPIService.sealToFolderRecipients` |
| shared, Android | `neutrino_shared_android` `NeutrinoApi.sealToFolderRecipients` / `keyRecipients` |
| Android Drive | `Uploader.upload` (`Transfers.kt`) |
| Android Docs, Sheets, Notes | `DocContentService`, `SheetContentService`, `NoteContentService`: the same places as iOS |
| Atlas | `neutrino_atlaskit` `DriveVaultRemote.create` |
| Windows | `neutrino-core` `Engine::seal_to_folder_recipients`, after `upload_new` |

Each client caches a folder's list for a minute, so a batch of uploads asks once.

Fan-out is best effort in every client, as on the web. The file is already stored and the uploader
can open it. A wrap that didn't reach the agent shows up in `unkeyed-files`, where the owner's
Settings page picks it up.

### 4.2 Drive endpoints open to tokens

| Permission | Endpoints |
|---|---|
| `drive:list` | `GET /drive/folders/{id}` (contents), `GET /drive/files/{id}/info`, `GET /drive/files/{id}/metadata` |
| `drive:read` | the above, plus `GET /drive/files/{id}` (content) and `GET /drive/files/{id}/key` |
| `drive:write` | `POST /drive/files/upload`, `PUT /drive/files/{id}/autosave` (new content), `PUT /drive/files/{id}/key`, `POST /drive/files/{id}/key/share`, `GET /drive/folders/{id}/key-recipients`, `POST /drive/folders`, `PATCH /drive/folders/{id}`, `DELETE /drive/folders/{id}`, `PATCH /drive/files/{id}`, `DELETE /drive/files/{id}` (trash) |

The scoped folder itself is the edge of the token's reach. A token can't rename, move or trash it,
or put anything at the Drive root. Every whole-Drive listing (`/drive/files`, `/recent`,
`/starred`, search) stays closed. Checks are in `drive::token_scope`.

## 5. CalDAV

`/dav` accepts a PAT as the Basic password, told apart from an app password by its `ntp_` prefix.
The email must be the token owner's. The token then:

* sees only calendars in its `calendar:read` scope and task lists in its `tasks:read` scope, in the
  home listing, `PROPFIND`, `REPORT` and the sync collection. Any other collection is `404`. The
  inbox (tasks in no list) needs `tasks:read` with `*`. A sync report doesn't mention objects last
  seen in a collection the token can't reach;
* is refused `PUT`, `DELETE` and `MOVE` (source or destination) on a collection it can only read,
  with `403`;
* is always refused `MKCALENDAR`, `PROPPATCH` and `DELETE` of a collection (`403`). Making,
  renaming and deleting calendars and lists is never grantable, as on REST.

A write-only token sees nothing over CalDAV: a client has to list a collection before it writes
to it. Every token request writes an audit row with action `DAV <METHOD>`.

App passwords are unchanged.

## 6. Audit

### Table: `audit_events` (migration `00163_audit__…`)

A platform-wide table. PATs are its first writer; other actors can follow.

| Column | |
|---|---|
| `id` | |
| `user_id` | the account acted on |
| `actor_type` | `pat` (later `user`, `admin`, …) |
| `actor_id` | the token id |
| `action` | `METHOD route-pattern` for REST, `DAV METHOD` for CalDAV |
| `resource_type`, `resource_id` | what the handler said it touched, when it said |
| `status` | HTTP status |
| `ip` | client address (through `ClientIpSource`) |
| `created_at` | |

A middleware on `/api/v1` (`audit::record_token_requests`) writes a row after every request that
carried a token, including refused ones. The handler's checks (`ensure`, `record`) name the
resource. Rows are kept 90 days (`AUDIT_RETENTION_DAYS`), and a daily task in the server purges
older ones. `GET /auth/access-tokens/{id}/activity` pages through a token's
rows for its Settings view.

Drive activity: an upload by a token records `pat:{id}` as the actor, and the activity feed shows
the token's name ("uploaded by *Home assistant agent*").

## 7. Settings → Access tokens

In the Security tab (`settings/AccessTokensSection.tsx`, form in `AccessTokenForm.tsx`, choices to
scopes in `accessTokenScopes.ts`).

The list shows each token's name, prefix, a one-line scope summary, when it was made, its expiry,
and when and where it was last used. Each row has three actions: activity (pages of audit events),
"give access to files already in its folders" (only for tokens with an agent key, and only while
the owner's key is unlocked), and revoke.

The create form has a name, an expiry (7 / 30 / 90 (default) / 365 days, or never), and one row
each for Calendar, Tasks and Drive:

* Calendar and Tasks are none, read, or read & write. Read & write sends both permissions. Each is
  over every calendar or list (`*`, which includes ones made later) or the ticked ones.
* Drive is none, names only (`drive:list`), read, or read & write. It applies only to folders
  ticked in a tree that opens one level at a time.

Read or write on Drive adds an agent-key step: generate a key here, or paste the agent's own public
key. The token is shown once, with the API base and, for calendar or tasks scopes, the CalDAV
sign-in. A generated key is downloaded from the same panel. Leaving without downloading it asks
first.

### The connection string

Beside the token, the created panel shows a **connection string**: one line an agent can take
instead of the token, the API address and the key file separately (`agentConnection.ts`).

```
ntpc1_<base64url, no padding, of UTF-8 JSON>
{ "v": 1, "api": "<origin>/api/v1", "token": "ntp_…",
  "keySubject": "pat:…", "publicKey": "…", "secretKey": "…",     // only when this browser made the key
  "folders": [{ "id": "…", "permissions": ["drive:write"] }] }    // every folder a Drive scope names
```

It holds the token and, when present, the agent's secret key, so it is shown once like the token
and never stored. Copying it counts as taking the key: leaving the panel doesn't then ask about the
key file. Agents ignore fields they don't know; a new field doesn't change `v`. Nothing on the
server reads it, and it is not a key-file format the other clients open (coupling rule 5 is
untouched): it bundles the token with the same base64url keys the key file holds.

## 8. OpenAPI

A `pat_auth` HTTP bearer scheme (`ntp_…`) beside `bearer_auth`. Every path in `PAT_ROUTES` lists
both and states its permission.

## Out of scope

Docs, Sheets and Slides real-time co-editing, Photos, third-party OAuth app registration, and the
admin "disable PATs" flag and per-user admin view (not taken in v1).
