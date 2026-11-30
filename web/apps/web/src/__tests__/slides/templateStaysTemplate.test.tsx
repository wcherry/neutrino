/**
 * A PowerPoint template open in Slides is saved as itself (issue #235).
 *
 * pptxgenjs always writes a presentation, so without this every autosave would
 * turn a `.potx` into a package that says "presentation" — which PowerPoint
 * refuses to open under a template's name. The harness is `newDeckIsSealed`'s;
 * the package written here is a real (minimal) one, so what is checked is its
 * own content type.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import React from 'react';
import { render, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

vi.mock('next/navigation', () => ({
  useSearchParams: () => ({ get: (k: string) => (k === 'id' ? 'new-deck-id' : null) }),
  useRouter: () => ({ push: vi.fn(), back: vi.fn(), replace: vi.fn() }),
}));

vi.mock('@neutrino/ui', async (importOriginal) => ({
  // The real panels and rails; only the pieces these tests stand in for are replaced.
  ...(await importOriginal<typeof import('@neutrino/ui')>()),
  Button: ({ children, onClick }: { children: React.ReactNode; onClick?: () => void }) =>
    React.createElement('button', { onClick }, children),
  Toolbar: () => null,
  ToolbarGroup: () => null,
  ToolbarDivider: () => null,
  ToolbarButton: () => null,
  ToolbarSelect: () => null,
  FontSizeInput: () => null,
  ColorPickerPopover: () => null,
  ZoomSlider: () => null,
  ShareButton: () => null,
  HamburgerMenu: () => null,
  Modal: () => null,
  ModalHeader: () => null,
  ModalBody: () => null,
  useToast: () => ({ warning: vi.fn(), success: vi.fn(), error: vi.fn(), info: vi.fn() }),
}));

vi.mock('@neutrino/auth', () => ({
  // The editor is only reachable signed in, and the content load waits for a
  // real user — `dekResolved` alone goes true before auth has arrived.
  useUser: () => ({ id: 'user-1', name: 'Tester' }),
  useAuth: () => ({ user: null, isLoading: false }),
}));

const mockAutosaveEncrypted = vi.fn((..._args: unknown[]) => Promise.resolve({ contentVersion: 2 }));
const fileMeta = vi.hoisted(() => ({
  id: 'new-deck-id',
  name: 'Pitch.potx',
  mimeType: 'application/vnd.openxmlformats-officedocument.presentationml.template',
  contentVersion: 1,
}));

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
  slidesApi: {
    listThemes: vi.fn(() => Promise.resolve([])),
    saveSlide: vi.fn(() => Promise.resolve()),
  },
  // A record created a moment ago has no body at all.
  driveReadBytes: vi.fn(() => Promise.resolve(new Uint8Array())),
  driveAutosaveEncryptedBytes: (...args: unknown[]) => mockAutosaveEncrypted(...args),
  storageApi: {
    getFileMetadata: vi.fn(() => Promise.resolve({ ...fileMeta })),
    downloadFile: vi.fn(() => Promise.resolve(new Blob())),
  },
  filesystemApi: { updateFile: vi.fn(() => Promise.resolve()) },
  extractSlideText: vi.fn(() => ''),
  encryptionApi: { getFileKey: vi.fn(() => Promise.resolve(null)) },
}));

vi.mock('@/app/(apps)/drive/ShareDialog', () => ({ ShareDialog: () => null }));

vi.mock('@/lib/ooxmlContainer', async () => {
  const JSZip = (await import('jszip')).default;
  return {
    readNeutrinoModel: vi.fn(() => Promise.resolve(null)),
    // What pptxgenjs writes, in miniature: a presentation main part declared by override.
    packNeutrinoModel: vi.fn(async () => {
      const zip = new JSZip();
      zip.file('[Content_Types].xml',
        '<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">'
        + '<Override PartName="/ppt/presentation.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml"/></Types>');
      zip.file('ppt/presentation.xml', '<p:presentation/>');
      return zip.generateAsync({ type: 'uint8array' });
    }),
  };
});

vi.mock('../../app/(apps)/slides/editor/pptxExport', () => ({
  exportAsPptx: vi.fn(),
  exportAsPptxBytes: vi.fn(() => Promise.resolve(new Uint8Array())),
}));

vi.mock('@/hooks/useSlidePresence', () => ({
  useSlidePresence: () => ({ remoteUsers: [], broadcastPresentation: vi.fn() }),
}));

const dek = new Uint8Array([1, 2, 3, 4]);
/**
 * `dekRef` is shared so a test can decide *when* the key shows up. The real
 * load order is not "key, then content": the content query is gated on
 * `dekResolved`, which means "resolution finished", and for a brand-new file
 * the key is still being minted and PUT when the body is first read.
 */
const dekRef: { current: Uint8Array | null } = { current: dek };
const encryptionState = { isNewEncryption: true };

vi.mock('@/hooks/useEncryptedDocumentContent', () => ({
  useEncryptedDocumentContent: () => ({
    dekRef,
    dekResolved: true,
    isNewEncryption: encryptionState.isNewEncryption,
    // The content query awaits this rather than sampling `dekRef`, so that a
    // key still being minted is waited for instead of read as "no key".
    awaitDek: async () => dekRef.current,
  }),
}));

// The stored bytes are plaintext, so opening them with the DEK fails — which is
// exactly how the editor learns they were never sealed.
vi.mock('@neutrino/e2e-crypto', () => ({
  decryptFile: vi.fn(() => {
    throw new Error('not ciphertext');
  }),
  isUnlocked: () => true,
}));

vi.mock('@/hooks/useSpellCheck', () => ({ useSpellCheck: () => ({ spellCheck: false }) }));

vi.mock('@neutrino/sheet-embed', () => ({
  useSheetPasteInterceptor: () => ({ handlePaste: vi.fn(), dialogState: null }),
  PasteChoiceDialog: () => null,
}));

vi.mock('../../app/(apps)/slides/editor/InsertSheetDialog', () => ({ InsertSheetDialog: () => null }));
vi.mock('@/components/InsertImageDialog', () => ({ InsertImageDialog: () => null }));
vi.mock('../../app/(apps)/slides/editor/InsertDiagramDialog', () => ({
  InsertDiagramDialog: () => null,
}));
vi.mock('../../app/(apps)/slides/editor/pptxImport', () => ({ importFromPptx: vi.fn() }));
vi.mock('../../app/(apps)/slides/editor/page.module.css', () => ({
  default: new Proxy({}, { get: (_, k) => String(k) }),
}));

import { SlideEditor } from '../../app/(apps)/slides/editor/SlideEditor';

function renderSlideEditor() {
  const qc = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity } },
  });
  return render(
    React.createElement(QueryClientProvider, { client: qc }, React.createElement(SlideEditor)),
  );
}

import { readPackageKind } from '@/lib/ooxml/packageKind';

beforeEach(() => {
  vi.clearAllMocks();
  encryptionState.isNewEncryption = true;
  dekRef.current = dek;
});

describe('SlideEditor — saving a PowerPoint template', () => {
  it('keeps the package a template, under its .potx name', async () => {
    fileMeta.name = 'Pitch.potx';
    fileMeta.mimeType = 'application/vnd.openxmlformats-officedocument.presentationml.template';
    renderSlideEditor();

    await waitFor(() => expect(mockAutosaveEncrypted).toHaveBeenCalled(), { timeout: 3000 });
    const [, bytes, filename] = mockAutosaveEncrypted.mock.calls[0] as unknown as [string, Uint8Array, string];
    expect(filename).toBe('Pitch.potx');
    expect(await readPackageKind(bytes, 'slides')).toBe('template');
  });

  it('leaves a presentation a presentation', async () => {
    fileMeta.name = 'Pitch.pptx';
    fileMeta.mimeType = 'application/vnd.openxmlformats-officedocument.presentationml.presentation';
    renderSlideEditor();

    await waitFor(() => expect(mockAutosaveEncrypted).toHaveBeenCalled(), { timeout: 3000 });
    const [, bytes, filename] = mockAutosaveEncrypted.mock.calls[0] as unknown as [string, Uint8Array, string];
    expect(filename).toBe('Pitch.pptx');
    expect(await readPackageKind(bytes, 'slides')).toBe('document');
  });
});
