'use client';

/**
 * A list's document: loading it, decrypting it, and saving it back encrypted.
 *
 * Kept apart from the editor's UI on purpose. Phase 3 of `agent_docs/lists-app.md`
 * puts live sync under this hook (an encrypted Yjs relay); the components above it
 * see the same `doc` / `apply` either way.
 *
 * The save loop is the drawing editor's, for the same reasons: `awaitDek` rather
 * than the ref (the key routinely resolves after the first edit), dependencies read
 * through a ref (so a re-render does not keep pushing the save back), a retry while
 * one is in flight, and a version guard so a list changed elsewhere is not
 * silently overwritten.
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import { useToast } from '@neutrino/ui';
import { useUser } from '@neutrino/auth';
import { driveReadBytes, isMissingEncryptionKey } from '@neutrino/api-drive';
import {
  listsApi,
  createList,
  parseList,
  serializeList,
  extractListText,
  LIST_FILENAME,
  type ListDocument,
} from '@neutrino/api-lists';
import { readStoredBody } from '@/lib/storedBody';
import { indexOnSave } from '@/lib/searchIndexUpdate';
import { useContentVersionGuard } from '@/hooks/useContentVersionGuard';
import { useEncryptedDocumentContent } from '@/hooks/useEncryptedDocumentContent';
import { ENCRYPTION_WARNING_MESSAGE } from '@/components/EncryptionWarningMessage';
import { createSaveStateStore } from '@/components/editorChrome/EditorTitle';

const AUTOSAVE_DELAY = 800;
const SAVE_RETRY_DELAY = 250;
/** Edits within this long of each other are one undo step — a word, not a letter. */
const HISTORY_DELAY = 500;
const HISTORY_LIMIT = 200;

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

export function useListDocument(listId: string | null) {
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
  const saveStateRef = useRef(createSaveStateStore());

  const docRef = useRef(doc);
  docRef.current = doc;
  const isDirtyRef = useRef(false);
  /** Set once a document is on screen; see the load effect. */
  const loadedRef = useRef(false);

  // ── History ─────────────────────────────────────────────────────────────
  const historyRef = useRef<ListDocument[]>([]);
  const historyIndexRef = useRef(-1);
  const historyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const pushHistory = useCallback((next: ListDocument) => {
    if (historyTimerRef.current) clearTimeout(historyTimerRef.current);
    historyTimerRef.current = setTimeout(() => {
      historyTimerRef.current = null;
      const trimmed = historyRef.current.slice(0, historyIndexRef.current + 1);
      trimmed.push(next);
      historyRef.current = trimmed.slice(Math.max(0, trimmed.length - HISTORY_LIMIT));
      historyIndexRef.current = historyRef.current.length - 1;
      setCanUndo(historyIndexRef.current > 0);
      setCanRedo(false);
    }, HISTORY_DELAY);
  }, []);

  /** The single entry point for changing the list. Takes a function of the latest document. */
  const apply = useCallback((change: (prev: ListDocument) => ListDocument) => {
    setDoc((prev) => {
      const next = change(prev);
      if (next === prev) return prev;
      isDirtyRef.current = true;
      pushHistory(next);
      return next;
    });
  }, [pushHistory]);

  const restore = useCallback((step: number) => {
    // A pending snapshot would land after the restore and re-push the state being undone.
    if (historyTimerRef.current) {
      clearTimeout(historyTimerRef.current);
      historyTimerRef.current = null;
      historyRef.current = [...historyRef.current.slice(0, historyIndexRef.current + 1), docRef.current];
      historyIndexRef.current = historyRef.current.length - 1;
    }
    const index = historyIndexRef.current + step;
    if (index < 0 || index >= historyRef.current.length) return;
    historyIndexRef.current = index;
    isDirtyRef.current = true;
    setDoc(historyRef.current[index]);
    setCanUndo(index > 0);
    setCanRedo(index < historyRef.current.length - 1);
  }, []);
  const undo = useCallback(() => restore(-1), [restore]);
  const redo = useCallback(() => restore(1), [restore]);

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

        const stored = raw ? parseList(raw) : null;
        if (raw && !stored) {
          setError('This file is not a list this version can open.');
          return;
        }
        // A new list is zero bytes; its first body is written now, encrypted, so it
        // is never left without content.
        const loaded = stored ?? createList();
        if (!stored || wasPlaintext) isDirtyRef.current = true;
        historyRef.current = [loaded];
        historyIndexRef.current = 0;
        loadedRef.current = true;
        setDoc(loaded);
      } catch {
        if (!cancelled) setError('Failed to load list');
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();

    return () => { cancelled = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [listId, dekResolved]);

  // ── Autosave ────────────────────────────────────────────────────────────
  const saveInProgress = useRef(false);
  const saveDepsRef = useRef({ awaitDek, versionGuard, toast, userId: currentUser?.id, title });
  saveDepsRef.current = { awaitDek, versionGuard, toast, userId: currentUser?.id, title };

  const saveNow = useCallback((): Promise<void> | void => {
    if (!listId || !isDirtyRef.current) return;
    if (saveInProgress.current) return;
    isDirtyRef.current = false;
    saveInProgress.current = true;
    saveStateRef.current.set('saving');
    const { awaitDek: resolveDek, versionGuard: guard, toast: notify, userId, title: name } = saveDepsRef.current;
    const body = serializeList(docRef.current);

    return resolveDek()
      .then((dek) => {
        if (!dek) throw new Error('no-dek');
        return listsApi.saveEncryptedContent(listId, body, dek, guard.check());
      })
      .then((meta) => {
        saveStateRef.current.set(isDirtyRef.current ? 'unsaved' : 'saved');
        guard.observe(meta.contentVersion);
        if (userId) indexOnSave(userId, { id: listId, type: 'list', title: name, content: extractListText(body) });
      })
      .catch((err) => {
        // Not saved: it is still dirty, so the next edit (or the unmount flush) tries again.
        isDirtyRef.current = true;
        saveStateRef.current.set('error');
        if ((err instanceof Error && err.message === 'no-dek') || isMissingEncryptionKey(err)) {
          notify.warning(ENCRYPTION_WARNING_MESSAGE);
          return;
        }
        if (guard.handleError(err)) {
          notify.warning(
            'This list changed elsewhere since you opened it. Reload to get the latest version, ' +
            'or keep editing to save your copy over it.',
          );
          return;
        }
        notify.error('Could not save the list. Your changes are kept here and will be retried.');
      })
      .finally(() => { saveInProgress.current = false; });
  }, [listId]);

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
  };
}
