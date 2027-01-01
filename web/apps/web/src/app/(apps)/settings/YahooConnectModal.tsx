'use client';

import React, { useState } from 'react';
import { Button, Modal, ModalHeader, ModalBody, ModalFooter } from '@neutrino/ui';
import type { CreateYahooConnectionRequest } from '@/lib/api';
import styles from './AppleConnectModal.module.css';

/**
 * Yahoo has no sign-in page for calendars, so it asks for an app password here, as Apple does.
 * Shared by Settings › Calendar and the welcome wizard's Calendar step.
 */
export function YahooConnectModal({
  onClose,
  onConnect,
  isPending,
}: {
  onClose: () => void;
  onConnect: (req: CreateYahooConnectionRequest) => void;
  isPending: boolean;
}) {
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');

  function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (!username.trim() || !password.trim()) return;
    onConnect({ username: username.trim(), password });
  }

  return (
    <Modal open onClose={onClose} size="sm">
      <ModalHeader title="Connect Yahoo Calendar" onClose={onClose} />
      <ModalBody>
        <p className={styles.note}>
          Yahoo doesn&apos;t let other apps use your normal password. Make an app password in{' '}
          <a href="https://login.yahoo.com/account/security" target="_blank" rel="noopener noreferrer">
            Yahoo Account Security
          </a>{' '}
          and enter it here.
        </p>
        <form id="yahoo-connect-form" onSubmit={handleSubmit} className={styles.form}>
          <div className={styles.group}>
            <label className={styles.label} htmlFor="yahoo-email">Yahoo email</label>
            <input id="yahoo-email" className={styles.input} type="email" value={username} onChange={(e) => setUsername(e.target.value)} placeholder="you@yahoo.com" autoFocus required />
          </div>
          <div className={styles.group}>
            <label className={styles.label} htmlFor="yahoo-app-password">App password</label>
            <input id="yahoo-app-password" className={styles.input} type="password" autoComplete="off" value={password} onChange={(e) => setPassword(e.target.value)} required />
          </div>
        </form>
      </ModalBody>
      <ModalFooter>
        <Button type="button" onClick={onClose}>Cancel</Button>
        <Button form="yahoo-connect-form" type="submit" disabled={isPending}>{isPending ? 'Connecting…' : 'Connect'}</Button>
      </ModalFooter>
    </Modal>
  );
}
