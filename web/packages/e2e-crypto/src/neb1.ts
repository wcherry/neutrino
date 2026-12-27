// The layout of a chunked file body (agent_docs/chunked-file-encryption.md), without the cipher, so that it
// can be read where libsodium isn't: the LG TV's background service decrypts with Node's own.

/** `NEB1`: "Neutrino Encrypted Blob, format 1". */
export const NEB1_MAGIC = new Uint8Array([0x4e, 0x45, 0x42, 0x31]);
export const NEB1_DEFAULT_CHUNK_SIZE = 1 << 20;
export const NEB1_MIN_CHUNK_SIZE = 4096;
export const NEB1_MAX_CHUNK_SIZE = 16 * 1024 * 1024;
/** The chunk size Neutrino Photos iOS writes (`MediaCrypto.defaultChunkSize`). */
export const PHOTOS_CHUNK_SIZE = 1 << 20;

export const NEB1_PREFIX_BYTES = 20;
export const NEB1_HEADER_BYTES = 44;
export const ABYTES = 17;

/** `alg 0x01`: chunks of one secretstream. Sequential — chunk k needs chunks 0..k-1 first. */
export const NEB1_ALG_SEQUENTIAL = 0x01;
/**
 * `alg 0x02`: every chunk an independent XChaCha20-Poly1305-IETF message (§3.7). Seekable — chunk k
 * decrypts from the header and its own bytes. Written for video and audio, whose players seek.
 */
export const NEB1_ALG_SEEKABLE = 0x02;
export type Neb1Alg = typeof NEB1_ALG_SEQUENTIAL | typeof NEB1_ALG_SEEKABLE;
/** Tag bytes per chunk: secretstream's 17 (tag byte + MAC) for alg 1, the AEAD's 16 for alg 2. */
const SEEKABLE_ABYTES = 16;
export const tagBytesFor = (alg: Neb1Alg) => (alg === NEB1_ALG_SEEKABLE ? SEEKABLE_ABYTES : ABYTES);

/**
 * The NEB1 `alg` a writer uses for a body of this MIME type: seekable for video and audio, which a
 * player scrubs through, sequential for everything else (§4.3).
 */
export function neb1AlgForMimeType(mimeType: string | null | undefined): Neb1Alg {
  const type = (mimeType ?? '').trim().toLowerCase();
  return type.startsWith('video/') || type.startsWith('audio/') ? NEB1_ALG_SEEKABLE : NEB1_ALG_SEQUENTIAL;
}

/** A NEB1 header that is malformed. Structural, so the dispatch may try another shape. */
export class ChunkedHeaderError extends Error {
  constructor(public readonly field: string) {
    super(`Not a valid NEB1 header (${field})`);
    this.name = 'ChunkedHeaderError';
  }
}

export function hasNeb1Magic(bytes: Uint8Array): boolean {
  return bytes.length >= 4 && NEB1_MAGIC.every((b, i) => bytes[i] === b);
}

/** Chunk i's nonce under `alg 0x02`: the header's 24 random bytes with be64(i) XORed into the last 8. */
export function seekableNonce(nonceBase: Uint8Array, index: number): Uint8Array {
  // Not `slice`: on a Node Buffer that shares memory, and would change the file's header.
  const nonce = new Uint8Array(24);
  nonce.set(nonceBase.subarray(0, 24));
  let i = BigInt(index);
  for (let b = 23; b >= 16; b--) {
    nonce[b] ^= Number(i & 0xffn);
    i >>= 8n;
  }
  return nonce;
}

/** Chunk AD under `alg 0x02`: the 20-byte prefix, then 0x01 on the last chunk and 0x00 elsewhere. */
export function seekableAd(prefix: Uint8Array, isFinal: boolean): Uint8Array {
  const ad = new Uint8Array(NEB1_PREFIX_BYTES + 1);
  ad.set(prefix, 0);
  ad[NEB1_PREFIX_BYTES] = isFinal ? 0x01 : 0x00;
  return ad;
}

/** A NEB1 header, parsed and checked (§4.2 steps 1–8), with the chunk arithmetic it implies. */
export interface Neb1Layout {
  alg: Neb1Alg;
  chunkSize: number;
  plaintextLength: number;
  chunkCount: number;
  /** Tag bytes per chunk: 17 for alg 1, 16 for alg 2. */
  tagBytes: number;
  /** Total blob length the header implies; a blob of any other length is not this one. */
  ciphertextLength: number;
}

/**
 * Parse and check the 44-byte header. `blobLength` is the whole blob's length, which must agree
 * with the header's arithmetic — a seeking reader passes the size the server reports.
 */
export function parseNeb1Header(header: Uint8Array, blobLength: number): Neb1Layout {
  if (header.length < NEB1_HEADER_BYTES || blobLength < NEB1_HEADER_BYTES) throw new ChunkedHeaderError('length');
  if (!hasNeb1Magic(header)) throw new ChunkedHeaderError('magic');
  if (header[4] !== 0x01) throw new ChunkedHeaderError('version');
  const alg = header[5];
  if (alg !== NEB1_ALG_SEQUENTIAL && alg !== NEB1_ALG_SEEKABLE) throw new ChunkedHeaderError('alg');
  const view = new DataView(header.buffer, header.byteOffset, header.byteLength);
  if (view.getUint16(6) !== 0) throw new ChunkedHeaderError('reserved');
  const C = view.getUint32(8);
  if (C < NEB1_MIN_CHUNK_SIZE || C > NEB1_MAX_CHUNK_SIZE) throw new ChunkedHeaderError('chunkSize');
  const big = view.getBigUint64(12);
  if (big > BigInt(Number.MAX_SAFE_INTEGER)) throw new ChunkedHeaderError('length');
  const P = Number(big);
  const n = Math.max(1, Math.ceil(P / C));
  const tagBytes = tagBytesFor(alg);
  const ciphertextLength = NEB1_HEADER_BYTES + P + tagBytes * n;
  if (blobLength !== ciphertextLength) throw new ChunkedHeaderError('length');
  return { alg, chunkSize: C, plaintextLength: P, chunkCount: n, tagBytes, ciphertextLength };
}

/** Where chunk `index` sits in the blob: `44 + index·(C + tagBytes)`, and how long it is. */
export function neb1ChunkRange(layout: Neb1Layout, index: number): { offset: number; length: number } {
  if (!Number.isInteger(index) || index < 0 || index >= layout.chunkCount) throw new RangeError('chunk index');
  const plain = Math.min(layout.chunkSize, layout.plaintextLength - index * layout.chunkSize);
  return { offset: NEB1_HEADER_BYTES + index * (layout.chunkSize + layout.tagBytes), length: plain + layout.tagBytes };
}
