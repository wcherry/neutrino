/**
 * The rows or the columns of a sheet edited live (`liveWorkbook.ts`): which one is where.
 *
 * Every row has an id that never changes, so that "row 7" said by somebody who hasn't yet heard of
 * the row inserted at 3 still means the same row. The rows a sheet starts with are `1`, `2`, `3`…
 * without end. An insertion adds a block, `<block>.0` to `<block>.<n - 1>`, after a row. A deletion
 * hides rows; they keep their ids and their place.
 *
 * The entries are all that is shared. Everybody with the same entries has the same order.
 */

/** `n` rows after the row `after` (`0` for the top). `t` is above that of every insertion it knew of. */
export interface Insertion { after: string; n: number; t: number }
/** Rows `from` to `to` of a block; the block of the rows a sheet starts with is ''. */
export type Run = [block: string, from: number, to: number];
/** Null once it has been undone. */
export type Deletion = Run[] | null;

export interface AxisEntries {
  insertions: ReadonlyMap<string, Insertion>;
  deletions: Iterable<Deletion>;
}

interface Segment {
  block: string;
  from: number;
  to: number;
  alive: boolean;
  /** The position of its first row, from 1. For deleted rows, that of the last row left before them. */
  pos: number;
  rank: number;
}

export interface Found {
  /** From 1. For a deleted row, the position of the last row left before it. */
  pos: number;
  alive: boolean;
}

export function makeId(block: string, k: number): string {
  return block ? `${block}.${k}` : String(k);
}

export function splitId(id: string): { block: string; k: number } {
  const dot = id.lastIndexOf('.');
  return dot < 0 ? { block: '', k: Number(id) } : { block: id.slice(0, dot), k: Number(id.slice(dot + 1)) };
}

/** Rows given by id, as runs. */
export function toRuns(ids: Iterable<string>): Run[] {
  const runs: Run[] = [];
  for (const id of ids) {
    const { block, k } = splitId(id);
    const last = runs[runs.length - 1];
    if (last && last[0] === block && last[2] === k - 1) last[2] = k;
    else runs.push([block, k, k]);
  }
  return runs;
}

/** The first of `list` for which `isAfter` is true, or its length. The list is false, then true. */
function firstWhere<T>(list: readonly T[], isAfter: (item: T) => boolean): number {
  let lo = 0;
  let hi = list.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (isAfter(list[mid])) hi = mid;
    else lo = mid + 1;
  }
  return lo;
}

export class Axis {
  /** Nothing was ever inserted or deleted: a row's id is its position. */
  readonly untouched: boolean;
  /** Above the `t` of every insertion here. */
  readonly nextT: number;
  private readonly alive: Segment[];
  private readonly byBlock = new Map<string, Segment[]>();

  constructor({ insertions, deletions }: AxisEntries) {
    const deleted = new Map<string, [number, number][]>();
    for (const runs of deletions) {
      for (const [block, from, to] of runs ?? []) {
        const list = deleted.get(block);
        if (list) list.push([from, to]);
        else deleted.set(block, [[from, to]]);
      }
    }
    for (const list of deleted.values()) list.sort((a, b) => a[0] - b[0]);
    this.untouched = insertions.size === 0 && deleted.size === 0;
    this.nextT = 1 + Math.max(0, ...Array.from(insertions.values(), (i) => i.t));

    // Which blocks follow each row, the newest first: it was put directly after the row, before
    // whatever was put there earlier.
    const children = new Map<string, Map<number, string[]>>();
    for (const [block, { after }] of insertions) {
      const at = splitId(after);
      let rows = children.get(at.block);
      if (!rows) children.set(at.block, rows = new Map());
      rows.set(at.k, [...(rows.get(at.k) ?? []), block]);
    }
    const newestFirst = (a: string, b: string) =>
      insertions.get(b)!.t - insertions.get(a)!.t || (a < b ? 1 : -1);

    // In order, without recursion: a block after a block after a block can go very deep.
    const ordered: Segment[] = [];
    type Step = { block: string; from: number; to: number } | { open: string };
    const steps: Step[] = [{ open: '' }];
    while (steps.length > 0) {
      const step = steps.pop()!;
      if ('from' in step) {
        this.addSegments(ordered, step.block, step.from, step.to, deleted.get(step.block));
        continue;
      }
      const block = step.open;
      const last = block ? insertions.get(block)!.n - 1 : Infinity;
      let from = block ? 0 : 1;
      const parts: Step[] = [];
      const rows = children.get(block) ?? new Map<number, string[]>();
      for (const k of [...rows.keys()].sort((a, b) => a - b)) {
        if (k >= from) parts.push({ block, from, to: k });
        for (const child of rows.get(k)!.sort(newestFirst)) parts.push({ open: child });
        from = k + 1;
      }
      if (from <= last) parts.push({ block, from, to: last });
      for (let i = parts.length - 1; i >= 0; i -= 1) steps.push(parts[i]);
    }

    let count = 0;
    ordered.forEach((segment, rank) => {
      segment.rank = rank;
      segment.pos = segment.alive ? count + 1 : count;
      if (segment.alive) count += segment.to - segment.from + 1;
      const list = this.byBlock.get(segment.block);
      if (list) list.push(segment);
      else this.byBlock.set(segment.block, [segment]);
    });
    for (const list of this.byBlock.values()) list.sort((a, b) => a.from - b.from);
    this.alive = ordered.filter((s) => s.alive);
  }

  private addSegments(out: Segment[], block: string, from: number, to: number, deleted: [number, number][] = []) {
    const add = (a: number, b: number, alive: boolean) => {
      if (a <= b) out.push({ block, from: a, to: b, alive, pos: 0, rank: 0 });
    };
    let at = from;
    for (const [a, b] of deleted) {
      if (b < at) continue;
      if (a > to) break;
      add(at, Math.min(a - 1, to), true);
      add(Math.max(at, a), Math.min(b, to), false);
      at = b + 1;
    }
    add(at, to, true);
  }

  /** The id of the row at a position, from 1. */
  at(pos: number): string {
    if (this.untouched) return String(pos);
    const segment = this.alive[firstWhere(this.alive, (s) => s.pos > pos) - 1];
    return makeId(segment.block, segment.from + pos - segment.pos);
  }

  /** Where a row is. Null for one from an insertion not heard of yet. */
  find(id: string): Found | null {
    const segment = this.segmentOf(id);
    if (!segment) return null;
    return { alive: segment.alive, pos: segment.alive ? segment.pos + splitId(id).k - segment.from : segment.pos };
  }

  /** Whether `a` comes before `b`, whether or not they are deleted. */
  isBefore(a: string, b: string): boolean {
    const [x, y] = [this.segmentOf(a), this.segmentOf(b)];
    if (!x || !y) return false;
    return x.rank === y.rank ? splitId(a).k < splitId(b).k : x.rank < y.rank;
  }

  private segmentOf(id: string): Segment | null {
    const { block, k } = splitId(id);
    const list = this.byBlock.get(block);
    if (!list || Number.isNaN(k)) return null;
    const segment = list[firstWhere(list, (s) => s.from > k) - 1];
    return segment && k <= segment.to ? segment : null;
  }

  /**
   * The positions a range covers now, given the ids of its ends in either order. An end that was
   * deleted gives way to the nearest row left inside the range; null when none is.
   */
  span(a: string, b: string): { lo: number; hi: number; reversed: boolean } | null {
    const reversed = a !== b && this.isBefore(b, a);
    const first = this.find(reversed ? b : a);
    const last = this.find(reversed ? a : b);
    if (!first || !last) return null;
    const lo = first.alive ? first.pos : first.pos + 1;
    const hi = last.pos;
    return lo <= hi && hi > 0 ? { lo, hi, reversed } : null;
  }
}
