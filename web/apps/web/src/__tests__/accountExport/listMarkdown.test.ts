import { describe, expect, it } from 'vitest';
import { createItem, createList } from '@neutrino/api-lists';
import { listToMarkdown } from '@/lib/accountExport/listMarkdown';

describe('a list as Markdown', () => {
  const items = [
    createItem({ name: 'Milk', due: '2026-05-01', owner: { name: 'Sam' } }),
    createItem({ name: 'Bread', completedAt: '2026-04-02T10:00:00Z', description: 'Seeded\nif they have it', column: 'done' }),
  ];

  it('writes checkboxes with what is known about each item', () => {
    expect(listToMarkdown('Shopping', { ...createList(), items })).toBe(
      '# Shopping\n\n- [ ] Milk (due 2026-05-01, owner Sam)\n- [x] Bread (completed 2026-04-02)\n\n    Seeded\n    if they have it\n',
    );
  });

  it('numbers a numbered list', () => {
    expect(listToMarkdown('Steps', { ...createList({ type: 'numbered' }), items })).toContain('1. Milk');
  });

  it('gives a board a heading for each column, and loose items to the first', () => {
    const md = listToMarkdown('Work', { ...createList({ type: 'board' }), items });
    expect(md).toMatch(/## To do\n\n- \[ \] Milk[^]*## Doing[^]*## Done\n\n- \[x\] Bread/);
  });
});
