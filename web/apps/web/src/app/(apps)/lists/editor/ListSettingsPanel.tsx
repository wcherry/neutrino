'use client';

import React from 'react';
import { ArrowDown, ArrowUp, Plus, Trash2 } from 'lucide-react';
import {
  LIST_COLORS,
  type BoardColumn,
  type CompletedPlacement,
  type ListDensity,
  type ListSettings,
  type ListType,
} from '@neutrino/api-lists';
import styles from './ListEditor.module.css';

const TYPE_OPTIONS: { value: ListType; label: string }[] = [
  { value: 'checklist', label: 'Checklist' },
  { value: 'numbered', label: 'Numbered' },
  { value: 'bulleted', label: 'Bulleted' },
  { value: 'board', label: 'Board' },
];

const DENSITY_OPTIONS: { value: ListDensity; label: string }[] = [
  { value: 'comfortable', label: 'Comfortable' },
  { value: 'compact', label: 'Compact' },
];

const COMPLETED_OPTIONS: { value: CompletedPlacement; label: string }[] = [
  { value: 'inline', label: 'In place' },
  { value: 'bottom', label: 'At the bottom' },
  { value: 'hidden', label: 'Hidden' },
];

const ICON_CHOICES = ['', '✅', '🛒', '📋', '🎯', '📚', '🏠', '💼', '✈️', '🎁', '🍳', '💡'];

interface ListSettingsPanelProps {
  settings: ListSettings;
  onChange: (patch: Partial<ListSettings>) => void;
  /** How many items sit in each column, so removing a non-empty one can say where they go. */
  columnCounts: Record<string, number>;
}

/** A row of mutually exclusive choices, as radio buttons styled as a segmented control. */
function Segmented<T extends string>({ label, value, options, onChange }: {
  label: string;
  value: T;
  options: { value: T; label: string }[];
  onChange: (value: T) => void;
}) {
  return (
    <fieldset className={styles.settingGroup}>
      <legend className={styles.fieldLabel}>{label}</legend>
      <div className={styles.segmented}>
        {options.map((o) => (
          <label key={o.value} className={[styles.segment, value === o.value ? styles.segmentActive : ''].filter(Boolean).join(' ')}>
            <input type="radio" name={label} value={o.value} checked={value === o.value} onChange={() => onChange(o.value)} />
            {o.label}
          </label>
        ))}
      </div>
    </fieldset>
  );
}

export function ListSettingsPanel({ settings, onChange, columnCounts }: ListSettingsPanelProps) {
  const setColumns = (columns: BoardColumn[]) => onChange({ columns });

  return (
    <div className={styles.settings} role="dialog" aria-label="List settings">
      <Segmented label="Type" value={settings.type} options={TYPE_OPTIONS} onChange={(type) => onChange({ type })} />

      <fieldset className={styles.settingGroup}>
        <legend className={styles.fieldLabel}>Color</legend>
        <div className={styles.swatches}>
          {LIST_COLORS.map((color) => (
            <label key={color} className={styles.swatch} data-color={color} title={color}>
              <input type="radio" name="list-color" value={color} checked={settings.color === color} onChange={() => onChange({ color })} />
              <span className={styles.swatchDot} aria-hidden="true" />
              <span className={styles.visuallyHidden}>{color}</span>
            </label>
          ))}
        </div>
      </fieldset>

      <fieldset className={styles.settingGroup}>
        <legend className={styles.fieldLabel}>Icon</legend>
        <div className={styles.icons}>
          {ICON_CHOICES.map((icon) => (
            <button
              key={icon || 'none'}
              type="button"
              className={[styles.iconChoice, (settings.icon ?? '') === icon ? styles.iconChoiceActive : ''].filter(Boolean).join(' ')}
              aria-pressed={(settings.icon ?? '') === icon}
              aria-label={icon ? `Icon ${icon}` : 'No icon'}
              onClick={() => onChange({ icon: icon || undefined })}
            >
              {icon || '∅'}
            </button>
          ))}
          <input
            className={styles.iconInput}
            aria-label="Custom icon"
            placeholder="Other"
            maxLength={8}
            value={settings.icon && !ICON_CHOICES.includes(settings.icon) ? settings.icon : ''}
            onChange={(e) => onChange({ icon: firstGrapheme(e.target.value) || undefined })}
          />
        </div>
      </fieldset>

      <Segmented label="Density" value={settings.density} options={DENSITY_OPTIONS} onChange={(density) => onChange({ density })} />

      {settings.type !== 'bulleted' && (
        <Segmented label="Completed items" value={settings.completed} options={COMPLETED_OPTIONS} onChange={(completed) => onChange({ completed })} />
      )}

      {settings.type === 'board' && (
        <fieldset className={styles.settingGroup}>
          <legend className={styles.fieldLabel}>Columns <span className={styles.muted}>— the last one is “done”</span></legend>
          <ol className={styles.columnEditor}>
            {settings.columns.map((column, i) => (
              <li key={column.id} className={styles.columnEditorRow}>
                <input
                  className={styles.textInput}
                  aria-label={`Column ${i + 1} name`}
                  value={column.name}
                  onChange={(e) => setColumns(settings.columns.map((c) => (c.id === column.id ? { ...c, name: e.target.value } : c)))}
                />
                <button type="button" className={styles.iconBtn} aria-label={`Move ${column.name} up`} disabled={i === 0}
                  onClick={() => setColumns(swap(settings.columns, i, i - 1))}><ArrowUp size={14} /></button>
                <button type="button" className={styles.iconBtn} aria-label={`Move ${column.name} down`} disabled={i === settings.columns.length - 1}
                  onClick={() => setColumns(swap(settings.columns, i, i + 1))}><ArrowDown size={14} /></button>
                <button
                  type="button"
                  className={styles.iconBtn}
                  aria-label={`Remove ${column.name}`}
                  disabled={settings.columns.length <= 1}
                  title={columnCounts[column.id] ? `Its ${columnCounts[column.id]} cards move to the first column` : undefined}
                  onClick={() => setColumns(settings.columns.filter((c) => c.id !== column.id))}
                >
                  <Trash2 size={14} />
                </button>
              </li>
            ))}
          </ol>
          <button
            type="button"
            className={styles.addRow}
            onClick={() => setColumns([...settings.columns, { id: crypto.randomUUID(), name: `Column ${settings.columns.length + 1}` }])}
          >
            <Plus size={14} /> Add column
          </button>
        </fieldset>
      )}
    </div>
  );
}

function swap<T>(arr: T[], a: number, b: number): T[] {
  const next = [...arr];
  [next[a], next[b]] = [next[b], next[a]];
  return next;
}

/** One emoji or character, however many code units it takes (flags, skin tones, ZWJ sequences). */
function firstGrapheme(text: string): string {
  const trimmed = text.trim();
  if (!trimmed) return '';
  const Segmenter = (Intl as unknown as { Segmenter?: new (l?: string, o?: { granularity: string }) => { segment: (s: string) => Iterable<{ segment: string }> } }).Segmenter;
  if (Segmenter) {
    for (const { segment } of new Segmenter(undefined, { granularity: 'grapheme' }).segment(trimmed)) return segment;
  }
  return Array.from(trimmed)[0] ?? '';
}
