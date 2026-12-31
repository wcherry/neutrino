'use client';

import React, { useState } from 'react';
import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Download, History, KeyRound, Plus, ShieldCheck, Trash2 } from 'lucide-react';
import { AlertDialog, Button, Spinner } from '@neutrino/ui';
import { authApi, useAuth, type AccessToken, type AccessTokenActivity, type CreatedAccessToken } from '@neutrino/auth';
import { sealAgentKeys, type SealLinkKeysResult } from '@neutrino/api-drive';
import { agentKeyFileJson, type AgentKeyPair } from '@neutrino/e2e-crypto';
import { AccessTokenForm, type AccessTokenDraft } from './AccessTokenForm';
import { describeScopes } from './accessTokenScopes';
import { agentConnectionString } from './agentConnection';
import { Detail } from './CalendarAppsSection';
import styles from './page.module.css';
import tokenStyles from './AccessTokensSection.module.css';

const QUERY_KEY = ['access-tokens'];

export const day = (iso: string) =>
  new Date(iso).toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' });
export const moment = (iso: string) =>
  new Date(iso).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });

type Sealing = 'running' | SealLinkKeysResult | 'failed';

const usesDav = (t: AccessToken) => t.scopes.some((s) => /^(calendar|tasks):/.test(s.permission));

function downloadKeyFile(key: AgentKeyPair, keySubject: string) {
  const url = URL.createObjectURL(
    new Blob([agentKeyFileJson(key, keySubject)], { type: 'application/json' }),
  );
  const a = document.createElement('a');
  a.href = url;
  a.download = 'neutrino-agent-key.json';
  a.click();
  URL.revokeObjectURL(url);
}

/**
 * Settings → Security → Access tokens (#361): tokens an AI agent or a script calls the API with,
 * each limited to the calendars, task lists and Drive folders picked for it.
 *
 * A token is shown once, when it is made. One that reads Drive gets an agent key; when this browser
 * made the key, its secret is downloaded here and never kept. Encrypted files already in the
 * token's folders are then sealed to the agent from this browser, which needs the account's key
 * unlocked; the same can be done later from the token's row.
 */
export function AccessTokensSection({ keyUnlocked }: { keyUnlocked: boolean }) {
  const qc = useQueryClient();
  const { user } = useAuth();
  const [composing, setComposing] = useState(false);
  const [created, setCreated] = useState<{ made: CreatedAccessToken; key: AgentKeyPair | null } | null>(null);
  const [keySaved, setKeySaved] = useState(false);
  const [leaving, setLeaving] = useState(false);
  const [sealing, setSealing] = useState<Record<string, Sealing>>({});
  const [activityFor, setActivityFor] = useState<string | null>(null);
  const [revoking, setRevoking] = useState<AccessToken | null>(null);
  const [error, setError] = useState<string | null>(null);

  const { data: tokens = [], isLoading } = useQuery({
    queryKey: QUERY_KEY,
    queryFn: () => authApi.listAccessTokens(),
  });

  const seal = (tokenId: string) => {
    if (!user || !keyUnlocked) return;
    setSealing((s) => ({ ...s, [tokenId]: 'running' }));
    sealAgentKeys(user.id, tokenId)
      .then((r) => setSealing((s) => ({ ...s, [tokenId]: r })))
      .catch(() => setSealing((s) => ({ ...s, [tokenId]: 'failed' })));
  };

  const create = useMutation({
    mutationFn: (draft: AccessTokenDraft) => authApi.createAccessToken(draft.request),
    onSuccess: (made, draft) => {
      setCreated({ made, key: draft.generatedKey });
      setKeySaved(false);
      setComposing(false);
      setError(null);
      void qc.invalidateQueries({ queryKey: QUERY_KEY });
      if (made.accessToken.agentPublicKey) seal(made.accessToken.id);
    },
    onError: (e) => setError(e instanceof Error && e.message ? e.message : 'Could not make the token'),
  });

  const revoke = useMutation({
    mutationFn: (id: string) => authApi.revokeAccessToken(id),
    onSuccess: () => void qc.invalidateQueries({ queryKey: QUERY_KEY }),
    onError: (e) => setError(e instanceof Error && e.message ? e.message : 'Could not revoke the token'),
  });

  const origin = typeof window === 'undefined' ? '' : window.location.origin;
  const finish = () => {
    setCreated(null);
    setLeaving(false);
  };

  return (
    <section className={styles.section} data-testid="access-tokens-section">
      <h2 className={styles.sectionTitle}>Access tokens</h2>
      <p className={styles.sectionDesc}>
        Let an AI agent or a script use Neutrino on your behalf. Each token reaches only the
        calendars, lists and folders you pick, never your account settings or sharing, and you can
        see what it did and revoke it at any time.
      </p>

      {created ? (
        <div className={tokenStyles.created} data-testid="access-token-created">
          <div className={tokenStyles.createdTitle}>
            Token for “{created.made.accessToken.name}”. Copy it now: it won&apos;t be shown again.
          </div>
          <dl className={tokenStyles.picker}>
            <Detail label="Token" value={created.made.token} mono />
            <Detail label="API" value={`${origin}/api/v1`} />
          </dl>
          <pre className={tokenStyles.code}>{`Authorization: Bearer ${created.made.token.slice(0, 12)}…`}</pre>
          <dl className={tokenStyles.picker}>
            <Detail
              label="Connection string"
              value={agentConnectionString(created.made, `${origin}/api/v1`, created.key)}
              mono
              onCopy={() => created.key && setKeySaved(true)}
            />
          </dl>
          <p className={styles.hint}>
            For agents that take one line: the token, the API address
            {created.key ? ', the agent key' : ''} and the folders it can use, together. Treat it like
            the token{created.key ? ' and the key: it holds both' : ''}.
          </p>
          {usesDav(created.made.accessToken) && (
            <p className={styles.hint}>
              CalDAV apps can use it too: sign in to {origin}/dav with your email and the token as
              the password.
            </p>
          )}

          {created.key && (
            <div className={tokenStyles.picker}>
              <p className={styles.hint}>
                The agent opens your encrypted files with its key. Download it and give it to the
                agent with the token. This is the only copy.
              </p>
              <div>
                <Button
                  size="sm"
                  variant="secondary"
                  onClick={() => {
                    downloadKeyFile(created.key!, created.made.accessToken.keySubject);
                    setKeySaved(true);
                  }}
                >
                  <Download size={14} aria-hidden /> Download agent key
                </Button>
              </div>
            </div>
          )}
          {created.made.accessToken.agentPublicKey && (
            <SealStatus state={sealing[created.made.accessToken.id]} keyUnlocked={keyUnlocked} />
          )}

          <div>
            <Button size="sm" onClick={() => (created.key && !keySaved ? setLeaving(true) : finish())}>
              Done
            </Button>
          </div>
        </div>
      ) : composing && user ? (
        <AccessTokenForm
          userId={user.id}
          busy={create.isPending}
          onSubmit={(draft) => create.mutate(draft)}
          onCancel={() => setComposing(false)}
        />
      ) : (
        <div>
          <Button size="sm" onClick={() => setComposing(true)}>
            <Plus size={14} aria-hidden /> New token
          </Button>
        </div>
      )}

      {isLoading ? (
        <Spinner size="sm" />
      ) : tokens.length > 0 ? (
        <div className={styles.connectionList}>
          {tokens.map((t) => (
            <React.Fragment key={t.id}>
              <div className={styles.connectionRow} data-testid="access-token-row">
                <KeyRound size={16} aria-hidden />
                <div className={styles.connectionInfo}>
                  <div className={styles.connectionName}>{t.name}</div>
                  <div className={styles.connectionDesc}>
                    <span className={tokenStyles.mono}>{t.tokenPrefix}…</span> · {describeScopes(t.scopes)}
                  </div>
                  <div className={styles.connectionDesc}>
                    Made {day(t.createdAt)} ·{' '}
                    {t.expired ? (
                      <span className={tokenStyles.expired}>expired</span>
                    ) : t.expiresAt ? (
                      `expires ${day(t.expiresAt)}`
                    ) : (
                      'never expires'
                    )}{' '}
                    · {t.lastUsedAt ? `last used ${moment(t.lastUsedAt)}${t.lastUsedIp ? ` from ${t.lastUsedIp}` : ''}` : 'not used yet'}
                  </div>
                  {t.agentPublicKey && sealing[t.id] && (!created || created.made.accessToken.id !== t.id) && (
                    <SealStatus state={sealing[t.id]} keyUnlocked={keyUnlocked} />
                  )}
                </div>
                <div className={styles.connectionActions}>
                  <button
                    className={styles.iconBtn}
                    onClick={() => setActivityFor((a) => (a === t.id ? null : t.id))}
                    aria-label={`Activity of ${t.name}`}
                    aria-expanded={activityFor === t.id}
                    title="Activity"
                  >
                    <History size={14} />
                  </button>
                  {t.agentPublicKey && (
                    <button
                      className={styles.iconBtn}
                      onClick={() => seal(t.id)}
                      disabled={!keyUnlocked || sealing[t.id] === 'running'}
                      aria-label={`Give ${t.name} access to files already in its folders`}
                      title={
                        keyUnlocked
                          ? 'Give it access to files already in its folders'
                          : 'Unlock your encryption key to give it access to encrypted files'
                      }
                    >
                      <ShieldCheck size={14} />
                    </button>
                  )}
                  <button
                    className={`${styles.iconBtn} ${styles.iconBtnDanger}`}
                    onClick={() => setRevoking(t)}
                    aria-label={`Revoke ${t.name}`}
                    title="Revoke"
                  >
                    <Trash2 size={14} />
                  </button>
                </div>
              </div>
              {activityFor === t.id && (
                <Activity id={t.id} load={(before) => authApi.getAccessTokenActivity(t.id, before)} />
              )}
            </React.Fragment>
          ))}
        </div>
      ) : null}

      {error && (
        <p className={tokenStyles.error} role="alert">
          {error}
        </p>
      )}

      <AlertDialog
        open={leaving}
        onClose={() => setLeaving(false)}
        variant="warning"
        title="Leave without the agent key?"
        description="It is shown only now. Without it the agent can't open your encrypted files, and you would need a new token."
        confirmLabel="Leave anyway"
        onConfirm={finish}
      />

      <AlertDialog
        open={revoking !== null}
        onClose={() => setRevoking(null)}
        variant="error"
        title={`Revoke ${revoking?.name ?? 'this token'}?`}
        description="Anything using it is refused at once, and the keys to your files that were sealed to its agent are deleted. You can make a new token."
        confirmLabel="Revoke"
        onConfirm={() => {
          const target = revoking;
          setRevoking(null);
          if (target) revoke.mutate(target.id);
        }}
      />
    </section>
  );
}

function SealStatus({ state, keyUnlocked }: { state: Sealing | undefined; keyUnlocked: boolean }) {
  let text: string;
  if (!state) {
    text = keyUnlocked
      ? ''
      : 'Unlock your encryption key, then use the shield on this token to give it access to the encrypted files already in its folders.';
  } else if (state === 'running') {
    text = 'Giving the agent access to the encrypted files already in its folders…';
  } else if (state === 'failed') {
    text = 'Could not give the agent access to existing files. Try again from the token’s row.';
  } else {
    text =
      state.sealed === 0 && state.skipped === 0
        ? 'The agent can open every encrypted file in its folders.'
        : `The agent can now open ${state.sealed} more file${state.sealed === 1 ? '' : 's'}` +
          (state.skipped ? `; ${state.skipped} you can’t open yourself were skipped.` : '.');
  }
  return text ? (
    <p className={tokenStyles.status} role="status">
      {text}
    </p>
  ) : null;
}

/** What a token or a connected app did, newest first. */
export function Activity({
  id,
  load,
}: {
  id: string;
  load: (before?: string) => Promise<AccessTokenActivity>;
}) {
  const { data, isLoading, fetchNextPage, hasNextPage, isFetchingNextPage } = useInfiniteQuery({
    queryKey: ['access-token-activity', id],
    queryFn: ({ pageParam }) => load(pageParam),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (last) => last.nextBefore ?? undefined,
  });
  const events = data?.pages.flatMap((p) => p.events) ?? [];
  return (
    <div className={tokenStyles.activity} data-testid="access-token-activity">
      {isLoading ? (
        <Spinner size="sm" />
      ) : events.length === 0 ? (
        <p className={tokenStyles.status}>No requests yet.</p>
      ) : (
        events.map((e) => (
          <div key={e.id} className={tokenStyles.event}>
            <span>{moment(e.createdAt)}</span>
            <span className={tokenStyles.eventAction}>
              {e.action}
              {e.resourceId ? ` · ${e.resourceType ?? ''} ${e.resourceId}` : ''}
            </span>
            <span className={e.status >= 400 ? tokenStyles.eventFailed : undefined}>{e.status}</span>
          </div>
        ))
      )}
      {hasNextPage && (
        <div>
          <Button size="sm" variant="ghost" loading={isFetchingNextPage} onClick={() => void fetchNextPage()}>
            Older
          </Button>
        </div>
      )}
    </div>
  );
}
