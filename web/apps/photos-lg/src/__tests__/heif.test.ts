import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { readHeif } from '../heif';

// Made by macOS from drawn patterns, as an iPhone would: 1500x1000 in sRGB and 4032x3024 in Display P3, both to be turned right.
const file = (name: string) => new Uint8Array(readFileSync(join(__dirname, 'fixtures', name)));

describe('reading a HEIC', () => {
  it('finds its tiles, its colours and which way up it goes', () => {
    const { tiles, ...turned } = readHeif(file('turned.heic'));
    expect(turned).toEqual({ width: 1500, height: 1000, columns: 3, rows: 2, tileWidth: 512, tileHeight: 512, p3: false, turns: [{ rotate: 90 }] });
    expect(tiles.length).toBe(6);
    expect(readHeif(file('p3.heic'))).toMatchObject({ width: 4032, height: 3024, columns: 8, rows: 6, p3: true });
  });

  it('makes each tile a file that can be read by itself', () => {
    const whole = file('turned.heic'), sizes = new Set<number>();
    for (const tile of readHeif(whole).tiles) {
      const alone = readHeif(tile());
      expect(alone).toMatchObject({ width: 512, height: 512, columns: 1, rows: 1, turns: [], p3: false });
      expect(alone.tiles[0]()).toEqual(tile());
      sizes.add(tile().length);
    }
    expect(sizes.size).toBeGreaterThan(1);
  });

  it('refuses what it doesn’t understand, rather than show it wrong', () => {
    const whole = file('turned.heic');
    expect(() => readHeif(new Uint8Array([0xff, 0xd8, 0xff, 0xe0]))).toThrow();
    expect(() => readHeif(new Uint8Array())).toThrow();
    for (let n = 0; n < 1200; n += 37) expect(() => readHeif(whole.slice(0, n)).tiles.forEach((t) => t())).toThrow();
  });
});
