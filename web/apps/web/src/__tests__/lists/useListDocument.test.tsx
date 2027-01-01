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

const guard = {
  observe: vi.fn(),
  check: () => ({ expectedContentVersion: 3 }),
  handleError: vi.fn(() => false),
  dismiss: vi.fn(),
};
vi.mock('@/hooks/useContentVersionGuard', () => ({ useContentVersionGuard: () => guard }));

/** The relay, as the hook sees it: the options it was built with, and what it was asked to do. */
const relay = {
  options: null as null | {
    since: number;
    onUpdate: (u: Uint8Array, from: string) => void;
    onAwareness: (conn: number, from: string, state: Uint8Array) => void;
    onGap: () => Promise<number>;
  },
  sent: [] as Uint8Array[],
  announced: [] as Record<string, unknown>[],
  compacted: [] as number[],
  seq: 0,
};
vi.mock('@/lib/relayClient', () => ({
  relayUrl: () => 'ws://test',
  RelayClient: class {
    constructor(options: typeof relay.options) { relay.options = options; }
    get seq() { return relay.seq; }
    send(u: Uint8Array) { relay.sent.push(u); }
    sendAwareness(state: Uint8Array) { relay.announced.push(JSON.parse(new TextDecoder().decode(state))); }
    compact(n: number) { relay.compacted.push(n); }
    close() {}
  },
}));

const toast = { warning: vi.fn(), error: vi.fn(), success: vi.fn(), info: vi.fn() };
vi.mock('@neutrino/ui', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@neutrino/ui')>()),
  useToast: () => toast,
}));
vi.mock('@neutrino/auth', () => ({ useUser: () => ({ id: 'u-1', name: 'Me', email: 'me@example.com' }) }));
vi.mock('@/lib/searchIndexUpdate', () => ({ indexOnSave: vi.fn() }));

import * as Y from 'yjs';
import { createItem, insertItem, serializeList, createList, parseList } from '@neutrino/api-lists';
import { writeList, readList, relayOf } from '@neutrino/api-lists/live';
import { useListDocument } from '../../app/(apps)/lists/editor/useListDocument';

beforeEach(() => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  vi.clearAllMocks();
  dekNow = DEK;
  guard.handleError.mockImplementation(() => false);
  Object.assign(relay, { options: null, sent: [], announced: [], compacted: [], seq: 0 });
  localStorage.removeItem('access_token');
  getList.mockResolvedValue({ id: LIST_ID, title: 'Groceries', contentVersion: 3, canEdit: true });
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

  it('tells the editor when its Drive preview may need drawing: on load and after each save', async () => {
    const stored = insertItem(createList(), createItem({ name: 'Milk' }));
    readBytes.mockResolvedValue(sealed(serializeList(stored)));
    getList.mockResolvedValue({ id: LIST_ID, title: 'Groceries', contentVersion: 3, canEdit: true, coverThumbnailUrl: null });
    saveEncryptedContent.mockResolvedValue({ id: LIST_ID, title: 'Groceries', contentVersion: 4, coverThumbnailUrl: '/t' });
    const onLoaded = vi.fn();
    const onSaved = vi.fn();
    const { result } = renderHook(() => useListDocument(LIST_ID, { onLoaded, onSaved }));
    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(onLoaded).toHaveBeenCalledTimes(1);
    expect(onLoaded.mock.calls[0][0].items.map((i: { name: string }) => i.name)).toEqual(['Milk']);
    expect(onLoaded.mock.calls[0][1]).toBe(false);

    act(() => result.current.apply((d) => insertItem(d, createItem({ name: 'Bread' }))));
    await flushAutosave();
    expect(onSaved).toHaveBeenCalledTimes(1);
    expect(onSaved.mock.calls[0][0].items.map((i: { name: string }) => i.name)).toEqual(['Milk', 'Bread']);
    expect(onSaved.mock.calls[0][1]).toBe(true);
  });

  it('never asks a viewer to draw a preview, which the server would refuse', async () => {
    getList.mockResolvedValue({ id: LIST_ID, title: 'Groceries', contentVersion: 3, canEdit: false });
    readBytes.mockResolvedValue(sealed(serializeList(createList())));
    const onLoaded = vi.fn();
    const { result } = renderHook(() => useListDocument(LIST_ID, { onLoaded }));
    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(onLoaded).not.toHaveBeenCalled();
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

  it('for a viewer, shows the list but changes, sends and saves nothing', async () => {
    localStorage.setItem('access_token', 'jwt');
    getList.mockResolvedValue({ id: LIST_ID, title: 'Groceries', contentVersion: 3, canEdit: false });
    // Even an empty body, which an editor would write at once, is left alone.
    readBytes.mockResolvedValue(new Uint8Array());
    const { result } = renderHook(() => useListDocument(LIST_ID));
    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.canEdit).toBe(false);

    act(() => result.current.apply((d) => insertItem(d, createItem({ name: 'Milk' }))));
    expect(result.current.doc.items).toHaveLength(0);
    await flushAutosave();
    expect(saveEncryptedContent).not.toHaveBeenCalled();
    expect(relay.sent).toHaveLength(0);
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

  describe('live', () => {
    beforeEach(() => localStorage.setItem('access_token', 'jwt'));

    it('sends the user’s edits to the relay and saves them with the relay number, then compacts', async () => {
      readBytes.mockResolvedValue(sealed(serializeList(createList())));
      const { result } = renderHook(() => useListDocument(LIST_ID));
      await waitFor(() => expect(relay.options).not.toBeNull());
      expect(relay.options!.since).toBe(0);

      act(() => result.current.apply((d) => insertItem(d, createItem({ name: 'Milk' }))));
      expect(relay.sent).toHaveLength(1);
      relay.seq = 1;
      await flushAutosave();

      const body = parseList(saveEncryptedContent.mock.calls[0][1])!;
      expect(body.items.map((i) => i.name)).toEqual(['Milk']);
      expect(relayOf(body)?.seq).toBe(1);
      expect(relay.compacted).toEqual([1]);
    });

    it('answers someone new at once, so they see this window without waiting for a heartbeat', async () => {
      readBytes.mockResolvedValue(sealed(serializeList(createList())));
      const { result } = renderHook(() => useListDocument(LIST_ID));
      await waitFor(() => expect(relay.options).not.toBeNull());
      const hello = (name: string) => new TextEncoder().encode(JSON.stringify({ name, focus: null }));

      act(() => relay.options!.onAwareness(7, 'u-2', hello('Ana')));
      expect(result.current.peers.map((p) => p.name)).toEqual(['Ana']);
      expect(relay.announced).toEqual([expect.objectContaining({ name: 'Me', gone: false })]);

      // Their heartbeat, or their answer to this one, is not answered again.
      act(() => relay.options!.onAwareness(7, 'u-2', hello('Ana')));
      expect(relay.announced).toHaveLength(1);
    });

    it('shows changes that arrive from others without saving them itself', async () => {
      const start = createList();
      readBytes.mockResolvedValue(sealed(serializeList(start)));
      const { result } = renderHook(() => useListDocument(LIST_ID));
      await waitFor(() => expect(relay.options).not.toBeNull());

      // Another replica, holding the same seed, adds an item.
      const other = new Y.Doc();
      const { seedState } = await import('@neutrino/api-lists/live');
      Y.applyUpdate(other, seedState(start));
      let update: Uint8Array | null = null;
      other.on('update', (u: Uint8Array) => { update = u; });
      writeList(other, insertItem(readList(other), createItem({ name: 'From Ana' })));

      act(() => relay.options!.onUpdate(update!, 'u-2'));
      expect(result.current.doc.items.map((i) => i.name)).toEqual(['From Ana']);
      await flushAutosave();
      expect(saveEncryptedContent).not.toHaveBeenCalled();
      expect(relay.sent).toHaveLength(0);
    });

    it('on a version conflict, merges the newer body and saves the union without asking', async () => {
      readBytes.mockResolvedValue(sealed(serializeList(createList())));
      const { result } = renderHook(() => useListDocument(LIST_ID));
      await waitFor(() => expect(relay.options).not.toBeNull());

      // Meanwhile someone else saved a body with an item of theirs.
      const theirs = insertItem(createList(), createItem({ name: 'Theirs' }));
      saveEncryptedContent.mockRejectedValueOnce(new Error('409'));
      guard.handleError.mockImplementationOnce(() => true);
      readBytes.mockResolvedValue(sealed(serializeList(theirs)));

      act(() => result.current.apply((d) => insertItem(d, createItem({ name: 'Mine' }))));
      await flushAutosave();
      await flushAutosave();

      expect(guard.dismiss).toHaveBeenCalled();
      expect(toast.warning).not.toHaveBeenCalled();
      expect(saveEncryptedContent).toHaveBeenCalledTimes(2);
      const saved = parseList(saveEncryptedContent.mock.calls[1][1])!;
      expect(saved.items.map((i) => i.name).sort()).toEqual(['Mine', 'Theirs']);
      expect(result.current.doc.items.map((i) => i.name).sort()).toEqual(['Mine', 'Theirs']);
    });

    it('does not force the next save when the merge after a conflict fails', async () => {
      readBytes.mockResolvedValue(sealed(serializeList(createList())));
      const { result } = renderHook(() => useListDocument(LIST_ID));
      await waitFor(() => expect(relay.options).not.toBeNull());

      saveEncryptedContent.mockRejectedValueOnce(new Error('409'));
      guard.handleError.mockImplementationOnce(() => true);
      // The merge's read of their body fails (offline, say).
      readBytes.mockRejectedValue(new Error('offline'));

      act(() => result.current.apply((d) => insertItem(d, createItem({ name: 'Mine' }))));
      await flushAutosave();

      // The conflict is dropped even so: left set, the guard's next check would be a forced save
      // over whatever the other person wrote.
      expect(guard.dismiss).toHaveBeenCalled();
      expect(toast.error).toHaveBeenCalled();
    });

    it('fails a gap reload it cannot read, so the relay tries again instead of skipping ahead', async () => {
      readBytes.mockResolvedValue(sealed(serializeList(createList())));
      renderHook(() => useListDocument(LIST_ID));
      await waitFor(() => expect(relay.options).not.toBeNull());

      readBytes.mockResolvedValue(sealed('not a list'));
      await expect(relay.options!.onGap()).rejects.toThrow();

      dekNow = null;
      await expect(relay.options!.onGap()).rejects.toThrow();
    });
  });
});
