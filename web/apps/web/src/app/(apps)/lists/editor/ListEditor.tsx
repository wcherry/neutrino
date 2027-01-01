'use client';

/**
 * The Lists editor (`agent_docs/lists-app.md`). The document and its saving live in
 * `useListDocument`; this is the page around it: the header (icon, name, save
 * state, undo, settings, share), the properties, the items in the list's own
 * layout, and the detail panel for the selected item.
 */

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useSearchParams } from 'next/navigation';
import { ArrowLeft, Redo2, Settings2, Share2, Tags, Undo2 } from 'lucide-react';
import { Button, Popover, Spinner } from '@neutrino/ui';
import { useUser } from '@neutrino/auth';
import { useCommands } from '@neutrino/commands';
import type { FileItem } from '@neutrino/api-drive';
import {
  columnOf,
  createItem,
  insertItem,
  moveItem,
  moveToColumn,
  placeCard,
  removeItem,
  setCompleted,
  setFrontMatter,
  updateItem,
  updateSettings,
  visibleItems,
  type ListDocument,
  type ListPerson,
} from '@neutrino/api-lists';
import { useEditorExit } from '@/lib/editorReturn';
import { useFileTitle } from '@/lib/pageTitle';
import { useDocumentPreview } from '@/hooks/useDocumentPreview';
import { renderElementPreview } from '@/lib/documentPreview';
import { EditorSaveState } from '@/components/editorChrome/EditorTitle';
import { EditorShellActions } from '@/components/editorChrome/EditorShellActions';
import { ShareDialog } from '@/app/(apps)/drive/ShareDialog';
import { useListDocument } from './useListDocument';
import { useListPeople } from './useListPeople';
import { ListItems } from './ListItems';
import { ListBoard } from './ListBoard';
import { ItemDetail } from './ItemDetail';
import { ListSettingsPanel } from './ListSettingsPanel';
import { ListProperties } from './ListProperties';
import { PeerList } from './PeerList';
import styles from './ListEditor.module.css';

/** Drive's card for a list: a portrait card, as Notes has; a board is wider, so a landscape one. */
const PREVIEW_ASPECT = 1.3;
const BOARD_PREVIEW_ASPECT = 0.6;
/** Wide enough for a board's first few columns, without rasterising a whole wide screen. */
const PREVIEW_MAX_WIDTH = 960;
/** More items than the card shows; an edit further down redraws nothing. */
const PREVIEW_ITEMS = 30;

/** Equal whenever the top of the list would look the same; see `useDocumentPreview`. */
function listPreviewSignature(doc: ListDocument): string {
  const items = doc.settings.type === 'board' ? doc.items : visibleItems(doc);
  return JSON.stringify([doc.settings, doc.frontMatter, items.slice(0, PREVIEW_ITEMS)]);
}

export function ListEditor() {
  const listId = useSearchParams().get('id');
  const exitEditor = useEditorExit('/lists');
  const me = useUser();
  // Drive's picture of this list: the top of the list area, as it is drawn here.
  const mainRef = useRef<HTMLElement | null>(null);
  const preview = useDocumentPreview(listId, {
    render: async () => {
      const main = mainRef.current;
      if (!main?.clientWidth) return null;
      const board = main.dataset.board === 'true';
      const width = Math.min(main.clientWidth, PREVIEW_MAX_WIDTH);
      return renderElementPreview(main, {
        width,
        height: Math.round(width * (board ? BOARD_PREVIEW_ASPECT : PREVIEW_ASPECT)),
      });
    },
  });
  const {
    loading, error, title, rename, doc, apply, undo, redo, canUndo, canRedo, saveState, liveStatus, peers, setFocus, canEdit,
  } = useListDocument(listId, {
    onLoaded: (d, hasPreview) => preview.loaded(listPreviewSignature(d), hasPreview),
    onSaved: (d, hasPreview) => preview.saved(listPreviewSignature(d), hasPreview),
  });
  const people = useListPeople(listId);

  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [focusId, setFocusId] = useState<string | null>(null);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [shareOpen, setShareOpen] = useState(false);
  const [showProperties, setShowProperties] = useState(false);
  const [titleDraft, setTitleDraft] = useState<string | null>(null);
  useFileTitle(title);

  const by = useMemo<ListPerson | undefined>(
    () => (me ? { userId: me.id, name: me.name || me.email } : undefined),
    [me],
  );
  const selected = doc.items.find((i) => i.id === selectedId) ?? null;

  // Others see which item this person has open, and this person sees theirs.
  useEffect(() => { setFocus(selectedId); }, [selectedId, setFocus]);
  const editingBy = useMemo(() => {
    const out: Record<string, string> = {};
    for (const p of peers) if (p.focus && !out[p.focus]) out[p.focus] = p.name;
    return out;
  }, [peers]);
  const propertiesVisible = showProperties || Object.keys(doc.frontMatter).length > 0;

  // Undo/redo for the list's structure. The dispatcher leaves these keys alone in a text
  // field, where they undo the letters just typed — the field's own undo is the one meant there.
  useCommands({ 'lists.undo': () => undo(), 'lists.redo': () => redo() });

  // ── Item actions ────────────────────────────────────────────────────────
  const addAfter = useCallback((afterId: string | null) => {
    const item = createItem();
    apply((d) => insertItem(d, item, afterId));
    setFocusId(item.id);
  }, [apply]);

  const removeAndFocus = useCallback((id: string, focusPrevious: boolean) => {
    if (focusPrevious) {
      const items = visibleItems(doc);
      const at = items.findIndex((i) => i.id === id);
      const previous = items[at - 1] ?? items[at + 1];
      if (previous) setFocusId(previous.id);
    }
    if (selectedId === id) setSelectedId(null);
    apply((d) => removeItem(d, id));
  }, [apply, doc, selectedId]);

  const addToColumn = useCallback((columnId: string) => {
    const item = createItem({ column: columnId });
    apply((d) => {
      const withItem = insertItem(d, item);
      // A card added straight to the done column is done.
      return columnId === d.settings.columns[d.settings.columns.length - 1]?.id && d.settings.columns.length > 1
        ? setCompleted(withItem, item.id, true, by)
        : withItem;
    });
    setSelectedId(item.id);
  }, [apply, by]);

  const columnCounts = useMemo(() => {
    const counts: Record<string, number> = {};
    for (const item of doc.items) {
      const c = columnOf(doc, item);
      if (c) counts[c] = (counts[c] ?? 0) + 1;
    }
    return counts;
  }, [doc]);

  const onFocused = useCallback(() => setFocusId(null), []);

  // ── States ──────────────────────────────────────────────────────────────
  if (loading) {
    return <div className={styles.center}><Spinner /></div>;
  }
  if (error) {
    return (
      <div className={styles.center}>
        <p>{error}</p>
        <Button variant="secondary" onClick={exitEditor}>Back to Lists</Button>
      </div>
    );
  }

  const { settings } = doc;
  const doneCount = doc.items.filter((i) => i.completedAt).length;

  return (
    <div className={styles.page} data-color={settings.color} data-density={settings.density}>
      <header className={styles.header}>
        <button type="button" className={styles.iconBtn} aria-label="Back to Lists" onClick={exitEditor}>
          <ArrowLeft size={18} />
        </button>
        {settings.icon && <span className={styles.titleIcon} aria-hidden="true">{settings.icon}</span>}
        <input
          className={styles.titleInput}
          aria-label="List name"
          readOnly={!canEdit}
          value={titleDraft ?? title}
          onChange={(e) => setTitleDraft(e.target.value)}
          onBlur={() => {
            if (titleDraft !== null && titleDraft.trim() && titleDraft.trim() !== title) void rename(titleDraft);
            setTitleDraft(null);
          }}
          onKeyDown={(e) => {
            if (e.key === 'Enter') (e.target as HTMLInputElement).blur();
            if (e.key === 'Escape') { setTitleDraft(null); (e.target as HTMLInputElement).blur(); }
          }}
        />
        {canEdit
          ? <EditorSaveState store={saveState} className={styles.saveState} />
          : <span className={styles.liveStatus}>View only</span>}
        <PeerList peers={peers} status={liveStatus} />
        <span className={styles.spacer} />
        {settings.type !== 'bulleted' && doc.items.length > 0 && (
          <span className={styles.progress} aria-label={`${doneCount} of ${doc.items.length} done`}>
            {doneCount}/{doc.items.length}
          </span>
        )}
        {canEdit && (
          <>
            <button type="button" className={styles.iconBtn} aria-label="Undo" disabled={!canUndo} onClick={undo}><Undo2 size={16} /></button>
            <button type="button" className={styles.iconBtn} aria-label="Redo" disabled={!canRedo} onClick={redo}><Redo2 size={16} /></button>
          </>
        )}
        <button
          type="button"
          className={styles.iconBtn}
          aria-label="Properties"
          aria-pressed={propertiesVisible}
          onClick={() => setShowProperties((v) => !v)}
        >
          <Tags size={16} />
        </button>
        {canEdit && (
        <Popover
          open={settingsOpen}
          onClose={() => setSettingsOpen(false)}
          placement="bottom-end"
          label="List settings"
          trigger={
            <button type="button" className={styles.iconBtn} data-tour="lists-settings" aria-label="List settings" aria-expanded={settingsOpen} onClick={() => setSettingsOpen((v) => !v)}>
              <Settings2 size={16} />
            </button>
          }
        >
          <ListSettingsPanel
            settings={settings}
            columnCounts={columnCounts}
            onChange={(patch) => apply((d) => updateSettings(d, patch))}
          />
        </Popover>
        )}
        <Button variant="secondary" size="sm" icon={<Share2 size={14} />} data-tour="lists-share" onClick={() => setShareOpen(true)}>Share</Button>
        <EditorShellActions />
      </header>

      <div className={styles.body}>
        <main
          ref={mainRef}
          className={[styles.main, settings.type === 'board' ? styles.mainBoard : ''].filter(Boolean).join(' ')}
          data-board={settings.type === 'board'}
          data-tour="lists-items"
        >
          {propertiesVisible && (
            <fieldset className={styles.readOnlyGroup} disabled={!canEdit}>
              <ListProperties frontMatter={doc.frontMatter} onChange={(fm) => apply((d) => setFrontMatter(d, fm))} />
            </fieldset>
          )}
          {settings.type === 'board' ? (
            <ListBoard
              doc={doc}
              people={people}
              selectedId={selectedId}
              editingBy={editingBy}
              readOnly={!canEdit}
              onOpen={setSelectedId}
              onAddToColumn={addToColumn}
              onDropCard={(id, columnId, beforeId) => apply((d) => placeCard(d, id, columnId, beforeId, by))}
            />
          ) : (
            <ListItems
              doc={doc}
              people={people}
              selectedId={selectedId}
              editingBy={editingBy}
              readOnly={!canEdit}
              focusId={focusId}
              onFocused={onFocused}
              onRename={(id, name) => apply((d) => updateItem(d, id, { name }))}
              onToggle={(id, completed) => apply((d) => setCompleted(d, id, completed, by))}
              onAddAfter={addAfter}
              onRemove={removeAndFocus}
              onMove={(id, to) => apply((d) => moveItem(d, id, to))}
              onOpen={setSelectedId}
            />
          )}
        </main>

        {selected && (
          <ItemDetail
            doc={doc}
            item={selected}
            people={people}
            readOnly={!canEdit}
            onChange={(patch) => apply((d) => updateItem(d, selected.id, patch))}
            onToggleComplete={(completed) => apply((d) => setCompleted(d, selected.id, completed, by))}
            onMoveToColumn={(columnId) => apply((d) => moveToColumn(d, selected.id, columnId, by))}
            onDelete={() => { apply((d) => removeItem(d, selected.id)); setSelectedId(null); }}
            onClose={() => setSelectedId(null)}
          />
        )}
      </div>

      {shareOpen && listId && (
        <ShareDialog
          resource={{ id: listId, name: title } as unknown as FileItem}
          resourceType="file"
          onClose={() => setShareOpen(false)}
        />
      )}
    </div>
  );
}
