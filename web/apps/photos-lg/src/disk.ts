const NAME = 'nphotolg', STORES = ['kv', 'covers', 'photos'] as const;
export type Shelf = 'covers' | 'photos';

const done = <T>(r: IDBRequest<T>) => new Promise<T>((resolve, reject) => { r.onsuccess = () => resolve(r.result); r.onerror = () => reject(r.error); });

/**
 * What the TV keeps between starts: the listing, covers, and photos still encrypted. A convenience
 * only, so every failure reads as "not here". Once erased it takes nothing more, or a download that
 * was under way would put an account's photo back.
 */
export class Disk {
  private erased = false;
  private readonly db = this.connect();

  private connect(): Promise<IDBDatabase> {
    return new Promise((resolve, reject) => {
      const r = indexedDB.open(NAME, 1);
      r.onupgradeneeded = () => {
        r.result.createObjectStore('kv');
        // The index answers what to drop, and its size, without reading the pictures.
        for (const shelf of ['covers', 'photos']) r.result.createObjectStore(shelf).createIndex('age', ['at', 'size']);
      };
      r.onsuccess = () => resolve(r.result);
      r.onerror = () => reject(r.error);
    });
  }

  private async read<T>(store: string, key: string): Promise<T | undefined> {
    if (this.erased) return undefined;
    try { return await done((await this.db).transaction(store).objectStore(store).get(key)) as T | undefined; } catch { return undefined; }
  }

  private async write(store: string, key: string, value: unknown): Promise<void> {
    try {
      const db = await this.db;
      if (!this.erased) await done(db.transaction(store, 'readwrite').objectStore(store).put(value, key));
    } catch (e) { console.warn('not kept', store, e); }
  }

  get<T>(key: string): Promise<T | undefined> { return this.read<T>('kv', key); }
  set(key: string, value: unknown): Promise<void> { return this.write('kv', key, value); }

  async picture<T>(shelf: Shelf, id: string): Promise<T | undefined> { return (await this.read<{ value: T }>(shelf, id))?.value; }
  keep(shelf: Shelf, id: string, value: unknown, size: number): Promise<void> { return this.write(shelf, id, { value, size, at: Date.now() }); }

  /** A share of what the TV allows this app, which can be as little as 150 MB. */
  async room(share: number): Promise<number> {
    const quota = await navigator.storage?.estimate?.().then((e) => e.quota, () => undefined);
    return Math.min(quota ?? 100e6, 1e9) * share;
  }

  async ids(shelf: Shelf): Promise<Set<string>> {
    if (this.erased) return new Set();
    try { return new Set(await done((await this.db).transaction(shelf).objectStore(shelf).getAllKeys()) as string[]); } catch { return new Set(); }
  }

  /** Drops the oldest past `room` bytes, and answers how much is left. */
  async trim(shelf: Shelf, room = Infinity): Promise<number> {
    if (this.erased) return 0;
    try {
      const store = (await this.db).transaction(shelf, 'readwrite').objectStore(shelf);
      let total = 0;
      await new Promise<void>((resolve, reject) => {
        const r = store.index('age').openKeyCursor(null, 'prev');
        r.onerror = () => reject(r.error);
        r.onsuccess = () => {
          const at = r.result;
          if (!at) return resolve();
          const size = (at.key as [number, number])[1];
          if (total + size > room) store.delete(at.primaryKey); else total += size;
          at.continue();
        };
      });
      return total;
    } catch { return 0; }
  }

  async erase(): Promise<void> {
    this.erased = true;
    const db = await this.db.catch(() => null);
    if (!db) return;
    const all = db.transaction([...STORES], 'readwrite');
    await Promise.all(STORES.map((s) => done(all.objectStore(s).clear())));
    db.close();
  }
}
