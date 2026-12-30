/** Comparing the open document with one of its saved versions. */

import { describe, it, expect } from 'vitest';
import { render, screen } from '@testing-library/react';
import React from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { DocComparePanel } from '../../app/(apps)/docs/editor/DocComparePanel';
import { diffText } from '../../app/(apps)/docs/editor/textDiff';

const version = {
  id: 'v1', fileId: 'file1', versionNumber: 1, sizeBytes: 100, label: 'Draft', createdAt: '2024-01-01T00:00:00Z',
};
const doc = (...paragraphs: string[]) => ({
  type: 'doc',
  content: paragraphs.map((text) => ({ type: 'paragraph', content: [{ type: 'text', text }] })),
});

function show(read: () => Promise<object | null>, current: object) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <DocComparePanel version={version} read={read} current={current} />
    </QueryClientProvider>,
  );
}

describe('DocComparePanel', () => {
  it('names the version and shows what was added and removed since', async () => {
    const { container } = show(async () => doc('one two three'), doc('one 2 three', 'four'));
    expect(screen.getByText('Draft (v1)')).toBeInTheDocument();
    expect(screen.getByText('Loading the version…')).toBeInTheDocument();
    expect(await screen.findByText('two')).toHaveProperty('tagName', 'DEL');
    expect(screen.getByText('2')).toHaveProperty('tagName', 'INS');
    expect(container.querySelectorAll('ins')[1]?.textContent).toContain('four');
  });

  it('says when nothing changed, and when the version cannot be read', async () => {
    show(async () => doc('same'), doc('same'));
    expect(await screen.findByText(/no differences/i)).toBeInTheDocument();
    show(async () => { throw new Error('no'); }, doc('same'));
    expect(await screen.findByText('This version could not be read.')).toBeInTheDocument();
  });

  it('treats a version from before anything was written as empty', async () => {
    show(async () => null, doc('new'));
    expect((await screen.findByText('new')).tagName).toBe('INS');
  });
});

describe('diffText', () => {
  const rebuild = (before: string, after: string) => {
    const parts = diffText(before, after);
    const side = (gone: string) => parts.filter((p) => p.type !== gone).map((p) => p.text).join('');
    expect(side('insert')).toBe(before);
    expect(side('delete')).toBe(after);
    return parts;
  };

  it('keeps both texts whole', () => {
    rebuild('', '');
    rebuild('a b c', 'a c d');
    rebuild('x\ny\n', 'y\nz');
  });

  it('compares long texts without a table as large as both multiplied', () => {
    const line = (n: number) => `line ${n} of a long document\n`;
    const long = Array.from({ length: 1500 }, (_, n) => line(n)).join('');
    const changed = `first\n${long.replace('line 700 ', 'LINE 700 ')}last\n`;
    expect(rebuild(`old\n${long}end\n`, changed).some((p) => p.type === 'equal' && p.text.includes('line 3 '))).toBe(true);
    rebuild('a '.repeat(50_000), 'b '.repeat(50_000));
  });
});
