'use client';

/**
 * A person on an item — a Neutrino user picked from the list's people, or any name
 * typed in. One text box does both: suggestions narrow as you type, picking one
 * stores the user's id, and committing text that matches nobody stores the text.
 */

import React, { useId, useMemo, useState } from 'react';
import { X } from 'lucide-react';
import { Avatar } from '@neutrino/ui';
import type { ListPerson } from '@neutrino/api-lists';
import { resolvePerson, type ListPersonOption } from './useListPeople';
import styles from './ListEditor.module.css';

interface PersonFieldProps {
  label: string;
  value: ListPerson | undefined;
  people: ListPersonOption[];
  onChange: (next: ListPerson | undefined) => void;
  readOnly?: boolean;
}

export function PersonField({ label, value, people, onChange, readOnly }: PersonFieldProps) {
  const id = useId();
  const listId = `${id}-options`;
  const current = resolvePerson(value, people);
  const [draft, setDraft] = useState<string | null>(null);
  const [active, setActive] = useState(0);
  const text = draft ?? current;
  const open = draft !== null;

  const matches = useMemo(() => {
    const q = (draft ?? '').trim().toLowerCase();
    return people.filter((p) => !q || p.name.toLowerCase().includes(q) || p.email?.toLowerCase().includes(q)).slice(0, 8);
  }, [draft, people]);

  function commit(choice?: ListPersonOption) {
    if (choice) onChange({ userId: choice.userId, name: choice.name });
    else {
      const typed = (draft ?? '').trim();
      if (!typed) onChange(undefined);
      else if (typed !== current) {
        // Typed text that is exactly a known person's name is that person.
        const exact = people.find((p) => p.name.toLowerCase() === typed.toLowerCase());
        onChange(exact ? { userId: exact.userId, name: exact.name } : { name: typed });
      }
    }
    setDraft(null);
  }

  return (
    <div className={styles.field}>
      <label htmlFor={id} className={styles.fieldLabel}>{label}</label>
      <div className={styles.personBox}>
        {value && 'userId' in value && <Avatar name={current} size="xs" />}
        <input
          id={id}
          className={styles.personInput}
          value={text}
          placeholder="Anyone — pick or type a name"
          readOnly={readOnly}
          role="combobox"
          aria-expanded={open && matches.length > 0}
          aria-controls={listId}
          aria-autocomplete="list"
          aria-activedescendant={open && matches[active] ? `${listId}-${active}` : undefined}
          onFocus={() => { if (!readOnly) { setDraft(current); setActive(0); } }}
          onChange={(e) => { setDraft(e.target.value); setActive(0); }}
          onBlur={() => { if (draft !== null) commit(); }}
          onKeyDown={(e) => {
            if (e.key === 'ArrowDown') { e.preventDefault(); setActive((a) => Math.min(matches.length - 1, a + 1)); }
            else if (e.key === 'ArrowUp') { e.preventDefault(); setActive((a) => Math.max(0, a - 1)); }
            else if (e.key === 'Enter') {
              e.preventDefault();
              const q = (draft ?? '').trim().toLowerCase();
              // Enter picks the highlighted suggestion only when the text points at it.
              const hit = matches[active];
              commit(hit && q && (hit.name.toLowerCase().includes(q) || hit.email?.toLowerCase().includes(q)) ? hit : undefined);
              (e.target as HTMLInputElement).blur();
            } else if (e.key === 'Escape') { setDraft(null); (e.target as HTMLInputElement).blur(); }
          }}
        />
        {value && !readOnly && (
          <button type="button" className={styles.iconBtn} aria-label={`Clear ${label.toLowerCase()}`} onClick={() => onChange(undefined)}>
            <X size={14} />
          </button>
        )}
      </div>
      {open && matches.length > 0 && (
        <ul id={listId} role="listbox" className={styles.personOptions}>
          {matches.map((p, i) => (
            <li
              key={p.userId}
              id={`${listId}-${i}`}
              role="option"
              aria-selected={i === active}
              className={styles.personOption}
              // mousedown, not click: the input's blur would commit the typed text first.
              onMouseDown={(e) => { e.preventDefault(); commit(p); }}
              onMouseEnter={() => setActive(i)}
            >
              <Avatar name={p.name} size="xs" />
              <span>{p.name}</span>
              {p.email && p.email !== p.name && <span className={styles.muted}>{p.email}</span>}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
