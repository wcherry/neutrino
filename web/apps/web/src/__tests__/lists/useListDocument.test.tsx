/**
 * `useListDocument` — what reaches storage, and when nothing must.
 *
 *   - A new list (zero bytes; the server writes no seed) gets its first body written,
 *     encrypted, without waiting for an edit.
 *   - An edit is autosaved through the encrypted path with the version guard.
 *   - Bytes the key cannot open, or that are not a list, open nothing and write nothing:
 *     a blank list there would be saved over somebody's data.
 *   - No key: nothing is written in the clear.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { renderHook, act, waitFor } from '@testing-library/react';

const LIST_ID = 'list-1';
const DEK = new Uint8Array(32).fill(7);

const getList = vi.fn();
const saveEncryptedContent = vi.fn();
const renameList = vi.fn();

vi.mock('@neutrino/api-lists', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@neutrino/api-lists')>();
  return {
    ...actual,
    listsApi: {
      getList: (...a: unknown[]) => getList(...a),
      saveEncryptedContent: (...a: unknown[]) => saveEncryptedContent(...a),
      renameList: (...a: unknown[]) => renameList(...a),
    },
  };
});

const readBytes = vi.fn();
vi.mock('@neutrino/api-drive', () => ({
  driveReadBytes: (...a: unknown[]) => readBytes(...a),
  isMissingEncryptionKey: () => false,
}));

/** Ciphertext is the plaintext behind a marker, so "decrypted" is distinguishable from "read raw". */
const MARKER = [0xc1, 0xc2, 0xc3, 0xc4];
vi.mock('@/lib/storedBody', () => ({
  readStoredBody: (bytes: Uint8Array) => {
    if (MARKER.some((b, i) => bytes[i] !== b)) throw new Error('not ciphertext');
    return { text: new TextDecoder().decode(bytes.slice(4)), wasPlaintext: false };
  },
}));
const sealed = (text: string) => new Uint8Array([...MARKER, ...new TextEncoder().encode(text)]);

let dekNow: Uint8Array | null = DEK;
vi.mock('@/hooks/useEncryptedDocumentContent', () => ({
  useEncryptedDocumentContent: () => ({
    dekRef: { get current() { return dekNow; } },
    dekResolved: true,
    awaitDek: async () => dekNow,
  }),
}));

vi.mock('@/hooks/useContentVersionGuard', () => ({
  useContentVersionGuard: () => ({
    observe: vi.fn(),
    check: () => ({ expectedContentVersion: 3 }),
    handleError: () => false,
  }),
}));

const toast = { warning: vi.fn(), error: vi.fn(), success: vi.fn(), info: vi.fn() };
vi.mock('@neutrino/ui', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@neutrino/ui')>()),
  useToast: () => toast,
}));
vi.mock('@neutrino/auth', () => ({ useUser: () => ({ id: 'u-1', name: 'Me', email: 'me@example.com' }) }));
vi.mock('@/lib/searchIndexUpdate', () => ({ indexOnSave: vi.fn() }));

import { createItem, insertItem, serializeList, createList } from '@neutrino/api-lists';
import { useListDocument } from '../../app/(apps)/lists/editor/useListDocument';

beforeEach(() => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  vi.clearAllMocks();
  dekNow = DEK;
  getList.mockResolvedValue({ id: LIST_ID, title: 'Groceries', contentVersion: 3 });
  saveEncryptedContent.mockResolvedValue({ id: LIST_ID, title: 'Groceries', contentVersion: 4 });
});

afterEach(() => {
  vi.useRealTimers();
});

async function flushAutosave() {
  await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
}

describe('useListDocument', () => {
  it('writes a new, empty list’s first body encrypted, without waiting for an edit', async () => {
    readBytes.mockResolvedValue(new Uint8Array());
    const { result } = renderHook(() => useListDocument(LIST_ID));
    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.error).toBeNull();
    await flushAutosave();
    expect(saveEncryptedContent).toHaveBeenCalledTimes(1);
    const [id, body, dek, check] = saveEncryptedContent.mock.calls[0];
    expect(id).toBe(LIST_ID);
    expect(JSON.parse(body)).toMatchObject({ version: 1, items: [] });
    expect(dek).toBe(DEK);
    expect(check).toEqual({ expectedContentVersion: 3 });
  });

  it('opens a stored list and autosaves an edit', async () => {
    const stored = insertItem(createList(), createItem({ name: 'Milk' }));
    readBytes.mockResolvedValue(sealed(serializeList(stored)));
    const { result } = renderHook(() => useListDocument(LIST_ID));
    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.title).toBe('Groceries');
    expect(result.current.doc.items.map((i) => i.name)).toEqual(['Milk']);

    await flushAutosave();
    expect(saveEncryptedContent).not.toHaveBeenCalled();

    act(() => result.current.apply((d) => insertItem(d, createItem({ name: 'Bread' }))));
    await flushAutosave();
    expect(saveEncryptedContent).toHaveBeenCalledTimes(1);
    expect(JSON.parse(saveEncryptedContent.mock.calls[0][1]).items.map((i: { name: string }) => i.name)).toEqual(['Milk', 'Bread']);
  });

  it('refuses bytes the key cannot open, and writes nothing', async () => {
    readBytes.mockResolvedValue(new Uint8Array([1, 2, 3, 4, 5]));
    const { result } = renderHook(() => useListDocument(LIST_ID));
    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.error).toMatch(/could not be decrypted/);
    await flushAutosave();
    expect(saveEncryptedContent).not.toHaveBeenCalled();
  });

  it('refuses a body that is not a list, and writes nothing', async () => {
    readBytes.mockResolvedValue(sealed('{"root":{"children":[]}}'));
    const { result } = renderHook(() => useListDocument(LIST_ID));
    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.error).toMatch(/not a list/);
    await flushAutosave();
    expect(saveEncryptedContent).not.toHaveBeenCalled();
  });

  it('without a key, opens nothing and writes nothing', async () => {
    dekNow = null;
    readBytes.mockResolvedValue(new Uint8Array());
    const { result } = renderHook(() => useListDocument(LIST_ID));
    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.error).toMatch(/Unlock/);
    await flushAutosave();
    expect(saveEncryptedContent).not.toHaveBeenCalled();
    expect(readBytes).not.toHaveBeenCalled();
  });

  it('undo and redo step through edits', async () => {
    readBytes.mockResolvedValue(sealed(serializeList(createList())));
    const { result } = renderHook(() => useListDocument(LIST_ID));
    await waitFor(() => expect(result.current.loading).toBe(false));
    act(() => result.current.apply((d) => insertItem(d, createItem({ name: 'a' }))));
    await act(async () => { await vi.advanceTimersByTimeAsync(600); });
    expect(result.current.canUndo).toBe(true);
    act(() => result.current.undo());
    expect(result.current.doc.items).toHaveLength(0);
    act(() => result.current.redo());
    expect(result.current.doc.items.map((i) => i.name)).toEqual(['a']);
  });
});
