'use client';

import React from 'react';
import { Button } from '@neutrino/ui';
import { Users } from 'lucide-react';
import type { People } from '@/lib/people/usePeople';
import styles from './page.module.css';

/** The offer to find people, how far that has got, and what stopped it. */
export function PeopleScan({ people, on, onTurnOn }: { people: People; on: boolean; onTurnOn: () => void }) {
  const { status, message, scan, everybody } = people;
  if (status === 'failed') {
    return <p className={styles.scanLine} role="alert">The people in your photos could not be opened: {message}.</p>;
  }
  const { state, progress, unopened } = scan;
  const line = {
    off: null,
    done: unopened ? `${unopened} ${unopened === 1 ? 'photo' : 'photos'} could not be opened to look for people. They are tried again next time.` : null,
    looking: progress ? `Looking for people: ${progress.done} of ${progress.total} photos. Keep Photos open.` : 'Looking for people…',
    paused: 'Paused.',
    elsewhere: 'Another tab is looking for people. Reload this one to see who it has found.',
    failed: 'The search for people stopped. It carries on the next time you open Photos.',
  }[state];
  return (
    <>
      {line && (
        <p className={styles.scanLine} role="status">
          {line}
          {(state === 'looking' || state === 'paused') && (
            <Button variant="ghost" size="sm" onClick={() => scan.pause(state === 'looking')}>
              {state === 'looking' ? 'Pause' : 'Continue'}
            </Button>
          )}
        </p>
      )}
      {!on ? (
        <div className={styles.emptyState}>
          <Users size={48} className={styles.emptyIcon} />
          <p>Find the people in your photos and see each person&apos;s photos together.</p>
          <p className={styles.scanNote}>
            This happens on your device, so nobody else sees your photos, and the names are encrypted. The first time,
            every photo is downloaded once, which can take hours for a large library.
          </p>
          <Button onClick={onTurnOn}>Find people</Button>
        </div>
      ) : everybody.length === 0 && state === 'done' && !unopened && (
        <div className={styles.emptyState}>
          <Users size={48} className={styles.emptyIcon} />
          <p>No people found yet. When you add photos of people, they appear here.</p>
        </div>
      )}
    </>
  );
}
