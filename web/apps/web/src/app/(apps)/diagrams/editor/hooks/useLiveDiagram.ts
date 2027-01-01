'use client';

/**
 * A diagram's document, edited live with others. `agent_docs/diagrams-live-editing.md` is the design.
 *
 * Loading, saving and the relay are `useLiveFile`'s. What is here is the diagram: it lives in a
 * `LiveDiagram`, the components above see plain documents through `document`, and they change them
 * through `apply`.
 */

import { useCallback, useMemo, useRef, useState } from 'react';
import * as Y from 'yjs';
import { useToast } from '@neutrino/ui';
import {
  diagramsApi,
  DIAGRAM_CONTENT_FILENAME,
  type DiagramFormat,
  type DiagramMetaResponse,
  type DiagramResponse,
} from '@neutrino/api-diagrams';
import { useLiveFile } from '@/hooks/useLiveFile';
import type { ContentVersionGuard } from '@/hooks/useContentVersionGuard';
import type { UnreadableFile } from '@/lib/liveFile';
import type { DiagramDocument, Viewport } from '../../types';
import { LiveDiagram, LOCAL } from '../live/liveDiagram';
import {
  makeEmptyDocument,
  readDiagramFile,
  serializeDiagram,
  UnreadableDiagram,
  type DiagramFile,
} from '../live/diagramFile';
import type { SvgBackedDocument } from '../io/svgFormat';

/** Edits within this long of each other are one undo step: a drag, not each move of the mouse. */
const HISTORY_DELAY = 500;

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

function unreadableMessage({ reason }: UnreadableFile): string {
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
  const toast = useToast();
  const [document, setDocument] = useState<DiagramDocument>(makeEmptyDocument);
  const [history, setHistory] = useState({ canUndo: false, canRedo: false });
  const documentRef = useRef(document);
  const formatRef = useRef<DiagramFormat>('diagram');
  const openRef = useRef<{ live: LiveDiagram; undo: Y.UndoManager } | null>(null);
  const cursorRef = useRef<Pick<RemoteUser, 'cursor' | 'pageId'>>({ cursor: null, pageId: null });

  const show = (live: LiveDiagram) => {
    let content = live.read();
    // Two people can each delete the page the other kept.
    if (content.pages.length === 0) content = { ...content, pages: makeEmptyDocument().pages };
    documentRef.current = { ...content, viewport: documentRef.current.viewport };
    setDocument(documentRef.current);
  };

  const file = useLiveFile<DiagramResponse, DiagramFile, LiveDiagram, SavedDiagram & { contentVersion?: number }>(diagramId, {
    noun: 'diagram',
    unreadableMessage,
    read: (dek) => readDiagramFile(diagramId, dek),
    currentVersion: async () => (await diagramsApi.getDiagram(diagramId)).contentVersion,
    presence: () => cursorRef.current,
    onLoaded: (loaded) => {
      formatRef.current = loaded.meta.format;
      documentRef.current = { ...loaded.doc, viewport: loaded.doc.viewport ?? makeEmptyDocument().viewport };
      options.onLoaded({ meta: loaded.meta, document: loaded.doc });
    },
    open: (loaded) => {
      const live = new LiveDiagram();
      live.load(loaded.state);
      return live;
    },
    onOpen: (live) => {
      const undo = new Y.UndoManager([live.meta, live.pages], {
        trackedOrigins: new Set([LOCAL]),
        captureTimeout: HISTORY_DELAY,
      });
      openRef.current = { live, undo };
      const onStack = () => {
        if (openRef.current?.undo === undo) setHistory({ canUndo: undo.canUndo(), canRedo: undo.canRedo() });
      };
      for (const event of ['stack-item-added', 'stack-item-popped', 'stack-cleared'] as const) undo.on(event, onStack);
      onStack();
      show(live);
    },
    onChange: show,
    carry: (live, base, mine) => {
      const [before, after] = [base, mine].map((state) => {
        const copy = new LiveDiagram();
        copy.load(state);
        return copy.read();
      });
      live.write(after, before);
    },
    take: () => {
      const taken = documentRef.current;
      return async (dek, stamp, check) => {
        const format = formatRef.current;
        const content = await serializeDiagram(taken, format, options.activePageIndex(), stamp);
        // No title: renaming saves itself, and this window's could be older than somebody's rename.
        const meta = await diagramsApi.autosaveEncryptedContent(
          diagramId, content, DIAGRAM_CONTENT_FILENAME[format], dek, undefined, check,
        );
        return { meta, content, document: taken, contentVersion: meta.contentVersion };
      };
    },
    onSaved: options.onSaved,
  });
  const { mayEdit, presenceChanged } = file;

  const toldReadOnlyRef = useRef(false);
  const latestToast = useRef(toast);
  latestToast.current = toast;

  const apply = useCallback((change: (prev: DiagramDocument) => DiagramDocument) => {
    const open = openRef.current;
    if (!open) return;
    const prev = documentRef.current;
    const next = change(prev);
    if (next === prev) return;
    if (!mayEdit()) {
      if (!toldReadOnlyRef.current) latestToast.current.info('You can view this diagram but not edit it.');
      toldReadOnlyRef.current = true;
      return;
    }
    open.live.write(next, prev);
  }, [mayEdit]);

  const setViewport = useCallback((change: Partial<Viewport>) => {
    documentRef.current = { ...documentRef.current, viewport: { ...documentRef.current.viewport, ...change } };
    setDocument(documentRef.current);
  }, []);

  const undo = useCallback(() => { if (mayEdit()) openRef.current?.undo.undo(); }, [mayEdit]);
  const redo = useCallback(() => { if (mayEdit()) openRef.current?.undo.redo(); }, [mayEdit]);

  const sendCursor = useCallback((cursor: RemoteUser['cursor'], pageId: string | null) => {
    cursorRef.current = { cursor, pageId };
    presenceChanged();
  }, [presenceChanged]);

  const remoteUsers = useMemo(() => file.peers.map(({ clientId, name, color, state }): RemoteUser => {
    const cursor = state.cursor as RemoteUser['cursor'] | undefined;
    return {
      clientId, name, color,
      cursor: typeof cursor?.x === 'number' && typeof cursor?.y === 'number' ? cursor : null,
      pageId: typeof state.pageId === 'string' ? state.pageId : null,
    };
  }), [file.peers]);

  const status = useMemo((): DiagramStatus => {
    if (file.status.state !== 'error') return file.status;
    const { cause, message } = file.status;
    return cause instanceof UnreadableDiagram && cause.reason === 'foreign-svg'
      ? { state: 'foreign', svg: cause.svg ?? '' }
      : { state: 'error', message };
  }, [file.status]);
  const unreadable = file.status.state === 'error' && file.status.cause instanceof UnreadableDiagram
    ? file.status.cause.meta : null;
  const meta = file.meta ?? unreadable;

  const { canEdit, save, isSaving, guard } = file;
  return useMemo(() => ({
    status, meta, document, canEdit, apply, setViewport, undo, redo, ...history,
    save, isSaving, guard, remoteUsers, sendCursor,
  }), [status, meta, document, canEdit, apply, setViewport, undo, redo, history, save, isSaving, guard, remoteUsers, sendCursor]);
}
