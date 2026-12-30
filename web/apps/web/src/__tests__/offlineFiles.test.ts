/**
 * Files without a connection (issue #391): what is read, held and sent, and what is never overwritten.
 */
import 'fake-indexeddb/auto';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { clearCopies, getCopy, updateCopy } from '@neutrino/offline';
import { ApiClientError } from '@neutrino/api-core';

const server = vi.hoisted(() => ({
  reachable: true,
  version: 3,
  content: new Uint8Array([3]),
  name: 'Plan.docx',
  renamedTo: null as string | null,
}));

vi.mock('@/lib/api', () => {
  const reach = () => { if (!server.reachable) throw new TypeError('Failed to fetch'); };
  const info = () => ({ id: 'f', name: server.name, mimeType: 'text/plain', yourRole: 'owner', contentVersion: server.version, updatedAt: `v${server.version}` });
  return {
    authApi: { getProfile: async () => ({ id: 'u1' }) },
    storageApi: { getFileInfo: vi.fn(async () => { reach(); return info(); }) },
    driveReadBytes: vi.fn(async () => { reach(); return server.content; }),
    encryptionApi: { getFileKey: async () => { reach(); return { encryptedFileKey: 'from the server' }; } },
    filesystemApi: { updateFile: async (_: string, b: { name: string }) => { reach(); server.renamedTo = b.name; } },
    driveAutosaveCiphertext: vi.fn(async (_: string, bytes: ArrayBuffer, _name: string, check?: { expectedContentVersion?: number; force?: boolean }) => {
      reach();
      if (!check?.force && check?.expectedContentVersion !== server.version) {
        const { ApiClientError: E } = await import('@neutrino/api-core');
        throw new E(409, 'CONTENT_VERSION_CONFLICT', 'moved on');
      }
      server.version += 1;
      server.content = new Uint8Array(bytes);
      return info();
    }),
  };
});
vi.mock('@neutrino/e2e-crypto', () => ({
  initSodium: async () => {},
  loadKeyPair: () => ({ publicKey: 'pk' }),
  activeKeyVersion: () => 2,
  encryptFileKey: () => 'sealed to me',
}));

import * as api from '@/lib/api';
import {
  discardUnsent, forgetOfflineFiles, holdOpen, keepOffline, offlineSummary, openSource, readFileInfo,
  readFileKey, SavedOnDevice, saveFile, stopKeepingOffline, syncOffline,
} from '@/lib/offlineFiles';

const DEK = new Uint8Array(32);
const save = (content: number, expected = server.version, rename?: string) => saveFile(
  { fileId: 'f', userId: 'u1', name: 'body', dek: DEK, check: { expectedContentVersion: expected }, rename },
  async (onSealed) => {
    const bytes = new Uint8Array([content]);
    onSealed(bytes);
    return (await api.driveAutosaveCiphertext('f', bytes, 'body', { expectedContentVersion: expected })) as never;
  },
);
/** As the tab that made the edits is closed. */
const closed = () => updateCopy('f', (c) => c?.unsent ? { ...c, unsent: { ...c.unsent, by: 'another tab' } } : c);
const read = async () => {
  const source = await openSource('f', 'u1');
  const info = await source.info();
  return { version: info.contentVersion, bytes: [...await source.bytes(info)], unsent: source.unsent && [...source.unsent.bytes] };
};

beforeEach(async () => {
  Object.assign(server, { reachable: true, version: 3, content: new Uint8Array([3]), name: 'Plan.docx', renamedTo: null });
  await clearCopies();
  await syncOffline('u1');
});

describe('files kept offline', () => {
  it('reads the server when it can, and the copy when it cannot', async () => {
    await keepOffline('f', 'u1', DEK);
    server.content = new Uint8Array([4]);
    server.version = 4;
    expect(await read()).toEqual({ version: 4, bytes: [4], unsent: null });
    server.reachable = false;
    // Reading the newer version brought the copy up to date.
    expect(await read()).toEqual({ version: 4, bytes: [4], unsent: null });
    expect(await readFileKey('f', 'u1')).toEqual({ encryptedFileKey: 'sealed to me', keyVersion: 2 });
    expect((await readFileInfo('f')).name).toBe('Plan.docx');
  });

  it('is not shown to another account, and is not used for an answer the server did give', async () => {
    await keepOffline('f', 'u1', DEK);
    server.reachable = false;
    await expect((await openSource('f', 'u2')).info()).rejects.toThrow('Failed to fetch');
    vi.mocked(api.storageApi.getFileInfo).mockRejectedValueOnce(new ApiClientError(403, 'FORBIDDEN', 'no'));
    await expect((await openSource('f', 'u1')).info()).rejects.toThrow('no');
  });

  it('holds a save it cannot send, opens with it, and sends it once the file is closed', async () => {
    await keepOffline('f', 'u1', DEK);
    server.reachable = false;
    await expect(save(9)).rejects.toBeInstanceOf(SavedOnDevice);
    expect(offlineSummary.get().files).toMatchObject([{ id: 'f', kept: true, unsent: true }]);
    expect(await read()).toEqual({ version: 3, bytes: [3], unsent: [9] });

    server.reachable = true;
    await closed();
    await syncOffline('u1');
    expect([...server.content]).toEqual([9]);
    expect(await getCopy('f')).toMatchObject({ unsent: null, info: { contentVersion: 4 } });
    expect(offlineSummary.get().files).toMatchObject([{ unsent: false }]);
  });

  it('sends the new name with it', async () => {
    await keepOffline('f', 'u1', DEK);
    server.reachable = false;
    await expect(save(9, 3, 'Renamed.md')).rejects.toBeInstanceOf(SavedOnDevice);
    expect(offlineSummary.get().files[0].name).toBe('Renamed.md');
    server.reachable = true;
    await syncOffline('u1');
    expect(server.renamedTo).toBe('Renamed.md');
  });

  it('never overwrites a file that moved on: the edits stay here, to be settled by opening it', async () => {
    await keepOffline('f', 'u1', DEK);
    server.reachable = false;
    await expect(save(9)).rejects.toBeInstanceOf(SavedOnDevice);
    Object.assign(server, { reachable: true, version: 4, content: new Uint8Array([4]) });
    await syncOffline('u1');
    expect([...server.content]).toEqual([4]);
    expect(offlineSummary.get().files).toMatchObject([{ unsent: true, refused: true }]);
    vi.mocked(api.driveAutosaveCiphertext).mockClear();
    await syncOffline('u1');
    expect(api.driveAutosaveCiphertext).not.toHaveBeenCalled();
    // Opened from what the edits were made to, with a connection or without.
    expect(await read()).toEqual({ version: 3, bytes: [3], unsent: [9] });
    await discardUnsent('f');
    expect(await read()).toEqual({ version: 4, bytes: [4], unsent: null });
  });

  it('leaves the edits of a file that is open to its editor', async () => {
    await keepOffline('f', 'u1', DEK);
    holdOpen('f');
    server.reachable = false;
    await expect(save(9)).rejects.toBeInstanceOf(SavedOnDevice);
    server.reachable = true;
    await syncOffline('u1');
    expect([...server.content]).toEqual([3]);
    await save(10);
    expect(await getCopy('f')).toMatchObject({ unsent: null, info: { contentVersion: 4 } });
  });

  it('holds the edits of an open file nobody asked to keep, only until they are sent', async () => {
    holdOpen('f');
    await read();
    expect(await getCopy('f')).toBeNull();
    server.reachable = false;
    await expect(save(9)).rejects.toBeInstanceOf(SavedOnDevice);
    expect(await getCopy('f')).toMatchObject({ kept: false, key: { encryptedFileKey: 'sealed to me' } });
    server.reachable = true;
    await save(9);
    expect(await getCopy('f')).toBeNull();
  });

  it('passes on a save the server refused, holding nothing', async () => {
    await keepOffline('f', 'u1', DEK);
    await expect(save(9, 1)).rejects.toMatchObject({ statusCode: 409 });
    expect(await getCopy('f')).toMatchObject({ unsent: null });
  });

  it('does not let go of edits still to be sent when the file is no longer to be kept', async () => {
    await keepOffline('f', 'u1', DEK);
    server.reachable = false;
    await expect(save(9)).rejects.toBeInstanceOf(SavedOnDevice);
    await stopKeepingOffline('f');
    expect(await getCopy('f')).toMatchObject({ kept: false, unsent: {} });
    server.reachable = true;
    await save(9);
    expect(await getCopy('f')).toBeNull();
  });

  it('drops every copy on signing out', async () => {
    await keepOffline('f', 'u1', DEK);
    await forgetOfflineFiles();
    expect(await getCopy('f')).toBeNull();
  });
});
