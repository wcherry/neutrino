/**
 * Poly1305 over a message that arrives in pieces, which Node has no call for. Checked against libsodium
 * in the tests. Numbers of 22 bits, so that every sum of products stays exact in a double.
 */
export class Poly1305 {
  private readonly r: number[];
  private readonly s: bigint;
  private readonly h = new Float64Array(6);
  private readonly rest = Buffer.alloc(16);
  private held = 0;

  constructor(key: Buffer) {
    const r = Buffer.from(key.subarray(0, 16));
    for (const i of [3, 7, 11, 15]) r[i] &= 15;
    for (const i of [4, 8, 12]) r[i] &= 252;
    this.r = limbs(r.readUInt32LE(0), r.readUInt32LE(4), r.readUInt32LE(8), r.readUInt32LE(12));
    this.s = little(key.subarray(16, 32));
  }

  update(part: Uint8Array): void {
    let at = 0;
    if (this.held) {
      at = Math.min(16 - this.held, part.length);
      this.rest.set(part.subarray(0, at), this.held);
      this.held += at;
      if (this.held < 16) return;
      this.blocks(this.rest, 0, 16);
      this.held = 0;
    }
    const whole = at + ((part.length - at) & ~15);
    if (whole > at) this.blocks(part, at, whole);
    this.rest.set(part.subarray(whole));
    this.held = part.length - whole;
  }

  finish(last: Uint8Array): Buffer {
    this.update(last);
    if (this.held) {
      // A part of a block is marked where it ends, in place of the bit above a whole one.
      this.rest.fill(0, this.held);
      this.rest[this.held] = 1;
      this.blocks(this.rest, 0, 16, 0);
    }
    let h = 0n;
    for (let i = 5; i >= 0; i--) h = (h << 22n) + BigInt(this.h[i]);
    h = (h % ((1n << 130n) - 5n) + this.s) & ((1n << 128n) - 1n);
    const out = Buffer.alloc(16);
    for (let i = 0; i < 16; i++) { out[i] = Number(h & 255n); h >>= 8n; }
    return out;
  }

  private blocks(b: Uint8Array, from: number, to: number, high = 0x40000): void {
    const [r0, r1, r2, r3, r4, r5] = this.r, s1 = 20 * r1, s2 = 20 * r2, s3 = 20 * r3, s4 = 20 * r4, s5 = 20 * r5;
    const M = 0x400000, D = 1 / M;
    let [h0, h1, h2, h3, h4, h5] = this.h;
    for (let i = from; i < to; i += 16) {
      const t0 = b[i] | b[i + 1] << 8 | b[i + 2] << 16 | b[i + 3] << 24, t1 = b[i + 4] | b[i + 5] << 8 | b[i + 6] << 16 | b[i + 7] << 24;
      const t2 = b[i + 8] | b[i + 9] << 8 | b[i + 10] << 16 | b[i + 11] << 24, t3 = b[i + 12] | b[i + 13] << 8 | b[i + 14] << 16 | b[i + 15] << 24;
      h0 += t0 & 0x3fffff;
      h1 += t0 >>> 22 | (t1 & 0xfff) << 10;
      h2 += t1 >>> 12 | (t2 & 3) << 20;
      h3 += t2 >>> 2 & 0x3fffff;
      h4 += t2 >>> 24 | (t3 & 0x3fff) << 8;
      h5 += t3 >>> 14 | high;
      let d0 = h0 * r0 + h1 * s5 + h2 * s4 + h3 * s3 + h4 * s2 + h5 * s1, d1 = h0 * r1 + h1 * r0 + h2 * s5 + h3 * s4 + h4 * s3 + h5 * s2;
      let d2 = h0 * r2 + h1 * r1 + h2 * r0 + h3 * s5 + h4 * s4 + h5 * s3, d3 = h0 * r3 + h1 * r2 + h2 * r1 + h3 * r0 + h4 * s5 + h5 * s4;
      let d4 = h0 * r4 + h1 * r3 + h2 * r2 + h3 * r1 + h4 * r0 + h5 * s5, d5 = h0 * r5 + h1 * r4 + h2 * r3 + h3 * r2 + h4 * r1 + h5 * r0;
      let c = Math.floor(d0 * D); d0 -= c * M; d1 += c;
      c = Math.floor(d1 * D); d1 -= c * M; d2 += c;
      c = Math.floor(d2 * D); d2 -= c * M; d3 += c;
      c = Math.floor(d3 * D); d3 -= c * M; d4 += c;
      c = Math.floor(d4 * D); d4 -= c * M; d5 += c;
      c = Math.floor(d5 * D); d5 -= c * M; d0 += c * 20;
      c = Math.floor(d0 * D); d0 -= c * M; d1 += c;
      h0 = d0; h1 = d1; h2 = d2; h3 = d3; h4 = d4; h5 = d5;
    }
    this.h.set([h0, h1, h2, h3, h4, h5]);
  }
}

const limbs = (t0: number, t1: number, t2: number, t3: number) =>
  [t0 & 0x3fffff, t0 >>> 22 | (t1 & 0xfff) << 10, t1 >>> 12 | (t2 & 3) << 20, t2 >>> 2 & 0x3fffff, t2 >>> 24 | (t3 & 0x3fff) << 8, t3 >>> 14];
const little = (b: Uint8Array) => b.reduceRight((n, v) => (n << 8n) + BigInt(v), 0n);
