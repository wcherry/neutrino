'use client';

/**
 * The checklist, numbered and bulleted layouts: one row per item, typed straight
 * into. Enter makes the next item, Backspace on an empty one removes it, and rows
 * drag by their handle to reorder. Everything else about an item is in its detail
 * panel, which a row opens.
 */

import React, { useEffect, useRef, useState } from 'react';
import { CalendarDays, ChevronRight, GripVertical, Plus, User } from 'lucide-react';
import {
  isCompleted,
  visibleItems,
  type ListDocument,
  type ListItem,
} from '@neutrino/api-lists';
import { resolvePerson, type ListPersonOption } from './useListPeople';
import { formatDue, localDueDay, todayKey } from './dates';
import styles from './ListEditor.module.css';

interface ListItemsProps {
  doc: ListDocument;
  people: ListPersonOption[];
  selectedId: string | null;
  /** Items someone else has open, and the name to show on them. */
  editingBy?: Record<string, string>;
  /** A viewer's list: rows are read, and opened for their details, but not changed. */
  readOnly?: boolean;
  /** The row whose name field should take focus (a just-created item). */
  focusId: string | null;
  onFocused: () => void;
  onRename: (id: string, name: string) => void;
  onToggle: (id: string, completed: boolean) => void;
  onAddAfter: (afterId: string | null) => void;
  onRemove: (id: string, focusPrevious: boolean) => void;
  onMove: (id: string, toIndex: number) => void;
  onOpen: (id: string) => void;
}

export function ListItems(props: ListItemsProps) {
  const { doc, onAddAfter } = props;
  const items = visibleItems(doc);
  const hiddenCount = doc.items.length - items.length;
  const [dragId, setDragId] = useState<string | null>(null);
  const [dropIndex, setDropIndex] = useState<number | null>(null);
  const ListTag = doc.settings.type === 'numbered' ? 'ol' : 'ul';

  function handleDrop(e: React.DragEvent) {
    e.preventDefault();
    if (dragId !== null && dropIndex !== null) {
      // `dropIndex` is a position among the visible rows; the move is in the whole list,
      // so it lands before the visible item that was there (or after the last one).
      const target = items[dropIndex];
      const from = doc.items.findIndex((i) => i.id === dragId);
      let to = target ? doc.items.findIndex((i) => i.id === target.id) : doc.items.length;
      if (from < to) to -= 1;
      props.onMove(dragId, to);
    }
    setDragId(null);
    setDropIndex(null);
  }

  return (
    <div className={styles.items} onDragOver={(e) => dragId && e.preventDefault()} onDrop={handleDrop}>
      {items.length === 0 ? (
        <p className={styles.empty}>
          {hiddenCount > 0 ? `All ${hiddenCount} items are completed and hidden.` : 'Nothing here yet.'}
        </p>
      ) : (
        <ListTag className={styles.rows} role="list">
          {items.map((item, index) => (
            <ItemRow
              key={item.id}
              {...props}
              item={item}
              index={index}
              dropBefore={dropIndex === index && dragId !== item.id}
              onDragStart={() => setDragId(item.id)}
              onDragEnd={() => { setDragId(null); setDropIndex(null); }}
              onDragOverRow={(after) => setDropIndex(after ? index + 1 : index)}
            />
          ))}
          {dropIndex === items.length && <li className={styles.dropMarker} aria-hidden="true" />}
        </ListTag>
      )}
      {!props.readOnly && (
        <button type="button" className={styles.addRow} onClick={() => onAddAfter(doc.items[doc.items.length - 1]?.id ?? null)}>
          <Plus size={16} /> Add item
        </button>
      )}
      {hiddenCount > 0 && items.length > 0 && (
        <p className={styles.muted}>{hiddenCount} completed {hiddenCount === 1 ? 'item' : 'items'} hidden</p>
      )}
    </div>
  );
}

interface ItemRowProps extends ListItemsProps {
  item: ListItem;
  index: number;
  dropBefore: boolean;
  onDragStart: () => void;
  onDragEnd: () => void;
  onDragOverRow: (after: boolean) => void;
}

function ItemRow({
  doc, item, index, people, selectedId, editingBy, readOnly, focusId, onFocused, dropBefore,
  onRename, onToggle, onAddAfter, onRemove, onOpen, onDragStart, onDragEnd, onDragOverRow,
}: ItemRowProps) {
  const inputRef = useRef<HTMLInputElement>(null);
  const { type } = doc.settings;
  const completed = isCompleted(item);
  const owner = resolvePerson(item.owner, people);
  const overdue = !!item.due && !completed && localDueDay(item.due) < todayKey();

  useEffect(() => {
    if (focusId === item.id) {
      inputRef.current?.focus();
      onFocused();
    }
  }, [focusId, item.id, onFocused]);

  return (
    <li
      className={[
        styles.row,
        completed && type !== 'bulleted' ? styles.rowDone : '',
        selectedId === item.id ? styles.rowSelected : '',
        dropBefore ? styles.rowDropBefore : '',
        editingBy?.[item.id] ? styles.peerHere : '',
      ].filter(Boolean).join(' ')}
      data-peer={editingBy?.[item.id]}
      onDragOver={(e) => {
        const rect = e.currentTarget.getBoundingClientRect();
        onDragOverRow(e.clientY > rect.top + rect.height / 2);
      }}
    >
      <span
        className={styles.handle}
        draggable={!readOnly}
        onDragStart={(e) => { e.dataTransfer.effectAllowed = 'move'; e.dataTransfer.setData('text/plain', item.id); onDragStart(); }}
        onDragEnd={onDragEnd}
        aria-hidden="true"
        title="Drag to reorder"
      >
        <GripVertical size={14} />
      </span>

      <span className={styles.marker}>
        {type === 'checklist' ? (
          <input
            type="checkbox"
            className={styles.check}
            checked={completed}
            disabled={readOnly}
            aria-label={completed ? `Mark “${item.name || 'item'}” not done` : `Mark “${item.name || 'item'}” done`}
            onChange={(e) => onToggle(item.id, e.target.checked)}
          />
        ) : type === 'numbered' ? (
          <span className={styles.number}>{index + 1}.</span>
        ) : (
          <span className={styles.bullet} aria-hidden="true">•</span>
        )}
      </span>

      <input
        ref={inputRef}
        className={styles.rowInput}
        value={item.name}
        placeholder="New item"
        aria-label="Item name"
        readOnly={readOnly}
        onChange={(e) => onRename(item.id, e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
            e.preventDefault();
            onOpen(item.id);
          } else if (readOnly) {
            // Nothing else a key does here is allowed: it would add or remove an item.
          } else if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
            e.preventDefault();
            onAddAfter(item.id);
          } else if (e.key === 'Backspace' && item.name === '') {
            e.preventDefault();
            onRemove(item.id, true);
          }
        }}
      />

      <span className={styles.meta}>
        {item.description && <span className={styles.metaDot} title="Has a description" aria-label="Has a description">¶</span>}
        {item.due && (
          <span className={[styles.chip, overdue ? styles.chipOverdue : ''].filter(Boolean).join(' ')} title={overdue ? 'Overdue' : 'Due'}>
            <CalendarDays size={12} /> {formatDue(item.due)}
          </span>
        )}
        {owner && (
          <span className={styles.chip} title={`Owner: ${owner}`}>
            <User size={12} /> {owner}
          </span>
        )}
      </span>

      <button type="button" className={styles.openBtn} aria-label={`Details for ${item.name || 'item'}`} onClick={() => onOpen(item.id)}>
        <ChevronRight size={16} />
      </button>
    </li>
  );
}
