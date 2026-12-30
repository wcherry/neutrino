/** Leaving a diagram whose last save was refused, or failed (issue #413). */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import React from 'react';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

const h = vi.hoisted(() => ({ exit: vi.fn(), save: vi.fn(), conflict: false }));

vi.mock('next/navigation', () => ({
  useSearchParams: () => ({ get: () => 'd' }),
  useRouter: () => ({ push: vi.fn(), back: vi.fn(), replace: vi.fn() }),
}));
vi.mock('@/lib/editorReturn', async (original) => ({ ...(await original<object>()), useEditorExit: () => h.exit }));
vi.mock('@neutrino/ui', async (original) => ({
  ...(await original<object>()),
  useToast: () => ({ warning: vi.fn(), success: vi.fn(), error: vi.fn(), info: vi.fn() }),
}));
vi.mock('@neutrino/auth', () => ({ useUser: () => ({ id: 'u', name: 'Me' }) }));
vi.mock('@neutrino/e2e-crypto', () => ({}));
vi.mock('@/lib/api', () => ({}));
vi.mock('../../app/(apps)/diagrams/editor/hooks/useLiveDiagram', () => ({
  useLiveDiagram: () => ({
    status: { state: 'ready' },
    meta: { format: 'diagram' },
    document: { version: 1, pages: [{ id: 'p', name: 'P', shapes: [], connectors: [] }], viewport: { x: 0, y: 0, zoom: 1 } },
    canEdit: true,
    save: h.save,
    remoteUsers: [],
    guard: { hasConflict: h.conflict, inConflict: () => h.conflict, keepMine: vi.fn() },
  }),
}));
vi.mock('../../app/(apps)/diagrams/editor/DiagramToolbar', () => ({
  DiagramToolbar: ({ onBack }: { onBack: () => void }) => React.createElement('button', { onClick: onBack }, 'Back'),
}));
for (const name of ['DiagramCanvas', 'ShapePanel', 'PropertiesPanel', 'PagePanel', 'collab/CommentsPanel', 'data/DataPanel']) {
  vi.doMock(`../../app/(apps)/diagrams/editor/${name}`, () => ({ [name.split('/').pop()!]: () => null }));
}

async function back() {
  const { DiagramEditor } = await import('../../app/(apps)/diagrams/editor/DiagramEditor');
  const client = new QueryClient();
  const tree = () => React.createElement(QueryClientProvider, { client }, React.createElement(DiagramEditor));
  const view = render(tree());
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Back' })); });
  view.rerender(tree());
}

describe('Back', () => {
  beforeEach(() => { vi.clearAllMocks(); h.conflict = false; });

  it('saves first, and stays when that needs an answer', async () => {
    h.save.mockImplementation(async () => { h.conflict = true; });
    await back();
    expect(h.save).toHaveBeenCalled();
    expect(h.exit).not.toHaveBeenCalled();
    expect(screen.getByText('This diagram was changed somewhere else')).toBeInTheDocument();
  });

  it('leaves otherwise, also when the save failed for another reason', async () => {
    h.save.mockResolvedValue(undefined);
    await back();
    expect(h.exit).toHaveBeenCalledTimes(1);
  });
});
