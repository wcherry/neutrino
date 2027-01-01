# Neutrino Passwords — feature specification and roadmap

Status: **proposed** (#400). Nothing is built yet. This document defines the product, the encryption
design, the server and client surfaces, and a phased plan. §9 gives each decision and its
recommended answer, and §11 has the first issues, ready to open once §9 is agreed.

Neutrino Passwords is the platform's password manager. It stores logins, cards, identities, secure
notes and (later) passkeys. It autofills them in browsers and on iOS, and shares them with people
and Team Spaces. The server never sees any of it in plaintext.

It is built on the client-only keyring (`client-only-key-architecture.md`) and adds nothing that
weakens it. The rule that matters most for every later decision in this doc:
**no key material, wrapped or otherwise, that a password could unlock is ever stored on the
server** (D1 of that document). Most password managers have a master password whose wrapped key
sits on their server. Neutrino deliberately does not, and the gaps that creates are covered in §3.

---

## 1. Goals and non-goals

### Goals

1. **Feature parity with mainstream password managers** for individuals and small teams
   (1Password, Bitwarden, Apple Passwords, Proton Pass): the item types, generator, TOTP, autofill,
   import/export, health report, sharing, secure send and emergency access listed in §2.
2. **Zero-knowledge on the server.** The server stores ciphertext, membership, revision numbers
   and timestamps. It cannot read item titles, URLs, usernames or tags.
3. **One identity for the whole platform.** The keyring, recovery kit, device pairing and
   key-pinning that Drive, Notes and the other apps use also unlock Passwords. There is no second
   master secret for the user to manage or lose.
4. **Fast, offline-capable clients.** The entire vault syncs incrementally and is searched
   locally. Autofill works without the network.

### Non-goals (v1)

- Android and Windows native clients. The browser extension covers desktop browsers on every OS.
- Automatic password rotation on third-party sites.
- Enterprise SSO/SCIM provisioning, travel mode, SSH agent.
- A server-side recovery path for a user who has lost every device and their recovery kit. That
  path is impossible by design (D1).

---

## 2. Features

Each feature carries the phase that delivers it (§8). Features marked **parity** are present in
every mainstream manager. Users will treat their absence as a defect, not as a scope decision.

### 2.1 Items

| Type | Fields | Phase |
|---|---|---|
| **Login** (parity) | title, username, password, URLs (each with a match rule), TOTP secret, notes, custom fields, password history, passkeys | 2 (passkeys 8) |
| **Secure note** (parity) | title, Markdown body (`@neutrino/markdown`) | 2 |
| **Payment card** (parity) | cardholder, number, expiry, CVV, PIN, brand (derived client-side) | 2 |
| **Identity** (parity) | name, address, email, phone, date of birth, passport/licence/ID numbers | 2 |
| **Bank account** | bank, account/routing/IBAN/SWIFT, PIN | 3 |
| **Wi-Fi** | SSID, password, security type; renders a join QR code | 3 |
| **API credential / software licence** | key, secret, host, expiry, licensee | 3 |
| **SSH key** | private key (generated or imported), public key, fingerprint, comment | 9 |

Common to every type:

- **Custom fields:** text, hidden (masked, copyable), boolean, date, URL.
- **Tags** (hierarchical with `/`) and **favourites**. Tags replace folders. A login belonging to
  "Work/AWS" and "Billing" is the common case, and folders force a single choice.
- **Attachments:** encrypted files up to 100 MB per item, counted against the user's storage quota
  (phase 3).
- **Password history:** every previous password with the date it changed, kept inside the
  encrypted item.
- **Item revision history:** the last 20 saved versions of the whole item, restorable (phase 2).
- **Trash:** soft-delete with a 30-day restore window, then permanent erase by the worker.
- **Duplicate detection** on save and on import (same normalised domain + username).

### 2.2 Password generator (parity, phase 2)

- **Random:** length 8–128 (default 20); upper/lower/digits/symbols toggles; minimum counts per
  class; exclude ambiguous characters (`Il1O0`).
- **Passphrase:** EFF large wordlist (7,776 words, bundled, not fetched); 3–20 words (default
  5); separator; capitalise; append digit.
- **PIN:** 4–12 digits.
- **Username generator:** random word + number, or a plus-address of the user's email
  (`name+site@domain`).
- Shows entropy in bits and a strength meter. Uses the CSPRNG only (`sodium.randombytes_uniform`
  and `SecRandomCopyBytes`) with rejection sampling, so there is no modulo bias. `Math.random` is
  banned from the package by lint.
- Every generated password goes into a local generator history (last 50, encrypted in the user's
  personal vault). This covers the user who generates a password on a sign-up page and closes
  the tab before saving.
- The generator is available in the app, in the item editor, in the browser extension's inline
  menu, and on iOS through the AutoFill extension.

### 2.3 One-time codes (parity, phase 2)

- Stores `otpauth://` URIs (TOTP, SHA-1/256/512, 6/8 digits, custom period) and Steam Guard codes.
- Adding a code: scan a QR code (camera on iOS, screen-capture or image paste on web and in the
  extension), paste a URI, or type a secret.
- Shows a live code with a countdown. Autofill copies the code to the clipboard after filling the
  password, which is the step that makes TOTP storage worth having.
- RFC 6238 computed client-side. `src/auth/totp.rs` serves Neutrino's own account 2FA and is
  **not** reused: this computation must never run on the server.

### 2.4 Autofill (parity)

| Surface | Mechanism | Phase |
|---|---|---|
| Chrome, Edge, Firefox, Brave | MV3 browser extension | 5 |
| Safari (macOS/iOS) | Safari Web Extension built from the same codebase | 9 |
| iOS apps and Safari | AutoFill Credential Provider extension (`ASCredentialProviderViewController`) | 4 |
| iOS passkeys | `ASPasskeyCredentialRequest` (iOS 17+) | 8 |
| macOS native apps | See open decision §9.4 | 9 |

Behaviour required on every surface:

- **Matching** defaults to the registrable domain (eTLD+1 from the Public Suffix List, bundled and
  refreshed with releases). Per URL the user can choose: host, exact, starts-with, regex, never.
  `accounts.example.co.uk` must never match `evil.co.uk`, which naive "last two labels" matching
  does.
- **No silent fill.** Filling needs a user gesture: a click in the inline menu, a keyboard shortcut
  or a QuickType tap. Fill-on-page-load is not offered. It turns any XSS on a matching site into
  credential theft.
- **No fill into a less secure context:** a login saved for `https://` will not fill on `http://`
  without a confirmation. Cross-origin iframes need confirmation naming the frame's origin.
- **Save and update prompts:** the extension detects a submitted login form or a password change
  form and offers to save the credentials or update the existing item. The previous password goes
  into password history.
- **Clickjacking resistance:** the inline menu renders in an extension-origin iframe, not in the
  page DOM. It ignores clicks while the iframe is not fully visible or while the page has applied
  opacity/transform tricks to it. DOM-based clickjacking against password manager extensions was
  publicly demonstrated in 2025, and this is the class of fix that resisted it.
- **Fill identities and cards** into checkout and address forms, mapped through `autocomplete`
  attributes first and heuristics second.

### 2.5 Security dashboard — "Health" (parity, phase 3)

Computed entirely on the client from the decrypted vault. Nothing about health leaves the device
except the k-anonymity prefix in the breach check.

- **Weak:** zxcvbn score ≤ 2 (`@zxcvbn-ts/core` on web, a Swift port on iOS).
- **Reused:** the same password on more than one item, grouped.
- **Breached passwords:** Have I Been Pwned *Pwned Passwords* range API. The client sends only the
  first 5 hex characters of the SHA-1 and sends `Add-Padding: true`. On by default, can be
  disabled, and see §9.2 for whether the request goes direct or via our server.
- **Old:** unchanged for more than 1 year (configurable).
- **2FA available but not stored:** matched against a bundled snapshot of the 2fa.directory
  dataset.
- **Insecure URLs:** saved `http://` login URLs.
- **Expiring:** cards and licences expiring within 60 days.
- Each finding links straight to the item with the generator open.
- **Email breach monitoring** (does this address appear in a breach?) is **phase 9 and opt-in**.
  It needs a paid HIBP key held by the server and reveals the monitored addresses to it.

### 2.6 Sharing (parity, phase 6)

- **Vaults** are the unit of sharing. Every user has one personal vault, which can never be shared.
  They can create any number of shared vaults ("Family", "Ops on-call").
- **Members:** people (by account) and Team Spaces (`team-spaces.md`). Roles:
  - `viewer` — read and autofill.
  - `editor` — create, edit and delete items.
  - `manager` — also add or remove members and rename or delete the vault.
- **Invitations must be accepted.** A shared vault does not appear among a user's autofill
  candidates until they accept it. The invite shows the inviter's key fingerprint
  (`pinning.ts`).
- **Sharing a single item** moves or copies it into a shared vault. A separate single-item
  sharing path would duplicate the whole membership model for one row.
- **Revocation rotates the vault key and re-encrypts every item** (§4.4). The UI then lists the
  items the removed member could see, under the heading "they may have copied these — change
  them". This is the honest limit of revoking anything that has already been decrypted.
- "Hide password from viewers" (autofill-only sharing) is **not offered**. In an end-to-end design
  a member who can autofill a password can read it. Offering the toggle would promise something
  the cryptography cannot enforce. Bitwarden's equivalent is a UI convention. We prefer to say so.

### 2.7 Secure Send (phase 7)

A one-time link carrying a text secret or a file (≤ 100 MB) for someone **without** a Neutrino
account.

- The link is `https://<host>/send/<id>#<key>`. The key lives in the fragment, which browsers do not
  send to the server.
- Options: expiry (1 hour–30 days, default 7 days), maximum views (default 1), optional password
  (Argon2id on the client, added as a second key share, so the server never sees it), and hide
  the sender's email.
- The sender sees view count and can revoke at any time. Expiry and view limits are enforced by
  the server, which is trusted for *that* (a hostile server could serve the ciphertext again). It
  still cannot read it.

### 2.8 Emergency access (phase 7)

A user names a trusted contact who can request access after a waiting period (1–30 days). During
that period the grantor is emailed (`shared/mail.rs`) and can deny. Levels: *view* (read-only copy)
or *takeover*. Takeover is out of scope. *View* is the only level in v1.

On setup the grantor's client boxes each of their vault keys to the contact's pinned public key (§4.2). The
server holds those boxes and releases them after the waiting period. **The server is trusted
for the timing:** a compromised server colluding with the contact can release early. That is the
same trust Bitwarden's design places in its server, and it is stated in the setup UI.

### 2.9 Import and export (parity)

**Import** (phase 2, parsing entirely client-side; the file never reaches the server):

| Source | Format |
|---|---|
| Chrome / Edge / Brave | CSV |
| Firefox | CSV |
| Safari / Apple Passwords | CSV |
| Bitwarden | JSON (unencrypted and password-protected) |
| 1Password | 1PUX, CSV |
| LastPass | CSV |
| Dashlane | CSV |
| Proton Pass | JSON/CSV |
| KeePass | KDBX 4 (phase 9) |
| Any FIDO Credential Exchange (CXF) source | phase 8 |

The importer shows a preview, a duplicate report and per-row errors before writing anything.

**Export** (phase 2):

- Encrypted Neutrino JSON (Argon2id over an export passphrase).
- Plaintext CSV and JSON, behind a confirmation that says plainly what a plaintext file is.
- Bitwarden JSON for portability.
- CXF in phase 8.

Team Space policy can disable export from shared vaults (§2.11), with the limit stated there.

### 2.10 Lock, unlock and session hygiene (parity, phase 2)

- **Auto-lock** after an idle timeout (default 15 minutes; options from 1 minute to never), on
  system sleep and on browser close. When locked, decrypted vault keys and items are dropped from
  memory.
- **Unlock** reuses the platform's keyring unlock: WebAuthn PRF or local passphrase on web, Face ID
  or Touch ID on iOS. A locked vault stays locked even if the keyring session in another Neutrino
  tab is open (§4.5).
- **Clipboard clearing** after 30 seconds (configurable). On iOS it uses
  `UIPasteboard.setItems(_:options:)` with `.localOnly` and `.expirationDate`, so the value does not
  travel by Universal Clipboard.
- **Reveal** of a hidden field re-masks when the window loses focus.
- **Screen-capture protection** on iOS item detail views (blank snapshot in the app switcher).

### 2.11 Teams and administration (phase 6)

Shared vaults may belong to a Team Space (`team_id`). Team owners get a **Passwords policy** panel:

| Policy | Enforced by |
|---|---|
| Minimum generator settings (length, classes) | Client (advisory) |
| Disable Secure Send for team members | Server (endpoint refuses) |
| Disable export of team vaults | Client (advisory) |
| Require account 2FA to join team vaults | Server |
| Vault key rotation on member removal (always on, not a toggle) | Client + server |

"Advisory" is written in the panel itself. A client is software the member controls, and the
server cannot see what it decrypts, so no end-to-end design can stop a determined member from
exporting what they can read.

The activity log records metadata only: vault created, member added or removed, item created,
updated or deleted (ids, not contents), Send created, emergency access requested. **Reads are not
loggable**, because sync fetches the whole vault, and the log does not pretend otherwise.

### 2.12 Search and organisation (parity, phase 2)

- Instant local search over title, username, URL host, tags and custom-field names. Never search
  passwords or hidden-field values.
- Filters by type, tag, vault, favourites, health finding and "has TOTP".
- Sort by title, last used, last modified or created.
- Keyboard-first web UI: `/` to search, `⌘C`/`⇧⌘C` to copy username/password, `⌥⌘C` to copy the
  TOTP code.

---

## 3. Threat model

### What the design protects against

| Adversary | Outcome |
|---|---|
| Database dump or stolen backup | Ciphertext, membership graph, item counts, revision timestamps. No item contents and **nothing to grind**: there is no password-derived blob server-side (D1). |
| Hostile or compromised server, passive | Same as above, plus access timing. |
| Hostile server serving a substituted public key at share time | Blocked by TOFU pinning (`pinning.ts`); a changed key interrupts sharing. |
| Hostile server handing out a vault key of its own making, for a personal vault, a shared vault or a rotation | Blocked: a vault key is boxed *from* a known member (§4.2). Anyone can seal to a public key, and the server knows everyone's. |
| Hostile server swapping ciphertexts between items or vaults | Blocked: the AEAD additional data binds vault id, item id and revision (§4.3). |
| Hostile server replaying an old item revision | Detected: clients keep the highest revision seen per item and reject a regression. |
| Hostile server inventing a vault and sharing it to a victim (phishing items) | Requires the victim to accept an invitation showing the inviter's fingerprint (§2.6). The server cannot add items to an existing vault, because it does not hold the vault key. |
| Phishing site | eTLD+1 matching, no silent fill, no fill into http or unexpected iframes (§2.4). |
| Shoulder-surfing / unattended device | Auto-lock, re-mask, clipboard expiry, snapshot protection. |

### What it does not protect against, stated plainly

- **Malware on an unlocked device.** It can read what the user can read. No password manager
  defends this.
- **A member working with the server.** Every member of a shared vault holds its key. A viewer who also
  controls the server could write items that others accept. Roles are enforced by the server, not by
  the cryptography.
- **An old copy served to a new device.** A client notices a revision or key epoch that goes backwards
  only if it has seen the newer one. A device signing in for the first time has nothing to compare
  with. The app shows when a vault last changed, which is what a person can check.
- **A hostile server withholding data.** The server can refuse to serve an item or claim it was
  deleted. Clients detect a missing item they previously held (the local cache retains it) but
  cannot force the server to serve it.
- **Metadata.** The server learns how many items each vault holds, their approximate sizes
  (bucketed, §4.3), when they change, and who shares with whom. If favicons are enabled, it also
  learns which domains the user has items for (§9.3).
- **Identity keyring compromise = vault compromise.** Passwords adds a local lock on top of the
  platform keyring (§4.5) but not an independent cryptographic factor. Anyone who obtains a user's
  keyring (stolen recovery kit, compromised paired device) can unseal their vault keys from the
  server. §9.1 discusses an optional second factor.
- **Shared-keyring accessibility on iOS.** The platform keyring sits in the shared Keychain group at
  `AfterFirstUnlock`, because Drive's share extension reads it on a locked device
  (`NeutrinoAppConfig+Apps.swift`). Passwords' own Keychain items use the stricter
  `WhenUnlockedThisDeviceOnly` + biometry (§4.5). The keyring itself remains readable after first
  unlock, and that is a deliberate platform trade, not one this app can change on its own.

---

## 4. Encryption design

This section is a **new wire format**, implemented in TypeScript (`web/packages/e2e-crypto`) and
Swift (`neutrino_shared_ios/Sources/NeutrinoCrypto`) and Kotlin
(`neutrino_shared_android/neutrino-core`), and later in the browser extension (which reuses the
TypeScript package). Per platform rule 5, it is a coordinated multi-repo change. Phase 0 writes its
exact byte layout and shared test vectors before any side is coded. Windows and the Mac app have no
passwords surface, so the Rust implementation doesn't need it.

The primitives are the platform's: XChaCha20-Poly1305 IETF AEAD, `crypto_secretstream` for files,
Argon2id, BLAKE2b, all through libsodium (BouncyCastle on Android). The one addition is
authenticated `crypto_box`, over the same X25519 keys that `crypto_box_seal` uses today.

### 4.1 Key hierarchy

```
Identity keyring (existing; client-only, versioned X25519)
 └─ box ───▶ Vault key VK  (random 32 B, one per vault per epoch)
              │   stored per member: password_vault_members.vault_key_grant
              │                      + who boxed it, both keyring versions, key_epoch
              ├─ AEAD ──▶ vault metadata (name, icon, colour)
              └─ AEAD ──▶ Item key IK  (random 32 B, one per item)
                           ├─ AEAD ──▶ item payload (JSON, padded)
                           └─ AEAD ──▶ attachment key AK
                                        └─ secretstream ──▶ attachment bytes
                                           (chunked-file-encryption.md format)
```

Why a separate item key under the vault key, rather than encrypting items with VK directly:

- **Moving an item between vaults** re-wraps 32 bytes instead of re-encrypting the item, and leaves
  attachments untouched.
- **Attachments** chain from IK, so moving or copying an item never touches large blobs.
- **Revocation (§4.4)** can choose per item whether to re-key the content or only re-wrap it.

### 4.2 Granting VK to members

```
grant    = "npw/grant/v1" ‖ vault_id ‖ sender_id ‖ recipient_id ‖ u32be(key_epoch) ‖ VK
stored   = nonce24 ‖ crypto_box_easy(grant, nonce24, recipient_public_key[v], sender_secret_key[w])
```

Ids are the 36 ASCII bytes of a lower-case UUID everywhere in this section.

**Why this isn't the `file_key_refs` pattern.** Drive seals a file's key with `crypto_box_seal`, which is
anonymous: whoever knows a public key can make a valid one, and the server knows them all. For a file
that does no harm, because a wrong key fails to open what is already there. A vault is different: its
key also encrypts *what is saved next*. With anonymous sealing, a hostile server could show a new device
an empty personal vault, or announce a "rotation", under a key it picked itself, and then read every
password saved from then on. `crypto_box` proves which secret key made the grant.

A client accepts a grant only if:

1. It opens, and the ids and epoch inside are the ones it was asked about.
2. **Personal vault:** the sender is the user, and the sender's public key is the one in the client's *own*
   keyring, never one from the server.
3. **Shared vault, first grant:** the sender's key matches the pin, and the person has accepted the
   invitation that shows its fingerprint.
4. **Shared vault, a later epoch:** the sender's key matches the pin, and the sender was a manager in the
   member list the client last read. That list (`user_id`, key fingerprint, role) is part of the vault's
   encrypted metadata, so the server can't add to it.
5. The epoch is not lower than one the client has seen.

Anything else is an error the user sees, with no "continue anyway".

The row stores the keyring versions `v` and `w`. When a member rotates their keyring
(`key-rotation.md`), their own client boxes VK to its new version, from itself. Recipient keys are
checked against the local pins before boxing; a changed key blocks until the user verifies it. Pins are
kept on each device (`pinning.ts`), so each device pins for itself.

### 4.3 Item envelope

```
payload  = JSON (schema §4.6), UTF-8, padded with ISO/IEC 7816-4 to the next multiple of 256 B
aad      = "npw/item/v1" ‖ vault_id ‖ item_id ‖ u64be(revision) ‖ u32be(key_epoch)
item_ct  = XChaCha20-Poly1305(IK, nonce24, payload, aad)
ik_wrap  = XChaCha20-Poly1305(VK, nonce24, IK,
                              "npw/ik/v1" ‖ vault_id ‖ item_id ‖ u32be(key_epoch))
```

- **Binding vault id and item id** stops the server from presenting item A's ciphertext as item B
  (for instance, moving the URL of a bank login into a decoy item).
- **Binding the revision** lets the client detect replay. The client increments the revision it
  encrypts under, and the server accepts a write only if it is exactly `current + 1`.
- **Padding** hides the difference between a 40-byte Wi-Fi item and a 3 KB identity. The default
  bucket is 256 bytes. Items are capped at 64 KiB of ciphertext.
- Vault metadata (name, icon, colour, member list) uses the same shape with domain string
  `npw/vault/v1` and VK directly. It has a revision of its own.
- **Restoring an old revision** decrypts it under its own number and saves it as a new one. The stored
  bytes are never copied forward, because their additional data names the old number.

### 4.4 Revocation and vault-key rotation

Removing a member, or a manager pressing "Rotate keys", runs one atomic client-driven operation:

1. Generate VK′ and increment `key_epoch`.
2. Box VK′ to every **remaining** member (pin-checked, §4.2), and write the new member list.
3. For every item: generate a new IK′, re-encrypt the payload under IK′ with the new AAD, and wrap
   IK′ under VK′. Items are small, so a 1,000-item vault re-encrypts in well under a second.
4. Attachments are **re-wrapped only** (AK under IK′), not re-encrypted. The removed member could
   already have kept AK and the ciphertext, so re-encrypting large blobs would buy nothing against
   them. This limit is stated in the UI.
5. `POST /api/v1/passwords/vaults/{id}/rotate` submits everything in a single transaction. The
   server rejects it if any item or membership changed since the client's snapshot (`409`), and the
   client retries from fresh state.

Unlike Drive's DEK re-sealing (`client-only-key-architecture.md` §3.2), this re-keys the
content, so the removed member's knowledge of the old IKs is useless against any later edit.

### 4.5 Local lock

Unsealing VKs needs the keyring, which the Neutrino app shell may already hold for another app.
Passwords therefore keeps its own lock:

- **Web:** VKs and decrypted items live in a module-scoped store that the auto-lock timer clears.
  Unlocking needs a fresh WebAuthn assertion with user verification (or the local passphrase), even
  if the keyring session is warm. On browsers without PRF, the passphrase fallback is the existing
  `keystoreLocal.ts` path.
- **Android:** the same, with a Keystore key that needs biometrics or the screen lock for each use, in
  the Passwords app's own storage.
- **iOS:** after the first unseal the app caches VKs in a Keychain item under its own prefix with
  `kSecAttrAccessibleWhenUnlockedThisDeviceOnly` and `SecAccessControl(.biometryCurrentSet)`. The
  item lives in an access group shared only with its AutoFill extension, **not** the platform-wide
  `com.neutrino.shared` group. Autofill can then unlock offline with Face ID. A biometry change
  invalidates the cache, and the app re-derives it from the keyring.

This is a session gate, not an additional cryptographic factor (§3).

### 4.6 Item payload schema (inside the ciphertext)

```jsonc
{
  "v": 1,
  "type": "login",               // login|note|card|identity|bank|wifi|apiCredential|sshKey
  "title": "GitHub",
  "favorite": false,
  "tags": ["Work/Dev"],
  "notes": "",
  "fields": [{ "id": "…", "name": "Recovery email", "kind": "text|hidden|boolean|date|url", "value": "…" }],
  "login": {
    "username": "alice",
    "password": "…",
    "urls": [{ "url": "https://github.com", "match": "domain|host|exact|prefix|regex|never" }],
    "totp": "otpauth://totp/…",
    "passkeys": [],                // phase 8: { credentialId, rpId, userHandle, privateKeyPkcs8, counter, … }
    "passwordHistory": [{ "password": "…", "changedAt": "2026-10-15T00:00:00Z" }]
  },
  "attachments": [{ "id": "…", "name": "recovery-codes.pdf", "size": 1234, "key": "<AK, base64url>" }],
  "lastUsedAt": "…",             // updated lazily, at most once per day, to avoid revision churn
  "createdAt": "…", "updatedAt": "…"
}
```

`type` is inside the ciphertext. The server does not know which items are cards.

Unknown fields are preserved on round-trip, so an older client never silently drops data a newer
client wrote. Both implementations test this.

### 4.7 Naming collision to avoid

"Vault" was the name of the **server-side key vault** that `client-only-key-architecture.md`
deletes (`user_key_vaults`, `src/auth/keyvault/`, the removed `vault.ts`). To keep grep and code
review unambiguous, nothing in this feature uses a bare `vault` identifier. Use `password_vaults`
in tables, `src/passwords/` on the server, and `passwordVault.ts` / `PasswordVault.swift` on the
clients. The word "vault" appears only in UI copy.

---

### 4.8 What phase 0 has to pin down

- Exact bytes for the grant, the item, the item key, the metadata and the export file, with vectors that
  must open and vectors that must not (a flipped byte, a swapped id, an old epoch, a grant from the wrong
  sender, a sealed box in place of a grant).
- Argon2id costs for the export file and Secure Send, measured on the slowest phone we support.
- One Unicode form (NFC) for every typed passphrase, on every platform.

---

## 5. Server

### 5.1 Module layout

`src/passwords/` follows the layout of `src/calendar/` (`api.rs`, `dto.rs`, `model.rs`,
`repository.rs`, `service.rs` per sub-resource):

```
src/passwords/
  mod.rs
  vaults/        # CRUD, membership, invitations, rotation
  items/         # CRUD, revisions, trash
  sync/          # incremental change feed
  attachments/   # blob upload/download via the existing storage backend + quota
  sends/         # Secure Send, including the unauthenticated read
  emergency/     # emergency contacts and the waiting-period state machine
  icons/         # favicon proxy + cache (see §9.3)
  policy/        # team policy read/write
```

Mounted under `/api/v1/passwords`.

### 5.2 Tables

Append-only migrations, `NNNNN_passwords__*`, numbered when they are written (platform rule 6). SQLite's
`foreign_keys` pragma is off in this database, so no `ON DELETE CASCADE` fires: every delete names its
own rows, and so does the purge.

```sql
CREATE TABLE password_vaults (
    id              TEXT PRIMARY KEY,
    owner_user_id   TEXT NOT NULL REFERENCES users(id),
    team_id         TEXT REFERENCES teams(id),
    kind            TEXT NOT NULL CHECK (kind IN ('personal','shared')),
    encrypted_meta  BLOB NOT NULL,
    meta_revision   INTEGER NOT NULL DEFAULT 1,
    key_epoch       INTEGER NOT NULL DEFAULT 1,
    change_seq      INTEGER NOT NULL,
    created_at      TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at      TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
    deleted_at      TIMESTAMP
);
-- One personal vault per user, enforced by the database, not the service.
CREATE UNIQUE INDEX idx_password_vaults_personal
    ON password_vaults(owner_user_id) WHERE kind = 'personal' AND deleted_at IS NULL;

CREATE TABLE password_vault_members (
    vault_id          TEXT NOT NULL REFERENCES password_vaults(id),
    user_id           TEXT NOT NULL REFERENCES users(id),
    role              TEXT NOT NULL CHECK (role IN ('owner','manager','editor','viewer')),
    status            TEXT NOT NULL CHECK (status IN ('pending','accepted','removed')),
    vault_key_grant   BLOB NOT NULL,        -- §4.2
    granted_by        TEXT NOT NULL REFERENCES users(id),
    sender_version    INTEGER NOT NULL,     -- the granter's keyring entry
    key_version       INTEGER NOT NULL,     -- the member's keyring entry
    key_epoch         INTEGER NOT NULL,     -- vault-key generation
    via_team_id       TEXT REFERENCES teams(id),
    invited_by        TEXT REFERENCES users(id),
    change_seq        INTEGER NOT NULL,
    created_at        TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (vault_id, user_id)
);

CREATE TABLE password_items (
    id                 TEXT PRIMARY KEY,
    vault_id           TEXT NOT NULL REFERENCES password_vaults(id),
    wrapped_item_key   BLOB NOT NULL,
    ciphertext         BLOB NOT NULL,       -- ≤ 64 KiB, enforced
    revision           INTEGER NOT NULL,
    key_epoch          INTEGER NOT NULL,
    change_seq         INTEGER NOT NULL,
    created_at         TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at         TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
    deleted_at         TIMESTAMP            -- trash
);
CREATE INDEX idx_password_items_vault_seq ON password_items(vault_id, change_seq);

CREATE TABLE password_item_revisions (     -- last 20 per item, trimmed on write
    item_id TEXT NOT NULL, revision INTEGER NOT NULL,
    wrapped_item_key BLOB NOT NULL, ciphertext BLOB NOT NULL, key_epoch INTEGER NOT NULL,
    created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (item_id, revision)
);

CREATE TABLE password_tombstones (         -- hard deletes and moves, for sync
    vault_id TEXT NOT NULL, item_id TEXT NOT NULL, change_seq INTEGER NOT NULL,
    created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE password_change_seq (id INTEGER PRIMARY KEY CHECK (id = 1), value INTEGER NOT NULL);
```

Later phases add `password_attachments`, `password_sends`, `password_emergency_access`
and `password_team_policies`.

Revision history on rotation: the old revisions are encrypted under the previous epoch's VK. The
rotate operation **deletes** them rather than re-keying them. A removed member must not be able to
recover them by asking for history, and twenty re-encryptions per item is not worth the cost for an
audit trail they would then fail to protect.

### 5.3 Sync

The browser extension and iOS AutoFill extension must stay current without fetching the whole
vault on every wake.

- Every mutation draws the next value from `password_change_seq`, in the same transaction, and
  stamps the row. (SQLite serialises writers, so a single counter row is not a contention point
  at this scale.)
- `GET /api/v1/passwords/sync?cursor=N` returns, in one response: the user's memberships changed
  since N (including `removed`, so the client drops that vault and its keys), vaults, items and
  tombstones changed since N in vaults the user is an accepted member of, and the new cursor.
- A vault the user has newly joined is returned in full regardless of the cursor.
- Tombstones and `removed` memberships are kept for 90 days. A cursor older than that gets
  `410 Gone`, and the client does a full resync.
- `ETag` on the sync response lets an idle extension poll cheaply. Push (SSE through the existing
  `drive_events` channel) is a phase 5 optimisation, not a requirement.

### 5.4 Endpoint surface (v1)

| Method | Path | Notes |
|---|---|---|
| `GET` | `/passwords/sync` | §5.3 |
| `POST` | `/passwords/vaults` | Creates a shared vault, with the creator's own grant. The personal vault is created on first use. If two devices race, the second gets `409` with the vault that won, and uses that. |
| `PATCH` | `/passwords/vaults/{id}` | Encrypted metadata only. |
| `DELETE` | `/passwords/vaults/{id}` | Manager+, soft delete, 30-day purge. |
| `POST` | `/passwords/vaults/{id}/members` | Invite: `{user_id \| team_id, role, vault_key_grant, sender_version, key_version, key_epoch}`. For a team, one row per team member. New team members are sealed in by any manager's client on its next sync (pending-seal queue). |
| `POST` | `/passwords/vaults/{id}/accept` · `/decline` | Invitee only. |
| `PATCH`/`DELETE` | `/passwords/vaults/{id}/members/{user_id}` | DELETE is refused unless followed by a rotate in the same request body (§4.4); there is no "remove without rotating". |
| `POST` | `/passwords/vaults/{id}/rotate` | Atomic, §4.4. |
| `POST` | `/passwords/items` | `{vault_id, id (client-generated UUIDv7), wrapped_item_key, ciphertext, revision: 1, key_epoch}` |
| `PUT` | `/passwords/items/{id}` | Requires `revision = current + 1` and the current `key_epoch`; otherwise `409` with the current row. |
| `POST` | `/passwords/items/{id}/move` | Re-wrapped IK for the destination vault; payload re-encrypted for the new AAD. Writes a tombstone in the source. |
| `DELETE` | `/passwords/items/{id}` · `POST …/restore` | Trash and restore. |
| `GET` | `/passwords/items/{id}/revisions` | Last 20. |
| attachments, sends, emergency, icons, policy | | Phases 3, 7, 7, 3, 6 |

Authorization is checked once, in a `require_vault_role(vault_id, user, min_role)` helper that every
handler calls. It is the only place the role table is interpreted. `owner` is `manager` plus vault
deletion.

### 5.5 Platform integration checklist

- **No feature flag.** `catalog.rs` stays empty while Neutrino is in beta: work that isn't ready stays on
  a branch. Phases 1 and 2 are therefore built on a branch and merged together, and whether they merge
  before the external review is decision 7 (§9).
- **Personal access tokens** (`personal-access-tokens.md`) can't reach `/passwords/*`, and neither can the
  assistant's. A test asserts it.
- **Account export** (`account-export.md`) includes the vaults, decrypted on the client like the rest.
- **Content Security Policy** (`security-headers.md`): the breach check needs `api.pwnedpasswords.com` in
  `connect-src`.
- **Account purge** (`worker/src/purge.rs`) erases every `password_*` row and attachment blob for
  the user. For shared vaults, it removes the membership and leaves the vault to the remaining
  managers. A shared vault whose only manager is purged passes to the longest-standing editor.
- **Excluded from** the server search index (`src/search/`), AI features (`src/shared/ai/`), Drive
  "Recent", thumbnails and activity previews. A test asserts that no `password_*` table is
  referenced from those modules.
- **Rate limits:** unauthenticated Send reads, invitation creation, and sync are rate-limited. Failed
  Send-password attempts are client-side by construction, so no server counter applies to them.
- **No logging of request bodies** on `/passwords/*`. Ciphertext in logs is harmless, but the rule
  is simpler to audit as an absolute.

---

## 6. Clients

### 6.1 Web (`neutrino/web`)

- `packages/e2e-crypto/src/passwordVault.ts`: envelope (§4.3), VK grants, rotation,
  padding, plus the cross-implementation test vectors.
- `packages/api-passwords/`: typed API client in the style of `api-calendar`.
- `packages/password-tools/`: generator, EFF wordlist, zxcvbn wrapper, TOTP, PSL matcher, the
  importers and exporters. Framework-free so the browser extension consumes it unchanged.
- `apps/web/src/app/(apps)/passwords/`: three-pane layout (filters · list · detail), item editor,
  generator popover, Health, Settings (lock timeout, clipboard, breach check, favicons), Sharing,
  Import/Export. An entry in `navSections.ts`.
- Local encrypted cache in `packages/offline` (IndexedDB), holding ciphertext only.
  Decrypted items are never written to disk.

### 6.2 iOS (`neutrino_shared_ios` + new `neutrino_passwords_ios_mobile`)

- Shared package: `NeutrinoCrypto/PasswordVault.swift` (wire-compatible with
  `passwordVault.ts`, same vectors), `NeutrinoCore` models and API client, `NeutrinoAppConfig.passwords`:

  | Field | Value |
  |---|---|
  | slug | `passwords` |
  | keychainPrefix | `npw` (new; must not collide, per platform rule 4) |
  | oauthClientID | `neutrino-passwords-ios` (needs a seeding migration, platform rule 3) |
  | appGroupIdentifier | `group.com.neutrino.passwords` (app + AutoFill extension) |

  Editing the shared package affects all seven iPhone apps and the Mac app. Phase 4 builds at least one
  other app after the change.
- App targets: the app and the AutoFill Credential Provider extension. The extension links
  `NeutrinoCore` + `NeutrinoCrypto` only, like Drive's share extension, keeping SwiftUI weight out
  of a memory-capped extension.
- `ASCredentialIdentityStore` is repopulated after each sync with (service identifier, username,
  record id), so QuickType suggestions appear. iOS keeps those entries on-device in plaintext, which
  is Apple's model and accepted.

### 6.3 Android (`neutrino_shared_android` + new `neutrino_passwords_android_mobile`)

- `neutrino-core`: `PasswordVault.kt`, checked against the same vectors, and the API client.
- A Credential Manager provider (Android 14 and later) and an `AutofillService` for older versions and for
  apps that don't use Credential Manager.
- `NeutrinoApps` entry with prefix `npw` and client `neutrino-passwords-android` (needs a migration).

### 6.4 Browser extension (new repo `neutrino_passwords_browser_extension`)

- MV3. A service worker holds the unlocked session. Content scripts detect forms and never see
  vault keys: they request a fill for the current frame's origin and receive only that
  credential, after a user gesture.
- The inline menu and popup are extension-origin iframes (§2.4).
- Sign-in: OAuth PKCE with client `neutrino-passwords-extension` (new migration). Keyring enrolment
  is the **receiver half of the two-QR handshake** (`pairing.ts`): the extension shows QR-A, and
  the phone or web app sends. A recovery kit is the fallback. This is the first non-web client to
  need the receiver half on a desktop. It reuses `pairing.ts` unchanged.
- Keyring at rest: `chrome.storage.local`, wrapped under WebAuthn PRF where the browser exposes it to
  extensions, otherwise under a local passphrase via `keystoreLocal.ts`.
- Consumes `@neutrino/e2e-crypto` and `@neutrino/password-tools` from the web monorepo. Either
  publish them to a private registry or vendor them by build script. Choose in phase 5.

---

## 7. Testing

- **Crypto vectors:** a JSON file of fixed keys, nonces, payloads and expected ciphertexts, checked
  in to `e2e-crypto`, `NeutrinoCrypto` and `neutrino-core`, with the same test in each. A vector change
  without every side failing first is a review red flag.
- **Server:** service tests for role enforcement (each role × each endpoint), revision conflicts,
  rotation atomicity (a concurrent edit mid-rotation gets `409`), sync cursor expiry, tombstones
  and purge.
- **Adversarial tests:** swap two items' ciphertexts in the DB → both fail to decrypt with an
  integrity error, not garbage. Replay an old revision → the client rejects it. Serve a changed
  member key → sharing blocks. Serve an empty personal vault, and a rotation, whose key was sealed by the
  test itself → every client refuses both.
- **Playwright (`e2e/`):** create, edit and generate; import Chrome CSV; share to a second user and
  autofill as them; revoke and confirm the removed user's cache is invalidated; auto-lock.
- **Extension:** a fixture site suite covering iframes, http vs https, PSL edge cases
  (`*.github.io`, `*.co.uk`), SPA login forms and a clickjacking overlay page.
- **External review:** a third-party cryptography and extension review before anyone
  outside the team is offered the app (§9, decision 7).

---

## 8. Roadmap

Each phase leaves the system working. Phases 1 and 2 merge together; the rest ship one by one.
Sizes are relative (S ≈ days, M ≈ 1–2 weeks, L ≈ 3+ weeks).

| Phase | Deliverable | Repos | Size | Exit criteria |
|---|---|---|---|---|
| **0 — Spec** | Byte-level wire spec `password-vault-encryption.md`, test vectors, threat model sign-off, decisions in §9 closed | neutrino | S | Vectors pass in TypeScript, Swift and Kotlin |
| **1 — Server core** | Migrations, `src/passwords/{vaults,items,sync}` for personal vaults, purge, export, exclusion tests, OpenAPI | neutrino | M | Service tests green; sync round-trips; role matrix covered |
| **2 — Web MVP** | Personal vault; login, note, card and identity items; generator; TOTP; tags, favourites, search; trash and history; auto-lock and clipboard; import (CSV + Bitwarden + 1Password); export | neutrino | L | Playwright suite green; an imported 1,000-item vault loads and searches in < 1 s |
| **3 — Health & richer items** | Health dashboard (weak, reused, breached, old, 2FA, http, expiring); bank, Wi-Fi and API credential types; attachments; favicon proxy | neutrino | M | Health matches a reference fixture; attachments count toward quota |
| **4 — iOS** | `neutrino_passwords_ios_mobile` app + AutoFill extension; shared-package additions; `neutrino-passwords-ios` OAuth migration; root CLAUDE.md updated (repo table, rules 3 and 4) | neutrino_shared_ios, new iOS repo, neutrino | L | Autofill in Safari and a native app; offline unlock with Face ID; Notes still builds against the changed package |
| **4b — Android** | `neutrino_passwords_android_mobile` app with a Credential Manager provider and autofill service; `neutrino-passwords-android` OAuth migration | neutrino_shared_android, new Android repo, neutrino | L | Autofill in Chrome and a native app; offline unlock with a fingerprint |
| **5 — Browser extension** | Chrome/Edge/Firefox MV3; inline menu; save/update prompts; in-page generator; pairing enrolment; `neutrino-passwords-extension` OAuth migration; SSE sync push | new extension repo, neutrino | L | Fixture-site suite green; store submissions prepared |
| **6 — Sharing & teams** | Shared vaults, invitations, roles, Team Space membership, rotation on removal, policy panel, activity log | neutrino, neutrino_shared_ios, iOS app, extension | L | Removed member's next sync drops the vault and cannot decrypt new revisions; pin mismatch blocks sharing |
| **7 — Send & emergency access** | Secure Send (text + file); `/send/[id]` public page; emergency access (view) with email notifications and waiting-period sweep in `worker/` | neutrino, iOS app, extension | M | Send expiry/view limits enforced; emergency release only after the wait unless the grantor approves |
| **8 — Passkeys & CXP** | Store and use passkeys (iOS credential provider; WebAuthn interception in the extension); FIDO Credential Exchange import/export | all client repos | L | Register and sign in on webauthn.io from iOS and Chrome with a vault passkey |
| **9 — Breadth** | Safari Web Extension; macOS native autofill (§9.4); KDBX import; SSH key type; opt-in email breach monitoring | per item | M each | Per item |

**External security review** covers the encryption (phase 0's document and its implementations) before
the web app is released, and sharing and the extension after phase 6. See decision 7.

### Critical path

0 → 1 → 2 gates everything. After phase 2, phases 3, 4, 4b and 5 can run in parallel. Phase 6 needs 4,
4b and 5 first: shipping sharing to web only would leave phone and extension users seeing vaults they
cannot rotate correctly. Phase 8 needs 4 and 5.

---

## 9. Decisions to agree

Each has a recommendation. Only 1, 7 and 8 have to be settled before phase 1; the others can wait for
the phase that needs them.

1. **An optional second factor beyond the keyring.** As specified, keyring compromise is vault
   compromise (§3). A "vault passphrase" could add an independent factor without breaking D1:
   VK = HKDF(sealed share ‖ Argon2id(passphrase, salt)), with only the salt stored server-side.
   Grinding the passphrase would then need the keyring as well, so the server holds nothing
   grindable on its own. The cost is a second secret that, if forgotten, loses the vault (no
   recovery path). **Recommendation:** omit from v1, revisit after phase 6 based on demand.
2. **Breach-check routing.** Direct from the client to `api.pwnedpasswords.com` (HIBP sees the
   user's IP and 5-char prefixes) or via a Neutrino proxy (our server sees the prefixes, HIBP sees
   only us). **Recommendation:** direct by default, as most managers do. Self-hosted deployments can
   point the client at a proxy URL in config.
3. **Favicons.** A server proxy reveals to our server which domains a user has items for. That is
   real metadata for a zero-knowledge product. **Recommendation:** proxy with a 30-day shared cache,
   *off by default*, with the trade explained next to the toggle. Without it, items show a coloured
   monogram.
4. **macOS autofill.** Options: (a) ship the iOS app as a Mac app ("Designed for iPad" / Catalyst),
   which brings the AutoFill extension along almost free; (b) a native target in a new repo; (c) rely
   on the browser extension only. **Recommendation:** (c) until phase 9, then (a).
   `neutrino_drive_mac_desktop` is not the home for it, because it is a Drive sync client.
5. **Extension package distribution:** private npm registry vs vendored build. Decide in phase 5.
6. **Revision-history retention:** 20 versions is a guess. Measure storage after phase 2.
7. **When people outside the team get it.** There are no feature flags during the beta, so merging is
   releasing. (a) Keep phases 1 and 2 on a branch until the encryption has had an outside review; (b)
   merge them, marked beta, and review later. **Recommendation:** (a). A mistake here leaks every
   password someone has, and can't be repaired afterwards. It needs a budget and a reviewer.
8. **Vault keys from a known sender** (§4.2). This replaces the anonymous sealing of the first draft,
   which let a hostile server read whatever was saved next. **Recommendation:** adopt it. It costs two
   columns, and a rule each client has to check.

---

## 10. Out of scope

- Account recovery without a device or recovery kit (impossible by design, D1).
- Emergency access *takeover* level.
- Server-enforced "autofill-only" sharing (cryptographically unenforceable, §2.6).
- Signed membership and roles. A grant proves who made it (§4.2), but not to a third person. That needs
  Ed25519 identity keys, which `client-only-key-architecture.md` §7 also defers.
- Automatic password changing on websites, travel mode, SSH agent, a Windows app, SCIM.

---

## 11. First issues

Phases 0 and 1, to be opened when decisions 1, 7 and 8 are agreed. Each is one pull request.

1. **Passwords: write the encryption format down to the byte** (phase 0)
   `agent_docs/password-vault-encryption.md` from §4, with the list in §4.8 settled.
   *Done when* someone could implement it without asking anything, and it says what a client must refuse.
2. **Passwords: test vectors, and the format in TypeScript** (phase 0, after 1)
   `passwordVault.ts` in `e2e-crypto`, and a vectors file with cases that must open and cases that must not.
   *Done when* both kinds pass, and a grant made by an anonymous sealed box is refused.
3. **Passwords: the format in Swift and Kotlin** (phase 0, after 2; `neutrino_shared_ios`, `neutrino_shared_android`)
   *Done when* both pass the same vectors, and each opens what the web wrote.
4. **Passwords: outside review of the encryption** (needs a budget; after 1 to 3)
   *Done when* the findings are answered in the document.
5. **Passwords: tables and the personal vault** (phase 1, after 1)
   Migration, `src/passwords/vaults`, create and read the personal vault, `require_vault_role`.
   *Done when* two devices creating it at once end up with one vault, and nobody can read another's.
6. **Passwords: items, history and trash** (phase 1, after 5)
   Create, update, trash, restore, revisions. *Done when* a save from an old revision gets `409` with the
   current one, the 21st revision drops the first, and an oversized item is refused.
7. **Passwords: sync** (phase 1, after 6)
   The change feed of §5.3. *Done when* a client that applies only the feed ends up with the same vault as one
   that reads everything, across edits, trash, restores and permanent deletes, and an old cursor gets `410`.
8. **Passwords: purge, export and keeping out of everything else** (phase 1, after 6)
   Account purge, the 30-day trash sweep, account export, and tests that search, the assistant, personal
   access tokens and request logs can't reach it. *Done when* a purged account leaves no `password_*` row.

Sharing, attachments and sends are not in phase 1: their tables arrive with their phases.
