'use client';

/**
 * How access is asked for, area by area: shared by the form for an access token and `/connect`.
 */
import React, { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { ChevronDown, ChevronRight, Folder as FolderIcon } from 'lucide-react';
import { Spinner } from '@neutrino/ui';
import { filesystemApi } from '@neutrino/api-drive';
import type { Reach } from './accessTokenScopes';
import styles from './page.module.css';
import tokenStyles from './AccessTokensSection.module.css';

export function Area<T extends string>({
  label,
  value,
  options,
  onChange,
  children,
}: {
  label: string;
  value: T;
  options: Array<[T, string]>;
  onChange: (value: T) => void;
  children: React.ReactNode;
}) {
  return (
    <div className={tokenStyles.area}>
      <div className={tokenStyles.areaHead}>
        <span className={styles.settingName}>{label}</span>
        <div className={styles.segmented} role="radiogroup" aria-label={`${label} access`}>
          {options.map(([v, text]) => (
            <button
              key={v}
              type="button"
              role="radio"
              aria-checked={value === v}
              className={`${styles.segmentedBtn} ${value === v ? styles.segmentedBtnActive : ''}`}
              onClick={() => onChange(v)}
            >
              {text}
            </button>
          ))}
        </div>
      </div>
      {value !== 'none' && <div className={tokenStyles.areaBody}>{children}</div>}
    </div>
  );
}

/** Every calendar (or list), or the ones ticked. */
export function ReachPicker({
  what,
  reach,
  onChange,
  load,
  queryKey,
}: {
  what: string;
  reach: Reach;
  onChange: (reach: Reach) => void;
  load: () => Promise<Array<{ id: string; name: string }>>;
  queryKey: string;
}) {
  const { data: items = [], isLoading, isError } = useQuery({ queryKey: [queryKey], queryFn: load });
  const picked = reach === '*' ? null : new Set(reach);
  return (
    <div className={tokenStyles.picker}>
      <label className={tokenStyles.radio}>
        <input type="checkbox" checked={reach === '*'} onChange={(e) => onChange(e.target.checked ? '*' : [])} />
        All {what}, including ones made later
      </label>
      {picked &&
        (isLoading ? (
          <Spinner size="sm" />
        ) : isError ? (
          <p className={tokenStyles.error} role="alert">Could not load your {what}. Reload the page to try again.</p>
        ) : (
          items.map((item) => (
            <label key={item.id} className={`${tokenStyles.radio} ${tokenStyles.indent}`}>
              <input
                type="checkbox"
                checked={picked.has(item.id)}
                onChange={(e) => {
                  const next = new Set(picked);
                  if (e.target.checked) next.add(item.id);
                  else next.delete(item.id);
                  onChange([...next]);
                }}
              />
              {item.name}
            </label>
          ))
        ))}
    </div>
  );
}

/** The Drive's folders as a tree that opens a level at a time, with a box to tick on each. */
export function FolderPicker({
  rootId,
  selected,
  onChange,
}: {
  rootId: string;
  selected: string[];
  onChange: (folders: string[]) => void;
}) {
  const toggle = (id: string, on: boolean) =>
    onChange(on ? [...selected, id] : selected.filter((f) => f !== id));
  return (
    <div className={tokenStyles.tree} role="tree" aria-label="Folders">
      <FolderLevel parentId={rootId} depth={0} selected={selected} toggle={toggle} />
    </div>
  );
}

function FolderLevel({
  parentId,
  depth,
  selected,
  toggle,
}: {
  parentId: string;
  depth: number;
  selected: string[];
  toggle: (id: string, on: boolean) => void;
}) {
  const { data: folders, isLoading, isError } = useQuery({
    queryKey: ['access-token-folders', parentId],
    queryFn: () => filesystemApi.getFolderContents(parentId).then((r) => r.folders),
  });
  if (isLoading) return <Spinner size="sm" />;
  if (isError) {
    return <p className={tokenStyles.error} role="alert">Could not load your folders. Reload the page to try again.</p>;
  }
  if (!folders?.length) {
    return depth === 0 ? <p className={styles.hint}>Your Drive has no folders yet.</p> : null;
  }
  return (
    <>
      {folders.map((f) => (
        <FolderNode key={f.id} id={f.id} name={f.name} depth={depth} selected={selected} toggle={toggle} />
      ))}
    </>
  );
}

function FolderNode({
  id,
  name,
  depth,
  selected,
  toggle,
}: {
  id: string;
  name: string;
  depth: number;
  selected: string[];
  toggle: (id: string, on: boolean) => void;
}) {
  const [open, setOpen] = useState(false);
  return (
    <div role="treeitem" aria-expanded={open} aria-selected={selected.includes(id)}>
      <div className={tokenStyles.treeRow} style={{ paddingLeft: `calc(${depth} * var(--space-4))` }}>
        <button
          type="button"
          className={styles.iconBtn}
          onClick={() => setOpen((o) => !o)}
          aria-label={open ? `Close ${name}` : `Open ${name}`}
        >
          {open ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
        </button>
        <label className={tokenStyles.radio}>
          <input
            type="checkbox"
            checked={selected.includes(id)}
            onChange={(e) => toggle(id, e.target.checked)}
          />
          <FolderIcon size={14} aria-hidden />
          {name}
        </label>
      </div>
      {open && <FolderLevel parentId={id} depth={depth + 1} selected={selected} toggle={toggle} />}
    </div>
  );
}
