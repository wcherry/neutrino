'use client';

import { useEffect, useState } from 'react';
import { StoredImageProvider } from '@neutrino/ui';
import { loadStoredImage } from '@neutrino/api-drive';
import { subscribeToLockState } from '@neutrino/e2e-crypto';

/** Pictures below load as the signed-in user, and again once the encryption key is unlocked. */
export function StoredImagesProvider({ children }: { children: React.ReactNode }) {
  const [load, setLoad] = useState(() => loadStoredImage);
  useEffect(() => subscribeToLockState(() => setLoad(() => (src: string) => loadStoredImage(src))), []);
  return <StoredImageProvider value={load}>{children}</StoredImageProvider>;
}
