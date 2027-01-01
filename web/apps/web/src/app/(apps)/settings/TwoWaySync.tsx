'use client';

import React, { useState } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { AlertDialog, Toggle, useToast } from '@neutrino/ui';
import { calendarApi, type ConnectionResponse } from '@/lib/api';
import { PROVIDER_LABELS } from './connectErrors';
import styles from './page.module.css';

/**
 * Under a connected calendar account: whether changes made in Neutrino go back to it. Turning it
 * on says first what it does, since from then on a deletion here is a deletion there. An account
 * connected with permission only to read is sent to its provider to allow more.
 */
export function TwoWaySync({ connection }: { connection: ConnectionResponse }) {
  const qc = useQueryClient();
  const { error: toastError } = useToast();
  const [asking, setAsking] = useState(false);
  const provider = PROVIDER_LABELS[connection.provider];

  const turn = useMutation({
    mutationFn: async (enabled: boolean) => {
      const { authUrl } = await calendarApi.setTwoWaySync(connection.id, enabled);
      if (authUrl) window.location.href = authUrl;
      // Reads the account afresh. The switch has changed whether or not this works, and the
      // server goes on trying.
      else await calendarApi.triggerSync(connection.id).catch(() => undefined);
    },
    onSettled: () => {
      qc.invalidateQueries({ queryKey: ['calendar-connections'] });
      qc.invalidateQueries({ queryKey: ['events'] });
    },
    onError: (err) => toastError(err instanceof Error && err.message ? err.message : 'Could not change syncing. Please try again.'),
  });

  if (!connection.twoWayAvailable) return null;
  const id = `two-way-${connection.id}`;
  return (
    <div className={styles.twoWay}>
      <Toggle
        id={id}
        size="sm"
        checked={connection.twoWay}
        disabled={turn.isPending}
        aria-describedby={`${id}-help`}
        onChange={() => (connection.twoWay ? turn.mutate(false) : setAsking(true))}
        label="Send my changes back"
      />
      <p id={`${id}-help`} className={styles.connectionDesc}>
        {connection.twoWay
          ? `Events you add, change or delete in your ${provider} here change there too.`
          : `Changes you make here stay in Neutrino.`}
      </p>
      {connection.writeError && (
        <p className={styles.twoWayError} role="status">{connection.writeError}</p>
      )}
      <AlertDialog
        open={asking}
        onClose={() => setAsking(false)}
        title={`Sync ${provider} both ways?`}
        description={
          `Events you add, change or delete in this calendar will change at ${provider}, and their guests ` +
          `will be told. Events already in it that were made here will be added there. ` +
          `Where the two differ now, ${provider}’s version is kept.`
        }
        confirmLabel="Turn on"
        onConfirm={() => {
          setAsking(false);
          turn.mutate(true);
        }}
      />
    </div>
  );
}
