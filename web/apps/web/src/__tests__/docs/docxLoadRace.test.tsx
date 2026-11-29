/**
 * Typing into a `.docx` before its stored content is in (issue #265).
 *
 * The editor mounts with an empty placeholder paragraph and the stored body is
 * written in once it has been downloaded and decrypted. Before the fix, keys
 * typed in that window went into the placeholder, the load then skipped the
 * stored body as "unsaved changes", and the next autosave wrote the typed text
 * over the file. These pin the gate: the editor is read-only and says it is
 * loading until the body is applied, an update in that window does not count as
 * an edit, and the stored body is applied regardless.
 *
 * The mocks are `officeMode.test.tsx`'s, with a stand-in editor in place of
 * `useEditor() === null` so the load path has something to apply to.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import React from 'react';
import { render, waitFor, act } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

// ---------------------------------------------------------------------------
// All vi.mock() calls before the module under test is imported.
// ---------------------------------------------------------------------------

const DOCX_MIME = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';

vi.mock('next/navigation', () => ({
  useSearchParams: () => ({ get: (k: string) => (k === 'id' ? 'test-doc-id' : null) }),
  useRouter: () => ({ push: vi.fn(), back: vi.fn(), replace: vi.fn() }),
}));

// A stable handle, so a test can assert the editor did *not* report a failure.
const mockToastError = vi.fn();

vi.mock('@neutrino/ui', async (importOriginal) => ({
  // The real panels and rails; only the pieces these tests stand in for are replaced.
  ...(await importOriginal<typeof import('@neutrino/ui')>()),
  Spinner: ({ overlay }: { overlay?: boolean }) =>
    React.createElement('div', { 'data-testid': 'spinner', 'data-overlay': overlay }),
  useToast: () => ({ warning: vi.fn(), success: vi.fn(), error: mockToastError, info: vi.fn() }),
  ShareButton: () => null,
  ZoomSlider: () => null,
}));

vi.mock('@/hooks/useEncryptedDocumentContent', () => ({
  useEncryptedDocumentContent: () => ({
    dekRef: { current: null },
    dekResolved: true,
    // A key to save with, so a save that should not happen would reach the
    // write. The stored bytes are read as they are, as for a first upload.
    isNewEncryption: true,
    // The office read waits on the resolution rather than sampling the ref —
    // see `readOfficeBytes`. These documents are unencrypted, so it settles on
    // no key, which is the "read the stored bytes as they are" branch.
    awaitDek: async () => new Uint8Array(32),
    autosave: vi.fn(),
    createVersion: vi.fn(),
    isAutosaving: false,
    isCreatingVersion: false,
    autosaveError: null,
    createVersionError: null,
  }),
}));

// ---------------------------------------------------------------------------
// The API mock is declared with `let` handles so each test can reconfigure
// getDoc / getFileInfo behavior per-scenario.
// ---------------------------------------------------------------------------

const mockGetFileInfo = vi.fn();
const mockDownloadFile = vi.fn();
/**
 * The office load path reads through `driveReadBytes`, not `downloadFile`
 * directly: a document that has just been created has no body at all, and the
 * download endpoint answers that with 409 `NO_CONTENT`. See the empty-document
 * test at the bottom of this file.
 */
const mockReadBytes = vi.fn();

vi.mock('@/lib/api', () => ({
  DEFAULT_PAGE_SETUP: {
    marginTop: 72, marginBottom: 72, marginLeft: 72, marginRight: 72,
    orientation: 'portrait', pageSize: 'letter',
  },
  // Declared inline (not referencing an outer-scope variable) so it is safe
  // under Vitest's vi.mock hoisting to the top of the file.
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
  docsApi: {
    autosaveEncryptedContent: vi.fn(() => Promise.resolve()),
    saveDoc: vi.fn(() => Promise.resolve()),
  },
  driveReadContent: vi.fn(() => Promise.resolve('')),
  driveReadBytes: (...args: unknown[]) => mockReadBytes(...args),
  driveCreateVersion: vi.fn(() => Promise.resolve()),
  driveCreateEncryptedVersion: vi.fn(() => Promise.resolve()),
  driveAutosaveEncryptedContent: vi.fn(() => Promise.resolve()),
  driveAutosaveEncryptedBytes: (...args: unknown[]) => mockAutosaveBytes(...args),
  driveCreateEncryptedVersionBytes: vi.fn(() => Promise.resolve({})),
  storageApi: {
    // The office fallback reads `/info`, which resolves the file for anyone
    // with a role on it — `getFileMetadata` is scoped to the owner alone.
    getFileInfo: (...args: unknown[]) => mockGetFileInfo(...args),
    getFileMetadata: vi.fn(),
    downloadFile: (...args: unknown[]) => mockDownloadFile(...args),
    uploadFile: vi.fn(() => Promise.resolve()),
  },
}));

vi.mock('@neutrino/e2e-crypto', () => ({
  decryptFile: vi.fn(),
}));

vi.mock('@/hooks/useSpellCheck', () => ({ useSpellCheck: () => ({ spellCheck: false }) }));
vi.mock('@/hooks/useNspell', () => ({ useNspell: () => null }));
vi.mock('@/hooks/useAiSettings', () => ({
  useAiSettings: () => ({ getProviderOptions: () => ({ provider: 'openai', apiKey: '' }) }),
}));
vi.mock('@/hooks/usePresence', () => ({
  // The room is synced and empty: the stored file is the body to load.
  usePresence: () => ({ remoteUsers: [], isConnected: false, syncReady: true, isLocalWriter: true }),
}));

vi.mock('@neutrino/auth', () => ({
  authApi: { getProfile: vi.fn(() => Promise.resolve({ name: 'Test' })) },
  useAuth: () => ({ user: null, isLoading: false }),
  useUser: () => null,
}));

vi.mock('@neutrino/sheet-embed', () => ({
  useSheetPasteInterceptor: () => ({ handlePaste: vi.fn(), dialogState: null }),
  PasteChoiceDialog: () => null,
}));

/**
 * The legacy OOXML container (issue #127). A `.docx` saved before the docx
 * writer was complete carries the editor's own model beside a Word document
 * that was only a projection of it, so the load path still prefers that model
 * where it exists. Nothing writes one any more. `readModel` is a handle so a
 * test can put the editor on either side of that fork; the container itself is
 * covered by `__tests__/ooxml/container.test.ts`.
 */
const mockReadNeutrinoModel = vi.fn((): Promise<string | null> => Promise.resolve(null));
vi.mock('@/lib/ooxmlContainer', () => ({
  readNeutrinoModel: () => mockReadNeutrinoModel(),
  looksLikeOoxml: () => true,
}));

/**
 * The docx parser, dynamically imported by the load path. Mocked rather than
 * run, because these tests hand the editor a Blob of `'fake docx bytes'` — the
 * parser's own behaviour on a real package is `__tests__/ooxml/`'s job.
 */
const mockReadDocx = vi.fn((): Promise<{ doc: object; meta: object }> => Promise.resolve({
  doc: { type: 'doc', content: [] },
  meta: { pageSetup: { pageSize: 'letter' } },
}));
vi.mock('@/lib/ooxml/docx/read', () => ({ readDocx: () => mockReadDocx() }));
vi.mock('@/lib/ooxml/docx/write', () => ({ writeDocx: () => Promise.resolve(new Uint8Array([1, 2, 3])) }));
vi.mock('@/lib/ooxml/docx/images', () => ({ collectImageBytes: () => Promise.resolve([]) }));

// The editor pulls in custom extensions from @/lib/extensions, which build on
// Extension/Node/Mark at module scope — so those have to exist on the mock even
// though no real editor is instantiated here.
vi.mock('@tiptap/react', () => {
  // `configure` is part of the surface too: DocEditor configures its own
  // extensions (PaginationExtension takes the page-count callback that way).
  const made = (config?: unknown) => ({ config, extend: () => stub, configure: () => made(config) });
  const stub = { create: made, extend: () => stub, configure: () => made(undefined) };
  return {
    // The stand-in editor (below) and the options DocEditor built it with.
    useEditor: (options: EditorOptions) => {
      const [ed] = React.useState(() => makeFakeEditor(options));
      return ed;
    },
    EditorContent: () => React.createElement('div', { 'data-testid': 'editor-content' }),
    Extension: stub,
    Node: stub,
    Mark: stub,
    mergeAttributes: (...objs: Record<string, unknown>[]) => Object.assign({}, ...objs),
    NodeViewWrapper: ({ children }: { children?: React.ReactNode }) =>
      React.createElement('div', null, children),
    ReactNodeViewRenderer: () => () => null,
  };
});

vi.mock('next/dynamic', () => ({ default: () => () => null }));

vi.mock('../../app/(apps)/docs/editor/Toolbar', () => ({ Toolbar: () => null }));
vi.mock('../../app/(apps)/docs/editor/MenuBar', () => ({ HamburgerMenu: () => null }));
vi.mock('../../app/(apps)/docs/editor/DocOutline', () => ({ DocOutline: () => null }));
vi.mock('../../app/(apps)/docs/editor/HeaderFooterModal', () => ({ HeaderFooterModal: () => null }));
vi.mock('../../app/(apps)/docs/editor/WatermarkModal', () => ({ WatermarkModal: () => null }));
vi.mock('../../app/(apps)/docs/editor/ThemeModal', () => ({ ThemeModal: () => null }));
vi.mock('../../app/(apps)/docs/editor/ParagraphStylesModal', () => ({ ParagraphStylesModal: () => null }));
vi.mock('../../app/(apps)/docs/editor/ImagePropertiesModal', () => ({ ImagePropertiesModal: () => null }));
vi.mock('../../app/(apps)/docs/editor/TableCellModal', () => ({ TableCellModal: () => null }));
vi.mock('../../app/(apps)/docs/editor/EditorContextMenu', () => ({ EditorContextMenu: () => null }));
vi.mock('../../app/(apps)/docs/editor/FindReplaceBar', () => ({ FindReplaceBar: () => null }));
vi.mock('../../app/(apps)/docs/editor/AiPanel', () => ({ AiPanel: () => null }));
vi.mock('../../app/(apps)/docs/editor/ChangeToneDialog', () => ({ ChangeToneDialog: () => null }));
vi.mock('../../app/(apps)/docs/editor/PresenceBar', () => ({ PresenceBar: () => null }));
vi.mock('../../app/(apps)/docs/editor/TrackChangesBar', () => ({ TrackChangesBar: () => null }));
vi.mock('../../app/(apps)/docs/editor/DocComparePanel', () => ({ DocComparePanel: () => null }));
vi.mock('@/components/VersionHistoryPanel', () => ({ VersionHistoryPanel: () => null }));
vi.mock('@/components/CommentsPanel', () => ({ CommentsPanel: () => null }));
vi.mock('@/components/SaveAsDialog', () => ({ SaveAsDialog: () => null }));
vi.mock('@/app/(apps)/drive/ShareDialog', () => ({ ShareDialog: () => null }));
vi.mock('./InsertDiagramDialog', () => ({ InsertDiagramDialog: () => null }));
vi.mock('../../app/(apps)/docs/editor/InsertDiagramDialog', () => ({ InsertDiagramDialog: () => null }));

vi.mock('@/lib/SheetEmbedExtension', () => ({ SheetEmbedExtension: {} }));
vi.mock('@/lib/extensions/DiagramEmbedExtension', () => ({ DiagramEmbedExtension: {} }));
vi.mock('@/lib/extensions/FootnoteExtension', () => ({
  FootnoteExtension: {},
  getFootnoteItems: () => [],
  FootnoteRegistry: { set: vi.fn() },
}));
vi.mock('@/lib/extensions/CrossRefExtension', () => ({ CrossRefExtension: {} }));
vi.mock('@/lib/extensions/TableOfContentsExtension', () => ({ TableOfContentsExtension: {} }));
vi.mock('@/lib/extensions/SectionBreakExtension', () => ({ SectionBreakExtension: {} }));
vi.mock('@/lib/extensions/ColumnLayoutExtension', () => ({ ColumnLayoutExtension: {} }));
vi.mock('@/lib/extensions/SubSuperExtension', () => ({ Superscript: {}, Subscript: {} }));
vi.mock('@/lib/extensions/IndentExtension', () => ({ IndentExtension: {} }));
vi.mock('@/lib/extensions/ListStyleExtension', () => ({ ListStyleExtension: {} }));
vi.mock('@/lib/extensions/AdvancedTableCellExtension', () => ({ AdvancedTableCell: {} }));
vi.mock('@/lib/extensions/AdvancedImageExtension', () => ({ AdvancedImage: { configure: () => ({}) } }));
vi.mock('@/lib/extensions/FindReplaceExtension', () => ({ FindReplaceExtension: {} }));
vi.mock('@/lib/extensions/GrammarCheckExtension', () => ({
  GrammarCheckExtension: {},
  getGrammarIssueAt: () => null,
}));
vi.mock('@/lib/extensions/SpellCheckExtension', () => ({ SpellCheckExtension: {} }));
vi.mock('@/lib/extensions/RemoteCursorsExtension', () => ({ RemoteCursorsExtension: {} }));
vi.mock('@/lib/extensions/TrackChangesExtension', () => ({
  TrackChangesExtension: {},
  isSuggestingMode: () => false,
}));
vi.mock('@tiptap/starter-kit', () => ({ default: { configure: () => ({}) } }));
vi.mock('@tiptap/extension-paragraph', () => ({ default: { extend: () => ({ addAttributes: () => ({}) }) } }));
vi.mock('@tiptap/extension-underline', () => ({ default: {} }));
vi.mock('@tiptap/extension-text-style', () => ({ default: {} }));
vi.mock('@tiptap/extension-color', () => ({ Color: {} }));
vi.mock('@tiptap/extension-font-family', () => ({ default: {} }));
vi.mock('@tiptap/extension-text-align', () => ({ default: { configure: () => ({}) } }));
vi.mock('@tiptap/extension-table', () => ({ default: { configure: () => ({}) } }));
vi.mock('@tiptap/extension-table-row', () => ({ default: {} }));
vi.mock('@tiptap/extension-table-cell', () => ({ default: {} }));
vi.mock('@tiptap/extension-table-header', () => ({ default: {} }));
vi.mock('@tiptap/extension-image', () => ({ default: { configure: () => ({}) } }));
vi.mock('@tiptap/extension-link', () => ({ default: { configure: () => ({}) } }));
vi.mock('@tiptap/extension-placeholder', () => ({
  default: { configure: (opts: PlaceholderOptions) => { placeholder.options = opts; return {}; } },
}));
vi.mock('@tiptap/extension-character-count', () => ({ default: {} }));
vi.mock('@tiptap/extension-highlight', () => ({ default: { configure: () => ({}) } }));

vi.mock('../../app/(apps)/docs/editor/page.module.css', () => ({
  default: new Proxy({}, { get: (_, k) => String(k) }),
}));
vi.mock('../../app/(apps)/docs/editor/remoteCursors.css', () => ({}));


// ---------------------------------------------------------------------------
// The stand-in editor
// ---------------------------------------------------------------------------

type EditorOptions = {
  editable?: boolean;
  onUpdate?: (p: { editor: unknown }) => void;
};
type PlaceholderOptions = { placeholder: string | (() => string); showOnlyWhenEditable?: boolean };

const placeholder = vi.hoisted(() => ({ options: null as PlaceholderOptions | null }));
const mockAutosaveBytes = vi.fn();

/** What the editor was built with, and what has been done to it since. */
const editorLog = vi.hoisted(() => ({
  options: null as EditorOptions | null,
  instance: null as unknown,
  editable: true,
  setContent: [] as unknown[],
  setEditable: [] as boolean[],
}));

/**
 * An editor that records what the load does to it and answers everything else
 * DocEditor asks with something inert: any unknown property is a function that
 * returns another such object, so `editor.chain().focus().run()` and
 * `editor.storage.x.y()` work without listing them all.
 */
function inert(): unknown {
  const fn = () => proxy;
  const proxy: unknown = new Proxy(fn, {
    get: (_t, key) => {
      if (key === 'then') return undefined;
      if (key === Symbol.toPrimitive) return () => 0;
      if (key === Symbol.iterator) return [][Symbol.iterator].bind([]);
      return proxy;
    },
    apply: () => proxy,
  });
  return proxy;
}

function makeFakeEditor(options: EditorOptions) {
  editorLog.options = options;
  editorLog.editable = options.editable ?? true;
  const known: Record<PropertyKey, unknown> = {
    commands: new Proxy({}, {
      get: (_t, key) => key === 'setContent'
        ? (doc: unknown) => { editorLog.setContent.push(doc); return true; }
        : () => true,
    }),
    setEditable: (v: boolean) => { editorLog.setEditable.push(v); editorLog.editable = v; },
    getJSON: () => ({ type: 'doc', content: [] }),
    getText: () => '',
    getHTML: () => '',
    schema: { nodeFromJSON: (j: unknown) => ({ toJSON: () => j }) },
    on: () => undefined,
    off: () => undefined,
    isDestroyed: false,
  };
  const rest = inert() as Record<PropertyKey, unknown>;
  editorLog.instance = new Proxy(known, {
    get: (t, key) => {
      if (key === 'isEditable') return editorLog.editable;
      if (key in t) return t[key];
      if (key === 'then') return undefined;
      return rest[key];
    },
  });
  return editorLog.instance;
}

/** What DocEditor's `onUpdate` hears for a keystroke or a toolbar command. */
function reportUpdate() {
  act(() => { editorLog.options?.onUpdate?.({ editor: editorLog.instance }); });
}

// ---------------------------------------------------------------------------
// Module imports — after all vi.mock() calls
// ---------------------------------------------------------------------------

import { DocEditor } from '../../app/(apps)/docs/editor/DocEditor';

const STORED = { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Stored text' }] }] };

function renderDocEditor() {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
  return render(React.createElement(QueryClientProvider, { client: qc }, React.createElement(DocEditor)));
}

function placeholderText(): string {
  const p = placeholder.options?.placeholder;
  return typeof p === 'function' ? p() : String(p);
}

/** The stored bytes, held back until the test lets the download finish. */
let releaseBytes: () => void;

describe('DocEditor — no edits before the stored content is in (issue #265)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    editorLog.options = null;
    editorLog.setContent = [];
    editorLog.setEditable = [];
    mockReadNeutrinoModel.mockResolvedValue(null);
    mockReadDocx.mockResolvedValue({ doc: STORED, meta: { pageSetup: { pageSize: 'letter' } } });
    mockGetFileInfo.mockResolvedValue({ id: 'test-doc-id', name: 'report.docx', mimeType: DOCX_MIME });
    mockReadBytes.mockImplementation(() => new Promise((resolve) => {
      releaseBytes = () => resolve(new TextEncoder().encode('fake docx bytes'));
    }));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('is read-only, and says it is loading, until the body is applied', async () => {
    renderDocEditor();
    await waitFor(() => expect(mockReadBytes).toHaveBeenCalled());

    expect(editorLog.options?.editable).toBe(false);
    expect(editorLog.editable).toBe(false);
    expect(placeholder.options?.showOnlyWhenEditable).toBe(false);
    expect(placeholderText()).toBe('Loading document…');

    await act(async () => { releaseBytes(); });
    await waitFor(() => expect(editorLog.setContent).toEqual([STORED]));
    await waitFor(() => expect(editorLog.editable).toBe(true));
    expect(editorLog.setEditable).toEqual([true]);
    expect(placeholderText()).toBe('Start typing…');
  });

  it('applies the stored body even when the editor changed while it was loading', async () => {
    renderDocEditor();
    await waitFor(() => expect(mockReadBytes).toHaveBeenCalled());

    // What a keystroke or a toolbar command would report before the gate. It
    // must not count as an unsaved edit, or the load skips the stored body.
    reportUpdate();

    await act(async () => { releaseBytes(); });
    await waitFor(() => expect(editorLog.setContent).toEqual([STORED]));
  });

  it('never saves what the editor held before the body was in', async () => {
    renderDocEditor();
    await waitFor(() => expect(mockReadBytes).toHaveBeenCalled());

    vi.useFakeTimers();
    reportUpdate();
    // Past the autosave delay, and leaving the page, with the download still out.
    act(() => { vi.advanceTimersByTime(5000); });
    act(() => { window.dispatchEvent(new Event('pagehide')); });
    vi.useRealTimers();

    expect(mockAutosaveBytes).not.toHaveBeenCalled();
  });

  it('saves an edit once the body is in', async () => {
    renderDocEditor();
    await waitFor(() => expect(mockReadBytes).toHaveBeenCalled());
    await act(async () => { releaseBytes(); });
    await waitFor(() => expect(editorLog.editable).toBe(true));

    // The same update as above, now after the load: this one is an edit, and is
    // saved. (The stand-in reports an empty body, which differs from the stored
    // one, so the "nothing changed" check lets it through.) It shows the
    // harness can see a save, which the test above relies on.
    reportUpdate();
    await waitFor(() => expect(mockAutosaveBytes).toHaveBeenCalled(), { timeout: 4000 });
  }, 10000);
});
