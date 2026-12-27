import type { Session } from './session';

interface Photo { id: string; fileId: string; fileName: string; mimeType: string; captureDate: string | null; isArchived: boolean; deletedAt: string | null }
interface Folder { folders: { id: string; name: string }[]; files: { id: string; name: string }[] }
const PAGE = 1000;

async function* pages(session: Session, folder: string): AsyncGenerator<Folder> {
  for (let offset = 0; offset < 200 * PAGE; offset += PAGE) {
    const page = await session.json<Folder>(`/drive/folders/${folder}?limit=${PAGE}&offset=${offset}`);
    yield page;
    if (Math.max(page.folders.length, page.files.length) < PAGE) return;
  }
}

/** Original file id → its preview: the 2048 px JPEG some clients upload to "Photo Previews", named after it. */
async function previewIndex(session: Session): Promise<Map<string, string>> {
  const index = new Map<string, string>();
  for await (const page of pages(session, session.userId)) {
    const folder = page.folders.find((f) => f.name === 'Photo Previews');
    if (!folder) continue;
    for await (const { files } of pages(session, folder.id)) {
      for (const f of files) if (f.name.endsWith('.preview.jpg')) index.set(f.name.slice(0, -'.preview.jpg'.length), f.id);
    }
    break;
  }
  return index;
}

/** The newest photo this TV can show, decrypted. Stands in for the library until the grid is built. */
export async function newestPhoto(session: Session): Promise<{ blob: Blob; name: string; date: string | null } | null> {
  const { photos } = await session.json<{ photos: Photo[] }>('/photos?limit=50&offset=0&orderBy=captureDate');
  const shown = photos.filter((p) => p.mimeType.startsWith('image/') && !p.isArchived && !p.deletedAt);
  const previews = await previewIndex(session);
  for (const photo of shown) {
    const preview = previews.get(photo.fileId);
    // The TV has no HEIC decoder, so an original needs a preview or a format browsers know.
    if (!preview && /hei[cf]/i.test(photo.mimeType)) continue;
    const bytes = await session.file(preview ?? photo.fileId);
    return { blob: new Blob([bytes as BlobPart], { type: preview ? 'image/jpeg' : photo.mimeType }), name: photo.fileName, date: photo.captureDate };
  }
  return null;
}
