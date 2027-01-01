'use client';

/**
 * One open file edited live with others: loading it, sending and receiving edits through the
 * encrypted relay, and saving it back encrypted. Diagrams, Docs, Sheets and Slides sit on
 * this; `agent_docs/diagrams-live-editing.md` ("Saving") has the rules.
 *
 * The caller says what the file is made of (`LiveFileKind`): how its bytes become a live state and
 * back. This hook only knows Yjs updates.
 *
 * A refused save is not the user's problem: the newer file is merged in and the save tried again.
 * If that file was written by live editing, both are states of one document and simply merge. If
 * something else wrote it, the live document starts again from it, and the edits made here that no
 * save has taken yet are made again on top. The user is asked only when the newer file can't be read.
 *
 * Only the user's own edits mark the file unsaved; other people's are theirs to save.
 */

import { startTransition, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import * as Y from 'yjs';
import { useToast } from '@neutrino/ui';
import { useUser } from '@neutrino/auth';
import { isContentVersionConflict, isUnreachable, type ContentVersionCheck } from '@neutrino/api-core';
import { RelayClient, relayUrl } from '@/lib/relayClient';
import { useContentVersionGuard, type ContentVersionGuard } from '@/hooks/useContentVersionGuard';
import { cleanUpdateOffThread, REMOTE, SNAPSHOT, UnreadableFile, type LiveFile, type LiveFileMeta } from '@/lib/liveFile';
import type { LiveStamp } from '@/lib/liveStamp';
import { useEncryptedDocumentContent } from '@/hooks/useEncryptedDocumentContent';
import { holdOpen, openSource, SavedOnDevice, type FileSource } from '@/lib/offlineFiles';
import { ENCRYPTION_WARNING_MESSAGE } from '@/components/EncryptionWarningMessage';

/** A save this long after the last edit, but never later than `MAX_SAVE_DELAY` after the first. */
const SAVE_DELAY = 2_000;
const MAX_SAVE_DELAY = 10_000;
const MAX_MERGES = 6;
/** How long after a save the server could not be reached for it is tried again. */
const RETRY_DELAY = 15_000;
/** How long edits are gathered before they are sent, with company and without. */
const SEND_DELAY = 50;
const SEND_DELAY_ALONE = 1_000;
const PRESENCE_DELAY = 50;
/** How often presence is repeated, and how long a silent peer is still shown. */
const PRESENCE_INTERVAL = 20_000;
const PRESENCE_EXPIRY = 45_000;
/** Times in a row the live state may be replaced before live editing is given up on. */
const MAX_RESTARTS = 5;
/** Others' updates kept separately before they are folded together. */
const MAX_LOOSE_UPDATES = 100;

export interface LiveModel { readonly ydoc: Y.Doc }

export interface LiveFileKind<Meta extends LiveFileMeta, F extends LiveFile<Meta>, M extends LiveModel, Saved extends { contentVersion?: number }> {
  /** What the file is called in messages: "diagram". */
  noun: string;
  /**
   * Read the file. Throws `UnreadableFile` rather than answer with a blank one. `source` is where to
   * read it from as it is opened; without one, the server.
   */
  read: (dek: Uint8Array | null, source?: FileSource) => Promise<F>;
  /** Only the version, for a save that is to overwrite whatever is there. */
  currentVersion: () => Promise<number | undefined>;
  /** Make the live document, holding exactly `file.state`. */
  open: (file: F) => M;
  /** The live document is on screen from now on. Edits made here are put back after this. */
  onOpen?: (model: M, file: F) => void;
  /**
   * Make again, on `model`, the edits that turned `base` into `mine`: two states of the live
   * document this one replaces, the second with the edits no save has taken.
   */
  carry: (model: M, base: Uint8Array, mine: Uint8Array) => void;
  /**
   * Put edits the live document doesn't have yet into it, before others' are: an editor that hands them
   * over a moment later would undo what came between. `all` when it is about to be replaced or left, so
   * that half-typed text counts too.
   */
  settle?: (all: boolean) => void;
  /** Collect what is to be saved. Runs at the same moment as the live state is taken. */
  take: (model: M) => (dek: Uint8Array, stamp: LiveStamp, check: ContentVersionCheck | undefined) => Promise<Saved>;
  /** The first read, before the live document exists. */
  onLoaded?: (file: F) => void;
  onSaved?: (saved: Saved) => void;
  onChange?: (model: M, origin: unknown) => void;
  /** What an unreadable file is shown as. */
  unreadableMessage: (err: UnreadableFile) => string;
  /** This window's state for the others: where the cursor is. */
  presence?: () => object;
}

export interface Peer {
  /** The socket, so one person in two tabs shows as two. */
  clientId: string;
  name: string;
  color: string;
  /** What their `presence` said. */
  state: Record<string, unknown>;
}

export type LiveFileStatus =
  | { state: 'loading' }
  | { state: 'ready' }
  /** `cause` is set when the file was read, but is nothing this app can open. */
  | { state: 'error'; message: string; cause?: UnreadableFile };

/** One live state, from its start until something else rewrites the file. */
interface Session<M> {
  model: M;
  epoch: number;
  /** The newest relay number a saved file has claimed; a save never claims less. */
  seq: number;
  /** The live state without the edits made here that no save has taken: a state, and updates to it. */
  base: Uint8Array;
  since: Uint8Array[];
  /** See `LiveFile.detached`. */
  detached?: boolean;
}

const COLORS = ['#1a73e8', '#e53935', '#43a047', '#fb8c00', '#8e24aa', '#00acc1', '#6d4c41', '#546e7a'];

function accessToken(): string | null {
  try {
    return localStorage.getItem('access_token');
  } catch {
    return null;
  }
}

export interface LiveFileHandle<Meta, M> {
  /** The file's key, once it is known: for reading its earlier versions. */
  fileKey: () => Uint8Array | null;
  status: LiveFileStatus;
  meta: Meta | null;
  model: M | null;
  canEdit: boolean;
  /** `canEdit` for code that runs between renders. */
  mayEdit: () => boolean;
  /** Something outside the live document is to be saved too. */
  touch: () => void;
  /** Save what is not saved yet. Never rejects; `guard.inConflict()` says if it needs an answer. */
  save: () => Promise<void>;
  /** Save another way (`onSaved` is not called), whether or not anything changed. Rejects on failure. */
  saveAs: (take: LiveFileTake<M>) => Promise<void>;
  isSaving: boolean;
  /** Something is waiting to be saved. */
  isDirty: boolean;
  /** Leaving now would lose something: it is neither in the file nor kept on this device. */
  hasUnsaved: () => boolean;
  /** What waits to be saved is safe on this device, and goes to the server once it can be reached. */
  isOnDevice: boolean;
  guard: ContentVersionGuard;
  peers: Peer[];
  /** This window's `presence` changed. */
  presenceChanged: () => void;
}

type LiveFileTake<M> = (model: M) =>
  (dek: Uint8Array, stamp: LiveStamp, check: ContentVersionCheck | undefined) => Promise<{ contentVersion?: number }>;

/** One hook per open file: mount it afresh (`key`) for another id. */
export function useLiveFile<
  Meta extends LiveFileMeta,
  F extends LiveFile<Meta>,
  M extends LiveModel,
  Saved extends { contentVersion?: number },
>(fileId: string, kind: LiveFileKind<Meta, F, M, Saved>): LiveFileHandle<Meta, M> {
  const currentUser = useUser();
  const toast = useToast();
  const guard = useContentVersionGuard();
  const { dekRef, dekResolved, awaitDek } = useEncryptedDocumentContent({ id: fileId, filename: 'live' });
  const latest = useRef({ kind, toast, awaitDek, name: currentUser?.name, userId: currentUser?.id });
  latest.current = { kind, toast, awaitDek, name: currentUser?.name, userId: currentUser?.id };

  const [status, setStatus] = useState<LiveFileStatus>({ state: 'loading' });
  const [meta, setMeta] = useState<Meta | null>(null);
  const [isSaving, setIsSaving] = useState(false);
  const [isDirty, setIsDirty] = useState(false);
  const [isOnDevice, setIsOnDevice] = useState(false);
  const [peers, setPeers] = useState<Peer[]>([]);
  /** The session on screen; a new one makes a new relay connection. */
  const [session, setSession] = useState<Session<M> | null>(null);
  /** Counts up to connect the same session again. */
  const [connection, setConnection] = useState(0);

  const sessionRef = useRef<Session<M> | null>(null);
  const relayRef = useRef<RelayClient | null>(null);
  const canEditRef = useRef(true);
  const versionRef = useRef<number | undefined>(undefined);

  /** Edits were made here that no saved file holds. */
  const unsavedRef = useRef(false);
  /** Something to save, which can also be a body that only has to be written back encrypted. */
  const dirtyRef = useRef(false);
  const dirtySinceRef = useRef<number | null>(null);
  /** All that waits to be saved is kept on this device. */
  const keptRef = useRef(false);
  /** The server holds the file in the clear, and there was no key yet to seal it with. */
  const unsealedRef = useRef(false);
  const saveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  // ── Sending ───────────────────────────────────────────────────────────────
  const outgoingRef = useRef<Uint8Array[]>([]);
  const sendTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const peersRef = useRef(new Map<number, Peer & { seenAt: number }>());
  /** An edit was too large to relay, so the others have to get it from the file once saved. */
  const tooLargeRef = useRef(false);
  /** The newest version saved with such an edit. Said with presence. */
  const readVersionRef = useRef(0);

  const flushOutgoing = useCallback(() => {
    if (sendTimerRef.current) clearTimeout(sendTimerRef.current);
    sendTimerRef.current = null;
    const updates = outgoingRef.current;
    if (updates.length === 0 || !relayRef.current) return;
    outgoingRef.current = [];
    if (!relayRef.current.send(updates.length === 1 ? updates[0] : Y.mergeUpdates(updates))) {
      tooLargeRef.current = true;
      void saveRef.current();
    }
  }, []);

  const queueOutgoing = useCallback((update: Uint8Array) => {
    outgoingRef.current.push(update);
    if (sendTimerRef.current) return;
    sendTimerRef.current = setTimeout(flushOutgoing, peersRef.current.size > 0 ? SEND_DELAY : SEND_DELAY_ALONE);
  }, [flushOutgoing]);

  const scheduleSave = useCallback(() => {
    const now = Date.now();
    dirtySinceRef.current ??= now;
    const wait = Math.max(0, Math.min(SAVE_DELAY, dirtySinceRef.current + MAX_SAVE_DELAY - now));
    if (saveTimerRef.current) clearTimeout(saveTimerRef.current);
    saveTimerRef.current = setTimeout(() => { void saveRef.current(); }, wait);
  }, []);

  const markDirty = useCallback(() => {
    dirtyRef.current = true;
    keptRef.current = false;
    // A transition: showing it must not hold up the keystroke that made it so.
    startTransition(() => setIsDirty(true));
    scheduleSave();
  }, [scheduleSave]);

  /** Put a file on screen as a new session, making the edits it has not taken again on top. */
  const start = useCallback((file: F) => {
    const old = sessionRef.current;
    if (old) latest.current.kind.settle?.(true);
    let carried: { base: Uint8Array; mine: Uint8Array } | null = null;
    if (old && unsavedRef.current && file.meta.canEdit) {
      const base = new Y.Doc();
      Y.applyUpdate(base, old.base);
      for (const update of old.since) Y.applyUpdate(base, update);
      carried = { base: Y.encodeStateAsUpdate(base), mine: Y.encodeStateAsUpdate(old.model.ydoc) };
      base.destroy();
    }
    const model = latest.current.kind.open(file);
    const next: Session<M> = { model, epoch: file.epoch, seq: file.seq, base: file.state, since: [], detached: file.detached };
    sessionRef.current = next;
    relayRef.current?.close();
    relayRef.current = null;
    outgoingRef.current = [];
    unsavedRef.current = false;

    model.ydoc.on('update', (update: Uint8Array, origin: unknown) => {
      if (sessionRef.current !== next) return;
      if (origin === REMOTE || origin === SNAPSHOT) {
        if (canEditRef.current) {
          next.since.push(update);
          if (next.since.length > MAX_LOOSE_UPDATES) next.since = [Y.mergeUpdates(next.since)];
        }
      } else if (canEditRef.current) {
        unsavedRef.current = true;
        queueOutgoing(update);
        markDirty();
      }
      latest.current.kind.onChange?.(model, origin);
    });
    latest.current.kind.onOpen?.(model, file);
    if (carried) latest.current.kind.carry(model, carried.base, carried.mine);
    setSession(next);
  }, [markDirty, queueOutgoing]);

  // ── Merging a newer file ──────────────────────────────────────────────────
  const mergingRef = useRef<Promise<void> | null>(null);

  /**
   * Read the file again and take in what it has: after a refused save, when the relay no longer
   * reaches back far enough, and when the live state has been replaced. Throws when it can't.
   */
  const mergeFile = useCallback((): Promise<void> => {
    mergingRef.current ??= (async () => {
      const file = await latest.current.kind.read(await latest.current.awaitDek());
      canEditRef.current = file.meta.canEdit;
      const s = sessionRef.current;
      if (s && s.epoch === file.epoch) {
        latest.current.kind.settle?.(false);
        Y.applyUpdate(s.model.ydoc, file.state, SNAPSHOT);
        s.seq = Math.max(s.seq, file.seq);
      } else {
        start(file);
      }
      setMeta(file.meta);
      versionRef.current = file.meta.contentVersion;
      guard.observe(file.meta.contentVersion);
    })().finally(() => { mergingRef.current = null; });
    return mergingRef.current;
  }, [guard, start]);

  // ── Load ──────────────────────────────────────────────────────────────────
  useEffect(() => (fileId ? holdOpen(fileId) : undefined), [fileId]);

  useEffect(() => {
    if (!fileId || !dekResolved) return;
    // Locking and unlocking resolve the key again. Once a file is open that must not reload it
    // over the edits made since; before then it is what lets unlocking open it.
    if (sessionRef.current) {
      if (unsealedRef.current && dekRef.current) dirtyRef.current = true;
      if (dirtyRef.current && dekRef.current) scheduleSave();
      return;
    }
    let cancelled = false;
    setStatus({ state: 'loading' });
    (async () => {
      try {
        const file = await latest.current.kind.read(dekRef.current, await openSource(fileId, latest.current.userId));
        if (cancelled) return;
        canEditRef.current = file.meta.canEdit;
        versionRef.current = file.meta.contentVersion;
        guard.observe(file.meta.contentVersion);
        setMeta(file.meta);
        latest.current.kind.onLoaded?.(file);
        start(file);
        setStatus({ state: 'ready' });
        // The server is still holding it in the clear: nothing else would ever seal it, as a
        // file that is opened and closed without an edit is not otherwise saved.
        if ((file.wasPlaintext || file.detached) && file.meta.canEdit) {
          unsealedRef.current = !dekRef.current;
          if (dekRef.current) {
            dirtyRef.current = true;
            void saveRef.current();
          }
        }
        // Made here as any edit is, so that it is saved, merged and sent to the others as one.
        if (file.unsent && sessionRef.current) Y.applyUpdate(sessionRef.current.model.ydoc, file.unsent);
      } catch (err) {
        if (cancelled) return;
        if (err instanceof UnreadableFile) {
          setStatus({ state: 'error', message: latest.current.kind.unreadableMessage(err), cause: err });
        } else {
          console.error(`[live] could not load the ${latest.current.kind.noun}`, err);
          setStatus({ state: 'error', message: `This ${latest.current.kind.noun} could not be loaded. Check your connection and reload.` });
        }
      }
    })();
    return () => { cancelled = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [fileId, dekResolved]);

  // ── Save ──────────────────────────────────────────────────────────────────
  const savingRef = useRef<Promise<void> | null>(null);

  const saveOnce = useCallback(async (as?: LiveFileTake<M>) => {
    const dek = await latest.current.awaitDek();
    if (!dek) throw new Error('no-dek');
    for (let merges = 0; ; merges += 1) {
      const s = sessionRef.current;
      if (!s || !canEditRef.current) return;
      const check = guard.check();
      // Overwriting keeps the other copy as an earlier version, which a checked save would not.
      if (check?.force) versionRef.current = await latest.current.kind.currentVersion();

      flushOutgoing();
      const write = (as ?? latest.current.kind.take)(s.model);
      const relay = relayRef.current;
      // Every update up to `seq` is in this copy, so the file holds them all.
      const seq = Math.max(relay?.seq ?? 0, s.seq);
      // Taken now, with `write`, so the two are of the same moment. It still holds what was deleted, so
      // it is never what is saved.
      const whole = Y.encodeStateAsUpdate(s.model.ydoc);
      const stamp = { file: fileId, epoch: s.epoch, savedAs: (versionRef.current ?? 0) + 1, seq };
      const before = { unsaved: unsavedRef.current, tooLarge: tooLargeRef.current, base: s.base, since: s.since };
      // From here on, what is in the file being written is what this window's later edits are to.
      s.base = whole;
      s.since = [];
      unsavedRef.current = false;
      dirtyRef.current = false;
      unsealedRef.current = false;
      dirtySinceRef.current = null;
      tooLargeRef.current = false;

      try {
        const state = await cleanUpdateOffThread(whole);
        const saved = await write(dek, { ...stamp, state }, check);
        s.seq = Math.max(s.seq, seq);
        if (saved.contentVersion !== undefined) versionRef.current = Math.max(versionRef.current ?? 0, saved.contentVersion);
        guard.observe(saved.contentVersion);
        relay?.compact(seq);
        if (before.tooLarge) {
          readVersionRef.current = saved.contentVersion ?? 0;
          announceRef.current();
        }
        setIsDirty(dirtyRef.current);
        if (!as) latest.current.kind.onSaved?.(saved as Saved);
        return;
      } catch (err) {
        // Not saved, so still to do.
        keptRef.current = err instanceof SavedOnDevice && !dirtyRef.current;
        s.base = before.base;
        s.since = [...before.since, ...s.since];
        unsavedRef.current ||= before.unsaved;
        dirtyRef.current = true;
        tooLargeRef.current ||= before.tooLarge;
        setIsDirty(true);
        if (!isContentVersionConflict(err) || merges >= MAX_MERGES) throw err;
        if (s.detached) {
          guard.handleError(err);
          throw err;
        }
        try {
          await mergeFile();
        } catch (unreadable) {
          // There is nothing to merge with, and only the user can say which copy to keep.
          if (unreadable instanceof UnreadableFile && unreadable.reason !== 'locked') {
            guard.handleError(err);
          }
          throw unreadable;
        }
      }
    }
  }, [fileId, flushOutgoing, guard, mergeFile]);

  const run = useCallback((as?: LiveFileTake<M>): Promise<void> => {
    if (saveTimerRef.current) clearTimeout(saveTimerRef.current);
    saveTimerRef.current = null;
    setIsSaving(true);
    const saving = saveOnce(as)
      .then(() => setIsOnDevice(false), (err) => {
        setIsOnDevice(err instanceof SavedOnDevice);
        if (err instanceof SavedOnDevice || isUnreachable(err)) {
          saveTimerRef.current ??= setTimeout(() => { void saveRef.current(); }, RETRY_DELAY);
        }
        if (!(err instanceof SavedOnDevice) && !guard.inConflict()) {
          const { toast: notify, kind: { noun } } = latest.current;
          if (err instanceof Error && err.message === 'no-dek') notify.warning(ENCRYPTION_WARNING_MESSAGE);
          else notify.error(`Could not save the ${noun}. Your changes are kept here and the next save will try again.`);
        }
        throw err;
      })
      .finally(() => {
        savingRef.current = null;
        setIsSaving(false);
      });
    savingRef.current = saving.catch(() => {});
    return saving;
  }, [guard, saveOnce]);

  const save = useCallback((): Promise<void> => {
    if (savingRef.current) return savingRef.current.then(() => (dirtyRef.current ? saveRef.current() : undefined));
    if (!dirtyRef.current || !sessionRef.current || !canEditRef.current || guard.inConflict()) return Promise.resolve();
    return run().catch(() => {});
  }, [guard, run]);
  const saveRef = useRef(save);
  saveRef.current = save;

  const saveAs = useCallback(async (as: LiveFileTake<M>): Promise<void> => {
    while (savingRef.current) await savingRef.current;
    if (!sessionRef.current || !canEditRef.current || guard.inConflict()) return;
    await run(as);
  }, [guard, run]);

  // Back online: a save that is waiting need not wait any longer.
  useEffect(() => {
    const onOnline = () => { if (dirtyRef.current) void saveRef.current(); };
    window.addEventListener('online', onOnline);
    return () => window.removeEventListener('online', onOnline);
  }, []);

  // Leaving by a link: the last edits must not wait for a timer that is about to be cleared.
  useEffect(() => () => {
    if (saveTimerRef.current) clearTimeout(saveTimerRef.current);
    void saveRef.current();
  }, []);

  // A window that is closed rather than left has no time to save. The relay keeps what it is sent
  // until somebody does, so the edits are there for whoever opens the file next.
  useEffect(() => {
    const onLeaving = (e: BeforeUnloadEvent) => {
      if (!(dirtyRef.current || savingRef.current) || keptRef.current) return;
      // Here already, not only at `pagehide`: what is sent that late does not always get out.
      flushOutgoing();
      // Nobody has these edits yet, so the browser asks whether to leave.
      if (!relayRef.current?.isLive) e.preventDefault();
    };
    const onHidden = () => { if (window.document.visibilityState === 'hidden') { flushOutgoing(); void saveRef.current(); } };
    window.addEventListener('beforeunload', onLeaving);
    window.addEventListener('pagehide', flushOutgoing);
    window.document.addEventListener('visibilitychange', onHidden);
    return () => {
      window.removeEventListener('beforeunload', onLeaving);
      window.removeEventListener('pagehide', flushOutgoing);
      window.document.removeEventListener('visibilitychange', onHidden);
    };
  }, [flushOutgoing]);

  // ── Live ──────────────────────────────────────────────────────────────────
  const presenceTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const restartsRef = useRef(0);

  const publishPeers = useCallback(() => {
    const cutoff = Date.now() - PRESENCE_EXPIRY;
    for (const [conn, p] of peersRef.current) if (p.seenAt < cutoff) peersRef.current.delete(conn);
    setPeers(Array.from(peersRef.current.values(), ({ seenAt: _seenAt, ...p }) => p));
  }, []);

  const announce = useCallback((gone = false) => {
    const me = { name: latest.current.name ?? 'Someone', ...latest.current.kind.presence?.(), read: readVersionRef.current, gone };
    relayRef.current?.sendAwareness(new TextEncoder().encode(JSON.stringify(me)));
  }, []);
  const announceRef = useRef(announce);

  const presenceChanged = useCallback(() => {
    if (peersRef.current.size === 0 || presenceTimerRef.current) return;
    presenceTimerRef.current = setTimeout(() => {
      presenceTimerRef.current = null;
      announceRef.current();
    }, PRESENCE_DELAY);
  }, []);

  useEffect(() => {
    const key = dekRef.current;
    if (!session || !key || !accessToken()) return;
    const refusalsShown = new Set<string>();
    const refused = (reason: string) => {
      if (refusalsShown.has(reason)) return;
      refusalsShown.add(reason);
      latest.current.toast.warning(reason);
    };
    const known = peersRef.current;
    let retry: ReturnType<typeof setTimeout> | null = null;

    const client = new RelayClient({
      url: () => {
        return accessToken() ? relayUrl(fileId) : null;
      },
      since: session.seq,
      epoch: session.epoch,
      key,
      noun: latest.current.kind.noun,
      onUpdate: (update) => {
        if (sessionRef.current === session) latest.current.kind.settle?.(false);
        Y.applyUpdate(session.model.ydoc, update, REMOTE);
      },
      onAwareness: (conn, _from, bytes) => {
        try {
          const state = JSON.parse(new TextDecoder().decode(bytes));
          if (state.gone) known.delete(conn);
          else {
            const isNew = !known.has(conn);
            known.set(conn, {
              clientId: String(conn),
              name: typeof state.name === 'string' ? state.name : 'Someone',
              color: COLORS[conn % COLORS.length],
              state,
              seenAt: Date.now(),
            });
            // Someone new: answer at once, so they see this window now rather than at its next
            // heartbeat. Each side answers a connection only the first time it hears from it.
            if (isNew) {
              flushOutgoing();
              announceRef.current();
            }
          }
          publishPeers();
          // They saved something too large to relay. On failure the next presence asks again.
          if (typeof state.read === 'number' && state.read > (versionRef.current ?? 0)) mergeFile().catch(() => {});
        } catch {
          // Presence that does not parse is ignored; it is repeated soon anyway.
        }
      },
      onGap: async () => {
        await mergeFile();
        return session.seq;
      },
      onSuperseded: () => {
        restartsRef.current += 1;
        if (restartsRef.current > MAX_RESTARTS) {
          refused(`Live editing has stopped. Reload the ${latest.current.kind.noun} to start it again.`);
          return;
        }
        const again = () => {
          if (sessionRef.current !== session) return;
          mergeFile().then(() => {
            // The file is not the reason after all; connect again with what is here.
            if (sessionRef.current === session) setConnection((n) => n + 1);
          }).catch((err) => {
            if (err instanceof UnreadableFile) refused(latest.current.kind.unreadableMessage(err));
            else retry = setTimeout(again, 5_000);
          });
        };
        again();
      },
      onStatus: (relayStatus) => {
        if (relayStatus === 'live') {
          restartsRef.current = 0;
          announceRef.current();
          // Back online: a save that failed meanwhile need not wait for another edit.
          if (dirtyRef.current) scheduleSave();
          return;
        }
        if (relayStatus === 'connecting') return;
        known.clear();
        publishPeers();
      },
      // Compaction follows a save, so a full log is answered by saving now.
      onLogFull: () => {
        dirtyRef.current = true;
        void saveRef.current();
      },
      onRefused: refused,
    });
    relayRef.current = client;
    // Edits made again when this session started, before there was anything to send them with.
    flushOutgoing();
    const heartbeat = setInterval(() => {
      announceRef.current();
      publishPeers();
    }, PRESENCE_INTERVAL);

    return () => {
      clearInterval(heartbeat);
      if (retry) clearTimeout(retry);
      if (relayRef.current === client) {
        flushOutgoing();
        announce(true);
        relayRef.current = null;
      }
      client.close();
      known.clear();
      setPeers([]);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [session, connection, fileId]);

  const mayEdit = useCallback(() => canEditRef.current, []);
  const hasUnsaved = useCallback(() => dirtyRef.current && !keptRef.current, []);
  const touch = useCallback(() => {
    if (sessionRef.current && canEditRef.current) markDirty();
  }, [markDirty]);
  const canEdit = meta?.canEdit ?? true;
  const model = session?.model ?? null;
  /** The file's key, once it is known: for reading its earlier versions. */
  const fileKey = useCallback(() => dekRef.current, [dekRef]);

  return useMemo(() => ({
    fileKey, status, meta, model, canEdit, mayEdit, touch, save, saveAs, isSaving, isDirty, hasUnsaved, isOnDevice, guard, peers, presenceChanged,
  }), [fileKey, status, meta, model, canEdit, mayEdit, touch, save, saveAs, isSaving, isDirty, hasUnsaved, isOnDevice, guard, peers, presenceChanged]);
}
