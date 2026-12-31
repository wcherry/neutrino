/**
 * Where an export is written: a folder on the computer, in browsers that can write to one, or a
 * series of ZIP files. Both remember what is finished, so an interrupted export can carry on.
 */

export type Pieces = AsyncIterable<Uint8Array>;

export interface WriteOptions {
  /** The Drive file this is, for carrying on later. Absent on the lists and calendars. */
  fileId?: string;
  modified?: Date;
  sizeHint?: number;
}

export interface ExportTarget {
  /** Files an earlier, interrupted run finished: Drive id → path. */
  readonly done: ReadonlyMap<string, string>;
  /**
   * Write one file. If `pieces` throws, nothing is left behind and the error is passed on.
   */
  write(path: string, pieces: Pieces, options?: WriteOptions): Promise<void>;
  /** Several files that are one file in Drive. The id is recorded after the last. */
  markDone(fileId: string, path: string): void;
  /** Put away what is finished. The export can be carried on. */
  pause(): Promise<void>;
  /** The export is complete. */
  finish(): Promise<void>;
}

export async function* piecesOf(blob: Blob): Pieces {
  const step = 8 * 1024 * 1024;
  for (let at = 0; at < blob.size; at += step) {
    yield new Uint8Array(await blob.slice(at, at + step).arrayBuffer());
  }
}

interface SavedState {
  version: 1;
  userId: string;
  done: [string, string][];
  part?: number;
}

// ── A folder ────────────────────────────────────────────────────────────────

export const STATE_FILE = 'unfinished-export.json';
const SAVE_STATE_EVERY = 5000;

async function readState(folder: FileSystemDirectoryHandle, userId: string): Promise<SavedState | null> {
  try {
    const file = await (await folder.getFileHandle(STATE_FILE)).getFile();
    const state = JSON.parse(await file.text()) as SavedState;
    return state.version === 1 && state.userId === userId && Array.isArray(state.done) ? state : null;
  } catch {
    return null;
  }
}

/** The DOM types have no way to list a folder yet. */
const entriesOf = (folder: FileSystemDirectoryHandle) =>
  (folder as unknown as { entries(): AsyncIterable<[string, FileSystemHandle]> }).entries();

export class FolderTarget implements ExportTarget {
  readonly done: Map<string, string>;
  private savedAt = Date.now();
  private saving: Promise<void> = Promise.resolve();
  private readonly folders = new Map<string, Promise<FileSystemDirectoryHandle>>();

  private constructor(
    private readonly root: FileSystemDirectoryHandle,
    private readonly userId: string,
    state: SavedState | null,
  ) {
    this.done = new Map(state?.done);
  }

  get name(): string {
    return this.root.name;
  }

  /**
   * An export in `chosen`: the unfinished one there, whether that is the folder itself or one in it,
   * or a new folder. Nothing already in the folder is ever written over.
   */
  static async open(chosen: FileSystemDirectoryHandle, userId: string, today: string): Promise<FolderTarget> {
    const own = await readState(chosen, userId);
    if (own) return new FolderTarget(chosen, userId, own);
    const names = new Set<string>();
    for await (const [name, handle] of entriesOf(chosen)) {
      names.add(name.toLowerCase());
      if (handle.kind !== 'directory' || !name.startsWith('Neutrino export ')) continue;
      const state = await readState(handle as FileSystemDirectoryHandle, userId);
      if (state) return new FolderTarget(handle as FileSystemDirectoryHandle, userId, state);
    }
    let name = `Neutrino export ${today}`;
    for (let n = 2; names.has(name.toLowerCase()); n++) name = `Neutrino export ${today} (${n})`;
    const target = new FolderTarget(await chosen.getDirectoryHandle(name, { create: true }), userId, null);
    await target.pause();
    return target;
  }

  private folder(path: string): Promise<FileSystemDirectoryHandle> {
    if (!path) return Promise.resolve(this.root);
    let handle = this.folders.get(path);
    if (!handle) {
      const slash = path.lastIndexOf('/');
      handle = this.folder(path.slice(0, Math.max(slash, 0)))
        .then((parent) => parent.getDirectoryHandle(path.slice(slash + 1), { create: true }));
      this.folders.set(path, handle);
    }
    return handle;
  }

  async write(path: string, pieces: Pieces, { fileId }: WriteOptions = {}): Promise<void> {
    const slash = path.lastIndexOf('/');
    const folder = await this.folder(path.slice(0, Math.max(slash, 0)));
    const file = await folder.getFileHandle(path.slice(slash + 1), { create: true });
    // The browser writes to a temporary file and swaps it in on close, so a file is whole or empty.
    const out = await file.createWritable();
    try {
      for await (const piece of pieces) await out.write(piece as Uint8Array<ArrayBuffer>);
      await out.close();
    } catch (err) {
      await out.abort().catch(() => {});
      await folder.removeEntry(path.slice(slash + 1)).catch(() => {});
      throw err;
    }
    if (fileId) this.markDone(fileId, path);
    if (Date.now() - this.savedAt > SAVE_STATE_EVERY) await this.pause();
  }

  markDone(fileId: string, path: string): void {
    this.done.set(fileId, path);
  }

  pause(): Promise<void> {
    this.savedAt = Date.now();
    this.saving = this.saving.catch(() => {}).then(async () => {
      const state: SavedState = { version: 1, userId: this.userId, done: [...this.done] };
      const out = await (await this.root.getFileHandle(STATE_FILE, { create: true })).createWritable();
      await out.write(JSON.stringify(state));
      await out.close();
    });
    return this.saving;
  }

  async finish(): Promise<void> {
    await this.saving.catch(() => {});
    await this.root.removeEntry(STATE_FILE);
  }
}

// ── ZIP files ───────────────────────────────────────────────────────────────

/** A part is closed once it holds this much. One larger file gets a part to itself. */
const PART_BYTES = 250 * 1024 * 1024;

/** Where a ZIP export's progress is kept: the browser can't look at what it downloaded. */
export interface ZipStateStore {
  load(userId: string): Promise<SavedState | null>;
  save(state: SavedState): Promise<void>;
  clear(userId: string): Promise<void>;
}

const DB = 'neutrino-account-export';

function withStore<T>(mode: IDBTransactionMode, work: (store: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    const open = indexedDB.open(DB, 1);
    open.onupgradeneeded = () => open.result.createObjectStore('exports', { keyPath: 'userId' });
    open.onerror = () => reject(open.error);
    open.onsuccess = () => {
      const tx = open.result.transaction('exports', mode);
      const request = work(tx.objectStore('exports'));
      tx.oncomplete = () => { open.result.close(); resolve(request.result); };
      tx.onabort = () => { open.result.close(); reject(tx.error); };
    };
  });
}

export const zipState: ZipStateStore = {
  load: async (userId) => (await withStore<SavedState | undefined>('readonly', (s) => s.get(userId))) ?? null,
  save: async (state) => { await withStore('readwrite', (s) => s.put(state)); },
  clear: async (userId) => { await withStore('readwrite', (s) => s.delete(userId)); },
};

type ZipModule = typeof import('@zip.js/zip.js');

export class ZipTarget implements ExportTarget {
  readonly done: Map<string, string>;
  private part: number;
  private zip: { writer: InstanceType<ZipModule['ZipWriter']>; bytes: number } | null = null;
  private pending: [string, string][] = [];
  private queue: Promise<unknown> = Promise.resolve();

  private constructor(
    private readonly userId: string,
    private readonly module: ZipModule,
    private readonly store: ZipStateStore,
    private readonly save: (blob: Blob, name: string) => void,
    private readonly today: string,
    state: SavedState | null,
    private readonly partBytes: number,
  ) {
    this.done = new Map(state?.done);
    this.part = state?.part ?? 1;
  }

  static async open(
    userId: string,
    today: string,
    save: (blob: Blob, name: string) => void,
    { store = zipState, partBytes = PART_BYTES }: { store?: ZipStateStore; partBytes?: number } = {},
  ): Promise<ZipTarget> {
    const zipjs = await import('@zip.js/zip.js');
    // Storage may be refused (a private window); then the export just can't be carried on later.
    const state = await store.load(userId).catch(() => null);
    return new ZipTarget(userId, zipjs, store, save, today, state, partBytes);
  }

  /** One file at a time: a ZIP is written from end to end. */
  private inTurn<T>(work: () => Promise<T>): Promise<T> {
    const next = this.queue.catch(() => {}).then(work);
    this.queue = next;
    return next;
  }

  async write(path: string, pieces: Pieces, { fileId, modified }: WriteOptions = {}): Promise<void> {
    // Read to the end first. A file that turns out to be damaged can't be taken back out of a ZIP.
    // Each piece becomes a Blob so that the browser can move it out of memory.
    const parts: Blob[] = [];
    for await (const piece of pieces) parts.push(new Blob([piece as Uint8Array<ArrayBuffer>]));
    const blob = new Blob(parts);
    await this.inTurn(async () => {
      if (this.zip && this.zip.bytes && this.zip.bytes + blob.size > this.partBytes) await this.closePart();
      const { BlobReader, BlobWriter, ZipWriter } = this.module;
      this.zip ??= {
        // Stored, not squeezed: photos, videos and Office files don't get smaller.
        writer: new ZipWriter(new BlobWriter('application/zip'), { level: 0, useWebWorkers: false }),
        bytes: 0,
      };
      await this.zip.writer.add(path, new BlobReader(blob), modified ? { lastModDate: modified } : {});
      this.zip.bytes += blob.size;
      if (fileId) this.markDone(fileId, path);
      if (this.zip.bytes >= this.partBytes) await this.closePart();
    });
  }

  markDone(fileId: string, path: string): void {
    this.pending.push([fileId, path]);
  }

  private async closePart(): Promise<void> {
    if (!this.zip) return;
    const { writer } = this.zip;
    this.zip = null;
    this.save((await writer.close()) as Blob, `Neutrino export ${this.today} part ${this.part}.zip`);
    this.part += 1;
    for (const [id, path] of this.pending) this.done.set(id, path);
    this.pending = [];
    await this.store.save({ version: 1, userId: this.userId, done: [...this.done], part: this.part }).catch(() => {});
  }

  pause(): Promise<void> {
    return this.inTurn(() => this.closePart());
  }

  async finish(): Promise<void> {
    await this.pause();
    await this.store.clear(this.userId).catch(() => {});
  }
}
