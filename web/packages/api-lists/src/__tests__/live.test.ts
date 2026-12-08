import { describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import { createItem, createList, insertItem, moveItem, parseList, serializeList, updateItem, updateSettings } from '../model';
import {
  keyBetween,
  keysBetween,
  loadSnapshot,
  positionsFor,
  readList,
  relayOf,
  serializeLive,
  writeList,
} from '../live';

function listOf(...names: string[]) {
  return names.reduce((doc, name) => insertItem(doc, createItem({ name })), createList());
}

/** Two replicas that exchange every update, as the relay would. */
function pair() {
  const a = new Y.Doc();
  const b = new Y.Doc();
  const pending: [Y.Doc, Uint8Array][] = [];
  a.on('update', (u: Uint8Array, origin: unknown) => origin !== 'remote' && pending.push([b, u]));
  b.on('update', (u: Uint8Array, origin: unknown) => origin !== 'remote' && pending.push([a, u]));
  const flush = () => {
    while (pending.length) {
      const [to, u] = pending.shift()!;
      Y.applyUpdate(to, u, 'remote');
    }
  };
  return { a, b, flush };
}

describe('fractional positions', () => {
  it('finds a key strictly between any two', () => {
    const keys = [null, 'A', 'A1', 'V', 'Vz', 'z', null] as const;
    for (let i = 0; i < keys.length - 1; i++) {
      const k = keyBetween(keys[i], keys[i + 1]);
      if (keys[i] !== null) expect(k > keys[i]!).toBe(true);
      if (keys[i + 1] !== null) expect(k < keys[i + 1]!).toBe(true);
    }
  });

  it('spreads many keys evenly, so they stay short', () => {
    const keys = keysBetween(null, null, 1000);
    expect([...keys].sort()).toEqual(keys);
    expect(new Set(keys).size).toBe(1000);
    expect(Math.max(...keys.map((k) => k.length))).toBeLessThanOrEqual(4);
  });

  it('moving one item changes only its position', () => {
    const ids = ['a', 'b', 'c', 'd', 'e'];
    const first = positionsFor(ids, new Map());
    const moved = positionsFor(['a', 'c', 'd', 'b', 'e'], first);
    const changed = ids.filter((id) => moved.get(id) !== first.get(id));
    expect(changed).toEqual(['b']);
    expect(moved.get('d')! < moved.get('b')! && moved.get('b')! < moved.get('e')!).toBe(true);
  });

  it('repairs two items that were given the same position', () => {
    const out = positionsFor(['x', 'y', 'z'], new Map([['x', 'V'], ['y', 'V'], ['z', 'k']]));
    expect(out.get('x')! < out.get('y')! && out.get('y')! < out.get('z')!).toBe(true);
  });
});

describe('writeList and readList', () => {
  it('round-trips a list', () => {
    const doc = updateSettings(listOf('Milk', 'Eggs'), { type: 'board', color: 'teal' });
    const withDue = updateItem(doc, doc.items[0].id, { due: '2026-12-24', owner: { name: 'Sam' } });
    const y = new Y.Doc();
    writeList(y, withDue);
    expect(serializeList(readList(y))).toBe(serializeList(withDue));
  });

  it('keeps unchanged item objects, so only changed rows re-render', () => {
    const doc = listOf('Milk', 'Eggs');
    const y = new Y.Doc();
    writeList(y, doc);
    const first = readList(y);
    writeList(y, updateItem(first, first.items[1].id, { name: 'Bread' }));
    const second = readList(y, first);
    expect(second.items[0]).toBe(first.items[0]);
    expect(second.items[1].name).toBe('Bread');
    expect(readList(y, second)).toBe(second);
  });

  it('writes nothing when nothing changed', () => {
    const doc = listOf('Milk');
    const y = new Y.Doc();
    writeList(y, doc);
    let updates = 0;
    y.on('update', () => updates++);
    writeList(y, readList(y));
    expect(updates).toBe(0);
  });
});

describe('two people editing at once', () => {
  it('keeps both edits to different items, and to different fields of one', () => {
    const { a, b, flush } = pair();
    writeList(a, listOf('Milk', 'Eggs'));
    flush();
    const base = readList(a);
    const [milk, eggs] = base.items;

    writeList(a, updateItem(base, milk.id, { name: 'Oat milk' }));
    writeList(b, updateItem(updateItem(base, eggs.id, { due: '2026-12-24' }), milk.id, { owner: { name: 'Ana' } }));
    flush();

    for (const doc of [readList(a), readList(b)]) {
      expect(doc.items.map((i) => i.name)).toEqual(['Oat milk', 'Eggs']);
      expect(doc.items[0].owner).toEqual({ name: 'Ana' });
      expect(doc.items[1].due).toBe('2026-12-24');
    }
  });

  it('keeps both of two items added at the same place, in the same order on both sides', () => {
    const { a, b, flush } = pair();
    writeList(a, listOf('First', 'Last'));
    flush();
    const base = readList(a);
    writeList(a, insertItem(base, createItem({ name: 'From A' }), base.items[0].id));
    writeList(b, insertItem(base, createItem({ name: 'From B' }), base.items[0].id));
    flush();
    const names = readList(a).items.map((i) => i.name);
    expect(readList(b).items.map((i) => i.name)).toEqual(names);
    expect(names[0]).toBe('First');
    expect(names[3]).toBe('Last');
    expect(names.slice(1, 3).sort()).toEqual(['From A', 'From B']);
  });

  it('a move and an edit of the same item both land', () => {
    const { a, b, flush } = pair();
    writeList(a, listOf('One', 'Two', 'Three'));
    flush();
    const base = readList(a);
    const three = base.items[2];
    writeList(a, moveItem(base, three.id, 0));
    writeList(b, updateItem(base, three.id, { name: 'Three!' }));
    flush();
    expect(readList(a).items.map((i) => i.name)).toEqual(['Three!', 'One', 'Two']);
    expect(readList(b).items.map((i) => i.name)).toEqual(['Three!', 'One', 'Two']);
  });
});

describe('the saved body', () => {
  it('carries the plain list and the live state, which load back', () => {
    const y = new Y.Doc();
    writeList(y, listOf('Milk'));
    const body = serializeLive(y, 7);
    const plain = parseList(body)!;
    expect(plain.items.map((i) => i.name)).toEqual(['Milk']);
    expect(relayOf(plain)?.seq).toBe(7);

    const again = new Y.Doc();
    expect(loadSnapshot(again, body)).toBe(7);
    expect(readList(again).items.map((i) => i.name)).toEqual(['Milk']);
  });

  it('two people opening the same never-live list build one copy of it, not two', () => {
    const body = serializeList(listOf('Milk', 'Eggs'));
    const { a, b, flush } = pair();
    expect(loadSnapshot(a, body)).toBe(0);
    expect(loadSnapshot(b, body)).toBe(0);
    // Each one's seed is the other's too: exchanging them adds nothing.
    Y.applyUpdate(a, Y.encodeStateAsUpdate(b), 'remote');
    Y.applyUpdate(b, Y.encodeStateAsUpdate(a), 'remote');
    flush();
    expect(readList(a).items.map((i) => i.name)).toEqual(['Milk', 'Eggs']);
    expect(readList(b).items.map((i) => i.name)).toEqual(['Milk', 'Eggs']);
  });

  it('takes the plain fields over a stale live state, without undoing local edits', () => {
    const saved = new Y.Doc();
    writeList(saved, listOf('Milk'));
    const live = JSON.parse(serializeLive(saved, 3));
    // Something that does not keep the live state renamed the item in the plain fields only.
    live.items[0].name = 'Oat milk';
    const body = JSON.stringify(live);

    // This replica had already added an item of its own that the snapshot does not have.
    const mine = new Y.Doc();
    Y.applyUpdate(mine, Y.encodeStateAsUpdate(saved));
    writeList(mine, insertItem(readList(mine), createItem({ name: 'Bread' })));

    expect(loadSnapshot(mine, body)).toBe(3);
    expect(readList(mine).items.map((i) => i.name)).toEqual(['Oat milk', 'Bread']);
  });
});
