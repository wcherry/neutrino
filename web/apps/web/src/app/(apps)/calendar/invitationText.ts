import type { InvitationResponse } from '@neutrino/api-calendar';

/** "Mon, 5 Jan 2099, 11:00 – 12:00", in the reader's own zone. An all-day event has no zone. */
export function eventWhen(e: InvitationResponse['event']): string {
  const day = { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric' } as const;
  const time = { hour: 'numeric', minute: '2-digit' } as const;
  const format = new Intl.DateTimeFormat(undefined, e.allDay ? { ...day, timeZone: 'UTC' } : { ...day, ...time });
  const text = format.formatRange(new Date(e.startTime), new Date(e.endTime));
  return e.recurrenceRule ? `${text}, repeating` : text;
}
