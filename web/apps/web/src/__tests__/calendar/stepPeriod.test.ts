import { describe, it, expect } from 'vitest';
import { stepPeriod } from '@/app/(apps)/calendar/calendarHelpers';

const ymd = (d: Date) => [d.getFullYear(), d.getMonth() + 1, d.getDate()];

describe('stepPeriod', () => {
  it('visits every month from the last day of one, either way', () => {
    for (const dir of [1, -1] as const) {
      let d = new Date(2026, 11, 31, 9);
      for (let n = 1; n <= 24; n++) {
        d = stepPeriod(d, 'month', dir, 0);
        const expected = new Date(2026, 11 + dir * n, 1);
        expect([d.getFullYear(), d.getMonth()]).toEqual([expected.getFullYear(), expected.getMonth()]);
      }
    }
  });

  it('keeps the day when the month has it', () => {
    expect(ymd(stepPeriod(new Date(2027, 0, 15), 'month', 1, 0))).toEqual([2027, 2, 15]);
    expect(ymd(stepPeriod(new Date(2027, 0, 30), 'month', 1, 0))).toEqual([2027, 2, 28]);
  });

  it('steps a week from one that began last month', () => {
    // Friday 1 January 2027; its week began on Sunday 27 December.
    expect(ymd(stepPeriod(new Date(2027, 0, 1), 'week', 1, 0))).toEqual([2027, 1, 3]);
    expect(ymd(stepPeriod(new Date(2027, 0, 1), 'week', -1, 0))).toEqual([2026, 12, 20]);
  });
});
