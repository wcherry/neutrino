# Neutrino Photos for LG TVs

A packaged webOS app: a page (`src/`) and a small background service (`src/service/`) that listens for
the phone during setup. The design is `agent_docs/photos-lg-tv.md`. Needs webOS 24 or later.

So far it has pairing, Home, the grid by month, albums, the viewer and settings. The slideshow and video come next.

```sh
pnpm --dir web/apps/photos-lg type-check
pnpm --dir web test apps/photos-lg
pnpm --dir web/apps/photos-lg run package   # dist/com.neutrino.photos.lg_<version>_all.ipk
```

`package` fetches LG's CLI with `npx`, or uses the `ares-package` named by `ARES_PACKAGE`. To put the
result on a TV in Developer Mode, `ares-install --device <tv> <ipk>`.

- The page holds the one-time key and opens the phone's reply. The service passes sealed replies along
  and never sees a secret.
- The session and keyring are sealed under a key held in the TV's secure hardware (`src/vault.ts`).
  They are written only after the person at the TV confirms the account.
- Photos are kept on the TV still encrypted (`src/pictures.ts`, `src/disk.ts`), and everything is erased with the account.
- Decrypting, shrinking, HEIC conversion and putting the library in order run in workers (`src/work.ts`, `src/worker.ts`, `src/heif.ts`, `src/arrange.ts`), bundled as text into `app.js`.
- `src/service/` runs on the TV's Node: it listens for the phone, and fetches, decrypts and serves videos to the TV's player.
- `src/slideshow.ts` is the slideshow without its screen, ported from the Android TV app.
- `src/model.ts` is a port of the Android TV app's timeline, memories and home rows. Change both together.
- The page is loaded from a file, so it must stay a plain script: no module scripts or code splitting.
