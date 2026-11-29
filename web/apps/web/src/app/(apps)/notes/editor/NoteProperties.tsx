'use client';

/**
 * A note's front matter as editable fields (issue #257) — Obsidian's Properties,
 * in the place the raw YAML used to show up as a divider and a paragraph.
 *
 * Every edit goes through `noteFrontMatter.ts`, which rewrites only the property
 * edited: the rest of the block stays byte for byte, so a note shared with
 * Obsidian or the iOS app is not reformatted by being touched here. What this
 * cannot show as a field (a nested mapping, YAML it cannot read) is still there,
 * and **Edit as YAML** edits the block as text.
 */

import React, { useState } from 'react';
import { ChevronDown, ChevronRight, Plus, X, Code2 } from 'lucide-react';
import {
  readProperties,
  setProperty,
  deleteProperty,
  canAddKey,
  isReadable,
  type FrontMatter,
  type NoteProperty,
  type PropertyInput,
  type PropertyKind,
} from '@/lib/noteFrontMatter';
import styles from './NoteProperties.module.css';

export interface NotePropertiesProps {
  frontMatter: FrontMatter | null;
  /** The front matter after an edit; null removes the block. */
  onChange: (next: FrontMatter | null) => void;
  readOnly?: boolean;
  /** Open on the add row, as when the user has just pressed Add properties. */
  initiallyAdding?: boolean;
}

/** What a known key is edited as, whatever it currently holds. */
const KNOWN_KIND: Record<string, PropertyKind> = {
  title: 'text',
  tags: 'list',
  aliases: 'list',
  created: 'date',
  updated: 'date',
};

const NEW_KINDS: { kind: PropertyKind; label: string }[] = [
  { kind: 'text', label: 'Text' },
  { kind: 'list', label: 'List' },
  { kind: 'number', label: 'Number' },
  { kind: 'checkbox', label: 'Checkbox' },
  { kind: 'date', label: 'Date' },
];

function emptyInput(kind: PropertyKind): PropertyInput {
  switch (kind) {
    case 'list': return { kind: 'list', value: [] };
    case 'number': return { kind: 'number', value: 0 };
    case 'checkbox': return { kind: 'checkbox', value: false };
    case 'date': return { kind: 'date', value: new Date().toISOString().slice(0, 10) };
    default: return { kind: 'text', value: '' };
  }
}

/** An ISO timestamp as the `datetime-local` input wants it, in local time. */
function toLocalInput(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export function NoteProperties({ frontMatter, onChange, readOnly = false, initiallyAdding = false }: NotePropertiesProps) {
  const [open, setOpen] = useState(true);
  const [asYaml, setAsYaml] = useState(false);
  const [draftYaml, setDraftYaml] = useState('');
  const [adding, setAdding] = useState(initiallyAdding);
  const [newKey, setNewKey] = useState('');
  const [newKind, setNewKind] = useState<PropertyKind>('text');

  if (!frontMatter) {
    if (readOnly) return null;
    return (
      <button
        type="button"
        className={styles.addProperties}
        onClick={() => { onChange({ yaml: '', close: '---' }); setAdding(true); }}
      >
        <Plus size={13} aria-hidden="true" /> Add properties
      </button>
    );
  }

  const yaml = frontMatter.yaml;
  const readable = isReadable(yaml);
  const properties = readable ? readProperties(yaml) : [];
  const write = (next: string | null) => { if (next !== null) onChange({ ...frontMatter, yaml: next }); };
  const set = (key: string, input: PropertyInput) => write(setProperty(yaml, key, input));

  const openYaml = () => { setDraftYaml(yaml); setAsYaml(true); };
  const commitYaml = () => { onChange({ ...frontMatter, yaml: draftYaml.replace(/\s+$/, '') }); setAsYaml(false); };

  const addProperty = () => {
    const key = newKey.trim();
    if (!canAddKey(yaml, key)) return;
    set(key, emptyInput(KNOWN_KIND[key] ?? newKind));
    setNewKey('');
    setNewKind('text');
    setAdding(false);
  };

  return (
    <section className={styles.panel} aria-label="Properties">
      <div className={styles.header}>
        <button type="button" className={styles.toggle} onClick={() => setOpen(v => !v)} aria-expanded={open}>
          {open ? <ChevronDown size={14} aria-hidden="true" /> : <ChevronRight size={14} aria-hidden="true" />}
          Properties
        </button>
        {open && !readOnly && !asYaml && (
          <button type="button" className={styles.headerAction} onClick={openYaml} title="Edit the front matter as YAML">
            <Code2 size={13} aria-hidden="true" /> Edit as YAML
          </button>
        )}
      </div>

      {open && asYaml && (
        <div className={styles.yamlEditor}>
          <textarea
            className={styles.yamlInput}
            value={draftYaml}
            onChange={e => setDraftYaml(e.target.value)}
            spellCheck={false}
            aria-label="Front matter YAML"
            rows={Math.max(3, draftYaml.split('\n').length + 1)}
            autoFocus
          />
          {!isReadable(draftYaml) && (
            <p className={styles.warning} role="status">This YAML can&rsquo;t be read as properties. It will be kept as written.</p>
          )}
          <div className={styles.yamlActions}>
            <button type="button" className={styles.secondary} onClick={() => setAsYaml(false)}>Cancel</button>
            <button type="button" className={styles.primary} onClick={commitYaml}>Done</button>
          </div>
        </div>
      )}

      {open && !asYaml && (
        <>
          {!readable && (
            <p className={styles.warning} role="status">
              This note&rsquo;s front matter can&rsquo;t be read as properties. It is kept exactly as written
              {readOnly ? '.' : <> — <button type="button" className={styles.link} onClick={openYaml}>edit it as YAML</button>.</>}
            </p>
          )}
          <dl className={styles.list}>
            {properties.map(p => (
              <PropertyRow
                key={p.key}
                property={p}
                readOnly={readOnly}
                onSet={input => set(p.key, input)}
                onDelete={() => write(deleteProperty(yaml, p.key))}
                onEditYaml={openYaml}
              />
            ))}
          </dl>
          {!readOnly && readable && (adding ? (
            <div className={styles.addRow}>
              <input
                className={styles.keyInput}
                value={newKey}
                onChange={e => setNewKey(e.target.value)}
                onKeyDown={e => {
                  if (e.key === 'Enter') addProperty();
                  if (e.key === 'Escape') setAdding(false);
                }}
                placeholder="Property name"
                aria-label="New property name"
                autoFocus
              />
              <select
                className={styles.kindSelect}
                value={KNOWN_KIND[newKey.trim()] ?? newKind}
                disabled={!!KNOWN_KIND[newKey.trim()]}
                onChange={e => setNewKind(e.target.value as PropertyKind)}
                aria-label="New property type"
              >
                {NEW_KINDS.map(k => <option key={k.kind} value={k.kind}>{k.label}</option>)}
              </select>
              <button type="button" className={styles.primary} onClick={addProperty} disabled={!canAddKey(yaml, newKey)}>Add</button>
              <button type="button" className={styles.secondary} onClick={() => setAdding(false)}>Cancel</button>
            </div>
          ) : (
            <button type="button" className={styles.addButton} onClick={() => setAdding(true)}>
              <Plus size={13} aria-hidden="true" /> Add property
            </button>
          ))}
        </>
      )}
    </section>
  );
}

function PropertyRow({
  property, readOnly, onSet, onDelete, onEditYaml,
}: {
  property: NoteProperty;
  readOnly: boolean;
  onSet: (input: PropertyInput) => void;
  onDelete: () => void;
  onEditYaml: () => void;
}) {
  const { key, kind, value } = property;
  const id = `note-prop-${key}`;
  // A known key is edited as what it means: tags given as one string still edit as a list.
  const as = KNOWN_KIND[key] === 'list' ? 'list' : kind;
  const listValue = Array.isArray(value) ? value
    : typeof value === 'string' && value.trim() ? value.split(key === 'tags' ? /[,\s]+/u : /,/u).map(v => v.trim()).filter(Boolean)
      : [];

  let field: React.ReactNode;
  switch (as) {
    case 'list':
      field = <ListField id={id} values={listValue} readOnly={readOnly} onChange={v => onSet({ kind: 'list', value: v })} />;
      break;
    case 'number':
      field = (
        <input
          id={id} type="number" className={styles.input} value={String(value ?? '')} readOnly={readOnly}
          onChange={e => { const n = Number(e.target.value); if (e.target.value !== '' && !Number.isNaN(n)) onSet({ kind: 'number', value: n }); }}
        />
      );
      break;
    case 'checkbox':
      field = (
        <input
          id={id} type="checkbox" className={styles.checkbox} checked={value === true} disabled={readOnly}
          onChange={e => onSet({ kind: 'checkbox', value: e.target.checked })}
        />
      );
      break;
    case 'date':
      field = (
        <input
          id={id} type="date" className={styles.input} value={typeof value === 'string' ? value : ''} readOnly={readOnly}
          onChange={e => e.target.value && onSet({ kind: 'date', value: e.target.value })}
        />
      );
      break;
    case 'datetime':
      field = (
        <input
          id={id} type="datetime-local" className={styles.input} value={typeof value === 'string' ? toLocalInput(value) : ''}
          readOnly={readOnly}
          onChange={e => e.target.value && onSet({ kind: 'datetime', value: new Date(e.target.value).toISOString() })}
        />
      );
      break;
    case 'other':
      field = (
        <span className={styles.other}>
          Nested value{!readOnly && <> — <button type="button" className={styles.link} onClick={onEditYaml}>edit as YAML</button></>}
        </span>
      );
      break;
    default:
      field = (
        <input
          id={id} type="text" className={styles.input} value={typeof value === 'string' ? value : String(value ?? '')}
          readOnly={readOnly} placeholder="Empty"
          onChange={e => onSet({ kind: 'text', value: e.target.value })}
        />
      );
  }

  return (
    <div className={styles.row}>
      <dt className={styles.key}><label htmlFor={id}>{key}</label></dt>
      <dd className={styles.value}>{field}</dd>
      {!readOnly && (
        <button type="button" className={styles.remove} onClick={onDelete} aria-label={`Remove ${key}`} title={`Remove ${key}`}>
          <X size={13} aria-hidden="true" />
        </button>
      )}
    </div>
  );
}

/** A list as chips: Enter or a comma adds one, × or Backspace on an empty field removes one. */
function ListField({ id, values, readOnly, onChange }: { id: string; values: string[]; readOnly: boolean; onChange: (v: string[]) => void }) {
  const [draft, setDraft] = useState('');
  const commit = () => {
    const v = draft.trim();
    if (v && !values.some(x => x.toLowerCase() === v.toLowerCase())) onChange([...values, v]);
    setDraft('');
  };
  return (
    <div className={styles.chips}>
      {values.map(v => (
        <span key={v} className={styles.chip}>
          {v}
          {!readOnly && (
            <button type="button" className={styles.chipRemove} onClick={() => onChange(values.filter(x => x !== v))} aria-label={`Remove ${v}`}>
              <X size={11} aria-hidden="true" />
            </button>
          )}
        </span>
      ))}
      {!readOnly && (
        <input
          id={id}
          className={styles.chipInput}
          value={draft}
          onChange={e => setDraft(e.target.value.replace(/,$/, ''))}
          onKeyDown={e => {
            if (e.key === 'Enter' || e.key === ',') { e.preventDefault(); commit(); }
            if (e.key === 'Backspace' && draft === '' && values.length > 0) onChange(values.slice(0, -1));
          }}
          onBlur={commit}
          placeholder={values.length === 0 ? 'Add…' : ''}
        />
      )}
    </div>
  );
}
