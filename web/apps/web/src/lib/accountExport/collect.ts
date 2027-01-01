/** What there is to export, and where each thing goes. */

import type { FileItem, Folder, FolderContentsResponse } from '@neutrino/api-drive';
import type { AlbumResponse, PhotoResponse } from '@neutrino/api-photos';
import { exportName, safeName, Paths } from './names';

const PAGE = 200;
/** Folders read at once. */
const FOLDERS_AT_ONCE = 6;

export interface CollectApi {
  getFolderContents(folderId: string, query: { limit: number; offset: number }): Promise<FolderContentsResponse>;
  listPhotosByFiles(fileIds: string[]): Promise<PhotoResponse[]>;
  listAlbums(): Promise<{ albums: AlbumResponse[] }>;
  listAlbumPhotos(albumId: string): Promise<{ photos: PhotoResponse[] }>;
}

export interface PlannedFile {
  file: FileItem;
  path: string;
  photo: PhotoResponse | null;
  albums: string[];
}

async function readFolder(api: CollectApi, folderId: string) {
  const folders = new Map<string, Folder>();
  const files = new Map<string, FileItem>();
  for (let offset = 0; ; offset += PAGE) {
    const page = await api.getFolderContents(folderId, { limit: PAGE, offset });
    page.folders.forEach((f) => folders.set(f.id, f));
    page.files.forEach((f) => files.set(f.id, f));
    if (page.folders.length < PAGE && page.files.length < PAGE) break;
  }
  return { folders: [...folders.values()], files: [...files.values()] };
}

const isMedia = (f: FileItem) => /^(image|video)\//.test(f.mimeType) && f.mimeType !== 'image/svg+xml';

/** `2024/05`, from the day a photo was taken. */
function monthOf(date: string): string {
  const m = /^(\d{4})-(\d{2})/.exec(date);
  return m ? `${m[1]}/${m[2]}` : 'Undated';
}

export const takenOn = (file: FileItem, photo: PhotoResponse | null) => photo?.captureDate || file.createdAt;

/**
 * Every file of the user's, each once: in its Drive folder, or, for a picture in no folder (which is
 * where the Photos apps put them), under `Photos` by the month it was taken.
 *
 * `kept` are the paths an interrupted export already wrote; those files keep them.
 */
export async function planFiles(
  api: CollectApi,
  userId: string,
  kept: ReadonlyMap<string, string>,
  signal: AbortSignal,
): Promise<PlannedFile[]> {
  const paths = new Paths(kept.values());
  const found: { file: FileItem; folder: string }[] = [];
  const seen = new Set<string>([userId]);
  let level: { id: string; path: string }[] = [{ id: userId, path: 'Drive' }];
  while (level.length) {
    const next: typeof level = [];
    for (let i = 0; i < level.length; i += FOLDERS_AT_ONCE) {
      signal.throwIfAborted();
      const batch = level.slice(i, i + FOLDERS_AT_ONCE);
      const contents = await Promise.all(batch.map((f) => readFolder(api, f.id)));
      contents.forEach(({ folders, files }, n) => {
        for (const folder of folders) {
          if (seen.has(folder.id)) continue;
          seen.add(folder.id);
          next.push({ id: folder.id, path: paths.unique(batch[n].path, safeName(folder.name)) });
        }
        for (const file of files) {
          if (seen.has(file.id)) continue;
          seen.add(file.id);
          found.push({ file, folder: batch[n].path });
        }
      });
    }
    level = next;
  }

  const media = found.filter(({ file }) => isMedia(file)).map(({ file }) => file.id);
  const photos = new Map((media.length ? await api.listPhotosByFiles(media) : []).map((p) => [p.fileId, p]));
  const albums = new Map<string, string[]>();
  if (media.length) {
    for (const album of (await api.listAlbums()).albums) {
      signal.throwIfAborted();
      if (!album.photoCount) continue;
      for (const photo of (await api.listAlbumPhotos(album.id)).photos) {
        albums.set(photo.fileId, [...(albums.get(photo.fileId) ?? []), album.title]);
      }
    }
  }

  return found.map(({ file, folder }) => {
    const photo = photos.get(file.id) ?? null;
    const where = folder === 'Drive' && isMedia(file) ? `Photos/${monthOf(takenOn(file, photo))}` : folder;
    return {
      file,
      photo,
      albums: albums.get(file.id) ?? [],
      path: kept.get(file.id) ?? paths.unique(where, exportName(file.name, file.mimeType)),
    };
  });
}
