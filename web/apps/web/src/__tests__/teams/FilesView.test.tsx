/**
 * The team library, rendered through the standard Drive listing.
 *
 * What is worth pinning down is the part that is easy to half-do: it has to be the *same* grid, so
 * the view selector, the sort bar and the type chips are all there and a team file carries the icon
 * and size a Drive file carries — and the two listings on the page have to stay two, because a lent
 * file is somebody's personal file and folding it into the library would say otherwise.
 */

import React from 'react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor, within, act } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { ToastProvider } from '@neutrino/ui';
import { preferences } from '@neutrino/preferences';

const listLibrary = vi.fn();
const listSharedFiles = vi.fn();
const unshareFileFromTeam = vi.fn();
const listKeyRequests = vi.fn();
const requestFileKey = vi.fn();
const denyKeyRequest = vi.fn();
const approveKeyRequest = vi.fn();

vi.mock('@/lib/api', () => ({
  teamsApi: {
    listLibrary: (...a: unknown[]) => listLibrary(...a),
    listSharedFiles: (...a: unknown[]) => listSharedFiles(...a),
    unshareFileFromTeam: (...a: unknown[]) => unshareFileFromTeam(...a),
    listKeyRequests: (...a: unknown[]) => listKeyRequests(...a),
    requestFileKey: (...a: unknown[]) => requestFileKey(...a),
    denyKeyRequest: (...a: unknown[]) => denyKeyRequest(...a),
    claimFile: vi.fn(),
    createLibraryFolder: vi.fn(),
    trashLibraryFile: vi.fn(),
  },
  authApi: { getProfile: vi.fn() },
  uploadDriveFile: vi.fn(),
  isMissingEncryptionKey: () => false,
}));

vi.mock('@/lib/teamKeyRequests', () => ({
  approveKeyRequest: (...a: unknown[]) => approveKeyRequest(...a),
  describeKeyApproval: (result: string, who: string) => `${result}:${who}`,
}));

vi.mock('@neutrino/auth', () => ({ useUser: () => ({ id: 'u1', name: 'Owner' }) }));
vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn() }), useSearchParams: () => new URLSearchParams() }));

const readTeamFileBytes = vi.fn();
vi.mock('@/app/(apps)/drive/openLinkFile', () => ({
  readTeamFileBytes: (...a: unknown[]) => readTeamFileBytes(...a),
}));

import { FilesView } from '@/app/(apps)/teams/space/FilesView';

const ISO = '2026-01-15T10:00:00Z';

const TEAM = {
  id: 't1',
  name: 'Marketing',
  userRole: 'owner',
  archived: false,
  storageUsedBytes: 2048,
  storageLimitBytes: null,
} as never;

function renderView() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <ToastProvider>
        <FilesView team={TEAM} />
      </ToastProvider>
    </QueryClientProvider>
  );
  return userEvent.setup();
}

describe('FilesView', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    listLibrary.mockResolvedValue({
      folders: [{ id: 'fol1', name: 'Campaigns', parentId: null, createdAt: ISO, updatedAt: ISO }],
      files: [
        {
          id: 'f1',
          name: 'Roadmap.pdf',
          sizeBytes: 2048,
          mimeType: 'application/pdf',
          folderId: null,
          uploadedBy: 'u1',
          createdAt: ISO,
          updatedAt: ISO,
        },
      ],
      storageUsedBytes: 2048,
    });
    listSharedFiles.mockResolvedValue({ files: [], total: 0 });
    listKeyRequests.mockResolvedValue({ requests: [], total: 0 });
  });

  it('renders the library through FileGrid, with its chrome and Drive-shaped rows', async () => {
    renderView();

    // Folders first, then files — as on My Drive — and the size formatted the Drive way.
    expect(await screen.findByText('Roadmap.pdf')).toBeTruthy();
    expect(screen.getByText('Campaigns')).toBeTruthy();
    expect(screen.getByText('2.0 KB')).toBeTruthy();

    // The grid's own controls, which the hand-written list had none of.
    expect(screen.getByRole('group', { name: 'View mode' })).toBeTruthy();
    expect(screen.getByRole('group', { name: 'Filter files' })).toBeTruthy();
    expect(screen.getByText('Sort:')).toBeTruthy();
    expect(screen.getByText('2 items')).toBeTruthy();
  });

  it('follows the remembered view when it changes after the page has mounted', async () => {
    // Stored preferences load after the first render (and a member's pick on another device
    // arrives later still), so the grid has to follow the preference, not copy it once.
    renderView();
    await screen.findByText('Roadmap.pdf');
    const listButtons = () => screen.getAllByRole('button', { name: 'Detailed list' });
    const next = listButtons()[0].getAttribute('aria-pressed') === 'true' ? 'large' : 'list';

    const before = preferences.get('teamSpace.view');
    try {
      act(() => preferences.set('teamSpace.view', next));

      await waitFor(() =>
        expect(listButtons()[0].getAttribute('aria-pressed')).toBe(next === 'list' ? 'true' : 'false'),
      );
    } finally {
      // The store is shared by every test in the file.
      act(() => preferences.set('teamSpace.view', before));
    }
  });

  it('opens a folder into the trail and lists it from the server', async () => {
    const user = renderView();

    await user.click(await screen.findByText('Campaigns'));

    await waitFor(() => expect(listLibrary).toHaveBeenCalledWith('t1', 'fol1'));
    // The breadcrumb back to the team root appears only once there is somewhere to go back to.
    expect(screen.getByRole('button', { name: 'Files' })).toBeTruthy();
  });

  /**
   * The one thing folding the two listings together would destroy: a lent file is not the team's,
   * so it is counted separately, headed separately, and says whose it is.
   */
  it('keeps files lent to the team in their own grid', async () => {
    listSharedFiles.mockResolvedValue({
      files: [
        {
          fileId: 'f9',
          name: 'Budget.xlsx',
          sizeBytes: 1024,
          mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
          role: 'editor',
          sharedBy: 'u2',
          sharedByName: 'Ada',
          sharedAt: ISO,
        },
      ],
      total: 1,
    });
    renderView();

    expect(await screen.findByText('Shared with this team')).toBeTruthy();
    expect(screen.getByText('Budget.xlsx')).toBeTruthy();
    // Whose it is and what the team may do with it — the whole difference, in the subtitle.
    expect(screen.getByText('Ada · can edit')).toBeTruthy();

    // Counted apart from the library's two, not added to them.
    expect(screen.getByText('2 items')).toBeTruthy();
    expect(screen.getByText('1 items')).toBeTruthy();
  });

  it('offers Stop sharing on a lent file, and Move to trash on the team’s own', async () => {
    listSharedFiles.mockResolvedValue({
      files: [
        {
          fileId: 'f9',
          name: 'Budget.xlsx',
          sizeBytes: 1024,
          mimeType: 'text/plain',
          role: 'viewer',
          sharedBy: 'u2',
          sharedByName: 'Ada',
          sharedAt: ISO,
        },
      ],
      total: 1,
    });
    const user = renderView();

    await user.click(await screen.findByLabelText('More options for Roadmap.pdf'));
    expect(await screen.findByRole('menuitem', { name: /Move to trash/ })).toBeTruthy();
    await user.keyboard('{Escape}');

    await user.click(screen.getByLabelText('More options for Budget.xlsx'));
    const menu = await screen.findByRole('menu');
    await user.click(within(menu).getByRole('menuitem', { name: /Stop sharing/ }));
    expect(unshareFileFromTeam).toHaveBeenCalledWith('t1', 'f9');
  });

  it('opens a bookmark’s address, and offers the link when the pop-up is blocked', async () => {
    listLibrary.mockResolvedValue({
      folders: [],
      files: [{
        id: 'f9', name: 'Launch brief.url', sizeBytes: 64, mimeType: 'application/octet-stream', folderId: null,
        uploadedBy: 'u1', createdAt: ISO, updatedAt: ISO,
      }],
      storageUsedBytes: 64,
    });
    readTeamFileBytes.mockResolvedValue(new TextEncoder().encode('[InternetShortcut]\r\nURL=https://example.com/brief\r\n'));
    const open = vi.spyOn(window, 'open').mockReturnValue(null);
    try {
      const user = renderView();
      await user.click(await screen.findByText('Launch brief.url'));
      expect(open).toHaveBeenCalledWith('', '_blank');
      expect(readTeamFileBytes).toHaveBeenCalledWith('f9', 'u1');
      const dialog = await screen.findByRole('dialog');
      const link = within(dialog).getByRole('link', { name: /open link/i });
      expect(link.getAttribute('href')).toBe('https://example.com/brief');
    } finally {
      open.mockRestore();
    }
  });

  it('says a bookmark could not be read, rather than that it has no link, when the read fails', async () => {
    listLibrary.mockResolvedValue({
      folders: [],
      files: [{
        id: 'f9', name: 'Launch brief.url', sizeBytes: 64, mimeType: 'application/octet-stream', folderId: null,
        uploadedBy: 'u1', createdAt: ISO, updatedAt: ISO,
      }],
      storageUsedBytes: 64,
    });
    readTeamFileBytes.mockRejectedValue(new Error('Session expired'));
    const open = vi.spyOn(window, 'open').mockReturnValue(null);
    try {
      const user = renderView();
      await user.click(await screen.findByText('Launch brief.url'));
      expect(await screen.findByText(/Could not open Launch brief\.url: Session expired/)).toBeTruthy();
      expect(screen.queryByText(/has no link/)).toBeNull();
    } finally {
      open.mockRestore();
    }
  });

  it('asks for the key to a file the caller cannot open instead of opening it', async () => {
    listLibrary.mockResolvedValue({
      folders: [],
      files: [{
        id: 'f1', name: 'Roadmap.pdf', sizeBytes: 2048, mimeType: 'application/pdf', folderId: null,
        uploadedBy: 'u2', createdAt: ISO, updatedAt: ISO, keyMissing: true,
      }],
      storageUsedBytes: 2048,
    });
    requestFileKey.mockResolvedValue({ id: 'kr1' });
    const user = renderView();

    await user.click(await screen.findByText('Roadmap.pdf'));
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByText(/added before you joined/)).toBeTruthy();
    await user.type(within(dialog).getByLabelText('Message (optional)'), 'For the launch');
    await user.click(within(dialog).getByRole('button', { name: 'Request key' }));
    await waitFor(() => expect(requestFileKey).toHaveBeenCalledWith('t1', 'f1', 'For the launch'));
  });

  it('lists requests this person can answer, and approves or denies them', async () => {
    const pending = {
      id: 'kr1', teamId: 't1', fileId: 'f1', fileName: 'Roadmap.pdf', requesterId: 'u3',
      requesterName: 'Bo', requesterEmail: 'bo@example.com', message: 'please', status: 'pending',
      reason: null, decidedBy: null, decidedAt: null, createdAt: ISO, canDecide: true,
    };
    listKeyRequests.mockResolvedValue({
      requests: [pending, { ...pending, id: 'kr2', requesterName: 'Own', canDecide: false }],
      total: 2,
    });
    approveKeyRequest.mockResolvedValue('approved');
    denyKeyRequest.mockResolvedValue({ ...pending, status: 'denied' });
    const user = renderView();

    const list = await screen.findByRole('list', { name: 'Key requests' });
    // Only the rows this person may answer.
    expect(within(list).getAllByRole('listitem')).toHaveLength(1);
    expect(within(list).getByText(/please/)).toBeTruthy();

    await user.click(within(list).getByRole('button', { name: "Approve Bo's request for Roadmap.pdf" }));
    await waitFor(() => expect(approveKeyRequest).toHaveBeenCalledWith(pending, 'u1'));

    await user.click(within(list).getByRole('button', { name: "Deny Bo's request for Roadmap.pdf" }));
    const dialog = await screen.findByRole('dialog');
    await user.type(within(dialog).getByLabelText('Reason (optional)'), 'Not this one');
    await user.click(within(dialog).getByRole('button', { name: 'Deny' }));
    await waitFor(() => expect(denyKeyRequest).toHaveBeenCalledWith('t1', 'kr1', 'Not this one'));
  });
});
