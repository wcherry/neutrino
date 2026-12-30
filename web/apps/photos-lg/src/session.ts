import {
  activeEntry, decryptFileKey, deserializeKeyring, entryForVersion, initSodium, isSealedThumbnail, openKeyFile, openThumbnail,
  serializeKeyring, wipeKeyring, type ArchivedKey, type Keyring, type SerializedKeyring, type TvPairingPackage,
} from '@neutrino/e2e-crypto';
import { Vault } from './vault';

export const CLIENT_ID = 'neutrino-photos-lg';
const REDIRECT = 'neutrino://oauth/callback';
/** Refresh a token this close to its end before using it. */
const SKEW_MILLIS = 60_000;
const REQUEST_MILLIS = 15_000;

export class HttpError extends Error {
  constructor(readonly status: number) { super(`The server answered ${status}.`); this.name = 'HttpError'; }
}
/** The server refused this TV's session: it was removed from the account, or expired. */
export class SessionEnded extends Error {
  constructor() { super('This TV is no longer signed in.'); this.name = 'SessionEnded'; }
}
export class SetupError extends Error {}
const KEY_NOT_CURRENT = 'The key on your phone is not your account’s current key. Check Settings › Encryption in Photos on your phone, then try again.';
const UNREACHABLE = 'Couldn’t reach the server. Check this TV’s internet connection, then try again.';

interface Tokens { access: string; refresh: string; expiresAt: number }
export interface Saved { v: 1; serverUrl: string; tokens: Tokens; keyring: SerializedKeyring }

function claims(token: string): { sub?: string; email?: string } {
  try {
    const bytes = Uint8Array.from(atob(token.split('.')[1].replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0));
    return JSON.parse(new TextDecoder().decode(bytes));
  } catch { return {}; }
}

/** A whole answer: nothing is handed over until its last byte is here. */
class Reply {
  constructor(readonly status: number, readonly bytes: Uint8Array, readonly headers: Headers) {}
  get ok(): boolean { return this.status >= 200 && this.status < 300; }
  json(): unknown { return JSON.parse(new TextDecoder().decode(this.bytes)); }
}

export class Stalled extends Error {}

export interface SealedFile { key: string | null; version: number; body: Uint8Array }

/** Gives up when nothing has arrived for a while, before the answer or part-way through it: a slow file is fine, a silent one is not. */
async function send(url: string, init: RequestInit = {}): Promise<Reply> {
  const stop = new AbortController();
  let late: ReturnType<typeof setTimeout> | undefined, giveUp!: (e: Error) => void;
  const silence = new Promise<never>((_, reject) => { giveUp = reject; });
  const heard = () => {
    clearTimeout(late);
    late = setTimeout(() => { giveUp(new Stalled('The server stopped answering.')); stop.abort(); }, REQUEST_MILLIS);
  };
  const receive = async () => {
    const response = await fetch(url, { ...init, signal: stop.signal, cache: 'no-store' });
    const parts: Uint8Array[] = [], reader = response.body?.getReader();
    for (;;) {
      heard();
      const next = await reader?.read();
      if (!next || next.done) break;
      parts.push(next.value);
    }
    const bytes = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
    let at = 0;
    for (const part of parts) { bytes.set(part, at); at += part.length; }
    return new Reply(response.status, bytes, response.headers);
  };
  heard();
  try { return await Promise.race([receive(), silence]); } finally { clearTimeout(late); }
}

async function requestTokens(serverUrl: string, fields: Record<string, string>, deviceName?: string): Promise<Tokens> {
  const response = await send(`${serverUrl}/api/v1/oauth/token`, {
    method: 'POST', body: new URLSearchParams({ ...fields, client_id: CLIENT_ID }), headers: deviceName ? { 'X-Device-Name': deviceName } : {},
  });
  if (!response.ok) throw new HttpError(response.status);
  const t = response.json() as { access_token: string; refresh_token: string; expires_in: number };
  return { access: t.access_token, refresh: t.refresh_token, expiresAt: Date.now() + t.expires_in * 1000 };
}

/** A header carries ASCII only; the server shows this in the account's device list. */
export const headerSafe = (name: string) => name.normalize('NFKD').replace(/[^\x20-\x7e]/g, '').trim().slice(0, 100) || 'LG TV';

/**
 * This TV's place in the account: the session, the keyring, and requests made with them. Held in
 * memory until `save`, so nothing is stored before the person at the TV has confirmed the account.
 */
export class Session {
  private refreshing: Promise<void> | null = null;
  private stored: Vault<Saved> | null = null;
  /** Told once, when the server ends the session. By then this TV has forgotten the account. */
  onEnded: () => void = () => {};

  private constructor(readonly serverUrl: string, private tokens: Tokens, private ring: Keyring) {}

  get userId(): string { return this.ring.userId; }
  get email(): string { return claims(this.tokens.access).email ?? this.userId; }

  /** Redeems the phone's code and checks the keyring against the account. A failure leaves no session behind. */
  static async signIn(pkg: TvPairingPackage, deviceName: string): Promise<Session> {
    let tokens: Tokens;
    try {
      tokens = await requestTokens(pkg.serverUrl, {
        grant_type: 'authorization_code', code: pkg.code, code_verifier: pkg.codeVerifier, redirect_uri: REDIRECT,
      }, headerSafe(deviceName));
    } catch (e) {
      throw new SetupError(e instanceof HttpError && e.status < 500 ? 'That code is no longer valid. Scan the new one.' : UNREACHABLE);
    }
    const session = new Session(pkg.serverUrl, tokens, pkg.keyring);
    try {
      if (claims(tokens.access).sub !== pkg.keyring.userId) throw new SetupError('The key on your phone belongs to a different account.');
      const published = await session.json<{ publicKey: string; version: number }>(`/auth/users/${pkg.keyring.userId}/public-key`)
        .catch((e) => { throw e instanceof HttpError && e.status === 404 ? new SetupError(KEY_NOT_CURRENT) : new SetupError(UNREACHABLE); });
      session.ring = current(pkg.keyring, published);
      return session;
    } catch (e) {
      await session.leave();
      throw e;
    }
  }

  static async restore(vault: Vault<Saved>): Promise<Session | null> {
    await initSodium();
    const saved = await vault.load();
    if (saved?.v !== 1) return null;
    const session = new Session(saved.serverUrl, saved.tokens, deserializeKeyring(saved.keyring));
    session.stored = vault;
    return session;
  }

  /** From here on this TV keeps the account, saving each new token as it comes. */
  async save(vault: Vault<Saved>): Promise<void> {
    await vault.save({ v: 1, serverUrl: this.serverUrl, tokens: this.tokens, keyring: serializeKeyring(this.ring) });
    this.stored = vault;
  }

  /** Adds the account's older keys, which open files from before a rotation. Safe to repeat. */
  async addOlderKeys(): Promise<void> {
    const file = await this.json<{ keys: ArchivedKey[] }>('/drive/key-file').catch((e) => { if (e instanceof HttpError && e.status === 404) return null; throw e; });
    if (!file) return;
    const missing = file.keys.filter((k) => !entryForVersion(this.ring, k.keyVersion));
    if (!missing.length) return;
    const now = new Date().toISOString();
    const entries = openKeyFile(missing, activeEntry(this.ring)).map((k) => ({ ...k, createdAt: now, retiredAt: now }));
    this.ring = { userId: this.ring.userId, entries: [...this.ring.entries, ...entries].sort((a, b) => a.version - b.version) };
    if (this.stored) await this.save(this.stored);
  }

  // ── Requests ──────────────────────────────────────────────────────────────

  /** With a bearer token; refreshed first if it is about to end, and once more on a 401. */
  async fetch(path: string, init: RequestInit = {}): Promise<Reply> {
    if (this.tokens.expiresAt - Date.now() < SKEW_MILLIS) await this.refresh();
    const used = this.tokens.access;
    const request = () => send(`${this.serverUrl}/api/v1${path}`, { ...init, headers: { ...init.headers, Authorization: `Bearer ${this.tokens.access}` } });
    // A stalled connection says nothing about the next one, and reading again is harmless.
    const once = () => request().catch((e) => { if (e instanceof Stalled && !init.method) return request(); throw e; });
    let response = await once();
    if (response.status === 401) {
      if (this.tokens.access === used) await this.refresh(true);
      response = await once();
    }
    if (!response.ok) throw new HttpError(response.status);
    return response;
  }

  async json<T>(path: string): Promise<T> { return (await this.fetch(path)).json() as T; }

  private refresh(force = false): Promise<void> {
    return this.refreshing ??= (async () => {
      try {
        this.tokens = await requestTokens(this.serverUrl, { grant_type: 'refresh_token', refresh_token: this.tokens.refresh });
      } catch (e) {
        // Only the server refusing the token ends the session. Being offline, busy or broken says nothing about it.
        if (e instanceof HttpError && e.status >= 400 && e.status < 500 && e.status !== 408 && e.status !== 429) {
          await this.forget();
          this.onEnded();
          throw new SessionEnded();
        }
        if (force || this.tokens.expiresAt <= Date.now()) throw e;
        return;
      }
      // Not a reason to fail the request it was for: the next refresh saves again.
      if (this.stored) await this.save(this.stored).catch((e) => console.error('session not saved', e));
    })().finally(() => { this.refreshing = null; });
  }

  // ── Files ─────────────────────────────────────────────────────────────────

  /** A Drive file as the server keeps it, with what opens it. */
  async sealedFile(id: string): Promise<SealedFile> {
    const ref = await this.keyOf(id);
    const { bytes: body } = await this.fetch(`/drive/files/${id}`);
    return { key: ref?.encryptedFileKey ?? null, version: ref?.keyVersion ?? 1, body };
  }

  /** An item's cover, opened with the file's key if it is sealed. The key comes with it, but not from an older server. */
  async cover(fileId: string, path: string): Promise<Uint8Array> {
    const { bytes, headers } = await this.fetch(path.replace(/^\/api\/v1/, ''));
    if (!isSealedThumbnail(bytes)) return bytes;
    const sent = headers.get('x-file-key');
    const key = sent ? { encryptedFileKey: sent, keyVersion: Number(headers.get('x-file-key-version') ?? 1) } : await this.keyOf(fileId);
    if (!key) throw new Error('This cover could not be decrypted.');
    return openThumbnail(bytes, this.openFileKey(key.encryptedFileKey, key.keyVersion ?? 1));
  }

  /** What the background service needs to fetch and open a file by itself. */
  async direct(id: string): Promise<{ url: string; token: string; key: Uint8Array | null }> {
    const ref = await this.keyOf(id);
    return { url: `${this.serverUrl}/api/v1/drive/files/${id}`, token: this.tokens.access, key: ref && this.openFileKey(ref.encryptedFileKey, ref.keyVersion ?? 1) };
  }

  /** For when the server has refused the one `direct` gave. */
  async newToken(): Promise<string> { await this.refresh(true); return this.tokens.access; }

  private async keyOf(id: string): Promise<{ encryptedFileKey: string; keyVersion?: number } | null> {
    return this.json<{ encryptedFileKey: string; keyVersion?: number }>(`/drive/files/${id}/key`)
      .catch((e) => { if (e instanceof HttpError && e.status === 404) return null; throw e; });
  }

  /** What decrypts it, or null for a file from before encryption. */
  fileKey({ key, version }: SealedFile): Uint8Array | null { return key === null ? null : this.openFileKey(key, version); }

  /** The named version first, then the rest: some files were filed under the wrong number. */
  private openFileKey(sealed: string, version: number): Uint8Array {
    const named = entryForVersion(this.ring, version);
    for (const entry of [...(named ? [named] : []), ...this.ring.entries.filter((e) => e !== named)]) {
      try { return decryptFileKey(sealed, entry.publicKey, entry.secretKey); } catch { /* not this one */ }
    }
    throw new Error(named ? 'This file could not be decrypted.' : `This file needs key version ${version}, which this TV does not have.`);
  }

  // ── Leaving ───────────────────────────────────────────────────────────────

  /** Ends the session on the server, as far as it can be reached, and forgets the account either way. */
  async leave(): Promise<void> {
    await send(`${this.serverUrl}/api/v1/oauth/revoke`, { method: 'POST', body: new URLSearchParams({ token: this.tokens.refresh }) }).catch(() => {});
    await this.forget();
  }

  private async forget(): Promise<void> {
    const vault = this.stored;
    this.stored = null;
    wipeKeyring(this.ring);
    this.tokens = { access: '', refresh: '', expiresAt: 0 };
    await vault?.erase();
  }
}

/**
 * The keyring, once its active key is known to be the one the account publishes. A phone can have
 * filed the right key under the wrong number; the directory's number wins.
 */
function current(ring: Keyring, published: { publicKey: string; version: number }): Keyring {
  const active = activeEntry(ring), key = Uint8Array.from(atob(published.publicKey.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0));
  if (key.length !== active.publicKey.length || key.some((b, i) => b !== active.publicKey[i])) throw new SetupError(KEY_NOT_CURRENT);
  if (published.version === active.version) return ring;
  if (entryForVersion(ring, published.version)) throw new SetupError(KEY_NOT_CURRENT);
  return { userId: ring.userId, entries: ring.entries.map((e) => (e === active ? { ...e, version: published.version } : e)).sort((a, b) => a.version - b.version) };
}

