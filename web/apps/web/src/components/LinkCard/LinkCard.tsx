'use client';

/**
 * A bookmark file's preview (`.webloc`, `.url`): its name, the site, the full
 * address and a button to open it. Used by Drive's preview, a team space and
 * the folder-link page.
 *
 * The page itself is not loaded: most sites refuse to be framed, and fetching
 * it for a thumbnail would tell a server what an encrypted file points to. The
 * address is shown in full so it can be checked before it is opened.
 */

import React from 'react';
import { ExternalLink, Link2 } from 'lucide-react';
import { Text } from '@neutrino/ui';
import { linkFileTitle } from '@/lib/linkFile';
import styles from './LinkCard.module.css';

export function LinkCard({ name, url }: { name: string; url: string }) {
  const parsed = new URL(url);
  const site = parsed.protocol === 'mailto:' ? parsed.pathname : parsed.host;
  return (
    <div className={styles.card}>
      <Link2 size={32} className={styles.icon} aria-hidden />
      <Text size="lg" weight="semibold">{linkFileTitle(name)}</Text>
      <Text size="sm" color="muted">{site}</Text>
      <code className={styles.url}>{url}</code>
      <a className={styles.open} href={url} target="_blank" rel="noopener noreferrer">
        <ExternalLink size={16} aria-hidden />
        Open link
      </a>
    </div>
  );
}
