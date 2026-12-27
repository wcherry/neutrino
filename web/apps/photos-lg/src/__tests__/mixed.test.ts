// @vitest-environment node
import { describe, expect, it, vi } from 'vitest';
import { bytes, mixed } from '../service/mixed';
import type { Source } from '../service/video';

const box = (type: string, ...parts: Buffer[]) => { const body = Buffer.concat(parts), head = Buffer.alloc(8); head.writeUInt32BE(body.length + 8); head.write(type, 4, 'latin1'); return Buffer.concat([head, body]); };
const words = (...n: number[]) => { const b = Buffer.alloc(n.length * 4); n.forEach((x, i) => b.writeUInt32BE(x, i * 4)); return b; };
const longs = (...n: number[]) => { const b = Buffer.alloc(n.length * 8); n.forEach((x, i) => b.writeBigUInt64BE(BigInt(x), i * 8)); return b; };
const from = (b: Buffer): Source => ({ length: b.length, async* read(a, z) { for (; a < z; a += 7) yield b.subarray(a, Math.min(z, a + 7)); }, close() {} });

/** Two samples a chunk, one second each; every chunk is its name eight times over. */
const track = (kind: string, offsets: number[], wide: boolean) => box('trak', box('mdia', box('mdhd', words(0, 0, 0, 600, 0)), box('hdlr', words(0, 0), Buffer.from(kind)), box('minf', box('stbl',
  box('stts', words(0, 1, offsets.length * 2, 300)), box('stsc', words(0, 1, 1, 2, 1)), wide ? box('co64', words(0, offsets.length), longs(...offsets)) : box('stco', words(0, offsets.length, ...offsets))))));
function movie(order: string, { indexFirst = false, wide = false } = {}): Buffer {
  const index = (start: number) => { const of = (names: string) => [...names].map((n) => start + 8 + order.indexOf(n) * 8); return box('moov', box('mvhd', words(0)), track('vide', of('ABC'), wide), track('soun', of('abc'), wide)); };
  const data = box('mdat', Buffer.from([...order].map((c) => c.repeat(8)).join(''))), head = box('wide');
  return indexFirst ? Buffer.concat([head, index(8 + index(0).length), data]) : Buffer.concat([head, data, index(8)]);
}

describe('mixing a video’s picture and sound', () => {
  vi.spyOn(console, 'info').mockImplementation(() => {});
  it.each([{}, { indexFirst: true }, { wide: true }, { indexFirst: true, wide: true }])('puts them in the order of time, and the index with them %j', async (how) => {
    for (const apart of ['ABCabc', 'abcABC']) {
      const source = await mixed(from(movie(apart, how))), all = await bytes(source, 0, source.length);
      expect(all.equals(movie('aAbBcC', how))).toBe(true);
      for (let a = 0; a < all.length; a += 11) for (const n of [1, 9, 200]) expect((await bytes(source, a, Math.min(all.length, a + n))).equals(all.subarray(a, a + n))).toBe(true);
    }
  });
  it('leaves alone what is mixed already, and what it can’t follow', async () => {
    const cut = movie('ABCabc'), odd = movie('ABCabc');
    odd.writeUInt32BE(7, odd.indexOf('stco') + 12);
    for (const b of [movie('AaBbCc'), cut.subarray(0, cut.length - 30), odd, Buffer.from('not a video at all'), Buffer.alloc(0)]) { const s = from(b); expect(await mixed(s)).toBe(s); }
  });
});
