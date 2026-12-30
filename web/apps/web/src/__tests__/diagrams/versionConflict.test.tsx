/**
 * A diagram changed somewhere else while it was open (issue #413). The mocks are
 * `autosaveEncryptionWarning.test.tsx`'s.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import React from 'react';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

// ---------------------------------------------------------------------------
// All vi.mock() calls must be declared before any imports of the module under
// test so that Vitest's hoisting can process them correctly.
// ---------------------------------------------------------------------------

vi.mock('next/navigation', () => ({
  useSearchParams: () => ({ get: (k: string) => (k === 'id' ? 'test-diagram-id' : null) }),
  useRouter: () => ({ push: vi.fn(), back: vi.fn(), replace: vi.fn() }),
}));

const mockWarning = vi.fn();
const exitEditor = vi.fn();
const save = vi.fn();
const DEK = new Uint8Array(32);

vi.mock('@/lib/editorReturn', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  useEditorExit: () => exitEditor,
}));

vi.mock('@neutrino/ui', async (importOriginal) => ({
  // The real panels and rails; only the pieces these tests stand in for are replaced.
  ...(await importOriginal<typeof import('@neutrino/ui')>()),
  Spinner: () => React.createElement('div', { 'data-testid': 'spinner' }),
  Button: ({ children, onClick }: { children?: React.ReactNode; onClick?: () => void }) =>
    React.createElement('button', { onClick }, children),
  useToast: () => ({
    warning: mockWarning,
    success: vi.fn(),
    error: vi.fn(),
    info: vi.fn(),
  }),
}));

vi.mock('@neutrino/api-diagrams', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  diagramsApi: {
    getDiagram: vi.fn(() =>
      Promise.resolve({
        id: 'test-diagram-id',
        title: 'Test',
        contentUrl: null,
        contentVersion: 1,
        format: 'diagram',
        contentWriteUrl: null,
        folderId: null,
        createdAt: '',
        updatedAt: '',
      })
    ),
    autosaveEncryptedContent: (...a: unknown[]) => save(...a),
    autosaveContent: vi.fn(() => Promise.resolve()),
    saveDiagram: vi.fn(() => Promise.resolve()),
  },
}));

vi.mock('@neutrino/auth', () => ({
  authApi: {
    getProfile: vi.fn(() => Promise.resolve({ name: 'Test User' })),
  },
  useUser: () => ({ id: 'user-1', name: 'Test User' }),
}));

vi.mock('@neutrino/e2e-crypto', () => ({
  decryptFile: vi.fn(),
}));

vi.mock('@/lib/api', () => ({
  storageApi: {
    downloadFile: vi.fn(() => Promise.resolve(new Blob())),
  },
}));

vi.mock('@/hooks/useEncryptedDocumentContent', () => ({
  useEncryptedDocumentContent: () => ({
    dekRef: { current: DEK },
    dekResolved: true,
    autosave: vi.fn(),
    createVersion: vi.fn(),
    isAutosaving: false,
    isCreatingVersion: false,
    autosaveError: null,
    createVersionError: null,
  }),
}));

vi.mock('../../app/(apps)/diagrams/editor/hooks/useDiagramEditor', () => ({
  useDiagramEditor: () => ({
    document: {
      version: 1,
      pages: [
        {
          id: 'page-1',
          name: 'Page 1',
          shapes: [],
          connectors: [],
          gridEnabled: true,
          gridSize: 20,
          snapEnabled: true,
        },
      ],
      viewport: { x: 0, y: 0, zoom: 1 },
    },
    canUndo: true,
    canRedo: false,
    activePageIndex: 0,
    setDocument: vi.fn(),
    undo: vi.fn(),
    redo: vi.fn(),
    reset: vi.fn(),
    addShape: vi.fn(() => 'shape-new'),
    updateShape: vi.fn(),
    deleteShapes: vi.fn(),
    removeShapes: vi.fn(),
    duplicateShapes: vi.fn(() => []),
    addConnector: vi.fn(),
    updateConnector: vi.fn(),
    deleteConnectors: vi.fn(),
    removeConnectors: vi.fn(),
    addPage: vi.fn(),
    deletePage: vi.fn(),
    removePage: vi.fn(),
    renamePage: vi.fn(),
    movePage: vi.fn(),
    setActivePage: vi.fn(),
    setViewport: vi.fn(),
    addStroke: vi.fn(),
    deleteStrokes: vi.fn(),
    removeStrokes: vi.fn(),
    applyLayout: vi.fn(),
    runLayout: vi.fn(),
    align: vi.fn(),
    distribute: vi.fn(),
    bringForward: vi.fn(),
    sendBackward: vi.fn(),
    bringToFront: vi.fn(),
    sendToBack: vi.fn(),
    importData: vi.fn(),
    updateDataBinding: vi.fn(),
    updateConditionalRules: vi.fn(),
  }),
}));

vi.mock('../../app/(apps)/diagrams/editor/hooks/useDiagramCollab', () => ({
  useDiagramCollab: () => ({
    remoteUsers: [],
    isConnected: false,
    sendCursor: vi.fn(),
    sendCursorMove: vi.fn(),
    sendSelectionChange: vi.fn(),
    sendPresence: vi.fn(),
    broadcastDocument: vi.fn(),
  }),
}));

vi.mock('../../app/(apps)/diagrams/editor/DiagramCanvas', () => ({
  DiagramCanvas: () => React.createElement('div', { 'data-testid': 'diagram-canvas' }),
}));

vi.mock('../../app/(apps)/diagrams/editor/DiagramToolbar', () => ({
  DiagramToolbar: ({ onBack }: { onBack: () => void }) =>
    React.createElement('button', { onClick: onBack }, 'Back'),
}));

vi.mock('../../app/(apps)/diagrams/editor/ShapePanel', () => ({
  ShapePanel: () => React.createElement('div', { 'data-testid': 'shape-panel' }),
}));

vi.mock('../../app/(apps)/diagrams/editor/PropertiesPanel', () => ({
  PropertiesPanel: () => React.createElement('div', { 'data-testid': 'properties-panel' }),
}));

vi.mock('../../app/(apps)/diagrams/editor/PagePanel', () => ({
  PagePanel: () => React.createElement('div', { 'data-testid': 'page-panel' }),
}));

vi.mock('../../app/(apps)/diagrams/editor/collab/CommentsPanel', () => ({
  CommentsPanel: () => React.createElement('div', { 'data-testid': 'comments-panel' }),
}));

vi.mock('../../app/(apps)/diagrams/editor/collab/PresenceBar', () => ({
  PresenceBar: () => React.createElement('div', { 'data-testid': 'presence-bar' }),
}));

vi.mock('../../app/(apps)/diagrams/editor/data/DataPanel', () => ({
  DataPanel: () => React.createElement('div', { 'data-testid': 'data-panel' }),
}));

vi.mock('../../app/(apps)/diagrams/editor/DiagramEditor.module.css', () => ({
  default: new Proxy({}, { get: (_, k) => String(k) }),
}));

vi.mock('../../app/(apps)/diagrams/editor/shapes/ShapeLibrary', () => ({
  DEFAULT_SHAPES: [],
  SHAPE_LIBRARY: [],
}));

// ---------------------------------------------------------------------------
// Module import — after all vi.mock() calls
// ---------------------------------------------------------------------------

import { ApiClientError } from '@neutrino/api-core';
import { DiagramEditor } from '../../app/(apps)/diagrams/editor/DiagramEditor';

// ---------------------------------------------------------------------------
// Test helpers
// ---------------------------------------------------------------------------

function makeWrapper() {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  return function Wrapper({ children }: { children: React.ReactNode }) {
    return React.createElement(QueryClientProvider, { client: queryClient }, children);
  };
}

describe('a diagram changed somewhere else', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers();
  });
  afterEach(() => { vi.useRealTimers(); });

  const pass = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });

  it('keeps the user there until they choose, and then saves their copy', async () => {
    save.mockRejectedValueOnce(new ApiClientError(409, 'CONTENT_VERSION_CONFLICT', 'stale'));
    render(React.createElement(DiagramEditor), { wrapper: makeWrapper() });
    await pass(1000);

    // Back saves first, and that save is the one refused.
    fireEvent.click(screen.getByRole('button', { name: 'Back' }));
    await pass(100);
    expect(exitEditor).not.toHaveBeenCalled();
    expect(screen.getByText('This diagram was changed somewhere else')).toBeInTheDocument();

    // The autosave that was waiting comes and goes without a word to the server.
    await pass(5000);
    expect(save.mock.calls.map((c) => c[5])).toEqual([{ expectedContentVersion: 1 }]);

    save.mockResolvedValue({ contentVersion: 3 });
    fireEvent.click(screen.getByText('Keep my copy'));
    await pass(100);
    expect(save.mock.calls.slice(1).map((c) => c[5])).toEqual([{ force: true }]);

    fireEvent.click(screen.getByRole('button', { name: 'Back' }));
    await pass(100);
    expect(exitEditor).toHaveBeenCalledTimes(1);
  });

  it('still lets them leave when a save fails for another reason', async () => {
    save.mockRejectedValue(new Error('offline'));
    render(React.createElement(DiagramEditor), { wrapper: makeWrapper() });
    await pass(1000);
    fireEvent.click(screen.getByRole('button', { name: 'Back' }));
    await pass(100);
    expect(exitEditor).toHaveBeenCalledTimes(1);
  });
});
