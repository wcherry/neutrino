/** Going through the library for faces, newest photo first, while Photos is open. */
import { ApiClientError } from '@neutrino/api-core';
import type { PhotoResponse } from '@neutrino/api-photos';
import { readStoredImage, storageApi } from '@neutrino/api-drive';
import { toRenderableImageBlob } from '@/lib/heic';
import { loadPlainBlob } from '@/lib/plainFileBlob';
import { FINDER_VERSION, type PeopleDocument } from './document';
import type { FaceFinder } from './faceFinder';
import { joinGroups, looksOf, placeFaces } from './grouping';
import type { PeopleStore } from './store';

/** Above this the preview is looked at instead: it is nearly always a raw file or a panorama. */
const LARGEST_DOWNLOAD = 40 * 1024 * 1024;
/** One picture may fail for its own reasons; this many in a row are the finder's or the server's. */
const GIVE_UP_AFTER = 5;

/** A picture this session cannot open is not a sign of anything: there may be many of them. */
class CannotOpen extends Error {}

async function open(read: ReadPicture, photo: PhotoResponse, kind: 'whole' | 'preview') {
  try {
    return await read(photo, kind);
  } catch (e) {
    const offline = e instanceof TypeError || (e instanceof ApiClientError && e.statusCode >= 500);
    throw offline ? e : new CannotOpen(e instanceof Error ? e.message : String(e));
  }
}

export const needsLook = (doc: PeopleDocument, photo: PhotoResponse) => {
  const known = doc.photos[photo.fileId];
  return photo.mimeType.startsWith('image/') && (!known || known.finder < FINDER_VERSION || known.bytes !== photo.sizeBytes);
};

export type ReadPicture = (photo: PhotoResponse, kind: 'whole' | 'preview') => Promise<Blob | null>;

export const pictureReader = (userId: string): ReadPicture => async (photo, kind) => {
  if (kind === 'whole') {
    if (photo.sizeBytes > LARGEST_DOWNLOAD) return null;
    const picture = await loadPlainBlob(photo.fileId, userId, true);
    return toRenderableImageBlob(picture).catch(() => null);
  }
  const url = storageApi.getThumbnailUrl(photo.thumbnailUrl);
  return url ? readStoredImage(url) : null;
};

export interface ScanProgress { done: number; total: number }

/** Resolves when there is nothing left to look at, or `signal` says to stop, with how many it could not open. */
export async function scanLibrary(
  store: PeopleStore,
  library: PhotoResponse[],
  finder: Pick<FaceFinder, 'find'>,
  read: ReadPicture,
  signal: AbortSignal,
  onProgress: (p: ScanProgress) => void,
): Promise<number> {
  const start = store.get();
  if (start.status !== 'ready') return 0;
  const todo = library.filter((p) => needsLook(start.doc, p));
  let looks = looksOf(start.doc);
  let last = start.doc;
  let failures = 0;
  let unopened = 0;
  for (const [done, photo] of todo.entries()) {
    if (signal.aborted) break;
    onProgress({ done, total: todo.length });
    try {
      let found: Awaited<ReturnType<FaceFinder['find']>> = { unreadable: true };
      for (const kind of ['whole', 'preview'] as const) {
        const picture = await open(read, photo, kind);
        if (signal.aborted) return unopened;
        if (picture) found = await finder.find(picture);
        if (!('unreadable' in found)) break;
      }
      // Recorded as having nobody in it when it cannot be read, or it would be downloaded forever.
      const seen = 'unreadable' in found ? { ratio: 1, faces: [] } : found;
      if (signal.aborted) return unopened;
      store.update((doc) => {
        // Somebody was renamed, merged or moved in the meantime.
        if (doc !== last) looks = looksOf(doc);
        last = placeFaces(doc, looks, photo.fileId, { finder: FINDER_VERSION, bytes: photo.sizeBytes, ...seen }, Date.now(), () => crypto.randomUUID());
        return last;
      }, 'scan');
      failures = 0;
    } catch (e) {
      console.warn('[people] could not look at', photo.fileId, e);
      unopened += 1;
      if (!(e instanceof CannotOpen) && ++failures >= GIVE_UP_AFTER) throw e;
    }
  }
  if (todo.length > 0) store.update((doc) => joinGroups(doc, Date.now()), 'scan');
  await store.save();
  return unopened;
}
