/**
 * The people document while the app is open: read once, changed here, and saved sealed. When
 * another device saved in between, the two are combined and saved again.
 */
import { isPeopleConflict, peopleApi, photosApi, albumsApi, serverPeopleApi } from '@neutrino/api-photos';
import {
  activeKeyVersion, decryptFile, decryptFileKey, encryptFile, encryptFileKey, generateFileKey, initSodium,
  loadKeyPair, loadKeyPairForVersion,
} from '@neutrino/e2e-crypto';
import { emptyDocument, mergeDocuments, parseDocument, serializeDocument, type PeopleDocument } from './document';
import { joinGroups } from './grouping';
import { fromServer } from './view';

export type PeopleState =
  | { status: 'loading' }
  | { status: 'failed'; message: string }
  | { status: 'ready'; doc: PeopleDocument };

/** A change by the user goes out at once; what a scan finds is saved this often. */
const SOON_MS = 1_000;
const SCAN_MS = 60_000;

export class PeopleStore {
  private state: PeopleState = { status: 'loading' };
  private version = 0;
  private unsaved = false;
  private timer: { at: number; id: ReturnType<typeof setTimeout> } | undefined;
  private saving: Promise<void> | undefined;
  private loading: Promise<void> | undefined;
  private listeners = new Set<() => void>();

  constructor(readonly userId: string) {}

  readonly get = () => this.state;
  readonly subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };

  private set(state: PeopleState) {
    this.state = state;
    for (const l of this.listeners) l();
  }

  load(): Promise<void> {
    return (this.loading ??= this.read().then(
      (doc) => this.set({ status: 'ready', doc }),
      (e: unknown) => {
        this.loading = undefined; // The next one to ask tries again.
        this.set({ status: 'failed', message: e instanceof Error ? e.message : String(e) });
      },
    ));
  }

  /** What is saved. Never an empty document because it could not be read: saving that loses it. */
  private async read(): Promise<PeopleDocument> {
    await initSodium();
    const saved = await peopleApi.read();
    if (!saved) {
      const brought = await bringOver();
      if (Object.keys(brought.people).length > 0) this.saveWithin(0);
      return brought;
    }
    const pair = loadKeyPairForVersion(this.userId, saved.keyVersion);
    if (!pair) throw new Error('This device does not have the key they were saved with');
    const key = decryptFileKey(saved.wrappedKey, pair.publicKey, pair.secretKey);
    this.version = saved.version;
    return parseDocument(decryptFile(saved.sealed, key));
  }

  /** Does nothing until the document has been read, so nothing is ever saved over it unseen. */
  update(change: (doc: PeopleDocument) => PeopleDocument, by: 'user' | 'scan' = 'user') {
    if (this.state.status !== 'ready') return;
    const doc = change(this.state.doc);
    if (doc === this.state.doc) return;
    this.set({ status: 'ready', doc });
    this.saveWithin(by === 'user' ? SOON_MS : SCAN_MS);
  }

  private saveWithin(ms: number) {
    this.unsaved = true;
    const at = Date.now() + ms;
    if (this.timer && this.timer.at <= at) return;
    clearTimeout(this.timer?.id);
    this.timer = { at, id: setTimeout(() => void this.save(), ms) };
  }

  /** Saves now if there is anything to. Failing leaves it to be tried again. */
  save(): Promise<void> {
    return (this.saving ??= this.saveAll()
      .catch((e) => {
        console.warn('[people] saving failed; trying again', e);
        this.saveWithin(SCAN_MS);
      })
      .finally(() => { this.saving = undefined; }));
  }

  private async saveAll() {
    // After the first read has settled: `read` can ask for a save before its result is in place.
    await this.loading;
    clearTimeout(this.timer?.id);
    this.timer = undefined;
    while (this.unsaved && this.state.status === 'ready') {
      const pair = loadKeyPair(this.userId);
      const keyVersion = activeKeyVersion(this.userId);
      if (!pair || keyVersion === null) throw new Error('Locked');
      this.unsaved = false;
      try {
        const key = generateFileKey();
        this.version = await peopleApi.save(this.version, {
          sealed: encryptFile(serializeDocument(this.state.doc), key),
          wrappedKey: encryptFileKey(key, pair.publicKey),
          keyVersion,
        });
      } catch (e) {
        this.unsaved = true;
        if (!isPeopleConflict(e)) throw e;
        const theirs = await this.read();
        // The state may have moved on while reading; what is there now is what is combined.
        if (this.state.status === 'ready') {
          this.set({ status: 'ready', doc: joinGroups(mergeDocuments(this.state.doc, theirs), Date.now()) });
        }
      }
    }
  }
}

/** What the server had found and the user had named, from before this was done on the device. */
async function bringOver(): Promise<PeopleDocument> {
  const [{ persons }, { faces }] = await Promise.all([serverPeopleApi.listPersons(), serverPeopleApi.listFaces()]);
  if (persons.length === 0) return emptyDocument();
  const [library, { albums }] = await Promise.all([photosApi.listWholeLibrary(), albumsApi.listAlbums()]);
  const albumsFor = new Set(albums.flatMap((a) => (a.isAuto && a.personId ? [a.personId] : [])));
  return fromServer(persons, faces, albumsFor, library, Date.now());
}

let current: PeopleStore | undefined;

/** The signed-in user's; another account gets its own. */
export function peopleStore(userId: string): PeopleStore {
  if (current?.userId !== userId) current = new PeopleStore(userId);
  return current;
}
