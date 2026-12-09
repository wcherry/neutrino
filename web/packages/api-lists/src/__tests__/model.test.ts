import { describe, it, expect } from 'vitest';
import {
  createList,
  createItem,
  parseList,
  serializeList,
  insertItem,
  updateItem,
  removeItem,
  moveItem,
  setCompleted,
  moveToColumn,
  placeCard,
  columnOf,
  visibleItems,
  updateSettings,
  isOverdue,
  extractListText,
  type ListDocument,
} from '../model';

const NOW = () => new Date('2026-12-08T10:00:00.000Z');
const ME = { userId: 'u-me', name: 'Me' };

function withItems(...names: string[]): ListDocument {
  return names.reduce((doc, name) => insertItem(doc, createItem({ name })), createList());
}

describe('parseList / serializeList', () => {
  it('round-trips a full document', () => {
    let doc = withItems('Milk', 'Bread');
    doc = updateItem(doc, doc.items[0].id, {
      description: 'Oat, 2 litres',
      due: '2026-12-10',
      owner: { name: 'Bob' },
    });
    doc = setCompleted(doc, doc.items[1].id, true, ME, NOW);
    doc = { ...doc, frontMatter: { tags: ['home', 'weekly'], priority: 2 } };
    expect(parseList(serializeList(doc))).toEqual(doc);
  });

  it('keeps fields it does not know, on the document and on items', () => {
    const raw = JSON.stringify({
      version: 2,
      futureTopLevel: { a: 1 },
      frontMatter: {},
      settings: { type: 'checklist', futureSetting: true },
      items: [{ id: 'i1', name: 'x', futureField: [1, 2] }],
    });
    const out = JSON.parse(serializeList(parseList(raw)!));
    expect(out.futureTopLevel).toEqual({ a: 1 });
    expect(out.items[0].futureField).toEqual([1, 2]);
    // A newer version number is not downgraded by an older client's save.
    expect(out.version).toBe(2);
  });

  it('refuses bytes that are not a list, rather than opening a blank one over them', () => {
    expect(parseList('not json')).toBeNull();
    expect(parseList('{"root":{}}')).toBeNull();
    expect(parseList('[]')).toBeNull();
  });

  it('falls back to defaults for unknown setting values', () => {
    const doc = parseList(JSON.stringify({ items: [], settings: { type: 'spiral', color: '#ff0000', density: 'huge' } }))!;
    expect(doc.settings.type).toBe('checklist');
    expect(doc.settings.color).toBe('blue');
    expect(doc.settings.density).toBe('comfortable');
    expect(doc.settings.columns.map((c) => c.id)).toEqual(['todo', 'doing', 'done']);
  });

  it('gives duplicate or missing item ids fresh ones, so rows stay distinct', () => {
    const doc = parseList(JSON.stringify({ items: [{ id: 'a', name: '1' }, { id: 'a', name: '2' }, { name: '3' }] }))!;
    const ids = doc.items.map((i) => i.id);
    expect(ids[0]).toBe('a');
    expect(new Set(ids).size).toBe(3);
  });

  it('accepts a person as a user or as free text, and drops an empty one', () => {
    const doc = parseList(JSON.stringify({
      items: [
        { id: 'a', name: '', owner: { userId: 'u1' } },
        { id: 'b', name: '', owner: { name: 'Bob' } },
        { id: 'c', name: '', owner: { name: '  ' } },
      ],
    }))!;
    expect(doc.items.map((i) => i.owner)).toEqual([{ userId: 'u1' }, { name: 'Bob' }, undefined]);
  });
});

describe('item operations', () => {
  it('inserts after a given item, or at the end', () => {
    let doc = withItems('a', 'c');
    doc = insertItem(doc, createItem({ name: 'b' }), doc.items[0].id);
    expect(doc.items.map((i) => i.name)).toEqual(['a', 'b', 'c']);
  });

  it('removes cleared optional fields instead of storing them empty', () => {
    let doc = withItems('a');
    const id = doc.items[0].id;
    doc = updateItem(doc, id, { due: '2026-12-10', description: 'x' });
    doc = updateItem(doc, id, { due: undefined, description: '' });
    expect(Object.keys(doc.items[0]).sort()).toEqual(['id', 'name']);
  });

  it('returns the same document when nothing matched', () => {
    const doc = withItems('a');
    expect(updateItem(doc, 'nope', { name: 'x' })).toBe(doc);
    expect(removeItem(doc, 'nope')).toBe(doc);
    expect(moveItem(doc, doc.items[0].id, 0)).toBe(doc);
  });

  it('moves an item within the list', () => {
    let doc = withItems('a', 'b', 'c');
    doc = moveItem(doc, doc.items[2].id, 0);
    expect(doc.items.map((i) => i.name)).toEqual(['c', 'a', 'b']);
  });
});

describe('completion', () => {
  it('records when and by whom, and clears both when unchecked', () => {
    let doc = withItems('a');
    const id = doc.items[0].id;
    doc = setCompleted(doc, id, true, ME, NOW);
    expect(doc.items[0]).toMatchObject({ completedAt: '2026-12-08T10:00:00.000Z', completedBy: ME });
    doc = setCompleted(doc, id, false);
    expect(doc.items[0].completedAt).toBeUndefined();
    expect(doc.items[0].completedBy).toBeUndefined();
  });

  it('on a board, completing moves to the last column and unchecking from there moves back', () => {
    let doc = updateSettings(withItems('a'), { type: 'board' });
    const id = doc.items[0].id;
    doc = setCompleted(doc, id, true, ME, NOW);
    expect(doc.items[0].column).toBe('done');
    doc = setCompleted(doc, id, false);
    expect(doc.items[0].column).toBe('todo');
  });

  it('dragging a card into the last column completes it, and out of it un-completes it', () => {
    let doc = updateSettings(withItems('a'), { type: 'board' });
    const id = doc.items[0].id;
    doc = moveToColumn(doc, id, 'done', ME, NOW);
    expect(doc.items[0].completedBy).toEqual(ME);
    doc = moveToColumn(doc, id, 'doing');
    expect(doc.items[0].completedAt).toBeUndefined();
    expect(doc.items[0].column).toBe('doing');
  });

  it('places a dropped card before another, or at the end of its new column', () => {
    let doc = updateSettings(withItems('a', 'b', 'c'), { type: 'board' });
    const [a, b, c] = doc.items.map((i) => i.id);
    doc = moveToColumn(doc, b, 'doing');
    // c before a, in To do
    doc = placeCard(doc, c, 'todo', a);
    expect(doc.items.map((i) => i.name)).toEqual(['c', 'a', 'b']);
    // a to the end of Doing, after b
    doc = placeCard(doc, a, 'doing', null);
    expect(doc.items.map((i) => [i.name, i.column ?? 'todo'])).toEqual([['c', 'todo'], ['b', 'doing'], ['a', 'doing']]);
    // into Done completes it
    doc = placeCard(doc, c, 'done', null, ME, NOW);
    expect(doc.items.find((i) => i.id === c)!.completedBy).toEqual(ME);
  });

  it('puts an item with no column, or a deleted one, in the first column', () => {
    let doc = updateSettings(withItems('a', 'b'), { type: 'board' });
    doc = updateItem(doc, doc.items[1].id, { column: 'gone' });
    expect(doc.items.map((i) => columnOf(doc, i))).toEqual(['todo', 'todo']);
  });
});

describe('visibleItems', () => {
  const doc0 = withItems('a', 'b', 'c');
  const done = setCompleted(doc0, doc0.items[0].id, true, ME, NOW);

  it('leaves completed items in place when inline', () => {
    expect(visibleItems(done).map((i) => i.name)).toEqual(['a', 'b', 'c']);
  });

  it('sinks them to the bottom, keeping each group in order', () => {
    const doc = updateSettings(done, { completed: 'bottom' });
    expect(visibleItems(doc).map((i) => i.name)).toEqual(['b', 'c', 'a']);
  });

  it('hides them', () => {
    const doc = updateSettings(done, { completed: 'hidden' });
    expect(visibleItems(doc).map((i) => i.name)).toEqual(['b', 'c']);
  });

  it('ignores placement on a bulleted list, which shows no completion', () => {
    const doc = updateSettings(done, { completed: 'hidden', type: 'bulleted' });
    expect(visibleItems(doc)).toHaveLength(3);
  });
});

describe('helpers', () => {
  it('counts an open item past its due day as overdue, by day not time', () => {
    const item = createItem({ name: 'x', due: '2026-12-07T23:00:00Z' });
    expect(isOverdue(item, '2026-12-08')).toBe(true);
    expect(isOverdue({ ...item, due: '2026-12-08' }, '2026-12-08')).toBe(false);
    expect(isOverdue({ ...item, completedAt: 'x' }, '2026-12-08')).toBe(false);
  });

  it('extracts searchable text from names, descriptions and front matter', () => {
    let doc = withItems('Milk');
    doc = updateItem(doc, doc.items[0].id, { description: 'oat  milk' });
    doc = { ...doc, frontMatter: { tags: ['groceries'] } };
    expect(extractListText(serializeList(doc))).toBe('groceries Milk oat milk');
    expect(extractListText('')).toBe('');
    expect(extractListText('garbage')).toBe('');
  });
});
