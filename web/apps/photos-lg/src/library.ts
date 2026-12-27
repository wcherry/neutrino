import type { Answer, Arranged, Step } from './arrange';
import type { Disk } from './disk';
import { isPhoto, ofAlbum, ofPhoto, originalOf, timeline, visible, type Album, type AlbumDto, type Item, type PhotoDto, type Row, type Timeline } from './model';
import { HttpError, SessionEnded, type Session } from './session';
import type { Source } from './slideshow';
import type { ArrangerThread, Work } from './work';

const PAGE = 1000, MAX_ITEMS = 200_000, REFRESH_MILLIS = 10 * 60_000, ALBUM_MILLIS = 5_000;

export interface LibraryState {
  /** Null until the TV has looked. */
  timeline: Timeline | null; rows: Row[]; albums: Album[];
  /** The server can't be reached: what is shown is this TV's copy. */
  offline: boolean; error: string | null;
}

/**
 * The library as the TV shows it: the photo records, and the images in Drive that have none, as on the
 * phone and the web. The last listing is kept, so it draws at once on the next start and offline.
 */
export class Library {
  state: LibraryState = { timeline: null, rows: [], albums: [], offline: false, error: null };
  private readonly watchers = new Set<() => void>();
  private refreshing: Promise<void> | null = null;
  private refreshedAt = 0;
  private restored = false;
  /** The listing as it is kept: JSON as bytes, which the page only passes on. */
  private saved: Uint8Array | null = null;
  /** The day `rows` are for. */
  private day = '';
  /** Set while something plays, which needs the network and this TV's few cores to itself. */
  private held: { wait: Promise<void>; count: number; free: () => void } | null = null;
  private readonly albumCovers = new Map<string, { count: number; item: Item }>();
  /** Original file id → its preview's. Settled once the list has been asked for, or a new TV would fetch whole originals. */
  private previews: Record<string, string> = {};
  private previewsKnown: Promise<void> | null = null;

  constructor(private readonly session: Session, private readonly disk: Disk, private readonly work: Pick<Work, 'arranger'>) {}

  readonly subscribe = (changed: () => void) => { this.watchers.add(changed); return () => { this.watchers.delete(changed); }; };
  private set(change: Partial<LibraryState>): void {
    if (Object.entries(change).every(([k, v]) => this.state[k as keyof LibraryState] === v)) return;
    this.state = { ...this.state, ...change }; this.watchers.forEach((w) => w());
  }

  /** Keeps a refresh from asking for more until the answer is called. */
  hold(): () => void {
    if (!this.held) { let free = () => {}; const wait = new Promise<void>((r) => { free = r; }); this.held = { wait, count: 0, free }; }
    const { held } = this;
    held.count++;
    let done = false;
    return () => { if (done) return; done = true; if (!--held.count) { this.held = null; held.free(); } };
  }

  /** What the worker arranged, put back together. */
  private show(photos: Item[], { months, rows }: Arranged): void {
    this.day = new Date().toDateString();
    this.set({ timeline: { photos, months }, rows: rows.map((r) => ({ ...r, photos: r.photos ? r.photos.map((i) => photos[i]) : photos, shown: r.shown.map((i) => photos[i]) })) });
  }

  /** Asks the server what is there now, at most every ten minutes, and on a new day for "On this day". */
  refresh(force = false): Promise<void> {
    if (this.refreshing) return this.refreshing;
    if (!force && this.refreshedAt && Date.now() - this.refreshedAt < REFRESH_MILLIS && this.day === new Date().toDateString()) return Promise.resolve();
    const worker = this.work.arranger();
    this.refreshing = this.load(worker).finally(() => { worker.stop(); this.refreshing = null; });
    return this.refreshing;
  }

  private async load(worker: ArrangerThread): Promise<void> {
    const started = Date.now();
    if (!this.restored) {
      this.restored = true;
      const [items, albums, previews] = await Promise.all([this.disk.get<unknown>('items'), this.disk.get<Album[]>('albums'), this.disk.get<Record<string, string>>('previews')]);
      if (previews) this.previews = previews;
      if (albums) this.set({ albums });
      // Text is how 0.2 and 0.3 kept it.
      if (typeof items === 'string') this.saved = new TextEncoder().encode(items);
      else if (ArrayBuffer.isView(items)) this.saved = items as Uint8Array;
    }
    /** A step that may have a new library to show. */
    const step = async (s: Step): Promise<Answer> => {
      const photos: Item[] = [], answer = await worker.step(s, (part) => { for (const p of part) photos.push(p); });
      if (answer.arranged) this.show(photos, answer.arranged);
      return answer;
    };
    if (this.saved) {
      const show = this.day !== new Date().toDateString();
      const count = await step({ is: 'saved', bytes: this.saved, show }).then((a) => a.count, (e) => { console.warn('saved library', e); return 0; });
      if (show) console.info(`saved library: ${count} items in ${Date.now() - started} ms`);
    }
    this.previewsKnown = this.loadPreviews().catch((e) => { console.warn('previews', e); });
    const albums = this.loadAlbums().catch((e) => { console.warn('albums', e); });
    try {
      const drive = await this.listing(worker), { bytes, count, driveOnly } = await step({ is: 'finish', drive });
      if (!this.state.timeline) this.show([], { months: [], rows: [] });
      this.set({ offline: false, error: null });
      this.refreshedAt = Date.now();
      console.info(`library: ${count} items, ${driveOnly} only in Drive, in ${Date.now() - started} ms${bytes ? ', changed' : ''}`);
      if (bytes) { this.saved = bytes; await this.disk.set('items', bytes); }
    } catch (e) {
      if (e instanceof SessionEnded) return;
      console.warn('library', e);
      this.set(e instanceof HttpError ? { offline: false, error: 'The server couldn’t list your photos.' } : { offline: true, error: null });
    }
    await albums;
  }

  /**
   * Hands every page to the worker, and answers whether Drive's could be had. A file whose photo is
   * archived or in the trash is still in Drive, so both are asked for: without them it would come back
   * as a new photo.
   */
  private async listing(worker: ArrangerThread): Promise<boolean> {
    const page = async (is: 'photos' | 'files' | 'trash', path: string) => { await this.held?.wait; return worker.step({ is, bytes: (await this.session.fetch(path)).bytes }, () => {}); };
    const images = async () => {
      for (let offset = 0; offset <= MAX_ITEMS;) {
        const { count, total } = await page('files', `/drive/files?type=photo&orderBy=createdAt&direction=desc&limit=${PAGE}&offset=${offset}`);
        offset += count;
        if (!count || offset >= total) break;
      }
    };
    const drive = Promise.all([images(), page('trash', '/photos/trash')]).then(() => true, (e) => { if (e instanceof SessionEnded) throw e; console.warn('Drive images', e); return false; });
    // Handled when it is awaited below, unless the records fail first.
    drive.catch(() => {});
    // `archivedOnly` answers the archive along with everything else.
    for (let offset = 0; offset <= MAX_ITEMS; offset += PAGE) {
      if ((await page('photos', `/photos?limit=${PAGE}&offset=${offset}&orderBy=captureDate&archivedOnly=true`)).count < PAGE) break;
    }
    return drive;
  }

  // ── Previews ──────────────────────────────────────────────────────────────

  private async loadPreviews(): Promise<void> {
    const found: Record<string, string> = {};
    for await (const page of this.folder(this.session.userId)) {
      const previews = page.folders.find((f) => f.name === 'Photo Previews');
      if (!previews) continue;
      for await (const { files } of this.folder(previews.id)) for (const f of files) { const of = originalOf(f.name); if (of) found[of] = f.id; }
      break;
    }
    this.previews = found;
    await this.disk.set('previews', found);
  }

  private async* folder(id: string): AsyncGenerator<{ folders: { id: string; name: string }[]; files: { id: string; name: string }[] }> {
    for (let offset = 0; offset <= MAX_ITEMS; offset += PAGE) {
      await this.held?.wait;
      const page = await this.session.json<{ folders: { id: string; name: string }[]; files: { id: string; name: string }[] }>(`/drive/folders/${id}?limit=${PAGE}&offset=${offset}`);
      yield page;
      if (Math.max(page.folders.length, page.files.length) < PAGE) return;
    }
  }

  async previewOf(item: Item): Promise<string | undefined> {
    if (!this.previews[item.fileId]) await this.previewsKnown;
    return this.previews[item.fileId];
  }

  // ── Albums ────────────────────────────────────────────────────────────────

  private async loadAlbums(): Promise<void> {
    const { albums } = await this.session.json<{ albums: AlbumDto[] }>('/albums');
    const list = albums.map(ofAlbum).sort((a, b) => b.updated - a.updated);
    if (JSON.stringify(list) === JSON.stringify(this.state.albums)) return;
    this.set({ albums: list });
    await this.disk.set('albums', list);
  }

  private async albumItems(id: string): Promise<Item[]> {
    return (await this.session.json<{ photos: PhotoDto[] }>(`/albums/${id}/items`)).photos.filter((p) => !p.deletedAt).map(ofPhoto);
  }

  async album(id: string): Promise<Timeline> { return timeline(visible(await this.albumItems(id))); }

  /**
   * What the slideshow plays, or null while the library is still loading. An album is asked for each time,
   * and played by the ids last seen in it when the server can't be reached or is slow to answer.
   */
  async slides(source: Source): Promise<Item[] | null> {
    const all = this.state.timeline?.photos;
    if (source.is !== 'album') return all?.filter((p) => isPhoto(p) && (source.is === 'everything' || p.starred)) ?? null;
    const asked = this.albumItems(source.id).then(async (items) => { await this.disk.set('slideshowAlbum', { id: source.id, ids: items.map((i) => i.id) }); return visible(items).filter(isPhoto); });
    const answer = await Promise.race([asked.catch((e: unknown) => { if (e instanceof HttpError || e instanceof SessionEnded) throw e; return null; }), new Promise<null>((r) => { setTimeout(() => r(null), ALBUM_MILLIS); })]);
    if (answer) return answer;
    const kept = await this.disk.get<{ id: string; ids: string[] }>('slideshowAlbum');
    if (kept?.id !== source.id) return asked;
    const ids = new Set(kept.ids);
    return all?.filter((p) => isPhoto(p) && ids.has(p.id)) ?? null;
  }

  /** The album's own cover, or its first photo when it names none that is still in the library. */
  async albumCover(album: Album): Promise<Item | null> {
    const kept = this.albumCovers.get(album.id);
    if (kept && kept.count === album.count && (!album.coverId || album.coverId === kept.item.id)) return kept.item;
    const named = album.coverId ? this.state.timeline?.photos.find((i) => i.id === album.coverId) : undefined;
    const item = named ?? (album.count ? (await this.albumItems(album.id).catch(() => []))[0] : undefined);
    if (item) this.albumCovers.set(album.id, { count: album.count, item });
    return item ?? null;
  }
}
