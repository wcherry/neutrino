'use client';

import { Info } from 'lucide-react';
import { useEffect, useState } from 'react';
import { invitationLinkApi, type InvitationReply, type InvitationResponse } from '@neutrino/api-calendar';
import { eventWhen } from '../../(apps)/calendar/invitationText';
import { BrandRow } from '../sign-in/BrandRow';
import styles from '../sign-in/page.module.css';
import own from './page.module.css';

const ANSWERS: [Exclude<InvitationReply, 'pending'>, string][] = [['accepted', 'Yes'], ['tentative', 'Maybe'], ['declined', 'No']];

const SAID: Record<InvitationReply, string> = {
  pending: '',
  accepted: 'You said yes.',
  tentative: 'You said maybe.',
  declined: 'You said no.',
};

/**
 * Where the links in an invitation email lead: `/invitation#t=<token>&r=accepted`. The token comes
 * after the `#`, so no server sees it in an address. Opening the page answers nothing, because
 * mail scanners open links too: the answer the link named is only put forward to be confirmed.
 */
export default function InvitationPage() {
  const [token, setToken] = useState('');
  const [wants, setWants] = useState<InvitationReply | 'stop' | null>(null);
  const [invitation, setInvitation] = useState<InvitationResponse | null>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [stopped, setStopped] = useState(false);

  useEffect(() => {
    const params = new URLSearchParams(window.location.hash.slice(1));
    const t = params.get('t') ?? '';
    const r = ANSWERS.find(([value]) => value === params.get('r'))?.[0];
    setToken(t);
    setWants(params.has('stop') ? 'stop' : r ?? null);
    invitationLinkApi.read(t).then(setInvitation, (e: Error) => setError(e.message));
  }, []);

  async function run(what: () => Promise<void>) {
    setBusy(true);
    setError('');
    try {
      await what();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Something went wrong. Try again.');
    } finally {
      setBusy(false);
    }
  }
  const answer = (reply: InvitationReply) => run(async () => {
    setInvitation(await invitationLinkApi.reply(token, reply));
    setWants(null);
  });
  const stop = () => run(async () => {
    await invitationLinkApi.stop(token);
    setStopped(true);
  });

  const said = invitation && invitation.reply !== 'pending' && wants === null;
  return (
    <div className={styles.page}>
      <main className={styles.card}>
        <BrandRow />
        <h1 className={styles.heading}>{invitation?.event.title ?? 'Invitation'}</h1>
        {!invitation && !error && <p className={styles.sub}>Opening your invitation…</p>}
        {invitation && (
          <>
            <dl className={own.details}>
              <dt>When</dt>
              <dd>{eventWhen(invitation.event)}</dd>
              {invitation.event.location && <><dt>Where</dt><dd>{invitation.event.location}</dd></>}
              <dt>From</dt>
              <dd>{invitation.organizerName} ({invitation.organizerEmail})</dd>
              <dt>To</dt>
              <dd>{invitation.email}</dd>
              {invitation.event.description && <><dt>Notes</dt><dd className={own.notes}>{invitation.event.description}</dd></>}
            </dl>
            {wants !== 'stop' && (
              <>
                <p className={styles.sub} role="status">
                  {said ? `${SAID[invitation.reply]} ${invitation.organizerName} will be told. You can still change it.` : 'Are you coming?'}
                </p>
                <div className={own.answers} role="group" aria-label="Are you coming?">
                  {ANSWERS.map(([value, label]) => {
                    // The link's own answer stands out, waiting for a click.
                    const chosen = wants ? wants === value : invitation.reply === value;
                    return (
                      <button key={value} type="button" disabled={busy} aria-pressed={invitation.reply === value}
                        className={`${own.answer} ${chosen ? own.chosen : ''}`} onClick={() => void answer(value)}>
                        {label}
                      </button>
                    );
                  })}
                </div>
              </>
            )}
            {stopped ? (
              <p className={styles.sub} role="status">No more invitations will be sent to {invitation.email} from here.</p>
            ) : (
              <button type="button" className={wants === 'stop' ? styles.submit : own.quiet} disabled={busy} onClick={() => void stop()}>
                Stop invitations to {invitation.email}
              </button>
            )}
          </>
        )}
        {error && (
          <p className={styles.notice} role="alert">
            <Info size={16} aria-hidden="true" />
            <span>{error}</span>
          </p>
        )}
      </main>
    </div>
  );
}
