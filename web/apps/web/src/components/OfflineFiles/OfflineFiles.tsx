'use client';

import { useEffect, useState, useSyncExternalStore } from 'react';
import Link from 'next/link';
import { useOnlineStatus } from '@neutrino/offline';
import { hrefForFile } from '@/app/(apps)/drive/routeForFile';
import { offlineSummary, syncOffline } from '@/lib/offlineFiles';
import styles from './OfflineFiles.module.css';

const SYNC_MS = 60_000;
/** While something waits for the server. The browser doesn't always say when it is back. */
const RETRY_MS = 15_000;

/**
 * Keeps this device's files in step with the server while any page is open, and says what is here:
 * which files can be opened when there is no connection, and any edit that could not be sent because
 * the file was changed elsewhere, which only opening it settles.
 *
 * `quiet` over an editor, which says how its own file stands and owns the corners of the screen.
 */
export function OfflineFiles({ userId, quiet }: { userId: string; quiet: boolean }) {
  const connected = useOnlineStatus();
  const { files, reachable } = useSyncExternalStore(offlineSummary.subscribe, offlineSummary.get, offlineSummary.get);
  const online = connected && reachable;
  const [hidden, setHidden] = useState(false);

  useEffect(() => { setHidden(false); }, [online]);

  useEffect(() => {
    void syncOffline(userId);
    const onOnline = () => { void syncOffline(userId); };
    window.addEventListener('online', onOnline);
    return () => window.removeEventListener('online', onOnline);
  }, [userId]);

  const waiting = !online || files.some((f) => f.unsent && !f.refused);
  useEffect(() => {
    // Kept files are only looked at again when the connection comes back, or the app is opened.
    const timer = setInterval(() => { void syncOffline(userId, { refresh: false }); }, waiting ? RETRY_MS : SYNC_MS);
    return () => clearInterval(timer);
  }, [userId, waiting]);

  const shown = online ? files.filter((f) => f.refused) : files;
  if (quiet || hidden || (online && shown.length === 0)) return null;

  return (
    <section className={styles.banner} aria-label={online ? 'Changes not sent' : 'Offline'}>
      <p className={styles.title}>{online ? 'Changes made offline need you' : 'You’re offline'}</p>
      <p className={styles.detail}>
        {online
          ? 'These files were also changed somewhere else, or can’t be saved to any more. Open one to choose what to keep.'
          : shown.length > 0
            ? 'You can still open these, and your changes are sent when you’re back online:'
            : 'No files are kept on this device. To keep one, open it and choose “Make available offline” from its File menu.'}
      </p>
      {shown.length > 0 && (
        <ul className={styles.files}>
          {shown.map((file) => (
            <li key={file.id}>
              <Link href={hrefForFile({ id: file.id, name: file.name, mimeType: file.mimeType ?? '' })}>{file.name}</Link>
              {!online && file.unsent && <span className={styles.detail}> · changes waiting</span>}
            </li>
          ))}
        </ul>
      )}
      <button type="button" className={styles.dismiss} onClick={() => setHidden(true)}>Hide</button>
    </section>
  );
}
