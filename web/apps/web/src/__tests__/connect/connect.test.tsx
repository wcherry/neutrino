/**
 * Connecting an app (agent_docs/claude-connector.md): `/connect` sends nobody anywhere until the
 * server has recognised the app, gives exactly what was ticked, and Settings shows and ends it.
 */
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

const auth = vi.hoisted(() => ({
  getProfile: vi.fn(),
  refresh: vi.fn(),
  getConnectionRequest: vi.fn(),
  approveConnection: vi.fn(),
  listConnections: vi.fn(),
  disconnectApp: vi.fn(),
  getConnectionActivity: vi.fn(),
}));
const calendar = vi.hoisted(() => ({ listCalendars: vi.fn(), listTaskLists: vi.fn() }));
const getFolderContents = vi.hoisted(() => vi.fn());
vi.mock('@neutrino/auth', () => ({ authApi: auth, useAuth: () => ({ user: null }) }));
vi.mock('@neutrino/api-calendar', () => ({ calendarApi: calendar }));
vi.mock('@neutrino/api-drive', () => ({ sealAgentKeys: vi.fn(), filesystemApi: { getFolderContents } }));

import ConnectPage from '@/app/(public)/connect/page';
import { ConnectedAppsSection } from '@/app/(apps)/settings/ConnectedAppsSection';

const CALLBACK = 'https://claude.ai/api/mcp/auth_callback';
const ADDRESS = `?response_type=code&client_id=neutrino-connector&redirect_uri=${encodeURIComponent(CALLBACK)}&code_challenge=abc&code_challenge_method=S256&state=s%26t&resource=https%3A%2F%2Fn.example%2Fmcp`;
const go = { assign: vi.fn(), replace: vi.fn() };
const real = window.location;

beforeEach(() => {
  vi.clearAllMocks();
  Object.defineProperty(window, 'location', { configurable: true, value: { ...go, search: ADDRESS, origin: 'https://n.example' } });
  auth.getProfile.mockResolvedValue({ id: 'u1', email: 'ada@example.com' });
  auth.getConnectionRequest.mockResolvedValue({ appName: 'Claude', issuer: 'https://n.example' });
  auth.approveConnection.mockResolvedValue(`${CALLBACK}?code=c`);
  calendar.listTaskLists.mockResolvedValue({ taskLists: [{ id: 'shop', name: 'Shopping' }] });
  getFolderContents.mockResolvedValue({ folders: [{ id: 'f1', name: 'Reports' }] });
  calendar.listCalendars.mockResolvedValue({
    calendars: [
      { id: 'home', name: 'Home', kind: 'local' },
      { id: 'work', name: 'Work', kind: 'connection' },
      { id: 'us', name: 'US holidays', kind: 'holidays' },
    ],
  });
});
afterEach(() => Object.defineProperty(window, 'location', { configurable: true, value: real }));

describe('/connect', () => {
  it('gives the ticked calendars, and goes where the server says', async () => {
    render(<ConnectPage />);
    fireEvent.click(await screen.findByLabelText(/All calendars/));
    fireEvent.click(screen.getByRole('button', { name: 'Connect' }));
    expect(screen.getByRole('alert').textContent).toContain('at least one');
    fireEvent.click(await screen.findByLabelText('Work'));
    expect(screen.queryByLabelText('US holidays')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Connect' }));
    await waitFor(() => expect(go.assign).toHaveBeenCalledWith(`${CALLBACK}?code=c`));
    expect(auth.approveConnection).toHaveBeenCalledWith({
      clientId: 'neutrino-connector',
      redirectUri: CALLBACK,
      codeChallenge: 'abc',
      codeChallengeMethod: 'S256',
      state: 's&t',
      resource: 'https://n.example/mcp',
      scopes: [
        { permission: 'calendar:read', resources: ['work'] },
        { permission: 'tasks:read', resources: '*' },
      ],
    });
  });

  it('lets it change things, delete them only when that is ticked too, and see names in picked folders', async () => {
    render(<ConnectPage />);
    const pick = async (area: string, level: string) =>
      fireEvent.click(within(await screen.findByRole('radiogroup', { name: `${area} access` })).getByText(level));
    expect((await screen.findAllByRole('radio', { checked: true })).map((r) => r.textContent)).toEqual(['Read', 'Read', 'No access']);
    await pick('Calendar and reminders', 'No access');
    expect(screen.queryByLabelText(/also delete/)).toBeNull();
    await pick('Tasks', 'Read & change');
    await pick('Files and folders', 'Names only');
    fireEvent.click(await screen.findByLabelText('Reports'));
    expect(getFolderContents).toHaveBeenCalledWith('u1');
    expect((screen.getByLabelText('It may also delete tasks') as HTMLInputElement).checked).toBe(false);
    fireEvent.click(screen.getByRole('button', { name: 'Connect' }));
    await waitFor(() => expect(auth.approveConnection).toHaveBeenCalled());
    expect(auth.approveConnection.mock.lastCall![0].scopes).toEqual([
      { permission: 'tasks:read', resources: '*' },
      { permission: 'tasks:write', resources: '*' },
      { permission: 'drive:list', resources: ['f1'] },
    ]);
  });

  it('sends what it may delete', async () => {
    render(<ConnectPage />);
    for (const button of await screen.findAllByText('Read & change')) fireEvent.click(button);
    fireEvent.click(screen.getByLabelText('It may also delete events, reminders and tasks'));
    fireEvent.click(screen.getByRole('button', { name: 'Connect' }));
    await waitFor(() => expect(auth.approveConnection).toHaveBeenCalled());
    const { scopes } = auth.approveConnection.mock.lastCall![0];
    expect(scopes).toContainEqual({ permission: 'calendar:delete', resources: '*' });
    expect(scopes).toContainEqual({ permission: 'tasks:delete', resources: '*' });
  });

  it('tells the app when the person says no', async () => {
    render(<ConnectPage />);
    fireEvent.click(await screen.findByRole('button', { name: 'Cancel' }));
    const to = new URL(go.assign.mock.calls[0][0]);
    expect(to.origin + to.pathname).toBe(CALLBACK);
    expect(Object.fromEntries(to.searchParams)).toEqual({ error: 'access_denied', state: 's&t', iss: 'https://n.example' });
    expect(auth.approveConnection).not.toHaveBeenCalled();
  });

  it('sends nobody anywhere for an app the server does not know', async () => {
    auth.getConnectionRequest.mockRejectedValue(new Error("This link isn't from an app that can be connected to Neutrino"));
    render(<ConnectPage />);
    expect((await screen.findByRole('alert')).textContent).toContain("isn't from an app");
    expect(screen.queryByRole('button')).toBeNull();
    expect(go.assign).not.toHaveBeenCalled();
  });

  it('asks for a sign-in first, and comes back with the same request', async () => {
    auth.getProfile.mockRejectedValue(new Error('no'));
    auth.refresh.mockRejectedValue(new Error('no'));
    render(<ConnectPage />);
    await waitFor(() => expect(go.replace).toHaveBeenCalledWith(`/sign-in?next=${encodeURIComponent(`/connect${ADDRESS}`)}`));
    expect(auth.getConnectionRequest).not.toHaveBeenCalled();
  });
});

describe('Settings → Connected apps', () => {
  it('shows what is connected, what it did, and disconnects it', async () => {
    auth.listConnections.mockResolvedValue([
      {
        id: 'c1', appName: 'Claude', createdAt: '2026-12-01T10:00:00Z', lastUsedAt: null, lastUsedIp: null,
        scopes: [{ permission: 'calendar:read', resources: ['work'] }],
      },
    ]);
    auth.getConnectionActivity.mockResolvedValue({
      events: [{ id: 'e', action: 'list_events', resourceType: null, resourceId: null, status: 200, ip: null, createdAt: '2026-12-02T10:00:00Z' }],
      nextBefore: null,
    });
    auth.disconnectApp.mockResolvedValue(undefined);
    render(
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <ConnectedAppsSection />
      </QueryClientProvider>,
    );
    expect(await screen.findByText('Calendar: read (1 calendar)')).toBeTruthy();
    expect(screen.getByText('https://n.example/mcp')).toBeTruthy();
    fireEvent.click(screen.getByLabelText('Activity of Claude'));
    expect(await screen.findByText('list_events')).toBeTruthy();
    fireEvent.click(screen.getByLabelText('Disconnect Claude'));
    fireEvent.click(await screen.findByRole('button', { name: 'Disconnect' }));
    await waitFor(() => expect(auth.disconnectApp).toHaveBeenCalledWith('c1'));
  });
});
