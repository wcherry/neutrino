import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { decryptFile, encryptFileNeb1, generateFileKey, initSodium } from '@neutrino/e2e-crypto';
import type { Disk } from '../disk';
import { Library } from '../library';
import { ofPhoto, type Item, type PhotoDto } from '../model';
import { Passed, Pictures, explain, isHeic } from '../pictures';
import { HttpError, type SealedFile, type Session } from '../session';
import type { Work } from '../work';

/** The disk as a map, since jsdom has no IndexedDB: the real one is exercised on the TV. */
class MemoryDisk {
  kv = new Map<string, unknown>();
  shelves = { covers: new Map<string, unknown>(), photos: new Map<string, unknown>() };
  async get(k: string) { return this.kv.get(k); }
  async set(k: string, v: unknown) { this.kv.set(k, v); }
  async picture(s: 'covers' | 'photos', id: string) { return this.shelves[s].get(id); }
  async keep(s: 'covers' | 'photos', id: string, v: unknown) { this.shelves[s].set(id, v); }
  async trim() { return 0; }
  async room() { return 1e9; }
}
const record = (id: string, more: Partial<PhotoDto> = {}): PhotoDto => ({ id, fileId: `f-${id}`, fileName: `${id}.jpg`, mimeType: 'image/jpeg', captureDate: '2024-05-01T00:00:00', createdAt: '2024-05-02T00:00:00', ...more });
const file = (id: string, name = `${id}.png`) => ({ id, name, mimeType: 'image/png', createdAt: '2023-01-01T00:00:00Z' });

let answers: Record<string, unknown>, disk: MemoryDisk, asked: string[];
const session = () => ({
  userId: 'root',
  json: async (path: string) => {
    asked.push(path);
    const [route, query] = path.split('?'), offset = Number(new URLSearchParams(query).get('offset') ?? 0), found = answers[route];
    if (found instanceof Error) throw found;
    if (found === undefined) throw new HttpError(404);
    const page = structuredClone(found) as Record<string, unknown[]>;
    for (const k of Object.keys(page)) if (Array.isArray(page[k]) && query) page[k] = page[k].slice(offset, offset + 1000);
    return page;
  },
}) as unknown as Session;
const library = () => new Library(session(), disk as unknown as Disk);
const shown = (l: Library) => new Set(l.state.timeline?.photos.map((p) => p.id));

beforeEach(() => {
  asked = [];
  disk = new MemoryDisk();
  vi.spyOn(console, 'info').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  answers = {
    '/photos': { photos: [record('a', { isStarred: true }), record('b'), record('away', { isArchived: true })] }, '/photos/trash': { photos: [record('gone')] },
    '/drive/files': { files: [file('f-a'), file('f-away'), file('f-gone'), file('scan'), file('p1', 'f-b.preview.jpg')], total: 5 },
    '/drive/folders/root': { folders: [{ id: 'pf', name: 'Photo Previews' }], files: [] }, '/drive/folders/pf': { folders: [], files: [{ id: 'p1', name: 'f-b.preview.jpg' }] },
    '/albums': { albums: [{ id: 'al', title: 'Trip', photoCount: 1, updatedAt: '2024-01-01T00:00:00Z' }] }, '/albums/al/items': { photos: [record('b')] },
  };
});
afterEach(() => { vi.restoreAllMocks(); });

describe('the library', () => {
  it('is the photos, and Drive’s other images, without what was archived, deleted or made by us', async () => {
    const l = library();
    await l.refresh();
    expect(shown(l)).toEqual(new Set(['a', 'b', 'drive:scan']));
    expect(l.state.rows.find((r) => r.key === 'favorites')!.photos.map((p) => p.id)).toEqual(['a']);
    expect(await l.previewOf(l.state.timeline!.photos.find((p) => p.id === 'b')!)).toBe('p1');
    expect((await l.albumCover(l.state.albums[0]))!.id).toBe('b');
  });

  it('reads every page', async () => {
    answers['/photos'] = { photos: Array.from({ length: 2300 }, (_, i) => record(`n${i}`)) };
    const l = library();
    await l.refresh();
    expect(l.state.timeline!.photos.length).toBe(2300 + 3);
  });

  it('draws from this TV’s copy with no connection, and says it is offline', async () => {
    await library().refresh();
    for (const k of Object.keys(answers)) answers[k] = new TypeError('Failed to fetch');
    const l = library();
    await l.refresh();
    expect(shown(l)).toEqual(new Set(['a', 'b', 'drive:scan']));
    expect(l.state).toMatchObject({ offline: true, error: null });
    expect(l.state.albums.length).toBe(1);
  });

  it('keeps Drive’s images when only Drive can’t be listed', async () => {
    const l = library();
    await l.refresh();
    answers['/drive/files'] = new HttpError(500);
    answers['/photos'] = { photos: [record('a')] };
    await l.refresh(true);
    expect(shown(l)).toEqual(new Set(['a', 'drive:scan']));
    expect(l.state.offline).toBe(false);
  });

  it('gives the slideshow photos only, and an album from what it last saw when offline', async () => {
    answers['/photos'] = { photos: [record('a', { isStarred: true }), record('b'), record('clip', { mimeType: 'video/mp4', isStarred: true })] };
    const l = library(), ids = async (s: Parameters<Library['slides']>[0]) => (await l.slides(s))?.map((p) => p.id), trip = { is: 'album', id: 'al', title: 'Trip' } as const;
    expect(await ids({ is: 'everything' })).toBeUndefined();
    await l.refresh();
    expect(new Set(await ids({ is: 'everything' }))).toEqual(new Set(['a', 'b', 'drive:f-away', 'drive:scan']));
    expect(await ids({ is: 'favorites' })).toEqual(['a']);
    expect(await ids(trip)).toEqual(['b']);
    answers['/albums/al/items'] = new TypeError('Failed to fetch');
    expect(await ids(trip)).toEqual(['b']);
    // Never seen, or gone from the server: not a reason to play something else.
    await expect(l.slides({ ...trip, id: 'other' })).rejects.toThrow();
    answers['/albums/al/items'] = new HttpError(404);
    await expect(l.slides(trip)).rejects.toThrow();
  });

  it('asks again only after a while, and at once when told to', async () => {
    const l = library();
    await Promise.all([l.refresh(), l.refresh()]);
    const once = asked.length;
    await l.refresh();
    expect(asked.length).toBe(once);
    await l.refresh(true);
    expect(asked.length).toBe(once * 2);
  });
});

describe('photos', () => {
  const HEIC = new Uint8Array([0, 0, 0, 24, ...'ftypheic'].map((c) => (typeof c === 'number' ? c : c.charCodeAt(0))));
  let work: Work, dek: Uint8Array, files: Record<string, Uint8Array | Error>, fetched: string[];
  const item = (id: string): Item => ofPhoto(record(id));
  const pictures = (previews: Record<string, string> = {}) => new Pictures({
    sealedFile: async (id: string): Promise<SealedFile> => { fetched.push(id); const f = files[id]; if (f instanceof Error) throw f; return { key: 'k', version: 1, body: encryptFileNeb1(f, dek) }; },
    fileKey: () => dek,
  } as unknown as Session, { previewOf: async (i: Item) => previews[i.fileId] } as unknown as Library, disk as unknown as Disk, work);

  beforeAll(initSodium);
  beforeEach(() => {
    dek = generateFileKey();
    fetched = [];
    work = { open: async (body, key) => decryptFile(body, key), convert: () => { throw new Error('not a HEIC'); } };
    files = { p1: new Uint8Array([1]), 'f-a': new Uint8Array([2]), 'f-b': new Uint8Array([3]) };
    let n = 0;
    URL.createObjectURL = () => `blob:${++n}`;
    URL.revokeObjectURL = () => {};
    HTMLImageElement.prototype.decode = async () => {};
  });
  const kept = (id: string) => decryptFile((disk.shelves.photos.get(id) as SealedFile).body, dek);

  it('opens the preview, or the original when there is none or it fails, and keeps it encrypted', async () => {
    const p = pictures({ 'f-a': 'p1' });
    await p.loadPhoto(item('a'));
    await p.loadPhoto(item('b'));
    expect(fetched).toEqual(['p1', 'f-b']);
    expect((disk.shelves.photos.get('f-a') as SealedFile).body.length).toBeGreaterThan(20);
    expect(kept('f-a')).toEqual(files.p1);
    await pictures({ 'f-a': 'p1' }).loadPhoto(item('a'));
    expect(fetched.length).toBe(2);
    disk = new MemoryDisk();
    files.p1 = new HttpError(500);
    await pictures({ 'f-a': 'p1' }).loadPhoto(item('a'));
    expect(fetched.slice(2)).toEqual(['p1', 'f-a']);
  });

  it('says so when the TV can’t show the format', async () => {
    HTMLImageElement.prototype.decode = async () => { throw new Error('no'); };
    await expect(pictures().loadPhoto(item('a'))).rejects.toThrow(/format/);
  });

  it('converts HEICs one at a time, the wanted one first and none that was passed by, and only once', async () => {
    for (const id of ['1', '2', '3', '4', '5']) files[`f-${id}`] = new Uint8Array([...HEIC, Number(id)]);
    let running = 0, most = 0;
    const order: number[] = [], stopped: number[] = [], jpeg = new Uint8Array([9, 9]);
    work.convert = (bytes, key) => {
      const id = bytes[12];
      let cancel = () => {};
      most = Math.max(most, ++running);
      order.push(id);
      const done = new Promise<void>((resolve, reject) => { setTimeout(resolve, 40); cancel = () => { stopped.push(id); reject(new Error('Stopped.')); }; })
        .finally(() => { running--; }).then(() => ({ jpeg, body: encryptFileNeb1(jpeg, key!) }));
      return { done, cancel };
    };
    const p = pictures(), load = (id: string) => p.loadPhoto(item(id)).then(() => 'shown', (e) => (e instanceof Passed ? 'passed' : e));
    p.expect(['1', '2', '3'].map(item));
    const loads = ['1', '2', '3', '4', '5'].map(load);
    await vi.waitFor(() => expect(order).toEqual([1]), { interval: 2 });
    p.expect(['5', '4', '3'].map(item));
    expect(await Promise.all(loads)).toEqual(['passed', 'passed', 'shown', 'shown', 'shown']);
    expect([order, stopped, most]).toEqual([[1, 5, 4, 3], [1], 1]);
    expect(kept('f-4')).toEqual(jpeg);
    await pictures().loadPhoto(item('4'));
    expect(order.length).toBe(4);
    // Coming back to one that was passed by starts it again.
    p.expect([item('1')]);
    expect(await load('1')).toBe('shown');
  });

  it('says so when a conversion fails, and goes on to the next', async () => {
    files['f-1'] = files['f-2'] = HEIC;
    let n = 0;
    work.convert = () => ({ done: n++ ? Promise.resolve({ jpeg: new Uint8Array([1]), body: new Uint8Array([1]) }) : Promise.reject(new Error('damaged')), cancel() {} });
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const p = pictures();
    p.expect([item('1'), item('2')]);
    const first = p.loadPhoto(item('1')), second = p.loadPhoto(item('2'));
    await expect(first).rejects.toThrow(/converted/);
    await expect(second).resolves.toMatch(/^blob:/);
  });

  it('explains what went wrong without showing code', () => {
    expect(explain(new TypeError('Failed to fetch'))).toMatch(/can’t be reached/);
    expect(explain(new HttpError(500))).toMatch(/server couldn’t/);
    expect(explain(new TypeError('x is not a function'))).toBe('This photo can’t be opened on this TV.');
  });

  it('knows a HEIC by its bytes', () => {
    expect([isHeic(HEIC), isHeic(new Uint8Array([0xff, 0xd8, 0xff])), isHeic(new Uint8Array())]).toEqual([true, false, false]);
  });
});
