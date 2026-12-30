'use client';

/**
 * Editor-side half of the stale-save rejection in `agent_docs/search.md`.
 *
 * Every content write bumps the file's `contentVersion`. An editor holds the
 * version it loaded, sends it with each save, and the server rejects the write
 * if anything landed in between. Without this, two tabs (or two devices, or one
 * device coming back online) each hold a full copy of the document and the last
 * one to save silently erases the other's work.
 *
 * The guard is deliberately *not* automatic-merge: the editors here own opaque
 * document formats (Tiptap JSON, sheet cell maps, slide trees) with no
 * meaningful three-way merge, so the honest options are to reload and lose
 * local edits, or to overwrite and lose remote ones. From the rejected save on,
 * nothing is written until the user picks one (`VersionConflictDialog`); an
 * autosave must never make that choice for them (issue #413).
 *
 * People editing the same file live are not in conflict: each has the others'
 * edits. They tell each other which versions they saved (`peerSaved`), so only
 * a save from outside the session is one.
 */

import { useMemo, useRef, useState } from 'react';
import { isContentVersionConflict, type ContentVersionCheck } from '@neutrino/api-core';

/** How long a rejected save waits to hear that someone in the live session made the newer one. */
export const PEER_SAVE_WAIT_MS = 3_000;

/** Lets edits that arrived just before a peer's save reach the editor before it is read again. */
const SETTLE_MS = 50;

const MAX_PEER_RETRIES = 4;

/** The people editing this file with us, as a presence hook knows them. */
export interface LiveSession {
  hasPeers: () => boolean;
  /** Tell them we saved version `to` over a copy that held `from`. */
  announce: (from: number, to: number) => void;
}

export interface ContentVersionGuard {
  /**
   * The guard for the next save: the version this editor last saw, or
   * `{ force: true }` once after `keepMine`.
   *
   * Throws the rejection again while a conflict is unresolved, so a save that
   * nobody chose fails where it stands instead of reaching the server.
   */
  check: () => ContentVersionCheck | undefined;
  /**
   * Record the version of content that is now in the editor.
   *
   * Only ever moves forward. `content_version` is monotonic server-side (it is
   * incremented, never assigned), so a lower number is always a stale read —
   * typically a metadata query that resolved before a save it does not know
   * about. Letting one of those win would re-arm the guard against a revision
   * the server has already passed, and every later save would 409.
   *
   * Never pass a version whose content the editor does not hold: the next save
   * would then overwrite it unnoticed.
   */
  observe: (version: number | undefined) => void;
  /** Record a save of this editor's own, which settles any conflict, and tell the live session. */
  saved: (version: number | undefined) => void;
  /**
   * Make a guarded save. `attempt` must read the editor afresh each time: when
   * someone in the live session saved first, it is called again.
   */
  write: <T extends { contentVersion?: number } | null | undefined>(
    attempt: (check: ContentVersionCheck | undefined) => Promise<T>,
  ) => Promise<T>;
  /**
   * Classify a save failure. Returns true when it was a version conflict, which
   * from then on stops saves until it is settled.
   */
  handleError: (error: unknown) => boolean;
  /** True while a conflict is unresolved. */
  hasConflict: boolean;
  /** `hasConflict` as of now, for code that has just awaited a save. */
  inConflict: () => boolean;
  /** The user's answer: the next save, and only that one, overwrites. */
  keepMine: () => void;
  /** Drop the conflict without saving — for a reload path. */
  dismiss: () => void;
  /**
   * Someone in the live session saved version `to`, and this editor has their
   * edits. `from` is what their copy held before: an editor that never saw that
   * version is missing something, and stays where it is. Leave it out where the
   * session itself guarantees that everyone holds the same content.
   */
  peerSaved: (to: number, from?: number) => void;
  /** Filled in by the presence hook. */
  live: { current: LiveSession | null };
}

/**
 * Track a file's content revision across saves.
 *
 * `initialVersion` comes from whatever loaded the document; passing `undefined`
 * leaves saves unguarded until the first version is observed, which is the safe
 * default — an editor that never learns a version behaves exactly as it did
 * before this existed.
 */
export function useContentVersionGuard(initialVersion?: number): ContentVersionGuard {
  const [hasConflict, setHasConflict] = useState(false);
  const initialRef = useRef(initialVersion);

  // Built once. Callers put these in effect and mutation dependency lists, and
  // a fresh function every render would re-run them on every keystroke.
  const actions = useMemo(() => {
    let held = initialRef.current;
    let conflict: { error: unknown } | null = null;
    let force = false;
    const waiting = new Set<() => void>();
    const live: { current: LiveSession | null } = { current: null };

    const settle = () => {
      conflict = null;
      setHasConflict(false);
    };

    const check = (): ContentVersionCheck | undefined => {
      if (conflict) throw conflict.error;
      if (force) {
        force = false;
        return { force: true };
      }
      return held === undefined ? undefined : { expectedContentVersion: held };
    };

    const observe = (version: number | undefined) => {
      if (version === undefined || (held !== undefined && version < held)) return;
      held = version;
    };

    const recordSave = (version: number | undefined, from: number | undefined) => {
      settle();
      observe(version);
      if (version !== undefined && from !== undefined) live.current?.announce(from, version);
    };

    const peerSaved = (to: number, from?: number) => {
      if (from !== undefined && (held === undefined || held < from)) return;
      if (held !== undefined && held >= to) return;
      held = to;
      settle();
      waiting.forEach((wake) => wake());
    };

    /** Whether a peer's save moves us past `version` soon enough. */
    const movedPast = (version: number | undefined) => new Promise<boolean>((resolve) => {
      const done = (moved: boolean) => {
        clearTimeout(timer);
        waiting.delete(wake);
        if (moved) setTimeout(() => resolve(true), SETTLE_MS);
        else resolve(false);
      };
      const wake = () => done(true);
      const timer = setTimeout(() => done(false), PEER_SAVE_WAIT_MS);
      waiting.add(wake);
      if (held !== version) wake();
    });

    const write: ContentVersionGuard['write'] = async (attempt) => {
      for (let retries = 0; ; retries += 1) {
        const from = held;
        const guard = check();
        try {
          const result = await attempt(guard);
          recordSave(result?.contentVersion, from);
          return result;
        } catch (error) {
          const mayBePeer = isContentVersionConflict(error)
            && retries < MAX_PEER_RETRIES
            && !!live.current?.hasPeers();
          if (!mayBePeer || !(await movedPast(from))) throw error;
        }
      }
    };

    return {
      check,
      observe,
      saved: (version: number | undefined) => recordSave(version, held),
      write,
      handleError: (error: unknown): boolean => {
        if (!isContentVersionConflict(error)) return false;
        conflict = { error };
        setHasConflict(true);
        return true;
      },
      inConflict: () => conflict !== null,
      keepMine: () => {
        if (!conflict) return;
        force = true;
        settle();
      },
      dismiss: settle,
      peerSaved,
      live,
    };
  }, []);

  return useMemo(() => ({ ...actions, hasConflict }), [actions, hasConflict]);
}
