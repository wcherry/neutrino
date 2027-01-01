// @vitest-environment jsdom
import React from 'react';
import { describe, it, expect, vi, afterEach } from 'vitest';
import { act, cleanup, render, screen } from '@testing-library/react';
import { StoredImage, StoredImageProvider } from '../components/display/StoredImage';

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });
const src = () => screen.getByAltText('p').getAttribute('src');

describe('StoredImage', () => {
  it('shows any address as it is when nothing says how to load it', () => {
    render(<StoredImage src="https://i.example/x.jpg" alt="p" />);
    expect(src()).toBe('https://i.example/x.jpg');
  });

  it('shows what the loader found, or breaks like any image', async () => {
    const load = (s: string) => (s === 'ok' ? Promise.resolve('blob:1') : Promise.reject(new Error('404')));
    const { rerender } = render(<StoredImageProvider value={load}><StoredImage src="ok" alt="p" /></StoredImageProvider>);
    expect(src()).toMatch(/^data:image\/gif/);
    await act(async () => {});
    expect(src()).toBe('blob:1');
    rerender(<StoredImageProvider value={load}><StoredImage src="gone" alt="p" /></StoredImageProvider>);
    expect(src()).toMatch(/^data:image\/gif/);
    await act(async () => {});
    expect(src()).toBe('data:,');
  });

  it('waits until a lazy one is nearly in view', () => {
    let seen: (entries: { isIntersecting: boolean }[]) => void = () => {};
    vi.stubGlobal('IntersectionObserver', class {
      constructor(cb: typeof seen) { seen = cb; }
      observe() {}
      disconnect() {}
    });
    const load = vi.fn((s: string) => s);
    render(<StoredImageProvider value={load}><StoredImage src="x" alt="p" loading="lazy" /></StoredImageProvider>);
    expect(load).not.toHaveBeenCalled();
    act(() => seen([{ isIntersecting: true }]));
    expect(src()).toBe('x');
  });
});
