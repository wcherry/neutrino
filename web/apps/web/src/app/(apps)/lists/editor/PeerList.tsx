'use client';

/**
 * Who else has this list open, from the relay's presence messages: one initial each, with the
 * full name on hover. Nothing shows while this person is alone or the relay is off; "Reconnecting"
 * shows while it is trying to get back.
 */

import type { RelayStatus } from '@/lib/relayClient';
import type { ListPeer } from './useListDocument';
import styles from './ListEditor.module.css';

const SHOWN = 4;

function initial(name: string): string {
  return Array.from(name.trim())[0]?.toUpperCase() ?? '?';
}

export function PeerList({ peers, status }: { peers: ListPeer[]; status: RelayStatus | 'off' }) {
  if (status === 'offline') return <span className={styles.liveStatus}>Reconnecting…</span>;
  if (peers.length === 0) return null;
  const names = peers.map((p) => p.name);
  const label = `Also here: ${names.join(', ')}`;
  return (
    <span className={styles.peers} role="group" aria-label={label} title={label}>
      {peers.slice(0, SHOWN).map((p) => (
        <span key={p.conn} className={styles.peer} aria-hidden="true">{initial(p.name)}</span>
      ))}
      {peers.length > SHOWN && <span className={styles.peer} aria-hidden="true">+{peers.length - SHOWN}</span>}
    </span>
  );
}
