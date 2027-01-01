'use client';

/**
 * A diagram's document: loading it, editing it live with others, and saving it back encrypted.
 * `agent_docs/diagrams-live-editing.md` is the design.
 *
 * The diagram lives in a `LiveDiagram`. The components above see plain documents through
 * `document` and change them through `apply`. Edits go to the other editors through the encrypted
 * relay, sealed with the file's key; theirs arrive the same way.
 *
 * A refused save is not the user's problem: the newer file is merged in and the save tried again.
 * If that file was written by live editing, both are states of one document and simply merge. If
 * something else wrote it, the live document starts again from it and only the edits made here
 * that no save has taken yet are made again on top. The user is asked only when the newer file
 * can't be read as a diagram.
 *
 * Only the user's own edits mark the diagram unsaved; other people's are theirs to save.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import * as Y from 'yjs';
import { useToast } from '@neutrino/ui';
import { useUser } from '@neutrino/auth';
import { isContentVersionConflict } from '@neutrino/api-core';
import {
  diagramsApi,
  DIAGRAM_CONTENT_FILENAME,
  type DiagramFormat,
  type DiagramMetaResponse,
  type DiagramResponse,
} from '@neutrino/api-diagrams';
import { RelayClient, relayUrl } from '@/lib/relayClient';
import { useContentVersionGuard, type ContentVersionGuard } from '@/hooks/useContentVersionGuard';
import { useEncryptedDocumentContent } from '@/hooks/useEncryptedDocumentContent';
import { ENCRYPTION_WARNING_MESSAGE } from '@/components/EncryptionWarningMessage';
import type { DiagramDocument, Viewport } from '../../types';
import { LiveDiagram, LOCAL, REMOTE, type DiagramContent } from '../live/liveDiagram';
import {
  makeEmptyDocument,
  readDiagramFile,
  serializeDiagram,
  UnreadableDiagram,
  type DiagramFile,
} from '../live/diagramFile';
import type { SvgBackedDocument } from '../io/svgFormat';

/** A save this long after the last edit, but never later than `MAX_SAVE_DELAY` after the first. */
const SAVE_DELAY = 2_000;
const MAX_SAVE_DELAY = 10_000;
const MAX_MERGES = 6;
/** Edits within this long of each other are one undo step: a drag, not each move of the mouse. */
const HISTORY_DELAY = 500;
/** How long edits are gathered before they are sent, with company and without. */
const SEND_DELAY = 50;
const SEND_DELAY_ALONE = 1_000;
const CURSOR_DELAY = 50;
/** How often presence is repeated, and how long a silent peer is still shown. */
const PRESENCE_INTERVAL = 20_000;
const PRESENCE_EXPIRY = 45_000;
/** Times in a row the live state may be replaced before live editing is given up on. */
const MAX_RESTARTS = 5;

export interface RemoteUser {
  /** The socket, so one person in two tabs shows as two. */
  clientId: string;
  name: string;
  color: string;
  cursor: { x: number; y: number } | null;
  /** The page they are on. */
  pageId: string | null;
}

export type DiagramStatus =
  | { state: 'loading' }
  | { state: 'ready' }
  /** Somebody's picture, not a diagram: shown, never written to. */
  | { state: 'foreign'; svg: string }
  | { state: 'error'; message: string };

export interface SavedDiagram {
  meta: DiagramMetaResponse;
  content: string;
  document: DiagramDocument;
}

interface Options {
  /** Which page's picture an SVG-stored diagram shows. */
  activePageIndex: () => number;
  onLoaded: (file: { meta: DiagramResponse; document: SvgBackedDocument }) => void;
  onSaved: (saved: SavedDiagram) => void;
}

/** One live state, from its start until something else rewrites the file. */
interface Session {
  live: LiveDiagram;
  undo: Y.UndoManager;
  epoch: number;
  /** The newest relay number a saved file has claimed; a save never claims less. */
  seq: number;
}

interface Edit { prev: DiagramContent; next: DiagramContent }

const COLORS = ['#1a73e8', '#e53935', '#43a047', '#fb8c00', '#8e24aa', '#00acc1', '#6d4c41', '#546e7a'];

/** The access token the other live channels use (see `usePresence`). */
function accessToken(): string | null {
  try {
    return localStorage.getItem('access_token');
  } catch {
    return null;
  }
}

function unreadableMessage(reason: UnreadableDiagram['reason']): string {
  if (reason === 'locked') return 'Unlock your encryption key to open this diagram.';
  if (reason === 'undecryptable') return 'This diagram could not be decrypted. Unlock your encryption key and reload.';
  return 'This file is not a diagram this version can open.';
}

export interface LiveDiagramHandle {
  status: DiagramStatus;
  meta: DiagramResponse | null;
  document: DiagramDocument;
  canEdit: boolean;
  /** The single entry point for changing the diagram. Takes a function of the latest document. */
  apply: (change: (prev: DiagramDocument) => DiagramDocument) => void;
  setViewport: (change: Partial<Viewport>) => void;
  undo: () => void;
  redo: () => void;
  canUndo: boolean;
  canRedo: boolean;
  /** Save what is not saved yet. Never rejects; `guard.inConflict()` says if it needs an answer. */
  save: () => Promise<void>;
  isSaving: boolean;
  guard: ContentVersionGuard;
  remoteUsers: RemoteUser[];
  sendCursor: (pos: { x: number; y: number } | null, pageId: string | null) => void;
}

/** One hook per open diagram: mount it afresh (`key`) for another id. */
export function useLiveDiagram(diagramId: string, options: Options): LiveDiagramHandle {
  const currentUser = useUser();
  const toast = useToast();
  const guard = useContentVersionGuard();
  const { dekRef, dekResolved, awaitDek } = useEncryptedDocumentContent({
    id: diagramId,
    filename: DIAGRAM_CONTENT_FILENAME.diagram,
  });
  const latest = useRef({ options, toast, awaitDek, name: currentUser?.name });
  latest.current = { options, toast, awaitDek, name: currentUser?.name };

  const [status, setStatus] = useState<DiagramStatus>({ state: 'loading' });
  const [meta, setMeta] = useState<DiagramResponse | null>(null);
  const [document, setDocument] = useState<DiagramDocument>(makeEmptyDocument);
  const [history, setHistory] = useState({ canUndo: false, canRedo: false });
  const [isSaving, setIsSaving] = useState(false);
  const [remoteUsers, setRemoteUsers] = useState<RemoteUser[]>([]);
  /** The session on screen; a new one makes a new relay connection. */
  const [session, setSession] = useState<Session | null>(null);
  /** Counts up to connect the same session again. */
  const [connection, setConnection] = useState(0);

  const documentRef = useRef(document);
  const sessionRef = useRef<Session | null>(null);
  const relayRef = useRef<RelayClient | null>(null);
  const formatRef = useRef<DiagramFormat>('diagram');
  const canEditRef = useRef(true);
  const versionRef = useRef<number | undefined>(undefined);

  /** Edits made here that no saved file holds, for making them again on a rewritten file. */
  const unsavedRef = useRef<Edit[]>([]);
  /** Something to save, which can also be a body that only has to be written back encrypted. */
  const dirtyRef = useRef(false);
  const dirtySinceRef = useRef<number | null>(null);
  const saveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  // ── Sending ───────────────────────────────────────────────────────────────
  const outgoingRef = useRef<Uint8Array[]>([]);
  const sendTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const peersRef = useRef(new Map<number, RemoteUser & { seenAt: number }>());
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

  // ── The document ──────────────────────────────────────────────────────────
  const show = useCallback((live: LiveDiagram, viewport?: Viewport) => {
    let content = live.read();
    // Two people can each delete the page the other kept.
    if (content.pages.length === 0) content = { ...content, pages: makeEmptyDocument().pages };
    documentRef.current = { ...content, viewport: viewport ?? documentRef.current.viewport };
    setDocument(documentRef.current);
  }, []);

  const scheduleSave = useCallback(() => {
    const now = Date.now();
    dirtySinceRef.current ??= now;
    const wait = Math.max(0, Math.min(SAVE_DELAY, dirtySinceRef.current + MAX_SAVE_DELAY - now));
    if (saveTimerRef.current) clearTimeout(saveTimerRef.current);
    saveTimerRef.current = setTimeout(() => { void saveRef.current(); }, wait);
  }, []);

  /** Make a change here and remember it until a save has taken it. */
  const edit = useCallback((s: Session, change: () => void) => {
    const prev = s.live.read();
    change();
    const next = s.live.read();
    if (next === prev) return;
    const edits = unsavedRef.current;
    const last = edits[edits.length - 1];
    if (last?.next === prev) last.next = next;
    else edits.push({ prev, next });
    dirtyRef.current = true;
    scheduleSave();
  }, [scheduleSave]);

  /** Put a file on screen as a new session, making the edits it has not taken again on top. */
  const start = useCallback((file: DiagramFile) => {
    const live = new LiveDiagram();
    live.load(file.state);
    const undo = new Y.UndoManager([live.meta, live.pages], {
      trackedOrigins: new Set([LOCAL]),
      captureTimeout: HISTORY_DELAY,
    });
    const next: Session = { live, undo, epoch: file.epoch, seq: file.seq };
    sessionRef.current = next;
    relayRef.current?.close();
    relayRef.current = null;
    outgoingRef.current = [];

    live.ydoc.on('update', (update: Uint8Array, origin: unknown) => {
      if (sessionRef.current !== next) return;
      if (origin === LOCAL || origin === undo) queueOutgoing(update);
      show(live);
    });
    const onStack = () => {
      if (sessionRef.current === next) setHistory({ canUndo: undo.canUndo(), canRedo: undo.canRedo() });
    };
    for (const event of ['stack-item-added', 'stack-item-popped', 'stack-cleared'] as const) undo.on(event, onStack);
    onStack();

    const again = unsavedRef.current;
    unsavedRef.current = [];
    show(live);
    if (canEditRef.current) {
      for (const e of again) edit(next, () => live.write(e.next, e.prev));
    }
    setSession(next);
  }, [edit, queueOutgoing, show]);

  // ── Merging a newer file ──────────────────────────────────────────────────
  const mergingRef = useRef<Promise<void> | null>(null);

  /**
   * Read the file again and take in what it has: after a refused save, when the relay no longer
   * reaches back far enough, and when the live state has been replaced. Throws when it can't.
   */
  const mergeFile = useCallback((): Promise<void> => {
    mergingRef.current ??= (async () => {
      const file = await readDiagramFile(diagramId, await latest.current.awaitDek());
      const s = sessionRef.current;
      if (s && s.epoch === file.epoch) {
        s.live.load(file.state);
        s.seq = Math.max(s.seq, file.seq);
      } else {
        start(file);
      }
      canEditRef.current = file.meta.canEdit;
      setMeta(file.meta);
      versionRef.current = file.meta.contentVersion;
      guard.observe(file.meta.contentVersion);
    })().finally(() => { mergingRef.current = null; });
    return mergingRef.current;
  }, [diagramId, guard, start]);

  // ── Load ──────────────────────────────────────────────────────────────────
  useEffect(() => {
    if (!diagramId || !dekResolved) return;
    // Locking and unlocking resolve the key again. Once a diagram is open that must not reload it
    // over the edits made since; before then it is what lets unlocking open it.
    if (sessionRef.current) {
      if (dirtyRef.current && dekRef.current) scheduleSave();
      return;
    }
    let cancelled = false;
    setStatus({ state: 'loading' });
    (async () => {
      try {
        const file = await readDiagramFile(diagramId, dekRef.current);
        if (cancelled) return;
        formatRef.current = file.meta.format;
        canEditRef.current = file.meta.canEdit;
        versionRef.current = file.meta.contentVersion;
        guard.observe(file.meta.contentVersion);
        documentRef.current = { ...file.doc, viewport: file.doc.viewport ?? makeEmptyDocument().viewport };
        setMeta(file.meta);
        latest.current.options.onLoaded({ meta: file.meta, document: file.doc });
        start(file);
        setStatus({ state: 'ready' });
        // The server is still holding it in the clear: nothing else would ever seal it, as a
        // diagram that is opened and closed without an edit is not otherwise saved.
        if (file.wasPlaintext && file.meta.canEdit && dekRef.current) {
          dirtyRef.current = true;
          void saveRef.current();
        }
      } catch (err) {
        if (cancelled) return;
        if (err instanceof UnreadableDiagram) {
          setMeta(err.meta);
          setStatus(err.reason === 'foreign-svg'
            ? { state: 'foreign', svg: err.svg ?? '' }
            : { state: 'error', message: unreadableMessage(err.reason) });
        } else {
          setStatus({ state: 'error', message: 'This diagram could not be loaded. Check your connection and reload.' });
        }
      }
    })();
    return () => { cancelled = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [diagramId, dekResolved]);

  // ── Save ──────────────────────────────────────────────────────────────────
  const savingRef = useRef<Promise<void> | null>(null);

  const saveOnce = useCallback(async () => {
    const dek = await latest.current.awaitDek();
    if (!dek) throw new Error('no-dek');
    for (let merges = 0; ; merges += 1) {
      const s = sessionRef.current;
      if (!s || !canEditRef.current) return;
      const check = guard.check();
      // Overwriting keeps the other copy as an earlier version, which a checked save would not.
      if (check?.force) versionRef.current = (await diagramsApi.getDiagram(diagramId)).contentVersion;

      flushOutgoing();
      const taken = documentRef.current;
      const edits = unsavedRef.current;
      unsavedRef.current = [];
      dirtyRef.current = false;
      dirtySinceRef.current = null;
      const tooLarge = tooLargeRef.current;
      tooLargeRef.current = false;
      const relay = relayRef.current;
      // Every update up to `seq` is in this copy, so the file holds them all.
      const seq = Math.max(relay?.seq ?? 0, s.seq);
      const live = { epoch: s.epoch, savedAs: (versionRef.current ?? 0) + 1, seq, state: s.live.state() };

      try {
        const format = formatRef.current;
        const { activePageIndex } = latest.current.options;
        const content = await serializeDiagram(taken, format, activePageIndex(), live);
        // No title: renaming saves itself, and this window's could be older than somebody's rename.
        const saved = await diagramsApi.autosaveEncryptedContent(
          diagramId, content, DIAGRAM_CONTENT_FILENAME[format], dek, undefined, check,
        );
        s.seq = seq;
        versionRef.current = Math.max(versionRef.current ?? 0, saved.contentVersion);
        guard.observe(saved.contentVersion);
        relay?.compact(seq);
        if (tooLarge) {
          readVersionRef.current = saved.contentVersion;
          announceRef.current();
        }
        latest.current.options.onSaved({ meta: saved, content, document: taken });
        return;
      } catch (err) {
        // Not saved, so still to do, before anything done since.
        unsavedRef.current = [...edits, ...unsavedRef.current];
        dirtyRef.current = true;
        tooLargeRef.current ||= tooLarge;
        if (!isContentVersionConflict(err) || merges >= MAX_MERGES) throw err;
        try {
          await mergeFile();
        } catch (unreadable) {
          // There is nothing to merge with, and only the user can say which copy to keep.
          if (unreadable instanceof UnreadableDiagram && unreadable.reason !== 'locked') {
            guard.handleError(err);
          }
          throw unreadable;
        }
      }
    }
  }, [diagramId, flushOutgoing, guard, mergeFile]);

  const save = useCallback((): Promise<void> => {
    if (savingRef.current) return savingRef.current.then(() => (dirtyRef.current ? saveRef.current() : undefined));
    if (!dirtyRef.current || !sessionRef.current || !canEditRef.current || guard.inConflict()) return Promise.resolve();
    if (saveTimerRef.current) clearTimeout(saveTimerRef.current);
    saveTimerRef.current = null;
    setIsSaving(true);
    savingRef.current = saveOnce()
      .catch((err) => {
        if (guard.inConflict()) return;
        const { toast: notify } = latest.current;
        if (err instanceof Error && err.message === 'no-dek') notify.warning(ENCRYPTION_WARNING_MESSAGE);
        else notify.error('Could not save the diagram. Your changes are kept here and the next save will try again.');
      })
      .finally(() => {
        savingRef.current = null;
        setIsSaving(false);
      });
    return savingRef.current;
  }, [guard, saveOnce]);
  const saveRef = useRef(save);
  saveRef.current = save;

  // Leaving by a link: the last edits must not wait for a timer that is about to be cleared.
  useEffect(() => () => {
    if (saveTimerRef.current) clearTimeout(saveTimerRef.current);
    void saveRef.current();
  }, []);

  // A window that is closed rather than left has no time to save. The relay keeps what it is sent
  // until somebody does, so the edits are there for whoever opens the diagram next.
  useEffect(() => {
    const onHidden = () => { if (window.document.visibilityState === 'hidden') flushOutgoing(); };
    window.addEventListener('pagehide', flushOutgoing);
    window.document.addEventListener('visibilitychange', onHidden);
    return () => {
      window.removeEventListener('pagehide', flushOutgoing);
      window.document.removeEventListener('visibilitychange', onHidden);
    };
  }, [flushOutgoing]);

  // ── Live ──────────────────────────────────────────────────────────────────
  const cursorRef = useRef<{ cursor: RemoteUser['cursor']; pageId: string | null }>({ cursor: null, pageId: null });
  const cursorTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const restartsRef = useRef(0);

  const publishPeers = useCallback(() => {
    const cutoff = Date.now() - PRESENCE_EXPIRY;
    for (const [conn, p] of peersRef.current) if (p.seenAt < cutoff) peersRef.current.delete(conn);
    setRemoteUsers(Array.from(peersRef.current.values(), ({ seenAt: _seenAt, ...p }) => p));
  }, []);

  const announce = useCallback((gone = false) => {
    const me = { name: latest.current.name ?? 'Someone', ...cursorRef.current, read: readVersionRef.current, gone };
    relayRef.current?.sendAwareness(new TextEncoder().encode(JSON.stringify(me)));
  }, []);
  const announceRef = useRef(announce);

  const sendCursor = useCallback((cursor: RemoteUser['cursor'], pageId: string | null) => {
    cursorRef.current = { cursor, pageId };
    if (peersRef.current.size === 0 || cursorTimerRef.current) return;
    cursorTimerRef.current = setTimeout(() => {
      cursorTimerRef.current = null;
      announceRef.current();
    }, CURSOR_DELAY);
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
        const token = accessToken();
        return token ? relayUrl(diagramId, token) : null;
      },
      since: session.seq,
      epoch: session.epoch,
      key,
      noun: 'diagram',
      onUpdate: (update) => Y.applyUpdate(session.live.ydoc, update, REMOTE),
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
              cursor: typeof state.cursor?.x === 'number' && typeof state.cursor?.y === 'number' ? state.cursor : null,
              pageId: typeof state.pageId === 'string' ? state.pageId : null,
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
          refused('Live editing has stopped. Reload the diagram to start it again.');
          return;
        }
        const again = () => {
          if (sessionRef.current !== session) return;
          mergeFile().then(() => {
            // The file is not the reason after all; connect again with what is here.
            if (sessionRef.current === session) setConnection((n) => n + 1);
          }).catch((err) => {
            if (err instanceof UnreadableDiagram) refused(unreadableMessage(err.reason));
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
      setRemoteUsers([]);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [session, connection, diagramId]);

  // ── What the editor calls ─────────────────────────────────────────────────
  const toldReadOnlyRef = useRef(false);

  const apply = useCallback((change: (prev: DiagramDocument) => DiagramDocument) => {
    const s = sessionRef.current;
    if (!s) return;
    const prev = documentRef.current;
    const next = change(prev);
    if (next === prev) return;
    if (!canEditRef.current) {
      if (!toldReadOnlyRef.current) latest.current.toast.info('You can view this diagram but not edit it.');
      toldReadOnlyRef.current = true;
      return;
    }
    edit(s, () => s.live.write(next, prev));
  }, [edit]);

  const setViewport = useCallback((change: Partial<Viewport>) => {
    documentRef.current = { ...documentRef.current, viewport: { ...documentRef.current.viewport, ...change } };
    setDocument(documentRef.current);
  }, []);

  const undo = useCallback(() => {
    const s = sessionRef.current;
    if (s && canEditRef.current) edit(s, () => { s.undo.undo(); });
  }, [edit]);
  const redo = useCallback(() => {
    const s = sessionRef.current;
    if (s && canEditRef.current) edit(s, () => { s.undo.redo(); });
  }, [edit]);

  const canEdit = meta?.canEdit ?? true;
  return useMemo(() => ({
    status, meta, document, canEdit, apply, setViewport, undo, redo, ...history,
    save, isSaving, guard, remoteUsers, sendCursor,
  }), [status, meta, document, canEdit, apply, setViewport, undo, redo, history, save, isSaving, guard, remoteUsers, sendCursor]);
}
