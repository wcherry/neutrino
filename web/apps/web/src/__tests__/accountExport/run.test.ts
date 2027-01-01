// @vitest-environment node
import { describe, expect, it, vi } from 'vitest';
import JSZip from 'jszip';
import { ApiClientError, OOXML_MIME } from '@neutrino/api-core';
import type { FileItem, Folder } from '@neutrino/api-drive';
import type { PhotoResponse } from '@neutrino/api-photos';
import { ExportStopped, runExport, type ExportProgress, type ExportSource } from '@/lib/accountExport/run';
import { FolderTarget, piecesOf, STATE_FILE, ZipTarget, type ExportTarget, type ZipStateStore } from '@/lib/accountExport/target';

const ME = 'me';

function file(id: string, name: string, folderId: string | null, over: Partial<FileItem> = {}): FileItem {
  return {
    id, name, folderId, mimeType: 'text/plain', sizeBytes: 10, isStarred: false, contentVersion: 1,
    createdAt: '2024-05-06T07:08:09', updatedAt: '2024-06-01T00:00:00', coverThumbnailUrl: null, ...over,
  };
}
const folder = (id: string, name: string, parentId: string | null): Folder =>
  ({ id, name, parentId, color: null, isStarred: false, createdAt: '', updatedAt: '' });

const FILES = [
  file('a', 'a.txt', null),
  file('b', 'A.TXT', null),
  file('note', 'Ideas', 'work', { mimeType: 'text/markdown' }),
  file('pic', 'cat.png', 'work', { mimeType: 'image/png' }),
  file('shot', 'IMG_1.jpg', null, { mimeType: 'image/jpeg' }),
];
const BODIES: Record<string, string> = { note: '![cat](neutrino-drive:pic) ![x](neutrino-drive:gone)' };

function account(files = FILES, open?: ExportSource['open']): ExportSource {
  const folders = [folder('work', 'Work: 2024', null)];
  const photo = { fileId: 'shot', captureDate: '2019-12-31T23:00:00', isArchived: true, metadata: { exif: { gpsLatitude: 48.8, gpsLongitude: 2.3, model: 'X' } } } as PhotoResponse;
  return {
    getFolderContents: async (id, { limit, offset }) => ({
      folder: null,
      folders: folders.filter((f) => (f.parentId ?? ME) === id).slice(offset, offset + limit),
      files: files.filter((f) => (f.folderId ?? ME) === id).slice(offset, offset + limit),
    }),
    listPhotosByFiles: async (ids) => (ids.includes('shot') ? [photo] : []),
    listAlbums: async () => ({ albums: [{ id: 'al', title: 'Paris, 2019', photoCount: 1 } as never] }),
    listAlbumPhotos: async () => ({ photos: [photo] }),
    exportCalendars: async () => ({ files: [{ name: 'Home/Family', kind: 'calendar', count: 2, ics: 'BEGIN:VCALENDAR' }, { name: 'Tasks', kind: 'tasks', count: 1, ics: 'T' }] }),
    places: async () => ({ places: [{ name: 'Office', lat: 1, lng: 2, radiusM: 100 }], unreadable: 0 }),
    open: open ?? (async (f) => piecesOf(new Blob([BODIES[f.id] ?? `body of ${f.id}`]))),
  };
}

function memoryTarget(done = new Map<string, string>()) {
  const files = new Map<string, string>();
  const target: ExportTarget & { files: typeof files; finished: boolean; paused: boolean } = {
    files, done, finished: false, paused: false,
    async write(path, pieces, o) {
      const parts: Uint8Array[] = [];
      for await (const p of pieces) parts.push(p);
      expect(files.has(path)).toBe(false);
      files.set(path, Buffer.concat(parts).toString());
      if (o?.fileId) done.set(o.fileId, path);
    },
    markDone: (id, path) => { done.set(id, path); },
    async pause() { target.paused = true; },
    async finish() { target.finished = true; },
  };
  return target;
}

const run = (source: ExportSource, target: ExportTarget, over: Partial<Parameters<typeof runExport>[0]> = {}) =>
  runExport({ source, target, userId: ME, signal: new AbortController().signal, onProgress: () => {}, today: '2026-01-02', wait: async () => {}, ...over });

describe('exporting an account', () => {
  it('writes every file once, where other apps will find it', async () => {
    const target = memoryTarget();
    const seen: ExportProgress[] = [];
    const result = await run(account(), target, { onProgress: (p) => seen.push(p) });
    expect([...target.files.keys()].sort()).toEqual([
      'Calendars/Home_Family.ics', 'Calendars/saved places.csv', 'Drive/A (2).TXT', 'Drive/Work_ 2024/Ideas.md',
      'Drive/Work_ 2024/cat.png', 'Drive/a.txt', 'Photos/2019/12/IMG_1.jpg', 'README.txt', 'Tasks/Tasks.ics', 'files.csv', 'photos.csv',
    ]);
    expect(target.files.get('Drive/Work_ 2024/Ideas.md')).toBe('![cat](cat.png) ![x](neutrino-drive:gone)');
    expect(target.files.get('photos.csv')).toContain('Photos/2019/12/IMG_1.jpg,2019-12-31T23:00:00,"Paris, 2019",48.8,2.3,X,,yes');
    expect(target.files.get('README.txt')).toContain('Nothing: every file was saved.');
    expect(result).toEqual({ files: 5, calendars: 2, failures: [] });
    expect(target.finished).toBe(true);
    expect(seen.at(-1)).toMatchObject({ total: 5, done: 5 });
  });

  it('reads every page of a big folder', async () => {
    const target = memoryTarget();
    await run(account(Array.from({ length: 450 }, (_, i) => file(`f${i}`, `${i}.txt`, null))), target);
    expect([...target.files.keys()].filter((p) => p.startsWith('Drive/'))).toHaveLength(450);
  });

  it('passes over a file that cannot be read, and says so', async () => {
    const target = memoryTarget();
    const files = [...FILES, file('doc', 'Blank', null, { mimeType: OOXML_MIME.docx })];
    const result = await run(account(files, async (f) => {
      if (f.id === 'a') throw new Error('No key for this file.');
      if (f.id === 'doc') return null;
      if (f.id === 'b') return (async function* () { yield new Uint8Array(3); throw new Error('Damaged.'); })();
      return piecesOf(new Blob(['ok']));
    }), target);
    expect(result.files).toBe(3);
    expect(result.failures.map((f) => f.path).sort()).toEqual(['Drive/A (2).TXT', 'Drive/Blank.docx', 'Drive/a.txt']);
    expect(target.files.get('README.txt')).toContain('Drive/a.txt: No key for this file.');
    expect(target.files.get('files.csv')).not.toContain('Drive/a.txt');
  });

  it('waits for a server that goes away', async () => {
    const target = memoryTarget();
    const wait = vi.fn(async () => {});
    let tries = 0;
    await run(account(FILES, async () => {
      if (tries++ < 3) throw new TypeError('Failed to fetch');
      return piecesOf(new Blob(['ok']));
    }), target, { wait });
    expect(wait).toHaveBeenCalledTimes(3);
    expect(target.finished).toBe(true);
  });

  it('stops when the server stays away, and carries on from there without doing anything twice', async () => {
    const target = memoryTarget();
    let down = false;
    const opened: string[] = [];
    const source = account(FILES, async (f) => {
      if (down) throw new TypeError('Failed to fetch');
      opened.push(f.id);
      if (opened.length === 2) down = true;
      return piecesOf(new Blob(['ok']));
    });
    await expect(run(source, target)).rejects.toMatchObject({ name: 'ExportStopped', reason: 'server' });
    expect(target.paused).toBe(true);
    expect(target.done.size).toBe(2);

    down = false;
    const result = await run(source, target);
    expect(result.files).toBe(5);
    expect(new Set(opened).size).toBe(opened.length);
    expect([...target.files.keys()].filter((p) => /^(Drive|Photos)/.test(p))).toHaveLength(5);
  });

  it('stops at once when the disk is full, when signed out and when asked to', async () => {
    const full = memoryTarget();
    full.write = async () => { throw new DOMException('', 'QuotaExceededError'); };
    await expect(run(account(), full)).rejects.toMatchObject({ reason: 'disk', message: expect.stringContaining('disk is full') });

    const signedOut = account(FILES, async () => { throw new ApiClientError(401, 'UNAUTHORIZED', 'x'); });
    await expect(run(signedOut, memoryTarget())).rejects.toMatchObject({ reason: 'signed-out' });

    const abort = new AbortController();
    const target = memoryTarget();
    await expect(run(account(FILES, async () => { abort.abort(); return piecesOf(new Blob(['x'])); }), target, { signal: abort.signal }))
      .rejects.toBeInstanceOf(ExportStopped);
    expect(target.files.size).toBe(0);
  });
});

describe('ZIP files', () => {
  function store() {
    let saved: Parameters<ZipStateStore['save']>[0] | null = null;
    const s: ZipStateStore = { load: async () => saved, save: async (x) => { saved = x; }, clear: async () => { saved = null; } };
    return s;
  }
  const names = async (blob: Blob) => Object.values((await JSZip.loadAsync(await blob.arrayBuffer())).files).filter((f) => !f.dir).map((f) => f.name);
  const body = (n: number) => piecesOf(new Blob([new Uint8Array(n)]));

  it('starts a new part when one is full, gives a large file its own, and carries on from the last', async () => {
    const zips: [string, Blob][] = [];
    const s = store();
    const open = () => ZipTarget.open(ME, '2026-01-02', (blob, name) => zips.push([name, blob]), { store: s, partBytes: 100 });
    const first = await open();
    await first.write('a', body(60), { fileId: 'a', modified: new Date('2024-06-01T00:00:00Z') });
    await first.write('b', body(60), { fileId: 'b' });
    await first.write('big', body(500), { fileId: 'big' });
    await first.write('lost', body(10), { fileId: 'lost' });
    expect(zips.map(([n]) => n)).toEqual([1, 2, 3].map((n) => `Neutrino export 2026-01-02 part ${n}.zip`));
    expect(await names(zips[2][1])).toEqual(['big']);

    const second = await open();
    // The part `lost` was in was never downloaded.
    expect([...second.done.keys()]).toEqual(['a', 'b', 'big']);
    await second.write('lost', body(10), { fileId: 'lost' });
    await second.finish();
    expect(zips.at(-1)![0]).toContain('part 4');
    expect((await open()).done.size).toBe(0);
  });

  it('leaves a damaged file out of the ZIP', async () => {
    const zips: Blob[] = [];
    const target = await ZipTarget.open(ME, 'd', (b) => zips.push(b), { store: store() });
    await target.write('good', body(3));
    await expect(target.write('bad', (async function* () { yield new Uint8Array(2); throw new Error('Damaged'); })())).rejects.toThrow('Damaged');
    await target.finish();
    expect(await names(zips[0])).toEqual(['good']);
  });
});

describe('a folder', () => {
  /** Just enough of the File System Access API. */
  class Dir {
    kind = 'directory';
    children = new Map<string, Dir | Item>();
    constructor(readonly name: string) {}
    async *entries() { yield* this.children; }
    async getDirectoryHandle(name: string, o?: { create: boolean }) {
      if (!this.children.has(name) && o?.create) this.children.set(name, new Dir(name));
      return this.children.get(name) as Dir;
    }
    async getFileHandle(name: string, o?: { create: boolean }) {
      if (!this.children.has(name)) {
        if (!o?.create) throw new DOMException('', 'NotFoundError');
        this.children.set(name, new Item());
      }
      return this.children.get(name) as Item;
    }
    async removeEntry(name: string) { this.children.delete(name); }
  }
  class Item {
    kind = 'file';
    body = new Blob([]);
    async getFile() { return this.body; }
    async createWritable() {
      const parts: BlobPart[] = [];
      return { write: async (p: BlobPart) => { parts.push(p); }, close: async () => { this.body = new Blob(parts); }, abort: async () => {} };
    }
  }
  const open = (dir: Dir, user = ME) => FolderTarget.open(dir as never, user, '2026-01-02');

  it('makes a new folder for each export and never writes into an old one', async () => {
    const chosen = new Dir('Documents');
    const first = await open(chosen);
    await first.write('Drive/Work/a.txt', piecesOf(new Blob(['hi'])), { fileId: 'a' });
    await first.finish();
    const made = chosen.children.get('Neutrino export 2026-01-02') as Dir;
    expect([...made.children.keys()]).toEqual(['Drive']);
    expect((await open(chosen)).name).toBe('Neutrino export 2026-01-02 (2)');
  });

  it('carries on with an unfinished export of the same person, from the folder or the one it is in', async () => {
    const chosen = new Dir('Documents');
    const first = await open(chosen);
    await first.write('a', piecesOf(new Blob(['hi'])), { fileId: 'a' });
    await expect(first.write('bad', (async function* () { yield new Uint8Array(1); throw new Error('Damaged'); })(), { fileId: 'bad' })).rejects.toThrow();
    await first.pause();
    const made = chosen.children.get('Neutrino export 2026-01-02') as Dir;
    expect([...made.children.keys()]).toEqual([STATE_FILE, 'a']);
    expect([...(await open(chosen)).done]).toEqual([['a', 'a']]);
    expect([...(await open(made)).done]).toEqual([['a', 'a']]);
    expect((await open(chosen, 'someone-else')).done.size).toBe(0);
  });
});
