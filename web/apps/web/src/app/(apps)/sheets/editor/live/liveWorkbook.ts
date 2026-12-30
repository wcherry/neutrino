/**
 * A spreadsheet as a Yjs document, for live editing (agent_docs/live-sheets.md).
 *
 * The editor keeps working on plain sheets. `write` folds an edit into the shared document as the
 * fewest changes, and what others do comes back through `onRemote`.
 *
 * Two things keep edits from landing in the wrong place:
 * - a cell is stored under the ids of its row and column (`axis.ts`), not under "B7";
 * - so are the references in a formula, a range to format, a table, a chart. Nobody's insertion has
 *   to rewrite anybody's formula.
 *
 * Only what has changed since the file was opened as it is (its epoch) is in here; the rest is the
 * file's own content, which everybody has. So nothing here may ever be removed: a cell that is
 * emptied says so, and a row that is deleted is an entry that hides it. Tabs, formatting rules,
 * tables and charts are few, and are all in here.
 *
 * Layout of the Y.Doc: `sheets` Y.Map<id, Y.Map>, each with
 * - `name`, `color`, `pos` (its fractional position) and `gone`
 * - `rows`, `cols`: Y.Map of `i:<block>` → Insertion and `d:<id>` → Deletion
 * - `raw`, `style`, `merge`: Y.Map<cell key, value>, each last-writer-wins on its own
 * - `widths`, `heights`: Y.Map<column or row id, pixels or null>
 * - `charts`, `formats`, `tables`: collections (`lib/liveEntries.ts`)
 */

import * as Y from 'yjs';
import { positionsFor } from '@neutrino/api-lists/live';
import { putCollection, putFields, readCollection, same, type Fields, type YMap } from '@/lib/liveEntries';
import { SNAPSHOT } from '@/lib/liveFile';
import type { CellProps, CellStyle, CFRule, TableRegion } from '../types';
import type { ChartDef } from '../charts/chartTypes';
import { MAX_HISTORY } from '../constants';
import { FORMULA_REFERENCE } from '../structuralShift';
import { alphaToNum, numToAlpha, parseCellId } from '../utils';
import { Axis, makeId, splitId, toRuns, type Deletion, type Insertion, type Run } from './axis';

export interface SheetView {
  id: string;
  name: string;
  color: string | null;
  cells: Map<string, CellProps>;
  /** By 0-based position, as the grid has them. */
  colWidths: Map<number, number>;
  rowHeights: Map<number, number>;
  charts: ChartDef[];
  formats: CFRule[];
  tables: TableRegion[];
}

export type AxisName = 'rows' | 'cols';
/** By position, from 1. */
export type StructuralEdit = { insertAt: number; count: number } | { remove: number[] };

/** What others changed. The views already have it. */
export interface RemoteChange {
  /** Tabs were added, removed, moved, renamed or coloured. */
  tabs: boolean;
  sheets: Map<string, {
    /** Rows or columns came or went, so any cell may have moved: where one is now, and what was there. */
    moved?: { cell: (id: string) => string | null; was: ReadonlyMap<string, CellProps> };
    /** The cells that changed otherwise, with the text each had before. */
    cells: Map<string, string>;
    /** Widths, heights, charts, formats or tables. */
    other: boolean;
  }>;
}

type CellPart = 'raw' | 'style' | 'merge';
type Part = CellPart | 'widths' | 'heights';
type Merge = [colSpan: number, rowSpan: number, anchor: string | null];

interface Put { sheet: string; part: Part; key: string; before: unknown; after: unknown; lost?: boolean }
interface AxisPut { sheet: string; axis: AxisName; insertion?: string; n?: number; deletion?: { key: string; runs: Run[] } }
/** One step of undo: what this window changed, by id, so that it holds whatever others do meanwhile. */
interface Step { puts: Put[]; axes: AxisPut[] }

/** The edits of this window, which the editor has already. */
export const LOCAL = 'local';
const UNDO = 'undo';

/** A reference by id in a stored formula: `␁prefix␃sheet␃col␃row[␃col␃row]␂`, each with its `$`. */
const OPEN = '\u0001';
const CLOSE = '\u0002';
const SEP = '\u0003';
const TOKEN = /\u0001([^\u0002]*)\u0002/g;
const MAPS = ['rows', 'cols', 'raw', 'style', 'merge', 'widths', 'heights', 'charts', 'formats', 'tables'] as const;
const PARTS: CellPart[] = ['raw', 'style', 'merge'];

interface Sheet { id: string; y: YMap; rows: Axis; cols: Axis; view: SheetView }

function newId(): string {
  return `n${Math.random().toString(36).slice(2, 10)}${Math.random().toString(36).slice(2, 6)}`;
}

function part(y: YMap, name: string): Y.Map<unknown> {
  return y.get(name) as Y.Map<unknown>;
}

function axisOf(y: YMap, name: AxisName): Axis {
  const insertions = new Map<string, Insertion>();
  const deletions: Deletion[] = [];
  part(y, name).forEach((value, key) => {
    if (key.startsWith('i:')) insertions.set(key.slice(2), value as Insertion);
    else deletions.push(value as Deletion);
  });
  return new Axis({ insertions, deletions });
}

function styleOf(cell: CellProps | undefined): CellStyle | null {
  const entries = Object.entries(cell?.cellStyle ?? {}).filter(([, v]) => v !== undefined);
  return entries.length > 0 ? Object.fromEntries(entries) as CellStyle : null;
}

export class LiveWorkbook {
  readonly ydoc = new Y.Doc();
  /** Somebody else's change, or an undo, has been taken in. */
  onRemote: ((change: RemoteChange) => void) | null = null;
  onHistory: ((length: { undo: number; redo: number }) => void) | null = null;

  private readonly root = this.ydoc.getMap<YMap>('sheets');
  private readonly all = new Map<string, Sheet>();
  private order: string[] = [];
  private undoSteps: Step[] = [];
  private redoSteps: Step[] = [];
  /** The undo step being made. */
  private step: Step | null = null;
  private isMarked = false;
  /** What cells held before text still being typed into them was saved. */
  private readonly beforeTyping = new Map<string, Put>();

  /**
   * `state` is the live state, and `plain` the sheets of the file it was saved with, in their order.
   * Without them, only what is in `state` is known.
   */
  constructor(state?: Uint8Array, plain?: Pick<SheetView, 'cells' | 'colWidths' | 'rowHeights'>[]) {
    if (state) Y.applyUpdate(this.ydoc, state, SNAPSHOT);
    this.root.forEach((y, id) => this.all.set(id, this.open(id, y)));
    this.arrange();
    this.order.forEach((id, i) => {
      const { view } = this.all.get(id)!;
      if (plain?.[i]) Object.assign(view, plain[i]);
      else if (state) this.overlay(this.all.get(id)!);
      this.readRest(this.all.get(id)!);
    });
    this.root.observeDeep((events, tr) => {
      if (tr.origin !== LOCAL) this.take(events as Y.YEvent<YMap>[]);
    });
  }

  /** The tabs, in order. */
  views(): SheetView[] {
    return this.order.map((id) => this.all.get(id)!.view);
  }

  // ── Editing ───────────────────────────────────────────────────────────────

  /** The next change written is a step of undo. */
  mark(): void {
    this.isMarked = true;
  }

  /**
   * Insert or delete rows or columns, before the edit that goes with it is written with `write`.
   * The view moves with it.
   */
  structure(sheetId: string, axisName: AxisName, edit: StructuralEdit): void {
    const sheet = this.all.get(sheetId);
    if (!sheet) return;
    const step = this.step ??= { puts: [], axes: [] };
    this.ydoc.transact(() => {
      const entries = part(sheet.y, axisName);
      const axis = sheet[axisName];
      const change = this.changeTo(sheetId);
      if ('insertAt' in edit) {
        const block = newId();
        const after = edit.insertAt > 1 ? axis.at(edit.insertAt - 1) : '0';
        entries.set(`i:${block}`, { after, n: edit.count, t: axis.nextT } satisfies Insertion);
        step.axes.push({ sheet: sheetId, axis: axisName, insertion: block, n: edit.count });
        this.restructure(new Set([sheet]), change);
        return;
      }
      const removed = new Set(edit.remove);
      const runs = toRuns([...removed].sort((a, b) => a - b).map((pos) => axis.at(pos)));
      const key = newId();
      const lost = this.noteLost(sheet, axisName, removed, runs);
      entries.set(`d:${key}`, runs);
      step.axes.push({ sheet: sheetId, axis: axisName, deletion: { key, runs } });
      this.restructure(new Set([sheet]), change);
      // What pointed at the deleted rows is written out: someone who opens the file from now on only
      // has the result, and the two must agree on it.
      for (const put of lost) {
        const on = this.all.get(put.sheet)!;
        if (!put.lost) {
          const id = this.cellAt(on, put.key);
          const cell = id ? on.view.cells.get(id) : undefined;
          put.after = put.part === 'raw' ? this.encode(cell?.raw ?? '', on) : this.mergeOf(cell, on);
          part(on.y, put.part).set(put.key, put.after);
        }
        step.puts.push(put);
      }
    }, LOCAL);
  }

  /**
   * Make the shared document what the editor shows. Only what differs is written.
   *
   * A cell being typed into (`edit`) keeps its old text until it is committed, unless `typed`, which
   * is for saving. Returns whether there is such text, still to be written.
   */
  write(next: SheetView[], { typed = false }: { typed?: boolean } = {}): boolean {
    const step: Step = this.step ?? { puts: [], axes: [] };
    let isTyping = false;
    this.ydoc.transact(() => {
      this.writeTabs(next);
      for (const view of next) {
        const sheet = this.all.get(view.id);
        if (sheet && this.writeSheet(sheet, view, step, typed)) isTyping = true;
      }
    }, LOCAL);
    this.step = null;
    if (this.isMarked && step.puts.length > 0 || step.axes.length > 0) {
      this.undoSteps.push(step);
      if (this.undoSteps.length > MAX_HISTORY) this.undoSteps.shift();
      this.redoSteps = [];
      this.isMarked = false;
      this.reportHistory();
    }
    return isTyping;
  }

  undo(): void { this.replay(this.undoSteps, this.redoSteps, 'before', 'after'); }
  redo(): void { this.replay(this.redoSteps, this.undoSteps, 'after', 'before'); }

  forgetHistory(): void {
    this.undoSteps = [];
    this.redoSteps = [];
    this.isMarked = false;
    this.beforeTyping.clear();
    this.reportHistory();
  }

  private reportHistory() {
    this.onHistory?.({ undo: this.undoSteps.length, redo: this.redoSteps.length });
  }

  private replay(from: Step[], to: Step[], target: 'before' | 'after', current: 'before' | 'after') {
    const step = from.pop();
    if (!step) return;
    to.push(step);
    const undoing = target === 'before';
    this.ydoc.transact(() => {
      for (const { sheet, axis, insertion, n, deletion } of step.axes) {
        const y = this.root.get(sheet);
        if (!y) continue;
        const entries = part(y, axis);
        if (insertion) entries.set(`d:u${insertion}`, undoing ? [[insertion, 0, n! - 1]] satisfies Run[] : null);
        if (deletion) entries.set(`d:${deletion.key}`, undoing ? null : deletion.runs);
      }
      // Two changes to one cell are taken back in the opposite order.
      for (const put of undoing ? [...step.puts].reverse() : step.puts) {
        const y = this.root.get(put.sheet);
        if (!y || (put.lost && !undoing)) continue;
        const map = part(y, put.part);
        // Somebody has changed it since: theirs stays.
        if (map.has(put.key) && !same(map.get(put.key), put.lost ? put.before : put[current])) continue;
        map.set(put.key, put[target]);
      }
    }, UNDO);
    this.reportHistory();
  }

  // ── Writing ───────────────────────────────────────────────────────────────

  private writeTabs(next: SheetView[]) {
    const wanted = new Set(next.map((s) => s.id));
    for (const id of this.order) if (!wanted.has(id)) this.all.get(id)!.y.set('gone', true);
    for (const view of next) {
      const sheet = this.all.get(view.id);
      if (!sheet) {
        const y = new Y.Map<unknown>();
        this.root.set(view.id, y);
        putFields(y, {}, { name: view.name, color: view.color });
        for (const name of MAPS) y.set(name, new Y.Map());
        const made = this.open(view.id, y);
        made.view.name = view.name;
        made.view.color = view.color;
        this.all.set(view.id, made);
        continue;
      }
      if (sheet.view.name !== view.name) sheet.y.set('name', view.name);
      if (sheet.view.color !== view.color) sheet.y.set('color', view.color);
    }
    const ids = next.map((s) => s.id);
    if (ids.length !== this.order.length || ids.some((id, i) => id !== this.order[i])) {
      const existing = new Map<string, string>();
      for (const id of ids) {
        const pos = this.all.get(id)!.y.get('pos');
        if (typeof pos === 'string') existing.set(id, pos);
      }
      positionsFor(ids, existing).forEach((pos, id) => {
        if (existing.get(id) !== pos) this.all.get(id)!.y.set('pos', pos);
      });
      this.order = ids;
    }
  }

  private writeSheet(sheet: Sheet, next: SheetView, step: Step, typed: boolean): boolean {
    const old = sheet.view;
    if (old === next) return false;
    const { y } = sheet;
    const put = (name: Part, key: string, before: unknown, after: unknown) => {
      if (same(before, after)) return;
      part(y, name).set(key, after);
      step.puts.push({ sheet: sheet.id, part: name, key, before, after });
    };

    let cells = old.cells;
    const held = new Map<string, CellProps>();
    if (next.cells !== old.cells) {
      let isChanged = false;
      const compare = (id: string, was: CellProps | undefined, is: CellProps | undefined) => {
        // Only moved or recalculated, as every cell is after a row is inserted.
        if (was && is && was.raw === is.raw && was.cellStyle === is.cellStyle && was.mergeAnchor === is.mergeAnchor
          && was.colSpan === is.colSpan && was.rowSpan === is.rowSpan && this.beforeTyping.size === 0) return;
        const key = this.keyAt(sheet, id);
        if (!key) return;
        const [text, wanted] = [was?.raw ?? '', is?.raw ?? ''];
        const typing = `${sheet.id}/${key}`;
        if (text !== wanted && is?.edit && !typed) {
          held.set(id, { ...is, raw: text });
        } else {
          const earlier = this.beforeTyping.get(typing);
          if (text !== wanted) {
            const before = this.encode(text, sheet);
            const after = this.encode(wanted, sheet);
            part(y, 'raw').set(key, after);
            const done: Put = { sheet: sheet.id, part: 'raw', key, before: earlier?.before ?? before, after };
            if (is?.edit) this.beforeTyping.set(typing, done);
            else if (!same(done.before, after)) step.puts.push(done);
            isChanged = true;
          } else if (earlier && !is?.edit && this.isMarked) {
            // Saved while it was being typed, and now finished as it was saved.
            step.puts.push(earlier);
          }
          if (earlier && !is?.edit) this.beforeTyping.delete(typing);
        }
        const [style, merge] = [styleOf(is), this.mergeOf(is, sheet)];
        const count = step.puts.length;
        put('style', key, styleOf(was), style);
        put('merge', key, this.mergeOf(was, sheet), merge);
        if (step.puts.length > count) isChanged = true;
      };
      let known = 0;
      for (const [id, cell] of next.cells) {
        const was = old.cells.get(id);
        if (was) known += 1;
        if (was !== cell) compare(id, was, cell);
      }
      if (known < old.cells.size) {
        for (const [id, cell] of old.cells) if (!next.cells.has(id)) compare(id, cell, undefined);
      }
      if (isChanged || held.size === 0) {
        cells = next.cells;
        if (held.size > 0) {
          cells = new Map(cells);
          for (const [id, cell] of held) cells.set(id, cell);
        }
      }
    }

    const sizes = (name: 'widths' | 'heights', axis: Axis, was: Map<number, number>, is: Map<number, number>) => {
      if (was === is) return;
      for (const [i, size] of is) put(name, axis.at(i + 1), was.get(i) ?? null, size);
      for (const [i, size] of was) if (!is.has(i)) put(name, axis.at(i + 1), size, null);
    };
    sizes('widths', sheet.cols, old.colWidths, next.colWidths);
    sizes('heights', sheet.rows, old.rowHeights, next.rowHeights);
    this.writeRest(sheet, old, next);
    sheet.view = { ...next, cells };
    return held.size > 0;
  }

  private writeRest(sheet: Sheet, old: Pick<SheetView, 'charts' | 'formats' | 'tables'>, next: Pick<SheetView, 'charts' | 'formats' | 'tables'>) {
    const put = (m: YMap, before: Fields | undefined, after: Fields) => {
      const { id: _a, ...was } = before ?? {};
      const { id: _b, ...is } = after;
      putFields(m, was, is);
    };
    const collection = <T extends { id: string }>(name: string, was: T[], is: T[], encode: (e: T) => Fields & { id: string }) => {
      if (was === is) return;
      const known = new Map(was.map((e) => [e, encode(e)]));
      putCollection(part(sheet.y, name) as Y.Map<YMap>, was.map((e) => known.get(e)!), is.map((e) => known.get(e) ?? encode(e)), put);
    };
    collection('charts', old.charts, next.charts, (c) => this.encodeChart(c, sheet));
    collection('formats', old.formats, next.formats, (f) => this.encodeFormat(f, sheet));
    collection('tables', old.tables, next.tables, ({ minR, maxR, minC, maxC, ...rest }) => ({
      ...rest, at: this.encodeRange(`${numToAlpha(minC)}${minR}:${numToAlpha(maxC)}${maxR}`, sheet),
    }));
  }

  /** What deleting rows or columns takes away or leaves pointing at nothing, noted for undo. */
  private noteLost(sheet: Sheet, axisName: AxisName, removed: Set<number>, runs: Run[]): Put[] {
    const lost: Put[] = [];
    const note = (put: Omit<Put, 'after'>) => lost.push({ ...put, after: null });
    const isRemoved = (id: string) => {
      const { block, k } = splitId(id);
      return runs.some(([b, from, to]) => b === block && k >= from && k <= to);
    };
    const coordinate = (id: string) => parseCellId(id)?.[axisName === 'rows' ? 'row' : 'col'];

    const gone = new Set<string>();
    for (const [id, cell] of sheet.view.cells) {
      if (!removed.has(coordinate(id) ?? 0)) continue;
      gone.add(id);
      const key = this.keyAt(sheet, id)!;
      const values = { raw: this.encode(cell.raw ?? '', sheet), style: styleOf(cell), merge: this.mergeOf(cell, sheet) };
      for (const name of PARTS) if (values[name]) note({ sheet: sheet.id, part: name, key, before: values[name], lost: true });
    }
    const name = axisName === 'rows' ? 'heights' : 'widths';
    for (const [i, size] of axisName === 'rows' ? sheet.view.rowHeights : sheet.view.colWidths) {
      if (removed.has(i + 1)) note({ sheet: sheet.id, part: name, key: sheet[axisName].at(i + 1), before: size, lost: true });
    }

    const known = new Map<string, boolean>();
    for (const on of this.all.values()) {
      known.clear();
      for (const [id, cell] of on.view.cells) {
        if (on === sheet && gone.has(id)) continue;
        if (on === sheet && cell.mergeAnchor && removed.has(coordinate(cell.mergeAnchor) ?? 0)) {
          note({ sheet: on.id, part: 'merge', key: this.keyAt(on, id)!, before: this.mergeOf(cell, on) });
        }
        if (!cell.raw?.startsWith('=')) continue;
        let isHit = known.get(cell.raw);
        if (isHit === undefined) {
          isHit = false;
          for (const [, token] of this.encode(cell.raw, on).matchAll(TOKEN)) {
            const [, target, ...ends] = token.split(SEP);
            if ((target || on.id) !== sheet.id) continue;
            isHit ||= ends.some((end, i) => (i % 2 === 1) === (axisName === 'rows') && isRemoved(end.replace('$', '')));
          }
          known.set(cell.raw, isHit);
        }
        if (isHit) note({ sheet: on.id, part: 'raw', key: this.keyAt(on, id)!, before: this.encode(cell.raw, on) });
      }
    }
    return lost;
  }

  // ── Taking in what others did ─────────────────────────────────────────────

  private changeTo(...ids: string[]): RemoteChange {
    return { tabs: false, sheets: new Map(ids.map((id) => [id, { cells: new Map<string, string>(), other: false }])) };
  }

  private take(events: Y.YEvent<YMap>[]) {
    const change = this.changeTo();
    const of = (id: string) => {
      let entry = change.sheets.get(id);
      if (!entry) change.sheets.set(id, entry = { cells: new Map(), other: false });
      return entry;
    };
    const keys = new Map<string, Set<string>>();
    const moved = new Set<Sheet>();
    const rest = new Set<Sheet>();
    const added: Sheet[] = [];
    for (const event of events) {
      const [id, name] = event.path as string[];
      if (id === undefined) {
        event.changes.keys.forEach((_c, key) => {
          const y = this.root.get(key);
          if (!y || this.all.has(key)) return;
          const sheet = this.open(key, y);
          this.all.set(key, sheet);
          added.push(sheet);
        });
        change.tabs = true;
        continue;
      }
      const sheet = this.all.get(id);
      if (!sheet || added.includes(sheet)) continue;
      if (name === undefined) change.tabs = true;
      else if (name === 'rows' || name === 'cols') moved.add(sheet);
      else if (name === 'raw' || name === 'style' || name === 'merge') {
        const set = keys.get(id) ?? new Set<string>();
        event.changes.keys.forEach((_c, key) => set.add(key));
        keys.set(id, set);
      } else rest.add(sheet);
    }
    if (change.tabs) {
      for (const sheet of this.all.values()) {
        const [name, color] = [String(sheet.y.get('name') ?? ''), (sheet.y.get('color') as string | null) ?? null];
        if (name !== sheet.view.name || color !== sheet.view.color) sheet.view = { ...sheet.view, name, color };
      }
      this.arrange();
    }
    for (const sheet of added) {
      this.overlay(sheet);
      this.readRest(sheet);
      of(sheet.id).other = true;
      for (const id of sheet.view.cells.keys()) of(sheet.id).cells.set(id, '');
    }
    if (moved.size > 0) {
      for (const sheet of moved) of(sheet.id);
      this.restructure(moved, change);
    }
    for (const [id, changed] of keys) {
      const sheet = this.all.get(id)!;
      for (const [cellId, before] of this.overlay(sheet, changed)) if (!of(id).cells.has(cellId)) of(id).cells.set(cellId, before);
    }
    for (const sheet of rest) {
      this.readRest(sheet);
      this.readSizes(sheet);
      of(sheet.id).other = true;
    }
    this.onRemote?.(change);
  }

  /** Rows or columns of `sheets` came or went: move everything that has a place to where it is now. */
  private restructure(sheets: Set<Sheet>, change: RemoteChange) {
    // Read under the old order, written back under the new one.
    const isAffected = (sheet: Sheet, enc: string) => [...enc.matchAll(TOKEN)].some(([, token]) => {
      const target = token.split(SEP)[1] || sheet.id;
      return [...sheets].some((s) => s.id === target);
    });
    const formulas = new Map<Sheet, Map<string, string>>();
    for (const sheet of this.all.values()) {
      const known = new Map<string, string>();
      for (const { raw } of sheet.view.cells.values()) {
        if (!raw?.startsWith('=') || known.has(raw)) continue;
        const enc = this.encode(raw, sheet);
        if (isAffected(sheet, enc)) known.set(raw, enc);
      }
      formulas.set(sheet, known);
    }
    const old = new Map([...this.all.values()].map((s) => [s, { rows: s.rows, cols: s.cols }]));
    for (const sheet of sheets) {
      sheet.rows = axisOf(sheet.y, 'rows');
      sheet.cols = axisOf(sheet.y, 'cols');
    }

    for (const sheet of this.all.values()) {
      const known = formulas.get(sheet)!;
      const decoded = new Map([...known].map(([raw, enc]) => [raw, this.decode(enc, sheet)]));
      const isMoved = sheets.has(sheet);
      if (isMoved) {
        const was = old.get(sheet)!;
        const now = { rows: sheet.rows, cols: sheet.cols };
        const before = sheet.view.cells;
        const move = (axis: AxisName) => {
          const cache = new Map<number, number>();
          return (pos: number) => {
            let to = cache.get(pos);
            if (to === undefined) {
              const found = now[axis].find(was[axis].at(pos));
              cache.set(pos, to = found?.alive ? found.pos : 0);
            }
            return to;
          };
        };
        const [row, col] = [move('rows'), move('cols')];
        const cell = (id: string): string | null => {
          const at = parseCellId(id);
          if (!at) return null;
          const [r, c] = [row(at.row), col(at.col)];
          return r && c ? `${numToAlpha(c)}${r}` : null;
        };
        const cells = new Map<string, CellProps>();
        for (const [id, is] of sheet.view.cells) {
          const to = cell(id);
          if (!to) continue;
          const raw = is.raw === undefined ? undefined : decoded.get(is.raw) ?? is.raw;
          const mergeAnchor = is.mergeAnchor ? cell(is.mergeAnchor) ?? undefined : is.mergeAnchor;
          cells.set(to, to === id && raw === is.raw && mergeAnchor === is.mergeAnchor ? is : { ...is, id: to, raw, mergeAnchor });
        }
        const sizes = (map: Map<number, number>, to: (pos: number) => number) =>
          new Map([...map].flatMap(([i, size]) => (to(i + 1) ? [[to(i + 1) - 1, size] as const] : [])));
        sheet.view = { ...sheet.view, cells, colWidths: sizes(sheet.view.colWidths, col), rowHeights: sizes(sheet.view.rowHeights, row) };
        this.overlay(sheet);
        this.readSizes(sheet);
        const entry = change.sheets.get(sheet.id)!;
        entry.other = true;
        entry.moved = { cell, was: before };
      } else {
        const ids = new Map<string, string>();
        let cells: Map<string, CellProps> | null = null;
        for (const [id, is] of sheet.view.cells) {
          const raw = decoded.get(is.raw ?? '');
          if (raw === undefined || raw === is.raw) continue;
          cells ??= new Map(sheet.view.cells);
          cells.set(id, { ...is, raw });
          ids.set(id, is.raw ?? '');
        }
        if (cells) sheet.view = { ...sheet.view, cells };
        // Formulas written here say themselves what they read, even of rows that are back.
        const written: string[] = [];
        part(sheet.y, 'raw').forEach((enc, key) => {
          if (typeof enc === 'string' && isAffected(sheet, enc)) written.push(key);
        });
        for (const [id, before] of this.overlay(sheet, written)) if (!ids.has(id)) ids.set(id, before);
        if (ids.size > 0) {
          const entry = change.sheets.get(sheet.id) ?? { cells: new Map<string, string>(), other: false };
          ids.forEach((before, id) => entry.cells.set(id, before));
          change.sheets.set(sheet.id, entry);
        }
      }
      this.readRest(sheet);
    }
  }

  /** Bring cells of the view in line with what the document says of them. Returns those that changed, and their text before. */
  private overlay(sheet: Sheet, keys?: Iterable<string>): Map<string, string> {
    const maps = PARTS.map((name) => part(sheet.y, name));
    const changed = new Map<string, string>();
    let cells: Map<string, CellProps> | null = null;
    for (const key of keys ?? new Set(maps.flatMap((m) => [...m.keys()]))) {
      const id = this.cellAt(sheet, key);
      if (!id) continue;
      const was = (cells ?? sheet.view.cells).get(id);
      const [raw, style, merge] = maps.map((m) => m.get(key));
      const is: CellProps = { ...(was ?? { id, edit: false }) };
      if (raw !== undefined) is.raw = this.decode(String(raw), sheet);
      if (style !== undefined) is.cellStyle = (style as CellStyle | null) ?? undefined;
      if (merge !== undefined) {
        const [colSpan, rowSpan, anchor] = (merge as Merge | null) ?? [1, 1, null];
        is.colSpan = colSpan > 1 ? colSpan : undefined;
        is.rowSpan = rowSpan > 1 ? rowSpan : undefined;
        is.mergeAnchor = (anchor && this.cellAt(sheet, anchor)) || undefined;
      }
      if ((was?.raw ?? '') === (is.raw ?? '') && same(styleOf(was), styleOf(is))
        && was?.colSpan === is.colSpan && was?.rowSpan === is.rowSpan && was?.mergeAnchor === is.mergeAnchor) continue;
      cells ??= new Map(sheet.view.cells);
      cells.set(id, is);
      changed.set(id, was?.raw ?? '');
    }
    if (cells) sheet.view = { ...sheet.view, cells };
    return changed;
  }

  private readSizes(sheet: Sheet) {
    const read = (name: 'widths' | 'heights', axis: Axis, was: Map<number, number>) => {
      const map = part(sheet.y, name);
      if (map.size === 0) return was;
      const sizes = new Map(was);
      map.forEach((size, id) => {
        const found = axis.find(id);
        if (!found?.alive) return;
        if (typeof size === 'number') sizes.set(found.pos - 1, size);
        else sizes.delete(found.pos - 1);
      });
      return sizes;
    };
    const { view } = sheet;
    sheet.view = {
      ...view, colWidths: read('widths', sheet.cols, view.colWidths), rowHeights: read('heights', sheet.rows, view.rowHeights),
    };
  }

  private readRest(sheet: Sheet) {
    const read = <T>(name: string, decode: (fields: Fields) => T | null): T[] =>
      readCollection(part(sheet.y, name) as Y.Map<YMap>, (m, id) => {
        const { pos: _pos, ...fields } = m.toJSON() as Fields;
        return decode({ ...fields, id });
      }).filter((e): e is Awaited<T> & T => e !== null);
    const next = {
      charts: read<ChartDef>('charts', (c) => this.decodeChart(c as unknown as ChartDef, sheet)),
      formats: read<CFRule>('formats', (f) => this.decodeFormat(f as unknown as CFRule, sheet)),
      tables: read<TableRegion>('tables', ({ at, ...rest }) => {
        const range = this.decodeRange(String(at), sheet);
        const [a, b] = (range ?? '').split(':').map(parseCellId);
        if (!a) return null;
        const c = b ?? a;
        return { ...rest, minR: a.row, maxR: c.row, minC: a.col, maxC: c.col } as unknown as TableRegion;
      }),
    };
    const { view } = sheet;
    sheet.view = {
      ...view,
      charts: same(view.charts, next.charts) ? view.charts : next.charts,
      formats: same(view.formats, next.formats) ? view.formats : next.formats,
      tables: same(view.tables, next.tables) ? view.tables : next.tables,
    };
  }

  private open(id: string, y: YMap): Sheet {
    return {
      id, y, rows: axisOf(y, 'rows'), cols: axisOf(y, 'cols'),
      view: {
        id, name: String(y.get('name') ?? ''), color: (y.get('color') as string | null) ?? null,
        cells: new Map(), colWidths: new Map(), rowHeights: new Map(), charts: [], formats: [], tables: [],
      },
    };
  }

  private arrange() {
    const sheets = readCollection(this.root, (m, id) => ({ id, isGone: m.get('gone') === true }));
    const left = sheets.filter((s) => !s.isGone);
    // Two people can each delete the tab the other kept. A workbook has at least one.
    this.order = (left.length > 0 ? left : sheets.slice(0, 1)).map((s) => s.id);
  }

  // ── Positions and ids ─────────────────────────────────────────────────────

  /** What a cell is stored under: "B7" where nothing was inserted, `<col id>/<row id>` elsewhere. */
  private keyAt(sheet: Sheet, id: string): string | null {
    if (sheet.rows.untouched && sheet.cols.untouched) return id;
    const at = parseCellId(id);
    if (!at) return null;
    const [col, row] = [sheet.cols.at(at.col), sheet.rows.at(at.row)];
    return col.includes('.') || row.includes('.') ? `${col}/${row}` : `${numToAlpha(Number(col))}${row}`;
  }

  private cellAt(sheet: Sheet, key: string): string | null {
    const slash = key.indexOf('/');
    if (slash < 0 && sheet.rows.untouched && sheet.cols.untouched) return key;
    const at = slash < 0 ? parseCellId(key) : null;
    if (slash < 0 && !at) return null;
    const col = sheet.cols.find(at ? String(at.col) : key.slice(0, slash));
    const row = sheet.rows.find(at ? String(at.row) : key.slice(slash + 1));
    return col?.alive && row?.alive ? `${numToAlpha(col.pos)}${row.pos}` : null;
  }

  private mergeOf(cell: CellProps | undefined, sheet: Sheet): Merge | null {
    const [colSpan, rowSpan] = [cell?.colSpan ?? 1, cell?.rowSpan ?? 1];
    if (colSpan <= 1 && rowSpan <= 1 && !cell?.mergeAnchor) return null;
    return [colSpan, rowSpan, cell?.mergeAnchor ? this.keyAt(sheet, cell.mergeAnchor) : null];
  }

  private named(prefix: string): Sheet | undefined {
    const name = prefix.replace(/^'|'$/g, '').toLowerCase();
    const id = this.order.find((s) => this.all.get(s)!.view.name.toLowerCase() === name);
    return id ? this.all.get(id) : undefined;
  }

  private encode(raw: string, sheet: Sheet): string {
    if (!raw.startsWith('=')) return raw;
    return raw.replace(FORMULA_REFERENCE, (match, prefix: string | undefined, d1: string, c1: string, d2: string, r1: string, d3?: string, c2?: string, d4?: string, r2?: string) => {
      if (c1 === undefined) return match; // A string literal.
      const on = prefix === undefined ? sheet : this.named(prefix);
      if (!on || Number(r1) < 1 || (r2 !== undefined && Number(r2) < 1)) return match;
      const end = (dc: string, c: string, dr: string, r: string) =>
        [`${dc}${on.cols.at(alphaToNum(c.toUpperCase()))}`, `${dr}${on.rows.at(Number(r))}`];
      const fields = [prefix === undefined ? '' : `${prefix}!`, on === sheet ? '' : on.id, ...end(d1, c1, d2, r1)];
      if (c2 !== undefined) fields.push(...end(d3!, c2, d4!, r2!));
      return OPEN + fields.join(SEP) + CLOSE;
    });
  }

  private decode(enc: string, sheet: Sheet): string {
    if (!enc.includes(OPEN)) return enc;
    return enc.replace(TOKEN, (_match, token: string) => {
      const [prefix, target, c1, r1, c2 = c1, r2 = r1] = token.split(SEP);
      const on = target ? this.all.get(target) : sheet;
      const bare = (end: string) => end.replace('$', '');
      const pin = (end: string) => (end.startsWith('$') ? '$' : '');
      const cols = on?.cols.span(bare(c1), bare(c2));
      const rows = on?.rows.span(bare(r1), bare(r2));
      if (!cols || !rows) return '#REF!';
      const start = `${prefix}${pin(c1)}${numToAlpha(cols.reversed ? cols.hi : cols.lo)}${pin(r1)}${rows.reversed ? rows.hi : rows.lo}`;
      if (token.split(SEP).length < 6) return start;
      return `${start}:${pin(c2)}${numToAlpha(cols.reversed ? cols.lo : cols.hi)}${pin(r2)}${rows.reversed ? rows.lo : rows.hi}`;
    });
  }

  private encodeRange(range: string, sheet: Sheet): string {
    return this.encode(`=${range}`, sheet).slice(1);
  }

  private decodeRange(enc: string, sheet: Sheet): string | null {
    const range = this.decode(enc, sheet);
    if (range.includes('#REF!')) return null;
    const [a, b] = range.split(':');
    return a === b ? a : range;
  }

  private encodeFormat(format: CFRule, sheet: Sheet): Fields & { id: string } {
    const { rule } = format;
    return {
      ...format, range: this.encodeRange(format.range, sheet),
      rule: rule.kind === 'formula' ? { ...rule, formula: this.encode(rule.formula, sheet) } : rule,
    };
  }

  private decodeFormat(format: CFRule, sheet: Sheet): CFRule | null {
    const range = this.decodeRange(format.range, sheet);
    if (range === null) return null;
    const { rule } = format;
    return { ...format, range, rule: rule.kind === 'formula' ? { ...rule, formula: this.decode(rule.formula, sheet) } : rule };
  }

  private encodeChart(chart: ChartDef, sheet: Sheet): Fields & { id: string } {
    const range = (r: string) => (r ? this.encodeRange(r, sheet) : r);
    return {
      ...chart, dataRange: range(chart.dataRange),
      series: chart.series?.map((s) => ({ ...s, dataRange: range(s.dataRange) })),
    };
  }

  private decodeChart(chart: ChartDef, sheet: Sheet): ChartDef {
    // A chart whose cells were all deleted stays, with nothing to show.
    const range = (r: string) => (r ? this.decodeRange(r, sheet) ?? '' : r);
    return {
      ...chart, dataRange: range(chart.dataRange),
      series: chart.series?.map((s) => ({ ...s, dataRange: range(s.dataRange) })),
    };
  }

  // ── Starting, and starting again ──────────────────────────────────────────

  /**
   * The live state a file starts from. Built under one fixed client id and from the content alone, so
   * that everybody who opens the file builds the same bytes. Anything that changes those bytes for
   * the same file needs a new `SEED_CLIENT`.
   */
  static seed(sheets: Pick<SheetView, 'name' | 'color' | 'charts' | 'formats' | 'tables'>[]): Uint8Array {
    const book = new LiveWorkbook();
    book.ydoc.clientID = SEED_CLIENT;
    const empty = { charts: [], formats: [], tables: [] };
    book.ydoc.transact(() => {
      const views = sheets.map((s, i): SheetView => ({
        id: `s${i + 1}`, name: s.name, color: s.color, cells: new Map(), colWidths: new Map(), rowHeights: new Map(), ...empty,
      }));
      book.writeTabs(views);
      sheets.forEach((s, i) => book.writeRest(book.all.get(`s${i + 1}`)!, empty, {
        charts: withIds(s.charts), formats: withIds(s.formats), tables: withIds(s.tables),
      }));
    }, SNAPSHOT);
    const state = Y.encodeStateAsUpdate(book.ydoc);
    book.ydoc.destroy();
    return state;
  }

  /**
   * Make again here, by position, the edits that turned `base` into `mine`: two states of the live
   * document this one replaces, because something else rewrote the file. The views have them;
   * `onRemote` is not called.
   */
  carry(base: Uint8Array, mine: Uint8Array): void {
    const was = new LiveWorkbook(base);
    const is = new LiveWorkbook(mine);
    const target = new Map<string, string>();
    was.order.forEach((id, i) => {
      const { name } = was.all.get(id)!.view;
      const here = this.order.find((s) => this.all.get(s)!.view.name === name) ?? this.order[i];
      if (here && ![...target.values()].includes(here)) target.set(id, here);
    });

    // Rows and columns first, one entry at a time, as the positions of each depend on the last.
    for (const [id, here] of target) {
      const [a, b] = [was.all.get(id)!, is.all.get(id)!];
      for (const name of ['rows', 'cols'] as const) {
        const known = part(a.y, name);
        const added: [string, unknown][] = [];
        part(b.y, name).forEach((value, key) => { if (!same(known.get(key), value)) added.push([key, value]); });
        const time = ([key, value]: [string, unknown]) => (key.startsWith('i:') ? (value as Insertion).t : Infinity);
        added.sort((x, y) => time(x) - time(y));
        for (const [key, value] of added) {
          const axis = axisOf(a.y, name);
          if (key.startsWith('i:')) {
            const { after, n } = value as Insertion;
            this.structure(here, name, { insertAt: (after === '0' ? 0 : axis.find(after)?.pos ?? 0) + 1, count: n });
          } else if (value) {
            const remove = (value as Run[]).flatMap(([block, from, to]) =>
              Array.from({ length: to - from + 1 }, (_, i) => axis.find(makeId(block, from + i))).flatMap((f) => (f?.alive ? [f.pos] : [])));
            if (remove.length > 0) this.structure(here, name, { remove });
          }
          part(a.y, name).set(key, value);
        }
      }
    }
    this.step = null;

    const views = new Map(this.views().map((v) => [v.id, v]));
    const ids = new Map(target);
    for (const id of is.order) {
      if (was.all.has(id)) continue;
      // A tab made since, which is all in the live state.
      views.set(id, is.all.get(id)!.view);
      ids.set(id, id);
    }
    for (const [id, here] of target) {
      const [a, b] = [was.all.get(id)!, is.all.get(id)!];
      if (b.y.get('gone') === true && a.y.get('gone') !== true) {
        views.delete(here);
        continue;
      }
      const old = views.get(here)!;
      const view: SheetView = { ...old, cells: new Map(old.cells), colWidths: new Map(old.colWidths), rowHeights: new Map(old.rowHeights) };
      if (a.view.name !== b.view.name) view.name = b.view.name;
      if (a.view.color !== b.view.color) view.color = b.view.color;
      const differs = (name: string, key: string, value: unknown) => {
        const before = part(a.y, name);
        return !before.has(key) || !same(before.get(key), value);
      };
      for (const name of PARTS) {
        part(b.y, name).forEach((value, key) => {
          const cellId = differs(name, key, value) ? is.cellAt(b, key) : null;
          if (!cellId) return;
          const from = b.view.cells.get(cellId);
          const cell: CellProps = { ...(view.cells.get(cellId) ?? { id: cellId, edit: false }) };
          if (name === 'raw') cell.raw = from?.raw ?? '';
          else if (name === 'style') cell.cellStyle = from?.cellStyle;
          else Object.assign(cell, { colSpan: from?.colSpan, rowSpan: from?.rowSpan, mergeAnchor: from?.mergeAnchor });
          view.cells.set(cellId, cell);
        });
      }
      for (const [name, axis, sizes] of [['widths', b.cols, view.colWidths], ['heights', b.rows, view.rowHeights]] as const) {
        part(b.y, name).forEach((size, key) => {
          const found = differs(name, key, size) ? axis.find(key) : null;
          if (!found?.alive) return;
          if (typeof size === 'number') sizes.set(found.pos - 1, size);
          else sizes.delete(found.pos - 1);
        });
      }
      const merged = <T extends { id: string }>(before: T[], after: T[], now: T[]): T[] => {
        const old = new Map(before.map((e) => [e.id, e]));
        const mineNow = new Map(after.map((e) => [e.id, e]));
        const kept = now.flatMap((e) => {
          if (!old.has(e.id)) return [e];
          const edited = mineNow.get(e.id);
          if (!edited) return [];
          return [same(old.get(e.id), edited) ? e : edited];
        });
        const have = new Set(kept.map((e) => e.id));
        return [...kept, ...after.filter((e) => !have.has(e.id) && !old.has(e.id))];
      };
      view.charts = merged(a.view.charts, b.view.charts, view.charts);
      view.formats = merged(a.view.formats, b.view.formats, view.formats);
      view.tables = merged(a.view.tables, b.view.tables, view.tables);
      views.set(here, view);
    }
    // The order made here if it was changed here, else the file's.
    const isReordered = is.order.filter((id) => was.order.includes(id)).join() !== was.order.filter((id) => is.order.includes(id)).join();
    const mineFirst = is.order.map((id) => ids.get(id)!).filter((id) => views.has(id));
    const theirs = [...views.keys()];
    const order = isReordered ? [...mineFirst, ...theirs.filter((id) => !mineFirst.includes(id))] : theirs;
    this.write(order.map((id) => views.get(id)!));
    was.ydoc.destroy();
    is.ydoc.destroy();
    this.forgetHistory();
  }
}

const SEED_CLIENT = 1;

/** Every entry needs an id of its own; a file from elsewhere may have none, or repeat one. */
function withIds<T extends { id: string }>(entries: T[]): T[] {
  const seen = new Set<string>();
  return entries.map((entry, i) => {
    let id = typeof entry.id === 'string' && entry.id ? entry.id : `e${i + 1}`;
    while (seen.has(id)) id += '~';
    seen.add(id);
    return id === entry.id ? entry : { ...entry, id };
  });
}

export const newSheetId = newId;

/** What the editor holds of each tab, in the order of `SheetPart`s (`useSheets.ts`). */
export const partsOf = (v: SheetView) => [v.cells, v.colWidths, v.rowHeights, v.charts, v.formats, v.tables] as const;
