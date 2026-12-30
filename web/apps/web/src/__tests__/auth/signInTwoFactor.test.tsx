/** Signing in to an account with two-factor on: the code is asked for once the password is right. */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import '@testing-library/jest-dom/vitest';
import { render, screen, waitFor, fireEvent } from '@testing-library/react';
import React from 'react';

const push = vi.fn();
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push }),
  useSearchParams: () => new URLSearchParams(),
}));

import SignInPage from '@/app/(public)/sign-in/page';

const CODE = 'Code from your authenticator app';
const fetchMock = vi.fn();
const answer = (status: number, body: unknown) =>
  fetchMock.mockResolvedValueOnce(
    new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } }),
  );
const sent = () => fetchMock.mock.calls.map(([, init]) => JSON.parse(init.body));

function fill(label: string, value: string) {
  fireEvent.change(screen.getByLabelText(label), { target: { value } });
}
function submit() {
  fireEvent.submit(screen.getByRole('button').closest('form') as HTMLFormElement);
}

beforeEach(() => {
  vi.clearAllMocks();
  fetchMock.mockReset();
  localStorage.clear();
  vi.stubGlobal('fetch', fetchMock);
});

describe('sign-in with two-factor', () => {
  it('asks for the code, then signs in with it', async () => {
    render(<SignInPage />);
    expect(screen.queryByLabelText(CODE)).not.toBeInTheDocument();
    fill('Email', 'ada@example.com');
    fill('Password', 'password-1');
    answer(200, { requiresTwoFactor: true });
    submit();

    await screen.findByLabelText(CODE);
    expect(push).not.toHaveBeenCalled();
    expect(localStorage.getItem('access_token')).toBeNull();

    fill(CODE, ' 123456 ');
    await waitFor(() => expect(screen.getByRole('button', { name: 'Sign in' })).toBeEnabled());
    answer(200, { accessToken: 'a', refreshToken: 'r', requiresTwoFactor: false });
    submit();

    await waitFor(() => expect(push).toHaveBeenCalled());
    expect(sent()).toEqual([
      { email: 'ada@example.com', password: 'password-1' },
      { email: 'ada@example.com', password: 'password-1', totpCode: '123456' },
    ]);
    expect(localStorage.getItem('access_token')).toBe('a');
  });

  it('says how long to wait after too many tries, having sent the try once', async () => {
    localStorage.setItem('refresh_token', 'an-old-session');
    render(<SignInPage />);
    fill('Email', 'ada@example.com');
    fill('Password', 'wrong');
    answer(401, { error: { code: 'UNAUTHORIZED', message: 'Invalid email or password' } });
    submit();
    expect(await screen.findByRole('alert')).toHaveTextContent('Invalid email or password');
    expect(fetchMock).toHaveBeenCalledTimes(1);

    await waitFor(() => expect(screen.getByRole('button', { name: 'Sign in' })).toBeEnabled());
    answer(429, { error: { code: 'TOO_MANY_ATTEMPTS', message: 'Too many attempts. Try again in 30 seconds.' } });
    submit();
    await waitFor(() =>
      expect(screen.getByRole('alert')).toHaveTextContent('Too many attempts. Try again in 30 seconds.'),
    );
  });
});
