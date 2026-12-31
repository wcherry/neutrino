/**
 * What a file edited live is made of, whatever kind it is: the pieces `hooks/useLiveFile.ts` and the
 * code that reads and writes each kind's bytes share.
 */

import * as Y from 'yjs';
import { cleanUpdate } from '@/lib/cleanUpdate';
import type { LiveStamp } from '@/lib/liveStamp';
import { callEditorWorker, hasEditorWorker } from '@/lib/workers/editorWorkerClient';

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
  /** The live state with the edits this device holds that are not in the file yet (`offlineFiles.ts`). */
  unsent?: Uint8Array;
  /**
   * `state` is those edits and what they were made to, all in one: a live state that is no longer the
   * file's own, so there is no merging it, and only the user can say which copy to keep.
   */
  detached?: boolean;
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

/** The state to save: `ydoc` without the content of what was deleted. See `cleanUpdate`. */
export function cleanState(ydoc: Y.Doc): Uint8Array {
  return cleanUpdate(Y.encodeStateAsUpdate(ydoc));
}

/**
 * `cleanUpdate` in the editor worker: building a long document a second time held up typing during
 * every autosave. Falls back to this thread on any failure, since a save must not go without it.
 */
export async function cleanUpdateOffThread(state: Uint8Array): Promise<Uint8Array> {
  if (hasEditorWorker()) {
    try {
      return await callEditorWorker('live.clean', { state });
    } catch (err) {
      console.warn('[live] the worker could not prepare this save; preparing it here', err);
    }
  }
  return cleanUpdate(state);
}
