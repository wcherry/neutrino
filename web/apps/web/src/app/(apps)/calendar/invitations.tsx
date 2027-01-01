'use client';

import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Modal, ModalBody, ModalHeader } from '@neutrino/ui';
import { calendarApi, type EventGuest, type EventResponse, type InvitationReply, type InvitationResponse } from '@neutrino/api-calendar';
import pageStyles from './page.module.css';
import { eventWhen } from './invitationText';
import styles from './invitations.module.css';

export const INVITATIONS_KEY = ['calendar-invitations'];

const ANSWERS: [InvitationReply, string][] = [['accepted', 'Yes'], ['tentative', 'Maybe'], ['declined', 'No']];

const SAID: Record<InvitationReply, string> = {
  pending: 'No reply yet', accepted: 'Yes', tentative: 'Maybe', declined: 'No',
};

export function AnswerButtons({ title, reply, onAnswer, disabled }: {
  /** The event's title, for what a screen reader says. */
  title: string;
  reply: InvitationReply;
  onAnswer: (reply: InvitationReply) => void;
  disabled?: boolean;
}) {
  return (
    <div className={styles.answers} role="group" aria-label={`Are you going to ${title}?`}>
      {ANSWERS.map(([value, label]) => (
        <button key={value} type="button" className={styles.answer} aria-pressed={reply === value}
          disabled={disabled} onClick={() => { if (reply !== value) onAnswer(value); }}>
          {label}
        </button>
      ))}
    </div>
  );
}

export function useAnswer() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ id, reply }: { id: string; reply: InvitationReply }) => calendarApi.replyToInvitation(id, reply),
    // Also when it failed: a cancelled event is refused, and then it should go from the list.
    onSettled: () => {
      void qc.invalidateQueries({ queryKey: INVITATIONS_KEY });
      void qc.invalidateQueries({ queryKey: ['events'] });
    },
  });
}

export function useInvitations() {
  return useQuery({
    queryKey: INVITATIONS_KEY,
    queryFn: () => calendarApi.listInvitations(),
    refetchInterval: 60_000,
  }).data?.invitations ?? [];
}

function InvitationList({ invitations }: { invitations: InvitationResponse[] }) {
  const answer = useAnswer();
  return (
    <>
      {invitations.map((i) => (
        <div key={i.id} className={styles.item} data-testid="invitation">
          <div className={styles.title}>{i.event.title}</div>
          <div className={styles.meta}>{eventWhen(i.event)}</div>
          {i.event.location && <div className={styles.meta}>{i.event.location}</div>}
          <div className={styles.meta}>From {i.organizerName} ({i.organizerEmail})</div>
          <AnswerButtons title={i.event.title} reply={i.reply} disabled={answer.isPending}
            onAnswer={(reply) => answer.mutate({ id: i.id, reply })} />
        </div>
      ))}
      {answer.error && <div className={pageStyles.calendarError} role="alert">{answer.error.message}</div>}
    </>
  );
}

/** Unanswered invitations, in the sidebar. Nothing when there are none. */
export function InvitationsPanel({ invitations }: { invitations: InvitationResponse[] }) {
  const waiting = invitations.filter((i) => i.reply === 'pending');
  if (waiting.length === 0) return null;
  return (
    <section aria-label="Invitations">
      <div className={pageStyles.sidebarHeading}>
        <span className={pageStyles.sidebarTitle}>Invitations</span>
      </div>
      <InvitationList invitations={waiting} />
    </section>
  );
}

/** Every invitation to something still to come, where a notification leads. */
export function InvitationsModal({ invitations, onClose }: { invitations: InvitationResponse[]; onClose: () => void }) {
  return (
    <Modal open onClose={onClose} size="sm">
      <ModalHeader title="Invitations" onClose={onClose} />
      <ModalBody>
        {invitations.length === 0
          ? <p className={styles.meta}>You have no invitations to anything still to come.</p>
          : <InvitationList invitations={invitations} />}
      </ModalBody>
    </Modal>
  );
}

const saidOf = (g: EventGuest) => (g.failed ? 'Could not be reached' : SAID[g.reply]);

/** Who is on an event and, where they were invited, what they said; and the user's own answer. */
export function EventPeople({ event, onAnswered }: { event: EventResponse; onAnswered?: () => void }) {
  const answer = useAnswer();
  const guests = new Map((event.guests ?? []).map((g) => [g.email, g]));
  const mine = event.invitation;
  const reply = answer.data?.reply ?? mine?.reply;
  return (
    <>
      {mine && reply && (
        <div className={styles.item}>
          <div className={styles.meta}>{mine.organizerName} ({mine.organizerEmail}) invited you. Only they can change it.</div>
          <AnswerButtons title={event.title} reply={reply} disabled={answer.isPending}
            onAnswer={(r) => answer.mutate({ id: mine.invitationId, reply: r }, {
              // Saying no takes it out of the calendar.
              onSuccess: () => { if (r === 'declined') onAnswered?.(); },
            })} />
          {answer.error && <div className={pageStyles.calendarError} role="alert">{answer.error.message}</div>}
        </div>
      )}
      {event.attendees.length > 0 && (
        <div style={{ marginTop: 10 }}>
          <div className={pageStyles.detailSectionLabel}>Guests ({event.attendees.length})</div>
          {event.attendees.map((email) => {
            const g = guests.get(email.trim().toLowerCase());
            return (
              <div key={email} className={styles.guest} data-testid="event-guest">
                <span>{email}</span>
                {g && <span className={`${styles.said} ${g.failed ? styles.failed : ''}`}>{saidOf(g)}</span>}
              </div>
            );
          })}
          {guests.size > 0 && <div className={styles.meta}>Guests are told when you change or delete this.</div>}
        </div>
      )}
    </>
  );
}
