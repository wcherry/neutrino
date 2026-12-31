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
 * Files edited live never get this far while they can be merged: `useLiveFile` reads the newer one and
 * tries again. It hands a conflict to the user only when the newer file can't be read.
 */

import { useMemo, useRef, useState } from 'react';
import { isContentVersionConflict, type ContentVersionCheck } from '@neutrino/api-core';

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
  /** Record a save of this editor's own, which settles any conflict. */
  saved: (version: number | undefined) => void;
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

    return {
      check,
      observe,
      saved: (version: number | undefined) => {
        settle();
        observe(version);
      },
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
    };
  }, []);

  return useMemo(() => ({ ...actions, hasConflict }), [actions, hasConflict]);
}
