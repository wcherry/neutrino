/**
 * The pictures `writePptx` puts in the file: a deck refers to them by URL or by Drive file, and a
 * `.pptx` has to carry them. One that can't be fetched is left out, so that it never costs the save.
 */

import type { SlidePresentation } from '@/app/(apps)/slides/editor/slideEditorTypes';
import { parseDriveImageRef, resolveDriveImageDataUrl } from '@/lib/driveImages';
import { sniffPicture, type Picture } from './mapping';

/** PowerPoint shows these everywhere. Anything else is redrawn as a PNG. */
const PLAIN = new Set(['png', 'jpeg', 'gif', 'bmp']);
/** A photograph from Drive is at most this large in the file: twice what the slide shows at full size. */
const MAX_EDGE = 2560;
const LARGE = 1_500_000;

export function pictureSources(deck: SlidePresentation): string[] {
  const found = new Set<string>();
  for (const slide of deck.slides) {
    if (slide.background.type === 'image') found.add(slide.background.value);
    for (const el of slide.elements) if (el.type === 'image') found.add(el.src);
  }
  found.delete('');
  return [...found];
}

export async function bytesOfUrl(url: string): Promise<Uint8Array> {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`The picture answered ${res.status}`);
  return new Uint8Array(await res.arrayBuffer());
}

async function redrawn(picture: Picture): Promise<Picture | null> {
  const image = new Image();
  const url = URL.createObjectURL(new Blob([picture.bytes as Uint8Array<ArrayBuffer>], { type: picture.mime }));
  try {
    image.src = url;
    await image.decode();
    const [w, h] = [image.naturalWidth || MAX_EDGE / 2, image.naturalHeight || MAX_EDGE / 2];
    const scale = Math.min(1, MAX_EDGE / Math.max(w, h));
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(w * scale));
    canvas.height = Math.max(1, Math.round(h * scale));
    canvas.getContext('2d')!.drawImage(image, 0, 0, canvas.width, canvas.height);
    const type = picture.ext === 'jpeg' ? 'image/jpeg' : 'image/png';
    const blob = await new Promise<Blob | null>((done) => { canvas.toBlob(done, type, 0.9); });
    return blob && sniffPicture(new Uint8Array(await blob.arrayBuffer()));
  } finally {
    URL.revokeObjectURL(url);
  }
}

async function pictureFor(src: string): Promise<Picture | null> {
  const fileId = parseDriveImageRef(src);
  const picture = sniffPicture(await bytesOfUrl(fileId ? await resolveDriveImageDataUrl(fileId) : src));
  if (!picture) return null;
  // The bytes of a `data:` picture are in the deck itself, and must come back as they were.
  const tooLarge = !src.startsWith('data:') && picture.bytes.length > LARGE && (picture.ext === 'png' || picture.ext === 'jpeg');
  if (PLAIN.has(picture.ext) && !tooLarge) return picture;
  return await redrawn(picture) ?? picture;
}

/** What the last deck used, because a deck is saved again every few seconds while it is edited. */
let ready = new Map<string, Promise<Picture | null>>();

export async function collectPictures(deck: SlidePresentation): Promise<Map<string, Picture>> {
  const wanted = new Map<string, Promise<Picture | null>>();
  for (const src of pictureSources(deck)) {
    wanted.set(src, ready.get(src) ?? pictureFor(src).catch((err) => {
      console.warn('[slides] a picture could not be put in the file', err);
      return null;
    }));
  }
  ready = new Map(wanted);
  const out = new Map<string, Picture>();
  for (const [src, pending] of wanted) {
    const picture = await pending;
    if (picture) out.set(src, picture);
    // Offline a moment ago, perhaps: the next save tries again.
    else ready.delete(src);
  }
  return out;
}
