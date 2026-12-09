'use client';

/**
 * The board layout: one column per `settings.columns`, a card per item. Cards drag
 * between columns (and within one, to reorder). The last column is "done": landing
 * there completes the item and leaving it reopens it (`moveToColumn`), so a list
 * read as a checklist and read as a board agree on what is finished.
 *
 * Order within a column is the item's order in the whole list, so switching a board
 * back to a checklist keeps the order people arranged.
 */

import React, { useState } from 'react';
import { CalendarDays, Plus, User } from 'lucide-react';
import { columnOf, isCompleted, type ListDocument, type ListItem } from '@neutrino/api-lists';
import { resolvePerson, type ListPersonOption } from './useListPeople';
import { formatDue, localDueDay, todayKey } from './dates';
import styles from './ListEditor.module.css';

interface ListBoardProps {
  doc: ListDocument;
  people: ListPersonOption[];
  selectedId: string | null;
  /** Items someone else has open, and the name to show on them. */
  editingBy?: Record<string, string>;
  /** A viewer's board: cards open, but do not move and none are added. */
  readOnly?: boolean;
  onOpen: (id: string) => void;
  onAddToColumn: (columnId: string) => void;
  /** Move `id` into `columnId`, before the item `beforeId` (or to the column's end). */
  onDropCard: (id: string, columnId: string, beforeId: string | null) => void;
}

export function ListBoard({ doc, people, selectedId, editingBy, readOnly, onOpen, onAddToColumn, onDropCard }: ListBoardProps) {
  const [dragId, setDragId] = useState<string | null>(null);
  const [target, setTarget] = useState<{ column: string; beforeId: string | null } | null>(null);
  const hideDone = doc.settings.completed === 'hidden';
  const lastColumn = doc.settings.columns[doc.settings.columns.length - 1]?.id;

  const byColumn = new Map<string, ListItem[]>(doc.settings.columns.map((c) => [c.id, []]));
  for (const item of doc.items) {
    const col = columnOf(doc, item);
    if (col) byColumn.get(col)?.push(item);
  }

  function finishDrop(e: React.DragEvent) {
    e.preventDefault();
    if (dragId && target) onDropCard(dragId, target.column, target.beforeId);
    setDragId(null);
    setTarget(null);
  }

  return (
    <div className={styles.board} onDrop={finishDrop} onDragOver={(e) => dragId && e.preventDefault()}>
      {doc.settings.columns.map((column) => {
        const cards = (byColumn.get(column.id) ?? []).filter((i) => !(hideDone && column.id === lastColumn && isCompleted(i)));
        const hiddenDone = (byColumn.get(column.id)?.length ?? 0) - cards.length;
        return (
          <section
            key={column.id}
            className={[styles.column, target?.column === column.id ? styles.columnTarget : ''].filter(Boolean).join(' ')}
            aria-label={column.name}
            onDragOver={(e) => {
              if (!dragId) return;
              e.preventDefault();
              // Over the column's empty space: the card goes to the end.
              if (e.target === e.currentTarget) setTarget({ column: column.id, beforeId: null });
            }}
          >
            <header className={styles.columnHeader}>
              <span className={styles.columnName}>{column.name}</span>
              <span className={styles.columnCount}>{cards.length}</span>
            </header>
            <ul className={styles.cards} role="list">
              {cards.map((item) => {
                const owner = resolvePerson(item.owner, people);
                const overdue = !!item.due && !isCompleted(item) && localDueDay(item.due) < todayKey();
                const isTarget = target?.column === column.id && target.beforeId === item.id && dragId !== item.id;
                return (
                  <li
                    key={item.id}
                    className={[
                      styles.card,
                      isCompleted(item) ? styles.rowDone : '',
                      selectedId === item.id ? styles.cardSelected : '',
                      isTarget ? styles.cardDropBefore : '',
                      dragId === item.id ? styles.cardDragging : '',
                      editingBy?.[item.id] ? styles.peerHere : '',
                    ].filter(Boolean).join(' ')}
                    data-peer={editingBy?.[item.id]}
                    draggable={!readOnly}
                    tabIndex={0}
                    aria-label={item.name || 'Untitled item'}
                    onClick={() => onOpen(item.id)}
                    onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); onOpen(item.id); } }}
                    onDragStart={(e) => { e.dataTransfer.effectAllowed = 'move'; e.dataTransfer.setData('text/plain', item.id); setDragId(item.id); }}
                    onDragEnd={() => { setDragId(null); setTarget(null); }}
                    onDragOver={(e) => {
                      if (!dragId) return;
                      e.preventDefault();
                      e.stopPropagation();
                      const rect = e.currentTarget.getBoundingClientRect();
                      const after = e.clientY > rect.top + rect.height / 2;
                      const index = cards.indexOf(item);
                      setTarget({ column: column.id, beforeId: after ? (cards[index + 1]?.id ?? null) : item.id });
                    }}
                  >
                    <span className={styles.cardName}>{item.name || <span className={styles.muted}>Untitled item</span>}</span>
                    {item.description && <span className={styles.cardDescription}>{item.description}</span>}
                    {(item.due || owner) && (
                      <span className={styles.meta}>
                        {item.due && (
                          <span className={[styles.chip, overdue ? styles.chipOverdue : ''].filter(Boolean).join(' ')}>
                            <CalendarDays size={12} /> {formatDue(item.due)}
                          </span>
                        )}
                        {owner && <span className={styles.chip}><User size={12} /> {owner}</span>}
                      </span>
                    )}
                  </li>
                );
              })}
            </ul>
            {hiddenDone > 0 && <p className={styles.muted}>{hiddenDone} completed hidden</p>}
            {!readOnly && (
              <button type="button" className={styles.addRow} onClick={() => onAddToColumn(column.id)}>
                <Plus size={16} /> Add card
              </button>
            )}
          </section>
        );
      })}
    </div>
  );
}
