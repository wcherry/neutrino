import { useQuery } from '@tanstack/react-query';
import { adminApi, type BackupStatus as Status } from '@neutrino/api-admin';
import styles from './page.module.css';

const HOUR_MS = 3_600_000;

/** What to tell an admin about their backups, worst news first. */
export function describeBackups(s: Status, now = Date.now()): { text: string; problem: boolean } {
  if (!s.configured) return { text: 'Backups are off. Set BACKUP_DIR on the server to turn them on.', problem: true };
  const last = s.lastSuccess && new Date(s.lastSuccess);
  const when = last ? `Last backup: ${last.toLocaleString()}.` : 'No backup has been made yet.';
  if (s.lastError) return { text: `The last backup failed: ${s.lastError}. ${when}`, problem: true };
  // A day's grace, for one that takes long or a server that was off.
  const late = s.everyHours > 0 && !!last && now - last.getTime() > (s.everyHours + 24) * HOUR_MS;
  if (late) return { text: `${when} The next one is overdue.`, problem: true };
  return { text: s.everyHours > 0 ? when : `${when} Backups are only made by hand.`, problem: !last };
}

export function BackupStatus() {
  const { data } = useQuery({ queryKey: ['admin-backups'], queryFn: () => adminApi.getBackups(), refetchInterval: 60_000 });
  if (!data) return null;
  const { text, problem } = describeBackups(data);
  return (
    <>
      <h2 className={styles.sectionTitle}>Backups</h2>
      <p className={problem ? styles.error : undefined}>{text}</p>
    </>
  );
}
