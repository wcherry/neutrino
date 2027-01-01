# Sealed thumbnails

Every encrypted file can have a cover thumbnail, which used to be stored as an ordinary picture
anyone with the server's disk could look at. It is now sealed with the file's own key (#383).

## Format

    "NTH1"  4 bytes, ASCII
    body    the image, encrypted as a small file is: [24-byte header][one FINAL secretstream message]

The image is a JPEG, PNG or WebP of at most 512 KB. The key is the file's DEK, so whoever can open the
file can see its thumbnail, folder links included. The random header keeps the two uses of the key
apart. `web/packages/e2e-crypto/src/__tests__/fixtures/sealed_thumbnail_vectors.json` holds examples
every implementation must open.

## Reading

`GET /api/v1/drive/files/{id}/thumbnail` answers a sealed one as
`application/vnd.neutrino.sealed-thumbnail`, with two headers:

- `x-file-key`: the file's key, sealed to the caller. The same value as `GET /files/{id}/key`.
- `x-file-key-version`: which of the caller's keys opens it.

So a grid of them needs one request each. Decide by the first four bytes, not the content type: an
older server stores a sealed thumbnail as `image/jpeg`. If the headers are missing, ask for the key.
If the thumbnail doesn't open, show what is shown for a file without one.

## Writing

Send the sealed bytes where the image went before: `thumbnail_b64` on an upload or autosave, or
`PUT /files/{id}/thumbnail`. Files without a key keep readable thumbnails, since the file itself is.

For thumbnails stored before this, `GET /api/v1/drive/readable-thumbnails` names up to 50 of the
caller's encrypted files that still have a readable one. A client seals each and puts it back with
`?same_picture=true`, which leaves the file's modified time alone and never replaces a sealed
thumbnail, then asks again until none are left. The web app does this in the background
(`useSealThumbnails.ts`).

## Order of release

An app that can't read sealed thumbnails shows a file icon instead. Release apps that read them
first, and the ones that write them after that.
