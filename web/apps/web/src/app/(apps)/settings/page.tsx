'use client';

import React, { useEffect, useRef, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { ArrowLeft, Check, ChevronRight, Copy, Link2, Link2Off, Loader2, RefreshCw, ShieldAlert, ShieldCheck, ShieldX, Upload } from 'lucide-react';
import { Button, Spinner, useToast } from '@neutrino/ui';
import { authApi, calendarApi, useAuth, type UpdateProfileRequest, type ConnectionProvider, type ConnectionResponse, type CreateAppleConnectionRequest, type CreateYahooConnectionRequest, type CalendarResponse } from '@/lib/api';
import { initSodium, loadKeyPair, hasKeyPair, subscribeToLockState, toBase64, fromBase64, toBase64url, fingerprintFor, keyPairMatches, clearSession } from '@neutrino/e2e-crypto';
import { clearSearchIndex } from '@neutrino/search';
import { clearDriveImageCache } from '@/lib/driveImages';
import { getKeyringState, adoptKeyPair } from '@neutrino/auth';
import { requestEncryptionGate } from '@/components/E2EEUnlockGate';
import { stopPush } from '@/lib/push';
import { PROVIDER_LABELS, connectFailureMessage } from './connectErrors';
import { TwoWaySync } from './TwoWaySync';
import { AI_KEY_PAGES } from '@/lib/aiKeyPages';
import { useAiSettings, type AiSettings } from '@/hooks/useAiSettings';
import { usePhotoSettings } from '@/hooks/usePhotoSettings';
import { useTheme, type ThemeChoice } from '@/providers/ThemeProvider';
import { ThemeGrid } from '@/components/theme/ThemeGrid';
import { rebuildSearchIndex } from '@/lib/searchIndexer';
import { APP_VERSION, BUILD_ID } from '@/lib/version';
import { forceUploadSnapshot } from '@/lib/searchIndexSnapshot';
import { usePreference } from '@neutrino/preferences';
import { SettingsSearch } from './SettingsSearch';
import { LookPicker } from './LookPicker';
import { DisplaySettings } from './DisplaySettings';
import { SidebarSettings } from './SidebarSettings';
import { ToolbarSettings } from './ToolbarSettings';
import { InheritedNote, useLocked } from './InheritedNote';
import styles from './page.module.css';
import dynamic from 'next/dynamic';

// Each tab's own parts load when it is opened, so the page does not carry all of them (#364).
const KeyManagementPanel = dynamic(() => import('./KeyManagementPanel').then((m) => m.KeyManagementPanel), { ssr: false });
const CalendarAppsSection = dynamic(() => import('./CalendarAppsSection').then((m) => m.CalendarAppsSection), { ssr: false });
const HolidaysSection = dynamic(() => import('./HolidaysSection').then((m) => m.HolidaysSection), { ssr: false });
const ExportSection = dynamic(() => import('./ExportSection').then((m) => m.ExportSection), { ssr: false });
const PushSection = dynamic(() => import('./PushSection').then((m) => m.PushSection), { ssr: false });
const SavedPlacesSection = dynamic(() => import('./SavedPlacesSection').then((m) => m.SavedPlacesSection), { ssr: false });
const AppleConnectModal = dynamic(() => import('./AppleConnectModal').then((m) => m.AppleConnectModal), { ssr: false });
const YahooConnectModal = dynamic(() => import('./YahooConnectModal').then((m) => m.YahooConnectModal), { ssr: false });
const KeyboardSettings = dynamic(() => import('./KeyboardSettings').then((m) => m.KeyboardSettings), { ssr: false });
const ConnectedAppsSection = dynamic(() => import('./ConnectedAppsSection').then((m) => m.ConnectedAppsSection), { ssr: false });
const AccessTokensSection = dynamic(() => import('./AccessTokensSection').then((m) => m.AccessTokensSection), { ssr: false });

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

const WEEK_START_OPTIONS: { value: number; label: string }[] = [
  { value: 0, label: 'Sunday' },
  { value: 1, label: 'Monday' },
  { value: 6, label: 'Saturday' },
];

function fmtHour(h: number): string {
  if (h === 0) return '12:00 AM';
  if (h < 12) return `${h}:00 AM`;
  if (h === 12) return '12:00 PM';
  if (h === 24) return 'Midnight';
  return `${h - 12}:00 PM`;
}

const DAY_START_OPTIONS: { value: number; label: string }[] = Array.from(
  { length: 24 },
  (_, i) => ({ value: i, label: fmtHour(i) })
);

const DAY_END_OPTIONS: { value: number; label: string }[] = Array.from(
  { length: 24 },
  (_, i) => ({ value: i + 1, label: fmtHour(i + 1) })
);

const PROVIDER_DESCRIPTIONS: Record<ConnectionProvider, string> = {
  google: 'Sync via Google Calendar API',
  outlook: 'Sync via Microsoft Graph API',
  apple: 'Sync via CalDAV',
  yahoo: 'Sync via CalDAV',
};

/** Read by `useSearchIndexSync` to skip the periodic background index sync. */

/**
 * Account used to hold identity, the password section, the whole end-to-end
 * encryption panel and the danger zone at once — the tab issue #60 named as the
 * one that had grown too big. Security is where the encryption panel and
 * password live now; Account keeps the address, a pointer at /profile for the
 * user's own details, and deletion.
 */
type Tab = 'ai' | 'appearance' | 'notifications' | 'account' | 'security' | 'calendar' | 'keyboard' | 'advanced';

const TABS: { id: Tab; label: string }[] = [
  { id: 'ai', label: 'AI Assistant' },
  { id: 'appearance', label: 'Appearance' },
  { id: 'notifications', label: 'Notifications' },
  { id: 'calendar', label: 'Calendar' },
  { id: 'keyboard', label: 'Keyboard' },
  { id: 'account', label: 'Account' },
  { id: 'security', label: 'Security' },
  { id: 'advanced', label: 'Advanced' },
];

// ---------------------------------------------------------------------------
// Calendar sub-components
// ---------------------------------------------------------------------------

function ConnectionRow({
  provider, connection, calendar, onConnect, onDisconnect, onSync, onRecolor, isSyncing, isDisconnecting,
}: {
  provider: ConnectionProvider;
  connection: ConnectionResponse | undefined;
  /** The calendar the provider's events sync into; there is none until the first sync. */
  calendar: CalendarResponse | undefined;
  onConnect: () => void;
  onDisconnect: () => void;
  onSync: () => void;
  onRecolor: (color: string) => void;
  isSyncing: boolean;
  isDisconnecting: boolean;
}) {
  const connected = !!connection;
  return (
    <div className={styles.connectionRow}>
      {connected && calendar && (
        // The swatch is the colour input, as in the calendar sidebar: the synced events take it.
        <label className={styles.connectionSwatch} style={{ background: calendar.color }} title="Change colour of synced events">
          <input
            type="color"
            value={calendar.color}
            onChange={(e) => onRecolor(e.target.value)}
            aria-label={`Colour of ${PROVIDER_LABELS[provider]} events`}
          />
        </label>
      )}
      <div className={styles.connectionInfo}>
        <div className={styles.connectionName}>{PROVIDER_LABELS[provider]}</div>
        <div className={styles.connectionDesc}>
          {connected && connection.email ? connection.email : PROVIDER_DESCRIPTIONS[provider]}
        </div>
      </div>
      <div className={styles.connectionActions}>
        {connected && (
          <button className={styles.iconBtn} onClick={onSync} disabled={isSyncing} title="Sync now">
            <RefreshCw size={14} className={isSyncing ? styles.spinning : undefined} />
          </button>
        )}
        {connected ? (
          <button className={`${styles.iconBtn} ${styles.iconBtnDanger}`} onClick={onDisconnect} disabled={isDisconnecting} title="Disconnect">
            <Link2Off size={14} />
          </button>
        ) : (
          <button className={styles.connectBtn} onClick={onConnect}>
            <Link2 size={13} />Connect<ChevronRight size={13} />
          </button>
        )}
      </div>
      {connected && <TwoWaySync connection={connection} />}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Page
// ---------------------------------------------------------------------------

export default function SettingsPage() {
  const router = useRouter();

const qc = useQueryClient();
  const { user } = useAuth();

  const [activeTab, setActiveTab] = useState<Tab>(() => {
    if (typeof window !== 'undefined') {
      const param = new URLSearchParams(window.location.search).get('tab') as Tab | null;
      if (param && TABS.some((t) => t.id === param)) return param;
    }
    return 'ai';
  });

  const { setTheme: applyTheme } = useTheme();

  // ── AI settings ────────────────────────────────────────────────────────────
  const { settings: aiSettings, setSettings: setAiSettings } = useAiSettings();
  const [aiProvider, setAiProvider] = useState<AiSettings['provider']>(aiSettings.provider);
  const [aiApiKey, setAiApiKey] = useState(aiSettings.apiKey);
  const [aiSaved, setAiSaved] = useState(false);
  // The form is a draft over the stored settings. Those arrive after mount — the key is sealed in
  // the preference vault, which opens a moment after the page loads — and can change from another
  // device, so the draft follows them until the user starts editing it.
  const aiDraftEdited = useRef(false);
  useEffect(() => {
    if (aiDraftEdited.current) return;
    setAiProvider(aiSettings.provider);
    setAiApiKey(aiSettings.apiKey);
  }, [aiSettings.provider, aiSettings.apiKey]);

  // ── Photos settings ──────────────────────────────────────────────────────────
  const { autoFaceDetect, setAutoFaceDetect } = usePhotoSettings();

  function handleAiSave() {
    setAiSettings({ provider: aiProvider, apiKey: aiApiKey });
    aiDraftEdited.current = false;
    setAiSaved(true);
    setTimeout(() => setAiSaved(false), 2000);
  }

  // ── Profile data ───────────────────────────────────────────────────────────
  const { data: details, isLoading } = useQuery({
    queryKey: ['profile-details'],
    queryFn: () => authApi.getProfileDetails(),
    enabled: !!user,
  });

  // ── Notifications state ────────────────────────────────────────────────────
  const [emailMarketing, setEmailMarketing] = useState(false);
  const [emailGeneral, setEmailGeneral] = useState(true);
  const [emailUpdates, setEmailUpdates] = useState(true);
  const [emailCritical, setEmailCritical] = useState(true);

  // ── Account state ──────────────────────────────────────────────────────────
  // The display name is not here: it is one of the user's own details, so
  // /profile owns it (issue #60). It used to be in both places, and in neither
  // did it save.
  const [showDeleteDialog, setShowDeleteDialog] = useState(false);

  // ── Encryption key state ───────────────────────────────────────────────────
  const [keyStatus, setKeyStatus] = useState<'loading' | 'unlocked' | 'locked' | 'needs-device' | 'none'>('loading');
  const [showExportKey, setShowExportKey] = useState(false);
  const [exportedKeyJson, setExportedKeyJson] = useState('');
  const [keyCopied, setKeyCopied] = useState(false);
  const [importKeyValue, setImportKeyValue] = useState('');
  const [importKeyError, setImportKeyError] = useState('');
  const [importKeySaved, setImportKeySaved] = useState(false);
  const [keyFingerprint, setKeyFingerprint] = useState('');

  // ── Advanced state ─────────────────────────────────────────────────────────
  const [searchSyncDisabled, setSearchSyncDisabled] = usePreference('search.syncDisabled');
  const [rebuildingIndex, setRebuildingIndex] = useState(false);
  const [rebuildProgress, setRebuildProgress] = useState<{ done: number; total: number } | null>(null);

  // ── Calendar state ─────────────────────────────────────────────────────────
  const { success: toastSuccess, error: toastError } = useToast();
  // Synced preferences (@neutrino/preferences); the calendar reads the same keys.
  const [weekStart, setWeekStart] = usePreference('calendar.weekStart');
  const [dayStartHour, setDayStartHourState] = usePreference('calendar.dayStartHour');
  const [dayEndHour, setDayEndHourState] = usePreference('calendar.dayEndHour');
  const [showAppleModal, setShowAppleModal] = useState(false);
  const [showYahooModal, setShowYahooModal] = useState(false);

  /**
   * Whether a key exists is partly a local question (does this device hold a
   * wrapped copy?) and partly a server one (has the account published a public
   * key at all?) — `hasKeyPair` answers neither, only whether this tab has it in
   * memory, which reads as "no encryption key found" to someone who simply
   * reloaded. `getKeyringState` asks both, and this re-asks on every lock/unlock
   * transition so the panel follows an unlock done in the gate instead of going
   * stale the moment it mounted.
   */
  useEffect(() => {
    if (!user) return;
    const userId = user.id;
    let cancelled = false;

    async function refresh() {
      try {
        const { state } = await getKeyringState(userId);
        if (cancelled) return;
        setKeyStatus(state);
      } catch {
        // Offline or the server is down — the local session is still the truth
        // about what this tab can decrypt right now.
        if (!cancelled) setKeyStatus(hasKeyPair(userId) ? 'unlocked' : 'loading');
      }
    }

    void refresh();
    const unsubscribe = subscribeToLockState(() => void refresh());
    return () => {
      cancelled = true;
      unsubscribe();
    };
  }, [user]);

  /**
   * The fingerprint of this account's own public key.
   *
   * Someone sharing a file with you sees this same value derived from the key
   * the server handed them; if the two match, the server did not substitute a
   * key of its own. That comparison has to happen over a channel this app does
   * not control — a phone call, or in person — so the only job here is to put
   * the string somewhere it can be read aloud.
   *
   * Derived from the session keypair rather than fetched, so a server that lies
   * about your key cannot make its lie agree with itself.
   */
  useEffect(() => {
    if (!user || keyStatus !== 'unlocked') {
      setKeyFingerprint('');
      return;
    }
    const userId = user.id;
    let cancelled = false;

    void (async () => {
      await initSodium();
      if (cancelled) return;
      const kp = loadKeyPair(userId);
      if (!kp) return;
      setKeyFingerprint(fingerprintFor(userId, toBase64url(kp.publicKey)));
    })();

    return () => {
      cancelled = true;
    };
  }, [user, keyStatus]);

  async function handleExportKey() {
    if (!user) return;
    await initSodium();
    const kp = loadKeyPair(user.id);
    if (!kp) return;
    const exported = JSON.stringify({
      public_key: toBase64(kp.publicKey),
      private_key: toBase64(kp.secretKey),
      key_version: '1',
    });
    setExportedKeyJson(exported);
    setShowExportKey(true);
  }

  async function handleCopyExportedKey() {
    try {
      await navigator.clipboard.writeText(exportedKeyJson);
      setKeyCopied(true);
      setTimeout(() => setKeyCopied(false), 2000);
    } catch {
      // ignore — clipboard access denied
    }
  }

  async function handleImportKey() {
    if (!user) return;
    setImportKeyError('');
    try {
      await initSodium();

      let parsed: { public_key?: string; private_key?: string; key_version?: string };
      try {
        parsed = JSON.parse(importKeyValue.trim());
      } catch {
        throw new Error('Invalid JSON — paste the full exported key');
      }
      if (typeof parsed.public_key !== 'string' || typeof parsed.private_key !== 'string') {
        throw new Error('Invalid format — the file needs both public_key and private_key');
      }

      // Decoding is its own step with its own message. Rolling it in with the
      // JSON parse is what made a good key file report "invalid JSON".
      let publicKey: Uint8Array;
      let secretKey: Uint8Array;
      try {
        publicKey = fromBase64(parsed.public_key);
        secretKey = fromBase64(parsed.private_key);
      } catch {
        throw new Error('Key is not readable base64 — it may have been truncated or edited');
      }
      if (publicKey.length !== 32 || secretKey.length !== 32) {
        throw new Error('Key has wrong length — make sure you pasted the complete key');
      }
      if (!keyPairMatches(publicKey, secretKey)) {
        throw new Error('Key halves do not match — these came from two different keys');
      }
      // Adopts the imported keypair as a version-1 keyring and wraps it to this
      // device, so it survives a reload. Storing it in memory alone (as this
      // once did) lost it on the next refresh.
      await adoptKeyPair(user.id, user.email, publicKey, secretKey, {
        method: 'passphrase',
        passphrase: window.prompt('Choose a passphrase to protect this key on this device') ?? '',
      });
      setKeyStatus('unlocked');
      setImportKeyValue('');
      setImportKeySaved(true);
      setTimeout(() => setImportKeySaved(false), 2500);
    } catch (err) {
      // Every rejection above is thrown with the sentence to show, so it is
      // shown. Matching on the message prefix (as this did) meant anything
      // unrecognised was relabelled "invalid JSON" — including a base64 error
      // about JSON that had parsed perfectly well, which is how a good key file
      // came to be reported as a bad one.
      setImportKeyError(
        err instanceof Error && err.message
          ? err.message
          : 'Could not import that key — check the file and try again.',
      );
    }
  }

  function handleWeekStartChange(value: number) {
    setWeekStart(value);
  }

  function handleDayStartHourChange(value: number) {
    setDayStartHourState(Math.min(value, dayEndHour - 1));
  }

  function handleDayEndHourChange(value: number) {
    setDayEndHourState(Math.max(value, dayStartHour + 1));
  }

  const { data: connectionsData, isLoading: connectionsLoading } = useQuery({
    queryKey: ['calendar-connections'],
    queryFn: () => calendarApi.listConnections(),
    enabled: activeTab === 'calendar',
  });
  const connections = connectionsData?.connections ?? [];

  // Each provider's synced events land in a calendar of its own, whose colour they're drawn in.
  const { data: calendarsData } = useQuery({
    queryKey: ['calendars'],
    queryFn: () => calendarApi.listCalendars(),
    enabled: activeTab === 'calendar',
  });
  const providerCalendar = (provider: ConnectionProvider) =>
    calendarsData?.calendars.find((c) => c.kind === 'connection' && c.source === provider);

  const recolor = useMutation({
    mutationFn: ({ id, color }: { id: string; color: string }) => calendarApi.updateCalendar(id, { color }),
    onSettled: () => qc.invalidateQueries({ queryKey: ['calendars'] }),
    onError: () => toastError('Could not change the colour. Please try again.'),
  });

  const connectGoogle = useMutation({
    mutationFn: () => calendarApi.connectGoogle(),
    onSuccess: ({ authUrl }) => { window.location.href = authUrl; },
    onError: (err) => toastError(connectFailureMessage('google', err)),
  });

  const connectOutlook = useMutation({
    mutationFn: () => calendarApi.connectOutlook(),
    onSuccess: ({ authUrl }) => { window.location.href = authUrl; },
    onError: (err) => toastError(connectFailureMessage('outlook', err)),
  });

  const connectApple = useMutation({
    mutationFn: (req: CreateAppleConnectionRequest) => calendarApi.connectApple(req),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['calendar-connections'] });
      // Connecting makes the account's calendar, and with it the colour swatch.
      qc.invalidateQueries({ queryKey: ['calendars'] });
      setShowAppleModal(false);
    },
    onError: (err) => toastError(connectFailureMessage('apple', err)),
  });

  const connectYahoo = useMutation({
    mutationFn: (req: CreateYahooConnectionRequest) => calendarApi.connectYahoo(req),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['calendar-connections'] });
      qc.invalidateQueries({ queryKey: ['calendars'] });
      setShowYahooModal(false);
    },
    onError: (err) => toastError(connectFailureMessage('yahoo', err)),
  });

  const disconnect = useMutation({
    mutationFn: (id: string) => calendarApi.disconnectConnection(id),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['calendar-connections'] }),
  });

  const syncCal = useMutation({
    mutationFn: (id: string) => calendarApi.triggerSync(id),
    onSuccess: ({ eventsSynced }) => {
      toastSuccess(`Synced ${eventsSynced} event${eventsSynced === 1 ? '' : 's'}`);
      qc.invalidateQueries({ queryKey: ['events'] });
      // A first sync makes the provider's calendar, and with it the colour swatch.
      qc.invalidateQueries({ queryKey: ['calendars'] });
    },
    // The server says why (a refused password, an unreachable server), so pass it on.
    onError: (err) => toastError(
      err instanceof Error && err.message.trim() ? `Sync failed: ${err.message.trim()}` : 'Sync failed. Please try again.',
    ),
  });

  // ── Populate form when data arrives ───────────────────────────────────────
  useEffect(() => {
    if (!details && !user) return;
    if (details) {
      setEmailMarketing(details.emailPreferences?.marketing ?? false);
      setEmailGeneral(details.emailPreferences?.general ?? true);
      setEmailUpdates(details.emailPreferences?.updates ?? true);
      setEmailCritical(details.emailPreferences?.critical ?? true);
    }
  }, [details, user]);

  // ── Save mutation ──────────────────────────────────────────────────────────
  const save = useMutation({
    mutationFn: (req: UpdateProfileRequest) => authApi.updateProfileDetails(req),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['profile-details'] });
    },
  });

  const themeLocked = useLocked('appearance.theme');
  const aiProviderLocked = useLocked('ai.provider');

  function handleThemeSelect(themeId: string) {
    applyTheme(themeId as ThemeChoice);
    save.mutate({ theme: themeId });
  }

  function handleNotificationsSave() {
    save.mutate({
      emailPreferences: {
        marketing: emailMarketing,
        general: emailGeneral,
        updates: emailUpdates,
        critical: emailCritical,
      },
    });
  }

  /**
   * Deleting the account has to take the local copies with it. The server row
   * going away leaves this device holding the decrypted identity key, the
   * search index (which is plaintext content, in IndexedDB) and the cached
   * image bytes — all of it readable by whoever opens the browser next, and
   * none of it reachable once the account can no longer sign in to clear it.
   *
   * Local cleanup runs even if a step throws: `authApi.deleteAccount` has
   * already succeeded by then, so there is no account to keep the data for and
   * failing here would strand it. The redirect is `replace` so Back cannot
   * return to a settings page for an account that no longer exists.
   */
  const deleteAccount = useMutation({
    mutationFn: () => authApi.deleteAccount(),
    onSuccess: async () => {
      setShowDeleteDialog(false);
      clearSession();
      clearDriveImageCache();
      // Decrypted Live Photo clips (issue #316). Imported here rather than at the top so the
      // shell does not carry Drive's Live Photo code into every route.
      void import('@/lib/livePhotos/clipLoader').then((m) => m.resetLiveClipCache());
      await clearSearchIndex().catch(() => {});
      await import('@/lib/offlineFiles').then((m) => m.forgetOfflineFiles());
      await stopPush(false);
      // The React Query cache is deliberately left alone, as sign-out leaves
      // it: clearing it makes every mounted query on the shell refetch, and
      // with the tokens already gone each one 401s into the client's own
      // redirect-to-sign-in — racing the redirect below.
      toastSuccess('Your account has been deleted.');
      router.replace('/');
    },
    onError: () => {
      toastError('Could not delete your account. Please try again.');
    },
  });

  function handleDeleteAccount() {
    deleteAccount.mutate();
  }

  function handleSearchSyncToggle(disabled: boolean) {
    setSearchSyncDisabled(disabled);
  }

  async function handleRebuildIndex() {
    if (!user?.id) return;
    setRebuildingIndex(true);
    setRebuildProgress(null);

    try {
      const total = await rebuildSearchIndex(user.id, setRebuildProgress);
      if (total === 0) {
        toastSuccess('Search index rebuilt — nothing to index yet.');
      } else {
        toastSuccess(`Search index rebuilt — ${total} item${total === 1 ? '' : 's'} indexed.`);
      }

      // A rebuild is the user asserting this device's index is the good one, so
      // it overrides the stored snapshot rather than deferring to it. Without
      // the force the upload would lose to whatever version is on the server —
      // very possibly the broken index they just rebuilt to escape.
      //
      // This runs for an empty rebuild too: leaving the old snapshot up there
      // means the next pull imports it straight back over the index we just
      // emptied, so deleted documents keep turning up in search.
      try {
        await forceUploadSnapshot(user.id);
      } catch {
        // The local rebuild succeeded, which is what was asked for. Sharing
        // it can wait for the next background sync.
      }
    } catch {
      toastError('Failed to rebuild search index. Please try again.');
    } finally {
      setRebuildingIndex(false);
      setRebuildProgress(null);
    }
  }

  if (isLoading) {
    return (
      <div className={styles.loading}>
        <Loader2 size={24} className={styles.spinner} />
      </div>
    );
  }

  return (
    <div className={styles.page}>
      {/* ── Header ──────────────────────────────────────────────────────── */}
      <div className={styles.header}>
        <button className={styles.backBtn} onClick={() => router.back()} type="button">
          <ArrowLeft size={16} />
          Back
        </button>
        <h1 className={styles.heading}>Settings</h1>

        {/* Generated from the preference registry: a new preference is findable when registered. */}
        <SettingsSearch onOpenTab={setActiveTab} />

        {/* ── Tab bar ─────────────────────────────────────────────────── */}
        <div className={styles.tabBar}>
          {TABS.map((tab) => (
            <button
              key={tab.id}
              className={`${styles.tabBtn} ${activeTab === tab.id ? styles.tabBtnActive : ''}`}
              onClick={() => setActiveTab(tab.id)}
              type="button"
            >
              {tab.label}
            </button>
          ))}
        </div>
      </div>

      {/* ── AI Assistant tab ────────────────────────────────────────────── */}
      {activeTab === 'ai' && (
        <div className={styles.content}>
          <section className={styles.section}>
            <h2 className={styles.sectionTitle}>AI assistant</h2>

            <p className={styles.hint}>
              Used by every AI feature in Neutrino — generating diagrams, exploring a sheet,
              writing slides, reading text out of a photo. The key stays in this browser and is
              sent with each request; the server keeps no key of its own.
            </p>

            <div className={styles.formGroup}>
              <label htmlFor="settings-provider" className={styles.formLabel}>Provider</label>
              <select id="settings-provider"
                className={styles.formInput}
                value={aiProvider}
                disabled={aiProviderLocked}
                onChange={(e) => { aiDraftEdited.current = true; setAiProvider(e.target.value as AiSettings['provider']); }}
              >
                <option value="gemini">Google Gemini (free tier available)</option>
                <option value="claude">Anthropic Claude</option>
                <option value="openai">OpenAI (GPT-4o)</option>
              </select>
              <InheritedNote prefKey="ai.provider" />
            </div>

            <div className={styles.formGroup}>
              <label htmlFor="settings-api-key" className={styles.formLabel}>API key</label>
              <input id="settings-api-key"
                className={styles.formInput}
                type="password"
                value={aiApiKey}
                onChange={(e) => { aiDraftEdited.current = true; setAiApiKey(e.target.value); }}
                placeholder="Required"
                autoComplete="off"
              />
              <p className={styles.hint}>
                {aiProvider === 'gemini'
                  ? 'Gemini has a free tier, but it still needs a key — creating one is free: '
                  : 'Create a key here: '}
                <a href={AI_KEY_PAGES[aiProvider].url} target="_blank" rel="noopener noreferrer">
                  {AI_KEY_PAGES[aiProvider].label}
                </a>
              </p>
            </div>

            <div className={styles.saveBar}>
              <button
                type="button"
                className={styles.saveBtn}
                onClick={handleAiSave}
              >
                {aiSaved ? <><Check size={15} /> Saved</> : 'Save AI settings'}
              </button>
            </div>
          </section>
        </div>
      )}

      {/* ── Appearance tab ──────────────────────────────────────────────── */}
      {activeTab === 'appearance' && (
        <div className={styles.content}>
          <section className={styles.section}>
            <h2 className={styles.sectionTitle}>Appearance</h2>

            <div className={styles.formGroup}>
              <div className={styles.settingInfo}>
                <div className={styles.settingName}>Look</div>
                <div className={styles.settingDesc}>The shape of the interface — how its regions, buttons and menus are drawn. Try a new look; you can switch back at any time</div>
              </div>
              <LookPicker />
            </div>

            <div className={styles.formGroup}>
              <div className={styles.settingInfo}>
                <div className={styles.settingName}>Theme</div>
                <div className={styles.settingDesc}>Choose the color scheme for the interface — selecting a theme applies and saves it immediately</div>
              </div>
              {/* A locked theme still shows the grid, disabled, so it is clear what is set and by whom. */}
              <fieldset className={styles.lockable} disabled={themeLocked}>
                <ThemeGrid onSelect={handleThemeSelect} />
              </fieldset>
              <InheritedNote prefKey="appearance.theme" />
            </div>

            <div className={styles.formGroup}>
              <DisplaySettings />
            </div>

            <div className={styles.formGroup}>
              <SidebarSettings />
            </div>

            <div className={styles.formGroup}>
              <ToolbarSettings />
            </div>

            {save.isError && (
              <span className={styles.saveError}>Failed to save. Please try again.</span>
            )}
          </section>
        </div>
      )}

      {/* ── Notifications tab ───────────────────────────────────────────── */}
      {activeTab === 'notifications' && (
        <div className={styles.content}>
          <PushSection />

          <section className={styles.section}>
            <h2 className={styles.sectionTitle}>Email notifications</h2>
            <div className={styles.checkList}>
              {[
                {
                  id: 'critical',
                  label: 'Critical alerts',
                  desc: 'Security issues, account actions that require your attention',
                  checked: emailCritical,
                  onChange: setEmailCritical,
                },
                {
                  id: 'general',
                  label: 'General',
                  desc: 'Activity summaries, comments, and mentions',
                  checked: emailGeneral,
                  onChange: setEmailGeneral,
                },
                {
                  id: 'updates',
                  label: 'Product updates',
                  desc: 'New features, improvements, and release notes',
                  checked: emailUpdates,
                  onChange: setEmailUpdates,
                },
                {
                  id: 'marketing',
                  label: 'Marketing',
                  desc: 'Tips, promotions, and special offers',
                  checked: emailMarketing,
                  onChange: setEmailMarketing,
                },
              ].map(({ id, label, desc, checked, onChange }) => (
                <label key={id} className={styles.checkRow}>
                  <input
                    type="checkbox"
                    className={styles.checkbox}
                    checked={checked}
                    onChange={(e) => onChange(e.target.checked)}
                  />
                  <div className={styles.checkInfo}>
                    <div className={styles.checkLabel}>{label}</div>
                    <div className={styles.checkDesc}>{desc}</div>
                  </div>
                </label>
              ))}
            </div>

            <div className={styles.saveBar}>
              {save.isError && (
                <span className={styles.saveError}>Failed to save. Please try again.</span>
              )}
              <button
                type="button"
                className={styles.saveBtn}
                onClick={handleNotificationsSave}
                disabled={save.isPending}
              >
                {save.isPending ? (
                  <><Loader2 size={15} className={styles.spinner} /> Saving…</>
                ) : (
                  'Save notifications'
                )}
              </button>
            </div>
          </section>
        </div>
      )}

      {/* ── Calendar tab ────────────────────────────────────────────────── */}
      {activeTab === 'calendar' && (
        <div className={styles.content}>
          <section className={styles.section}>
            <h2 className={styles.sectionTitle}>General</h2>
            <div className={styles.settingRow}>
              <div className={styles.settingInfo}>
                <div className={styles.settingName}>Start of week</div>
                <div className={styles.settingDesc}>First day shown in month and week views</div>
              </div>
              <div className={styles.segmented}>
                {WEEK_START_OPTIONS.map((opt) => (
                  <button
                    key={opt.value}
                    type="button"
                    className={`${styles.segmentedBtn} ${weekStart === opt.value ? styles.segmentedBtnActive : ''}`}
                    onClick={() => handleWeekStartChange(opt.value)}
                  >
                    {opt.label}
                  </button>
                ))}
              </div>
            </div>

            <div className={styles.settingRow}>
                  <div className={styles.settingInfo}>
                    <div className={styles.settingName}>Day starts at</div>
                    <div className={styles.settingDesc}>First visible hour in the week view</div>
                  </div>
                  <select
                    className={styles.formInput}
                    style={{ width: 140 }}
                    value={dayStartHour}
                    onChange={(e) => handleDayStartHourChange(Number(e.target.value))}
                  >
                    {DAY_START_OPTIONS.filter((o) => o.value < dayEndHour).map((opt) => (
                      <option key={opt.value} value={opt.value}>{opt.label}</option>
                    ))}
                  </select>
                </div>

                <div className={styles.settingRow}>
                  <div className={styles.settingInfo}>
                    <div className={styles.settingName}>Day ends at</div>
                    <div className={styles.settingDesc}>Last visible hour in the week view</div>
                  </div>
                  <select
                    className={styles.formInput}
                    style={{ width: 140 }}
                    value={dayEndHour}
                    onChange={(e) => handleDayEndHourChange(Number(e.target.value))}
                  >
                    {DAY_END_OPTIONS.filter((o) => o.value > dayStartHour).map((opt) => (
                      <option key={opt.value} value={opt.value}>{opt.label}</option>
                    ))}
                  </select>
                </div>
          </section>

          <HolidaysSection />

          <SavedPlacesSection />

          <CalendarAppsSection />

          <section className={styles.section}>
            <h2 className={styles.sectionTitle}>Connected Calendars</h2>
            <p className={styles.sectionDesc}>
              Connect external calendar providers to sync events automatically.
            </p>
            {connectionsLoading ? (
              <Spinner size="sm" />
            ) : (
              <div className={styles.connectionList}>
                {(['google', 'outlook', 'apple', 'yahoo'] as ConnectionProvider[]).map((provider) => {
                  const conn = connections.find((c) => c.provider === provider);
                  const calendar = providerCalendar(provider);
                  return (
                    <ConnectionRow
                      key={provider}
                      provider={provider}
                      connection={conn}
                      calendar={calendar}
                      onConnect={() => {
                        if (provider === 'google') connectGoogle.mutate();
                        else if (provider === 'outlook') connectOutlook.mutate();
                        else if (provider === 'yahoo') setShowYahooModal(true);
                        else setShowAppleModal(true);
                      }}
                      onDisconnect={() => conn && disconnect.mutate(conn.id)}
                      onSync={() => conn && syncCal.mutate(conn.id)}
                      onRecolor={(color) => calendar && recolor.mutate({ id: calendar.id, color })}
                      isSyncing={syncCal.isPending}
                      isDisconnecting={disconnect.isPending}
                    />
                  );
                })}
              </div>
            )}
          </section>
        </div>
      )}

      {/* ── Account tab ─────────────────────────────────────────────────── */}
      {activeTab === 'account' && (
        <div className={styles.content}>
          {/* ── Identity ─────────────────────────────────────────────── */}
          <section className={styles.section}>
            <h2 className={styles.sectionTitle}>Account</h2>

            <div className={styles.formGroup}>
              <label htmlFor="settings-email" className={styles.formLabel}>Email</label>
              <input id="settings-email"
                className={styles.formInput}
                type="email"
                value={user?.email ?? ''}
                readOnly
                disabled
              />
            </div>

            <div className={styles.settingRow}>
              <div className={styles.settingInfo}>
                <div className={styles.settingName}>Your details</div>
                <div className={styles.settingDesc}>
                  Display name, avatar, bio, locale and social links are on your profile.
                </div>
              </div>
              {/* `Link`, not a bare `<a>`: a full page load would drop the
                  unlocked encryption key held in memory for this session. */}
              <Link className={styles.outlineBtn} href="/profile">
                Edit profile<ChevronRight size={13} />
              </Link>
            </div>
          </section>

          <ExportSection />

          {/* ── Danger zone ─────────────────────────────────────────── */}
          <section className={styles.section}>
            <div className={styles.dangerZone}>
              <h2 className={styles.dangerTitle}>Danger zone</h2>
              <p className={styles.dangerDesc}>
                Delete your account and all associated data. Your account stops working
                straight away and is permanently erased after 30 days.
              </p>
              <button
                type="button"
                className={styles.dangerBtn}
                onClick={() => setShowDeleteDialog(true)}
              >
                Delete account
              </button>
            </div>
          </section>
        </div>
      )}

      {/* ── Security tab ────────────────────────────────────────────────── */}
      {activeTab === 'security' && (
        <div className={styles.content}>
          {/* ── Change password ─────────────────────────────────────── */}
          <section className={styles.section}>
            <h2 className={styles.sectionTitle}>Change password</h2>
            {/* TODO: wire to POST /api/v1/auth/change-password once endpoint is available */}
            <div className={styles.comingSoon}>
              Password change is coming soon. Please contact support if you need to reset your password.
            </div>
          </section>

          {/* ── Encryption key ──────────────────────────────────────── */}
          <section className={styles.section}>
            <h2 className={styles.sectionTitle}>Encryption key</h2>

            <div className={styles.settingRow}>
              <div className={styles.settingInfo}>
                <div className={styles.settingName}>End-to-end encryption</div>
                <div className={styles.settingDesc}>
                  {keyStatus === 'unlocked'
                    ? 'Your encryption key is set up and unlocked on this device'
                    : keyStatus === 'locked'
                      ? 'Your encryption key is set up but locked on this device — unlock it to read and edit encrypted files'
                      : keyStatus === 'needs-device'
                        ? 'Your account has an encryption key, but this device does not have a copy — restore it from your recovery kit or another device'
                        : keyStatus === 'none'
                          ? 'No encryption key yet — files uploaded here will not be end-to-end encrypted'
                          : 'Checking…'}
                </div>
              </div>
              {keyStatus === 'unlocked' && <ShieldCheck size={20} color="var(--color-success, #16a34a)" />}
              {keyStatus === 'locked' && <ShieldAlert size={20} color="var(--color-warning, #d97706)" />}
              {keyStatus === 'none' && <ShieldX size={20} color="var(--color-warning, #d97706)" />}
            </div>

            {keyFingerprint && (
              <div className={styles.settingRow}>
                <div className={styles.settingInfo}>
                  <div className={styles.settingName}>Key fingerprint</div>
                  <div className={styles.settingDesc}>
                    Read this aloud to someone sharing a file with you, so they can confirm they
                    are encrypting it to your key and not to one substituted along the way.
                  </div>
                  <div className={styles.fingerprint}>{keyFingerprint}</div>
                </div>
              </div>
            )}

            {keyStatus === 'unlocked' && (
              <div className={styles.keyActions}>
                <button type="button" className={styles.outlineBtn} onClick={handleExportKey}>
                  Export key
                </button>
              </div>
            )}

            {/* All three hand off to `E2EEUnlockGate`, which owns every way a
                key gets made, opened or restored. Creating one here would mint a
                second identity and orphan every file sealed to the first. */}
            {keyStatus === 'locked' && (
              <div className={styles.keyActions}>
                <button type="button" className={styles.saveBtn} onClick={requestEncryptionGate}>
                  Unlock key
                </button>
              </div>
            )}

            {keyStatus === 'needs-device' && (
              <div className={styles.keyActions}>
                <button type="button" className={styles.saveBtn} onClick={requestEncryptionGate}>
                  Restore key on this device
                </button>
              </div>
            )}

            {keyStatus === 'none' && (
              <div className={styles.keyActions}>
                <button type="button" className={styles.saveBtn} onClick={requestEncryptionGate}>
                  Set up encryption
                </button>
              </div>
            )}

            {/* ── Managing the key ─────────────────────────────────── */}
            <h3 className={styles.sectionTitle}>Your key</h3>
            <p className={styles.hint}>
              Your key is created on this device and never sent to us — not even encrypted. That
              means we cannot reset it: your recovery kit is the only way back if you lose every
              device that holds it.
            </p>
            {user && (
              <KeyManagementPanel
                userId={user.id}
                unlocked={keyStatus === 'unlocked'}
                onForgotten={() => {
                  setKeyStatus('needs-device');
                  setKeyFingerprint('');
                }}
              />
            )}

            {showExportKey && (
              <div className={styles.formGroup}>
                <label htmlFor="settings-your-encryption-key-keep-this-secret" className={styles.formLabel}>Your encryption key — keep this secret</label>
                <div className={styles.keyExportRow}>
                  <textarea id="settings-your-encryption-key-keep-this-secret"
                    className={styles.keyExportBox}
                    value={exportedKeyJson}
                    readOnly
                    rows={3}
                  />
                  <button type="button" className={styles.outlineBtn} onClick={handleCopyExportedKey}>
                    {keyCopied ? <><Check size={14} /> Copied</> : <><Copy size={14} /> Copy</>}
                  </button>
                </div>
                <p className={styles.hint}>
                  Store this key somewhere safe. Anyone who has it can decrypt your encrypted files.
                </p>
              </div>
            )}

            <div className={styles.formGroup}>
              <label htmlFor="settings-import-key-from-another-device" className={styles.formLabel}>Import key from another device</label>
              <textarea id="settings-import-key-from-another-device"
                className={styles.keyExportBox}
                placeholder='Paste exported key JSON here…'
                value={importKeyValue}
                onChange={(e) => { setImportKeyValue(e.target.value); setImportKeyError(''); }}
                rows={3}
              />
              {importKeyError && <span className={styles.saveError}>{importKeyError}</span>}
            </div>

            <div className={styles.saveBar}>
              <button
                type="button"
                className={styles.saveBtn}
                onClick={handleImportKey}
                disabled={!importKeyValue.trim()}
              >
                {importKeySaved
                  ? <><Check size={14} /> Key imported</>
                  : <><Upload size={14} /> Import key</>}
              </button>
            </div>
          </section>

          {/* ── Connected apps, such as Claude ───────────────────────── */}
          <ConnectedAppsSection />

          {/* ── Access tokens (#361) ────────────────────────────────── */}
          <AccessTokensSection keyUnlocked={keyStatus === 'unlocked'} />
        </div>
      )}

      {/* ── Keyboard tab ────────────────────────────────────────────────── */}
      {activeTab === 'keyboard' && (
        <div className={styles.content}>
          <KeyboardSettings />
        </div>
      )}

      {/* ── Advanced tab ────────────────────────────────────────────────── */}
      {activeTab === 'advanced' && (
        <div className={styles.content}>
          <section className={styles.section}>
            <h2 className={styles.sectionTitle}>Search</h2>

            <label className={styles.checkRow}>
              <input
                type="checkbox"
                className={styles.checkbox}
                checked={searchSyncDisabled}
                onChange={(e) => handleSearchSyncToggle(e.target.checked)}
              />
              <div className={styles.checkInfo}>
                <div className={styles.checkLabel}>Disable search index syncing</div>
                <div className={styles.checkDesc}>
                  Stop syncing the encrypted search index to other devices. The local index
                  will still work on this device.
                </div>
              </div>
            </label>
          </section>

          <section className={styles.section}>
            <h2 className={styles.sectionTitle}>Photos</h2>

            <label className={styles.checkRow}>
              <input
                type="checkbox"
                className={styles.checkbox}
                checked={autoFaceDetect}
                onChange={(e) => setAutoFaceDetect(e.target.checked)}
              />
              <div className={styles.checkInfo}>
                <div className={styles.checkLabel}>Find the people in my photos</div>
                <div className={styles.checkDesc}>
                  While Photos is open, this device looks for faces and groups them by person. Your photos
                  never leave it unencrypted, and the names are encrypted too.
                </div>
              </div>
            </label>
          </section>

          <section className={styles.section}>
            <h2 className={styles.sectionTitle}>Index maintenance</h2>
            <div className={styles.settingRow}>
              <div className={styles.settingInfo}>
                <div className={styles.settingName}>Rebuild search index</div>
                <div className={styles.settingDesc}>
                  Wipes the local search index and schedules a full re-index. Use this if
                  search results seem stale or incomplete.
                </div>
              </div>
              <button
                type="button"
                className={styles.outlineBtn}
                onClick={handleRebuildIndex}
                disabled={rebuildingIndex}
              >
                {rebuildingIndex
                  ? rebuildProgress
                    ? <><Loader2 size={14} className={styles.spinner} /> {rebuildProgress.done}/{rebuildProgress.total}</>
                    : <><Loader2 size={14} className={styles.spinner} /> Starting…</>
                  : 'Rebuild index'}
              </button>
            </div>
          </section>

          {/* ── About ────────────────────────────────────────────────── */}
          <section className={styles.section}>
            <h2 className={styles.sectionTitle}>About</h2>
            <div className={styles.settingRow}>
              <div className={styles.settingInfo}>
                <div className={styles.settingName}>Version</div>
                <div className={styles.settingDesc}>
                  The version of Neutrino this browser is running — quote it when reporting a bug.
                </div>
                {/* Only a released image carries a version; a build made
                    outside a container says so instead of inventing one. */}
                <div className={styles.fingerprint}>
                  {APP_VERSION ? `v${APP_VERSION}` : 'Development build'}
                </div>
              </div>
            </div>

            {/* Only when the build could name the commit it came from —
                see `lib/version.ts`. */}
            {BUILD_ID && (
              <div className={styles.settingRow}>
                <div className={styles.settingInfo}>
                  <div className={styles.settingName}>Build</div>
                  <div className={styles.settingDesc}>
                    The commit this build was made from.
                  </div>
                  <div className={styles.fingerprint}>{BUILD_ID}</div>
                </div>
              </div>
            )}
          </section>
        </div>
      )}

      {/* ── Apple CalDAV connect modal ───────────────────────────────────── */}
      {showAppleModal && (
        <AppleConnectModal
          onClose={() => setShowAppleModal(false)}
          onConnect={(req) => connectApple.mutate(req)}
          isPending={connectApple.isPending}
        />
      )}
      {showYahooModal && (
        <YahooConnectModal
          onClose={() => setShowYahooModal(false)}
          onConnect={(req) => connectYahoo.mutate(req)}
          isPending={connectYahoo.isPending}
        />
      )}

      {/* ── Delete account confirmation dialog ──────────────────────────── */}
      {showDeleteDialog && (
        <div className={styles.overlay} onClick={() => { if (!deleteAccount.isPending) setShowDeleteDialog(false); }}>
          <div className={styles.dialog} role="dialog" aria-modal="true" aria-labelledby="delete-account-title" onClick={(e) => e.stopPropagation()}>
            <h2 id="delete-account-title" className={styles.dialogTitle}>Delete your account?</h2>
            {/* Says 30 days because that is what the server enforces —
                `PURGE_GRACE_DAYS` in `src/auth/service.rs` and its twin in
                `worker/src/purge.rs`. Change those and this has to follow. */}
            <p className={styles.dialogBody}>
              You will be signed out immediately and your account will stop working.
              After 30 days it is permanently erased, along with all your files and
              all associated data — that step cannot be undone. Until then, an
              administrator can restore it for you.
            </p>
            <div className={styles.dialogActions}>
              <button
                type="button"
                className={styles.dialogCancelBtn}
                onClick={() => setShowDeleteDialog(false)}
                disabled={deleteAccount.isPending}
              >
                Cancel
              </button>
              <button
                type="button"
                className={styles.dialogConfirmBtn}
                onClick={handleDeleteAccount}
                disabled={deleteAccount.isPending}
              >
                {deleteAccount.isPending
                  ? <><Loader2 size={14} className={styles.spinner} /> Deleting…</>
                  : 'Delete account'}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
