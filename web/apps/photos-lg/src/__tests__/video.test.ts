// @vitest-environment node
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { encryptFile, encryptFileNeb1, generateFileKey, initSodium } from '@neutrino/e2e-crypto';
import { Playback, type PlayEvent, type PlayRequest } from '../service/video';

const MIB = 1 << 20;
const plain = Buffer.alloc(3 * MIB + 1234);
for (let i = 0; i < plain.length; i++) plain[i] = i * 7 + (i >> 8);

describe('playing a video', () => {
  let dek: Uint8Array, file: Buffer, server: http.Server, url: string, token: string, asked: string[], cutAfter: number, playback: Playback | null, events: PlayEvent[];
  beforeAll(async () => { await initSodium(); dek = generateFileKey(); });
  beforeEach(async () => {
    token = 't1'; asked = []; cutAfter = Infinity; events = []; playback = null;
    vi.spyOn(console, 'error').mockImplementation(() => {});
    server = http.createServer((req, res) => {
      asked.push(req.headers.range ?? '');
      if (req.headers.authorization !== `Bearer ${token}`) { res.writeHead(401); res.end(); return; }
      const m = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range!)!, from = Number(m[1]), to = m[2] ? Number(m[2]) + 1 : file.length;
      // As the real server does: the whole of a file is not a range.
      if (from === 0 && to === file.length) res.writeHead(200, { 'Content-Length': to }); else res.writeHead(206, { 'Content-Range': `bytes ${from}-${to - 1}/${file.length}`, 'Content-Length': to - from });
      if (cutAfter < to - from) { res.write(file.subarray(from, from + cutAfter)); cutAfter = Infinity; setTimeout(() => res.destroy(), 20); } else res.end(file.subarray(from, to));
    });
    await new Promise<void>((r) => { server.listen(0, '127.0.0.1', r); });
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/f`;
  });
  afterEach(() => { playback?.close(); server.closeAllConnections(); server.close(); vi.restoreAllMocks(); });

  /** Opens it, and answers the address, or why not. */
  const play = async (sealed: Uint8Array, more: Partial<PlayRequest> = {}): Promise<string> => {
    file = Buffer.from(sealed);
    playback = new Playback({ url, token: 't1', key: Buffer.from(dek).toString('base64'), ...more }, (e) => { events.push(e); if ('unauthorized' in e) playback!.authorize(token); });
    await playback.open();
    const last = events.at(-1)!;
    return 'ready' in last ? last.ready : 'failed' in last ? last.failed : '?';
  };
  const read = async (at: string, range?: string) => {
    const r = await fetch(at, { headers: range ? { Range: range } : {} });
    return { status: r.status, range: r.headers.get('content-range'), bytes: Buffer.from(await r.arrayBuffer()) };
  };
  const parts = async (at: string, of = plain) => {
    expect((await read(at)).bytes.equals(of)).toBe(true);
    for (const [from, to] of [[0, 1], [5, 100], [MIB - 3, MIB + 3], [2 * MIB + 17, of.length]]) {
      const got = await read(at, `bytes=${from}-${to === of.length ? '' : to - 1}`);
      expect([got.status, got.range, got.bytes.equals(of.subarray(from, to))]).toEqual([206, `bytes ${from}-${to - 1}/${of.length}`, true]);
    }
    expect((await read(at, 'bytes=-10')).bytes.equals(of.subarray(-10))).toBe(true);
    expect((await read(at, `bytes=${of.length}-`)).status).toBe(416);
  };

  it('streams a seekable one from any place, without fetching the rest', async () => {
    const at = await play(encryptFileNeb1(plain, dek, 65_536, 2));
    asked = [];
    expect((await read(at, `bytes=${3 * MIB}-${3 * MIB + 9}`)).bytes.equals(plain.subarray(3 * MIB, 3 * MIB + 10))).toBe(true);
    expect(asked).toEqual([`bytes=${44 + 48 * (65_536 + 16)}-`]);
    await parts(at);
  });

  it('fetches older ones whole, saying how far it is, and then needs the server no more', async () => {
    for (const seal of [encryptFile, (p: Uint8Array, k: Uint8Array) => encryptFileNeb1(p, k, 65_536)]) {
      events = [];
      const at = await play(seal(plain, dek));
      expect(events.some((e) => 'progress' in e && e.progress > 0 && e.progress <= 1)).toBe(true);
      asked = [];
      await parts(at);
      expect(asked).toEqual([]);
      playback!.close();
    }
  });

  it('plays one from before encryption', async () => { await parts(await play(plain, { key: null })); });

  it('plays the clip inside a photo, and says when there is none', async () => {
    const clip = Buffer.concat([Buffer.from([0, 0, 0, 24]), Buffer.from('ftypmp42'), plain]), photo = Buffer.concat([Buffer.from([0xff, 0xd8]), plain.subarray(0, 5000), Buffer.from('ftyp'), plain.subarray(0, 99)]);
    await parts(await play(encryptFile(Buffer.concat([photo, clip]), dek), { inside: true }), clip);
    playback!.close();
    expect(await play(encryptFile(plain, dek), { inside: true })).toBe('still');
  });

  it('gets a new token when its own runs out', async () => {
    const at = await play(encryptFileNeb1(plain, dek, 65_536, 2));
    token = 't2';
    expect((await read(at, 'bytes=200000-200009')).bytes.equals(plain.subarray(200_000, 200_010))).toBe(true);
    expect(events.filter((e) => 'unauthorized' in e).length).toBe(1);
  });

  it('goes on when the connection breaks part-way', async () => {
    const at = await play(encryptFileNeb1(plain, dek, 65_536, 2));
    cutAfter = 200_000;
    expect((await read(at)).bytes.equals(plain)).toBe(true);
  });

  it('refuses a damaged one, and says when the server can’t be reached', async () => {
    const bad = encryptFile(plain, dek);
    bad[MIB] ^= 1;
    expect(await play(bad)).toBe('damaged');
    server.closeAllConnections();
    await new Promise((r) => { server.close(r); });
    expect(await play(bad)).toBe('network');
  });

  it('serves nobody without the address, and nothing once it is closed', async () => {
    const at = await play(encryptFile(plain, dek));
    expect((await read(at.replace(/\w{4}$/, 'xxxx'))).status).toBe(404);
    playback!.close();
    await expect(read(at)).rejects.toThrow();
  });
});
