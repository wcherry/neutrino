'use client';

import React, { useEffect, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Trash2 } from 'lucide-react';
import { useToast } from '@neutrino/ui';
import { useAuth } from '@neutrino/auth';
import { pushApi, pushSupport, startPush, stopPush, thisDevice, type PushInfo, type PushSettings, type PushSupport } from '@/lib/push';
import styles from './page.module.css';
import own from './PushSection.module.css';

const TYPES: { id: 'reminders' | 'invitations' | 'shares' | 'comments' | 'requests'; label: string; desc: string }[] = [
  { id: 'reminders', label: 'Reminders', desc: 'When a calendar, event or task reminder is due' },
  { id: 'invitations', label: 'Invitations', desc: 'Invitations to events, changes to them, and replies to yours' },
  { id: 'shares', label: 'Sharing', desc: 'When someone shares something with you or stops sharing it' },
  { id: 'comments', label: 'Comments', desc: 'Mentions, replies and tasks given to you in a comment' },
  { id: 'requests', label: 'Access requests', desc: 'When someone asks for access to your files, or answers your request' },
];

const errorMessage = (err: unknown, fallback: string) => (err instanceof Error && err.message ? err.message : fallback);

const localZone = () => Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
const toTime = (minutes: number) => `${String(Math.floor(minutes / 60)).padStart(2, '0')}:${String(minutes % 60).padStart(2, '0')}`;
function toMinutes(time: string): number | null {
  const m = /^(\d\d):(\d\d)/.exec(time);
  return m ? Number(m[1]) * 60 + Number(m[2]) : null;
}

/** Settings → Notifications: what arrives with Neutrino closed, on which devices, and when it waits. */
export function PushSection() {
  const { user } = useAuth();
  const qc = useQueryClient();
  const toast = useToast();
  const queryKey = ['push', user?.id];
  const { data: info } = useQuery({ queryKey, queryFn: pushApi.get, enabled: !!user });
  const [support, setSupport] = useState<PushSupport | null>(null);
  const [here, setHere] = useState<string | null>(null);
  useEffect(() => {
    setSupport(pushSupport());
    void thisDevice().then((d) => setHere(d?.id ?? null));
  }, []);

  const refresh = () => qc.invalidateQueries({ queryKey });
  const turnOn = useMutation({
    mutationFn: () => startPush(info!.publicKey),
    onSuccess: (device) => { setHere(device.id); void refresh(); },
    onError: (err) => toast.error(errorMessage(err, 'Notifications could not be turned on')),
  });
  const turnOff = useMutation({
    mutationFn: () => stopPush(),
    onSuccess: () => { setHere(null); void refresh(); },
  });
  const remove = useMutation({
    mutationFn: (id: string) => pushApi.removeDevice(id),
    onSuccess: refresh,
    onError: (err) => toast.error(errorMessage(err, 'The device could not be removed')),
  });
  const test = useMutation({
    mutationFn: pushApi.sendTest,
    onSuccess: () => toast.success('Sent. It should arrive in a few seconds.'),
    onError: (err) => toast.error(errorMessage(err, 'The test could not be sent')),
  });
  const save = useMutation({
    mutationFn: pushApi.saveSettings,
    onError: (err) => {
      void refresh();
      toast.error(errorMessage(err, 'Your choice could not be saved'));
    },
  });

  if (!info || !support) return null;
  const { settings, devices } = info;
  // The server forgets a device whose browser dropped it.
  const on = !!here && devices.some((d) => d.id === here);
  const change = (patch: Partial<PushSettings>) => {
    const next = { ...settings, ...patch };
    // Shown at once, and not undone by an answer already on its way.
    void qc.cancelQueries({ queryKey });
    qc.setQueryData<PushInfo>(queryKey, { ...info, settings: next });
    save.mutate(next);
  };
  const quiet = settings.quietHours;

  return (
    <section className={styles.section} data-testid="push-section" aria-labelledby="push-title">
      <h2 className={styles.sectionTitle} id="push-title">Notifications on this device</h2>
      <p className={styles.sectionDesc}>
        Get reminders and news even when Neutrino is closed. The company that makes your browser
        carries the signal, but never sees what a notification says.
      </p>

      {support === 'no' && <p className={own.note}>This browser can’t receive notifications.</p>}
      {support === 'install-first' && (
        <p className={own.note}>
          On an iPhone or iPad, add Neutrino to your Home Screen first: tap Share, then Add to Home
          Screen. Open it from there and come back to this page.
        </p>
      )}
      {support === 'yes' && (
        <div className={own.actions}>
          {on ? (
            <>
              <button type="button" className={styles.outlineBtn} onClick={() => turnOff.mutate()} disabled={turnOff.isPending}>
                Turn off
              </button>
              <button type="button" className={styles.outlineBtn} onClick={() => test.mutate()} disabled={test.isPending}>
                Send a test
              </button>
            </>
          ) : (
            <button type="button" className={styles.outlineBtn} onClick={() => turnOn.mutate()} disabled={turnOn.isPending}>
              {turnOn.isPending ? 'Turning on…' : 'Turn on notifications'}
            </button>
          )}
        </div>
      )}

      {devices.length > 0 && (
        <>
          <h3 className={own.heading}>What to notify me about</h3>
          <div className={styles.checkList}>
            {TYPES.map(({ id, label, desc }) => (
              <label key={id} className={styles.checkRow}>
                <input
                  type="checkbox"
                  className={styles.checkbox}
                  checked={settings[id]}
                  onChange={(e) => change({ [id]: e.target.checked })}
                />
                <div className={styles.checkInfo}>
                  <div className={styles.checkLabel}>{label}</div>
                  <div className={styles.checkDesc}>{desc}</div>
                </div>
              </label>
            ))}
            <label className={styles.checkRow}>
              <input
                type="checkbox"
                className={styles.checkbox}
                checked={!!quiet}
                onChange={(e) => change({
                  quietHours: e.target.checked ? { from: 22 * 60, to: 7 * 60 } : null, timezone: localZone(),
                })}
              />
              <div className={styles.checkInfo}>
                <div className={styles.checkLabel}>Quiet hours</div>
                <div className={styles.checkDesc}>Everything but reminders waits until they are over</div>
              </div>
            </label>
          </div>
          {quiet && (
            <div className={own.hours}>
              {(['from', 'to'] as const).map((end) => (
                <label key={end}>
                  {end === 'from' ? 'From' : 'To'}{' '}
                  <input
                    type="time"
                    className={styles.formInput}
                    value={toTime(quiet[end])}
                    onChange={(e) => {
                      const minutes = toMinutes(e.target.value);
                      if (minutes === null) return;
                      const quietHours = { ...quiet, [end]: minutes };
                      if (quietHours.from !== quietHours.to) change({ quietHours, timezone: localZone() });
                    }}
                  />
                </label>
              ))}
              <span className={own.note}>{settings.timezone.replace(/_/g, ' ')} time</span>
            </div>
          )}

          <h3 className={own.heading}>Devices</h3>
          <ul className={own.devices}>
            {devices.map((d) => (
              <li key={d.id}>
                <span>{d.name}{d.id === here ? ' (this one)' : ''}</span>
                {d.id !== here && (
                  <button
                    type="button"
                    className={styles.iconBtn}
                    aria-label={`Stop notifying ${d.name}`}
                    onClick={() => remove.mutate(d.id)}
                    disabled={remove.isPending}
                  >
                    <Trash2 size={14} />
                  </button>
                )}
              </li>
            ))}
          </ul>
        </>
      )}
    </section>
  );
}
