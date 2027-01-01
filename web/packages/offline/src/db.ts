const DB_NAME = 'neutrino_offline';
/** 2: copies hold the file's details and a key sealed to the user. Version 1 was never written to. */
const DB_VERSION = 2;
const STORE_NAME = 'copies';

let _db: IDBDatabase | null = null;
let _opening: Promise<IDBDatabase> | null = null;

export function openOfflineDb(): Promise<IDBDatabase> {
  if (_db) return Promise.resolve(_db);
  if (_opening) return _opening;
  _opening = new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (db.objectStoreNames.contains('files')) db.deleteObjectStore('files');
      if (!db.objectStoreNames.contains(STORE_NAME)) db.createObjectStore(STORE_NAME, { keyPath: 'fileId' });
    };
    req.onsuccess = () => {
      _db = req.result;
      _opening = null;
      // Another tab has a newer app open: let it upgrade, and open again on the next use.
      _db.onversionchange = () => { _db?.close(); _db = null; };
      _db.onclose = () => { _db = null; };
      resolve(_db);
    };
    req.onerror = () => {
      _opening = null;
      reject(req.error);
    };
  });
  return _opening;
}

export function resetOfflineDb(): void {
  _db = null;
  _opening = null;
}

export { DB_NAME, STORE_NAME };
