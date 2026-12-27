import type { Disk } from './disk';
import { homeRows, isDriveOnly, isPhoto, ofAlbum, ofFile, ofPhoto, originalOf, timeline, visible, type Album, type AlbumDto, type FileDto, type Item, type PhotoDto, type Row, type Timeline } from './model';
import { HttpError, SessionEnded, type Session } from './session';
import type { Source } from './slideshow';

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
  private items: Item[] = [];
  private readonly watchers = new Set<() => void>();
  private refreshing: Promise<void> | null = null;
  private refreshedAt = 0;
  private restored = false;
  /** The listing as it is kept: text, which the TV reads far faster than tens of thousands of objects. */
  private saved = '';
  private readonly albumCovers = new Map<string, { count: number; item: Item }>();
  /** Original file id → its preview's. Settled once the list has been asked for, or a new TV would fetch whole originals. */
  private previews: Record<string, string> = {};
  private previewsKnown: Promise<void> | null = null;

  constructor(private readonly session: Session, private readonly disk: Disk) {}

  readonly subscribe = (changed: () => void) => { this.watchers.add(changed); return () => { this.watchers.delete(changed); }; };
  private set(change: Partial<LibraryState>): void { this.state = { ...this.state, ...change }; this.watchers.forEach((w) => w()); }

  private show(items: Item[]): void {
    this.items = items;
    const now = new Date(), t = timeline(visible(items), now);
    this.set({ timeline: t, rows: homeRows(t, now) });
  }

  /** Asks the server what is there now, at most every ten minutes. */
  refresh(force = false): Promise<void> {
    if (this.refreshing) return this.refreshing;
    if (!force && this.refreshedAt && Date.now() - this.refreshedAt < REFRESH_MILLIS) {
      // "On this day" moves on even when nothing else has.
      if (this.state.timeline) this.set({ rows: homeRows(this.state.timeline, new Date()) });
      return Promise.resolve();
    }
    this.refreshing = this.load().finally(() => { this.refreshing = null; });
    return this.refreshing;
  }

  private async load(): Promise<void> {
    const started = Date.now();
    if (!this.restored) {
      this.restored = true;
      const [items, albums, previews] = await Promise.all([this.disk.get<unknown>('items'), this.disk.get<Album[]>('albums'), this.disk.get<Record<string, string>>('previews')]);
      if (previews) this.previews = previews;
      if (albums) this.set({ albums });
      if (typeof items === 'string') { this.saved = items; this.show(JSON.parse(items) as Item[]); }
      console.info(`saved library: ${this.items.length} items in ${Date.now() - started} ms`);
    }
    this.previewsKnown = this.loadPreviews().catch((e) => { console.warn('previews', e); });
    const albums = this.loadAlbums().catch((e) => { console.warn('albums', e); });
    try {
      const items = await this.listing();
      const text = JSON.stringify(items), changed = text !== this.saved;
      // Working out the months again would hold up the remote, mostly for nothing.
      if (changed || !this.state.timeline) this.show(items);
      this.set({ offline: false, error: null, rows: homeRows(this.state.timeline!, new Date()) });
      this.refreshedAt = Date.now();
      console.info(`library: ${items.length} items, ${items.filter(isDriveOnly).length} only in Drive, in ${Date.now() - started} ms`);
      if (changed) { this.saved = text; await this.disk.set('items', text); }
    } catch (e) {
      if (e instanceof SessionEnded) return;
      console.warn('library', e);
      this.set(e instanceof HttpError ? { offline: false, error: 'The server couldn’t list your photos.' } : { offline: true, error: null });
    }
    await albums;
  }

  /**
   * A file whose photo is archived or in the trash is still in Drive, so both are asked for: without
   * them it would come back as a new photo. When Drive's half can't be had, the images already shown stay.
   */
  private async listing(): Promise<Item[]> {
    const drive = Promise.all([this.driveImages(), this.session.json<{ photos: PhotoDto[] }>('/photos/trash')])
      .catch((e) => { if (e instanceof SessionEnded) throw e; console.warn('Drive images', e); return null; });
    // Handled when it is awaited below, unless the records fail first.
    drive.catch(() => {});
    const known = new Set<string>(), items: Item[] = [];
    // `archivedOnly` answers the archive along with everything else.
    for (let offset = 0; offset <= MAX_ITEMS; offset += PAGE) {
      const { photos } = await this.session.json<{ photos: PhotoDto[] }>(`/photos?limit=${PAGE}&offset=${offset}&orderBy=captureDate&archivedOnly=true`);
      for (const p of photos) { known.add(p.fileId); if (!p.isArchived && !p.deletedAt) items.push(ofPhoto(p)); }
      if (photos.length < PAGE) break;
    }
    const found = await drive;
    if (!found) return [...items, ...this.items.filter((i) => isDriveOnly(i) && !known.has(i.fileId))];
    const [files, trash] = found;
    for (const p of trash.photos) known.add(p.fileId);
    return [...items, ...files.filter((f) => !known.has(f.id) && originalOf(f.name) === null).map(ofFile)];
  }

  private async driveImages(): Promise<FileDto[]> {
    const all = new Map<string, FileDto>();
    for (let offset = 0; offset <= MAX_ITEMS;) {
      const { files, total } = await this.session.json<{ files: FileDto[]; total: number }>(`/drive/files?type=photo&orderBy=createdAt&direction=desc&limit=${PAGE}&offset=${offset}`);
      for (const f of files) all.set(f.id, f);
      offset += files.length;
      if (!files.length || offset >= total) break;
    }
    return [...all.values()];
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
    const named = album.coverId ? this.items.find((i) => i.id === album.coverId) : undefined;
    const item = named ?? (album.count ? (await this.albumItems(album.id).catch(() => []))[0] : undefined);
    if (item) this.albumCovers.set(album.id, { count: album.count, item });
    return item ?? null;
  }
}
