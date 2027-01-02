import { describe, expect, it } from 'vitest';
import { isNewlyDue } from '@/app/(apps)/calendar/reminderNotices';

const now = new Date('2026-05-08T09:00:00Z');
const at = (dueTime: string) => ({ id: 'r', dueTime });

describe('isNewlyDue', () => {
  it('shows a reminder once for each time it comes due', () => {
    const shown = new Set<string>();
    expect(isNewlyDue(at('2026-05-01T08:45:00Z'), shown, now)).toBe(true);
    expect(isNewlyDue(at('2026-05-01T08:45:00Z'), shown, now)).toBe(false);
    expect(isNewlyDue(at('2026-05-15T08:45:00Z'), shown, now)).toBe(false);
    expect(isNewlyDue(at('2026-05-08T08:45:00Z'), shown, now)).toBe(true);
  });

  it('does not repeat what an older version showed, but does show the next time', () => {
    const shown = new Set(['r']);
    expect(isNewlyDue(at('2026-05-01T08:45:00Z'), shown, now)).toBe(false);
    expect(isNewlyDue(at('2026-05-08T08:45:00Z'), shown, now)).toBe(true);
    const moved = new Set(['r']);
    isNewlyDue(at('2026-05-08T10:00:00Z'), moved, now);
    expect(isNewlyDue(at('2026-05-08T08:59:00Z'), moved, now)).toBe(true);
  });
});
