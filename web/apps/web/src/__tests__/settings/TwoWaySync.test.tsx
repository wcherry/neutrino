/**
 * Settings → Calendar: sending changes back to a connected account. It is turned on only after
 * saying what that does, and asks the provider for permission when it has none.
 */
import React from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

const api = vi.hoisted(() => ({ setTwoWaySync: vi.fn(), triggerSync: vi.fn() }));
vi.mock('@/lib/api', () => ({ calendarApi: api }));
const toast = vi.hoisted(() => ({ error: vi.fn() }));
vi.mock('@neutrino/ui', async (original) => ({ ...(await original<object>()), useToast: () => toast }));

import { TwoWaySync } from '@/app/(apps)/settings/TwoWaySync';
import type { ConnectionResponse } from '@neutrino/api-calendar';

const google: ConnectionResponse = {
  id: 'c1', provider: 'google', email: 'ada@example.com', caldavUrl: null, expiresAt: null, syncCursor: null,
  createdAt: '2026-12-30T10:00:00Z', twoWay: false, twoWayAvailable: true, writeError: null,
};

function show(connection: Partial<ConnectionResponse> = {}) {
  render(
    <QueryClientProvider client={new QueryClient()}>
      <TwoWaySync connection={{ ...google, ...connection }} />
    </QueryClientProvider>,
  );
}
const theSwitch = () => screen.getByLabelText('Send my changes back');

describe('TwoWaySync', () => {
  const location = window.location;
  beforeEach(() => {
    vi.clearAllMocks();
    api.setTwoWaySync.mockResolvedValue({ connection: google });
    api.triggerSync.mockResolvedValue({ eventsSynced: 0 });
    Object.defineProperty(window, 'location', { configurable: true, value: { href: '' } });
  });
  afterEach(() => Object.defineProperty(window, 'location', { configurable: true, value: location }));

  it('says what it does before turning on, and does nothing if that is declined', async () => {
    show();
    fireEvent.click(theSwitch());
    expect(screen.getByText(/will change at Google Calendar/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(api.setTwoWaySync).not.toHaveBeenCalled();

    fireEvent.click(theSwitch());
    fireEvent.click(screen.getByRole('button', { name: 'Turn on' }));
    await waitFor(() => expect(api.triggerSync).toHaveBeenCalledWith('c1'));
    expect(api.setTwoWaySync).toHaveBeenCalledWith('c1', true);
    expect(window.location.href).toBe('');
  });

  it('goes to the provider when the account has yet to allow changes', async () => {
    api.setTwoWaySync.mockResolvedValue({ connection: google, authUrl: 'https://accounts.example/consent' });
    show();
    fireEvent.click(theSwitch());
    fireEvent.click(screen.getByRole('button', { name: 'Turn on' }));
    await waitFor(() => expect(window.location.href).toBe('https://accounts.example/consent'));
    expect(api.triggerSync).not.toHaveBeenCalled();
  });

  it('turns off at once', async () => {
    show({ twoWay: true });
    fireEvent.click(theSwitch());
    await waitFor(() => expect(api.setTwoWaySync).toHaveBeenCalledWith('c1', false));
  });

  it('shows what the provider would not take', () => {
    show({ twoWay: true, writeError: 'Google Calendar didn’t accept the change to “Board”, so it was put back.' });
    expect(screen.getByRole('status').textContent).toContain('Board');
  });

  it('is not offered for an account that only syncs one way', () => {
    show({ twoWayAvailable: false });
    expect(screen.queryByLabelText('Send my changes back')).toBeNull();
  });
});
