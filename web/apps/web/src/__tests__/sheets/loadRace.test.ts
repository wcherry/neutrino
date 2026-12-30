/**
 * Saving a spreadsheet before its stored workbook is in (issue #265).
 *
 * The editor mounts with an empty grid, and the workbook is downloaded,
 * decrypted and parsed after the file's metadata has arrived. The 3 s autosave
 * already waited for the load, but the flush on leaving did not: it needed only
 * the metadata, so a cell typed during the download and a tab switch wrote the
 * empty grid over the workbook. Nothing saves now until a load has applied the
 * stored content, and `contentLoaded` is what the editor locks the grid on.
 *
 * The mocks are `officeModeEncryption.test.ts`'s.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { renderHook, act, waitFor } from '@testing-library/react';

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
vi.mock('@/hooks/useContentVersionGuard', () => ({
  useContentVersionGuard: () => ({
    observe: vi.fn(), saved: vi.fn(), check: () => undefined, handleError: () => false,
    inConflict: () => false, write: (attempt: (check: undefined) => unknown) => attempt(undefined),
  }),
}));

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
import { ApiClientError } from '@/lib/api';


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

/** The stored bytes, held back until the test lets the download finish. */
let releaseBytes: () => void;

beforeEach(() => {
  vi.clearAllMocks();
  dekNow = DEK;
  getFileMetadata.mockResolvedValue({ id: 'file-1', name: 'Budget.xlsx', mimeType: XLSX_MIME });
  readXlsx.mockResolvedValue({ sheets: [{ name: 'Budget', cells: {} }] } as never);
  readBytes.mockImplementation(() => new Promise((resolve) => {
    releaseBytes = () => resolve(RAW_XLSX);
  }));
  driveAutosaveEncryptedBytes.mockResolvedValue({ contentVersion: 2 });
});

/** Start the load and wait until the metadata is in and the download is out. */
async function startLoad() {
  const hook = setupHook();
  let loading!: Promise<void>;
  act(() => { loading = hook.result.current.load(); });
  await waitFor(() => expect(readBytes).toHaveBeenCalled());
  expect(hook.result.current.fileRef.current).not.toBeNull();
  return { ...hook, loading };
}

describe('a spreadsheet that is still loading (issue #265)', () => {
  it('is not loaded until the stored workbook is applied', async () => {
    const { result, loading } = await startLoad();
    expect(result.current.contentLoaded).toBe(false);

    await act(async () => { releaseBytes(); await loading; });
    expect(result.current.contentLoaded).toBe(true);
  });

  it('does not write the empty grid when the user leaves mid-download', async () => {
    const { dirtyRef, loading } = await startLoad();
    dirtyRef.current = true;

    act(() => { window.dispatchEvent(new Event('pagehide')); });
    // A save is a key, a workbook build and a write, each awaited: give one
    // time to reach the write if it is going to.
    await act(async () => { await new Promise((r) => setTimeout(r, 100)); });

    expect(driveAutosaveEncryptedBytes).not.toHaveBeenCalled();
    await act(async () => { releaseBytes(); await loading; });
  });

  it('refuses a save or a version before the load, and allows both after', async () => {
    const { result, loading } = await startLoad();

    await act(async () => { await result.current.save(); });
    await act(async () => { await result.current.manualSave(); });
    expect(driveAutosaveEncryptedBytes).not.toHaveBeenCalled();
    expect(driveCreateEncryptedVersionBytes).not.toHaveBeenCalled();

    await act(async () => { releaseBytes(); await loading; });
    await act(async () => { await result.current.save(); });
    await act(async () => { await result.current.manualSave(); });
    expect(driveAutosaveEncryptedBytes).toHaveBeenCalledTimes(1);
    expect(driveCreateEncryptedVersionBytes).toHaveBeenCalledTimes(1);
  });

  it('saves a new spreadsheet\'s first body, whose load has nothing to read', async () => {
    readBytes.mockResolvedValue(new Uint8Array(0));
    const { result } = setupHook();
    await act(async () => { await result.current.load(); });

    expect(result.current.contentLoaded).toBe(true);
    expect(driveAutosaveEncryptedBytes).toHaveBeenCalledTimes(1);
  });
});
