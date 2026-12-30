import 'fake-indexeddb/auto';
import { beforeEach, describe, expect, it } from 'vitest';
import { clearCopies, getCopy, listCopies, updateCopy, type OfflineCopy } from '../copies';

const bytes = (text: string) => new TextEncoder().encode(text).buffer as ArrayBuffer;

function copy(fileId: string, over: Partial<OfflineCopy<{ name: string }>> = {}): OfflineCopy<{ name: string }> {
  return {
    fileId, userId: 'u1', info: { name: fileId }, key: { encryptedFileKey: 'sealed', keyVersion: 1 },
    content: bytes('ciphertext'), kept: true, unsent: null, ...over,
  };
}

describe('offline copies', () => {
  beforeEach(() => clearCopies());

  it('stores, lists and deletes', async () => {
    expect(await getCopy('a')).toBeNull();
    await updateCopy('a', () => copy('a'));
    await updateCopy('b', () => copy('b'));
    expect((await getCopy<{ name: string }>('a'))?.info.name).toBe('a');
    expect((await listCopies()).map((c) => c.fileId).sort()).toEqual(['a', 'b']);
    await updateCopy('a', () => null);
    expect(await getCopy('a')).toBeNull();
  });

  it('leaves a copy alone when nothing is changed', async () => {
    await updateCopy('a', () => copy('a'));
    expect(await updateCopy('a', (c) => c)).toMatchObject({ fileId: 'a' });
    expect(await updateCopy('missing', (c) => c)).toBeNull();
    expect(await listCopies()).toHaveLength(1);
  });

  it('applies changes made at the same moment one after the other', async () => {
    await updateCopy('a', () => copy('a', { info: { name: '' } }));
    await Promise.all(['x', 'y', 'z'].map((letter) =>
      updateCopy<{ name: string }>('a', (c) => c && { ...c, info: { name: c.info.name + letter } })));
    expect((await getCopy<{ name: string }>('a'))?.info.name).toBe('xyz');
  });
});
