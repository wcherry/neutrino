/**
 * Editing a deck before its stored content is in (issue #265).
 *
 * The editor mounts showing `makeDefaultPresentation()` while the `.pptx` is
 * downloaded, decrypted and parsed. An edit in that window used to go through
 * as an edit: the autosave wrote the default deck (plus the edit) over the
 * file two seconds later, and the load that landed after it marked the stored
 * deck as already saved — so it was never written back. Edits and saves now
 * wait for the load.
 *
 * The mocks are `flushOnLeave.test.tsx`'s, with the download held open.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import React from 'react';
import { act, render, screen, waitFor, fireEvent } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

/**
 * Two slides, so that "the stored deck" and "the default deck the editor shows
 * before the content query comes back" are told apart by the slide count alone.
 */
const STORED_DECK = JSON.stringify({
  slides: ['s1', 's2'].map((id) => ({
    id,
    background: { type: 'color', value: '#ffffff' },
    elements: [],
    notes: '',
    transition: 'fade',
  })),
  theme: { name: 'default' },
});

vi.mock('next/navigation', () => ({
  useSearchParams: () => ({ get: (k: string) => (k === 'id' ? 'deck-id' : null) }),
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
  useUser: () => ({ id: 'user-1', name: 'Tester' }),
  useAuth: () => ({ user: null, isLoading: false }),
}));

const mockAutosaveEncrypted = vi.fn(() => Promise.resolve({ contentVersion: 3 }));
/** The stored deck's bytes, held back until a test lets the download finish. */
const mockReadBytes = vi.fn((): Promise<Uint8Array> => new Promise(() => {}));
const mockSaveSlide = vi.fn(() => Promise.resolve());
const mockUpdateFile = vi.fn(() => Promise.resolve());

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
    saveSlide: (...args: unknown[]) => mockSaveSlide(...(args as [])),
  },
  driveReadBytes: () => mockReadBytes(),
  driveAutosaveEncryptedBytes: (...args: unknown[]) => mockAutosaveEncrypted(...(args as [])),
  mintFileKey: vi.fn(),
  canEncryptFor: vi.fn(() => Promise.resolve(true)),
  extractSlideText: vi.fn(() => ''),
  storageApi: {
    getFileMetadata: vi.fn(() =>
      Promise.resolve({ id: 'deck-id', name: 'Deck.pptx', mimeType: 'application/vnd.openxmlformats-officedocument.presentationml.presentation', contentVersion: 2 }),
    ),
    downloadFile: vi.fn(() => Promise.resolve(new Blob([STORED_DECK]))),
  },
  filesystemApi: { updateFile: (...args: unknown[]) => mockUpdateFile(...(args as [])) },
  encryptionApi: { getFileKey: vi.fn(() => Promise.resolve(null)) },
}));

vi.mock('@/lib/ooxmlContainer', () => ({
  // The stored bytes above stand in for ciphertext, so they are deliberately
  // not a package: the load decrypts exactly what does not open as one.
  looksLikeOoxml: () => false,
  // The deck's own model, packed inside the package — what the load prefers.
  readNeutrinoModel: vi.fn(() => Promise.resolve(STORED_DECK)),
  packNeutrinoModel: vi.fn((_deck: unknown, _app: string, content: string) =>
    Promise.resolve(new TextEncoder().encode(content)),
  ),
}));

vi.mock('../../app/(apps)/slides/editor/pptxExport', () => ({
  exportAsPptx: vi.fn(),
  exportAsPptxBytes: vi.fn(() => Promise.resolve(new Uint8Array())),
}));

vi.mock('@/lib/searchIndexUpdate', () => ({ indexOnSave: vi.fn() }));

vi.mock('@/app/(apps)/drive/ShareDialog', () => ({ ShareDialog: () => null }));

vi.mock('@/hooks/useSlidePresence', () => ({
  useSlidePresence: () => ({ remoteUsers: [], broadcastPresentation: vi.fn() }),
}));

const dek = new Uint8Array([1, 2, 3, 4]);

vi.mock('@/hooks/useEncryptedDocumentContent', () => ({
  useEncryptedDocumentContent: () => ({
    dekRef: { current: dek },
    dekResolved: true,
    isNewEncryption: false,
    awaitDek: async () => dek,
  }),
}));

// The stored deck is sealed, so it decrypts — which keeps the seal-on-open
// write (`newDeckIsSealed.test.tsx`) out of the way of the counts below.
vi.mock('@neutrino/e2e-crypto', () => ({
  decryptFile: vi.fn(() => new TextEncoder().encode(STORED_DECK)),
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


let releaseBytes: () => void;

beforeEach(() => {
  vi.clearAllMocks();
  mockReadBytes.mockImplementation(() => new Promise((resolve) => {
    releaseBytes = () => resolve(new TextEncoder().encode('stored pptx bytes'));
  }));
});

/** Open the editor and wait until the download is out and the default deck is showing. */
async function renderMidLoad() {
  const view = renderSlideEditor();
  await waitFor(() => expect(mockReadBytes).toHaveBeenCalled());
  await screen.findByText('Slides (1)');
  return view;
}

describe('SlideEditor — a deck that is still loading (issue #265)', () => {
  it('ignores an edit of the default deck, and never saves it', async () => {
    await renderMidLoad();

    fireEvent.click(screen.getByTitle('Add slide'));
    expect(screen.getByText('Slides (1)')).toBeInTheDocument();
    // Past the autosave debounce, with the download still out.
    await act(async () => { await new Promise((r) => setTimeout(r, 2300)); });
    expect(mockAutosaveEncrypted).not.toHaveBeenCalled();

    await act(async () => { releaseBytes(); });
    await screen.findByText('Slides (2)');
    expect(mockAutosaveEncrypted).not.toHaveBeenCalled();
  }, 10000);

  it('writes nothing when the user leaves mid-download', async () => {
    const { unmount } = await renderMidLoad();
    fireEvent.click(screen.getByTitle('Add slide'));

    act(() => { window.dispatchEvent(new Event('pagehide')); });
    unmount();
    await new Promise((r) => setTimeout(r, 100));

    expect(mockAutosaveEncrypted).not.toHaveBeenCalled();
  });

  it('takes edits, and saves them, once the stored deck is in', async () => {
    await renderMidLoad();
    await act(async () => { releaseBytes(); });
    await screen.findByText('Slides (2)');

    fireEvent.click(screen.getByTitle('Add slide'));
    await screen.findByText('Slides (3)');
    await waitFor(() => expect(mockAutosaveEncrypted).toHaveBeenCalledTimes(1), { timeout: 4000 });
  }, 10000);
});
