/**
 * A spreadsheet that was changed somewhere else while it was open (issue #413), with the real
 * version guard. The mocks are `loadRace.test.ts`'s.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { renderHook, act } from '@testing-library/react';

const XLSX_MIME = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
const DEK = new Uint8Array(32).fill(6);

const getFileMetadata = vi.fn();
const downloadFile = vi.fn();
// The office-mode read goes through `driveReadBytes` — see the module comment
// on it for why a plain download is not enough.
const readBytes = vi.fn();
const driveAutosaveEncryptedBytes = vi.fn();
const driveCreateEncryptedVersionBytes = vi.fn();
const toastWarning = vi.fn();

vi.mock('@/lib/api', () => ({
  ApiClientError: class ApiClientError extends Error {
    statusCode: number;
    code: string;
    constructor(statusCode: number, code: string, message: string) {
      super(message);
      this.name = 'ApiClientError';
      this.statusCode = statusCode;
      this.code = code;
    }
  },
  sheetsApi: {
    saveSheet: vi.fn(() => Promise.resolve()),
  },
  driveReadContent: vi.fn(() => Promise.resolve('{"sheets":[]}')),
  driveReadBytes: (...a: unknown[]) => readBytes(...a),
  driveCreateEncryptedVersion: vi.fn(() => Promise.resolve()),
  driveAutosaveEncryptedContent: vi.fn(() => Promise.resolve({ contentVersion: 2 })),
  driveAutosaveEncryptedBytes: (...a: unknown[]) => driveAutosaveEncryptedBytes(...a),
  driveCreateEncryptedVersionBytes: (...a: unknown[]) => driveCreateEncryptedVersionBytes(...a),
  extractSheetText: () => '',
  extractSheetModelText: () => '',
  storageApi: {
    getFileMetadata: (...a: unknown[]) => getFileMetadata(...a),
    downloadFile: (...a: unknown[]) => downloadFile(...a),
  },
  filesystemApi: { updateFile: vi.fn() },
}));

/** Decryption strips the 4-byte marker `asCiphertext` adds. */
const decryptFile = vi.fn((bytes: Uint8Array, _dek: Uint8Array) => bytes.slice(4));
vi.mock('@neutrino/e2e-crypto', () => ({
  decryptFile: (bytes: Uint8Array, dek: Uint8Array) => decryptFile(bytes, dek),
}));

vi.mock('@neutrino/auth', () => ({ useUser: () => ({ id: 'user-1' }) }));
vi.mock('@/lib/searchIndexUpdate', () => ({ indexOnSave: vi.fn() }));
vi.mock('@neutrino/ui', () => ({
  useToast: () => ({
    warning: toastWarning, success: vi.fn(), error: vi.fn(), info: vi.fn(),
  }),
}));

let dekNow: Uint8Array | null = DEK;
vi.mock('@/hooks/useEncryptedDocumentContent', () => ({
  useEncryptedDocumentContent: () => ({
    dekRef: { get current() { return dekNow; } },
    dekResolved: true,
    awaitDek: async () => dekNow,
  }),
}));

/** What the office-mode load hands to XLSX.read, captured for assertion. */
const readXlsx = vi.fn((_bytes: Uint8Array) => Promise.resolve({ sheets: [] }));
/**
 * The container and the workbook reader are stubbed so the fake `RAW_XLSX`
 * bytes below don't have to be a real zip — they are exercised by
 * `__tests__/ooxml/xlsxRoundTrip.test.ts`. What this file is about is which
 * transport the bytes go out on and whether they are encrypted, not what is
 * inside the package.
 */
vi.mock('@/lib/ooxmlContainer', () => ({
  packNeutrinoModel: (ooxml: Uint8Array) => Promise.resolve(ooxml),
  readNeutrinoModel: () => Promise.resolve(null),
}));

vi.mock('@/lib/ooxml/xlsx/read', () => ({
  readXlsx: (bytes: Uint8Array) => readXlsx(bytes),
}));

import { usePersistence } from '../../app/(apps)/sheets/editor/hooks/usePersistence';
import { ApiClientError } from '@neutrino/api-core';


const RAW_XLSX = new Uint8Array([0x50, 0x4b, 0x03, 0x04, 0xff, 0xfe]);

function setupHook() {
  const dirtyRef = { current: false };
  const props = {
    sheetId: 'file-1',
    dirtyRef,
    sheetsDataRef: { current: [new Map()] },
    sheetsColWidthsRef: { current: [new Map()] },
    sheetsRowHeightsRef: { current: [new Map()] },
    activeSheetIndexRef: { current: 0 },
    sheetNamesRef: { current: ['Sheet1'] },
    sheetColorsRef: { current: [null] },
    flushActiveSheet: vi.fn(),
    setData: vi.fn(),
    setColWidths: vi.fn(),
    setRowHeights: vi.fn(),
    setSheetNames: vi.fn(),
    setSheetColors: vi.fn(),
  };
  return { dirtyRef, ...renderHook(() => usePersistence(props as never)) };
}

beforeEach(() => {
  vi.clearAllMocks();
  dekNow = DEK;
  getFileMetadata.mockResolvedValue({ id: 'file-1', name: 'Budget.xlsx', mimeType: XLSX_MIME, contentVersion: 1 });
  readXlsx.mockResolvedValue({ sheets: [{ name: 'Budget', cells: {} }] } as never);
  readBytes.mockResolvedValue(RAW_XLSX);
  driveAutosaveEncryptedBytes.mockResolvedValue({ contentVersion: 2 });
});

const stale = () => new ApiClientError(409, 'CONTENT_VERSION_CONFLICT', 'changed on the server');
const checks = () => driveAutosaveEncryptedBytes.mock.calls.map((call) => call[4]);

async function open() {
  const hook = setupHook();
  await act(async () => { await hook.result.current.load(); });
  return hook;
}

describe('a spreadsheet changed somewhere else', () => {
  it('is not overwritten by later saves, until the user keeps their copy', async () => {
    const { result } = await open();
    driveAutosaveEncryptedBytes.mockRejectedValueOnce(stale());
    await act(async () => { await result.current.save(); });
    expect(result.current.versionGuard.hasConflict).toBe(true);
    expect(result.current.saveState.get()).toBe('error');

    await act(async () => { await result.current.save(); await result.current.save(); });
    expect(checks()).toEqual([{ expectedContentVersion: 1 }]);

    act(() => result.current.versionGuard.keepMine());
    driveAutosaveEncryptedBytes.mockResolvedValue({ contentVersion: 3 });
    await act(async () => { await result.current.save(); await result.current.save(); });
    expect(checks().slice(1)).toEqual([{ force: true }, { expectedContentVersion: 3 }]);
    expect(result.current.saveState.get()).toBe('saved');
  });

  it('does not take the version this editor saved for somebody else\'s', async () => {
    const { result } = await open();
    driveCreateEncryptedVersionBytes.mockResolvedValue({ id: 'v', contentVersion: 2 });
    await act(async () => { await result.current.manualSave(); });
    await act(async () => { await result.current.save(); });
    expect(checks()).toEqual([{ expectedContentVersion: 2 }]);
  });
});
