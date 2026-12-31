import { ApiClientError } from '@neutrino/api-core';
import { encryptionApi, filesystemApi, openFileKey, storageApi } from '@neutrino/api-drive';
import { albumsApi, photosApi } from '@neutrino/api-photos';
import { calendarApi } from '@neutrino/api-calendar';
import {
  decryptFileInPieces, getSessionKeyPairForVersion, initSodium, openPlace, placeKeyVersion, type PlacePayload,
} from '@neutrino/e2e-crypto';
import { piecesOf } from './target';
import type { ExportSource } from './run';

/** The signed-in user's account. Their encryption key has to be unlocked. */
export function accountSource(userId: string): ExportSource {
  return {
    getFolderContents: (id, query) => filesystemApi.getFolderContents(id, query),
    listPhotosByFiles: (ids) => photosApi.listPhotosByFiles(ids),
    listAlbums: () => albumsApi.listAlbums(),
    listAlbumPhotos: (id) => albumsApi.listAlbumPhotos(id),
    exportCalendars: () => calendarApi.exportCalendars(),

    async open(file) {
      await initSodium();
      let blob: Blob;
      try {
        blob = await storageApi.downloadFile(file.id);
      } catch (err) {
        if (err instanceof ApiClientError && err.code === 'NO_CONTENT') return null;
        throw err;
      }
      if (!blob.size) return null;
      const ref = await encryptionApi.getFileKey(file.id);
      return ref ? decryptFileInPieces(blob, await openFileKey(userId, file.id, ref)) : piecesOf(blob);
    },

    async places() {
      await initSodium();
      const places: PlacePayload[] = [];
      let unreadable = 0;
      for (const record of (await calendarApi.listTaskPlaces()).places) {
        try {
          const pair = getSessionKeyPairForVersion(userId, placeKeyVersion(record.encryptedPayload));
          if (!pair) throw new Error('No key for this place');
          places.push(openPlace(record.encryptedPayload, pair.publicKey, pair.secretKey));
        } catch {
          unreadable += 1;
        }
      }
      return { places, unreadable };
    },
  };
}
