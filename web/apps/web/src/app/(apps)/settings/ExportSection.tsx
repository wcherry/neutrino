'use client';

import React, { useEffect, useState, useSyncExternalStore } from 'react';
import { ProgressBar } from '@neutrino/ui';
import { useAuth } from '@neutrino/auth';
import { useSessionKeyPair } from '@/hooks/useSessionKeyPair';
import { accountExport, canPickFolder, type ExportState } from '@/lib/accountExport/store';
import styles from './page.module.css';
import own from './ExportSection.module.css';

const IDLE: ExportState = { phase: 'idle' };
const SHOWN_FAILURES = 5;
const files = (n: number) => `${n.toLocaleString()} ${n === 1 ? 'file' : 'files'}`;

/** Settings → Account → Download your data (`agent_docs/account-export.md`). */
export function ExportSection() {
  const { user } = useAuth();
  const unlocked = !!useSessionKeyPair(user?.id);
  const state = useSyncExternalStore(accountExport.subscribe, accountExport.get, () => IDLE);
  const [unfinishedZip, setUnfinishedZip] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Not known while the page is built on the server.
  const [folders, setFolders] = useState(false);
  useEffect(() => setFolders(canPickFolder()), []);

  const userId = user?.id;
  useEffect(() => {
    if (!userId || state.phase === 'running') return;
    let current = true;
    accountExport.hasUnfinishedZip(userId).then((found) => { if (current) setUnfinishedZip(found); });
    return () => { current = false; };
  }, [userId, state.phase]);

  function start(to: 'folder' | 'zip') {
    if (!userId) return;
    setError(null);
    accountExport.start(userId, to).catch((err) => {
      setError(err instanceof Error && err.message ? err.message : 'The export could not start.');
    });
  }

  const running = state.phase === 'running';
  const progress = running ? state.progress : null;

  return (
    <section className={styles.section} data-testid="export-section" aria-labelledby="export-title">
      <h2 className={styles.sectionTitle} id="export-title">Download your data</h2>
      <p className={styles.sectionDesc}>
        Save everything in your account to this computer: your files in their folders, your photos
        with their dates and albums, and your calendars and tasks, in formats other apps open. The
        saved files are not encrypted, so keep them somewhere safe.
      </p>

      {state.phase === 'done' && (
        <div className={own.result} role="status">
          <p>
            Your export is finished: {files(state.result.files)} saved
            {state.folder ? ` in “${state.folder}”` : ' to your downloads'}.
            {' '}README.txt says what is in it and what is left out.
          </p>
          {state.result.failures.length > 0 && (
            <>
              <p>{files(state.result.failures.length)} could not be saved:</p>
              <ul>
                {state.result.failures.slice(0, SHOWN_FAILURES).map((f) => (
                  <li key={f.path}>{f.path}: {f.reason}</li>
                ))}
              </ul>
              {state.result.failures.length > SHOWN_FAILURES && <p>The rest are listed in README.txt.</p>}
            </>
          )}
        </div>
      )}
      {state.phase === 'stopped' && (
        <p className={own.result} role="alert">
          {state.message}{' '}
          {state.to === 'folder' ? 'To continue, export again and choose the same folder.' : 'What was finished is in your downloads.'}
        </p>
      )}
      {error && <p className={own.result} role="alert">{error}</p>}

      {progress ? (
        <div className={own.running}>
          <ProgressBar
            size="sm"
            indeterminate={progress.total === null}
            value={progress.done}
            max={progress.total || 1}
          />
          <p className={own.current} role="status">
            {progress.waiting
              ? 'Waiting for the server…'
              : progress.total === null
                ? 'Looking through your account…'
                : `${progress.done.toLocaleString()} of ${files(progress.total)}`}
          </p>
          {progress.current && !progress.waiting && <p className={own.current}>{progress.current}</p>}
          <p className={own.current}>Keep this tab open. You can go on using Neutrino in it.</p>
          <button type="button" className={styles.outlineBtn} onClick={accountExport.stop} disabled={state.phase === 'running' && state.stopping}>
            {state.phase === 'running' && state.stopping ? 'Stopping…' : 'Stop'}
          </button>
        </div>
      ) : !unlocked ? (
        <p className={styles.sectionDesc}>Unlock your encryption key to export your data.</p>
      ) : (
        <div className={own.actions}>
          {folders && (
            <button type="button" className={styles.outlineBtn} onClick={() => start('folder')}>
              Save to a folder
            </button>
          )}
          <button type="button" className={styles.outlineBtn} onClick={() => start('zip')}>
            {unfinishedZip ? 'Continue the ZIP export' : 'Download as ZIP files'}
          </button>
          {unfinishedZip && userId && (
            <button
              type="button"
              className={styles.outlineBtn}
              onClick={() => { void accountExport.forgetUnfinishedZip(userId).then(() => setUnfinishedZip(false)); }}
            >
              Start again
            </button>
          )}
        </div>
      )}
      {!running && unfinishedZip && (
        <p className={own.current}>
          An earlier export was not finished. The ZIP files it downloaded are kept, and continuing adds the rest.
        </p>
      )}
    </section>
  );
}
