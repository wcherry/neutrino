// @vitest-environment jsdom
/** Thumbnails load as the signed-in user, and sealed ones are opened with the file's key. */
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { encryptFileKey, generateFileKey, generateKeyPair, initSodium, sealThumbnail } from '@neutrino/e2e-crypto';
import { setSessionKeyring } from '@neutrino/e2e-crypto';
import { readStoredImage } from '../thumbnails';

const IMAGE = new Uint8Array([0xff, 0xd8, 0xff, 1, 2, 3]);
const PATH = '/api/v1/drive/files/f1/thumbnail?v=2';

beforeEach(() => {
  localStorage.setItem('access_token', `a.${btoa(JSON.stringify({ sub: 'u1' }))}.c`);
});
afterEach(() => vi.unstubAllGlobals());

const bytes = async (blob: Blob) => [...new Uint8Array(await blob.arrayBuffer())];

async function sealed() {
  await initSodium();
  const pair = generateKeyPair();
  setSessionKeyring({
    entries: [{ version: 1, publicKey: pair.publicKey, secretKey: pair.secretKey, status: 'active', createdAt: '' }],
    userId: 'u1',
  } as never);
  const dek = generateFileKey();
  return { body: sealThumbnail(IMAGE, dek), key: encryptFileKey(dek, pair.publicKey) };
}

it('reads a readable one as it is, with the token in a header', async () => {
  const fetchMock = vi.fn(async (..._args: unknown[]) => new Response(IMAGE));
  vi.stubGlobal('fetch', fetchMock);
  expect(await bytes(await readStoredImage(PATH))).toEqual([...IMAGE]);
  const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
  expect(url).toBe(PATH);
  expect(new Headers(init.headers).get('Authorization')).toMatch(/^Bearer a\./);
});

it('opens a sealed one with the key that comes with it, in one request', async () => {
  const { body, key } = await sealed();
  const fetchMock = vi.fn(async () => new Response(body as BodyInit, { headers: { 'x-file-key': key, 'x-file-key-version': '1' } }));
  vi.stubGlobal('fetch', fetchMock);
  expect(await bytes(await readStoredImage(PATH))).toEqual([...IMAGE]);
  expect(fetchMock).toHaveBeenCalledTimes(1);
});

it('asks for the key when an older server did not send it', async () => {
  const { body, key } = await sealed();
  vi.stubGlobal('fetch', vi.fn(async (url: string) =>
    url.endsWith('/files/f1/key')
      ? Response.json({ fileId: 'f1', userId: 'u1', encryptedFileKey: key, keyVersion: 1 })
      : new Response(body as BodyInit, { headers: { 'Content-Type': 'image/jpeg' } })));
  expect(await bytes(await readStoredImage(PATH))).toEqual([...IMAGE]);
});
