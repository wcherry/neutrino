'use client';

import React, { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { ChevronDown, ChevronRight, Folder as FolderIcon } from 'lucide-react';
import { Button, Spinner } from '@neutrino/ui';
import { calendarApi } from '@neutrino/api-calendar';
import { filesystemApi } from '@neutrino/api-drive';
import type { CreateAccessTokenRequest } from '@neutrino/auth';
import { generateAgentKeyPair, isAgentPublicKey, type AgentKeyPair } from '@neutrino/e2e-crypto';
import {
  NO_ACCESS,
  choicesProblem,
  needsAgentKey,
  scopesFor,
  type DriveAccess,
  type Reach,
  type TokenChoices,
} from './accessTokenScopes';
import styles from './page.module.css';
import tokenStyles from './AccessTokensSection.module.css';

/** What the form hands back: the request, and the keypair when this browser made it. */
export interface AccessTokenDraft {
  request: CreateAccessTokenRequest;
  generatedKey: AgentKeyPair | null;
}

const EXPIRY: Array<{ value: string; label: string }> = [
  { value: '7', label: '7 days' },
  { value: '30', label: '30 days' },
  { value: '90', label: '90 days' },
  { value: '365', label: '1 year' },
  { value: 'never', label: 'Never' },
];

/**
 * The form for a new token. Access is asked area by area, and Drive is only ever granted on folders
 * picked here. A token that reads or writes Drive files needs an agent key, made in this browser
 * (the secret is downloaded once, after the token is made) or pasted from the agent.
 */
export function AccessTokenForm({
  userId,
  busy,
  onSubmit,
  onCancel,
}: {
  userId: string;
  busy: boolean;
  onSubmit: (draft: AccessTokenDraft) => void;
  onCancel: () => void;
}) {
  const [name, setName] = useState('');
  const [expiry, setExpiry] = useState('90');
  const [choices, setChoices] = useState<TokenChoices>(NO_ACCESS);
  const [keySource, setKeySource] = useState<'generate' | 'paste'>('generate');
  const [pastedKey, setPastedKey] = useState('');
  const [problem, setProblem] = useState<string | null>(null);

  const set = (patch: Partial<TokenChoices>) => {
    setChoices((c) => ({ ...c, ...patch }));
    setProblem(null);
  };

  const submit = async () => {
    const issue =
      (!name.trim() && 'Give the token a name.') ||
      choicesProblem(choices) ||
      (needsAgentKey(choices) && keySource === 'paste' && !isAgentPublicKey(pastedKey)
        ? "The agent's public key must be 32 bytes in base64url (43 characters)."
        : null);
    if (issue) {
      setProblem(issue);
      return;
    }
    const generatedKey =
      needsAgentKey(choices) && keySource === 'generate' ? await generateAgentKeyPair() : null;
    onSubmit({
      generatedKey,
      request: {
        name: name.trim(),
        scopes: scopesFor(choices),
        expiresInDays: expiry === 'never' ? null : Number(expiry),
        agentPublicKey: needsAgentKey(choices)
          ? (generatedKey?.publicKey ?? pastedKey.trim())
          : null,
      },
    });
  };

  return (
    <form
      className={tokenStyles.form}
      data-testid="access-token-form"
      onSubmit={(e) => {
        e.preventDefault();
        void submit();
      }}
    >
      <div className={tokenStyles.row}>
        <label className={styles.formGroup}>
          <span className={styles.formLabel}>Name</span>
          <input
            className={styles.formInput}
            value={name}
            onChange={(e) => {
              setName(e.target.value);
              setProblem(null);
            }}
            placeholder="What will use it, like “Inbox agent”"
            maxLength={100}
          />
        </label>
        <label className={styles.formGroup}>
          <span className={styles.formLabel}>Expires</span>
          <select
            className={styles.formInput}
            value={expiry}
            onChange={(e) => setExpiry(e.target.value)}
            aria-label="Expires"
          >
            {EXPIRY.map((o) => (
              <option key={o.value} value={o.value}>
                {o.label}
              </option>
            ))}
          </select>
        </label>
      </div>

      <Area
        label="Calendar"
        value={choices.calendar}
        options={[
          ['none', 'No access'],
          ['read', 'Read'],
          ['write', 'Read & write'],
        ]}
        onChange={(calendar) => set({ calendar })}
      >
        <ReachPicker
          what="calendars"
          reach={choices.calendars}
          onChange={(calendars) => set({ calendars })}
          load={() => calendarApi.listCalendars().then((r) => r.calendars)}
          queryKey="access-token-calendars"
        />
      </Area>

      <Area
        label="Tasks"
        value={choices.tasks}
        options={[
          ['none', 'No access'],
          ['read', 'Read'],
          ['write', 'Read & write'],
        ]}
        onChange={(tasks) => set({ tasks })}
      >
        <ReachPicker
          what="lists"
          reach={choices.lists}
          onChange={(lists) => set({ lists })}
          load={() => calendarApi.listTaskLists().then((r) => r.taskLists)}
          queryKey="access-token-lists"
        />
      </Area>

      <Area
        label="Drive"
        value={choices.drive}
        options={[
          ['none', 'No access'],
          ['list', 'Names only'],
          ['read', 'Read'],
          ['write', 'Read & write'],
        ]}
        onChange={(drive: DriveAccess) => set({ drive })}
      >
        <p className={styles.hint}>
          Pick the folders it can reach. Everything inside them is included, and nothing else in
          your Drive is.
        </p>
        <FolderPicker
          rootId={userId}
          selected={choices.folders}
          onChange={(folders) => set({ folders })}
        />
      </Area>

      {needsAgentKey(choices) && (
        <fieldset className={tokenStyles.fieldset}>
          <legend className={styles.formLabel}>Agent key</legend>
          <p className={styles.hint}>
            Your files are end-to-end encrypted, so the agent gets a key of its own. Its secret half
            stays with the agent: Neutrino never sees it.
          </p>
          <label className={tokenStyles.radio}>
            <input
              type="radio"
              name="agent-key"
              checked={keySource === 'generate'}
              onChange={() => setKeySource('generate')}
            />
            Make a key in this browser (you download it once, after the token is made)
          </label>
          <label className={tokenStyles.radio}>
            <input
              type="radio"
              name="agent-key"
              checked={keySource === 'paste'}
              onChange={() => setKeySource('paste')}
            />
            Use the agent&apos;s own public key
          </label>
          {keySource === 'paste' && (
            <input
              className={`${styles.formInput} ${tokenStyles.mono}`}
              value={pastedKey}
              onChange={(e) => {
                setPastedKey(e.target.value);
                setProblem(null);
              }}
              placeholder="X25519 public key, base64url"
              aria-label="Agent public key"
              spellCheck={false}
            />
          )}
        </fieldset>
      )}

      {problem && (
        <p className={tokenStyles.error} role="alert">
          {problem}
        </p>
      )}

      <div className={tokenStyles.actions}>
        <Button type="button" size="sm" variant="ghost" onClick={onCancel}>
          Cancel
        </Button>
        <Button type="submit" size="sm" loading={busy}>
          Make token
        </Button>
      </div>
    </form>
  );
}

function Area<T extends string>({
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
function ReachPicker({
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
  const { data: items = [], isLoading } = useQuery({ queryKey: [queryKey], queryFn: load });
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
function FolderPicker({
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
  const { data: folders, isLoading } = useQuery({
    queryKey: ['access-token-folders', parentId],
    queryFn: () => filesystemApi.getFolderContents(parentId).then((r) => r.folders),
  });
  if (isLoading) return <Spinner size="sm" />;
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
