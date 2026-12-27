// Plays an encrypted video: the TV's player asks an address on this TV for whatever part it wants, and gets
// it decrypted. A seekable video is fetched as it plays. An older one can only be read from its start and
// checked at its end, so it is fetched whole first, into a file under a key that is never written down.
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { NEB1_HEADER_BYTES, type Neb1Layout } from '@neutrino/e2e-crypto/neb1';
import { mixed } from './mixed';
import { Damaged, Taker, openChunk, plaintext, seekable } from './body';

export interface PlayRequest {
  /** The file on the server, and what opens it: null for one from before encryption. */
  url: string; token: string; key: string | null;
  /** The file is a photo with its clip at the end, as Google's cameras make them. */
  inside?: boolean;
}
export type Failure = 'network' | 'damaged' | 'space' | 'still';
export type PlayEvent = { ready: string } | { progress: number } | { failed: Failure } | { unauthorized: true };

const SILENCE_MILLIS = 15_000, TOKEN_MILLIS = 20_000, PROGRESS_MILLIS = 250, KEPT_CHUNKS = 4, RETRIES = 2, SPARE_BYTES = 100e6;
/** Where a clip inside a photo can begin, from the end: they last three seconds. */
const CLIP_BYTES = 64 * 1024 * 1024;

class Offline extends Error {}
class NoRoom extends Error {}
class NoClip extends Error {}

/** Decrypted bytes, from any place. */
export interface Source { readonly length: number; read(from: number, to: number): AsyncGenerator<Uint8Array>; close(): void }

/** Reads a file on the server, with whatever token is current. */
class Remote {
  private asking: { wait: Promise<void>; done: () => void } | null = null;
  private readonly requests = new Set<http.ClientRequest>();
  private closed = false;
  constructor(private readonly url: string, private token: string, private readonly unauthorized: () => void) {}

  authorize(token: string): void { this.token = token; this.asking?.done(); this.asking = null; }
  close(): void { this.closed = true; this.asking?.done(); for (const r of this.requests) r.destroy(); }

  private newToken(): Promise<void> {
    const { asking } = this;
    if (asking) return asking.wait;
    let done = () => {};
    const wait = new Promise<void>((resolve) => { const late = setTimeout(resolve, TOKEN_MILLIS); done = () => { clearTimeout(late); resolve(); }; });
    this.asking = { wait, done };
    this.unauthorized();
    return wait;
  }

  /** From `from` up to `to`, or the end; and how long the whole is. */
  async get(from: number, to?: number): Promise<{ total: number; body: AsyncGenerator<Uint8Array> }> {
    let answer = await this.request(from, to);
    if (answer.statusCode === 401) { answer.destroy(); await this.newToken(); answer = await this.request(from, to); }
    // Asked for all of it, the server may leave out that it is a range.
    if (answer.statusCode === 200 && from === 0 && to === undefined && answer.headers['content-length']) return { total: Number(answer.headers['content-length']), body: arriving(answer) };
    const range = /^bytes (\d+)-\d+\/(\d+)$/.exec(answer.headers['content-range'] ?? '');
    if (answer.statusCode !== 206 || !range || Number(range[1]) !== from) { answer.destroy(); throw new Offline(`The server answered ${answer.statusCode}.`); }
    return { total: Number(range[2]), body: arriving(answer) };
  }

  private request(from: number, to?: number): Promise<http.IncomingMessage> {
    return new Promise((resolve, reject) => {
      if (this.closed) return reject(new Offline('Stopped.'));
      const request = (this.url.startsWith('https:') ? https : http).get(this.url, { headers: { Authorization: `Bearer ${this.token}`, Range: `bytes=${from}-${to === undefined ? '' : to - 1}` } });
      this.requests.add(request);
      const late = setTimeout(() => request.destroy(new Error('The server is silent.')), SILENCE_MILLIS);
      request.on('response', (r) => { clearTimeout(late); resolve(r); });
      request.on('error', (e) => { clearTimeout(late); reject(new Offline(e.message)); });
      request.on('close', () => { clearTimeout(late); this.requests.delete(request); });
    });
  }
}

/** Gives up only while someone is waiting: a paused video reads nothing for as long as it likes. */
async function* arriving(answer: http.IncomingMessage): AsyncGenerator<Uint8Array> {
  const parts = answer[Symbol.asyncIterator]() as AsyncIterator<Uint8Array>;
  try {
    for (;;) {
      const late = setTimeout(() => answer.destroy(new Error('The server is silent.')), SILENCE_MILLIS);
      const next = await parts.next().catch((e) => { throw new Offline(String(e)); }).finally(() => clearTimeout(late));
      if (next.done) { if (!answer.complete) throw new Offline('It ended early.'); return; }
      yield next.value;
    }
  } finally { answer.destroy(); }
}

/** A seekable video, or one that was never encrypted. */
class Streamed implements Source {
  readonly length: number;
  private readonly recent = new Map<number, Uint8Array>();
  constructor(private readonly remote: Remote, total: number, private readonly sealed: { header: Uint8Array; layout: Neb1Layout; key: Uint8Array } | null) {
    this.length = sealed ? sealed.layout.plaintextLength : total;
  }

  async* read(from: number, to: number): AsyncGenerator<Uint8Array> {
    // The connection may have gone while the video was paused.
    for (let tries = 0; from < to;) {
      try {
        for await (const part of this.sealed ? this.chunks(from, to) : (await this.remote.get(from, to === this.length ? undefined : to)).body) { tries = 0; yield part; from += part.length; }
        return;
      } catch (e) {
        if (!(e instanceof Offline) || tries++ >= RETRIES) throw e;
        await new Promise((r) => { setTimeout(r, 500 * tries); });
      }
    }
  }

  private async* chunks(from: number, to: number): AsyncGenerator<Uint8Array> {
    const { header, layout, key } = this.sealed!, size = layout.chunkSize, step = size + layout.tagBytes;
    let input: Taker | null = null;
    try {
      while (from < to) {
        const index = Math.floor(from / size);
        let plain = this.recent.get(index);
        if (!plain) {
          input ??= new Taker((await this.remote.get(NEB1_HEADER_BYTES + index * step)).body);
          plain = openChunk(header, layout, index, await input.take(Math.min(size, layout.plaintextLength - index * size) + layout.tagBytes), key);
        } else if (input) { await input.close(); input = null; }
        // A player goes back and forth between a video's index and its start.
        this.recent.delete(index);
        this.recent.set(index, plain);
        if (this.recent.size > KEPT_CHUNKS) this.recent.delete(this.recent.keys().next().value!);
        const start = from - index * size, part = plain.subarray(start, start + to - from);
        yield part;
        from += part.length;
      }
    } finally { await input?.close(); }
  }

  close(): void { this.sealed?.key.fill(0); this.recent.clear(); }
}

/** A whole video on this TV, unreadable to anything else: its key is only here, and its name is already gone. */
class Stored implements Source {
  private constructor(private readonly file: number, private readonly key: Buffer, readonly length: number, private readonly start = 0) {}

  static async of(body: AsyncIterable<Uint8Array>, total: number): Promise<Stored> {
    const { file, folder } = await place(total);
    const key = crypto.randomBytes(32), cipher = crypto.createCipheriv('aes-256-ctr', key, Buffer.alloc(16));
    try {
      let at = 0;
      for await (const part of body) {
        const sealed = cipher.update(part);
        for (let done = 0; done < sealed.length;) done += await write(file, sealed, done, at + done);
        at += sealed.length;
      }
      return new Stored(file, key, at);
    } catch (e) {
      fs.closeSync(file);
      throw (e as NodeJS.ErrnoException).code === 'ENOSPC' ? new NoRoom(folder) : e;
    }
  }

  async* read(from: number, to: number): AsyncGenerator<Uint8Array> {
    from += this.start; to += this.start;
    const iv = Buffer.alloc(16);
    iv.writeBigUInt64BE(BigInt(Math.floor(from / 16)), 8);
    const opener = crypto.createDecipheriv('aes-256-ctr', this.key, iv);
    let skip = from % 16, at = from - skip;
    while (at < to) {
      const part = Buffer.allocUnsafe(Math.min(256 * 1024, to - at)), n = await new Promise<number>((resolve, reject) => { fs.read(this.file, part, 0, part.length, at, (e, got) => (e ? reject(e) : resolve(got))); });
      if (!n) throw new Error('The file is shorter than it was.');
      yield opener.update(part.subarray(0, n)).subarray(skip);
      skip = 0;
      at += n;
    }
  }

  /** The clip at the end of a photo: from the box that every such file begins with. */
  async clip(): Promise<Stored> {
    const from = Math.max(1, this.length - CLIP_BYTES), parts: Uint8Array[] = [];
    for await (const p of this.read(from, this.length)) parts.push(p);
    const tail = Buffer.concat(parts);
    for (let i = tail.indexOf('ftyp', 4, 'latin1'); i >= 0; i = tail.indexOf('ftyp', i + 1, 'latin1')) {
      const size = tail.readUInt32BE(i - 4);
      if (size >= 8 && size <= tail.length - i + 4) return new Stored(this.file, this.key, tail.length - i + 4, from + i - 4);
    }
    throw new NoClip();
  }

  close(): void { this.key.fill(0); fs.close(this.file, () => {}); }
}

const write = (file: number, bytes: Buffer, from: number, at: number) => new Promise<number>((resolve, reject) => { fs.write(file, bytes, from, bytes.length - from, at, (e, n) => (e ? reject(e) : resolve(n))); });

/** A new file where there is room for it. It has no name once it is open, so it is gone however this ends. */
async function place(size: number): Promise<{ file: number; folder: string }> {
  for (const folder of [__dirname, os.tmpdir()]) {
    try {
      const room = await fs.promises.statfs?.(folder);
      if (room && room.bavail * room.bsize < size + SPARE_BYTES) continue;
      const name = path.join(folder, `.${crypto.randomBytes(8).toString('hex')}`), file = fs.openSync(name, 'wx+', 0o600);
      fs.unlinkSync(name);
      return { file, folder };
    } catch { /* not here */ }
  }
  throw new NoRoom();
}

/** One video, from the page's asking until `close`. */
export class Playback {
  private readonly remote: Remote;
  private readonly path = `/${crypto.randomBytes(24).toString('hex')}`;
  private readonly server = http.createServer((req, res) => { void this.serve(req, res); });
  private source: Source | null = null;
  private closed = false;

  constructor(private readonly request: PlayRequest, private readonly tell: (e: PlayEvent) => void) {
    this.remote = new Remote(request.url, request.token, () => tell({ unauthorized: true }));
  }

  authorize(token: string): void { this.remote.authorize(token); }

  async open(): Promise<void> {
    try {
      const found = await this.find(), source = await mixed(found).catch((e) => { found.close(); throw e; });
      if (this.closed) return source.close();
      this.source = source;
      await new Promise<void>((resolve, reject) => { this.server.once('error', reject); this.server.listen(0, '127.0.0.1', resolve); });
      this.tell({ ready: `http://127.0.0.1:${(this.server.address() as AddressInfo).port}${this.path}` });
    } catch (e) { this.fail(e); }
  }

  private fail(e: unknown): void {
    if (this.closed) return;
    console.error('video', e);
    this.tell({ failed: e instanceof Damaged ? 'damaged' : e instanceof NoRoom ? 'space' : e instanceof NoClip ? 'still' : 'network' });
  }

  private async find(): Promise<Source> {
    const { key, inside } = this.request, dek = key === null ? null : new Uint8Array(Buffer.from(key, 'base64'));
    const { total, body } = await this.remote.get(0), input = new Taker(body);
    if (!dek && !inside) { await input.close(); return new Streamed(this.remote, total, null); }
    const header = new Uint8Array(await input.take(Math.min(total, NEB1_HEADER_BYTES))), layout = dek && seekable(header, total);
    if (dek && layout && !inside) { await input.close(); return new Streamed(this.remote, total, { header, layout, key: dek }); }
    input.putBack(header);
    let got = 0, told = 0;
    const { tell } = this, waited = { async* [Symbol.asyncIterator]() {
      while (got < total) {
        const part = await input.some(1 << 20);
        got += part.length;
        if (Date.now() - told > PROGRESS_MILLIS) { told = Date.now(); tell({ progress: got / total }); }
        yield part;
      }
    } };
    try {
      const whole = await Stored.of(dek ? plaintext(new Taker(waited), total, dek) : waited, total);
      return inside ? await whole.clip().catch((e) => { whole.close(); throw e; }) : whole;
    } finally { dek?.fill(0); await input.close(); }
  }

  /** Only this TV reaches it, and only with an address that was told to the page. */
  private async serve(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const { source } = this;
    if (!source || req.url !== this.path || (req.method !== 'GET' && req.method !== 'HEAD')) { res.writeHead(404); res.end(); return; }
    const { length } = source, asked = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range ?? '');
    let from = 0, to = length;
    if (asked && (asked[1] || asked[2])) {
      if (asked[1]) { from = Number(asked[1]); if (asked[2]) to = Math.min(length, Number(asked[2]) + 1); } else from = Math.max(0, length - Number(asked[2]));
      if (from >= to) { res.writeHead(416, { 'Content-Range': `bytes */${length}` }); res.end(); return; }
    }
    // The player goes by the bytes; it takes a MOV under this name too.
    res.writeHead(asked ? 206 : 200, { 'Content-Type': 'video/mp4', 'Accept-Ranges': 'bytes', 'Cache-Control': 'no-store', 'Content-Length': to - from, ...(asked ? { 'Content-Range': `bytes ${from}-${to - 1}/${length}` } : {}) });
    if (req.method === 'HEAD') { res.end(); return; }
    try {
      for await (const part of source.read(from, to)) {
        if (res.destroyed) return;
        if (!res.write(part)) await new Promise<void>((resolve) => { const go = () => { res.off('drain', go); res.off('close', go); resolve(); }; res.on('drain', go); res.on('close', go); });
        if (res.destroyed) return;
      }
      res.end();
    } catch (e) {
      // The player drops what it no longer wants, which is no failure.
      if (!res.destroyed) { res.destroy(); this.fail(e); }
    }
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.remote.close();
    this.server.close();
    this.server.closeAllConnections?.();
    this.source?.close();
  }
}
