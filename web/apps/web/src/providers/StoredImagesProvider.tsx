'use client';

import { StoredImageProvider } from '@neutrino/ui';
import { loadStoredImage } from '@neutrino/api-core';

/** Pictures below load as the signed-in user. */
export function StoredImagesProvider({ children }: { children: React.ReactNode }) {
  return <StoredImageProvider value={loadStoredImage}>{children}</StoredImageProvider>;
}
