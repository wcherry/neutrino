import type { ReminderResponse } from '@neutrino/api-calendar';

/**
 * Whether a reminder has come due since it was last shown, noting in `shown` that it now has been.
 *
 * It is known by its id and its time: one that repeats, or is on a repeating event, is the same
 * reminder at a new time. An id alone is from an older version, and means the time it has now.
 */
export function isNewlyDue(r: Pick<ReminderResponse, 'id' | 'dueTime'>, shown: Set<string>, now: Date): boolean {
  if (new Date(r.dueTime) > now) {
    shown.delete(r.id);
    return false;
  }
  const key = `${r.id}@${r.dueTime}`;
  if (shown.has(key)) return false;
  shown.add(key);
  return !shown.delete(r.id);
}
