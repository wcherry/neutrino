import { openOfflineDb, STORE_NAME } from './db';

/**
 * Files kept on this device, and edits made to them that the server does not have yet.
 *
 * Only ciphertext is stored: a file's bytes exactly as the server holds them, and its key sealed to
 * the user's own public key. This module never encrypts or decrypts anything.
 */
export interface OfflineCopy<Info = unknown> {
  fileId: string;
  /** Whose copy it is. Another account on this device must not be shown it. */
  userId: string;
  /** The file's details as the server last gave them, for the version in `content`. */
  info: Info;
  key: { encryptedFileKey: string; keyVersion?: number };
  content: ArrayBuffer;
  /** The user asked for it to be here. Otherwise it is here only until `unsent` is sent. */
  kept: boolean;
  unsent: UnsentSave | null;
}

/** A save that could not reach the server. */
export interface UnsentSave {
  content: ArrayBuffer;
  /** The name to upload it under. */
  name: string;
  /** The version of the file the edits were made to; the server refuses the save if it has moved on. */
  basedOn?: number;
  /** The user chose this copy over the server's. */
  force?: boolean;
  /** A new name for the file, where the editor saves that with the content. */
  rename?: string;
  savedAt: number;
  /** The tab that is editing it. */
  by: string;
  /** Sending it was refused: the file changed somewhere else. Opening it settles that. */
  refused?: boolean;
}

function run<T>(mode: IDBTransactionMode, work: (store: IDBObjectStore, done: (value: T) => void) => void): Promise<T> {
  return openOfflineDb().then((db) => new Promise<T>((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, mode);
    let value: T;
    tx.oncomplete = () => resolve(value);
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error);
    work(tx.objectStore(STORE_NAME), (v) => { value = v; });
  }));
}

export function getCopy<Info>(fileId: string): Promise<OfflineCopy<Info> | null> {
  return run('readonly', (store, done) => {
    const req = store.get(fileId);
    req.onsuccess = () => done(req.result ?? null);
  });
}

export function listCopies<Info>(): Promise<OfflineCopy<Info>[]> {
  return run('readonly', (store, done) => {
    const req = store.getAll();
    req.onsuccess = () => done(req.result);
  });
}

/**
 * Read a copy and write back what `change` makes of it, with nothing able to come between: other
 * tabs share this store. `change` returns the copy as it was to leave it alone, or null to delete it.
 */
export function updateCopy<Info>(
  fileId: string,
  change: (copy: OfflineCopy<Info> | null) => OfflineCopy<Info> | null,
): Promise<OfflineCopy<Info> | null> {
  return run('readwrite', (store, done) => {
    const req = store.get(fileId);
    req.onsuccess = () => {
      const was: OfflineCopy<Info> | null = req.result ?? null;
      const now = change(was);
      if (now === null) { if (was) store.delete(fileId); }
      else if (now !== was) store.put(now);
      done(now);
    };
  });
}

export function clearCopies(): Promise<void> {
  return run('readwrite', (store, done) => { store.clear(); done(undefined); });
}
