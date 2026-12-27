// Opens an encrypted file as it arrives, in any of the shapes the platform has written
// (agent_docs/chunked-file-encryption.md), with Node's own ciphers: the page's libsodium needs a file whole
// in memory, and a video can be larger than this TV's. Tested against that package's own files.
import crypto from 'node:crypto';
import {
  ABYTES, ChunkedHeaderError, NEB1_ALG_SEEKABLE, NEB1_HEADER_BYTES, NEB1_PREFIX_BYTES, PHOTOS_CHUNK_SIZE, hasNeb1Magic, neb1ChunkRange, parseNeb1Header, seekableAd, seekableNonce, type Neb1Layout,
} from '@neutrino/e2e-crypto/neb1';
import { Poly1305 } from './poly1305';

/** The key doesn't open it, or it was changed or cut short. */
export class Damaged extends Error {}

const STREAM_HEADER = 24, REKEY = 2, FINAL = 3;
const NONE = new Uint8Array();

export function hchacha20(key: Uint8Array, nonce: Uint8Array): Buffer {
  const x = new Int32Array(16), k = Buffer.from(key), n = Buffer.from(nonce);
  x.set([0x61707865, 0x3320646e, 0x79622d32, 0x6b206574]);
  for (let i = 0; i < 8; i++) x[4 + i] = k.readInt32LE(i * 4);
  for (let i = 0; i < 4; i++) x[12 + i] = n.readInt32LE(i * 4);
  const turn = (v: number, by: number) => v << by | v >>> 32 - by;
  const quarter = (a: number, b: number, c: number, d: number) => {
    x[a] += x[b]; x[d] = turn(x[d] ^ x[a], 16); x[c] += x[d]; x[b] = turn(x[b] ^ x[c], 12);
    x[a] += x[b]; x[d] = turn(x[d] ^ x[a], 8); x[c] += x[d]; x[b] = turn(x[b] ^ x[c], 7);
  };
  for (let i = 0; i < 10; i++) {
    quarter(0, 4, 8, 12); quarter(1, 5, 9, 13); quarter(2, 6, 10, 14); quarter(3, 7, 11, 15);
    quarter(0, 5, 10, 15); quarter(1, 6, 11, 12); quarter(2, 7, 8, 13); quarter(3, 4, 9, 14);
  }
  const out = Buffer.alloc(32);
  [0, 1, 2, 3, 12, 13, 14, 15].forEach((from, i) => out.writeInt32LE(x[from], i * 4));
  return out;
}

/** One part of a seekable file, by itself. */
export function openChunk(header: Uint8Array, layout: Neb1Layout, index: number, sealed: Uint8Array, dek: Uint8Array): Buffer {
  const nonce = seekableNonce(header.subarray(NEB1_PREFIX_BYTES, NEB1_HEADER_BYTES), index), end = sealed.length - layout.tagBytes;
  const cipher = crypto.createDecipheriv('chacha20-poly1305', hchacha20(dek, nonce.subarray(0, 16)), Buffer.concat([Buffer.alloc(4), nonce.subarray(16)]), { authTagLength: 16 });
  try {
    cipher.setAuthTag(sealed.subarray(end));
    cipher.setAAD(seekableAd(header.subarray(0, NEB1_PREFIX_BYTES), index === layout.chunkCount - 1), { plaintextLength: end });
    return Buffer.concat([cipher.update(sealed.subarray(0, end)), cipher.final()]);
  } catch { throw new Damaged('A part of this file doesn’t open.'); }
}

/** libsodium's secretstream, read: messages in order, each taken in pieces. */
class SecretStream {
  private key: Buffer;
  /** Counter, then the part that every message changes. */
  private readonly nonce = Buffer.alloc(12);
  constructor(header: Uint8Array, dek: Uint8Array) {
    this.key = hchacha20(dek, header.subarray(0, 16));
    this.nonce.writeUInt32LE(1);
    this.nonce.set(header.subarray(16, 24), 4);
  }

  private cipher(block: number) {
    const iv = Buffer.alloc(16);
    iv.writeUInt32LE(block);
    iv.set(this.nonce, 4);
    return crypto.createCipheriv('chacha20', this.key, iv);
  }

  /** `length` is the message's own, without its 17 bytes. What `update` answers counts for nothing until `end` has passed. */
  message(sealedTag: number, ad: Uint8Array, length: number) {
    const cipher = this.cipher(0), mac = new Poly1305(cipher.update(Buffer.alloc(64)).subarray(0, 32) as Buffer);
    const block = Buffer.alloc(64);
    block[0] = sealedTag;
    const opened = cipher.update(block), tag = opened[0];
    opened[0] = sealedTag;
    mac.update(Buffer.concat([ad, Buffer.alloc(-ad.length & 15), opened]));
    return {
      update: (part: Uint8Array): Buffer => { mac.update(part); return cipher.update(part); },
      end: (expected: Uint8Array): number => {
        const last = Buffer.alloc((length & 15) + 16);
        // libsodium pads by this, not to a whole block; the lengths after it are at the same odd place.
        last.writeBigUInt64LE(BigInt(ad.length), length & 15);
        last.writeBigUInt64LE(BigInt(64 + length), (length & 15) + 8);
        const made = mac.finish(last);
        if (!crypto.timingSafeEqual(made, expected)) throw new Damaged('This file doesn’t open.');
        for (let i = 0; i < 8; i++) this.nonce[4 + i] ^= made[i];
        this.nonce.writeUInt32LE((this.nonce.readUInt32LE() + 1) >>> 0);
        if (tag & REKEY || this.nonce.readUInt32LE() === 0) {
          const next = this.cipher(0).update(Buffer.concat([this.key, this.nonce.subarray(4)]));
          this.key = Buffer.from(next.subarray(0, 32));
          this.nonce.writeUInt32LE(1);
          this.nonce.set(next.subarray(32, 40), 4);
        }
        return tag;
      },
    };
  }
}

/** Exact amounts out of whatever sizes arrive. */
export class Taker {
  private held: Uint8Array = NONE;
  private readonly parts: AsyncIterator<Uint8Array>;
  constructor(parts: AsyncIterable<Uint8Array>) { this.parts = parts[Symbol.asyncIterator](); }

  /** At least one byte, and at most `most`. */
  async some(most: number): Promise<Uint8Array> {
    while (!this.held.length) {
      const { done, value } = await this.parts.next();
      if (done) throw new Error('It ended early.');
      this.held = value;
    }
    const part = this.held.subarray(0, most);
    this.held = this.held.subarray(part.length);
    return part;
  }

  async take(n: number): Promise<Buffer> {
    const out = Buffer.allocUnsafe(n);
    for (let at = 0; at < n;) { const part = await this.some(n - at); out.set(part, at); at += part.length; }
    return out;
  }

  putBack(bytes: Uint8Array): void { this.held = Buffer.concat([bytes, this.held]); }
  async close(): Promise<void> { await this.parts.return?.(); }
}

function layoutOf(head: Uint8Array, total: number): Neb1Layout | null {
  if (!hasNeb1Magic(head)) return null;
  try { return parseNeb1Header(head, total); } catch (e) { if (e instanceof ChunkedHeaderError) return null; throw e; }
}

/** The layout, when it is one that can be read from any place. */
export function seekable(head: Uint8Array, total: number): Neb1Layout | null {
  const layout = layoutOf(head, total);
  return layout?.alg === NEB1_ALG_SEEKABLE ? layout : null;
}

/**
 * What the file of `total` bytes holds, in order. Nothing of it may be used before the end is reached:
 * the oldest shape can only be checked there.
 */
export async function* plaintext(input: Taker, total: number, dek: Uint8Array): AsyncGenerator<Buffer> {
  if (total < STREAM_HEADER + ABYTES) throw new Damaged('Too short.');
  const head = await input.take(Math.min(total, NEB1_HEADER_BYTES)), layout = layoutOf(head, total);
  if (layout?.alg === NEB1_ALG_SEEKABLE) {
    for (let i = 0; i < layout.chunkCount; i++) yield openChunk(head, layout, i, await input.take(neb1ChunkRange(layout, i).length), dek);
    return;
  }
  let stream: SecretStream, ad: Uint8Array = NONE, chunk: number, left: number, single = false;
  if (layout) {
    stream = new SecretStream(head.subarray(NEB1_PREFIX_BYTES), dek);
    ad = head.subarray(0, NEB1_PREFIX_BYTES);
    chunk = layout.chunkSize;
    left = layout.plaintextLength;
  } else {
    const header = head.subarray(0, STREAM_HEADER), sealed = PHOTOS_CHUNK_SIZE + ABYTES, body = total - STREAM_HEADER;
    input.putBack(head.subarray(STREAM_HEADER));
    let photos = false;
    if (body > sealed) {
      // One message, or parts of 1 MiB as Photos on iPhone once wrote: nothing says which, but the first part does.
      const first = await input.take(sealed), trial = new SecretStream(header, dek).message(first[0], NONE, PHOTOS_CHUNK_SIZE);
      trial.update(first.subarray(1, -16));
      try { trial.end(first.subarray(-16)); photos = true; } catch { /* one message */ }
      input.putBack(first);
    }
    stream = new SecretStream(header, dek);
    chunk = photos ? PHOTOS_CHUNK_SIZE : body;
    single = !photos;
    left = body - ABYTES * (photos ? Math.ceil(body / sealed) : 1);
    if (left < 0) throw new Damaged('Cut short.');
  }
  do {
    const length = Math.min(chunk, left), message = stream.message((await input.take(1))[0], ad, length);
    for (let at = 0; at < length;) { const part = await input.some(Math.min(length - at, 1 << 20)); at += part.length; yield message.update(part); }
    const tag = message.end(await input.take(16));
    left -= length;
    // The last says so, or it was cut short. A file in one message is as it always was: its tag was never looked at.
    if (!single && (tag === FINAL) !== (left === 0)) throw new Damaged('Cut short.');
  } while (left > 0);
}
