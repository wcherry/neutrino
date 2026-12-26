# Neutrino Photos for TV

Status: **pairing (step 2) built 2026-12-26 and tested on an emulator, not yet on the TV with an iPhone.** The first target is a TCL TV on Android TV OS 14.

A view-only Photos app for the living room: browse the library with a remote, run a slideshow, and
use it as the screensaver. Setup is one QR scan from an iPhone, with nothing typed on the TV.

## 1. Decisions

| # | Decision | Why |
|---|---|---|
| T1 | The TV holds the account's **full keyring**, like a phone. | Simplest, and new photos appear at once. A TV-only key would need every uploading client to seal to it as well. Accepted by the owner; the cost is in §6. |
| T2 | The key travels **phone to TV over the local network**, sealed. It never reaches the server. | Keeps D1 and D2 of `client-only-key-architecture.md`. |
| T3 | The sending side ships in **Photos for iOS** first. | That is the phone in use. Android has only the receiving half of pairing today. |
| T4 | A separate app, built from a `tv/` module in `neutrino_photos_android_mobile`. | Reuses `core/` (API, library, decrypt, caches) without adding a TV UI to the phone APK. |
| T5 | View-only. No upload, edit, favourite, archive or delete. | A remote passed round a room should not be able to change the library. |

No feature flag, and no change to file encryption or to the existing two-QR pairing format.

## 2. Setup: "Add a TV"

The two-QR handshake needs both devices to scan. A TV has no camera, so it still shows the first
code, but the reply comes back over the local network. The same scan signs the TV in.

```
TV                                    iPhone                         Server
 | show QR (pk, nonce, challenge, addr) |                               |
 |<------------- scan ------------------|                               |
 |                                      | confirm + Face ID             |
 |                                      |-- GET /oauth/authorize ------>|
 |                                      |<------------- code -----------|
 |<-- POST /pair: sealed package -------|                               |
 |-- POST /oauth/token (code + verifier) ------------------------------>|
 |<------------------------------------------------- tokens ------------|
 | check keyring, show account, OK      |                               |
```

### 2.1 The offer (QR)

The TV mints an ephemeral X25519 key pair, a 16-byte nonce and a PKCE verifier, starts a listener on
a random port, and shows compact JSON:

```json
{ "t": "neutrino-tv-offer", "v": 1,
  "pk": "<base64url X25519 public key>",
  "n":  "<base64url nonce>",
  "cc": "<PKCE S256 challenge>",
  "cid": "neutrino-photos-tv",
  "addr": ["192.168.1.40:49213"],
  "name": "TCL Living Room" }
```

It is a new type, so an older client that scans it says "not a pairing code" instead of half working.

### 2.2 The phone

Photos › Settings › Add a TV:

1. Scan and validate. Refuse the offer unless `cid` is a TV client the app knows and **every** `addr`
   is a private IPv4 address (10/8, 172.16/12, 192.168/16). No hostnames.
2. Ask "Set up *TCL Living Room*?", say that the TV will be able to open the account's encrypted
   files, and require Face ID, Touch ID or the passcode.
3. Call `GET /api/v1/oauth/authorize` with the phone's own bearer token, the TV's `cid` and `cc`,
   `redirect_uri=neutrino://oauth/callback` and a random `state`. Do not follow the redirect. Check
   `state`, then read the code from `Location`.
4. Seal the package to `pk` with `crypto_box_seal`:

   ```json
   { "v": 1, "n": "<offer nonce>", "server": "https://…", "code": "<authorization code>",
     "keyring": { "v": 1, "userId": "…", "entries": [ … ] } }
   ```

   `keyring` is the existing serialised keyring, unchanged.
5. `POST http://<addr>/pair` with `{ "t": "neutrino-tv-response", "v": 1, "ct": "<base64url>" }`,
   trying each address with a short timeout.

Plain HTTP is enough: the body is sealed to a key read off the TV's own screen. The code is useless
without the verifier, which never leaves the TV, and it expires after 5 minutes.

### 2.3 The TV

1. Open the package with the ephemeral secret and require the nonce to match. Anything else gets a
   `400` and leaves the listener running. A valid package gets a `204` and closes it.
2. Exchange the code and verifier at `/oauth/token`, holding the tokens in memory.
3. Require the token's `sub` to equal `keyring.userId`, and the active key to be the one the account
   publishes (`DeviceKeyCheck`).
4. Show the account and wait for OK. Only then store the session and `KeyManager.adopt` the keyring,
   which also collects any older keys from the key file. On Cancel, revoke the refresh token
   (`/oauth/revoke`) and drop everything.

The listener exists only while the QR is on screen, answers only `POST /pair`, and caps the body at
64 KB. The offer is replaced every 4 minutes, and its secrets are wiped on success, on expiry or on
leaving the screen.

### 2.4 What it defends against

| Threat | Answer |
|---|---|
| Photographing the QR | It holds a public key, a nonce and a challenge. None of them opens anything. |
| Listening on the Wi-Fi | The package is sealed to the TV's one-time key. |
| Another device on the network answering first | It needs the nonce, which is only on the TV's screen and inside the sealed package. |
| Someone who can see the screen pushing *their* account | The TV names the account and waits for OK. |
| A malicious QR collecting the user's key | Private addresses only, a named prompt and Face ID. **Residual:** an attacker on the same network who gets the user to scan and approve their code. |

There is no 6-digit code. In the two-QR flow it exposes a relay between the screens. Here the phone
reads the TV's key directly off its screen, and the nonce ties the reply to it.

### 2.5 When it fails

- **The phone can't reach the TV** (guest Wi-Fi, client isolation, a VPN, Local Network permission
  denied): say which to check, and offer a retry.
- **Fallback:** the shared password sign-in and recovery kit entry, driven by the remote.

## 3. The app

| Screen | Content |
|---|---|
| Home | Rows: On This Day (`GET /photos/memories`), Recent, Favourites, Albums |
| Grid | Timeline by month over the 512 px thumbnails, with fast scroll by month |
| Viewer | Left/right to move, OK to play a video or Live Photo, up for date and details, Back to the grid |
| Slideshow | Album, favourites or everything; interval, shuffle, slow pan and zoom, optional date caption |
| Screensaver | The slideshow as a `DreamService`, using the last chosen source |
| Settings | Slideshow options, albums to show, storage, remove this TV |

- **UI:** Compose for TV. Everything is reachable by D-pad, focus is always visible, and content
  stays inside a 5% overscan margin.
- **Albums to show:** limits what the UI and screensaver display. It hides photos and does not
  restrict the key.
- **Images:** `MediaContentService.viewable` already prefers the 2048 px preview and falls back to
  the original. Previews come only from the iOS and Android apps, so web uploads take the fallback:
  decode originals downsampled to the screen, never at full size.
- **Video:** Media3. First version: download, decrypt, play. Later: stream seekable NEB1
  (`alg 0x02`) through a decrypting `DataSource`.
- **Slideshow:** prefetch the next two items, and skip anything that fails to load or decrypt.
- **Cache:** `capacityBytes` of 500 MB instead of 2 GB.
- **Manifest:** a `LEANBACK_LAUNCHER` activity and banner; `android.software.leanback` required,
  `android.hardware.touchscreen` not required. Remove the camera permission that
  `neutrino-android` merges in.

## 4. Changes by repo

| Repo | Change |
|---|---|
| `neutrino` | Migration `<next>_oauth__…` seeding `neutrino-photos-tv` with `neutrino://oauth/callback` (00164 is the latest as of writing). `exchange_code` names every session "OAuth Desktop"; take an optional `X-Device-Name` on `/oauth/token`, keeping that name when it is absent. |
| `neutrino_shared_android` | `NeutrinoApps.photosTv`: prefix `nphototv`, client `neutrino-photos-tv`. In `neutrino-core`: `TvPairing` (offer, open, checks) and the listener. In `AuthClient`: sign in from a code and verifier, held until confirmed. |
| `neutrino_shared_ios` | `NeutrinoCrypto`: parse the offer, validate addresses, seal the package. `NeutrinoAuth`: authorise another client for a given challenge (`step2Authorize` is private and does nearly this). `NeutrinoUI`: `AddTVView` over `QRScannerView`. |
| `neutrino_photos_ios_mobile` | Settings › Add a TV. `NSLocalNetworkUsageDescription` in `project.yml`; the App Transport Security setting already allows HTTP. |
| `neutrino_photos_android_mobile` | The `tv/` module, `applicationId com.neutrino.photos.tv`. |

The package is a new format shared by Swift and Kotlin, so both sides test against the same vectors.
When this ships, add the client id, the `nphototv` prefix and the TV app to the root `CLAUDE.md`.

Branch `feature/photos-tv` in every repo. Merge `neutrino` first: without the client row, sign-in
fails.

## 5. Build order

1. **Test on the TCL** with a throwaway app. Can the iPhone reach a listener on the TV? Does it decode
   HEIC, and how large? What resolution do apps draw at? Can it be set as the screensaver?
2. **Pairing**, end to end: server, both shared libraries, Add a TV, and a TV app that shows the
   account and one decrypted photo.
3. **Home, grid and viewer.**
4. **Slideshow and screensaver.**
5. **Video and Live Photos.**

### 5.1 Step 1 results (2026-12-26, TCL Smart TV Pro, Android 14)

| Question | Result |
|---|---|
| Can the iPhone reach a listener on the TV? | **Yes.** Safari loaded a page and posted 4 KB. The Photos app's Local Network permission is still untested. |
| Does it decode HEIC? | **Yes.** Synthetic files scaled to 2048 px: 12 MP in about 0.5 to 0.6 s, 48 MP in 0.8 s. Orientation is applied. A real iPhone HEIC is untested (iOS sent the sample as JPEG). |
| What do apps draw at? | **1920x1080**, density 320, on a 3840x2160 panel. A `SurfaceView` accepts a 3840x2160 buffer, but one-pixel lines showed as flat grey, so it is scaled down before it reaches the panel. **Photos display at 1080p**, and the 2048 px preview is enough. Video may still play in 4K, since it normally uses a separate hardware layer; check in step 5. |
| Can it be the screensaver? | **Open.** Screensavers are enabled and start when idle, but the standard settings screen (`ACTION_DREAM_SETTINGS`) does not exist. Selecting ours with `adb` is untested. |

The TV has 2.4 GB of RAM, 17 GB free, and runs apps as **32-bit** (`armeabi-v7a`). Our decryption is
pure Kotlin on BouncyCastle, so measure its speed on this TV in step 2, before relying on it for video.

### 5.2 Step 2 results so far (2026-12-26, Android 14 emulator, local server)

The phone was a Mac program using the real `TVPairing` and `AuthService`, reading the code from a
screenshot; `AddTVView` itself has been compiled but not run, because the Simulator has no camera.

- Scan, account shown, OK, and a 12 MP photo decrypted (4.3 MB in 340 ms on the emulator).
- A second reply to the same code is refused. Cancel leaves no session, key or files.
- The keyring, photos and listing are erased by *Remove this TV* and when the session is ended
  elsewhere. A server that doesn't answer erases nothing.
- Ending the session elsewhere takes effect when the TV next refreshes, up to 15 minutes later.

Still to do on the TCL: the iPhone's scan, Face ID and local-network prompt, and decrypt speed.

## 6. Removing a TV, and what it can reach

The TV's session and keyring open **everything** encrypted in the account, not only photos.

- **Remove this TV** (on the TV) revokes the session, then deletes the keyring, session and cache.
- **Revoking it from another device's list** ends its refresh token. When the server rejects the
  refresh, the TV wipes the same three things. The phone apps deliberately keep the keyring on
  sign-out; the TV must not. A network error is not a rejection and wipes nothing.
- An access token already issued works until it expires, and **a TV that stays offline cannot be
  wiped**. If one is lost or stolen, revoke it and rotate the key. Rotation protects files written
  afterwards, not older ones.
- The session and keyring are sealed by the Android Keystore. Cached photos are plain files in the
  app's private storage, as on the phone.

## 7. Done when

- A new TV goes from first launch to showing the library with one scan and no typing.
- A package with the wrong nonce, a different account's keyring or an unpublished key is refused,
  and nothing is stored.
- The iPhone refuses an offer that names a public address, a hostname or an unknown client.
- Nothing from the package reaches the server except the authorization code the server issued.
- Revoking the TV from the device list wipes it on its next refresh; unplugging the network does not.
- The slideshow runs for 8 hours on the TCL without crashing or its cache passing the limit.

## 8. Open questions

- **Locked photos.** The server stores `is_locked` but no listing filters on it or returns it, so
  `GET /photos` and `/photos/memories` would hand locked photos to the TV like any other. Exclude
  them on the server before step 3, checking first what the other clients expect.
- **Screensaver.** The TCL has no standard screensaver settings screen, so users would need the `adb`
  command that selects ours, if the TV honours it (§5.1). The in-app slideshow does not depend on it.
- **Distribution.** Sideloaded at first. A store release needs a release signing key, which Photos
  for Android does not have yet either.
