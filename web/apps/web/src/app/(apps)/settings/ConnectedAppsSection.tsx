'use client';

import React, { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { History, Plug, Trash2 } from 'lucide-react';
import { AlertDialog, Spinner } from '@neutrino/ui';
import { authApi, type Connection } from '@neutrino/auth';
import { Activity, day, moment } from './AccessTokensSection';
import { describeScopes } from './accessTokenScopes';
import { Detail } from './CalendarAppsSection';
import styles from './page.module.css';
import tokenStyles from './AccessTokensSection.module.css';

const QUERY_KEY = ['connected-apps'];

/**
 * Settings → Security → Connected apps: the assistants, such as Claude, connected to the account.
 * They are connected from the app's own side, with the address shown here; what each may do was
 * chosen on `/connect`, and here is where it is seen and stopped.
 */
export function ConnectedAppsSection() {
  const qc = useQueryClient();
  const [activityFor, setActivityFor] = useState<string | null>(null);
  const [ending, setEnding] = useState<Connection | null>(null);
  const { data: apps = [], isLoading, isError } = useQuery({
    queryKey: QUERY_KEY,
    queryFn: () => authApi.listConnections(),
  });
  const end = useMutation({
    mutationFn: (id: string) => authApi.disconnectApp(id),
    onSettled: () => void qc.invalidateQueries({ queryKey: QUERY_KEY }),
  });
  const origin = typeof window === 'undefined' ? '' : window.location.origin;

  return (
    <section className={styles.section} data-testid="connected-apps-section">
      <h2 className={styles.sectionTitle}>Connected apps</h2>
      <p className={styles.sectionDesc}>
        Let Claude use your calendar, reminders and tasks, and see the names of files in folders you
        pick. In Claude, add a custom connector with this address, then sign in here and choose what
        it may do. It can never open your files, notes or documents. To change what an app may do,
        disconnect it here and connect it again from the app.
      </p>
      <dl className={tokenStyles.picker}>
        <Detail label="Address" value={`${origin}/mcp`} mono />
      </dl>

      {isLoading ? (
        <Spinner size="sm" />
      ) : apps.length > 0 ? (
        <div className={styles.connectionList}>
          {apps.map((app) => (
            <React.Fragment key={app.id}>
              <div className={styles.connectionRow} data-testid="connected-app-row">
                <Plug size={16} aria-hidden />
                <div className={styles.connectionInfo}>
                  <div className={styles.connectionName}>{app.appName}</div>
                  <div className={styles.connectionDesc}>{describeScopes(app.scopes)}</div>
                  <div className={styles.connectionDesc}>
                    Connected {day(app.createdAt)} ·{' '}
                    {app.lastUsedAt ? `last used ${moment(app.lastUsedAt)}` : 'not used yet'}
                  </div>
                </div>
                <div className={styles.connectionActions}>
                  <button
                    className={styles.iconBtn}
                    onClick={() => setActivityFor((a) => (a === app.id ? null : app.id))}
                    aria-label={`Activity of ${app.appName}`}
                    aria-expanded={activityFor === app.id}
                    title="Activity"
                  >
                    <History size={14} />
                  </button>
                  <button
                    className={`${styles.iconBtn} ${styles.iconBtnDanger}`}
                    onClick={() => setEnding(app)}
                    aria-label={`Disconnect ${app.appName}`}
                    title="Disconnect"
                  >
                    <Trash2 size={14} />
                  </button>
                </div>
              </div>
              {activityFor === app.id && (
                <Activity id={app.id} load={(before) => authApi.getConnectionActivity(app.id, before)} />
              )}
            </React.Fragment>
          ))}
        </div>
      ) : null}

      {(isError || end.isError) && (
        <p className={tokenStyles.error} role="alert">
          {end.isError ? 'Could not disconnect the app. Try again.' : 'Could not load the connected apps.'}
        </p>
      )}

      <AlertDialog
        open={ending !== null}
        onClose={() => setEnding(null)}
        variant="error"
        title={`Disconnect ${ending?.appName ?? 'this app'}?`}
        description="It can't read or change anything more in your account. What it has already read stays with it. You can connect it again."
        confirmLabel="Disconnect"
        onConfirm={() => {
          if (ending) end.mutate(ending.id);
          setEnding(null);
        }}
      />
    </section>
  );
}
