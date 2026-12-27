import { describe, expect, it } from 'vitest';
import { COLUMNS, GridLayout, VIEW } from '../gridLayout';
import { timeline, type Item } from '../model';

/** One month after another, newest first, with this many photos in each. */
const layoutOf = (...counts: number[]) => new GridLayout(timeline(counts.flatMap((n, m) => Array.from({ length: n }, (_, i) => (
  { id: `${m}-${i}`, fileId: '', name: '', mime: 'image/jpeg', cover: null, starred: false, taken: new Date(2026, -m, 10).getTime(), created: 0 } satisfies Item)))));

describe('the grid', () => {
  it('moves the way the arrows point, through short rows and into the next month', () => {
    const g = layoutOf(8, 3, 14);
    expect(g.step(0, 'left')).toBeNull();
    expect(g.step(5, 'right')).toBeNull();
    expect(g.step(7, 'right')).toBeNull();
    expect(g.step(1, 'down')).toBe(7);
    expect(g.step(4, 'down')).toBe(7);
    expect(g.step(7, 'down')).toBe(9);
    expect(g.step(10, 'down')).toBe(13);
    expect(g.step(16, 'up')).toBe(10);
    expect(g.step(9, 'up')).toBe(7);
    expect([g.step(3, 'up'), g.step(24, 'down')]).toEqual([null, null]);
  });

  it('draws every photo that is in view, and few others', () => {
    const g = layoutOf(200, 1, 7, 0, 90), n = g.timeline.photos.length;
    for (let y = 0; y < g.height; y += 97) {
      const { first, last, months } = g.within(y, y + VIEW);
      for (let i = 0; i < n; i++) {
        const top = g.top(i);
        if (top + 214 > y && top < y + VIEW) expect(i >= first && i <= last).toBe(true);
      }
      expect(last - first + 1).toBeLessThanOrEqual(COLUMNS * 6);
      g.tops.forEach((t, m) => { if (t + 88 > y && t < y + VIEW) expect(months).toContain(m); });
    }
  });

  it('keeps the focused row on the screen', () => {
    const g = layoutOf(200, 1, 7, 90);
    g.timeline.photos.forEach((_, i) => { const y = g.top(i) - g.scrollFor(i); expect(y >= 0 && y + 214 <= VIEW).toBe(true); });
  });
});
