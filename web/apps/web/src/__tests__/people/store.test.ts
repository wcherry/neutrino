import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const server = vi.hoisted(() => ({
  saved: null as null | { version: number; wrappedKey: string; keyVersion: number; sealed: Uint8Array },
  fail: 0, saves: 0,
}));
class Conflict extends Error {}
vi.mock('@neutrino/api-photos', () => ({
  isPeopleConflict: (e: unknown) => e instanceof Conflict,
  peopleApi: {
    read: async () => server.saved,
    save: async (base: number, doc: { sealed: Uint8Array; wrappedKey: string; keyVersion: number }) => {
      if (server.fail > 0) { server.fail -= 1; throw new Error('offline'); }
      if (base !== (server.saved?.version ?? 0)) throw new Conflict();
      server.saves += 1;
      server.saved = { ...doc, version: base + 1 };
      return base + 1;
    },
  },
}));
// Keys of version 1 only: a document sealed to another version cannot be opened here.
vi.mock('@neutrino/e2e-crypto', () => ({
  initSodium: async () => {}, activeKeyVersion: () => 1,
  loadKeyPair: () => ({ publicKey: 1, secretKey: 1 }),
  loadKeyPairForVersion: (_: string, v: number) => (v === 1 ? { publicKey: 1, secretKey: 1 } : null),
  generateFileKey: () => new Uint8Array(1), encryptFileKey: () => 'k', decryptFileKey: () => new Uint8Array(1),
  encryptFile: (b: Uint8Array) => b.map((x) => x ^ 0xff), decryptFile: (b: Uint8Array) => b.map((x) => x ^ 0xff),
}));

import { ApiClientError } from '@neutrino/api-core';
import { parseDocument, serializeDocument, type PeopleDocument } from '@/lib/people/document';
import { renamePerson } from '@/lib/people/edits';
import { needsLook, scanLibrary } from '@/lib/people/scan';
import { PeopleStore } from '@/lib/people/store';

const seal = (doc: PeopleDocument) => serializeDocument(doc).map((x) => x ^ 0xff);
const stored = () => parseDocument(server.saved!.sealed.map((x) => x ^ 0xff));
const docOf = (s: PeopleStore) => { const st = s.get(); if (st.status !== 'ready') throw new Error(st.status); return st.doc; };
const doc = (people: PeopleDocument['people']): PeopleDocument => ({ v: 1, photos: {}, people });
const photo = (n: number, over = {}) => ({ id: `p${n}`, fileId: `f${n}`, fileName: `${n}.jpg`, mimeType: 'image/jpeg', sizeBytes: 10, thumbnailUrl: `/t${n}`, createdAt: '2026-01-01', ...over }) as never;

beforeEach(() => {
  vi.useFakeTimers();
  Object.assign(server, { saved: null, fail: 0, saves: 0 });
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

describe('saving', () => {
  it('saves a change by the user within a second, once for several', async () => {
    server.saved = { version: 4, keyVersion: 1, wrappedKey: 'k', sealed: seal(doc({ a: { at: 1 } })) };
    const s = new PeopleStore('u');
    await s.load();
    s.update((d) => renamePerson(d, 'a', 'An', 2));
    s.update((d) => renamePerson(d, 'a', 'Ann', 3));
    await vi.advanceTimersByTimeAsync(1100);
    expect(server.saves).toBe(1);
    expect(stored().people.a!.name).toBe('Ann');
    expect(server.saved!.version).toBe(5);
  });

  it('combines with what another device saved in between', async () => {
    server.saved = { version: 1, keyVersion: 1, wrappedKey: 'k', sealed: seal(doc({ a: { at: 1 }, b: { at: 1 } })) };
    const s = new PeopleStore('u');
    await s.load();
    server.saved = { version: 2, keyVersion: 1, wrappedKey: 'k', sealed: seal(doc({ a: { at: 1 }, b: { at: 5, name: 'Ben' } })) };
    s.update((d) => renamePerson(d, 'a', 'Ann', 6));
    await vi.advanceTimersByTimeAsync(1100);
    expect(stored().people).toMatchObject({ a: { name: 'Ann' }, b: { name: 'Ben' } });
    expect(docOf(s)).toEqual(stored());
  });

  it('tries again after a failure', async () => {
    server.saved = { version: 1, keyVersion: 1, wrappedKey: 'k', sealed: seal(doc({ a: { at: 1 } })) };
    const s = new PeopleStore('u');
    await s.load();
    server.fail = 1;
    s.update((d) => renamePerson(d, 'a', 'Ann', 2));
    await vi.advanceTimersByTimeAsync(1100);
    expect(server.saves).toBe(0);
    await vi.advanceTimersByTimeAsync(61_000);
    expect(stored().people.a!.name).toBe('Ann');
  });

  it('never saves over a document it could not open', async () => {
    const before = { version: 3, keyVersion: 2, wrappedKey: 'k', sealed: seal(doc({ a: { at: 1, name: 'Ann' } })) };
    server.saved = before;
    const s = new PeopleStore('u');
    await s.load();
    expect(s.get()).toMatchObject({ status: 'failed' });
    s.update(() => doc({}));
    await s.save();
    await vi.advanceTimersByTimeAsync(120_000);
    expect(server.saved).toBe(before);
  });
});

describe('somebody with nothing saved', () => {
  it('starts empty, and nothing is saved until there is something', async () => {
    const s = new PeopleStore('u');
    await s.load();
    await vi.advanceTimersByTimeAsync(5000);
    expect(server.saved).toBeNull();
    expect(docOf(s).people).toEqual({});
  });
});

describe('going through the library', () => {
  const nobody = { ratio: 1, faces: [] };
  async function ready() {
    const s = new PeopleStore('u');
    await s.load();
    return s;
  }

  it('looks at each picture once, uses the preview when one cannot be read, and not at videos', async () => {
    const s = await ready();
    const library = [photo(1), photo(2), photo(3, { mimeType: 'video/mp4' })];
    const read = vi.fn(async (p: { fileId: string }, kind: string) => `${p.fileId} ${kind}`);
    const find = async (picture: unknown) => (picture === 'f1 whole' ? { unreadable: true as const } : nobody);
    const go = () => scanLibrary(s, library as never, { find }, read as never, new AbortController().signal, () => {});
    await go();
    expect(read.mock.calls.map(([p, k]) => `${p.fileId} ${k}`)).toEqual(['f1 whole', 'f1 preview', 'f2 whole']);
    expect(Object.keys(stored().photos)).toEqual(['f1', 'f2']);
    await go();
    expect(read).toHaveBeenCalledTimes(3);
    expect(needsLook(docOf(s), photo(1, { sizeBytes: 11 }))).toBe(true);
  });

  it('passes over pictures it has no key for without recording them, however many there are', async () => {
    const s = await ready();
    const library = Array.from({ length: 12 }, (_, i) => photo(i));
    const read = async (p: { fileId: string }) => {
      if (p.fileId !== 'f11') throw new ApiClientError(403, 'NO_KEY', 'no key');
      return new Blob(['x']);
    };
    await scanLibrary(s, library as never, { find: async () => nobody }, read as never, new AbortController().signal, () => {});
    expect(Object.keys(docOf(s).photos)).toEqual(['f11']);
  });

  it('gives up when the connection is gone, and has recorded nothing it did not see', async () => {
    const s = await ready();
    const read = vi.fn(async () => { throw new TypeError('Failed to fetch'); });
    await expect(scanLibrary(s, Array.from({ length: 12 }, (_, i) => photo(i)), { find: async () => nobody }, read, new AbortController().signal, () => {}))
      .rejects.toThrow();
    expect(read).toHaveBeenCalledTimes(5);
    expect(docOf(s).photos).toEqual({});
  });
});
