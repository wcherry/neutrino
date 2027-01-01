'use client';

import React, { useState } from 'react';
import { Button } from '@neutrino/ui';
import { calendarApi } from '@neutrino/api-calendar';
import type { CreateAccessTokenRequest } from '@neutrino/auth';
import { generateAgentKeyPair, isAgentPublicKey, type AgentKeyPair } from '@neutrino/e2e-crypto';
import {
  NO_ACCESS,
  choicesProblem,
  needsAgentKey,
  scopesFor,
  type DriveAccess,
  type TokenChoices,
} from './accessTokenScopes';
import { Area, FolderPicker, ReachPicker } from './accessPickers';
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
