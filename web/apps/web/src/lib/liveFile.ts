/**
 * What a file edited live is made of, whatever kind it is: the pieces `hooks/useLiveFile.ts` and the
 * code that reads and writes each kind's bytes share.
 */

import * as Y from 'yjs';
import type { LiveStamp } from '@/lib/liveStamp';

/** What others did. Anything else that changes the live document is an edit made here. */
export const REMOTE = Symbol('remote');
/** A saved state being loaded. */
export const SNAPSHOT = Symbol('snapshot');

export interface LiveFileMeta { id: string; contentVersion?: number; canEdit: boolean }

/** A file as read, with the live state to go on from. */
export interface LiveFile<Meta extends LiveFileMeta = LiveFileMeta> {
  meta: Meta;
  epoch: number;
  seq: number;
  state: Uint8Array;
  /** Stored in the clear, or not written at all yet, so it still has to be written encrypted. */
  wasPlaintext: boolean;
}

/** The bytes can't be shown, and so must not be written over either. */
export class UnreadableFile extends Error {
  constructor(readonly reason: string) { super(reason); }
}

const MAX_READS = 5;

/**
 * Read a file and the live state to go on from.
 *
 * A body whose live state was saved as the version the file is at carries on with that state. Any
 * other was written by something that knows nothing of it (a phone, a restored version, a synced
 * folder), so the plain content is what counts, and a new live state starts from it at this version.
 */
export async function readLiveFile<Meta extends LiveFileMeta, Body extends { stamp: LiveStamp | null; wasPlaintext: boolean }>(source: {
  meta: () => Promise<Meta>;
  body: (meta: Meta) => Promise<Body>;
  /** The live state of the plain content: the same bytes for everybody who reads the same file. */
  seed: (body: Body) => Uint8Array | Promise<Uint8Array>;
}): Promise<{ file: LiveFile<Meta>; body: Body }> {
  let meta = await source.meta();
  for (let reads = 1; ; reads += 1) {
    const body = await source.body(meta);
    const { stamp, wasPlaintext } = body;
    if (stamp && stamp.file === meta.id && stamp.savedAs === meta.contentVersion) {
      return { file: { meta, wasPlaintext, epoch: stamp.epoch, seq: stamp.seq, state: stamp.state }, body };
    }
    // Before calling it somebody else's, make sure a save did not land between the two reads:
    // starting over would turn everyone else out of a live session that is perfectly good.
    const now = await source.meta();
    if (now.contentVersion === meta.contentVersion) {
      return { file: { meta: now, wasPlaintext, epoch: now.contentVersion ?? 0, seq: 0, state: await source.seed(body) }, body };
    }
    if (reads >= MAX_READS) throw new Error('the file keeps changing');
    meta = now;
  }
}

/**
 * The state to save. Read back through a fresh document first, which drops the content of
 * everything deleted: the open one keeps it for undo, and a saved file must not.
 */
export function cleanState(ydoc: Y.Doc): Uint8Array {
  const clean = new Y.Doc();
  Y.applyUpdate(clean, Y.encodeStateAsUpdate(ydoc));
  const state = Y.encodeStateAsUpdate(clean);
  clean.destroy();
  return state;
}
