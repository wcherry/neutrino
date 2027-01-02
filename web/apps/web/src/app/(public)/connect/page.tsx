'use client';

import Link from 'next/link';
import { useEffect, useState } from 'react';
import { QueryClientProvider } from '@tanstack/react-query';
import { calendarApi } from '@neutrino/api-calendar';
import { authApi, type ConnectionRequest } from '@neutrino/auth';
import { createQueryClient } from '@/lib/queryClient';
import { signInHref } from '@/lib/signInRedirect';
import { Area, FolderPicker, ReachPicker } from '../../(apps)/settings/accessPickers';
import { NO_ACCESS, choicesProblem, scopesFor, type TokenChoices } from '../../(apps)/settings/accessTokenScopes';
import { BrandRow } from '../sign-in/BrandRow';
import styles from '../sign-in/page.module.css';
import own from './page.module.css';

/** What the app put in the address. */
interface Asked {
  clientId: string;
  redirectUri: string;
  codeChallenge: string;
  codeChallengeMethod: string;
  state?: string;
  resource?: string;
}

interface Ready {
  asked: Asked;
  from: ConnectionRequest;
  email: string;
  userId: string;
}

function readAddress(search: string): Asked {
  const q = new URLSearchParams(search);
  return {
    clientId: q.get('client_id') ?? '',
    redirectUri: q.get('redirect_uri') ?? '',
    codeChallenge: q.get('code_challenge') ?? '',
    codeChallengeMethod: q.get('code_challenge_method') ?? '',
    state: q.get('state') ?? undefined,
    resource: q.get('resource') ?? undefined,
  };
}

/**
 * `/connect`: where an app such as Claude sends the browser to be connected to the account
 * (agent_docs/claude-connector.md). The person signs in first if they have to, sees who is asking,
 * chooses what it may do, and is sent back to the app.
 *
 * The server works out who is asking from the address the answer goes to, and refuses any that
 * isn't one of the apps that can be connected. Until it has, nothing here sends the browser there.
 */
export default function ConnectPage() {
  const [ready, setReady] = useState<Ready | null>(null);
  const [error, setError] = useState('');
  const [choices, setChoices] = useState<TokenChoices>({ ...NO_ACCESS, calendar: 'read', tasks: 'read' });
  const [mayDelete, setMayDelete] = useState(false);
  const [queryClient] = useState(createQueryClient);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    document.title = 'Connect an app';
    void (async () => {
      const asked = readAddress(window.location.search);
      let profile: { id: string; email: string };
      try {
        profile = await authApi.getProfile().catch(async () => {
          await authApi.refresh();
          return authApi.getProfile();
        });
      } catch {
        window.location.replace(signInHref(`/connect${window.location.search}`));
        return;
      }
      try {
        const from = await authApi.getConnectionRequest(asked.clientId, asked.redirectUri);
        setReady({ asked, from, email: profile.email, userId: profile.id });
      } catch (e) {
        setError(e instanceof Error && e.message ? e.message : 'Something went wrong. Try again from the app.');
      }
    })();
  }, []);

  if (!ready) {
    return (
      <div className={styles.page}>
        <main className={styles.card}>
          <BrandRow />
          <h1 className={styles.heading}>Connect an app</h1>
          {error ? (
            <>
              <p className={styles.error} role="alert">{error}</p>
              <p className={styles.footer}>
                <Link href="/drive" className={styles.footerLink}>Go to Neutrino</Link>
              </p>
            </>
          ) : (
            <p className={styles.sub} role="status">One moment…</p>
          )}
        </main>
      </div>
    );
  }

  const { asked, from, email, userId } = ready;
  const isClaude = from.appName === 'Claude';
  const changes = [
    ...(choices.calendar === 'write' ? ['events', 'reminders'] : []),
    ...(choices.tasks === 'write' ? ['tasks'] : []),
  ];

  const set = (patch: Partial<TokenChoices>) => {
    setChoices((c) => ({ ...c, ...patch }));
    setError('');
  };

  async function connect(e: React.FormEvent) {
    e.preventDefault();
    const problem = choicesProblem(choices);
    if (problem) {
      setError(problem);
      return;
    }
    setBusy(true);
    setError('');
    try {
      const to = await authApi.approveConnection({
        ...asked,
        scopes: scopesFor(choices, mayDelete),
      });
      window.location.assign(to);
    } catch (err) {
      setError(err instanceof Error && err.message ? err.message : 'Could not connect. Try again.');
      setBusy(false);
    }
  }

  function cancel() {
    const to = new URL(asked.redirectUri);
    to.searchParams.set('error', 'access_denied');
    if (asked.state !== undefined) to.searchParams.set('state', asked.state);
    to.searchParams.set('iss', from.issuer);
    window.location.assign(to.href);
  }

  return (
    <div className={styles.page}>
      <main className={styles.card}>
        <BrandRow />
        <h1 className={styles.heading}>
          {isClaude ? 'Let Claude use your Neutrino account?' : 'Let an app on this computer use your Neutrino account?'}
        </h1>
        <p className={styles.sub}>Signed in as {email}</p>
        <form onSubmit={connect}>
          <QueryClientProvider client={queryClient}>
            <div className={own.choices}>
              <Area
                label="Calendar and reminders"
                value={choices.calendar}
                options={[['none', 'No access'], ['read', 'Read'], ['write', 'Read & change']]}
                onChange={(calendar) => set({ calendar })}
              >
                <ReachPicker
                  what="calendars"
                  reach={choices.calendars}
                  onChange={(calendars) => set({ calendars })}
                  // The apps work out a holiday calendar's days themselves, so there is nothing in one to read.
                  load={() => calendarApi.listCalendars().then((r) => r.calendars.filter((c) => c.kind !== 'holidays'))}
                  queryKey="connect-calendars"
                />
              </Area>
              <Area
                label="Tasks"
                value={choices.tasks}
                options={[['none', 'No access'], ['read', 'Read'], ['write', 'Read & change']]}
                onChange={(tasks) => set({ tasks })}
              >
                <ReachPicker
                  what="lists"
                  reach={choices.lists}
                  onChange={(lists) => set({ lists })}
                  load={() => calendarApi.listTaskLists().then((r) => r.taskLists)}
                  queryKey="connect-lists"
                />
              </Area>
              <Area
                label="Files and folders"
                value={choices.drive}
                options={[['none', 'No access'], ['list', 'Names only']]}
                onChange={(drive) => set({ drive })}
              >
                <FolderPicker rootId={userId} selected={choices.folders} onChange={(folders) => set({ folders })} />
              </Area>
              {changes.length > 0 && (
                <label className={own.choice}>
                  <input type="checkbox" checked={mayDelete} onChange={(e) => setMayDelete(e.target.checked)} />
                  It may also delete {changes.join(', ').replace(/, (\w+)$/, ' and $1')}
                </label>
              )}
            </div>
          </QueryClientProvider>
          <ul className={own.facts}>
            <li>It sees titles, times, places, notes and guests.</li>
            {choices.calendar === 'write' && (
              <li>Guests you already invited are told when it changes{mayDelete && ' or deletes'} their event.</li>
            )}
            <li>It can never open your files, notes or documents.</li>
            {isClaude ? (
              <li>What it reads goes to Anthropic, the company that makes Claude.</li>
            ) : (
              <li>Go on only if you just asked for this in an app on this computer.</li>
            )}
            <li>You can disconnect it at any time in Settings, under Security.</li>
          </ul>
          {error && <p className={styles.error} role="alert">{error}</p>}
          <button type="submit" className={styles.submit} disabled={busy}>
            {busy ? 'Connecting…' : 'Connect'}
          </button>
          <button type="button" className={own.cancel} onClick={cancel} disabled={busy}>Cancel</button>
        </form>
      </main>
    </div>
  );
}
