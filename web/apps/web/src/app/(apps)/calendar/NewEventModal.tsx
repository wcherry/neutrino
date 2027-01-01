'use client';

import React, { useRef, useState } from 'react';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { Plus, UserPlus, X, Paperclip } from 'lucide-react';
import { Button, Modal, ModalHeader, ModalBody, ModalFooter } from '@neutrino/ui';
import { calendarApi, type CreateAttachmentRequest } from '@/lib/api';
import type { NewEventModalProps, ReminderEntry } from './calendarTypes';
import { REMINDER_PRESETS } from './calendarConstants';
import { buildRepeatRule, parseRepeatRule, type RepeatRule } from './repeatRule';
import RepeatFields from './RepeatFields';
import { writableCalendars } from './calendars';
import { AVAILABILITY_OPTIONS } from './availability';
import type { Availability } from '@/lib/api';
import { scopeLabel } from './RecurrenceScopeModal';
import {
  shiftEndWithStart,
  timeOfFormValue,
  toAllDayFormValue,
  toTimedFormValue,
} from './calendarHelpers';

/** Times a previously all-day event falls back to when it becomes timed again. */
const DEFAULT_START_TIME = '09:00';
const DEFAULT_END_TIME = '10:00';
import { AddAttachmentModal, AttachmentItem } from './EventDetail';
import styles from './page.module.css';

export default function NewEventModal({ defaultDate, prefill, existingEvent, scope, calendars = [], onClose, onCreate, onUpdate, isPending }: NewEventModalProps) {
  const isEditMode = existingEvent !== undefined;
  // One occurrence on its own can't repeat, or move to another calendar.
  const showsRepeat = scope !== 'this';
  const choices = writableCalendars(calendars);
  const showsCalendar = scope !== 'this' && choices.length > 1;
  const initialCalendarId =
    existingEvent?.calendarId ?? choices.find((c) => c.isDefault)?.id ?? choices[0]?.id ?? '';

  const toLocal = (d: Date) =>
    new Date(d.getTime() - d.getTimezoneOffset() * 60000).toISOString().slice(0, 16);

  const [title, setTitle] = useState(existingEvent?.title ?? prefill?.title ?? '');
  const [description, setDescription] = useState(existingEvent?.description ?? prefill?.description ?? '');
  const [start, setStart] = useState(() => {
    if (existingEvent?.startTime) {
      return existingEvent.allDay
        ? existingEvent.startTime.slice(0, 10)
        : toLocal(new Date(existingEvent.startTime));
    }
    if (prefill?.startTime) return toLocal(new Date(prefill.startTime));
    return toLocal(defaultDate);
  });
  const [end, setEnd] = useState(() => {
    if (existingEvent?.endTime) {
      return existingEvent.allDay
        ? existingEvent.endTime.slice(0, 10)
        : toLocal(new Date(existingEvent.endTime));
    }
    if (prefill?.endTime) return toLocal(new Date(prefill.endTime));
    const d = new Date(defaultDate);
    d.setHours(d.getHours() + 1);
    return toLocal(d);
  });
  const [allDay, setAllDay] = useState(existingEvent?.allDay ?? prefill?.allDay ?? false);
  // The form's times are the browser's, so its zone is the one a repeat's end date is read in.
  const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const initialRule = existingEvent?.recurrenceRule ?? '';
  const initialAllDay = existingEvent?.allDay ?? false;
  const [repeat, setRepeat] = useState<RepeatRule | null>(() =>
    initialRule ? parseRepeatRule(initialRule, { allDay: initialAllDay, timeZone }) : null);
  // Until the repeat is changed, the stored rule is saved exactly as it was.
  const [repeatTouched, setRepeatTouched] = useState(false);
  const [calendarId, setCalendarId] = useState(initialCalendarId);
  const [location, setLocation] = useState(existingEvent?.location ?? prefill?.location ?? '');
  const [availability, setAvailability] = useState<Availability>(
    existingEvent?.availability ?? prefill?.availability ?? 'busy');
  const [attendees, setAttendees] = useState<string[]>(existingEvent?.attendees ?? prefill?.attendees ?? []);
  const [attendeeInput, setAttendeeInput] = useState('');
  // Who saving with the box ticked would invite. It starts ticked for guests added here, not for
  // ones already on the event: those may have come from an imported file.
  const invited = new Set((existingEvent?.guests ?? []).filter((g) => !g.failed).map((g) => g.email));
  const uninvited = scope === 'this' ? [] : attendees.filter((a) => !invited.has(a.trim().toLowerCase()));
  const before = existingEvent?.attendees ?? prefill?.attendees ?? [];
  const [inviteChoice, setInviteChoice] = useState<boolean | null>(null);
  const inviteGuests = uninvited.length > 0 && (inviteChoice ?? !uninvited.some((a) => before.includes(a)));
  const [reminders, setReminders] = useState<ReminderEntry[]>([]);
  const [showAddAttachment, setShowAddAttachment] = useState(false);
  // Pending attachments for create mode (no eventId yet — applied after event creation)
  const [pendingAttachments, setPendingAttachments] = useState<import('@/lib/api').CreateAttachmentRequest[]>([]);

  const qc = useQueryClient();
  const { data: attachmentsData } = useQuery({
    queryKey: ['attachments', existingEvent?.id],
    queryFn: () => calendarApi.listAttachments(existingEvent!.id),
    enabled: isEditMode,
  });
  const attachments = attachmentsData?.attachments ?? [];

  const createAttachment = useMutation({
    mutationFn: (req: CreateAttachmentRequest) => calendarApi.createAttachment(existingEvent!.id, req),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['attachments', existingEvent?.id] });
      setShowAddAttachment(false);
    },
  });

  const deleteAttachment = useMutation({
    mutationFn: (attachmentId: string) => calendarApi.deleteAttachment(existingEvent!.id, attachmentId),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['attachments', existingEvent?.id] }),
  });

  /**
   * Moving the start moves the end with it, so the event keeps its length rather
   * than ending before it begins — issue #129.
   */
  function handleStartChange(next: string) {
    setEnd((prevEnd) => shiftEndWithStart(start, next, prevEnd));
    setStart(next);
  }

  // The times an all-day event goes back to when it is un-ticked, so a toggle
  // and a change of mind returns the form to where it was.
  const lastTimes = useRef({ start: DEFAULT_START_TIME, end: DEFAULT_END_TIME });

  /**
   * The dates survive the toggle — issue #121. A `datetime-local` value is not a
   * valid `date` value or the reverse, so switching the input's type left the
   * browser holding a value it could not display and both fields came up blank.
   */
  function handleAllDayChange(checked: boolean) {
    if (checked) {
      lastTimes.current = {
        start: timeOfFormValue(start) ?? lastTimes.current.start,
        end: timeOfFormValue(end) ?? lastTimes.current.end,
      };
      setStart(toAllDayFormValue(start));
      setEnd(toAllDayFormValue(end));
    } else {
      setStart(toTimedFormValue(start, lastTimes.current.start));
      setEnd(toTimedFormValue(end, lastTimes.current.end));
    }
    setAllDay(checked);
  }

  function addAttendee() {
    const email = attendeeInput.trim().toLowerCase();
    if (!email || attendees.includes(email)) return;
    setAttendees((prev) => [...prev, email]);
    setAttendeeInput('');
  }

  function removeAttendee(email: string) {
    setAttendees((prev) => prev.filter((a) => a !== email));
  }

  function addReminder(minutes: number) {
    setReminders((prev) => [...prev, { id: crypto.randomUUID(), minutes }]);
  }

  function removeReminder(id: string) {
    setReminders((prev) => prev.filter((r) => r.id !== id));
  }

  /**
   * The rule to save. Rebuilt when the repeat was changed, or when all-day was, since an end
   * date is written differently for each; otherwise the stored rule, untouched.
   */
  function recurrenceRule(): string | null {
    if (!repeatTouched && (!repeat || allDay === initialAllDay)) return initialRule || null;
    return repeat ? buildRepeatRule(repeat, { allDay, timeZone }) : null;
  }

  function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (!title.trim()) return;
    if (repeat?.end.kind === 'on' && repeat.end.date < start.slice(0, 10)) return;
    const fields = {
      title: title.trim(),
      description: description.trim() || null,
      startTime: allDay ? `${start}T00:00:00Z` : new Date(start).toISOString(),
      endTime: allDay ? `${end}T23:59:59Z` : new Date(end).toISOString(),
      allDay,
      location: location.trim() || null,
      availability,
      attendees,
      ...(inviteGuests ? { inviteGuests } : {}),
      recurrenceRule: recurrenceRule(),
      timezone: allDay ? null : Intl.DateTimeFormat().resolvedOptions().timeZone,
    };
    if (isEditMode && existingEvent) {
      if (!showsRepeat) delete (fields as { recurrenceRule?: string | null }).recurrenceRule;
      // Sent only when changed: an unchanged one would still be checked as a move.
      const moved = showsCalendar && calendarId && calendarId !== initialCalendarId;
      onUpdate?.(moved ? { ...fields, calendarId } : fields, existingEvent.id);
    } else {
      onCreate({ ...fields, calendarId: calendarId || null }, reminders.map((r) => r.minutes), pendingAttachments);
    }
  }

  const unusedPresets = REMINDER_PRESETS.filter(
    (p) => !reminders.some((r) => r.minutes === p.minutes)
  );

  return (
    <>
    <Modal open onClose={onClose} size="md">
      <ModalHeader title={isEditMode ? 'Edit Event' : 'New Event'} onClose={onClose} />
      <ModalBody>
        <form id="new-event-form" onSubmit={handleSubmit} style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
          {scope && <div className={styles.formHint} data-testid="edit-scope">Saving to: {scopeLabel(scope, 'event')}</div>}
          {/* Title */}
          <div className={styles.formGroup}>
            <label htmlFor="new-event-modal-title" className={styles.formLabel}>Title</label>
            <input id="new-event-modal-title"
              className={styles.formInput}
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              placeholder="Event title"
              autoFocus
              required
            />
          </div>

          {/* Start / End */}
          <div className={styles.formRow}>
            <div className={styles.formGroup}>
              <label htmlFor="new-event-modal-start" className={styles.formLabel}>Start</label>
              <input id="new-event-modal-start"
                className={styles.formInput}
                type={allDay ? 'date' : 'datetime-local'}
                value={start}
                onChange={(e) => handleStartChange(e.target.value)}
              />
            </div>
            <div className={styles.formGroup}>
              <label htmlFor="new-event-modal-end" className={styles.formLabel}>End</label>
              <input id="new-event-modal-end"
                className={styles.formInput}
                type={allDay ? 'date' : 'datetime-local'}
                value={end}
                onChange={(e) => setEnd(e.target.value)}
              />
            </div>
          </div>

          {/* All-day */}
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <input
              type="checkbox"
              id="allDay"
              checked={allDay}
              onChange={(e) => handleAllDayChange(e.target.checked)}
            />
            <label htmlFor="allDay" className={styles.formLabel} style={{ margin: 0 }}>All day</label>
          </div>

          {/* Recurrence */}
          {showsRepeat && (
            <RepeatFields
              rule={repeat}
              customRule={!repeatTouched && !repeat && initialRule ? initialRule : null}
              start={start}
              onChange={(rule) => {
                setRepeat(rule);
                setRepeatTouched(true);
              }}
            />
          )}

          {/* Calendar */}
          {showsCalendar && (
            <div className={styles.formGroup}>
              <label className={styles.formLabel} htmlFor="event-calendar">Calendar</label>
              <select
                id="event-calendar"
                className={styles.formInput}
                value={calendarId}
                onChange={(e) => setCalendarId(e.target.value)}
              >
                {choices.map((c) => (
                  <option key={c.id} value={c.id}>{c.name}</option>
                ))}
              </select>
            </div>
          )}

          {/* Availability */}
          <div className={styles.formGroup}>
            <label className={styles.formLabel} htmlFor="event-availability">Show as</label>
            <select
              id="event-availability"
              className={styles.formInput}
              value={availability}
              onChange={(e) => setAvailability(e.target.value as Availability)}
            >
              {AVAILABILITY_OPTIONS.map((o) => (
                <option key={o.value} value={o.value}>{o.label}</option>
              ))}
            </select>
          </div>

          {/* Location */}
          <div className={styles.formGroup}>
            <label htmlFor="new-event-modal-location" className={styles.formLabel}>Location</label>
            <input id="new-event-modal-location"
              className={styles.formInput}
              value={location}
              onChange={(e) => setLocation(e.target.value)}
              placeholder="Optional"
            />
          </div>

          {/* Description */}
          <div className={styles.formGroup}>
            <label htmlFor="new-event-modal-description" className={styles.formLabel}>Description</label>
            <textarea id="new-event-modal-description"
              className={`${styles.formInput} ${styles.formTextarea}`}
              value={description}
              onChange={(e) => setDescription(e.target.value)}
              placeholder="Optional"
              rows={3}
            />
          </div>

          {/* Attendees */}
          <div className={styles.formGroup}>
            <label htmlFor="new-event-modal-guests" className={styles.formLabel}>Guests</label>
            <div className={styles.attendeeInput}>
              <UserPlus size={14} className={styles.attendeeIcon} />
              <input
                id="new-event-modal-guests"
                className={styles.attendeeInputField}
                type="email"
                value={attendeeInput}
                onChange={(e) => setAttendeeInput(e.target.value)}
                onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); addAttendee(); } }}
                placeholder="Add guest email"
              />
              <button type="button" className={styles.attendeeAddBtn} onClick={addAttendee}>Add</button>
            </div>
            {attendees.length > 0 && (
              <div className={styles.attendeeList}>
                {attendees.map((email) => (
                  <div key={email} className={styles.attendeeChip}>
                    <span>{email}</span>
                    <button type="button" onClick={() => removeAttendee(email)} className={styles.attendeeRemoveBtn} aria-label={`Remove ${email}`}>
                      <X size={10} />
                    </button>
                  </div>
                ))}
              </div>
            )}
            {uninvited.length > 0 && (
              <label className={styles.formHint}>
                <input type="checkbox" checked={inviteGuests} onChange={(e) => setInviteChoice(e.target.checked)} />{' '}
                Send an invitation to {uninvited.join(', ')}
              </label>
            )}
          </div>

          {/* Attachments */}
          <div className={styles.formGroup}>
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
              <label className={styles.formLabel}>Attachments</label>
              <button
                type="button"
                className={styles.reminderNewBtn}
                onClick={() => setShowAddAttachment(true)}
                title="Add attachment"
              >
                <Plus size={12} />
              </button>
            </div>

            {isEditMode ? (
              <>
                {attachments.length === 0 && (
                  <div style={{ fontSize: 12, color: 'var(--color-text-tertiary)', marginTop: 4 }}>None</div>
                )}
                {attachments.map((a) => (
                  <AttachmentItem
                    key={a.id}
                    attachment={a}
                    onDelete={() => deleteAttachment.mutate(a.id)}
                  />
                ))}
              </>
            ) : (
              <>
                {pendingAttachments.length === 0 && (
                  <div style={{ fontSize: 12, color: 'var(--color-text-tertiary)', marginTop: 4 }}>None</div>
                )}
                {pendingAttachments.map((a, i) => (
                  <div key={i} className={styles.detailAttachment}>
                    <Paperclip size={12} style={{ flexShrink: 0, color: 'var(--color-text-secondary)' }} />
                    <div style={{ flex: 1, minWidth: 0, fontSize: 12 }}>
                      {a.note ?? a.name ?? a.fileId}
                    </div>
                    <button
                      type="button"
                      className={`${styles.reminderActionBtn} ${styles.reminderActionDelete}`}
                      onClick={() => setPendingAttachments((prev) => prev.filter((_, j) => j !== i))}
                      title="Remove"
                    >
                      <X size={11} />
                    </button>
                  </div>
                ))}
              </>
            )}
          </div>

          {/* Reminders — create only: `onUpdate` takes no reminders, so in edit
              mode the control would silently drop whatever was picked. */}
          {!isEditMode && (
          <div className={styles.formGroup}>
            <label className={styles.formLabel}>Reminders</label>
            {reminders.map((r) => {
              const preset = REMINDER_PRESETS.find((p) => p.minutes === r.minutes);
              return (
                <div key={r.id} className={styles.reminderEntry}>
                  <span className={styles.reminderEntryLabel}>{preset?.label ?? `${r.minutes} min before`}</span>
                  <button type="button" onClick={() => removeReminder(r.id)} className={styles.reminderEntryRemove}>
                    <X size={12} />
                  </button>
                </div>
              );
            })}
            {unusedPresets.length > 0 && (
              <select
                aria-label="Add reminder"
                className={styles.formInput}
                value=""
                onChange={(e) => {
                  if (e.target.value !== '') addReminder(Number(e.target.value));
                }}
              >
                <option value="">+ Add reminder…</option>
                {unusedPresets.map((p) => (
                  <option key={p.minutes} value={p.minutes}>{p.label}</option>
                ))}
              </select>
            )}
          </div>
          )}
        </form>
      </ModalBody>
      <ModalFooter>
        <Button type="button" onClick={onClose}>Cancel</Button>
        <Button form="new-event-form" type="submit" disabled={isPending}>
          {isPending ? 'Saving…' : isEditMode ? 'Save Changes' : 'Create Event'}
        </Button>
      </ModalFooter>
    </Modal>

    {showAddAttachment && (
      <AddAttachmentModal
        eventId={existingEvent?.id ?? ''}
        onClose={() => setShowAddAttachment(false)}
        onCreate={(req) => {
          if (isEditMode) {
            createAttachment.mutate(req);
          } else {
            setPendingAttachments((prev) => [...prev, req]);
            setShowAddAttachment(false);
          }
        }}
        isPending={isEditMode ? createAttachment.isPending : false}
      />
    )}
  </>
  );
}
