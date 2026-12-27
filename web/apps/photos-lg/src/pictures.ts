import type { Disk } from './disk';
import type { Library } from './library';
import type { Item } from './model';
import { HttpError, SessionEnded, Stalled, type SealedFile, type Session } from './session';

const COVERS_IN_MEMORY = 500, PHOTOS_IN_MEMORY = 8, COVERS_AT_ONCE = 8;
const COVER_ROOM = 150e6, PHOTO_ROOM = 300e6, TRIM_EVERY = 100, EDGE = 2048;

/** Object URLs, least recently used dropped first. */
class Urls {
  private readonly all = new Map<string, string>();
  constructor(private readonly limit: number) {}
  get(id: string): string | undefined {
    const url = this.all.get(id);
    if (url) { this.all.delete(id); this.all.set(id, url); }
    return url;
  }
  put(id: string, blob: Blob): string {
    const url = URL.createObjectURL(blob);
    this.all.set(id, url);
    for (const [old, stale] of this.all) { if (this.all.size <= this.limit) break; this.all.delete(old); URL.revokeObjectURL(stale); }
    return url;
  }
  clear(): void { this.all.forEach((u) => URL.revokeObjectURL(u)); this.all.clear(); }
}

/** An iPhone's own format, which the TV's browser can't show, whatever the file says it is. */
export function isHeic(bytes: Uint8Array): boolean {
  const at = (from: number) => String.fromCharCode(...bytes.subarray(from, from + 4));
  return at(4) === 'ftyp' && /^(hei|hev|mif1|msf1)/.test(at(8));
}

declare global { interface Window { HeicTo?: (o: { blob: Blob; type: 'bitmap' }) => Promise<ImageBitmap> } }

let converter: Promise<void> | null = null;
/** 3 MB of script, so it is read only when there is something for it. */
const loadConverter = () => converter ??= new Promise<void>((resolve, reject) => {
  const script = document.createElement('script');
  script.src = 'heic.js';
  script.onload = () => resolve();
  script.onerror = () => { converter = null; reject(new Error('The photo converter did not load.')); };
  document.head.append(script);
});

async function heicToJpeg(bytes: Uint8Array): Promise<Uint8Array> {
  if (!window.HeicTo) await loadConverter();
  const bitmap = await window.HeicTo!({ blob: new Blob([bytes as BlobPart], { type: 'image/heic' }), type: 'bitmap' });
  try {
    const scale = Math.min(1, EDGE / Math.max(bitmap.width, bitmap.height)), canvas = document.createElement('canvas');
    canvas.width = Math.round(bitmap.width * scale);
    canvas.height = Math.round(bitmap.height * scale);
    const context = canvas.getContext('2d')!;
    context.imageSmoothingQuality = 'high';
    context.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    const jpeg = await new Promise<Blob | null>((r) => canvas.toBlob(r, 'image/jpeg', 0.9));
    if (!jpeg) throw new Error('The photo could not be converted.');
    return new Uint8Array(await jpeg.arrayBuffer());
  } finally { bitmap.close(); }
}

/** The viewer moved on before this photo's turn came. */
export class Passed extends Error {}
/** For the person at the TV: what is wrong with this photo. */
class Unshowable extends Error {}

/** Why a photo didn't open, in words. */
export function explain(e: unknown): string {
  if (e instanceof Unshowable) return e.message;
  if (e instanceof HttpError) return 'The server couldn’t send this photo.';
  if (e instanceof Stalled || (e instanceof TypeError && /fetch/i.test(e.message))) return 'The server can’t be reached. Check this TV’s connection.';
  return 'This photo can’t be opened on this TV.';
}

/** Covers for the grid, and photos for the full screen. */
export class Pictures {
  private readonly covers = new Urls(COVERS_IN_MEMORY);
  private readonly photos = new Urls(PHOTOS_IN_MEMORY);
  private readonly loading = new Map<string, Promise<string>>();
  private waiting: { item: Item; done: (url: string) => void }[] = [];
  private active = 0;
  private kept = 0;
  private wanted: string[] = [];
  private conversions: { id: string; start: () => Promise<void>; drop: () => void }[] = [];
  private converting = false;

  constructor(private readonly session: Session, private readonly library: Library, private readonly disk: Disk) {
    void this.trim();
  }

  // ── Covers ────────────────────────────────────────────────────────────────

  cover(item: Item): string | undefined { return this.covers.get(item.fileId); }

  /** Newest request first, so what is on screen now beats what was scrolled past. Answers how to stop waiting. */
  wantCover(item: Item, done: (url: string) => void): () => void {
    const request = { item, done };
    this.waiting.push(request);
    void this.nextCover();
    return () => { this.waiting = this.waiting.filter((w) => w !== request); };
  }

  private async nextCover(): Promise<void> {
    if (this.active >= COVERS_AT_ONCE) return;
    const request = this.waiting.pop();
    if (!request) return;
    this.active++;
    try {
      const url = await this.loadCover(request.item);
      if (url) request.done(url);
    } catch (e) {
      if (!(e instanceof SessionEnded)) console.warn('cover', e);
    } finally {
      this.active--;
      void this.nextCover();
    }
  }

  private async loadCover(item: Item): Promise<string | null> {
    const ready = this.cover(item);
    if (ready || !item.cover) return ready ?? null;
    let blob = await this.disk.picture<Blob>('covers', item.fileId);
    if (!blob) {
      const { bytes } = await this.session.fetch(item.cover.replace(/^\/api\/v1/, ''));
      blob = new Blob([bytes as BlobPart]);
      void this.disk.keep('covers', item.fileId, blob, blob.size);
      if (++this.kept % TRIM_EVERY === 0) void this.trim();
    }
    return this.cover(item) ?? this.covers.put(item.fileId, blob);
  }

  // ── Photos ────────────────────────────────────────────────────────────────

  photo(item: Item): string | undefined { return this.photos.get(item.fileId); }

  /** What the viewer is showing, then what it expects to show next. */
  expect(items: Item[]): void { this.wanted = items.map((i) => i.fileId); }

  /** The photo, opened and decoded: the preview when there is one, else the original. */
  loadPhoto(item: Item): Promise<string> {
    const ready = this.photo(item);
    if (ready) return Promise.resolve(ready);
    let load = this.loading.get(item.fileId);
    if (!load) {
      load = this.open(item).finally(() => this.loading.delete(item.fileId));
      this.loading.set(item.fileId, load);
    }
    return load;
  }

  private async open(item: Item): Promise<string> {
    const kept = await this.disk.picture<SealedFile>('photos', item.fileId);
    const sealed = kept ?? await this.fetchPhoto(item);
    let bytes: Uint8Array;
    try { bytes = this.session.open(sealed); } catch (e) {
      console.error('decrypt', e);
      throw new Unshowable('This TV’s key doesn’t open this photo.');
    }
    if (!kept) this.keep(item, sealed);
    if (isHeic(bytes)) {
      bytes = await this.convert(item.fileId, bytes);
      this.keep(item, this.session.reseal(sealed, bytes));
    }
    const blob = new Blob([bytes as BlobPart]), image = new Image(), url = URL.createObjectURL(blob);
    try {
      image.src = url;
      await image.decode();
    } catch {
      throw new Unshowable('This photo’s format can’t be shown on this TV.');
    } finally { URL.revokeObjectURL(url); }
    return this.photos.put(item.fileId, blob);
  }

  private async fetchPhoto(item: Item): Promise<SealedFile> {
    const preview = await this.library.previewOf(item);
    if (preview) {
      try { return await this.session.sealedFile(preview); } catch (e) {
        if (e instanceof SessionEnded) throw e;
        console.warn('preview; opening the original', e);
      }
    }
    return this.session.sealedFile(item.fileId);
  }

  private keep(item: Item, sealed: SealedFile): void {
    void this.disk.keep('photos', item.fileId, sealed, sealed.body.length).then(() => this.disk.trim('photos', PHOTO_ROOM));
  }

  /** One at a time, since each takes this TV many seconds; the one on screen first, and none that was passed by. */
  private convert(id: string, bytes: Uint8Array): Promise<Uint8Array> {
    return new Promise((resolve, reject) => {
      this.conversions.push({ id, start: () => heicToJpeg(bytes).then(resolve, reject), drop: () => reject(new Passed()) });
      void this.nextConversion();
    });
  }

  private async nextConversion(): Promise<void> {
    if (this.converting) return;
    this.converting = true;
    try {
      while (this.conversions.length) {
        this.conversions = this.conversions.filter((c) => { const wanted = this.wanted.includes(c.id); if (!wanted) c.drop(); return wanted; });
        this.conversions.sort((a, b) => this.wanted.indexOf(a.id) - this.wanted.indexOf(b.id));
        await this.conversions.shift()?.start();
      }
    } finally { this.converting = false; }
  }

  private async trim(): Promise<void> { await this.disk.trim('covers', COVER_ROOM); }

  clear(): void { this.waiting = []; this.wanted = []; this.covers.clear(); this.photos.clear(); }
}
