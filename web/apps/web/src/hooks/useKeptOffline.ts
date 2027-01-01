import { useCallback, useState, useSyncExternalStore } from 'react';
import { useUser } from '@neutrino/auth';
import { useToast } from '@neutrino/ui';
import { canKeepOffline, keepOffline, offlineSummary, stopKeepingOffline } from '@/lib/offlineFiles';

export interface KeptOffline {
  /** The user keeps this file on this device. */
  kept: boolean;
  busy: boolean;
  toggle: () => Promise<void>;
}

/** An editor's "Make available offline". `fileKey` is the open file's key, once there is one. */
export function useKeptOffline(fileId: string, fileKey: () => Uint8Array | null | Promise<Uint8Array | null>): KeptOffline {
  const user = useUser();
  const toast = useToast();
  const [busy, setBusy] = useState(false);
  const summary = useSyncExternalStore(offlineSummary.subscribe, offlineSummary.get, offlineSummary.get);
  const kept = summary.files.some((f) => f.id === fileId && f.kept);
  const userId = user?.id;

  const toggle = useCallback(async () => {
    setBusy(true);
    try {
      if (kept) {
        await stopKeepingOffline(fileId);
        toast.success('No longer kept on this device.');
        return;
      }
      if (!canKeepOffline()) {
        toast.warning('This browser can only open Neutrino offline over a secure (https) address.');
        return;
      }
      const dek = await fileKey();
      if (!dek || !userId) {
        toast.warning('Unlock your encryption key first, so the copy can be kept encrypted.');
        return;
      }
      await keepOffline(fileId, userId, dek);
      toast.success('Kept on this device, encrypted. You can open and edit it without a connection.');
    } catch (err) {
      console.error('[offline] could not keep the file', err);
      toast.error('Could not keep this file on this device. Check your connection and try again.');
    } finally {
      setBusy(false);
    }
  }, [fileId, fileKey, kept, toast, userId]);

  return { kept, busy, toggle };
}
