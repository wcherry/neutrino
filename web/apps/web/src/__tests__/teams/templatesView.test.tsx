/**
 * A team's Templates page makes a new file from any of its templates (issue
 * #235). Sheets and Slides templates used only to open, because those editors
 * could not keep a template a template; now each makes a copy in the member's
 * own Drive, as Docs templates always did.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import React from 'react';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

const push = vi.fn();
vi.mock('next/navigation', () => ({ useRouter: () => ({ push }) }));
vi.mock('@neutrino/auth', () => ({ useUser: () => ({ id: 'user-1' }) }));
vi.mock('@neutrino/ui', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@neutrino/ui')>()),
  useToast: () => ({ warning: vi.fn(), success: vi.fn(), error: vi.fn(), info: vi.fn() }),
}));

const listLibrary = vi.hoisted(() => vi.fn());
vi.mock('@/lib/api', () => ({ teamsApi: { listLibrary } }));

const createFromTemplate = vi.hoisted(() => vi.fn());
vi.mock('@/lib/officeTemplates', () => ({
  createFromTemplate,
  TemplateEncryptionUnavailableError: class extends Error {},
}));

import { TemplatesView } from '../../app/(apps)/teams/space/TemplatesView';

const team = { id: 'team-1', name: 'Design' } as React.ComponentProps<typeof TemplatesView>['team'];

function renderView() {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(<QueryClientProvider client={qc}><TemplatesView team={team} /></QueryClientProvider>);
}

beforeEach(() => {
  vi.clearAllMocks();
  listLibrary.mockResolvedValue({
    folders: [],
    files: [
      { id: 'f-doc', name: 'Letterhead.dotx' },
      { id: 'f-sheet', name: 'Budget.xltx' },
      { id: 'f-deck', name: 'Pitch.potx' },
      { id: 'f-other', name: 'Notes.txt' },
    ],
  });
  createFromTemplate.mockImplementation(async ({ app }: { app: string }) => `new-${app}`);
});

describe('team templates', () => {
  it('offers Use template on every kind, and nothing else', async () => {
    renderView();
    await screen.findByText('Budget');
    expect(screen.getAllByRole('button', { name: 'Use template' })).toHaveLength(3);
    expect(screen.queryByText('Notes')).toBeNull();
  });

  it.each([
    ['Budget', 'f-sheet', 'sheets'],
    ['Pitch', 'f-deck', 'slides'],
    ['Letterhead', 'f-doc', 'docs'],
  ])('makes a new file in its own editor from %s', async (name, templateId, app) => {
    renderView();
    const row = (await screen.findByText(name)).closest('li')!;
    fireEvent.click(row.querySelector('button')!);

    await waitFor(() => expect(push).toHaveBeenCalledWith(`/${app}/editor?id=new-${app}`));
    expect(createFromTemplate).toHaveBeenCalledWith({ app, userId: 'user-1', templateId, title: name });
  });
});
