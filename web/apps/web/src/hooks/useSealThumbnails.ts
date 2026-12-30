'use client';

import { useEffect } from 'react';
import { hasKeyPair, subscribeToLockState } from '@neutrino/e2e-crypto';

/** After the app has settled, so this never competes with opening it. */
const DELAY_MS = 20_000;

/**
 * Seals the thumbnails that older apps stored readable with their file's key (#383), in one tab at
 * a time and only while the encryption key is unlocked.
 */
export function useSealThumbnails(userId: string | undefined): void {
  useEffect(() => {
    if (!userId || !navigator.locks) return;
    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const run = () => navigator.locks.request('seal-thumbnails', { ifAvailable: true }, async (lock) => {
      if (!lock || stopped) return;
      const { sealReadableThumbnails } = await import('@/lib/sealReadableThumbnails');
      await sealReadableThumbnails(() => stopped || !hasKeyPair(userId));
    }).catch(() => {});
    const start = () => {
      if (!hasKeyPair(userId)) return;
      clearTimeout(timer);
      timer = setTimeout(run, DELAY_MS);
    };
    start();
    const unsubscribe = subscribeToLockState(start);
    return () => {
      stopped = true;
      clearTimeout(timer);
      unsubscribe();
    };
  }, [userId]);
}
