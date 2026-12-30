import { renderHook } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { pageName, useFileTitle, usePageTitle } from '@/lib/pageTitle';

describe('the browser tab', () => {
  it('names every page', () => {
    expect(['/drive', '/drive/starred', '/drive/', '/docs', '/docs/editor', '/drawing/editor', '/teams/space', '/settings', '/users/u1', '/'].map(pageName)).toEqual([
      'My Drive', 'Starred', 'My Drive', 'Docs', 'Docs', 'Drawings', 'Teams', 'Settings', 'Profile', '',
    ]);
  });

  it('shows the open file, whichever of the two is known first, and the page once it closes', () => {
    const file = renderHook(({ name }) => useFileTitle(name), { initialProps: { name: 'Budget' } });
    const page = renderHook(() => usePageTitle('/sheets/editor'));
    expect(document.title).toBe('Budget | Neutrino');
    file.rerender({ name: 'Budget 2' });
    expect(document.title).toBe('Budget 2 | Neutrino');
    file.unmount();
    expect(document.title).toBe('Sheets | Neutrino');
    page.unmount();
  });
});
