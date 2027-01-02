'use client';

/**
 * A presentation's stored, live file. `agent_docs/live-slides.md` is the design.
 *
 * Loading, saving and the relay are `useLiveFile`'s. What is here is the deck: it lives in a
 * `LiveDeck`, the editor sees plain presentations through `presentation`, and changes them through
 * `apply`.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { UndoManager } from 'yjs';
import { useQueryClient } from '@tanstack/react-query';
import { useToast } from '@neutrino/ui';
import { useUser } from '@neutrino/auth';
import { driveAutosaveEncryptedBytes, extractSlideText, filesystemApi, storageApi, type FileItem } from '@/lib/api';
import { saveFile } from '@/lib/offlineFiles';
import { indexOnSave } from '@/lib/searchIndexUpdate';
import { isTemplateFile, stripOoxmlExtension, withOoxmlExtension } from '@/lib/officeFormats';
import { useLiveFile } from '@/hooks/useLiveFile';
import { useDocumentPreview } from '@/hooks/useDocumentPreview';
import type { ContentVersionGuard } from '@/hooks/useContentVersionGuard';
import type { UnreadableFile } from '@/lib/liveFile';
import type { SaveState } from '@/components/editorChrome/EditorTitle';
import { LiveDeck } from '../live/liveDeck';
import { packDeck, readDeckFile, type DeckFile, type DeckMeta } from '../live/deckFile';
import { makeDefaultPresentation } from '../slideEditorConstants';
import type { SlidePresentation } from '../slideEditorTypes';

/** How long after the last keystroke a new title is saved. */
const TITLE_DELAY = 2_000;

export interface SlideRemoteUser {
  clientId: string;
  name: string;
  color: string;
  /** The slide they are on. */
  slideId: string | null;
}

export type DeckStatus = { state: 'loading' } | { state: 'ready' } | { state: 'error'; message: string };

function unreadableMessage({ reason }: UnreadableFile): string {
  if (reason === 'locked') return 'Unlock your encryption key to open this presentation.';
  if (reason === 'undecryptable') return 'This presentation could not be decrypted. Unlock your encryption key and reload.';
  return 'This file is not a presentation this version can open.';
}

/**
 * What slide one looks like, as far as Drive's preview is concerned: the slide itself, plus the theme
 * and master it inherits its look from. Equal whenever the first slide would draw the same, so editing
 * slide nine redraws nothing.
 */
const firstSlideSignature = (deck: SlidePresentation) =>
  JSON.stringify([deck.slides[0] ?? null, deck.theme, deck.master ?? null]);

export interface LiveDeckHandle {
  status: DeckStatus;
  meta: DeckMeta | null;
  presentation: SlidePresentation;
  /** `presentation` for code that runs between renders. */
  presentationRef: { readonly current: SlidePresentation };
  canEdit: boolean;
  /**
   * The single entry point for changing the deck. Takes a function of the latest one. `quietly`: not
   * something the user did, so there is nobody to tell when it isn't allowed.
   */
  apply: (change: (prev: SlidePresentation) => SlidePresentation, quietly?: boolean) => void;
  /** Take back, or do again, this window's own last change. Returns the slide it was made from. */
  undo: () => string | null;
  redo: () => string | null;
  canUndo: boolean;
  canRedo: boolean;
  title: string;
  setTitle: (title: string) => void;
  /** Save a changed title now. */
  saveTitle: () => void;
  isTemplate: boolean;
  /** Save what is not saved yet. Never rejects; `guard.inConflict()` says if it needs an answer. */
  save: () => Promise<void>;
  hasUnsaved: () => boolean;
  saveState: SaveState;
  guard: ContentVersionGuard;
  remoteUsers: SlideRemoteUser[];
  /** This window went to another slide. */
  showsSlide: (slideId: string | null) => void;
}

/** One hook per open presentation: mount it afresh (`key`) for another id. */
export function useLiveDeck(slideId: string, renderPreview: () => Promise<Blob | null>): LiveDeckHandle {
  const toast = useToast();
  const queryClient = useQueryClient();
  const userId = useUser()?.id;
  const [presentation, setPresentation] = useState<SlidePresentation>(makeDefaultPresentation);
  const presentationRef = useRef(presentation);
  const deckRef = useRef<LiveDeck | null>(null);
  const onSlideRef = useRef<string | null>(null);
  const undoRef = useRef<UndoManager | null>(null);
  const [history, setHistory] = useState({ canUndo: false, canRedo: false });
  /** The file's name, with its extension. */
  const nameRef = useRef('');
  const [title, showTitle] = useState('');
  const titleRef = useRef('');
  const titleTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [isTemplate, setIsTemplate] = useState(false);
  const isTemplateRef = useRef(false);
  const preview = useDocumentPreview(slideId, { render: renderPreview });

  const show = (deck: LiveDeck) => {
    let next = deck.read();
    // Two people can each delete the slide the other kept.
    if (next.slides.length === 0) next = { ...next, slides: makeDefaultPresentation().slides };
    presentationRef.current = next;
    setPresentation(next);
  };

  const announceToSearch = (deck: SlidePresentation) => indexOnSave(userId, {
    id: slideId,
    type: 'slide',
    title: titleRef.current,
    content: extractSlideText(JSON.stringify(deck)),
  });

  const live = useLiveFile<DeckMeta, DeckFile, LiveDeck, FileItem & { deck: SlidePresentation }>(slideId, {
    noun: 'presentation',
    unreadableMessage,
    read: (dek, source) => readDeckFile(slideId, dek, source),
    currentVersion: async () => (await storageApi.getFileInfo(slideId)).contentVersion,
    open: (file) => {
      const deck = new LiveDeck();
      deck.load(file.state);
      return deck;
    },
    onOpen: (deck, file) => {
      const isFirst = !deckRef.current;
      deckRef.current = deck;
      const steps = deck.history();
      undoRef.current = steps;
      const onSteps = () => {
        if (undoRef.current === steps) setHistory({ canUndo: steps.canUndo(), canRedo: steps.canRedo() });
      };
      steps.on('stack-item-added', ({ stackItem }) => { stackItem.meta.set('slide', onSlideRef.current); });
      for (const event of ['stack-item-added', 'stack-item-popped', 'stack-cleared'] as const) steps.on(event, onSteps);
      onSteps();
      show(deck);
      if (isFirst && !file.isNew) preview.loaded(firstSlideSignature(presentationRef.current), !!file.meta.coverThumbnailUrl);
    },
    onChange: show,
    carry: (deck, base, mine) => {
      const [before, after] = [base, mine].map((state) => {
        const copy = new LiveDeck();
        copy.load(state);
        return copy.read();
      });
      deck.write(after, before);
    },
    take: () => {
      const deck = presentationRef.current;
      const name = nameRef.current;
      const kind = isTemplateRef.current ? 'template' : 'document';
      return async (dek, stamp, check) => {
        const bytes = await packDeck(deck, kind, stamp);
        const saved = await saveFile(
          { fileId: slideId, userId, name, dek, check },
          (onSealed) => driveAutosaveEncryptedBytes(slideId, bytes, name, dek, check, { onSealed }),
        );
        return { ...saved, deck };
      };
    },
    onSaved: ({ deck, coverThumbnailUrl }) => {
      queryClient.invalidateQueries({ queryKey: ['slides'] });
      preview.saved(firstSlideSignature(deck), !!coverThumbnailUrl);
      announceToSearch(deck);
    },
    presence: () => ({ slideId: onSlideRef.current }),
  });
  const { meta, mayEdit, presenceChanged } = live;

  const latest = useRef({ toast, announceToSearch });
  latest.current = { toast, announceToSearch };

  // ── Title ─────────────────────────────────────────────────────────────────
  useEffect(() => {
    if (!meta) return;
    nameRef.current = meta.name;
    isTemplateRef.current = isTemplateFile(meta.mimeType ?? '', meta.name);
    setIsTemplate(isTemplateRef.current);
    // Not over one being typed.
    if (titleTimerRef.current) return;
    titleRef.current = stripOoxmlExtension(meta.name);
    showTitle(titleRef.current);
  }, [meta]);

  const saveTitle = useCallback(() => {
    if (titleTimerRef.current) clearTimeout(titleTimerRef.current);
    titleTimerRef.current = null;
    const typed = titleRef.current.trim();
    if (!typed || !nameRef.current || !mayEdit()) return;
    // The extension goes back on: the title is what the user typed, and the file still has to land on
    // disk as a deck PowerPoint opens.
    const name = withOoxmlExtension(typed, 'slides', { template: isTemplateRef.current });
    if (name === nameRef.current) return;
    const before = nameRef.current;
    nameRef.current = name;
    filesystemApi.updateFile(slideId, { name }).then(() => {
      queryClient.invalidateQueries({ queryKey: ['slides'] });
      latest.current.announceToSearch(presentationRef.current);
    }, () => {
      if (nameRef.current === name) nameRef.current = before;
      latest.current.toast.error('Could not rename the presentation.');
    });
  }, [mayEdit, queryClient, slideId]);

  const setTitle = useCallback((next: string) => {
    titleRef.current = next;
    showTitle(next);
    if (titleTimerRef.current) clearTimeout(titleTimerRef.current);
    titleTimerRef.current = setTimeout(saveTitle, TITLE_DELAY);
  }, [saveTitle]);

  // Leaving inside that delay, by a link or by closing the window.
  useEffect(() => {
    const flush = () => { if (titleTimerRef.current) saveTitle(); };
    window.addEventListener('pagehide', flush);
    return () => {
      window.removeEventListener('pagehide', flush);
      flush();
    };
  }, [saveTitle]);

  // ── Editing ───────────────────────────────────────────────────────────────
  const toldReadOnlyRef = useRef(false);
  const apply = useCallback<LiveDeckHandle['apply']>((change, quietly = false) => {
    // None until the stored deck is in (issue #265): the one on screen is not this file's.
    const deck = deckRef.current;
    if (!deck) return;
    const prev = presentationRef.current;
    const next = change(prev);
    if (next === prev) return;
    if (!mayEdit()) {
      if (!quietly && !toldReadOnlyRef.current) {
        latest.current.toast.info('You can view this presentation but not edit it.');
        toldReadOnlyRef.current = true;
      }
      return;
    }
    // What the user didn't do is not for them to undo.
    deck.write(next, prev, quietly ? 'quiet' : undefined);
  }, [mayEdit]);

  const step = useCallback((way: 'undo' | 'redo'): string | null =>
    ((mayEdit() && undoRef.current?.[way]()?.meta.get('slide')) || null) as string | null, [mayEdit]);
  const undo = useCallback(() => step('undo'), [step]);
  const redo = useCallback(() => step('redo'), [step]);

  const showsSlide = useCallback((id: string | null) => {
    if (onSlideRef.current === id) return;
    onSlideRef.current = id;
    presenceChanged();
  }, [presenceChanged]);

  const remoteUsers = useMemo(() => live.peers.map(({ clientId, name, color, state }): SlideRemoteUser => ({
    clientId, name, color, slideId: typeof state.slideId === 'string' ? state.slideId : null,
  })), [live.peers]);

  return {
    status: live.status, meta, presentation, presentationRef, canEdit: live.canEdit, apply,
    undo, redo, ...history,
    title, setTitle, saveTitle, isTemplate,
    save: live.save, hasUnsaved: live.hasUnsaved, guard: live.guard,
    saveState: live.isOnDevice ? 'device' : live.isSaving ? 'saving' : live.isDirty ? 'unsaved' : 'saved',
    remoteUsers, showsSlide,
  };
}
