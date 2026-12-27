import type { Disk } from './disk';
import type { Library } from './library';
import type { Item } from './model';
import { HttpError, SessionEnded, Stalled, type SealedFile, type Session } from './session';
import type { Slides } from './slideshow';
import type { Work } from './work';
import type { Converted } from './worker';

const COVERS_IN_MEMORY = 500, PHOTOS_IN_MEMORY = 8, COVERS_AT_ONCE = 8;
/** Shares of the TV's storage for this app, leaving some for the listing and for what is being written. */
const COVER_SHARE = 0.35, PHOTO_SHARE = 0.4, TRIM_EVERY = 100;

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

interface Conversion { id: string; start: () => { done: Promise<Converted>; cancel: () => void }; settle: (result: Promise<Converted>) => void }

/** Covers for the grid, and photos for the full screen. */
export class Pictures implements Slides {
  private readonly covers = new Urls(COVERS_IN_MEMORY);
  private readonly photos = new Urls(PHOTOS_IN_MEMORY);
  private readonly loading = new Map<string, Promise<string>>();
  private waiting: { item: Item; done: (url: string) => void }[] = [];
  private active = 0;
  private stored = 0;
  private wanted: string[] = [];
  private conversions: Conversion[] = [];
  private converting: { id: string; cancel: () => void } | null = null;

  constructor(private readonly session: Session, private readonly library: Library, private readonly disk: Disk, private readonly work: Work) {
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

  async loadCover(item: Item): Promise<string | null> {
    const ready = this.cover(item);
    if (ready || !item.cover) return ready ?? null;
    let blob = await this.disk.picture<Blob>('covers', item.fileId);
    if (!blob) {
      const { bytes } = await this.session.fetch(item.cover.replace(/^\/api\/v1/, ''));
      blob = new Blob([bytes as BlobPart]);
      void this.disk.keep('covers', item.fileId, blob, blob.size);
      if (++this.stored % TRIM_EVERY === 0) void this.trim();
    }
    return this.cover(item) ?? this.covers.put(item.fileId, blob);
  }

  // ── Photos ────────────────────────────────────────────────────────────────

  photo(item: Item): string | undefined { return this.photos.get(item.fileId); }

  /** Which of these can be opened from this TV alone, by place. */
  async kept(items: Item[]): Promise<number[]> {
    const ids = await this.disk.ids('photos');
    return items.flatMap((item, i) => (ids.has(item.fileId) ? [i] : []));
  }

  /** What the viewer is showing, then what it expects to show next. */
  expect(items: Item[]): void {
    this.wanted = items.map((i) => i.fileId);
    // A photo that was passed by would hold up the one now showing.
    if (this.converting && !this.wanted.includes(this.converting.id)) this.converting.cancel();
  }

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
    let bytes: Uint8Array, key: Uint8Array | null;
    try {
      key = this.session.fileKey(sealed);
      bytes = key ? await this.work.open(sealed.body, key) : sealed.body;
    } catch (e) {
      console.error('decrypt', e);
      throw new Unshowable('This TV’s key doesn’t open this photo.');
    }
    if (isHeic(bytes)) {
      const { jpeg, body } = await this.convert(item.fileId, bytes, key);
      this.keep(item, { ...sealed, body });
      bytes = jpeg;
    } else if (!kept) this.keep(item, sealed);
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
    void this.keepPhoto(item.fileId, sealed);
  }

  private async keepPhoto(id: string, sealed: SealedFile): Promise<void> {
    const room = await this.disk.room(PHOTO_SHARE), size = sealed.body.length;
    // One that would push out most of the others isn't worth it.
    if (size > room / 4) return;
    await this.disk.trim('photos', room - size);
    await this.disk.keep('photos', id, sealed, size);
  }

  /** One at a time, since each can take most of the TV's memory; the one on screen first, and none that was passed by. */
  private convert(id: string, bytes: Uint8Array, key: Uint8Array | null): Promise<Converted> {
    return new Promise((resolve) => {
      this.conversions.push({ id, start: () => this.work.convert(bytes, key), settle: resolve });
      void this.nextConversion();
    });
  }

  private async nextConversion(): Promise<void> {
    if (this.converting) return;
    this.conversions = this.conversions.filter((c) => { const wanted = this.wanted.includes(c.id); if (!wanted) c.settle(Promise.reject(new Passed())); return wanted; });
    this.conversions.sort((a, b) => this.wanted.indexOf(a.id) - this.wanted.indexOf(b.id));
    const next = this.conversions.shift();
    if (!next) return;
    const { done, cancel } = next.start();
    let passed = false;
    this.converting = { id: next.id, cancel: () => { passed = true; cancel(); } };
    const result = done.catch((e) => { if (passed) throw new Passed(); console.error('convert', e); throw new Unshowable('This photo couldn’t be converted for this TV.'); });
    next.settle(result);
    await result.catch(() => {});
    this.converting = null;
    void this.nextConversion();
  }

  private async trim(): Promise<void> { await this.disk.trim('covers', await this.disk.room(COVER_SHARE)); }

  clear(): void { this.waiting = []; this.expect([]); this.covers.clear(); this.photos.clear(); }
}
