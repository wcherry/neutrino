/** Signing out ends the session on the server too, and always works in the browser. */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { authApi } from '../client';

const fetchMock = vi.fn();

beforeEach(() => {
  localStorage.clear();
  localStorage.setItem('access_token', 'a');
  fetchMock.mockReset();
  vi.stubGlobal('fetch', fetchMock);
});
afterEach(() => vi.unstubAllGlobals());

describe('authApi.logout', () => {
  it('tells the server, with the token only when this browser still holds one', async () => {
    fetchMock.mockImplementation(async () => new Response(null, { status: 204 }));
    await authApi.logout();
    localStorage.setItem('refresh_token', 'old');
    await authApi.logout();

    expect(fetchMock.mock.calls.map(([url, init]) => [url, init.body])).toEqual([
      ['/api/v1/auth/logout', '{}'],
      ['/api/v1/auth/logout', '{"refreshToken":"old"}'],
    ]);
    expect(fetchMock.mock.calls[0][1].headers).toMatchObject({ 'X-Session-Cookie': '1' });
    expect(localStorage.getItem('access_token')).toBeNull();
    expect(localStorage.getItem('refresh_token')).toBeNull();
  });

  it('signs out here even when the server cannot be reached', async () => {
    fetchMock.mockRejectedValue(new TypeError('offline'));
    await authApi.logout();
    expect(localStorage.getItem('access_token')).toBeNull();
  });
});
