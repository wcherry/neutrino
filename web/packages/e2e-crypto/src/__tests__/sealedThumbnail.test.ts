/** The sealed thumbnail format, and the examples every other implementation opens too. */
import { beforeAll, expect, it } from 'vitest';
import { generateFileKey, initSodium } from '../crypto';
import { isSealedThumbnail, openThumbnail, sealThumbnail } from '../sealedThumbnail';
import vectors from './fixtures/sealed_thumbnail_vectors.json';

const bytes = (b64: string) => new Uint8Array(Buffer.from(b64, 'base64'));
beforeAll(() => initSodium());

it('opens the shared examples, and nothing changed or sealed with another key', () => {
  for (const v of vectors.vectors) {
    const sealed = bytes(v.sealed);
    expect(isSealedThumbnail(sealed)).toBe(true);
    expect(openThumbnail(sealed, bytes(v.key))).toEqual(bytes(v.image));
    expect(() => openThumbnail(sealed, generateFileKey())).toThrow();
    sealed[sealed.length - 1] ^= 1;
    expect(() => openThumbnail(sealed, bytes(v.key))).toThrow();
  }
});

it('seals differently every time, and refuses a picture that is not sealed', () => {
  const [image, dek] = [new Uint8Array([0xff, 0xd8, 0xff, 9]), generateFileKey()];
  const [a, b] = [sealThumbnail(image, dek), sealThumbnail(image, dek)];
  expect(a).not.toEqual(b);
  expect(openThumbnail(a, dek)).toEqual(image);
  expect(isSealedThumbnail(image)).toBe(false);
  expect(() => openThumbnail(image, dek)).toThrow();
});
