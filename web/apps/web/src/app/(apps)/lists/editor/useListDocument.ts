'use client';

/**
 * A list's document: loading it, decrypting it, editing it live with others, and saving it back
 * encrypted. `agent_docs/lists-app.md` (Phase 3) is the design.
 *
 * The list lives in a Y.Doc. The components above see plain `ListDocument`s through `doc` and
 * change them through `apply`, which folds the result into the Y.Doc as field-level changes
 * (`writeList`). Those changes go to the other editors through the encrypted relay, encrypted
 * with the file's key; theirs arrive the same way. Undo is a Y.UndoManager over the user's own
 * changes, so undoing never takes back someone else's.
 *
 * The saved body is still the plain list, which every reader understands, plus the Yjs state and
 * the relay number it is current to. Saving is the drawing editor's loop (`awaitDek`, dependencies
 * through a ref, a retry while one is in flight, a version guard), with one difference: a version
 * conflict is not the user's problem. Both copies are CRDT states, so the newer body is merged in
 * and the save retried, and the merged body never loses what either held. Only after a save does
 * this replica let the relay drop the updates the body now holds.
 *
 * Only the user's own edits mark the list dirty. Changes that arrive from others are theirs to
 * save, so an open list does not write on every keystroke somebody else makes.
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import * as Y from 'yjs';
import { useToast } from '@neutrino/ui';
import { useUser } from '@neutrino/auth';
import { driveReadBytes, isMissingEncryptionKey } from '@neutrino/api-drive';
import {
  listsApi,
  createList,
  parseList,
  extractListText,
  LIST_FILENAME,
  type ListDocument,
} from '@neutrino/api-lists';
import {
  LOCAL,
  REMOTE,
  SNAPSHOT,
  loadSnapshot,
  readList,
  seedState,
  serializeLive,
  writeList,
} from '@neutrino/api-lists/live';
import { readStoredBody } from '@/lib/storedBody';
import { indexOnSave } from '@/lib/searchIndexUpdate';
import { RelayClient, relayUrl, type RelayStatus } from '@/lib/relayClient';
import { useContentVersionGuard } from '@/hooks/useContentVersionGuard';
import { useEncryptedDocumentContent } from '@/hooks/useEncryptedDocumentContent';
import { ENCRYPTION_WARNING_MESSAGE } from '@/components/EncryptionWarningMessage';
import { createSaveStateStore } from '@/components/editorChrome/EditorTitle';

const AUTOSAVE_DELAY = 800;
const SAVE_RETRY_DELAY = 250;
/** Edits within this long of each other are one undo step — a word, not a letter. */
const HISTORY_DELAY = 500;
/** How often presence is repeated, and how long a silent peer is still shown. */
const PRESENCE_INTERVAL = 20_000;
const PRESENCE_EXPIRY = 45_000;

export interface ListPeer {
  /** The socket, so one person in two tabs shows as two. */
  conn: number;
  userId: string;
  name: string;
  /** The item they have open, if any. */
  focus: string | null;
}

interface StoredList {
  raw: string;
  wasPlaintext: boolean;
  unreadable: boolean;
}

/**
 * The stored body, decrypted. `driveReadBytes` rather than a download: a new list
 * has no body at all (the server writes no seed), and that must read as empty, not
 * as an error.
 */
async function readStoredList(listId: string, dek: Uint8Array): Promise<StoredList> {
  const stored = await driveReadBytes(listId);
  if (stored.length === 0) return { raw: '', wasPlaintext: false, unreadable: false };
  try {
    const { text, wasPlaintext } = readStoredBody(stored, dek);
    return { raw: text, wasPlaintext, unreadable: false };
  } catch {
    return { raw: '', wasPlaintext: false, unreadable: true };
  }
}

/** The access token the other live channels use (see `usePresence`). */
function accessToken(): string | null {
  try {
    return localStorage.getItem('access_token');
  } catch {
    return null;
  }
}

/**
 * When the list's Drive preview may need drawing (`useDocumentPreview`): once it is on screen,
 * and after each save. `hasPreview` says whether the file has one stored. Only for an editor:
 * nobody else may store one.
 */
export interface ListDocumentEvents {
  onLoaded?: (doc: ListDocument, hasPreview: boolean) => void;
  onSaved?: (doc: ListDocument, hasPreview: boolean) => void;
}

export function useListDocument(listId: string | null, events: ListDocumentEvents = {}) {
  const eventsRef = useRef(events);
  eventsRef.current = events;
  const currentUser = useUser();
  const toast = useToast();
  const versionGuard = useContentVersionGuard();
  const { dekRef, dekResolved, awaitDek } = useEncryptedDocumentContent({
    id: listId ?? '',
    filename: LIST_FILENAME,
  });

  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [title, setTitleState] = useState('Untitled list');
  const [doc, setDoc] = useState<ListDocument>(() => createList());
  const [canUndo, setCanUndo] = useState(false);
  const [canRedo, setCanRedo] = useState(false);
  const [liveStatus, setLiveStatus] = useState<RelayStatus | 'off'>('off');
  const [peers, setPeers] = useState<ListPeer[]>([]);
  /**
   * False for a viewer or commenter: the list is shown, and others' edits still arrive live, but
   * nothing here changes it, sends to the relay or saves. A ref too, for the callbacks.
   */
  const [canEdit, setCanEdit] = useState(true);
  const canEditRef = useRef(true);
  const saveStateRef = useRef(createSaveStateStore());

  const docRef = useRef(doc);
  const isDirtyRef = useRef(false);
  /** Set once a document is on screen; see the load effect. */
  const loadedRef = useRef(false);
  /** The newest relay number any saved body has claimed; a save never claims less. */
  const snapshotSeqRef = useRef(0);
  const relayRef = useRef<RelayClient | null>(null);

  // One Y.Doc per list, made on first use.
  const ydocRef = useRef<{ id: string | null; ydoc: Y.Doc; undo: Y.UndoManager } | null>(null);
  if (!ydocRef.current || ydocRef.current.id !== listId) {
    const ydoc = new Y.Doc();
    const undo = new Y.UndoManager(
      [ydoc.getMap('meta'), ydoc.getMap('settings'), ydoc.getMap('frontMatter'), ydoc.getMap('items')],
      { trackedOrigins: new Set([LOCAL]), captureTimeout: HISTORY_DELAY },
    );
    ydocRef.current = { id: listId, ydoc, undo };
  }
  const { ydoc, undo: undoManager } = ydocRef.current;

  // Every change to the Y.Doc, whoever made it, reaches the screen through here. The user's own
  // (and corrections made on load) also go to the relay and mark the list dirty.
  useEffect(() => {
    const onUpdate = (update: Uint8Array, origin: unknown) => {
      if (origin !== REMOTE && origin !== SNAPSHOT && canEditRef.current) {
        isDirtyRef.current = true;
        relayRef.current?.send(update);
      }
      const next = readList(ydoc, docRef.current);
      if (next !== docRef.current) {
        docRef.current = next;
        setDoc(next);
      }
    };
    const onStack = () => {
      setCanUndo(undoManager.canUndo());
      setCanRedo(undoManager.canRedo());
    };
    ydoc.on('update', onUpdate);
    undoManager.on('stack-item-added', onStack);
    undoManager.on('stack-item-popped', onStack);
    undoManager.on('stack-cleared', onStack);
    return () => {
      ydoc.off('update', onUpdate);
      undoManager.off('stack-item-added', onStack);
      undoManager.off('stack-item-popped', onStack);
      undoManager.off('stack-cleared', onStack);
    };
  }, [ydoc, undoManager]);

  /** The single entry point for changing the list. Takes a function of the latest document. */
  const apply = useCallback((change: (prev: ListDocument) => ListDocument) => {
    if (!canEditRef.current) return;
    const prev = docRef.current;
    const next = change(prev);
    if (next === prev) return;
    writeList(ydoc, next, LOCAL);
  }, [ydoc]);

  const undo = useCallback(() => { if (canEditRef.current) undoManager.undo(); }, [undoManager]);
  const redo = useCallback(() => { if (canEditRef.current) undoManager.redo(); }, [undoManager]);

  // ── Load ────────────────────────────────────────────────────────────────
  useEffect(() => {
    if (!listId) {
      setError('No list ID provided');
      setLoading(false);
      return;
    }
    if (!dekResolved) return;
    // Lock and unlock re-resolve the key, which runs this again. Once a list is open
    // that must not reload it over the edits made since; before then (it opened
    // locked, say) it is exactly what lets unlocking open it.
    if (loadedRef.current) return;
    let cancelled = false;
    setError(null);
    setLoading(true);

    (async () => {
      try {
        const meta = await listsApi.getList(listId);
        if (cancelled) return;
        setTitleState(meta.title);
        versionGuard.observe(meta.contentVersion);
        canEditRef.current = meta.canEdit;
        setCanEdit(meta.canEdit);

        const { raw, wasPlaintext, unreadable } = dekRef.current
          ? await readStoredList(listId, dekRef.current)
          : { raw: '', wasPlaintext: false, unreadable: false };
        if (cancelled) return;

        // Bytes this key cannot open: show nothing and write nothing, or the first
        // autosave would replace a list whose key is merely unavailable.
        if (unreadable) {
          setError('This list could not be decrypted. Unlock your encryption key and reload.');
          return;
        }
        // No key and no way to tell an empty list from one we cannot read: refuse.
        if (!dekRef.current) {
          setError('Unlock your encryption key to open this list.');
          return;
        }
        if (raw && !parseList(raw)) {
          setError('This file is not a list this version can open.');
          return;
        }

        if (raw) {
          snapshotSeqRef.current = loadSnapshot(ydoc, raw);
        } else {
          // A new list is zero bytes; its first body is written now, encrypted, so it is never
          // left without content.
          Y.applyUpdate(ydoc, seedState(createList()), SNAPSHOT);
        }
        // Corrections made while loading are not the user's to undo.
        undoManager.clear();
        if ((!raw || wasPlaintext) && canEditRef.current) isDirtyRef.current = true;
        loadedRef.current = true;
        docRef.current = readList(ydoc, docRef.current);
        setDoc(docRef.current);
        if (canEditRef.current) eventsRef.current.onLoaded?.(docRef.current, !!meta.coverThumbnailUrl);
      } catch {
        if (!cancelled) setError('Failed to load list');
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();

    return () => { cancelled = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [listId, dekResolved]);

  /**
   * Read the latest saved body and merge it in: after a version conflict, and when the relay no
   * longer reaches back as far as this replica. Returns the relay number the body is current to.
   *
   * Throws when the body can't be read: the relay would otherwise take the old number as current
   * and never deliver the changes the body holds, and a conflict would be treated as merged.
   */
  const mergeLatest = useCallback(async (): Promise<number> => {
    if (!listId) throw new Error('no-list');
    const dek = await awaitDek();
    if (!dek) throw new Error('no-dek');
    // The version first, then the body: if a save lands between the two, the body is the newer
    // one and the next save's version check fails and merges again, rather than the reverse.
    const meta = await listsApi.getList(listId);
    const { raw } = await readStoredList(listId, dek);
    if (!raw || !parseList(raw)) throw new Error('unreadable');
    snapshotSeqRef.current = Math.max(snapshotSeqRef.current, loadSnapshot(ydoc, raw));
    versionGuard.observe(meta.contentVersion);
    return snapshotSeqRef.current;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [listId, ydoc]);

  // ── Live ────────────────────────────────────────────────────────────────
  const focusRef = useRef<string | null>(null);
  const peersRef = useRef(new Map<number, ListPeer & { seenAt: number }>());

  const publishPeers = useCallback(() => {
    const cutoff = Date.now() - PRESENCE_EXPIRY;
    for (const [conn, p] of peersRef.current) if (p.seenAt < cutoff) peersRef.current.delete(conn);
    setPeers(Array.from(peersRef.current.values(), ({ seenAt: _s, ...p }) => p));
  }, []);

  const announce = useCallback((gone = false) => {
    const me = { userId: currentUser?.id ?? '', name: currentUser?.name ?? 'Someone', focus: focusRef.current, gone };
    relayRef.current?.sendAwareness(new TextEncoder().encode(JSON.stringify(me)));
  }, [currentUser?.id, currentUser?.name]);
  const announceRef = useRef(announce);
  announceRef.current = announce;

  const setFocus = useCallback((itemId: string | null) => {
    if (focusRef.current === itemId) return;
    focusRef.current = itemId;
    announceRef.current();
  }, []);

  useEffect(() => {
    if (loading || error || !listId || !loadedRef.current) return;
    const key = dekRef.current;
    if (!key || !accessToken()) return;

    const refusalsShown = new Set<string>();
    const client = new RelayClient({
      url: () => {
        return accessToken() ? relayUrl(listId) : null;
      },
      since: snapshotSeqRef.current,
      key,
      onUpdate: (update) => Y.applyUpdate(ydoc, update, REMOTE),
      onAwareness: (conn, from, bytes) => {
        try {
          const state = JSON.parse(new TextDecoder().decode(bytes));
          if (state.gone) peersRef.current.delete(conn);
          else {
            // Someone new: answer at once, so they see this window now rather than at its next
            // heartbeat. Each side answers a connection only the first time it hears from it.
            if (!peersRef.current.has(conn)) announceRef.current();
            peersRef.current.set(conn, {
              conn,
              userId: from,
              name: typeof state.name === 'string' ? state.name : 'Someone',
              focus: typeof state.focus === 'string' ? state.focus : null,
              seenAt: Date.now(),
            });
          }
          publishPeers();
        } catch {
          // Presence that does not parse is ignored; it is repeated soon anyway.
        }
      },
      onGap: mergeLatest,
      onStatus: (status) => {
        setLiveStatus(status);
        if (status === 'live') announceRef.current();
        else if (status !== 'connecting') {
          peersRef.current.clear();
          publishPeers();
        }
      },
      // Compaction follows a save, so a full log is answered by saving now.
      onLogFull: () => { isDirtyRef.current = true; void saveNowRef.current(); },
      // Once per reason: a refusal can come back for every update in flight.
      onRefused: (reason) => {
        if (refusalsShown.has(reason)) return;
        refusalsShown.add(reason);
        toast.warning(reason);
      },
    });
    relayRef.current = client;
    const known = peersRef.current;
    const heartbeat = setInterval(() => {
      announceRef.current();
      publishPeers();
    }, PRESENCE_INTERVAL);

    return () => {
      clearInterval(heartbeat);
      announceRef.current(true);
      client.close();
      relayRef.current = null;
      known.clear();
      setPeers([]);
      setLiveStatus('off');
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [loading, error, listId, ydoc]);

  // ── Autosave ────────────────────────────────────────────────────────────
  const saveInProgress = useRef(false);
  const saveDepsRef = useRef({ awaitDek, versionGuard, toast, userId: currentUser?.id, title });
  saveDepsRef.current = { awaitDek, versionGuard, toast, userId: currentUser?.id, title };

  const saveNow = useCallback((): Promise<void> | void => {
    if (!listId || !isDirtyRef.current || !loadedRef.current || !canEditRef.current) return;
    if (saveInProgress.current) return;
    isDirtyRef.current = false;
    saveInProgress.current = true;
    saveStateRef.current.set('saving');
    const { awaitDek: resolveDek, versionGuard: guard, toast: notify, userId, title: name } = saveDepsRef.current;
    // Every update up to `seq` is in this replica, so the body holds them all.
    const seq = Math.max(relayRef.current?.seq ?? 0, snapshotSeqRef.current);
    const body = serializeLive(ydoc, seq);

    return resolveDek()
      .then((dek) => {
        if (!dek) throw new Error('no-dek');
        return listsApi.saveEncryptedContent(listId, body, dek, guard.check());
      })
      .then((meta) => {
        saveStateRef.current.set(isDirtyRef.current ? 'unsaved' : 'saved');
        guard.observe(meta.contentVersion);
        snapshotSeqRef.current = seq;
        relayRef.current?.compact(seq);
        if (userId) indexOnSave(userId, { id: listId, type: 'list', title: name, content: extractListText(body) });
        eventsRef.current.onSaved?.(docRef.current, !!meta.coverThumbnailUrl);
      })
      .catch(async (err) => {
        // Not saved: it is still dirty, so the next edit (or the unmount flush) tries again.
        isDirtyRef.current = true;
        if ((err instanceof Error && err.message === 'no-dek') || isMissingEncryptionKey(err)) {
          saveStateRef.current.set('error');
          notify.warning(ENCRYPTION_WARNING_MESSAGE);
          return;
        }
        if (guard.handleError(err)) {
          // A list never overwrites: it merges. The guard's conflict would make the next save a
          // forced one, so it is dropped here, before the merge, and a save that follows a failed
          // merge is checked against the old version, conflicts again and merges again.
          guard.dismiss();
          // Someone else saved first. Merge their body in and save the union on the next pass;
          // nothing is lost either way, so the user is not asked.
          try {
            await mergeLatest();
            saveStateRef.current.set('unsaved');
            setTimeout(() => { void saveNowRef.current(); }, SAVE_RETRY_DELAY);
            return;
          } catch {
            // Fall through to the ordinary failure.
          }
        }
        saveStateRef.current.set('error');
        notify.error('Could not save the list. Your changes are kept here and will be retried.');
      })
      .finally(() => { saveInProgress.current = false; });
  }, [listId, ydoc, mergeLatest]);
  const saveNowRef = useRef(saveNow);
  saveNowRef.current = saveNow;

  useEffect(() => {
    if (loading || !listId || !isDirtyRef.current) return;
    saveStateRef.current.set('unsaved');
    let timer: ReturnType<typeof setTimeout>;
    const attempt = () => {
      if (saveInProgress.current) {
        timer = setTimeout(attempt, SAVE_RETRY_DELAY);
        return;
      }
      void saveNow();
    };
    timer = setTimeout(attempt, AUTOSAVE_DELAY);
    return () => clearTimeout(timer);
  }, [doc, loading, listId, saveNow]);

  // Flush on leaving: the last edits before a navigation should not wait for a timer
  // that is about to be cleared.
  useEffect(() => () => { void saveNow(); }, [saveNow]);

  // ── Rename ──────────────────────────────────────────────────────────────
  const rename = useCallback(async (next: string) => {
    const name = next.trim();
    if (!listId || !name) return;
    const previous = saveDepsRef.current.title;
    setTitleState(name);
    try {
      await listsApi.renameList(listId, name);
    } catch {
      setTitleState(previous);
      toast.error('Could not rename the list.');
    }
  }, [listId, toast]);

  return {
    loading,
    error,
    title,
    rename,
    doc,
    apply,
    undo,
    redo,
    canUndo,
    canRedo,
    saveState: saveStateRef.current,
    liveStatus,
    peers,
    setFocus,
    canEdit,
  };
}
