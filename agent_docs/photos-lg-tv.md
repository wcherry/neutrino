# Neutrino Photos for LG TVs (webOS)

Status: **proposed, 2026-12-26.** Step 1 has been run on the TV except for the screensaver test
(§7.1). The first target is an **LG OLED C4 (OLED77C4PUA)**, a 2024 model now on webOS 26.

The LG counterpart of `photos-tv.md`: the same view-only app, set up with the same scan from an iPhone.
That document's decisions (T1 full keyring, T2 the key never reaches the server, T5 view-only) apply here.

## 1. What is different on an LG

LG TVs run webOS, not Android. Apps are web pages packaged as an `.ipk`, optionally with a small
Node.js background service. The Android TV app cannot run there.

| Feature | On the LG | Basis |
|---|---|---|
| Home, month grid, albums, favorites, viewer | Yes | Ordinary web UI |
| Photos at 1080p | Yes, same as the TCL | webOS has no 4K resolution for web apps [appinfo] |
| One-scan setup | **Yes**, the same as the TCL | Tested (§7.1), although LG staff say the TV "cannot be used as a server" [forum] |
| HEIC originals | Converted in the app, slowly: 8 s at 12 megapixels | HEIC is not in LG's image formats [av]. The web app already converts it with `heic-to` |
| Video, 4K HEVC | **Yes**, streamed through the background service (§7.1) | MP4 and MOV with HEVC up to 3840x2160 at 60p on webOS 24 [av]; getting decrypted data to the player is the hard part (§4.2) |
| Slideshow running for hours | **Doubtful** | The TV's own screensaver interrupts still images (§4.3) |
| Being the TV's screensaver | **No** | LG offers no way for an app to do this |
| Staying installed without the LG store | **Only with regular renewal** | Developer Mode expires and removes the app (§6) |

## 2. Decisions

| # | Decision | Why |
|---|---|---|
| L1 | A **packaged** web app, not a page loaded from the server. | The code that handles the key is fixed at install, and it can include a background service. LG staff say a packaged app's local storage is deleted on update as well as removal [storage]; in Developer Mode everything survived an update (§7.1). |
| L2 | A new app in the web monorepo, `neutrino/web/apps/photos-lg`: React, bundled with esbuild. | Reuses `e2e-crypto` instead of adding a fifth crypto implementation. Not Next.js or Vite, because the app is loaded from files, where module scripts and code splitting are blocked. Not `api-core`: it keeps tokens in plain `localStorage` and sends an ended session to the web sign-in page, so the app has a small session class of its own. |
| L3 | Its own OAuth client, `neutrino-photos-lg`, and storage prefix, `nphotolg`. | Each app has its own; it is also how the device list tells the TVs apart. |
| L4 | Support **webOS 22 and later** (Chromium 87+). The owner's TV is newer than that. | webOS 6 is Chromium 79 and webOS 5 is 68 [engine]; each step back costs compatibility work. |
| L5 | Same screens and behaviour as the Android TV app. | One design to maintain. Month grouping, On This Day, shuffle order and Live Photo parsing are ported from Kotlin with their test cases. |

No feature flag. No change to file encryption. The server accepts requests from apps loaded from a
file (`security-headers.md`), and the API uses bearer tokens; webOS gives packaged apps no cookies.

## 3. Setup: the same scan

What the person does should not change: open the app, scan the code from **Photos › Settings › Add a TV**,
approve with Face ID, press OK on the TV. The QR, the sealed package and all the checks are those of
`photos-tv.md` §2. Only the last hop is in question, because the phone sends its reply *to* the TV.

**Route A: the TV listens, as on the TCL. Chosen: it works on the C4 (§7.1).** The background service opens a port while the QR is on
screen. Node can do this, but an LG moderator says TVs can't act as servers, so a firewall may block it.
If it works, the phone needs only the new client id.

**Route B: the phone listens.** Not needed on the C4; kept in case another model blocks A. Then the phone holds the sealed reply and the TV fetches it:

1. The offer has an empty `addr` and `"reply": "fetch"`.
2. After Face ID, the phone serves the sealed package on a fixed port and shows a short number: the last
   part of its own address (`192.168.1.`**`40`**).
3. The number is typed on the remote. The TV adds it to its own network address and fetches the package.

It costs up to three key presses. The package is still sealed to the TV's one-time key, so anyone else
on the Wi-Fi who fetches it gets nothing usable. On networks where the first three parts of the address
differ, the phone shows the whole address. The phone listens only while that screen is open, and stops
after one successful fetch or four minutes.

Not chosen:
- **Passing the sealed key through our server.** Simplest to build, but breaks T2.
- **Bluetooth.** Needs webOS 24 [luna] and more work on both ends than Route B.
- **Typing the password and recovery kit** stays as the last resort, as on the TCL.

**Holding the key on the TV.** From webOS 24, LG's `keymanager3` keeps an AES key in the TV's secure
hardware [keymanager], which would seal the keyring and session as the Android Keystore does. Older
versions have no equivalent: the keyring would sit in app storage protected only by the TV's
separation between apps, which is weaker than the TCL. The C4 is new enough; decide about webOS 22 and
23 before supporting them.

## 4. The app

Screens are those of the Android TV app: Home, All photos, viewer, slideshow, settings.

- **Remote:** arrow keys, OK and Back, plus the Magic Remote's pointer and wheel, which LG requires
  apps to support. Back on Home must go to the TV's own home screen on webOS 23 to 25 [checklist].
- **Large library:** the owner's has over 26,000 items. The grid works out its layout and draws only what is
  near the screen. The listing is saved in IndexedDB, so the next start draws at once, and offline too.
  Decrypting photos and converting HEICs run in workers: on the page's own thread they froze the remote for
  up to 3 seconds. So does putting the library in order (`src/arrange.ts`): the page only passes the server's
  lists on, and gets the result in parts of 1,000 photos.
- Photos much larger than 2048 px are shrunk in the worker and kept at that size. Few have a preview, and
  drawing a 12-megapixel original held up the screen for half a second.
- Workers draw with the processor (`willReadFrequently`). Drawn by the graphics chip, one shrunk photo
  stopped the screen for up to 1.8 seconds; by the processor it takes about 1.8 seconds and stops nothing.
- **What is kept on the TV:** the listing, covers and photos, within the **157 MB** the C4 allows the app (35% covers, 40% photos). Photos are kept as the server
  sent them, still encrypted, and are opened in memory each time; a converted HEIC is encrypted again
  under its file's own key. Covers and the listing are not encrypted, as on the server. All of it is erased when the TV
  is removed or its session ends.

### 4.1 Photos

Use the 2048 px JPEG preview, then the original. Most of the owner's HEICs have no preview (2,847 of 2,853,
451 of them from 2026), so the newest photos are the ones that need converting. `src/heif.ts` takes a HEIC
apart and has `heic-to` convert its tiles three at a time, shrinking each as it comes; anything it doesn't
understand is converted whole. The thumbnail shows meanwhile, and the result is kept.

| On the C4 | Whole | By tiles |
|---|---|---|
| 12 megapixels | 8 s | 3.3 s |
| 48 megapixels | 20 s, or out of memory | 10 s |

Colours match Apple's decoding, including Display P3, which `heic-to` alone gets wrong. The TV's browser
says `VideoDecoder` supports HEVC, but `configure` fails, so its own decoder can't be used.

The lasting fix is previews: a phone or computer that holds the key could make the missing ones, and every
client would gain. The TV can't, being view-only.

### 4.2 Video

The player needs decrypted data without the whole file in memory. In order of preference:

1. **A local address served by the background service**, which fetches and decrypts byte ranges of
   seekable files (`alg 0x02`) and serves only the TV itself, behind a random token. The player sees an
   ordinary MP4 or MOV and can seek. **Tested and chosen, for Live Photos too.**
2. **Decrypt to memory, then play.** Does not work on the C4: its player rejected both test clips.

Built in 0.4.0 (`src/service/video.ts`, `src/film.ts`):

- **Seekable files** stream: each range the player asks for becomes a range request to the server.
- **Older files** can only be read from the start, and the oldest shape is only checked at its end, so nothing
  plays until the whole file has been fetched and checked. It waits in a file encrypted under a random key
  held in memory, and the file's name is removed as soon as it is open, so nothing is left however it ends.
  Seekable writing began on 2026-12-03, so most of a library is older than that.
- **Live Photos** play their clip's file; **Motion Photos** the clip at the end of the photo.
- The service decrypts with Node's own ciphers (`src/service/body.ts`), because libsodium needs a file whole in
  memory. The tests open files made by `e2e-crypto` in all four shapes. The layout is shared, in its `neb1.ts`.
- The page sends the service the file's address, a short-lived token and that one file's key over the TV's
  service bus, never the account's keys. The player's address is on 127.0.0.1 with a random path.

**Clips with picture and sound apart.** Some Live Photo clips hold all their picture data first and all their
sound after it. Measured on the C4: the player refuses such a file ("Format error"), with or without an `ftyp`
box, and plays the same clip with the two mixed; Chrome on a Mac plays both. `src/service/mixed.ts` serves
such a clip with its chunks in the order of time. The length and boxes are the same; only chunk offsets change.

The library's refresh stops asking for more while something plays: on the C4 the same clip took 6.5 s to
start during a refresh and 2.8 s after it.

Feeding chunks to the browser's media API (MSE) is not planned: iPhone files would first have to be
repackaged as fragmented MP4.

### 4.3 Slideshow

LG starts its screensaver after a few minutes without a key press. An app may declare itself a gallery
app (`preferredType: 3`), which on OLED TVs with webOS 5 or later extends that to **30 minutes**, gradually
dims the screen, and switches to the Gallery picture mode. Dimming and the timer do **not** reset on a
key press [screensaver]. The exception is video playing in full screen.

Built in 0.3.0: everything, favorites or one album; 5 to 60 seconds each; shuffle, slow zoom and dates.
Left and right step, OK pauses, Play starts it from Home. A photo that isn't ready leaves the last one up,
for up to 30 seconds, and is then passed over. Offline it plays what the TV has kept. When the TV puts
its screensaver over the app, the slideshow waits and goes on from the same photo.

On the C4, over 50 seconds at 10 seconds a photo: 0.3.0 had ten pauses of 0.15 to 1.2 seconds, 0.3.1 has two,
the longest 0.18. The slow zoom runs at 60 frames a second and the fades at about 45.

Not checked yet on the C4: when it dims, and when its screensaver starts (about 35 minutes, TV left alone).

- **First version:** declare the gallery type and tell the user about the limit in slideshow settings.
  LG expects this of gallery apps and checks it at review. The setting is for the whole app, so Home and
  the grid dim too; step 1 checks how bad that is.
- **Possible later:** play the slideshow as a full-screen video. It might run for hours, but it defeats
  burn-in protection. Not on an OLED, and LG may reject it.

## 5. Changes by repo

| Repo | Change |
|---|---|
| `neutrino` | Migration `<next>_oauth__…` seeding `neutrino-photos-lg` with `neutrino://oauth/callback` (00165 is the latest as of writing). The app in `web/apps/photos-lg`. TV pairing (offer, open, checks) in `e2e-crypto`, tested against the Swift and Kotlin vectors. |
| `neutrino_shared_ios` | Add the client id to `TVPairing.clientIDs`. |
| `neutrino_photos_ios_mobile` | Rebuild. |

No Android repo changes. Changing `neutrino_shared_ios` means testing it on iOS and macOS and building the
apps that use it. An iPhone without the update refuses the LG's code and says to update Photos.

When this ships, add the app, client id and prefix to the root `CLAUDE.md`.

## 6. Installing it

| Way | What it means |
|---|---|
| **Developer Mode** | Free, with an LG developer account. A session lasts 1,000 hours (about 41 days) [devmode]. If it runs out, or the TV restarts ten times without a network, LG **removes the app** and its data, so it must be reinstalled and paired again. Extending it from the TV before then avoids that. |
| **LG Content Store** | Stays installed and updates itself. Needs a seller account and LG's review, with its checklist, screenshots and a UX document. Reviewers would probably need a test account with sample photos and a way in without our iPhone app. |

Build and test in Developer Mode, then decide on the store once the app has proved itself.

From webOS 27, apps must also list the system services they call (`requiredACG`) [acg].

## 7. Build order

1. **Test on the LG** with a throwaway app, as was done on the TCL:
   - webOS version, memory, and whether the panel is an OLED
   - can the iPhone reach a port opened by the service (Route A)? If not, can the TV fetch from the
     phone (Route B)?
   - decryption speed, in the app and in the service
   - HEIC conversion time at 12 and 48 megapixels
   - does a 4K HEVC `.mov` play from a local address served by the service, and from memory?
   - when the screensaver starts, with and without the gallery setting, and how much Home dims
   - which storage survives an app update
   - does `keymanager3` work for a Developer Mode app?
2. **Pairing**, ending with one decrypted photo on screen.
3. **Home, grid and viewer.** Built. On the C4 with the owner's 26,683 items: 20 s for the first
   listing, about 5 s from opening the app to Home after that. Videos show their cover until step 5.
4. **Slideshow**, within the limits step 1 finds.
5. **Video and Live Photos.**

### 7.1 Step 1 results (2026-12-26, OLED77C4PUA, webOS 26 / SDK 11.2.0)

Chromium 132, Node 20.12, 4 cores, 32-bit ARM, 2 GB of memory with about 400 MB free. Made-up photos and videos.

| Question | Result |
|---|---|
| Can other devices reach the TV? | **Yes.** A browser on the network loaded the page and posted 4 KB, and the Mac could reach it too. Route A works. |
| Can the TV reach other devices? | **Yes**, from the app and from the service. |
| Decrypting | A 4.2 MB photo in 140 ms in the page, 74 ms in the service. Seekable chunks: 25 ms per MB with libsodium, about 5 ms with Node's built-in cipher. A 50 Mbps video needs about 6 MB a second, so either is enough. |
| 4K HEVC from the service | **Plays.** 3840x2160 MOV starting in 0.9 s and seeking in 0.3 s. The TV does not report dropped frames, so smoothness has to be judged by eye. The file came from the TV's storage, not the server. HDR is untested. |
| Video from memory | **Fails** ("Format error"), for a 3 s 1920x1440 clip and the 4K one. |
| HEIC | 12 MP in 7.6 to 8.2 s, 48 MP in 18 to 22 s. |
| `keymanager3` | **Works** for a Developer Mode app: encrypt and decrypt took 21 ms, and the key survived an update. |
| What survives an update | **Everything**: localStorage, IndexedDB, DB8, service files and the key. This was a Developer Mode update; LG staff say a packaged app's local storage is deleted on update [storage], so check again for a store release. |
| Screensaver and dimming | **Not run yet.** |

Step 1 can change §3, §4.2 and §4.3, so nothing after it should start first.

**Done when** the points in `photos-tv.md` §7 hold on the LG, except the 8-hour slideshow. In its place: the
slideshow runs until the TV's own screensaver takes over, and resumes at the same photo.

## 8. Questions for the owner

1. **Is a slideshow that stops after about 30 minutes, or dims, acceptable?** If the main use is photos on
   the wall all day, the TCL is the better TV for it, or an Android TV or Google TV stick on the LG could
   run the existing app. The stick would also avoid §6, but none has been tested.
2. **Developer Mode or the store**, once it works.

## Sources

LG's developer site and forum, read 2026-12-26.

- [acg] https://webostv.developer.lge.com/develop/guides/acg-guide
- [appinfo] https://webostv.developer.lge.com/develop/references/appinfo-json
- [av] https://webostv.developer.lge.com/develop/specifications/video-audio-240 (webOS 24)
- [checklist] https://webostv.developer.lge.com/distribute/app-self-checklist
- [devmode] https://webostv.developer.lge.com/develop/getting-started/developer-mode-app for removal; the
  1,000 hours is from https://www.webosbrew.org/devmode/, a community site
- [engine] https://webostv.developer.lge.com/develop/specifications/web-api-and-web-engine
- [forum] https://forum.webostv.developer.lge.com/t/open-http-server/9585
- [keymanager] https://webostv.developer.lge.com/develop/references/keymanager3
- [luna] https://webostv.developer.lge.com/develop/references/luna-service-introduction
- [screensaver] https://webostv.developer.lge.com/develop/guides/screensaver
- [storage] https://forum.webostv.developer.lge.com/t/local-storage-behaviour-question/10068
