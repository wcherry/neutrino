// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import {
  encryptFileKey, generateFileKey, generateKeyPair, initSodium, openThumbnail, setSessionKeyring,
} from '@neutrino/e2e-crypto';
import { sealReadableThumbnails } from '@/lib/sealReadableThumbnails';

const IMAGE = new Uint8Array([0xff, 0xd8, 0xff, 1, 2, 3]);

afterEach(() => vi.unstubAllGlobals());

it('seals the readable ones, and passes over one it cannot read', async () => {
  localStorage.setItem('access_token', `a.${btoa(JSON.stringify({ sub: 'u1' }))}.c`);
  await initSodium();
  const pair = generateKeyPair();
  setSessionKeyring({
    entries: [{ version: 1, publicKey: pair.publicKey, secretKey: pair.secretKey, status: 'active', createdAt: '' }],
    userId: 'u1',
  } as never);
  const dek = generateFileKey();
  const key = encryptFileKey(dek, pair.publicKey);
  const readable = new Set(['f1', 'broken', 'f2']);
  const stored = new Map<string, Uint8Array>();
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    if (url.endsWith('/readable-thumbnails')) return Response.json({ fileIds: [...readable] });
    const id = url.split('/')[5]!;
    if (url.endsWith('/key')) return Response.json({ fileId: id, userId: 'u1', encryptedFileKey: key, keyVersion: 1 });
    if (init?.method === 'PUT') {
      expect(url).toMatch(/\?same_picture=true$/);
      stored.set(id, new Uint8Array(await (init.body as Blob).arrayBuffer()));
      readable.delete(id);
      return Response.json({ coverThumbnailUrl: '' });
    }
    return id === 'broken' ? Response.json({ error: {} }, { status: 404 }) : new Response(IMAGE);
  }));
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  await sealReadableThumbnails(() => false);
  expect([...stored.keys()]).toEqual(['f1', 'f2']);
  expect([...openThumbnail(stored.get('f1')!, dek)]).toEqual([...IMAGE]);
});
