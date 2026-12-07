# Chunked File Encryption Format (NEB1)

**Date:** 2026-08-13 (accepted 2026-11-13, #318)
**Status:** Accepted and live — every client reads NEB1, and every Drive and Photos upload writes it (rounds 1–3, last 2026-11-29); see §10
**Owner:** William Cherry
**Affects:** `neutrino` (web, vectors), `neutrino_shared_ios` (every iOS app and the Mac Drive client), `neutrino_drive_ios_mobile` (its own encrypt and decrypt paths), `neutrino_photos_ios_mobile` (`MediaCrypto`), `neutrino_docs_ios_mobile`, `neutrino_notes_ios_mobile`, `neutrino_sheets_ios_mobile`, `neutrino_slides_ios_mobile` (their content services), `neutrino_drive_windows_desktop`, `neutrino_drive_mac_desktop` (its uploads), `neutrino_shared_android` (every Android app: Drive, Docs, Notes, Sheets, Photos, Calendar), `neutrino_drive_android_mobile` (its streaming downloader). The server is unaffected.

> **Decision (#318):** NEB1 is the format for new chunked writes. The **Photos-chunked** shape that
> Neutrino Photos iOS already writes (§3.6) is a second, permanent legacy shape every reader also
> opens — files in it exist. Photos wrote it until round 3 (2026-11-29), when it adopted NEB1.

---

## 1. Why

Every encrypted file in Neutrino is produced by one call that takes the whole plaintext and
returns the whole ciphertext:

```ts
// packages/e2e-crypto/src/crypto.ts:85
export function encryptFile(plaintext: Uint8Array, dek: Uint8Array): Uint8Array {
  const { state, header } = sodium.crypto_secretstream_xchacha20poly1305_init_push(dek);
  const ciphertext = sodium.crypto_secretstream_xchacha20poly1305_push(
    state, plaintext, null, TAG_FINAL,
  );
  // → [24-byte header][single FINAL-tagged message]
}
```

That was the right call when every encrypted file was a note, a document or a sheet — tens of
kilobytes. It stopped being the right call when Photos landed, because a photo library contains
videos, and the upload path now costs roughly **four to five times the file size in live memory**:

| Step | Cost |
|---|---|
| `entry.blob()` (zip.js inflate) | 1× plaintext |
| `new Uint8Array(await file.arrayBuffer())` (`uploadEncryptedFile`) | 1× plaintext |
| libsodium copies the message into the WASM heap | 1× plaintext |
| `crypto_secretstream_..._push` output in the WASM heap | 1× ciphertext |
| copy out, then `out.set(header) / out.set(ciphertext)` | 1× ciphertext |

A 12 MP photo is 5 MB and none of this matters. A two-minute 4K video is ~500 MB and this is
1.5–2 GB of churn, a plausible tab crash, and — above roughly 2 GB of plaintext — an outright
impossibility, because a single libsodium message has to fit in the wasm32 heap. The same
ceiling applies on the way back out: `decryptFile` slices the blob and pulls it in one shot, so a
large encrypted video cannot be *read* either, whatever produced it.

The archive reader has no such problem. `openTakeout` seeks into the zip with `Blob.slice` and
inflates one entry at a time (`web/apps/web/src/lib/takeout/archive.ts`), so peak memory is the
largest single file rather than the archive. **The encryption format is now the binding
constraint on file size, and it is the only one.**

This document specifies the format that removes it.

### 1.1 What this is not fixing

Two things get conflated with this and should not be. **Upload transport** is already fine: the
progress-bearing path is XHR with a `Blob` body (`packages/api-core/src/client.ts:161`), and the
browser streams that from the blob without a JS-heap copy. **The server** is already fine: it
stores opaque bytes, no Rust code parses the framing (the only mentions of XChaCha20 in `src/`
are doc comments on the metadata columns), and downloads go through `actix_files::NamedFile`
(`src/drive/storage/api.rs:497`), which serves HTTP Range requests.

**No server change is required by this spec.** That property is worth protecting through
implementation.

---

## 2. Scope

### In scope

- A new on-the-wire format for **file bodies** encrypted with a per-file DEK.
- Detection of, and continued support for, the existing format — forever, not transitionally.
- Constant-memory encrypt and decrypt on every client.
- The rollout order that keeps a file written by one client readable by all the others.

### Non-goals

- **The key hierarchy.** DEK generation, sealing (`crypto_box_seal`), rotation and sharing are
  untouched. See `end-to-end-encryption.md` and `key-rotation.md`.
- **`encryptedMetadata`.** The name/mimeType blob is a fixed ~100-byte JSON stored base64url in a
  DB column; 44 bytes of framing is ~30% overhead for nothing. It stays on the legacy format
  (§3.5). This is a deliberate exception, not an oversight.
- **Random access / seeking within a file.** v1 is sequential by design; §7 explains what that
  costs and what a seekable mode would take.
- **Streaming HTTP upload** (`fetch` with `duplex: 'half'`). Out of scope: it would trade XHR
  progress events for a benefit this format does not need, since a disk-backed `Blob` already
  keeps the JS heap flat.
- **Compression, deduplication, resumable upload.**

---

## 3. The format

### 3.1 Layout

```
┌────────────────────────────── 44-byte header ───────────────────────────────┐
│ 0        4        5        6        8           12                  20      │
│ ┌────────┬────────┬────────┬────────┬───────────┬───────────────────┬──────┐│
│ │ magic  │version │  alg   │reserved│ chunkSize │  plaintextLength  │  ss  ││
│ │ 4 B    │  1 B   │  1 B   │  2 B   │   4 B     │       8 B         │ 24 B ││
│ └────────┴────────┴────────┴────────┴───────────┴───────────────────┴──────┘│
└─────────────────────────────────────────────────────────────────────────────┘
┌──── chunk 0 ────┬──── chunk 1 ────┬ ... ┬──── chunk n-1 (FINAL) ────┐
│ chunkSize + 17  │ chunkSize + 17  │     │   ≤ chunkSize + 17        │
└─────────────────┴─────────────────┴─────┴───────────────────────────┘
```

All multi-byte integers are **big-endian**. All offsets are in bytes.

### 3.2 Header fields

| Offset | Size | Field | Value |
|---:|---:|---|---|
| 0 | 4 | `magic` | ASCII `NEB1` = `0x4E 0x45 0x42 0x31` |
| 4 | 1 | `version` | `0x01` |
| 5 | 1 | `alg` | `0x01` = XChaCha20-Poly1305 secretstream, sequential |
| 6 | 2 | `reserved` | `0x0000` |
| 8 | 4 | `chunkSize` | plaintext bytes per chunk, uint32 |
| 12 | 8 | `plaintextLength` | total plaintext bytes, uint64 |
| 20 | 24 | `ssHeader` | `crypto_secretstream_xchacha20poly1305_init_push` header |

**`magic`** — "Neutrino Encrypted Blob, format 1". The legacy format has no magic (it opens with
24 bytes of random header), so this is what distinguishes them. §3.5 covers the collision case.

**`alg`** — reserved for a future seekable mode (§7) so that adding one needs no new magic and no
second detection path. Readers MUST reject an `alg` they do not implement, with an error that
names the value.

**`reserved`** — MUST be written as zero and MUST be rejected if non-zero. Strict now so that a
later version can define these bits and know exactly which writers could have produced them.

**`chunkSize`** — plaintext bytes per chunk, identical for every chunk in the blob except the
last. Writers SHOULD use **1 MiB (1048576)**; see §6.2. Readers MUST accept any value in
**[4096, 16777216]** and MUST reject anything outside it — an attacker-supplied 4 GiB `chunkSize`
would otherwise be an allocation attack, and a 1-byte one a denial of service by tag overhead.

**`plaintextLength`** — the exact decrypted size. It leaks nothing: the ciphertext length already
determines it. It is here because readers, progress bars and buffer allocation all want it
without inference, and because it gives decryption a cheap consistency check (§4.2 step 8).

**`ssHeader`** — 24 bytes, `crypto_secretstream_xchacha20poly1305_HEADERBYTES`.

### 3.3 Chunks

Let `P = plaintextLength`, `C = chunkSize`, `A = 17`
(`crypto_secretstream_xchacha20poly1305_ABYTES`).

- Chunk count `n = max(1, ceil(P / C))`. **An empty plaintext is one empty FINAL chunk**, not
  zero chunks — a blob must always carry a FINAL tag or truncation is undetectable.
- Chunk `i` for `i < n-1` carries exactly `C` plaintext bytes and is pushed with `TAG_MESSAGE`.
- Chunk `n-1` carries `P - (n-1)·C` plaintext bytes (which may be `0` only when `P = 0`) and is
  pushed with `TAG_FINAL`.
- Every chunk is `plaintext_len + A` bytes on the wire. Chunk boundaries are therefore computable
  from the header alone, with no per-chunk length prefix:

  ```
  offsetOf(i) = 44 + i · (C + A)
  ```

- **Every chunk is pushed with the first 20 bytes of the header as additional data (AD)** — that
  is, `magic || version || alg || reserved || chunkSize || plaintextLength`, everything before
  `ssHeader`. This is what authenticates the header: tampering with `chunkSize` or
  `plaintextLength` makes the very first tag fail to verify, rather than being caught later by
  luck or not at all.

  > **Verified (2026-11-13).** swift-sodium's `SecretStream` has `push(message:tag:ad:)` and
  > `pull(cipherText:ad:)`; the Rust `crypto_secretstream` 0.2 crate takes `associated_data` on
  > both; libsodium-wrappers takes it as the third argument. The one binding without AD is
  > `neutrino_shared_android`'s own Kotlin secretstream, which must gain it (the Poly1305 input is
  > `AD ‖ pad16 ‖ block ‖ c ‖ pad16 ‖ le64(adlen) ‖ le64(64 + mlen)`, as libsodium) before Android
  > can read NEB1. Do **not** drop the AD on any platform — that would produce blobs other clients
  > reject.

### 3.4 Size

```
ciphertextLength = 44 + P + 17·n     where n = max(1, ceil(P / C))
```

With `C = 1 MiB`, overhead is 44 bytes plus 0.0016% — 477 chunks and 8.1 KB of tags on a 500 MB
video. The legacy format costs 41 bytes flat, so nothing here is a meaningful size regression.

### 3.5 Version detection, and the legacy format

The existing format — call it **v0** — is `[24-byte ssHeader][one FINAL-tagged message]`, with no
version marker of any kind. It is implemented identically in four codebases:

- `web/packages/e2e-crypto/src/crypto.ts:85` (`encryptFile`) and `:104` (`decryptFile`)
- `neutrino_drive_mac_desktop/Sources/NeutrinoDriveCore/Services/EncryptionService.swift:40-68`
- `neutrino_notes_ios_mobile/NeutrinoNotes/Services/NoteContentService.swift`
- `neutrino_docs_ios_mobile/NeutrinoDocs/Services/DocContentService.swift`

Every reader MUST implement this dispatch, where `chunkSize` is the file's metadata field (§3.6),
absent for most files:

```
if length ≥ 44 and bytes[0..4] == "NEB1":
    try: return decryptV1(bytes)
    catch InvalidHeader: fall through           # see below
    catch AuthenticationFailure: raise          # do NOT fall through
if chunkSize is present:
    return decryptPhotosChunked(bytes, chunkSize)
try: return decryptV0(bytes)
catch AuthenticationFailure as e:
    if length > 24 + 1 MiB + 17:                # see §3.6: a reader without the metadata
        try: return decryptPhotosChunked(bytes, 1 MiB)
        catch: pass
    raise e
```

A v0 blob whose random 24-byte header happens to begin with the four bytes `NEB1` occurs with
probability 2⁻³², and this is why the fall-through exists: such a blob is misrouted to
`decryptV1`, fails its *structural* checks (bad `version`/`alg`/`reserved`/`chunkSize`, or a
length inconsistent with the chunk arithmetic), and is then correctly decrypted as v0. The
distinction between the two catch clauses is load-bearing: **a structural rejection may fall
back, an authentication failure must not.** Falling back on an auth failure would turn every
tampered v1 blob into a v0 decryption attempt, and the error the user sees would name the wrong
problem.

(The 1 MiB retry is the one place a reader tries a second shape after an authentication failure,
and it is safe for a different reason than the rule above forbids it for NEB1: both readings are
fully authenticated — every chunk carries a tag and a FINAL tag is required — so the retry can only
succeed on a genuine Photos-chunked body, and the error reported is still v0's.)

v0 is **not deprecated and will not be removed.** Existing blobs are re-encryptable only by a
client that downloads, decrypts, re-encrypts and re-uploads them, and there is no reason to spend
a user's bandwidth on that. Editor content migrates for free — every save rewrites the whole body
— and everything else stays v0 until it is next written. Both formats are permanent.

### 3.6 The Photos-chunked shape (legacy, permanent)

Before this spec was implemented, Neutrino Photos iOS (`NeutrinoPhotos/Services/MediaCrypto.swift`)
began streaming originals over 64 MiB, which it could not hold in memory, in its own shape:

```
[24-byte ssHeader][chunk 0: C + 17]…[chunk n-1: ≤ C + 17, TAG_FINAL]     # no prefix, no AD
```

`C` is not in the blob. It is written into the file's **encrypted metadata** as `chunkSize` —
`{ name, mimeType, chunkSize }` — and a file without the field is one push. A body that fits in one
chunk is byte-identical to v0. Photos has only ever written `C = 1 MiB`.

Readers MUST open it: take `C` from the metadata when they have it; enforce `1 ≤ C ≤ 16 MiB`;
require every chunk before the last to be exactly `C` and the last to carry `TAG_FINAL` with no bytes
after it. A reader that decrypts without the metadata (the web's file paths, most of them) MAY retry
a body that fails as v0 at `C = 1 MiB` (§3.5). New writers MUST NOT produce this shape; it is read
forever. **Nothing writes it any more:** Photos adopted NEB1 in round 3 (2026-11-29); its
`MediaCrypto.encryptStream` survives only so its tests can make bodies in this shape.

---

## 4. Algorithms

Normative. Pseudocode; language-idiomatic implementations are expected to differ in shape but not
in bytes produced or checks performed.

### 4.1 Encrypt

```
encryptV1(source, dek, chunkSize = 1 MiB) -> sink:
     1  assert 4096 ≤ chunkSize ≤ 16777216
     2  P ← length(source)
     3  (state, ssHeader) ← crypto_secretstream_xchacha20poly1305_init_push(dek)
     4  prefix ← "NEB1" ‖ 0x01 ‖ 0x01 ‖ 0x0000 ‖ be32(chunkSize) ‖ be64(P)   # 20 bytes
     5  write(sink, prefix ‖ ssHeader)                                        # 44 bytes
     6  n ← max(1, ceil(P / chunkSize))
     7  for i in 0 .. n-1:
     8      plain ← read(source, i · chunkSize, min(chunkSize, P - i · chunkSize))
     9      tag   ← (i == n-1) ? TAG_FINAL : TAG_MESSAGE
    10      write(sink, crypto_secretstream_xchacha20poly1305_push(state, plain, prefix, tag))
    11      release(plain)                       # nothing but the current chunk stays live
```

A conforming writer holds at most one plaintext chunk and one ciphertext chunk at a time
(line 11 is the whole point of the exercise; an implementation that accumulates `plain` into an
array has implemented nothing).

### 4.2 Decrypt

```
decryptV1(source, dek) -> sink:
     1  hdr ← read(source, 0, 44);  if length(source) < 44: raise InvalidHeader
     2  assert hdr[0..4] == "NEB1"                             else InvalidHeader
     3  assert hdr[4] == 0x01                                  else InvalidHeader("version")
     4  assert hdr[5] == 0x01                                  else InvalidHeader("alg")
     5  assert hdr[6..8] == 0x0000                             else InvalidHeader("reserved")
     6  C ← be32(hdr[8..12]);  assert 4096 ≤ C ≤ 16777216      else InvalidHeader("chunkSize")
     7  P ← be64(hdr[12..20])
     8  n ← max(1, ceil(P / C))
        assert length(source) == 44 + P + 17·n                 else InvalidHeader("length")
     9  prefix ← hdr[0..20]
    10  state ← crypto_secretstream_xchacha20poly1305_init_pull(hdr[20..44], dek)
    11  for i in 0 .. n-1:
    12      want   ← min(C, P - i·C)
    13      cipher ← read(source, 44 + i·(C+17), want + 17)
    14      (plain, tag) ← crypto_secretstream_xchacha20poly1305_pull(state, cipher, prefix)
    15      if pull failed: raise AuthenticationFailure
    16      assert length(plain) == want                       else AuthenticationFailure
    17      assert tag == (i == n-1 ? TAG_FINAL : TAG_MESSAGE) else AuthenticationFailure
    18      write(sink, plain);  release(plain)
```

Step 8 is what makes a truncated or extended blob fail before a single byte is decrypted.
Step 17 is what makes a *re-framed* blob fail — an attacker who deletes trailing chunks and
rewrites `plaintextLength` gets past step 8, and is caught here by the missing FINAL, or by the
AD mismatch at step 14 because `plaintextLength` is authenticated.

### 4.3 Choosing the writer

```
writeEncrypted(bytes, dek):
    if isFileBody and chunkedWritesEnabled:  return encryptV1(bytes, dek)
    else:                                    return encryptV0(bytes, dek)   # metadata, or pre-rollout
```

`chunkedWritesEnabled` is the rollout gate; see §10.

---

## 5. Security properties

What v1 gives, and what each rests on:

| Property | Mechanism |
|---|---|
| Confidentiality | XChaCha20-Poly1305, per-file 256-bit DEK — unchanged from v0 |
| Per-chunk integrity | Poly1305 tag per chunk (17 bytes) |
| **Reordering resistance** | secretstream's chained state — chunk `i` cannot verify in position `j` |
| **Truncation resistance** | `TAG_FINAL` on the last chunk (step 17) *and* the length check (step 8) |
| **Extension resistance** | length check (step 8) — appended chunks make the arithmetic fail |
| **Header integrity** | the 20-byte prefix as AD on every chunk (§3.3) |
| Cross-file splicing resistance | distinct DEK and distinct random `ssHeader` per file |

Unchanged from v0, and still true: the server sees ciphertext length and nothing else. Chunking
does not change what is leaked — `ciphertextLength` determined plaintext length before, and still
does.

**Not provided, deliberately:** the DEK is not bound to the file id, so a server that can move
blobs between file records could serve file A's ciphertext as file B, and it would decrypt
cleanly for anyone holding A's DEK. This is a pre-existing property of v0, not something v1
introduces — but the AD field is where a fix would go (bind the file id into the prefix), and
whoever implements v1 is the person best placed to decide whether to take that on. It is out of
scope here because it needs a decision about version-history blobs, which share a DEK across
revisions of the same file id.

---

## 6. Choices considered

### 6.1 secretstream chunks vs. an independent-nonce STREAM construction

The alternative to chunking secretstream is the STREAM construction used by `age` and Tink: each
chunk is an independent AEAD message under a nonce of `random_prefix ‖ counter ‖ last_flag`. It
gives everything above **plus random access** — chunk `k` is decryptable without touching chunks
`0..k-1`.

Rejected for v1:

- **It is new cryptographic construction work in four codebases.** Nonce derivation, counter
  overflow, and the final-flag rule are exactly the details that are easy to get subtly wrong and
  impossible to notice when you do — a wrong implementation still round-trips against itself.
  secretstream is libsodium's own answer to "encrypt a large file in chunks" and gets the chaining,
  the tags and the state right by construction.
- **The motivating problem is memory, not seeking.** Chunked secretstream solves memory
  completely.
- **It costs nothing to defer.** The `alg` byte exists precisely so that a seekable mode is
  `alg = 0x02` with the same magic, the same header and the same dispatch — an additive change,
  not a second migration.

### 6.2 Chunk size: 1 MiB

| Size | Overhead | Live memory per chunk | Chunks in a 500 MB video |
|---|---|---|---|
| 64 KiB | 0.026% | ~128 KB | 7,630 |
| **1 MiB** | **0.0016%** | **~2 MB** | **477** |
| 4 MiB | 0.0004% | ~8 MB | 120 |

1 MiB keeps per-chunk memory irrelevant on a phone while keeping the chunk count low enough that
per-call overhead (a WASM boundary crossing per chunk in the browser) stays invisible. 64 KiB —
`age`'s choice — is tuned for a different constraint (streaming over a pipe) and costs 16× the
calls for overhead nobody can measure either way.

Writers MAY use a different size within the accepted range; the format carries it, so a client
that wants 4 MiB for its own uploads interoperates with no coordination.

### 6.3 A magic prefix rather than a sidecar version field

The alternative is storing the format version next to the file in the DB. Rejected: the ciphertext
and its version must travel together. Version history, offline stores, the search-index snapshot
and any future export all move blobs around without carrying the DB row alongside, and a blob that
cannot say what it is will eventually be decrypted by something that guessed wrong.

---

## 7. Random access, and what v2 would take

v1 is **sequential**: secretstream's state chains from chunk to chunk, so decrypting chunk `k`
means pulling chunks `0..k`. Practical consequences:

- **Whole-file read** (every current use: open a document, view a photo, restore a version) —
  unaffected, constant memory.
- **Seek to the middle of a 500 MB video** — requires decrypting ~250 MB first. Constant memory,
  but seconds of CPU. Acceptable for "play from the start"; not acceptable for scrubbing.
- **HTTP Range** resumes an interrupted *download* as it always did — the bytes are just bytes.
  It does not let decryption resume: secretstream state cannot be reconstructed from the middle
  of a stream, so a resumed download still decrypts from chunk 0. Constant memory throughout,
  but the CPU is spent again.

**What Drive iOS does for a large video (round 3, 2026-11-29).** It plays a NEB1 or Photos-chunked
body **progressively**: the ciphertext downloads front to back in ranged requests, each chunk is
authenticated before its plaintext reaches a temp file, and the player's range requests are answered
as soon as the download has reached them (`ProgressiveDecryptBuffer`, over
`DriveFileCrypto.ChunkedStreamDecryptor` in `neutrino_shared_ios`). A faststart MP4 starts after its
first chunks; one with its index at the end waits for the download to get there; seeking ahead of
the download waits for it. Unlike v0 streaming, which hands the player unauthenticated bytes, every
byte served this way is verified. A v0 body still streams by random access as before.

If scrubbing becomes a requirement, `alg = 0x02` is a per-chunk-independent AEAD (§6.1) with the
same 44-byte header. Chunk `k` is then addressable directly by HTTP Range at
`44 + k·(C+17)`, which is what makes a `MediaSource`-backed player possible. Everything in this
spec other than §4.1 line 10 and §4.2 lines 10–17 stays as written.

---

## 8. Implementation notes

### 8.1 Web: keeping the JS heap flat

The format is only half of it. A v1 writer that reads the whole source into an `ArrayBuffer` has
changed the wire bytes and nothing else.

**Source → chunks.** Take the source as a `Blob`/`File` and slice it:
`await blob.slice(i * C, (i + 1) * C).arrayBuffer()`. Each slice is read from browser-managed
(often disk-backed) storage on demand.

**Chunks → sink.** Accumulating ciphertext chunks in an array puts the whole ciphertext back in
the heap. Two ways not to:

```ts
// Preferred: let the browser drain a stream into a (possibly disk-backed) Blob.
const stream = new ReadableStream({
  async pull(controller) { /* … push one ciphertext chunk, close on the last … */ },
});
const cipherBlob = await new Response(stream).blob();

// Fallback where streams are awkward: Blob parts are references, not copies.
let cipherBlob = new Blob([headerBytes]);
for (…) cipherBlob = new Blob([cipherBlob, chunkBytes]);
```

Then hand `cipherBlob` to the existing XHR upload path, which keeps the progress events.

**Zip → encrypt without materialising.** For the Takeout import specifically, `entry.blob()`
(`web/apps/web/src/lib/takeout/archive.ts:218`) still materialises the whole entry before any of
this runs, so the import's peak stays at 1× file size until that changes too. zip.js can write an
entry into a `WritableStream`, which would close the last gap — **verify the exact API against the
pinned `@zip.js/zip.js` 2.8.x before planning on it.**

**libsodium.** `crypto_secretstream_xchacha20poly1305_push(state, message, ad, tag)` — the third
argument is the AD, currently passed as `null` by v0. State is a JS object held across calls;
`init_push` once per file, not per chunk.

### 8.2 Swift (Mac, iOS)

`sodium.secretStream.xchacha20poly1305.initPush(secretKey:)` returns a stream object whose
`push(message:tag:)` is called per chunk — the existing call sites already use it, they just call
it once. Read the source with `FileHandle` reads of `chunkSize` (or `InputStream`) rather than
`Data(contentsOf:)`, and write with `FileHandle.write` rather than accumulating `Data`.

The AD caveat in §3.3 was checked and holds for swift-sodium; see the note there.

### 8.3 The local stores are not on the wire

`OfflineStore.swift` (both iOS apps), `SearchIndexStore.swift` (docs) and
`VersionHistoryService.swift` use the same framing for blobs that **never leave the device**.
They can adopt v1 whenever convenient, or never. They are listed in §9 for completeness, not as
rollout dependencies.

---

## 9. Inventory: what changes

Verified call sites as of 2026-08-13.

### `web` — the format itself

| File | Role |
|---|---|
| `packages/e2e-crypto/src/crypto.ts:85` | `encryptFile` → gains v1 writer + streaming variant |
| `packages/e2e-crypto/src/crypto.ts:104` | `decryptFile` → gains v0/v1 dispatch (§3.5) |
| `packages/e2e-crypto/src/crypto.ts:249` | `encryptMetadata` → **stays v0** (§2 non-goals) |

### `web` — producers (call `encryptFile`)

`packages/api-drive/src/client.ts:632` (`uploadEncryptedFile` — the photos/media path, the one
that motivated this), `:718`, `:741`, `:764`, `:785`;
`packages/api-sheets/src/index.ts:281`; `packages/api-diagrams/src/index.ts:252`;
`apps/web/src/lib/searchIndexSnapshot.ts:146`.

### `web` — consumers (call `decryptFile`)

`app/(apps)/sheets/editor/hooks/usePersistence.ts:499`;
`app/(apps)/docs/editor/DocEditor.tsx:795`;
`app/(apps)/slides/editor/SlideEditor.tsx:459`;
`app/(apps)/diagrams/editor/DiagramEditor.tsx:236`;
`app/(apps)/notes/editor/page.tsx:151,156`;
`app/(apps)/photos/editor/PhotoEditor.tsx:246`;
`components/DocumentPreviewModal/DocumentPreviewModal.tsx:111,191,344,478,483,594`;
`lib/driveImages.ts` (via the resolver described in `web/CLAUDE.md`).

Most of these need **no change at all** — they call `decryptFile(bytes, dek)` and get bytes back.
The dispatch happens inside. Only paths that want constant memory (photos, media preview,
downloads) need the streaming variant.

### Native

Updated 2026-12-01, after the editor writers (#350). Every body reader below goes through its platform's shared reader.

| Codebase | File | Reads | Writes |
|---|---|---|---|
| `neutrino_shared_ios` | `Sources/NeutrinoCrypto/DriveFileCrypto.swift`, `ChunkedStreamDecryptor.swift` — every iOS app and the Mac Drive client | v0, NEB1, Photos-chunked: in memory, file to file, and incrementally as a download arrives | NEB1: in memory, from a file, chunk by chunk to a closure |
| `neutrino_drive_ios_mobile` | `Services/E2EEUploader.swift`; `DownloadService.swift`, `E2EEDownloader.swift` (Files app), `EncryptedMediaStream.swift` + `ProgressiveDecryptBuffer.swift` (streaming playback) | every shape, through `DriveFileCrypto`; streaming playback is progressive for chunked bodies (§7) | NEB1 from disk — videos and, since round 3, pictures |
| `neutrino_photos_ios_mobile` | `Services/MediaContentService.swift`, `MediaCrypto.swift` | every shape, through `DriveFileCrypto` | NEB1 for every body, in memory and from disk (round 3) |
| `neutrino_drive_mac_desktop` | `NeutrinoDriveCore/Services/SyncEngine.swift`, `DriveAPIService.swift` | every shape, through `DriveFileCrypto`; sync downloads stream to disk and decrypt file to file (#353) | NEB1, encrypted from the file into a request body file and streamed (round 3) |
| `neutrino_drive_windows_desktop` | `crates/neutrino-core/src/crypto.rs`, `api.rs` (`EncryptedBody`) | every shape, downloads streamed file to file | NEB1, encrypted from the file into a body file and streamed (round 3; v0 before) |
| `neutrino_shared_android` | `neutrino-core/.../core/crypto/FileCrypto.kt`, `SecretStream.kt` | every shape, in memory and streamed | NEB1 (`SecretStream.encryptNeb1`) and v0 (`FileCrypto.encryptFile`) |
| `neutrino_drive_android_mobile`, `neutrino_photos_android_mobile` | uploaders | every shape, through `FileCrypto` | NEB1, a chunk at a time |
| `neutrino_docs_ios_mobile`, `neutrino_notes_ios_mobile`, `neutrino_sheets_ios_mobile`, `neutrino_slides_ios_mobile`; `neutrino_docs_android_mobile`, `neutrino_notes_android_mobile`, `neutrino_sheets_android_mobile` | content services (editor saves, offline edits, Notes version restores, Docs pictures) | every shape, through the shared reader | NEB1, in memory (#350; v0 before) |
| `neutrino_calendar_ios_mobile`, `neutrino_calendar_android_mobile` | `AttachmentFiles` | every shape, through the shared reader | NEB1, in memory (#350; v0 before) |
| `neutrino_atlaskit` | `Sources/AtlasDrive/DriveVaultRemote.swift` (Atlas pages) | every shape, through `DriveFileCrypto` | NEB1, in memory (#350; v0 before). `DeviceSealer` stays v0: it seals a device-local secret, not a Drive body |

**Missed by round 1, found 2026-11-15.** Five clients decrypted file bodies with their own v0-only
secretstream calls rather than through the shared readers: the Android Drive downloader and the
Docs, Notes, Sheets and Slides iOS content services. Round 2a fixed them.

**Missed by round 2, found 2026-11-29.** Drive iOS kept two v0-only body readers after its writer
switched to NEB1: the Files app (`E2EEDownloader`, over Drive's own `SecretStreamCrypto`), which
then could not open any newly uploaded file, and large-video streaming (`EncryptedMediaStream`),
which could not play one. Round 3 fixed both, and Drive iOS's `BodyDecryptGuardTests` now fails on
any v0-only decrypt outside the places it is meant to be. **When adding or changing a client, grep it
for `initPull`, `SecretStream.decrypt` and `SecretStreamCrypto.decrypt` before counting it as a
reader** — twice now a client had a second decrypt path nobody listed.

Two v0-only readers are deliberately left alone: the **search-index snapshot**
(`SearchSnapshotCrypto.swift` in Drive iOS; the web writes it with `encryptFile`, which stays v0),
and the device-local stores in §8.3. The Docs search-index snapshots (`SearchIndexStore.swift` on iOS,
`SearchService.kt` on Android) are device-local too and stay v0, written and read by the same app.

### Server

**Nothing.** Confirmed: no Rust code parses the ciphertext framing; `NamedFile` already serves
Range requests. If an implementation finds itself editing `src/drive/`, something has gone wrong.

---

## 10. Rollout

The failure mode to design against: a client writes v1, an older client reads it, and the user's
file is unopenable. The ordering below is the whole mitigation.

**Phase 1 — readers everywhere.** Ship v0/v1 dispatch (§3.5) to web, Mac, both iOS apps. No
client writes v1. This phase is safe in any order and can ship over as many releases as it takes.

**Phase 2 — vectors and cross-client proof.** §11. Every client decrypts the canonical vectors in
CI. No writer ships until this is green everywhere.

**Phase 3 — gated writes.** Add `e2eeChunkedWrites` to the feature-flag system
(`GET /api/v1/feature-flags`; see the Feature flags section of `web/CLAUDE.md`) defaulting to
off. Enable for internal accounts, then broadly.

- **Update (2026-11-15): two rounds, ordered by release.** With no flag, merging a writer ships
  it, so writes are a separate round from the readers they depend on:
  - **Round 2a — the remaining readers, and streaming reads.** Android Drive's downloader and the
    Docs, Notes, Sheets and Slides iOS content services (§9, "Missed by round 1"); Windows
    downloads streamed to disk and decrypted file to file. All branch `feature/neb1-chunked-writes`.
  - **Round 2b — writes on, once every 2a reader is released.** The web writes file bodies as NEB1
    (uploads stream from the `Blob`, never whole); Drive iOS photo sync exports to disk and encrypts
    file to file, lifting the 512 MB cap and the videos-alone rule; Android Drive and the macOS
    Drive client write NEB1 through their shared libraries. Branch `feature/neb1-writes-on`, opened
    as drafts until 2a has shipped. The search-index snapshot and encrypted metadata stay v0.
- **Update (2026-11-14): the flag is gone.** Neutrino ships no feature flags during the beta
  (`agent_docs/developer_workflow.md` Step 4), so `e2eeChunkedWrites` was removed (migration 00156)
  and `GET /api/v1/feature-flags` no longer carries it. Drive iOS reads a missing key as off, so it
  keeps writing the pre-NEB1 format. Turning NEB1 writes on is now a change in each writing client,
  made once every reader in use can open NEB1 — the ordering rule below still applies, enforced by
  release order instead of a switch. The web does not write NEB1 yet.
- **Neutrino Photos iOS wrote chunked files before this gate existed** (§3.6) and is left as it is:
  it chunks only originals it could not otherwise upload, and Phase 1's readers are what open them
  everywhere. It is not retrofitted behind the flag.
- Native clients must honour the same flag. An iOS build that ignores it and writes v1 to an
  account whose Mac client predates Phase 1 is exactly the bug this ordering prevents.
- A client that cannot yet read v1 must never be able to enable writing it. Gate the flag's
  *effect* on the reading code being present in that build, not only on the flag.

- **Update (2026-11-29): round 3 — the gaps after the writers went on.** Branch
  `feature/neb1-round-3` in `neutrino_shared_ios`, `neutrino_drive_ios_mobile`,
  `neutrino_photos_ios_mobile`, `neutrino_drive_mac_desktop`, `neutrino_drive_windows_desktop` and
  this repo (spec only). Merge `neutrino_shared_ios` first; the rest in any order.
  - **Readers.** Drive iOS's Files app and large-video streaming decrypted v0 only (§9, "Missed by
    round 2"); both now read every shape, large chunked videos playing progressively (§7). The
    shared package gains `ChunkedStreamDecryptor`, and its in-memory NEB1 reader and writers no
    longer trap on a `Data` that is a slice of a larger buffer.
  - **Writers.** Neutrino Photos iOS writes NEB1 for every body instead of v0 and Photos-chunked.
    The Mac and Windows clients encrypt uploads from the file into a request body file and stream it
    — Windows switching from v0 to NEB1 as it does. Drive iOS exports pictures to disk and encrypts
    them from there, as it already did videos.
  - **Still open:** the editor apps and Android Calendar attachments save v0 (§9; done in #350,
    below); the Photos extension's 32 MB limit (lifted in #351, below); the Mac's sync *downloads* still decrypt in memory, whatever the
    shape (done in #353, below); Windows downloads stream, but a v0 body is still decrypted whole (a single message can
    only be authenticated whole).

**Editor writers (#350, 2026-12-01).** Branch `feature/neb1-editor-writes` in each repo. Every
remaining v0 body writer moves to NEB1, in memory: the Docs, Notes, Sheets and Slides content
services on iOS and the Docs, Notes and Sheets ones on Android (saves, offline edits, Notes version
restores, Docs pictures), Calendar attachments on iOS and Android, and Atlas pages. The iOS Calendar
and Atlas writers were not in §9's list; the audit for #350 found them. No reader changes: every
reader of these bodies already went through the shared reader. After this, only the deliberate v0
writers remain: encrypted metadata, the search-index snapshots and the device-local stores.

**Mac sync downloads (#353, 2026-12-01).** Branch `feature/mac-streaming-downloads` in
`neutrino_drive_mac_desktop` and this repo (spec only). `DriveAPIService.download` writes the body
to a temporary file as it arrives, and `SyncEngine.materialize` decrypts it file to file through
`DriveFileCrypto.decrypt(from:to:dek:)`, staging the plaintext beside the destination and swapping
it in; the checksum is read back from disk. NEB1 and Photos-chunked bodies cost about one chunk of
memory; a v0 body is still opened whole, as on Windows.

**Photos extension cap (#351, 2026-12-01).** Branch `feature/photo-extension-large-assets` in
`neutrino_drive_ios_mobile` and this repo (spec only). The Drive iOS Photos background-upload
extension left assets over 32 MB to the app because encryption used to be in memory. Round 3 had
already made its exports files and its bodies NEB1 encrypted from them a chunk at a time, so only
the cap remained; it is now the app's (`PhotoSyncRules.maxAssetBytes`, 10 GiB). An entry still
being prepared when iOS ends the run is released rather than left claimed for the handoff lease.
The Drive share extension's 25 MB cap is separate: it still reads each item into memory.

**Phase 4 — default on.** Flip the default once telemetry shows no v1-decrypt failures. Keep the
flag for one release cycle as a kill switch.

**Rollback.** Turning the flag off stops new v1 blobs; it does not un-write existing ones, which
is why Phase 1 must be complete and verified before Phase 3 starts. There is no version of this
where writes ship first.

---

## 11. Tests

### 11.1 Canonical vectors

secretstream headers are random, so encryption is not reproducible and vectors must be
**decrypt** vectors. Generate once, commit as fixtures, and have every codebase decrypt the same
bytes:

| Vector | Contents |
|---|---|
| `v1-empty` | `P = 0` — one empty FINAL chunk |
| `v1-single` | `P = 100`, `C = 4096` — one partial chunk |
| `v1-exact` | `P = 8192`, `C = 4096` — two full chunks, last one exactly full |
| `v1-multi` | `P = 10000`, `C = 4096` — three chunks, last one partial |
| `v1-1mib` | `P = 3 MiB + 7`, `C = 1 MiB` — the production shape |
| `v0-legacy` | a v0 blob — must still decrypt after the dispatch lands |
| `v0-magic-collision` | a v0 blob hand-crafted to start with `NEB1` — must decrypt as v0 (§3.5) |

**As implemented:** one file, `web/packages/e2e-crypto/src/__tests__/fixtures/chunked_file_vectors.json`,
generated by `web/packages/e2e-crypto/scripts/generate-chunked-file-vectors.mjs` — an implementation
over libsodium independent of `crypto.ts`, so the package's own code is checked against a second
one. `cases` must decrypt (with `chunkSize` as the file metadata where given) and match `sha256`;
`rejected` must fail. It adds four Photos-chunked cases (§3.6) — including `photos-1mib`, which must
also open with no metadata — and three Photos negatives. `v1-1mib` is `1 MiB + 7` bytes rather than
`3 MiB + 7`, to keep a file every client vendors under 3 MB; it still crosses a full chunk. **This
copy in `neutrino` is the only editable one**; every other client vendors it unchanged.

### 11.2 Negative vectors — every one MUST fail to decrypt

Truncated final chunk · a whole chunk removed with `plaintextLength` rewritten to match · two
chunks swapped · one ciphertext byte flipped · `chunkSize` altered in the header · `reserved` set
non-zero · `alg = 0x02` (unimplemented) · `chunkSize = 1024` (below the floor) ·
`chunkSize = 0x40000000` (above the ceiling) · a v1 blob decrypted with the wrong DEK.

A "fails" that returns garbage rather than raising is a bug of the same severity as decrypting
wrongly.

### 11.3 Properties

- **Round-trip** at sizes `0, 1, C-1, C, C+1, 2C, 2C+1` for `C` at both ends of the accepted range.
- **Cross-client**: web-encrypted → Swift-decrypted, and Swift-encrypted → web-decrypted, in CI.
  This is the test that would have caught an AD mismatch (§3.3), and the one most likely to be
  skipped because it needs both toolchains. It is not optional.
- **Memory**: encrypt a synthetic 200 MB source and assert peak heap stays below a small multiple
  of `chunkSize`. `web/apps/web/src/__tests__/takeout/archive.test.ts` already does the analogous
  thing for the zip reader by counting sliced bytes — same trick, instrument the allocation path.
- **v0 still round-trips** unchanged, byte for byte, in every codebase.

---

## 12. Open questions

1. **Chunk size for the Mac sync agent.** 1 MiB is chosen for browsers. The File Provider
   extension has a tighter memory budget and a different access pattern; does it want its own
   writer-side value? The format allows it with no coordination — the question is whether anyone
   has measured.

2. **Version history and DEK reuse.** Revisions of one file share a DEK. That is fine for
   confidentiality (each revision has its own random `ssHeader`), but it is the thing that makes
   binding the file id into the AD (§5) less obvious than it looks. Decide before, not during,
   any future `alg = 0x02` work.

3. ~~Fallback if a Swift binding lacks AEAD additional data.~~ **Resolved (2026-11-13):** every
   Swift, Rust and JS binding has it (§3.3). Android's own Kotlin secretstream gains it.

4. **Does the search-index snapshot want v1?** It is a single blob that grows with the library and
   is re-uploaded on change. Probably yes, mechanically; nobody has measured how big it gets.
