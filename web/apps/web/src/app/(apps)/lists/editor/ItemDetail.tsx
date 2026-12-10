'use client';

import React from 'react';
import { Trash2, X } from 'lucide-react';
import { Button, Checkbox, Select, Textarea } from '@neutrino/ui';
import { formatDateTime } from '@neutrino/utils';
import { dueDay, isCompleted, type ListDocument, type ListItem, type ListPerson } from '@neutrino/api-lists';
import { localDueDay } from './dates';
import { PersonField } from './PersonField';
import { resolvePerson, type ListPersonOption } from './useListPeople';
import styles from './ListEditor.module.css';

interface ItemDetailProps {
  doc: ListDocument;
  item: ListItem;
  people: ListPersonOption[];
  /** Shown for reading: every field disabled, and no delete. */
  readOnly?: boolean;
  onChange: (patch: Partial<Omit<ListItem, 'id'>>) => void;
  onToggleComplete: (completed: boolean) => void;
  onMoveToColumn: (columnId: string) => void;
  onDelete: () => void;
  onClose: () => void;
}

/**
 * Every field of one item. The row shows the name and a summary; this is where the
 * long description, the due date and the people are edited. Completed-by is shown,
 * not edited — it is whoever checked the item off, set by the act of checking.
 */
export function ItemDetail({ doc, item, people, readOnly = false, onChange, onToggleComplete, onMoveToColumn, onDelete, onClose }: ItemDetailProps) {
  const completed = isCompleted(item);
  const showsCompletion = doc.settings.type !== 'bulleted';
  const hasTime = !!item.due && item.due.length > 10;

  return (
    <aside className={styles.detail} aria-label="Item details">
      <div className={styles.detailHeader}>
        <span className={styles.detailTitle}>Item</span>
        <button type="button" className={styles.iconBtn} aria-label="Close details" onClick={onClose}>
          <X size={16} />
        </button>
      </div>

      <fieldset className={`${styles.detailBody} ${styles.readOnlyGroup}`} disabled={readOnly}>
        <div className={styles.field}>
          <label className={styles.fieldLabel} htmlFor="list-item-name">Name</label>
          <input
            id="list-item-name"
            className={styles.textInput}
            value={item.name}
            placeholder="Item name"
            onChange={(e) => onChange({ name: e.target.value })}
          />
        </div>

        <Textarea
          label="Description"
          value={item.description ?? ''}
          placeholder="Add details…"
          rows={6}
          onChange={(e) => onChange({ description: e.target.value })}
        />

        <div className={styles.field}>
          <label className={styles.fieldLabel} htmlFor="list-item-due">Due</label>
          <div className={styles.dueRow}>
            <input
              id="list-item-due"
              type={hasTime ? 'datetime-local' : 'date'}
              className={styles.textInput}
              value={item.due ? (hasTime ? toLocalInput(item.due) : dueDay(item.due)) : ''}
              onChange={(e) => {
                const v = e.target.value;
                onChange({ due: v ? (hasTime ? new Date(v).toISOString() : v) : undefined });
              }}
            />
            {item.due && (
              <Checkbox
                label="Time"
                checked={hasTime}
                onChange={(e) => {
                  // The day the person sees, not the UTC one: 9pm on the 4th in New York is the 5th in UTC.
                  const day = localDueDay(item.due!);
                  onChange({ due: e.target.checked ? new Date(`${day}T09:00`).toISOString() : day });
                }}
              />
            )}
          </div>
        </div>

        <PersonField label="Owner" value={item.owner} people={people} onChange={(owner) => onChange({ owner })} />

        {doc.settings.type === 'board' && (
          <Select
            label="Column"
            value={item.column && doc.settings.columns.some((c) => c.id === item.column) ? item.column : doc.settings.columns[0]?.id}
            options={doc.settings.columns.map((c) => ({ value: c.id, label: c.name }))}
            onChange={(e) => onMoveToColumn(e.target.value)}
            fullWidth
          />
        )}

        {showsCompletion && (
          <div className={styles.field}>
            <Checkbox
              label="Completed"
              checked={completed}
              onChange={(e) => onToggleComplete(e.target.checked)}
            />
            {completed && (
              <p className={styles.muted}>
                {completedLine(item.completedBy, item.completedAt!, people)}
              </p>
            )}
          </div>
        )}
      </fieldset>

      {!readOnly && (
        <div className={styles.detailFooter}>
          <Button variant="danger" size="sm" icon={<Trash2 size={14} />} onClick={onDelete}>
            Delete item
          </Button>
        </div>
      )}
    </aside>
  );
}

function completedLine(by: ListPerson | undefined, at: string, people: ListPersonOption[]): string {
  const who = resolvePerson(by, people);
  const when = formatDateTime(at);
  return who ? `Completed by ${who}, ${when}` : `Completed ${when}`;
}

/** An RFC 3339 instant as the `datetime-local` input wants it: local wall-clock time, no zone. */
function toLocalInput(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}
