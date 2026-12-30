// @vitest-environment jsdom
/** Sockets and pictures sign in without putting the token in an address. */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createImageLoader, openSocket } from '../signedIn';

beforeEach(() => {
  localStorage.setItem('access_token', 'a.b-c_d');
  let n = 0;
  URL.createObjectURL = vi.fn(() => `blob:${++n}`);
  URL.revokeObjectURL = vi.fn();
});
afterEach(() => vi.unstubAllGlobals());

it('opens a socket with the token in the handshake', () => {
  const opened: unknown[][] = [];
  vi.stubGlobal('WebSocket', class { constructor(...args: unknown[]) { opened.push(args); } });
  openSocket('/api/v1/relay/f1');
  expect(opened).toEqual([['ws://localhost:3000/api/v1/relay/f1', ['neutrino', 'bearer.a.b-c_d']]]);
});

describe('loading pictures', () => {
  it('reads only pictures on the server, and leaves other addresses alone', async () => {
    const load = createImageLoader(async () => new Blob());
    expect(await load('/api/v1/drive/files/f1/thumbnail?v=2')).toBe('blob:1');
    expect(load('https://i.example/x.jpg')).toBe('https://i.example/x.jpg');
  });

  it('fetches each once, tries again after a failure, and lets old ones go', async () => {
    const read = vi.fn(async (_src: string) => new Blob());
    read.mockRejectedValueOnce(new Error('offline'));
    const load = createImageLoader(read);
    await expect(load('/api/v1/0')).rejects.toThrow('offline');
    const first = load('/api/v1/0');
    expect(load('/api/v1/0')).toBe(first);
    expect(read).toHaveBeenCalledTimes(2);

    for (let i = 1; i < 400; i++) void load(`/api/v1/${i}`);
    void load('/api/v1/0');
    await load('/api/v1/400');
    expect(URL.revokeObjectURL).toHaveBeenCalledTimes(1);
    expect(load('/api/v1/0')).toBe(first);
  });
});
