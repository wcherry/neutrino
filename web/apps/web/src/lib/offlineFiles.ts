/**
 * Files without a connection (issue #391): Docs, Sheets and Notes read and save through here.
 *
 * With a connection it passes everything straight on. Without one, a file is read from the copy on
 * this device, and a save the server can't be reached for is put beside that copy and sent later. A
 * copy is made when the user keeps a file offline, and for a file that is open when the connection
 * goes, so its edits outlive the tab.
 *
 * Copies are encrypted as they are on the server (`@neutrino/offline`), and the server's own check on
 * a save's version is what finds a conflict; nothing here ever overwrites a newer file.
 */

import { getCopy, listCopies, updateCopy, clearCopies, type OfflineCopy, type UnsentSave } from '@neutrino/offline';
import { ApiClientError, isContentVersionConflict, isUnreachable, type ContentVersionCheck } from '@neutrino/api-core';
import {
  authApi, driveAutosaveCiphertext, driveReadBytes, encryptionApi, filesystemApi, storageApi,
  type FileInfo, type FileItem, type FileKeyResponse,
} from '@/lib/api';
import { activeKeyVersion, encryptFileKey, initSodium, loadKeyPair } from '@neutrino/e2e-crypto';

type Copy = OfflineCopy<FileInfo>;

/** This tab, as the owner of the edits it is holding. */
const TAB = globalThis.crypto?.randomUUID?.() ?? String(Math.random());

/** The save is on this device and not on the server. Nothing is lost, and nothing is done either. */
export class SavedOnDevice extends Error {
  constructor(readonly reason: unknown) { super('saved on this device'); }
}

// ── What is waiting ─────────────────────────────────────────────────────────

export interface OfflineSummary {
  /** Whether the server answered when it was last asked about these files, whatever the browser says. */
  reachable: boolean;
  files: { id: string; name: string; mimeType: string | null; kept: boolean; unsent: boolean; refused: boolean }[];
}

let summary: OfflineSummary = { reachable: true, files: [] };
const listeners = new Set<() => void>();
let currentUserId: string | null = null;

export const offlineSummary = {
  get: () => summary,
  subscribe: (listener: () => void) => {
    listeners.add(listener);
    return () => { listeners.delete(listener); };
  },
};

async function refreshSummary(): Promise<void> {
  const copies = currentUserId ? await listCopies<FileInfo>() : [];
  summary = {
    ...summary,
    files: copies.filter((c) => c.userId === currentUserId).map((c) => ({
      id: c.fileId, name: c.unsent?.rename ?? c.info.name, mimeType: c.info.mimeType,
      kept: c.kept, unsent: !!c.unsent, refused: !!c.unsent?.refused,
    })),
  };
  listeners.forEach((l) => l());
}

function setReachable(reachable: boolean): void {
  if (reachable === summary.reachable) return;
  summary = { ...summary, reachable };
  listeners.forEach((l) => l());
}

/** Storage may be refused altogether (private windows); then there are simply no copies. */
async function tryStore<T>(work: () => Promise<T>, otherwise: T): Promise<T> {
  if (typeof indexedDB === 'undefined') return otherwise;
  try {
    return await work();
  } catch (err) {
    console.warn('[offline] could not use this device’s storage', err);
    return otherwise;
  }
}

const copyFor = (fileId: string, userId: string | undefined) => tryStore(async () => {
  const copy = await getCopy<FileInfo>(fileId);
  return copy && copy.userId === userId ? copy : null;
}, null);

const toBuffer = (bytes: Uint8Array): ArrayBuffer =>
  bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;

// ── Reading ─────────────────────────────────────────────────────────────────

export interface FileSource {
  info: () => Promise<FileInfo>;
  /**
   * The stored bytes, encrypted as they are kept. Empty for a file that was never saved. `info` is
   * the details read before them, which they belong with.
   */
  bytes: (info: FileInfo) => Promise<Uint8Array>;
  /** Edits this device holds that are not in `bytes`: a whole newer body, made to that version. */
  unsent: { bytes: Uint8Array; rename?: string } | null;
}

/** What the server last gave for the files that are open, to make a copy from if the connection goes. */
const open = new Map<string, { info?: FileInfo; content?: Uint8Array; opens: number }>();

async function remember(fileId: string, userId: string | undefined, info: FileInfo, content: Uint8Array): Promise<void> {
  const known = open.get(fileId);
  if (known) Object.assign(known, { info, content });
  await tryStore(() => updateCopy<FileInfo>(fileId, (c) =>
    c && c.userId === userId && !c.unsent && info.contentVersion >= c.info.contentVersion
      ? { ...c, info, content: toBuffer(content) }
      : c), null);
}

/** The file as the server holds it. */
export function serverSource(fileId: string, userId?: string): FileSource {
  return {
    info: () => storageApi.getFileInfo(fileId),
    bytes: async (info) => {
      const content = await driveReadBytes(fileId);
      await remember(fileId, userId, info, content);
      return content;
    },
    unsent: null,
  };
}

function copySource(copy: Copy): FileSource {
  return {
    info: async () => copy.info,
    bytes: async () => new Uint8Array(copy.content),
    unsent: copy.unsent && { bytes: new Uint8Array(copy.unsent.content), rename: copy.unsent.rename },
  };
}

/**
 * Where an editor opens a file from. Edits this device has not sent come first, whether or not there
 * is a connection: the editor puts them back and saves, and that save finds out if the file has moved
 * on. Otherwise the server, or the copy here when it can't be reached.
 */
export async function openSource(fileId: string, userId: string | undefined): Promise<FileSource> {
  const copy = await copyFor(fileId, userId);
  if (copy?.unsent) {
    await tryStore(() => updateCopy<FileInfo>(fileId, (c) =>
      c?.unsent ? { ...c, unsent: { ...c.unsent, by: TAB, refused: false } } : c), null);
    void refreshSummary();
    const known = open.get(fileId);
    if (known) Object.assign(known, { info: copy.info, content: new Uint8Array(copy.content) });
    return copySource(copy);
  }
  const server = serverSource(fileId, userId);
  if (!copy) return server;
  let from = server;
  const orCopy = <T>(read: (source: FileSource) => Promise<T>) => async (): Promise<T> => {
    try {
      return await read(from);
    } catch (err) {
      if (from !== server || !isUnreachable(err)) throw err;
      from = copySource(copy);
      return read(from);
    }
  };
  return { info: orCopy((s) => s.info()), bytes: (info) => orCopy((s) => s.bytes(info))(), unsent: null };
}

/**
 * A file's details, for what is shown before it is opened. Asks who is signed in only once the server
 * can't be reached, as that is one more wait on every page otherwise.
 */
export async function readFileInfo(fileId: string): Promise<FileInfo> {
  try {
    return await storageApi.getFileInfo(fileId);
  } catch (err) {
    const copy = isUnreachable(err) ? await copyFor(fileId, (await authApi.getProfile()).id) : null;
    if (!copy) throw err;
    return copy.info;
  }
}

/** The file's sealed key: the server's, or the one with the copy here when it can't be reached. */
export async function readFileKey(fileId: string, userId: string): Promise<FileKeyResponse | null> {
  try {
    return await encryptionApi.getFileKey(fileId);
  } catch (err) {
    const copy = isUnreachable(err) ? await copyFor(fileId, userId) : null;
    if (!copy) throw err;
    return copy.key as FileKeyResponse;
  }
}

// ── Saving ──────────────────────────────────────────────────────────────────

export interface SaveTarget {
  fileId: string;
  userId: string | undefined;
  /** The name to upload the content under. */
  name: string;
  dek: Uint8Array;
  check: ContentVersionCheck | undefined;
  /** A new name for the file, to be given to it when an unsent save is sent from here. */
  rename?: string;
}

/**
 * Save with `send`, which hands over the encrypted bytes before sending them. When the server can't
 * be reached they are kept here and this throws `SavedOnDevice`: the editor still has unsaved work,
 * and should try again.
 */
export async function saveFile(
  target: SaveTarget,
  send: (onSealed: (cipherBytes: Uint8Array) => void) => Promise<FileItem>,
): Promise<FileItem> {
  const kept: { sealed?: Uint8Array } = {};
  try {
    const saved = await send((bytes) => { kept.sealed = bytes; });
    if (kept.sealed) await wasSaved(target.fileId, kept.sealed, saved);
    return saved;
  } catch (err) {
    if (kept.sealed && isUnreachable(err) && await hold(target, kept.sealed)) throw new SavedOnDevice(err);
    throw err;
  }
}

/** The server has `content`: the copy here follows, and has nothing left to send. */
async function wasSaved(fileId: string, content: Uint8Array, saved: FileItem | undefined, by = TAB): Promise<void> {
  if (!saved) return;
  const update = (info: FileInfo): FileInfo => ({ ...info, updatedAt: saved.updatedAt, contentVersion: saved.contentVersion });
  const known = open.get(fileId);
  if (known?.info) Object.assign(known, { info: update(known.info), content });
  let had = false;
  await tryStore(() => updateCopy<FileInfo>(fileId, (c) => {
    // Another tab's unsent edits are not in what was just saved.
    if (!c || (c.unsent && c.unsent.by !== by)) return c;
    had = !!c.unsent;
    return c.kept ? { ...c, info: update(c.info), content: toBuffer(content), unsent: null } : null;
  }), null);
  if (had) await refreshSummary();
}

function sealKey(dek: Uint8Array, userId: string): Copy['key'] | null {
  const pair = loadKeyPair(userId);
  if (!pair) return null;
  return { encryptedFileKey: encryptFileKey(dek, pair.publicKey), keyVersion: activeKeyVersion(userId) ?? undefined };
}

async function hold({ fileId, userId, name, dek, check, rename }: SaveTarget, sealed: Uint8Array): Promise<boolean> {
  if (!userId) return false;
  const unsent: UnsentSave = {
    content: toBuffer(sealed), name, rename, savedAt: Date.now(), by: TAB,
    basedOn: check?.expectedContentVersion, force: check?.force,
  };
  const known = open.get(fileId);
  const key = sealKey(dek, userId);
  const held = await tryStore(() => updateCopy<FileInfo>(fileId, (c) => {
    if (c) return c.userId === userId && (!c.unsent || c.unsent.by === TAB) ? { ...c, unsent } : c;
    if (!known?.info || !known.content || !key) return null;
    return { fileId, userId, info: known.info, key, content: toBuffer(known.content), kept: false, unsent };
  }), null);
  await refreshSummary();
  return held?.unsent === unsent;
}

/** Give up the edits held here for a file: the user chose the server's copy over them. */
export async function discardUnsent(fileId: string): Promise<void> {
  await tryStore(() => updateCopy<FileInfo>(fileId, (c) => (c?.kept ? { ...c, unsent: null } : null)), null);
  await refreshSummary();
}

// ── Keeping files ───────────────────────────────────────────────────────────

/** Whether this browser can open the app itself without a connection, and so any file kept here. */
export const canKeepOffline = () => typeof navigator !== 'undefined' && !!navigator.serviceWorker && typeof indexedDB !== 'undefined';

export async function keepOffline(fileId: string, userId: string, dek: Uint8Array): Promise<void> {
  await initSodium();
  const key = sealKey(dek, userId);
  if (!key) throw new Error('no key to keep this file with');
  const info = await storageApi.getFileInfo(fileId);
  const content = toBuffer(await driveReadBytes(fileId));
  await updateCopy<FileInfo>(fileId, (c) =>
    c?.unsent && c.userId === userId ? { ...c, kept: true } : { fileId, userId, info, key, content, kept: true, unsent: null });
  keepAppOffline();
  await refreshSummary();
}

export async function stopKeepingOffline(fileId: string): Promise<void> {
  // Edits that still have to be sent stay until they are.
  await updateCopy<FileInfo>(fileId, (c) => (c?.unsent ? { ...c, kept: false } : null));
  await refreshSummary();
}

/** Have the service worker fetch every part of the app, not only those already used. */
function keepAppOffline(): void {
  navigator.serviceWorker?.ready.then((r) => r.active?.postMessage({ type: 'keep-app-offline' })).catch(() => {});
}

// ── Sending later ───────────────────────────────────────────────────────────

const LAST_SAVE_MS = 20_000;

const lockName = (fileId: string) => `neutrino-offline:${fileId}`;

/**
 * An editor has this file open, and sends its edits itself. Returns what to call when it closes.
 * The lock is what tells the other tabs.
 */
export function holdOpen(fileId: string): () => void {
  const entry = open.get(fileId) ?? { opens: 0 };
  entry.opens += 1;
  open.set(fileId, entry);
  let release = () => {};
  const closed = new Promise<void>((resolve) => { release = resolve; });
  void globalThis.navigator?.locks?.request(lockName(fileId), { mode: 'shared' }, () => closed).catch(() => {});
  // A while later: the editor's last save is made as it closes. It may need what is held here, and
  // must not find that older edits were sent in the meantime.
  return () => {
    setTimeout(() => {
      release();
      entry.opens -= 1;
      if (entry.opens === 0) open.delete(fileId);
    }, LAST_SAVE_MS);
  };
}

/** Runs `work` unless some tab has the file open. */
async function unlessOpen(fileId: string, work: () => Promise<void>): Promise<void> {
  if (open.has(fileId)) return;
  const locks = globalThis.navigator?.locks;
  if (!locks) return work();
  await locks.request(lockName(fileId), { ifAvailable: true }, async (lock) => { if (lock) await work(); });
}

async function sendUnsent({ fileId }: Copy): Promise<void> {
  // Read again now that nothing else can change it.
  const unsent = (await getCopy<FileInfo>(fileId))?.unsent;
  if (!unsent || unsent.refused) return;
  const check = unsent.force ? { force: true } : { expectedContentVersion: unsent.basedOn };
  try {
    const saved = await driveAutosaveCiphertext(fileId, unsent.content, unsent.name, check);
    if (unsent.rename) await filesystemApi.updateFile(fileId, { name: unsent.rename }).catch(() => {});
    await wasSaved(fileId, new Uint8Array(unsent.content), saved, unsent.by);
  } catch (err) {
    if (isUnreachable(err)) throw err;
    if (!(err instanceof ApiClientError)) throw err;
    if (!isContentVersionConflict(err)) console.warn('[offline] the server refused a save made offline', err);
    // Kept, and shown: opening the file is what settles it.
    await updateCopy<FileInfo>(fileId, (c) => (c?.unsent ? { ...c, unsent: { ...c.unsent, refused: true } } : c));
    await refreshSummary();
  }
}

/** Bring a kept file up to date with the server. */
async function refreshCopy(copy: Copy, userId: string): Promise<void> {
  try {
    const info = await storageApi.getFileInfo(copy.fileId);
    if (info.contentVersion === copy.info.contentVersion) {
      if (info.name !== copy.info.name) await updateCopy<FileInfo>(copy.fileId, (c) => c && { ...c, info });
      return;
    }
    await remember(copy.fileId, userId, info, await driveReadBytes(copy.fileId));
  } catch (err) {
    if (!(err instanceof ApiClientError) || ![403, 404].includes(err.statusCode)) throw err;
    // Deleted, or no longer shared with this user.
    await updateCopy<FileInfo>(copy.fileId, (c) => (c?.unsent ? c : null));
  }
}

let syncing: Promise<void> | null = null;

/** Send what is waiting and bring the kept files up to date. Stops at the first sign of no connection. */
export function syncOffline(userId: string, { refresh = true } = {}): Promise<void> {
  currentUserId = userId;
  syncing ??= (async () => {
    await refreshSummary();
    const mine = (await listCopies<FileInfo>()).filter((c) => c.userId === userId);
    if (mine.some((c) => c.kept)) keepAppOffline();
    for (const copy of mine) {
      if (copy.unsent) await unlessOpen(copy.fileId, () => sendUnsent(copy));
      // Asking about a file is also how it shows that the server is back.
      else if (refresh || !summary.reachable) await unlessOpen(copy.fileId, () => refreshCopy(copy, userId));
    }
    setReachable(true);
    await refreshSummary();
  })().catch((err) => {
    setReachable(!isUnreachable(err));
    if (!isUnreachable(err)) console.warn('[offline] could not sync', err);
  }).finally(() => { syncing = null; });
  return syncing;
}

/** Signed out: nothing of theirs stays on this device. */
export async function forgetOfflineFiles(): Promise<void> {
  currentUserId = null;
  open.clear();
  await tryStore(() => clearCopies(), undefined);
  await refreshSummary();
}
