# Finding the people in photos, on the device

Issue #392. Photos are encrypted, so a server cannot look for faces in them: the old scan was handed ciphertext and
found nothing. The browser now does it, and what it finds is saved where only the user can read it.

## What happens

1. With **Find the people in my photos** on (`photos.autoFaceDetect`, off by default), an open Photos page goes through
   the library, newest first (`lib/people/scan.ts`). It downloads and decrypts each picture as the viewer does; one
   the browser cannot read, or over 40 MB, is looked at through its preview.
2. A worker (`faceWorker.ts`) finds the faces and gives each a *print*: 128 numbers that are close together for one
   person and far apart for two. The models are part of our own build, 13 MB with the code, fetched the first time.
3. `grouping.ts` says whose face each one is.
4. The result is one document for the account (`document.ts`), saved sealed.

Each picture is looked at once, by whichever device gets there first, and again if its file changes. One tab works at
a time. Closing the page stops it, and the next visit carries on.

**No picture of a face is stored.** The screens cut faces out of the photo's own preview (`FaceCrop.tsx`), so somebody
in a locked or deleted photo disappears with it.

## The document

`photo_people` holds a version, a size and a sealed key; the bytes are in the private store under
`photo-people/<user>/<version>`.

    GET /api/v1/photos/people/document                  ciphertext; x-version, x-wrapped-key, x-key-version; ETag
    PUT /api/v1/photos/people/document?baseVersion=N    409 when N is no longer what is stored

The body is `encryptFile(JSON, key)` and `x-wrapped-key` is `encryptFileKey(key, the user's public key)`, the same two
functions as for a file. `x-key-version` says which of the user's keys, so it still opens after a key change. The JSON
is `PeopleDocument` with `v: 1`. A phone app that wants people reads and writes exactly this, so treat it as a wire
format: an app that meets a higher `v` must not save over it.

On a 409 the device reads the other version and combines them: for each photo and each person, the later change wins.
A document that cannot be opened is reported, never replaced by an empty one.

What the server can still tell: that somebody uses this, roughly how many faces they have (the size), and when it
changes.

## Grouping

- A face joins the person whose average print is nearest, if within `SAME` (0.42). Otherwise it is somebody new.
- Two faces in one picture are never one person.
- `MAYBE` (0.55) is close enough to ask about under Suggestions, and only for people who have a name.
- After a scan, groups that have grown together are joined. Two named people never are.
- "This is somebody else" and a rejected suggestion are remembered on the face (`not`).

The library suggests 0.6 for one person. On its own example photos two different people came as near as 0.45, so this is
stricter: a person split in two is one click to merge, and two people mixed up is a face-by-face repair.

## The model

[`@vladmandic/face-api`](https://github.com/vladmandic/face-api) 1.7.15 (MIT), with TensorFlow.js inside: SSD MobileNet
v1 to find faces, a 68-point landmark net to straighten them, and a port of dlib's ResNet-34 for the prints. It runs on
WebGL where a worker may use it and on the CPU otherwise. Measured on a Mac: 2 to 3 s a picture with software WebGL and 7 s on
the CPU. A real graphics chip should be faster but has not been measured.
It needs no `eval`. `FINDER_VERSION` goes up when a change of model means looking at everything again; prints from two
models cannot be compared.

The package and the models are published under the MIT licence, but the detector was trained on WIDER FACE, whose
pictures are offered for research. Somebody selling Neutrino should take advice on that, or train their own.

These models are known to do less well on children and on some groups of people than on others.

## What the server had

Older accounts had names and groups in `persons`, `faces` and the albums made from them. While both existed, the first
device to find no document copied those over and saved them sealed. Migration `00173` deletes the server's copy, along
with its routes. **It must not be deployed** until everybody who named people has opened Photos on the web once. This
counts those who have not:

    SELECT COUNT(DISTINCT p.user_id) FROM persons p
    LEFT JOIN photo_people d ON d.user_id = p.user_id
    WHERE p.name IS NOT NULL AND d.user_id IS NULL;

SQLite leaves deleted rows in the file's free pages until they are reused or `VACUUM` is run, and backups taken before
it still hold them.

## Not done

The phone apps do not show people. They never did, and nothing they use has changed.
