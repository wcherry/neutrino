/**
 * An Excel template open in Sheets is saved as itself (issue #235).
 *
 * This was the blocker the issue names: the writer always produces a workbook,
 * so without this every autosave would turn a template into a document — a
 * `.xltx` holding a package that says "sheet", which Excel refuses to open. The
 * writer is real here, so what is checked is the package's own content type.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { renderHook, act, waitFor } from '@testing-library/react';

const XLSX_MIME = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
const XLTX_MIME = 'application/vnd.openxmlformats-officedocument.spreadsheetml.template';
const DEK = new Uint8Array(32).fill(6);

const getFileMetadata = vi.fn();
const driveAutosaveEncryptedBytes = vi.fn();
const updateFile = vi.fn();

vi.mock('@/lib/api', () => ({
  sheetsApi: { saveSheet: vi.fn(() => Promise.resolve()) },
  // A newly created file: no body yet, so the load saves straight away.
  driveReadBytes: vi.fn(() => Promise.resolve(new Uint8Array(0))),
  driveAutosaveEncryptedBytes: (...a: unknown[]) => driveAutosaveEncryptedBytes(...a),
  driveCreateEncryptedVersionBytes: vi.fn(() => Promise.resolve({})),
  extractSheetText: () => '',
  storageApi: { getFileMetadata: (...a: unknown[]) => getFileMetadata(...a) },
  filesystemApi: { updateFile: (...a: unknown[]) => updateFile(...a) },
}));

vi.mock('@neutrino/e2e-crypto', () => ({ decryptFile: (b: Uint8Array) => b }));
vi.mock('@neutrino/auth', () => ({ useUser: () => ({ id: 'user-1' }) }));
vi.mock('@/lib/searchIndexUpdate', () => ({ indexOnSave: vi.fn() }));
vi.mock('@/hooks/useContentVersionGuard', () => ({
  useContentVersionGuard: () => ({
    observe: vi.fn(), saved: vi.fn(), check: () => undefined, handleError: () => false,
    inConflict: () => false, write: (attempt: (check: undefined) => unknown) => attempt(undefined),
  }),
}));
vi.mock('@neutrino/ui', () => ({
  useToast: () => ({ warning: vi.fn(), success: vi.fn(), error: vi.fn(), info: vi.fn() }),
}));
vi.mock('@/hooks/useEncryptedDocumentContent', () => ({
  useEncryptedDocumentContent: () => ({ dekRef: { current: DEK }, dekResolved: true, awaitDek: async () => DEK }),
}));
vi.mock('@/hooks/useDocumentPreview', () => ({
  useDocumentPreview: () => ({ saved: vi.fn() }),
}));

import { usePersistence } from '../../app/(apps)/sheets/editor/hooks/usePersistence';
import { readPackageKind } from '@/lib/ooxml/packageKind';

function setupHook() {
  const props = {
    sheetId: 'file-1',
    dirtyRef: { current: false },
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
  return renderHook(() => usePersistence(props as never));
}

async function open(name: string, mimeType: string) {
  getFileMetadata.mockResolvedValue({ id: 'file-1', name, mimeType, folderId: null });
  const { result } = setupHook();
  await act(async () => { await result.current.load(); });
  await waitFor(() => expect(driveAutosaveEncryptedBytes).toHaveBeenCalled());
  return result;
}

beforeEach(() => {
  vi.clearAllMocks();
  driveAutosaveEncryptedBytes.mockResolvedValue({ contentVersion: 2 });
});

describe('saving an Excel template', () => {
  it('keeps the package a template, under its .xltx name', async () => {
    const result = await open('Budget.xltx', XLTX_MIME);

    expect(result.current.isTemplate).toBe(true);
    const [, bytes, name] = driveAutosaveEncryptedBytes.mock.calls[0];
    expect(name).toBe('Budget.xltx');
    expect(await readPackageKind(bytes, 'sheets')).toBe('template');
  });

  it('knows a template by its name when the upload carried no mime type', async () => {
    await open('Budget.xltx', 'application/octet-stream');
    const [, bytes] = driveAutosaveEncryptedBytes.mock.calls[0];
    expect(await readPackageKind(bytes, 'sheets')).toBe('template');
  });

  it('leaves a workbook a workbook', async () => {
    const result = await open('Budget.xlsx', XLSX_MIME);

    expect(result.current.isTemplate).toBe(false);
    const [, bytes, name] = driveAutosaveEncryptedBytes.mock.calls[0];
    expect(name).toBe('Budget.xlsx');
    expect(await readPackageKind(bytes, 'sheets')).toBe('document');
  });

  it('keeps the template extension on rename', async () => {
    const result = await open('Budget.xltx', XLTX_MIME);
    const el = document.createElement('div');
    el.innerHTML = 'Q3 budget';
    await act(async () => {
      await result.current.updateTitle({ currentTarget: el } as unknown as React.FocusEvent<HTMLElement>);
    });
    expect(updateFile).toHaveBeenCalledWith('file-1', { name: 'Q3 budget.xltx' });
  });

  it('builds a template package for Export as template from a workbook', async () => {
    const result = await open('Budget.xlsx', XLSX_MIME);
    const bytes = await result.current.buildPackage('template');
    expect(await readPackageKind(bytes, 'sheets')).toBe('template');
  });
});
