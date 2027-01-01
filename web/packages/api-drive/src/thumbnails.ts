/**
 * A file's cover thumbnail, opened if it is sealed (`agent_docs/sealed-thumbnails.md`). The server
 * sends the reader's own copy of the file's key along with it, in headers.
 */
import { BASE_URL, createImageLoader, getCurrentUserId, request, type RequestConfig } from '@neutrino/api-core';
import { openFileKey } from './client';
import type { FileKeyResponse } from './types';

const SEALED = 'application/vnd.neutrino.sealed-thumbnail';

/** Whether these are the four letters a sealed thumbnail starts with, without loading the crypto. */
async function isSealed(picture: Blob): Promise<boolean> {
  return picture.type === SEALED || (await picture.slice(0, 4).text()) === 'NTH1';
}

/** Reads the picture at `path`. `openKey` turns the reader's copy of the file's key into the key. */
export async function readThumbnail(
  path: string,
  openKey: (key: Pick<FileKeyResponse, 'encryptedFileKey' | 'keyVersion'>, fileId: string) => Promise<Uint8Array>,
  init: RequestInit = {},
  config: RequestConfig = {},
): Promise<Blob> {
  let headers: Headers | undefined;
  const picture = await request<Blob>(path, init, { ...config, responseType: 'blob', onHeaders: (h) => { headers = h; } });
  if (!(await isSealed(picture))) return picture;

  const fileId = /\/files\/([^/?]+)/.exec(path)?.[1];
  if (!fileId) throw new Error('A sealed picture that belongs to no file');
  const sent = headers?.get('x-file-key');
  const key = sent
    ? { encryptedFileKey: sent, keyVersion: Number(headers?.get('x-file-key-version') ?? 1) }
    : await request<FileKeyResponse>(`/api/v1/drive/files/${fileId}/key`, init, config);
  const { initSodium, openThumbnail } = await import('@neutrino/e2e-crypto');
  await initSodium();
  const image = openThumbnail(new Uint8Array(await picture.arrayBuffer()), await openKey(key, fileId));
  return new Blob([image as BlobPart]);
}

/** A picture stored on the server, such as a file's thumbnail, as the signed-in user. */
export function readStoredImage(src: string): Promise<Blob> {
  return readThumbnail(src.slice(BASE_URL.length), (key, fileId) => {
    const userId = getCurrentUserId();
    if (!userId) throw new Error('Not signed in');
    return openFileKey(userId, fileId, { ...key, fileId, userId });
  });
}

export const loadStoredImage = createImageLoader(readStoredImage);
