import { describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import { cleanUpdate } from '@/lib/cleanUpdate';
import { REMOTE } from '@/lib/liveFile';
import { Axis } from '@/app/(apps)/sheets/editor/live/axis';
import { LiveWorkbook, newSheetId, type AxisName, type SheetView, type StructuralEdit } from '@/app/(apps)/sheets/editor/live/liveWorkbook';
import { computeStructuralShift, shiftReferencesFromOtherSheet } from '@/app/(apps)/sheets/editor/structuralShift';
import type { CellProps } from '@/app/(apps)/sheets/editor/types';

type Plain = Omit<SheetView, 'id'>;

function sheet(name: string, cells: Record<string, string>, rest: Partial<Plain> = {}): Plain {
  return {
    name, color: null, colWidths: new Map(), rowHeights: new Map(), charts: [], formats: [], tables: [],
    cells: new Map(Object.entries(cells).map(([id, raw]) => [id, { id, raw, edit: false }])), ...rest,
  };
}

/** One person's window: a live workbook, and what it has yet to send. */
class Window {
  readonly out: Uint8Array[] = [];
  private static count = 1;
  constructor(readonly book: LiveWorkbook) {
    // Of two changes at once the higher id wins. Not by chance here.
    Window.count += 1;
    book.ydoc.clientID = Window.count;
    book.ydoc.on('update', (u: Uint8Array, origin: unknown) => { if (origin !== REMOTE) this.out.push(u); });
  }
  static open(file: Plain[], state = LiveWorkbook.seed(file)) {
    return new Window(new LiveWorkbook(state, file));
  }
  /** What a save writes, as someone who opens it reads it. */
  saved(): { file: Plain[]; state: Uint8Array } {
    return {
      file: this.book.views().map(({ id: _id, ...v }) => ({ ...v, cells: new Map([...v.cells].map(([id, c]) => [id, { ...c }])) })),
      state: cleanUpdate(Y.encodeStateAsUpdate(this.book.ydoc)),
    };
  }
  view(i = 0) { return this.book.views()[i]; }
  /** Change sheets as the editor does: new maps, made from what is on screen. */
  edit(change: (cells: Map<string, CellProps>, all: SheetView[]) => void, i = 0) {
    const views = this.book.views().map((v) => ({ ...v, cells: new Map(v.cells) }));
    change(views[i].cells, views);
    this.book.mark();
    this.book.write(views);
  }
  set(id: string, raw: string, i = 0) { this.edit((cells) => cells.set(id, { ...cells.get(id), id, raw, edit: false }), i); }
  raw(id: string, i = 0) { return this.view(i).cells.get(id)?.raw ?? ''; }
  /** Insert or delete, as the editor does: its own shift, on top of the live one. */
  shift(axis: AxisName, edit: StructuralEdit, i = 0) {
    const views = this.book.views();
    const target = views[i];
    const which = axis === 'rows' ? 'row' : 'col';
    const op = 'remove' in edit ? 'delete' : 'insert';
    const indices = 'remove' in edit ? [...edit.remove].sort((a, b) => b - a) : Array(edit.count).fill(edit.insertAt);
    let result = {
      cells: target.cells, colWidths: target.colWidths, rowHeights: target.rowHeights,
      conditionalFormats: target.formats, tableRegions: target.tables,
    };
    const next = [...views];
    for (const index of indices) {
      result = computeStructuralShift({ ...result, axis: which, op, index, sheetName: target.name });
      next.forEach((v, j) => {
        if (j === i) return;
        next[j] = { ...v, cells: shiftReferencesFromOtherSheet(v.cells, target.name, which, op, index) ?? v.cells };
      });
    }
    this.book.structure(target.id, axis, edit);
    next[i] = {
      ...target, cells: result.cells, colWidths: result.colWidths, rowHeights: result.rowHeights,
      formats: result.conditionalFormats, tables: result.tableRegions, charts: this.view(i).charts,
    };
    this.book.write(next);
  }
}

function sync(...windows: Window[]) {
  for (;;) {
    const waiting = windows.flatMap((w) => w.out.splice(0).map((u) => [w, u] as const));
    if (waiting.length === 0) return;
    for (const [from, u] of waiting) for (const w of windows) if (w !== from) Y.applyUpdate(w.book.ydoc, u, REMOTE);
  }
}

/** Everything two people should agree on, without what doesn't matter (empty cells, object order). */
function shown(w: Window) {
  return w.book.views().map((v) => ({
    name: v.name, color: v.color,
    cells: Object.fromEntries([...v.cells].flatMap(([id, c]) => {
      const cell = JSON.parse(JSON.stringify({
        raw: c.raw || undefined, style: Object.keys(c.cellStyle ?? {}).length ? c.cellStyle : undefined,
        span: c.colSpan || c.rowSpan ? [c.colSpan ?? 1, c.rowSpan ?? 1] : undefined, anchor: c.mergeAnchor,
      }));
      return Object.keys(cell).length ? [[id, cell]] : [];
    }).sort(([a], [b]) => (a < b ? -1 : 1))),
    widths: Object.fromEntries([...v.colWidths].sort(([a], [b]) => a - b)), heights: Object.fromEntries([...v.rowHeights].sort(([a], [b]) => a - b)),
    charts: v.charts, formats: v.formats, tables: v.tables,
  }));
}

describe('rows and columns by id', () => {
  const axis = (insertions: [string, { after: string; n: number; t: number }][], deletions: [string, number, number][][] = []) =>
    new Axis({ insertions: new Map(insertions), deletions });
  const list = (a: Axis, n = 8) => Array.from({ length: n }, (_, i) => a.at(i + 1)).join(' ');

  it('puts a block after its row, and the newest first', () => {
    const a = axis([['x', { after: '2', n: 2, t: 1 }], ['y', { after: '2', n: 1, t: 2 }], ['z', { after: 'x.0', n: 1, t: 3 }]]);
    expect(list(a)).toBe('1 2 y.0 x.0 z.0 x.1 3 4');
    for (let i = 1; i < 20; i += 1) expect(a.find(a.at(i))).toEqual({ pos: i, alive: true });
  });

  it('closes up over what is deleted, and keeps its place', () => {
    const a = axis([['x', { after: '0', n: 1, t: 1 }]], [[['', 2, 3]], [['', 3, 5]]]);
    expect(list(a, 4)).toBe('x.0 1 6 7');
    expect(a.find('4')).toEqual({ pos: 2, alive: false });
    expect(a.span('1', '4')).toEqual({ lo: 2, hi: 2, reversed: false });
    expect(a.span('7', '3')).toEqual({ lo: 3, hi: 4, reversed: true });
    expect(a.span('3', '4')).toBeNull();
  });
});

describe('two people in one workbook', () => {
  const start = () => {
    const file = [sheet('Budget', { A1: 'Rent', B1: '100', A2: 'Food', B2: '200', B3: '=SUM(B1:B2)' }), sheet('Notes', { A1: '=Budget!B3' })];
    return [Window.open(file), Window.open(file)] as const;
  };

  it('keep edits to different cells, and to the text and the style of one', () => {
    const [a, b] = start();
    a.set('A1', 'Rent!');
    b.edit((cells) => cells.set('A1', { ...cells.get('A1')!, cellStyle: { fontWeight: 'bold' } }));
    b.set('C9', 'new');
    sync(a, b);
    expect(shown(a)).toEqual(shown(b));
    expect(a.view().cells.get('A1')).toMatchObject({ raw: 'Rent!', cellStyle: { fontWeight: 'bold' } });
  });

  it('put an edit in the row it was meant for, though a row was inserted above it meanwhile', () => {
    const [a, b] = start();
    a.shift('rows', { insertAt: 2, count: 2 });
    b.set('B2', '250');
    b.set('C2', '=B2*2');
    sync(a, b);
    expect(shown(a)).toEqual(shown(b));
    expect([a.raw('B4'), a.raw('C4'), a.raw('B5'), a.raw('A1', 1)]).toEqual(['250', '=B4*2', '=SUM(B1:B4)', '=Budget!B5']);
  });

  it('can both insert at one place, and delete what the other is editing', () => {
    const [a, b] = start();
    a.shift('rows', { insertAt: 2, count: 1 });
    a.set('A2', 'from a');
    b.shift('rows', { insertAt: 2, count: 1 });
    b.set('A2', 'from b');
    sync(a, b);
    expect(shown(a)).toEqual(shown(b));
    expect([a.raw('A2'), a.raw('A3')].sort()).toEqual(['from a', 'from b']);
    a.shift('rows', { remove: [1] });
    b.set('B1', 'lost with its row');
    sync(a, b);
    expect(shown(a)).toEqual(shown(b));
    expect(a.raw('B4')).toBe('=SUM(B1:B3)');
  });

  it('take back only their own edits', () => {
    const [a, b] = start();
    a.set('A1', 'mine');
    sync(a, b);
    b.set('B1', '999');
    b.shift('rows', { insertAt: 1, count: 1 });
    sync(a, b);
    a.book.undo();
    sync(a, b);
    expect(shown(a)).toEqual(shown(b));
    expect([a.raw('A2'), a.raw('B2')]).toEqual(['Rent', '999']);
    a.book.redo();
    expect(a.raw('A2')).toBe('mine');
    sync(a, b);
    b.set('A2', 'theirs');
    sync(a, b);
    a.book.undo();
    expect(a.raw('A2')).toBe('theirs');
  });

  it('get back deleted rows whole, formulas that read them included', () => {
    const [a, b] = start();
    const before = shown(a);
    a.shift('rows', { remove: [1, 2] });
    sync(a, b);
    expect([b.raw('B1'), b.raw('A1', 1)]).toEqual(['=SUM(#REF!)', '=Budget!B1']);
    // Somebody who only ever saw the file without those rows.
    const { file, state } = b.saved();
    const c = Window.open(file, state);
    a.book.undo();
    sync(a, b, c);
    expect(shown(a)).toEqual(before);
    expect(shown(b)).toEqual(before);
    expect(shown(c)).toEqual(before);
  });

  it('see tabs, sizes, rules, tables and charts move as one', () => {
    const file = [sheet('S', { A1: '1' }, {
      charts: [{ id: 'c', dataRange: 'A1:B3', series: [{ name: 'x', dataRange: 'B2:B3' }], x: 1 } as never],
      formats: [{ id: 'cf-0-0', range: 'A2:A9', rule: { kind: 'formula', formula: '=A2>1', format: {} } }],
      tables: [{ id: 't', styleId: 'none', minR: 2, maxR: 4, minC: 1, maxC: 2 }],
      colWidths: new Map([[2, 50]]),
    })];
    const [a, b] = [Window.open(file), Window.open(file)];
    a.shift('rows', { insertAt: 1, count: 1 });
    a.shift('cols', { insertAt: 1, count: 1 });
    b.book.write([{ ...b.view(), name: 'Renamed', charts: [{ ...b.view().charts[0], x: 9 }] }, { ...sheet('Two', { A1: '=S!A1' }), id: newSheetId() }]);
    sync(a, b);
    expect(shown(a)).toEqual(shown(b));
    const { charts, formats, tables, colWidths, name } = a.view();
    expect(name).toBe('Renamed');
    expect(charts[0]).toMatchObject({ dataRange: 'B2:C4', series: [{ dataRange: 'C3:C4' }], x: 9 });
    expect(formats[0]).toMatchObject({ range: 'B3:B10', rule: { formula: '=B3>1' } });
    expect(tables[0]).toMatchObject({ minR: 3, maxR: 5, minC: 2, maxC: 3 });
    expect([...colWidths]).toEqual([[3, 50]]);
  });

  it('never leave a workbook without a tab', () => {
    const [a, b] = start();
    a.book.write([a.view(0)]);
    b.book.write([b.view(1)]);
    sync(a, b);
    expect(a.book.views()).toHaveLength(1);
    expect(shown(a)).toEqual(shown(b));
  });
});

describe('typing', () => {
  it('sends a cell when it is committed, saves it before, and undoes it whole', () => {
    const w = Window.open([sheet('S', { A1: 'old' })]);
    const type = (raw: string, edit: boolean, typed = false) =>
      w.book.write([{ ...w.view(), cells: new Map(w.view().cells).set('A1', { id: 'A1', raw, edit }) }], { typed });
    type('ne', true);
    expect(w.out).toHaveLength(0);
    type('new', true, true);
    expect(w.raw('A1')).toBe('new');
    w.book.mark();
    type('new', false);
    w.book.undo();
    expect(w.raw('A1')).toBe('old');
  });
});

describe('a file something else rewrote', () => {
  it('gets the edits it does not have, where they belong', () => {
    const file = [sheet('S', { A1: 'a', A2: 'b', A3: '=A1' }), sheet('Old', { A1: 'x' })];
    const w = Window.open(file);
    w.set('A2', 'saved');
    const base = Y.encodeStateAsUpdate(w.book.ydoc);
    w.shift('rows', { insertAt: 2, count: 1 });
    w.set('B2', '=A3&"!"');
    w.edit((_cells, all) => { all.splice(1, 1); all.push({ ...sheet('Mine', { C3: '=S!A3' }), id: newSheetId() }); });
    const fresh = Window.open([sheet('S', { A1: 'phone', A2: 'saved', A3: '=A1' }), sheet('Old', { A1: 'x' })]);
    fresh.book.carry(base, Y.encodeStateAsUpdate(w.book.ydoc));
    expect(shown(fresh).map((s) => [s.name, Object.fromEntries(Object.entries(s.cells).map(([id, c]) => [id, (c as { raw: string }).raw]))])).toEqual([
      ['S', { A1: 'phone', B2: '=A3&"!"', A3: 'saved', A4: '=A1' }],
      ['Mine', { C3: '=S!A3' }],
    ]);
  });
});

describe('anything, in any order', () => {
  /** Small and repeatable. */
  const random = (seed: number) => () => {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    return seed / 2 ** 32;
  };

  /** More with `FUZZ=5000`. */
  const seeds = Array.from({ length: Number(process.env.FUZZ ?? 150) }, (_, i) => i + 1);
  const tools = (rand: () => number) => {
    const int = (n: number) => Math.floor(rand() * n);
    const cell = () => `${'ABCDE'[int(5)]}${1 + int(8)}`;
    const text = () => ['7', 'word', `=${cell()}`, `=SUM(${cell()}:${cell()})`, `=Two!$${cell()}+1`, `=One!${cell()}*2`, ''][int(7)];
    const cells = () => Object.fromEntries(Array.from({ length: 12 }, () => [cell(), text()]));
    const file = [sheet('One', cells(), { rowHeights: new Map([[2, 40]]) }), sheet('Two', cells())];
    const edit = (w: Window, turn: number) => {
      const i = int(2);
      const axis: AxisName = rand() < 0.7 ? 'rows' : 'cols';
      const what = int(7);
      if (what < 4) w.set(cell(), text(), i);
      else if (what === 4) w.edit((c) => { const id = cell(); c.set(id, { ...c.get(id), id, edit: false, cellStyle: { color: String(turn) } }); }, i);
      else if (what === 5) w.shift(axis, { insertAt: 1 + int(6), count: 1 + int(2) }, i);
      else w.shift(axis, { remove: [...new Set([1 + int(5), 1 + int(5)])] }, i);
    };
    return { int, file, edit };
  };

  it.each(seeds)('is taken back whole, and made again (%i)', (seed) => {
    const { file, edit } = tools(random(seed * 104729));
    const w = Window.open(file);
    let steps = 0;
    w.book.onHistory = ({ undo, redo }) => { if (redo === 0) steps = undo; };
    const before = shown(w);
    for (let turn = 0; turn < 15; turn += 1) edit(w, turn);
    const after = shown(w);
    const count = steps;
    for (let i = 0; i < count; i += 1) w.book.undo();
    expect(shown(w)).toEqual(before);
    for (let i = 0; i < count; i += 1) w.book.redo();
    expect(shown(w)).toEqual(after);
  });

  it.each(seeds)('ends the same for everybody (%i)', (seed) => {
    const { int, file, edit } = tools(random(seed * 7919));
    const people = [Window.open(file), Window.open(file), Window.open(file)];
    for (let turn = 0; turn < 25; turn += 1) {
      const w = people[int(people.length)];
      const what = int(20);
      if (what < 13) edit(w, turn);
      else if (what < 15) w.book.undo();
      else if (what < 17) w.book.redo();
      else if (what < 18) sync(...people);
      else {
        // Somebody opens what this person saves now.
        sync(...people);
        const { file: saved, state } = w.saved();
        people.push(Window.open(saved, state));
      }
    }
    sync(...people);
    for (const w of people.slice(1)) expect(shown(w)).toEqual(shown(people[0]));
  });
});
