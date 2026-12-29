/**
 * Moving folders from a Drive listing (#408): what the menu and the bulk toolbar send for a folder.
 * A move to the top level has to say so with a `null`; leaving `parentId` out means "stay put", and
 * the page then announced a move that had not happened.
 */

import React from 'react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { ToastProvider } from '@neutrino/ui';

const { api } = vi.hoisted(() => ({
  api: {
    filesystemApi: { getFolderContents: vi.fn(), updateFile: vi.fn(), updateFolder: vi.fn() },
    teamsApi: { list: vi.fn(() => Promise.resolve({ teams: [] })) },
    storageApi: {},
    useUser: () => ({ id: 'u1', email: 'owner@example.com', name: 'Owner' }),
  },
}));

vi.mock('@/lib/api', () => api);
vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn() }) }));
vi.mock('../../app/(apps)/drive/PreviewModal', () => ({ PreviewModal: () => null }));

import { useFileActions, type FileActions } from '../../app/(apps)/drive/useFileActions';

const FOLDER = { id: 'd1', name: 'Invoices', parentId: 'top', color: null, isStarred: false };
const FILE = { id: 'f1', name: 'report.pdf', mimeType: 'application/pdf', folderId: 'top' };

function Listing() {
  const actions: FileActions = useFileActions({
    files: [FILE] as never,
    folders: [FOLDER] as never,
    currentFolderId: 'top',
  });
  const { onItemMenuOpen, onItemSelect } = actions.gridProps;
  return (
    <>
      <button onClick={(e) => onItemMenuOpen?.({ id: 'd1', kind: 'folder' } as never, e)}>folder menu</button>
      <button onClick={() => { onItemSelect?.({ id: 'd1' } as never); onItemSelect?.({ id: 'f1' } as never); }}>select both</button>
      {actions.overlays}
    </>
  );
}

function renderListing() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <ToastProvider><Listing /></ToastProvider>
    </QueryClientProvider>,
  );
  return userEvent.setup();
}

describe('moving a folder', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    api.filesystemApi.updateFile.mockResolvedValue({});
    api.filesystemApi.updateFolder.mockResolvedValue({});
    api.filesystemApi.getFolderContents.mockResolvedValue({
      folders: [{ id: 'd1', name: 'Invoices' }, { id: 'd2', name: 'Archive' }],
      files: [],
    });
  });

  it('sends null for the top level', async () => {
    const user = renderListing();
    await user.click(screen.getByText('folder menu'));
    await user.click(await screen.findByText('Move to'));
    await user.click(await screen.findByRole('button', { name: 'Move here' }));
    await waitFor(() =>
      expect(api.filesystemApi.updateFolder).toHaveBeenCalledWith('d1', { parentId: null }),
    );
  });

  it('sends the chosen folder, and never offers the folder being moved', async () => {
    const user = renderListing();
    await user.click(screen.getByText('folder menu'));
    await user.click(await screen.findByText('Move to'));
    const archive = await screen.findByRole('button', { name: /Archive/ });
    expect(screen.queryByRole('button', { name: /Invoices/ })).toBeNull();
    await user.click(archive);
    await user.click(await screen.findByRole('button', { name: 'Move here' }));
    await waitFor(() =>
      expect(api.filesystemApi.updateFolder).toHaveBeenCalledWith('d1', { parentId: 'd2' }),
    );
  });

  it('sends null for every folder and file in a bulk move to the top level', async () => {
    const user = renderListing();
    await user.click(screen.getByText('select both'));
    await user.click(await screen.findByRole('button', { name: 'Move to' }));
    await screen.findByRole('button', { name: /Archive/ });
    expect(screen.queryByRole('button', { name: /Invoices/ })).toBeNull();
    await user.click(screen.getByRole('button', { name: 'Move here' }));
    await waitFor(() => {
      expect(api.filesystemApi.updateFolder).toHaveBeenCalledWith('d1', { parentId: null });
      expect(api.filesystemApi.updateFile).toHaveBeenCalledWith('f1', { folderId: null });
    });
  });
});
