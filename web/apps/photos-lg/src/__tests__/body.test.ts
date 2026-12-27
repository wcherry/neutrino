// @vitest-environment node
import { beforeAll, describe, expect, it } from 'vitest';
import { decryptFile, encryptFile, encryptFileNeb1, generateFileKey, initSodium } from '@neutrino/e2e-crypto';
import { sodium } from '../../../../packages/e2e-crypto/src/sodium';
import { Damaged, Taker, plaintext } from '../service/body';

const MIB = 1 << 20;
const filled = (n: number) => { const b = new Uint8Array(n); for (let i = 0, x = n + 1; i < n; i++) { x = (Math.imul(x, 1103515245) + 12345) | 0; b[i] = x >>> 16; } return b; };
/** As Photos on iPhone wrote it before NEB1: parts of 1 MiB with nothing to say so. */
function photosChunked(plain: Uint8Array, dek: Uint8Array): Uint8Array {
  const { state, header } = sodium.crypto_secretstream_xchacha20poly1305_init_push(dek), parts = [header], n = Math.max(1, Math.ceil(plain.length / MIB));
  for (let i = 0; i < n; i++) parts.push(sodium.crypto_secretstream_xchacha20poly1305_push(state, plain.subarray(i * MIB, (i + 1) * MIB), null, i === n - 1 ? 3 : 0));
  return new Uint8Array(Buffer.concat(parts));
}
/** Opened from pieces of `size`, as a network might bring it. */
async function open(sealed: Uint8Array, dek: Uint8Array, size = 65_521, total = sealed.length): Promise<Uint8Array> {
  async function* arriving() { for (let i = 0; i < sealed.length; i += size) yield sealed.subarray(i, i + size); }
  const parts: Buffer[] = [];
  for await (const p of plaintext(new Taker(arriving()), total, dek)) parts.push(Buffer.from(p));
  return new Uint8Array(Buffer.concat(parts));
}
const same = (a: Uint8Array, b: Uint8Array) => Buffer.compare(a, b) === 0;

describe('opening a file as it arrives', () => {
  let dek: Uint8Array;
  beforeAll(async () => { await initSodium(); dek = generateFileKey(); });
  const shapes = { 'in one message': encryptFile, 'in parts': (p: Uint8Array, k: Uint8Array) => encryptFileNeb1(p, k, 65_536), seekable: (p: Uint8Array, k: Uint8Array) => encryptFileNeb1(p, k, 65_536, 2), 'in unmarked parts': photosChunked };

  for (const [name, seal] of Object.entries(shapes)) {
    it(`reads one ${name}, of any length and however it is cut`, async () => {
      for (const n of [0, 1, 15, 16, 17, 24, 31, 65_536, 65_537, MIB - 1, MIB, MIB + 1, 2 * MIB, 2 * MIB + 77_777]) {
        const plain = filled(n), sealed = seal(plain, dek);
        expect([n, same(await open(sealed, dek), plain)]).toEqual([n, true]);
        expect(same(decryptFile(sealed, dek), plain)).toBe(true);
      }
      const plain = filled(3000), sealed = seal(plain, dek);
      for (const size of [1, 7, 16, 1000]) expect(same(await open(sealed, dek, size), plain)).toBe(true);
    });

    it(`refuses one ${name} that was changed, cut short or is under another key`, async () => {
      const sealed = seal(filled(2 * MIB + 5000), dek);
      for (const at of [30, 50, 5000, MIB + 40, sealed.length - 20, sealed.length - 1]) {
        const bad = sealed.slice();
        bad[at] ^= 1;
        await expect(open(bad, dek)).rejects.toThrow(Damaged);
      }
      await expect(open(sealed, generateFileKey())).rejects.toThrow(Damaged);
      for (const n of [0, 10, 44, sealed.length - 1, 24 + 2 * (MIB + 17)]) await expect(open(sealed.slice(0, n), dek)).rejects.toThrow(Damaged);
      // Cut short on its way is not damage: it can be asked for again.
      await expect(open(sealed.slice(0, -500), dek, 65_521, sealed.length)).rejects.toThrow(/ended early/);
    });
  }

  it('agrees with the page about a file cut right after its first unmarked part, which looks like a whole one', async () => {
    const plain = filled(2 * MIB), cut = photosChunked(plain, dek).slice(0, 24 + MIB + 17);
    expect(same(decryptFile(cut, dek), plain.subarray(0, MIB))).toBe(true);
    expect(same(await open(cut, dek), plain.subarray(0, MIB))).toBe(true);
  });

  it('follows a change of key inside the stream', async () => {
    const { state, header } = sodium.crypto_secretstream_xchacha20poly1305_init_push(dek), a = filled(MIB), b = filled(99);
    const sealed = Buffer.concat([header, sodium.crypto_secretstream_xchacha20poly1305_push(state, a, null, 2), sodium.crypto_secretstream_xchacha20poly1305_push(state, b, null, 3)]);
    expect(same(await open(new Uint8Array(sealed), dek), Buffer.concat([a, b]))).toBe(true);
  });
});
