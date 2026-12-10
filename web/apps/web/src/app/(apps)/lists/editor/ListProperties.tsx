'use client';

/**
 * A list's front matter as properties — the same idea as a note's (issue #257),
 * over the list's JSON rather than YAML text. `tags` and `aliases` are lists of
 * words; anything else is text, a number or a yes/no, edited as text and stored as
 * whatever it reads as.
 */

import React, { useState } from 'react';
import { Plus, X } from 'lucide-react';
import type { FrontMatterValue } from '@neutrino/api-lists';
import styles from './ListEditor.module.css';

const LIST_KEYS = new Set(['tags', 'aliases']);

interface ListPropertiesProps {
  frontMatter: Record<string, FrontMatterValue>;
  onChange: (next: Record<string, FrontMatterValue>) => void;
}

/** Text typed into a scalar property, stored as the type it reads as. */
function readScalar(text: string): string | number | boolean {
  const t = text.trim();
  if (t === 'true') return true;
  if (t === 'false') return false;
  if (t !== '' && /^-?\d+(\.\d+)?$/.test(t)) return Number(t);
  return text;
}

export function ListProperties({ frontMatter, onChange }: ListPropertiesProps) {
  const [newKey, setNewKey] = useState('');
  const entries = Object.entries(frontMatter);

  const set = (key: string, value: FrontMatterValue | undefined) => {
    const next = { ...frontMatter };
    if (value === undefined) delete next[key];
    else next[key] = value;
    onChange(next);
  };

  function addKey() {
    const key = newKey.trim();
    if (!key || key in frontMatter) return;
    set(key, LIST_KEYS.has(key) ? [] : '');
    setNewKey('');
  }

  return (
    <section className={styles.properties} aria-label="Properties">
      {entries.map(([key, value]) => (
        <div key={key} className={styles.propertyRow}>
          <span className={styles.propertyKey}>{key}</span>
          {Array.isArray(value) ? (
            <WordList words={value} label={key} onChange={(words) => set(key, words)} />
          ) : (
            <input
              className={styles.propertyInput}
              aria-label={key}
              value={String(value)}
              // Stored as typed, and read as a number or yes/no only once the field is left:
              // converting each keystroke turned "1." into 1, so "1.05" could not be typed.
              onChange={(e) => set(key, e.target.value)}
              onBlur={(e) => {
                const typed = readScalar(e.target.value);
                if (typed !== value) set(key, typed);
              }}
            />
          )}
          <button type="button" className={styles.iconBtn} aria-label={`Remove ${key}`} onClick={() => set(key, undefined)}>
            <X size={14} />
          </button>
        </div>
      ))}
      <div className={styles.propertyRow}>
        <input
          className={styles.propertyNewKey}
          aria-label="New property name"
          placeholder={entries.length ? 'Add property' : 'Add a property — try “tags”'}
          value={newKey}
          onChange={(e) => setNewKey(e.target.value)}
          onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); addKey(); } }}
        />
        {newKey.trim() && (
          <button type="button" className={styles.iconBtn} aria-label="Add property" onClick={addKey}>
            <Plus size={14} />
          </button>
        )}
      </div>
    </section>
  );
}

function WordList({ words, label, onChange }: { words: string[]; label: string; onChange: (words: string[]) => void }) {
  const [draft, setDraft] = useState('');
  const commit = () => {
    const word = draft.trim().replace(/^#/, '');
    if (word && !words.includes(word)) onChange([...words, word]);
    setDraft('');
  };
  return (
    <div className={styles.words}>
      {words.map((w) => (
        <span key={w} className={styles.word}>
          {w}
          <button type="button" aria-label={`Remove ${w} from ${label}`} onClick={() => onChange(words.filter((x) => x !== w))}>
            <X size={11} />
          </button>
        </span>
      ))}
      <input
        className={styles.wordInput}
        aria-label={`Add to ${label}`}
        placeholder="Add…"
        value={draft}
        onChange={(e) => setDraft(e.target.value)}
        onBlur={commit}
        onKeyDown={(e) => {
          if (e.key === 'Enter' || e.key === ',') { e.preventDefault(); commit(); }
          else if (e.key === 'Backspace' && !draft && words.length) onChange(words.slice(0, -1));
        }}
      />
    </div>
  );
}
