/**
 * Due dates as the list shows them. A due date is either a day (`2026-12-10`) or an
 * instant (`2026-12-10T14:00:00.000Z`); a day is a calendar date with no zone and is
 * never shifted, while an instant is shown in the viewer's time.
 */

const pad = (n: number) => String(n).padStart(2, '0');

/** Today as `YYYY-MM-DD` in the viewer's zone — what a due *day* is compared with. */
export function todayKey(now: Date = new Date()): string {
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
}

function parseDay(day: string): Date {
  const [y, m, d] = day.split('-').map(Number);
  return new Date(y, (m ?? 1) - 1, d ?? 1);
}

/** "Today", "Tomorrow", "Yesterday", "Dec 10" or "Dec 10, 2027" — plus the time for an instant. */
export function formatDue(due: string, now: Date = new Date()): string {
  const hasTime = due.length > 10;
  const date = hasTime ? new Date(due) : parseDay(due);
  if (Number.isNaN(date.getTime())) return due;
  const dayDiff = Math.round((parseDay(todayKey(date)).getTime() - parseDay(todayKey(now)).getTime()) / 86_400_000);
  const day =
    dayDiff === 0 ? 'Today'
    : dayDiff === 1 ? 'Tomorrow'
    : dayDiff === -1 ? 'Yesterday'
    : date.toLocaleDateString(undefined, {
      month: 'short',
      day: 'numeric',
      ...(date.getFullYear() !== now.getFullYear() ? { year: 'numeric' } : {}),
    });
  return hasTime ? `${day} ${date.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' })}` : day;
}

/** The viewer-local day an instant falls on, or the day itself — for overdue checks. */
export function localDueDay(due: string): string {
  return due.length > 10 ? todayKey(new Date(due)) : due.slice(0, 10);
}
