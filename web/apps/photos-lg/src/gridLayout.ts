import { monthOf, type Timeline } from './model';

export const COLUMNS = 6, VIEW = 1080, CELL = 214, GAP = 16, TITLE = 88, PAD = 54;
const PITCH = CELL + GAP;

/** Where everything in a grid of months is, worked out rather than measured: it is far taller than what is drawn. */
export class GridLayout {
  /** The top of each month's title. */
  readonly tops: number[] = [];
  readonly height: number;
  constructor(readonly timeline: Timeline) {
    let y = PAD;
    for (const m of timeline.months) { this.tops.push(y); y += TITLE + Math.ceil(m.count / COLUMNS) * PITCH; }
    this.height = y + PAD;
  }

  top(index: number): number {
    const m = monthOf(this.timeline, index);
    return this.tops[m] + TITLE + Math.floor((index - this.timeline.months[m].start) / COLUMNS) * PITCH;
  }

  column(index: number): number { return (index - this.timeline.months[monthOf(this.timeline, index)].start) % COLUMNS; }

  /** Keeps the focused row a third of the way down, so the rows ahead are on screen. */
  scrollFor(index: number): number { return Math.max(0, Math.min(this.height - VIEW, this.top(index) - (VIEW - CELL) / 3)); }

  /** The photos drawn in rows that touch `from` to `to`, and the months whose titles do. */
  within(from: number, to: number): { months: number[]; first: number; last: number } {
    const { months } = this.timeline, shown: number[] = [];
    let first = Infinity, last = -1;
    for (let m = 0; m < months.length; m++) {
      const rows = Math.ceil(months[m].count / COLUMNS), body = this.tops[m] + TITLE;
      if (body + rows * PITCH < from) continue;
      if (this.tops[m] > to) break;
      shown.push(m);
      const top = Math.max(0, Math.floor((from - body) / PITCH)), bottom = Math.min(rows - 1, Math.floor((to - body) / PITCH));
      if (bottom < top) continue;
      first = Math.min(first, months[m].start + top * COLUMNS);
      last = Math.max(last, Math.min(months[m].start + months[m].count, months[m].start + (bottom + 1) * COLUMNS) - 1);
    }
    return { months: shown, first: last < 0 ? 0 : first, last };
  }

  /** The photo an arrow leads to, or null at the edge. */
  step(index: number, key: 'left' | 'right' | 'up' | 'down'): number | null {
    const { months } = this.timeline, m = monthOf(this.timeline, index), month = months[m];
    const at = index - month.start, column = at % COLUMNS, row = Math.floor(at / COLUMNS), lastRow = Math.floor((month.count - 1) / COLUMNS);
    switch (key) {
      case 'left': return column > 0 ? index - 1 : null;
      case 'right': return column < COLUMNS - 1 && at + 1 < month.count ? index + 1 : null;
      case 'down': {
        if (row < lastRow) return month.start + Math.min(at + COLUMNS, month.count - 1);
        const next = months[m + 1];
        return next ? next.start + Math.min(column, next.count - 1) : null;
      }
      case 'up': {
        if (row > 0) return index - COLUMNS;
        const before = months[m - 1];
        return before ? before.start + Math.min(Math.floor((before.count - 1) / COLUMNS) * COLUMNS + column, before.count - 1) : null;
      }
    }
  }
}
