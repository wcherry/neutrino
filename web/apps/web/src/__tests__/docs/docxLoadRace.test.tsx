/**
 * Typing into a `.docx` before its stored content is in (issue #265).
 *
 * The editor mounts with an empty placeholder paragraph and the stored body is
 * put in once it has been downloaded and decrypted. Before the fix, keys typed
 * in that window went into the placeholder and from there over the file. These
 * pin the gate, and what DocEditor hands `useLiveFile`, which does the loading
 * and saving and has tests of its own.
 *
 * The mocks are `officeMode.test.tsx`'s, with a stand-in editor in place of
 * `useEditor() === null` so the load path has something to apply to.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import React from 'react';
import { render, screen, waitFor, act } from '@testing-library/react';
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

/** Live editing, stood in for: `kind` is what DocEditor gave it, for the test to open a file with. */
const live = vi.hoisted(() => ({
  kind: null as unknown as { open: (f: unknown) => LiveDocLike; onOpen: (d: LiveDocLike) => void; take: (d: LiveDocLike) => Pack },
  canEdit: true,
}));
type LiveDocLike = { ydoc: unknown; layout: { toJSON: () => Record<string, unknown> }; writeLayout: (c: object, o?: unknown) => void };
type Pack = (dek: Uint8Array, stamp: object, check: object) => Promise<unknown>;
vi.mock('@/hooks/useLiveFile', () => ({
  useLiveFile: (_id: string, _kind: unknown) => {
    live.kind = _kind as typeof live.kind;
    return {
      status: { state: 'ready' }, canEdit: live.canEdit, mayEdit: () => live.canEdit, hasUnsaved: () => false,
      save: vi.fn(async () => {}), saveAs: vi.fn(async () => {}), touch: vi.fn(), presenceChanged: vi.fn(),
      isSaving: false, isDirty: false, peers: [],
      guard: { inConflict: () => false, conflict: null },
    };
  },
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
  readLiveState: () => Promise.resolve(null),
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
const mockWriteDocx = vi.fn((..._a: unknown[]) => Promise.resolve(new Uint8Array([1, 2, 3])));
vi.mock('@/lib/ooxml/docx/write', () => ({ writeDocx: (...a: unknown[]) => mockWriteDocx(...a) }));
const collaboration = vi.hoisted(() => ({ documents: [] as unknown[] }));
vi.mock('@tiptap/extension-collaboration', () => ({
  default: { configure: (o: { document: unknown }) => { collaboration.documents.push(o.document); return {}; } },
}));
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
    get extensionManager() {
      return { extensions: [{ name: 'collaboration', options: { document: collaboration.documents.at(-1) } }] };
    },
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

// ---------------------------------------------------------------------------
// Module imports — after all vi.mock() calls
// ---------------------------------------------------------------------------

import * as Y from 'yjs';
import { LiveDoc } from '../../app/(apps)/docs/editor/live/liveDoc';
import { DocEditor } from '../../app/(apps)/docs/editor/DocEditor';

function renderDocEditor() {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
  return render(React.createElement(QueryClientProvider, { client: qc }, React.createElement(DocEditor)));
}

function placeholderText(): string {
  const p = placeholder.options?.placeholder;
  return typeof p === 'function' ? p() : String(p);
}

function openFile() {
  const seeded = new LiveDoc();
  seeded.writeLayout({ watermarkText: 'DRAFT' });
  const doc = live.kind.open({ state: Y.encodeStateAsUpdate(seeded.ydoc) });
  act(() => live.kind.onOpen(doc));
  return doc;
}

describe('DocEditor — no edits before the stored content is in (issue #265)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    editorLog.options = null;
    editorLog.setEditable = [];
    live.canEdit = true;
    mockGetFileInfo.mockResolvedValue({ id: 'test-doc-id', name: 'report.docx', mimeType: DOCX_MIME });
  });

  it('is read-only, and says it is loading, until the body is in', async () => {
    renderDocEditor();
    await waitFor(() => expect(mockGetFileInfo).toHaveBeenCalled());
    expect(editorLog.options?.editable).toBe(false);
    expect(editorLog.editable).toBe(false);
    expect(placeholder.options?.showOnlyWhenEditable).toBe(false);
    expect(placeholderText()).toBe('Loading document…');

    openFile();
    await waitFor(() => expect(editorLog.editable).toBe(true));
    expect(editorLog.setEditable).toEqual([true]);
    expect(placeholderText()).toBe('Start typing…');
  });

  it('stays read-only for somebody who may only view it', async () => {
    live.canEdit = false;
    renderDocEditor();
    openFile();
    await act(async () => {});
    expect(editorLog.editable).toBe(false);
  });

  it('opens the file in the document the editor shows, and a rewritten one in another', () => {
    renderDocEditor();
    const first = openFile();
    expect(collaboration.documents.at(-1)).toBe(first.ydoc);
    const second = openFile();
    expect(second.ydoc).not.toBe(first.ydoc);
    expect(collaboration.documents.at(-1)).toBe(second.ydoc);
  });

  it('shows and saves a setting somebody else changed', async () => {
    renderDocEditor();
    await screen.findByTestId('editor-content');
    const doc = openFile();
    act(() => doc.writeLayout({ watermarkText: 'FINAL' }, 'somebody else'));
    const stamp = { epoch: 1 };
    await live.kind.take(doc)(new Uint8Array(32), stamp, { expectedContentVersion: 1 });
    expect(mockWriteDocx).toHaveBeenCalledWith(
      expect.objectContaining({ meta: expect.objectContaining({ watermarkText: 'FINAL' }) }),
      expect.objectContaining({ live: stamp }),
    );
    expect(mockAutosaveBytes).toHaveBeenCalledWith('test-doc-id', expect.any(Uint8Array), 'report.docx', expect.any(Uint8Array), { expectedContentVersion: 1 }, expect.anything());
    expect(document.body.textContent).toContain('FINAL');
  });
});
