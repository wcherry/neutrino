/**
 * Settings → Security → Access tokens (#361): a token is made with exactly the access picked,
 * shown once, its agent key handed over once, existing files sealed to the agent, and revoked.
 */
import React from 'react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

const auth = vi.hoisted(() => ({
  listAccessTokens: vi.fn(),
  createAccessToken: vi.fn(),
  revokeAccessToken: vi.fn(),
  getAccessTokenActivity: vi.fn(),
}));
const drive = vi.hoisted(() => ({ sealAgentKeys: vi.fn(), getFolderContents: vi.fn() }));
const calendar = vi.hoisted(() => ({ listCalendars: vi.fn(), listTaskLists: vi.fn() }));

vi.mock('@neutrino/auth', () => ({
  authApi: auth,
  useAuth: () => ({ user: { id: 'u1', email: 'ada@example.com' } }),
}));
vi.mock('@neutrino/api-drive', () => ({
  sealAgentKeys: drive.sealAgentKeys,
  filesystemApi: { getFolderContents: drive.getFolderContents },
}));
vi.mock('@neutrino/api-calendar', () => ({ calendarApi: calendar }));
vi.mock('@neutrino/e2e-crypto', () => ({
  generateAgentKeyPair: async () => ({ publicKey: 'A'.repeat(43), secretKey: 'S'.repeat(43) }),
  agentKeyFileJson: (pair: { secretKey: string }, subject: string) =>
    JSON.stringify({ keySubject: subject, secretKey: pair.secretKey }),
  isAgentPublicKey: (k: string) => /^[A-Za-z0-9_-]{43}$/.test(k),
}));
vi.mock('@neutrino/ui', () => ({
  Spinner: () => <span>Loading</span>,
  Button: ({ children, onClick, type, disabled }: {
    children: React.ReactNode;
    onClick?: () => void;
    type?: 'button' | 'submit';
    disabled?: boolean;
  }) => (
    <button type={type ?? 'button'} onClick={onClick} disabled={disabled}>
      {children}
    </button>
  ),
  AlertDialog: ({ open, title, confirmLabel, onConfirm, onClose }: {
    open: boolean;
    title: string;
    confirmLabel?: string;
    onConfirm?: () => void;
    onClose: () => void;
  }) =>
    open ? (
      <div role="alertdialog" aria-label={title}>
        <button onClick={onClose}>Cancel</button>
        <button onClick={onConfirm}>{confirmLabel}</button>
      </div>
    ) : null,
}));

import { AccessTokensSection } from '@/app/(apps)/settings/AccessTokensSection';
import { parseAgentConnection } from '@/app/(apps)/settings/agentConnection';

const token = {
  id: 't1',
  name: 'Inbox agent',
  tokenPrefix: 'ntp_AbCdEfGh',
  scopes: [{ permission: 'drive:read', resources: ['reports'] }],
  agentPublicKey: 'A'.repeat(43),
  keySubject: 'pat:t1',
  createdAt: '2026-12-01T10:00:00Z',
  expiresAt: '2027-03-01T10:00:00Z',
  expired: false,
  lastUsedAt: null,
  lastUsedIp: null,
};

function renderSection(keyUnlocked = true) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={qc}>
      <AccessTokensSection keyUnlocked={keyUnlocked} />
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  auth.listAccessTokens.mockResolvedValue([token]);
  auth.revokeAccessToken.mockResolvedValue(undefined);
  auth.getAccessTokenActivity.mockResolvedValue({
    events: [
      { id: 'e1', action: 'GET /api/v1/drive/folders/reports', resourceType: 'folder', resourceId: 'reports', status: 200, ip: null, createdAt: '2026-12-02T10:00:00Z' },
    ],
    nextBefore: null,
  });
  drive.sealAgentKeys.mockResolvedValue({ sealed: 3, skipped: 0 });
  drive.getFolderContents.mockImplementation(async (id: string) => ({
    folder: null,
    files: [],
    folders: id === 'u1' ? [{ id: 'reports', name: 'Reports' }] : [],
  }));
  calendar.listCalendars.mockResolvedValue({ calendars: [{ id: 'c1', name: 'Work' }] });
  calendar.listTaskLists.mockResolvedValue({ taskLists: [] });
});

describe('AccessTokensSection', () => {
  it('lists tokens with what they can reach', async () => {
    renderSection();
    const row = await screen.findByTestId('access-token-row');
    expect(within(row).getByText('Inbox agent')).toBeTruthy();
    expect(within(row).getByText(/Drive: read \(1 folder\)/)).toBeTruthy();
    expect(within(row).getByText(/not used yet/)).toBeTruthy();
  });

  it('makes a Drive token on the picked folder, with a key made here, and seals existing files to it', async () => {
    auth.createAccessToken.mockResolvedValue({ accessToken: token, token: 'ntp_secret_value' });
    const createObjectURL = vi.fn(() => 'blob:key');
    Object.assign(URL, { createObjectURL, revokeObjectURL: vi.fn() });
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
    renderSection();

    fireEvent.click(await screen.findByText('New token'));
    fireEvent.change(screen.getByPlaceholderText(/What will use it/), { target: { value: 'Inbox agent' } });
    fireEvent.click(within(screen.getByRole('radiogroup', { name: 'Drive access' })).getByText('Read'));
    fireEvent.click(await screen.findByLabelText('Reports'));
    fireEvent.click(screen.getByText('Make token'));

    await waitFor(() => expect(auth.createAccessToken).toHaveBeenCalled());
    expect(auth.createAccessToken.mock.calls[0][0]).toEqual({
      name: 'Inbox agent',
      scopes: [{ permission: 'drive:read', resources: ['reports'] }],
      expiresInDays: 90,
      agentPublicKey: 'A'.repeat(43),
    });

    const created = await screen.findByTestId('access-token-created');
    expect(within(created).getByText('ntp_secret_value')).toBeTruthy();
    await waitFor(() => expect(drive.sealAgentKeys).toHaveBeenCalledWith('u1', 't1'));
    expect(await within(created).findByText(/can now open 3 more files/)).toBeTruthy();

    // Leaving before the key is downloaded asks first.
    fireEvent.click(within(created).getByText('Done'));
    expect(screen.getByRole('alertdialog', { name: /without the agent key/ })).toBeTruthy();
    fireEvent.click(screen.getByText('Cancel'));
    fireEvent.click(within(created).getByText(/Download agent key/));
    expect(createObjectURL).toHaveBeenCalled();
    expect(click).toHaveBeenCalled();
    click.mockRestore();
    fireEvent.click(within(created).getByText('Done'));
    expect(screen.queryByTestId('access-token-created')).toBeNull();
  });

  it('offers one connection string with the token, the API, the key and the folders', async () => {
    auth.createAccessToken.mockResolvedValue({ accessToken: token, token: 'ntp_secret_value' });
    const writeText = vi.fn(async () => {});
    Object.assign(navigator, { clipboard: { writeText } });
    renderSection();

    fireEvent.click(await screen.findByText('New token'));
    fireEvent.change(screen.getByPlaceholderText(/What will use it/), { target: { value: 'Inbox agent' } });
    fireEvent.click(within(screen.getByRole('radiogroup', { name: 'Drive access' })).getByText('Read'));
    fireEvent.click(await screen.findByLabelText('Reports'));
    fireEvent.click(screen.getByText('Make token'));

    const created = await screen.findByTestId('access-token-created');
    const shown = within(created).getByText(/^ntpc1_/).textContent ?? '';
    expect(parseAgentConnection(shown)).toEqual({
      v: 1,
      api: `${window.location.origin}/api/v1`,
      token: 'ntp_secret_value',
      keySubject: 'pat:t1',
      publicKey: 'A'.repeat(43),
      secretKey: 'S'.repeat(43),
      folders: [{ id: 'reports', permissions: ['drive:read'] }],
    });

    // Copying it hands the key over too, so leaving doesn't ask about the key file.
    fireEvent.click(within(created).getByLabelText('Copy connection string'));
    await waitFor(() => expect(writeText).toHaveBeenCalledWith(shown));
    fireEvent.click(within(created).getByText('Done'));
    expect(screen.queryByRole('alertdialog')).toBeNull();
    await waitFor(() => expect(screen.queryByTestId('access-token-created')).toBeNull());
  });

  it('refuses a Drive token with no folder picked, before asking the server', async () => {
    renderSection();
    fireEvent.click(await screen.findByText('New token'));
    fireEvent.change(screen.getByPlaceholderText(/What will use it/), { target: { value: 'x' } });
    fireEvent.click(within(screen.getByRole('radiogroup', { name: 'Drive access' })).getByText('Names only'));
    fireEvent.click(screen.getByText('Make token'));
    expect((await screen.findByRole('alert')).textContent).toMatch(/at least one folder/);
    expect(auth.createAccessToken).not.toHaveBeenCalled();
  });

  it("doesn't seal while the account key is locked", async () => {
    renderSection(false);
    const row = await screen.findByTestId('access-token-row');
    const shield = within(row).getByLabelText(/access to files already in its folders/);
    expect((shield as HTMLButtonElement).disabled).toBe(true);
  });

  it('shows activity and revokes', async () => {
    renderSection();
    const row = await screen.findByTestId('access-token-row');
    fireEvent.click(within(row).getByLabelText('Activity of Inbox agent'));
    expect(await screen.findByText(/GET \/api\/v1\/drive\/folders\/reports/)).toBeTruthy();

    fireEvent.click(within(row).getByLabelText('Revoke Inbox agent'));
    fireEvent.click(within(screen.getByRole('alertdialog')).getByText('Revoke'));
    await waitFor(() => expect(auth.revokeAccessToken).toHaveBeenCalledWith('t1'));
  });
});
