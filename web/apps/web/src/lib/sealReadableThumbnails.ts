import { request } from '@neutrino/api-core';
import { driveSetThumbnail } from '@neutrino/api-drive';

/**
 * Seals the thumbnails stored before they were sealed, one at a time. One that can't be
 * sealed is left for next time.
 */
export async function sealReadableThumbnails(stopped: () => boolean): Promise<void> {
  const tried = new Set<string>();
  while (!stopped()) {
    const { fileIds } = await request<{ fileIds: string[] }>('/api/v1/drive/readable-thumbnails');
    const next = fileIds.filter((id) => !tried.has(id));
    if (!next.length) return;
    for (const id of next) {
      if (stopped()) return;
      tried.add(id);
      try {
        const picture = await request<Blob>(`/api/v1/drive/files/${id}/thumbnail`, {}, { responseType: 'blob' });
        await driveSetThumbnail(id, picture, { samePicture: true });
      } catch (err) {
        console.warn('[thumbnails] could not seal the thumbnail of', id, err);
      }
    }
  }
}
