'use client';

import Link from 'next/link';
import { useEffect, useState } from 'react';
import { calendarApi } from '@neutrino/api-calendar';
import { authApi, type ConnectionRequest } from '@neutrino/auth';
import { signInHref } from '@/lib/signInRedirect';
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
  calendars: { id: string; name: string }[];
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
 * ticks what it may read, and is sent back to the app.
 *
 * The server works out who is asking from the address the answer goes to, and refuses any that
 * isn't one of the apps that can be connected. Until it has, nothing here sends the browser there.
 */
export default function ConnectPage() {
  const [ready, setReady] = useState<Ready | null>(null);
  const [error, setError] = useState('');
  const [all, setAll] = useState(true);
  const [picked, setPicked] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    document.title = 'Connect an app';
    void (async () => {
      const asked = readAddress(window.location.search);
      let email: string;
      try {
        email = (await authApi.getProfile().catch(async () => {
          await authApi.refresh();
          return authApi.getProfile();
        })).email;
      } catch {
        window.location.replace(signInHref(`/connect${window.location.search}`));
        return;
      }
      try {
        const from = await authApi.getConnectionRequest(asked.clientId, asked.redirectUri);
        const { calendars } = await calendarApi.listCalendars();
        // The apps work out a holiday calendar's days themselves, so there is nothing in one to read.
        setReady({ asked, from, email, calendars: calendars.filter((c) => c.kind !== 'holidays') });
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

  const { asked, from, email, calendars } = ready;
  const isClaude = from.appName === 'Claude';

  async function connect(e: React.FormEvent) {
    e.preventDefault();
    if (!all && picked.length === 0) {
      setError('Tick at least one calendar.');
      return;
    }
    setBusy(true);
    setError('');
    try {
      const to = await authApi.approveConnection({
        ...asked,
        scopes: [{ permission: 'calendar:read', resources: all ? '*' : picked }],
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
          {isClaude ? 'Let Claude read your calendar?' : 'Let an app on this computer read your calendar?'}
        </h1>
        <p className={styles.sub}>Signed in as {email}</p>
        <form onSubmit={connect}>
          <fieldset className={own.choices}>
            <legend>It may read</legend>
            <label className={own.choice}>
              <input type="checkbox" checked={all} onChange={(e) => { setAll(e.target.checked); setError(''); }} />
              All calendars, including ones made later
            </label>
            {!all && calendars.map((c) => (
              <label key={c.id} className={`${own.choice} ${own.indent}`}>
                <input
                  type="checkbox"
                  checked={picked.includes(c.id)}
                  onChange={(e) => {
                    setPicked(e.target.checked ? [...picked, c.id] : picked.filter((id) => id !== c.id));
                    setError('');
                  }}
                />
                {c.name}
              </label>
            ))}
          </fieldset>
          <ul className={own.facts}>
            <li>It sees your events: their titles, times, places, notes and guests.</li>
            <li>It can&apos;t change anything, and it can&apos;t see your files.</li>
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
