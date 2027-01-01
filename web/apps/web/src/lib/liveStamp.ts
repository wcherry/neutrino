/** The live state stored in a file. Without Yjs, which the app shell must not load (`ooxmlContainer.ts`). */

import { base64ToBytes } from '@neutrino/api-lists/base64';

/** The live state a save writes into the file next to its plain content. */
export interface LiveStamp {
  /** The file it belongs to. A copy of the file has the same bytes and a relay log of its own. */
  file: string;
  /** The file version this live state was started from (agent_docs/lists-app.md, "Epochs"). */
  epoch: number;
  /** The version this save is going to be. Any other, and something else wrote the file since. */
  savedAs: number;
  /** The relay number whose updates, and all before it, `state` holds. */
  seq: number;
  state: Uint8Array;
}

/** A stamp as it is stored, with its bytes in base64; null for anything else. */
export function parseStamp(stored: unknown): LiveStamp | null {
  const { file, epoch, savedAs, seq, state } = (stored ?? {}) as Record<string, unknown>;
  if (typeof file !== 'string' || typeof epoch !== 'number' || typeof savedAs !== 'number' || typeof seq !== 'number' || typeof state !== 'string') {
    return null;
  }
  try {
    return { file, epoch, savedAs, seq, state: base64ToBytes(state) };
  } catch {
    return null;
  }
}
