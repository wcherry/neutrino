/**
 * One open list on a phone. The iOS and Android apps run this as it is (specs/lists/README.md), so a list
 * is merged, relayed and saved by the same code everywhere. It decides everything about the list; the app
 * does what it is told: requests, sockets, encryption, its own copy on the device, and the screen.
 *
 * The app passes in an `Event`, and gets `Command`s back. Nothing here waits: an answer is another event.
 *
 * The list opens from the copy on the device, so it is there without a signal. What was changed in that copy
 * and not sent yet is worked out by comparing it with the stored list, and goes out like a new edit.
 */

import * as Y from 'yjs';
import {
  createItem,
  createList,
  extractListText,
  insertItem,
  moveItem,
  parseList,
  placeCard,
  removeItem,
  setCompleted,
  updateItem,
  updateSettings,
  visibleItems,
  type ListDocument,
  type ListItem,
  type ListSettings,
} from '@neutrino/api-lists/model';
import { LOCAL, REMOTE, SNAPSHOT, loadSnapshot, readList, seedState, serializeLive, writeList } from '@neutrino/api-lists/live';
import { RelayClient, relayUrl, type RelayStatus } from '@/lib/relayClient';

const SAVE_DELAY = 800;
const KEEP_DELAY = 300;
const MERGE_DELAY = 250;
/** Edits within this long of each other are one undo step. */
const HISTORY_DELAY = 500;
const RETRY_MS = [1000, 2000, 5000, 15000, 30000, 60000];
const PRESENCE_INTERVAL = 20_000;
const PRESENCE_EXPIRY = 45_000;
/** How long a sync without a screen waits for the relay, before it leaves the rest to the saved list. */
const SYNC_WAIT = 15_000;

export interface Config {
  id: string;
  me: { id: string; name: string };
  /** The copy on the device: what `keep` last gave. */
  local?: { body: string; dirty: boolean } | null;
  /** Send what the copy has, then stop. For a list that isn't on the screen. */
  sync?: boolean;
}

export type Edit =
  | { op: 'add'; fields: Partial<Omit<ListItem, 'id'>>; after?: string | null }
  | { op: 'update'; item: string; fields: { [K in keyof Omit<ListItem, 'id'>]?: ListItem[K] | null } }
  | { op: 'remove'; item: string }
  /** To where `before` is, or the end. Ids rather than places, as someone else may have changed the order. */
  | { op: 'move'; item: string; before: string | null }
  | { op: 'complete'; item: string; done: boolean }
  | { op: 'place'; item: string; column: string; before: string | null }
  | { op: 'settings'; settings: Partial<ListSettings> }
  | { op: 'undo' }
  | { op: 'redo' };

export type Event =
  | { t: 'edit'; edit: Edit }
  /** The answer to `load`. `body` is the decrypted file, empty for one with nothing in it yet. */
  | { t: 'loaded'; contentVersion: number; canEdit: boolean; body: string }
  /** `offline` is tried again; the others are not. */
  | { t: 'loadFailed'; reason: 'offline' | 'gone' | 'locked' }
  | { t: 'saved'; contentVersion: number }
  | { t: 'saveFailed'; reason: 'offline' | 'conflict' | 'forbidden' | 'gone' }
  | { t: 'socketOpen'; socket: number }
  | { t: 'socketText'; socket: number; text: string }
  | { t: 'socketClosed'; socket: number; code: number; reason: string }
  | { t: 'timer'; id: number }
  /** The item whose details are open, for the others to see. */
  | { t: 'focus'; item: string | null }
  /** The network is back, or the app is: whatever waits to be tried again is tried now. */
  | { t: 'online' }
  /** The app is about to be suspended: store everything now. */
  | { t: 'pause' }
  | { t: 'close' };

export interface Peer { conn: number; userId: string; name: string; focus: string | null }

export interface State {
  /** `none` until there is something to show. `gone`, `locked` and `unreadable` say why there is nothing. */
  content: 'none' | 'ready' | 'gone' | 'locked' | 'unreadable';
  /** `device`: changed, and only stored on this phone for now. */
  saved: 'saved' | 'saving' | 'device';
  live: RelayStatus;
  canEdit: boolean;
  canUndo: boolean;
  canRedo: boolean;
  peers: Peer[];
}

export type Command =
  | { t: 'list'; list: ListDocument; visible: string[] }
  | { t: 'state'; state: State }
  /** Read the file's info, then its content, and answer `loaded`. In that order: see `mergeStored`. */
  | { t: 'load' }
  /** Encrypt and store with `expectedContentVersion`. `text` is for the search index on the device. */
  | { t: 'save'; body: string; contentVersion: number; text: string }
  /** Encrypt and put on the device in place of the last one. */
  | { t: 'keep'; body: string; dirty: boolean }
  | { t: 'connect'; socket: number; path: string }
  | { t: 'send'; socket: number; text: string }
  | { t: 'disconnect'; socket: number }
  | { t: 'timer'; id: number; ms: number }
  | { t: 'cancelTimer'; id: number }
  | { t: 'notice'; text: string }
  /** The last one. `dirty`: the copy on the device still has something to send. */
  | { t: 'closed'; dirty: boolean };

/** Enough of a WebSocket for `RelayClient`. */
class PhoneSocket {
  readyState = 0;
  onopen: (() => void) | null = null;
  onmessage: ((ev: { data: string }) => void) | null = null;
  onclose: ((ev: { code: number; reason: string }) => void) | null = null;
  constructor(readonly id: number, private readonly post: (c: Command) => void) {}
  send(text: string) { this.post({ t: 'send', socket: this.id, text }); }
  close() {
    if (this.readyState === 3) return;
    this.readyState = 3;
    this.post({ t: 'disconnect', socket: this.id });
  }
}

export class PhoneSession {
  /** `ydoc` changed since it was last read. Reading a long list is slow on a phone. */
  private stale = true;
  private ydoc = new Y.Doc();
  private undo = this.watch();
  private doc: ListDocument = createList();
  private content: State['content'] = 'none';
  private canEdit = true;

  /** Changed here since the last save that was taken. */
  private dirty = false;
  private saving: { seq: number } | null = null;
  private contentVersion = 0;
  /** The newest relay number a stored body has claimed; a save never claims less. */
  private storedSeq = 0;
  /** The stored list has been read, so there is something to save on top of. */
  private loaded = false;
  private failures = 0;
  /** Waiting for `loaded`: the first time, after a conflict, or for the relay after a gap. */
  private loading = false;
  private gaps: { resolve: (seq: number) => void; reject: (e: Error) => void }[] = [];

  private relay: RelayClient | null = null;
  private live: RelayStatus = 'connecting';
  private sockets = new Map<number, PhoneSocket>();
  private timers = new Map<number, () => void>();
  private retries = new Set<number>();
  private nextId = 1;
  private keepTimer = 0;
  private saveTimer = 0;
  private peers = new Map<number, Peer & { seenAt: number }>();
  private focus: string | null = null;
  private notices = new Set<string>();
  private closing = false;
  private closed = false;
  private syncExpired = false;
  private sentList: ListDocument | null = null;
  private sentState = '';

  constructor(private readonly config: Config, private readonly send: (command: Command) => void) {
    const { local } = config;
    if (local && parseList(local.body)) {
      loadSnapshot(this.ydoc, local.body);
      this.dirty = local.dirty;
      this.content = 'ready';
      this.undo.clear();
    }
    if (config.sync) this.after(SYNC_WAIT, () => { this.syncExpired = true; });
    this.load();
    this.show();
  }

  handle(event: Event): void {
    if (this.closed) return;
    this.take(event);
    this.show();
  }

  /** What an answer the relay client waited for led to. Called once promises have run. */
  settled(): void {
    if (!this.closed) this.show();
  }

  private take(event: Event) {
    switch (event.t) {
      case 'edit': return this.edit(event.edit);
      case 'loaded': return this.mergeStored(event);
      case 'loadFailed': return this.loadFailed(event.reason);
      case 'saved': return this.saved(event.contentVersion);
      case 'saveFailed': return this.saveFailed(event.reason);
      case 'socketOpen': {
        const socket = this.sockets.get(event.socket);
        if (socket?.readyState === 0) {
          socket.readyState = 1;
          socket.onopen?.();
        }
        return;
      }
      case 'socketText': return this.sockets.get(event.socket)?.onmessage?.({ data: event.text });
      case 'socketClosed': {
        const socket = this.sockets.get(event.socket);
        this.sockets.delete(event.socket);
        if (!socket || socket.readyState === 3) return;
        socket.readyState = 3;
        socket.onclose?.(event);
        return;
      }
      case 'timer': return this.fire(event.id);
      case 'focus':
        this.focus = event.item;
        return this.announce();
      case 'online':
        this.failures = 0;
        for (const id of Array.from(this.retries)) this.fire(id);
        return;
      case 'pause':
        this.keep();
        return this.save();
      case 'close':
        if (this.closing) return;
        this.closing = true;
        this.keep();
        this.save();
        return;
      default:
    }
  }

  // ── Editing ───────────────────────────────────────────────────────────────

  private edit(edit: Edit) {
    if (!this.canEdit || this.content !== 'ready') return;
    if (edit.op === 'undo') this.undo.undo();
    else if (edit.op === 'redo') this.undo.redo();
    else writeList(this.ydoc, this.changed(readList(this.ydoc, this.doc), edit), LOCAL);
  }

  private changed(doc: ListDocument, edit: Exclude<Edit, { op: 'undo' | 'redo' }>): ListDocument {
    const { id, name } = this.config.me;
    const by = id ? { userId: id, ...(name ? { name } : {}) } : undefined;
    switch (edit.op) {
      case 'add': return insertItem(doc, createItem(edit.fields), edit.after);
      case 'update': {
        const fields = Object.fromEntries(Object.entries(edit.fields).map(([k, v]) => [k, v ?? undefined]));
        if ('name' in fields) fields.name ??= '';
        return updateItem(doc, edit.item, fields);
      }
      case 'remove': return removeItem(doc, edit.item);
      case 'move': {
        const others = doc.items.filter((i) => i.id !== edit.item);
        const at = edit.before === null ? -1 : others.findIndex((i) => i.id === edit.before);
        return moveItem(doc, edit.item, at < 0 ? others.length : at);
      }
      case 'complete': return setCompleted(doc, edit.item, edit.done, by);
      case 'place': return placeCard(doc, edit.item, edit.column, edit.before, by);
      case 'settings': {
        const settings = { ...edit.settings };
        if (settings.icon === null || settings.icon === '') settings.icon = undefined;
        return updateSettings(doc, settings);
      }
      default: return doc;
    }
  }

  /** Follows `ydoc`: the user's own changes are sent, stored on the device, and saved. */
  private watch(): Y.UndoManager {
    const { ydoc } = this;
    this.stale = true;
    ydoc.on('update', (update: Uint8Array, origin: unknown) => {
      if (this.ydoc !== ydoc) return;
      this.stale = true;
      if (origin === REMOTE || origin === SNAPSHOT) {
        this.keepSoon();
        return;
      }
      if (!this.canEdit) return;
      this.dirty = true;
      this.relay?.send(update);
      this.keepSoon();
      this.saveSoon(SAVE_DELAY);
    });
    return new Y.UndoManager(
      [ydoc.getMap('meta'), ydoc.getMap('settings'), ydoc.getMap('frontMatter'), ydoc.getMap('items')],
      { trackedOrigins: new Set([LOCAL]), captureTimeout: HISTORY_DELAY },
    );
  }

  // ── The stored list ───────────────────────────────────────────────────────

  private load() {
    if (this.loading) return;
    this.loading = true;
    this.send({ t: 'load' });
  }

  /**
   * The stored list has arrived. The app read its version before its content, so if someone saved in between,
   * the next save is refused and merges again, rather than going over a change it hasn't seen.
   */
  private mergeStored({ body, contentVersion, canEdit }: Extract<Event, { t: 'loaded' }>) {
    this.loading = false;
    this.failures = 0;
    if (body && !parseList(body)) {
      if (this.content === 'none') this.content = 'unreadable';
      else this.notice('The stored list can’t be read. Your changes are kept on this phone.');
      this.rejectGaps();
      return;
    }
    const first = !this.loaded;
    this.canEdit = canEdit;
    this.contentVersion = contentVersion;
    if (first && !this.dirty) {
      // Nothing to add to it, so it is taken as it is: what the copy on the device had may have been undone.
      this.ydoc = new Y.Doc();
      this.undo = this.watch();
    }

    const stored = new Y.Doc();
    if (body) {
      this.storedSeq = Math.max(this.storedSeq, loadSnapshot(stored, body));
      loadSnapshot(this.ydoc, body);
    } else {
      // A new list is an empty file. It gets its first content now, so that it is never left without.
      Y.applyUpdate(stored, seedState(createList()), SNAPSHOT);
      Y.applyUpdate(this.ydoc, seedState(createList()), SNAPSHOT);
      this.dirty = canEdit;
    }
    if (!canEdit && this.dirty) {
      this.dirty = false;
      this.notice('You can view this list but not edit it.');
    }
    this.loaded = true;
    this.content = 'ready';
    this.keepSoon();

    if (first) {
      this.connect();
      if (this.dirty) this.relay!.send(Y.encodeStateAsUpdate(this.ydoc, Y.encodeStateVector(stored)));
    }
    for (const { resolve } of this.gaps.splice(0)) resolve(this.storedSeq);
    if (this.dirty) this.saveSoon(MERGE_DELAY);
  }

  private loadFailed(reason: Extract<Event, { t: 'loadFailed' }>['reason']) {
    this.loading = false;
    this.rejectGaps();
    if (reason === 'offline') {
      this.retry(() => { if (!this.loaded || this.dirty) this.load(); });
    } else if (reason === 'gone' || this.content === 'none') {
      this.content = reason;
      if (reason === 'gone') this.dirty = false;
    }
    if (reason !== 'offline') this.leaveIfClosing();
  }

  private rejectGaps() {
    for (const { reject } of this.gaps.splice(0)) reject(new Error('not loaded'));
  }

  private save() {
    if (!this.dirty || !this.loaded || this.saving || !this.canEdit) return;
    this.dirty = false;
    // Every update up to `seq` is in this copy, so the body holds them all.
    const seq = Math.max(this.relay?.seq ?? 0, this.storedSeq);
    this.saving = { seq };
    const body = serializeLive(this.ydoc, seq);
    this.send({ t: 'save', body, contentVersion: this.contentVersion, text: extractListText(body) });
  }

  private saved(contentVersion: number) {
    if (!this.saving) return;
    const { seq } = this.saving;
    this.saving = null;
    this.failures = 0;
    this.contentVersion = contentVersion;
    this.storedSeq = seq;
    this.relay?.compact(seq);
    this.keep();
    if (this.dirty) this.saveSoon(SAVE_DELAY);
  }

  private saveFailed(reason: Extract<Event, { t: 'saveFailed' }>['reason']) {
    this.saving = null;
    this.dirty = true;
    if (reason === 'conflict') this.load(); // and merges, and saves again
    else if (reason === 'offline') this.retry(() => this.save());
    else if (reason === 'gone') {
      this.content = 'gone';
      this.dirty = false;
    } else {
      this.canEdit = false;
      this.dirty = false;
      this.notice('You can view this list but not edit it.');
    }
    this.keep();
  }

  private saveSoon(ms: number) {
    this.cancel(this.saveTimer);
    this.saveTimer = this.after(ms, () => {
      this.saveTimer = 0;
      if (this.saving) this.saveSoon(MERGE_DELAY);
      else this.save();
    });
  }

  private keepSoon() {
    if (!this.keepTimer) this.keepTimer = this.after(KEEP_DELAY, () => this.keep());
  }

  private keep() {
    this.cancel(this.keepTimer);
    this.keepTimer = 0;
    if (this.content !== 'ready') return;
    this.send({
      t: 'keep',
      body: serializeLive(this.ydoc, Math.max(this.relay?.seq ?? 0, this.storedSeq)),
      dirty: this.dirty || this.saving !== null,
    });
  }

  // ── The others ────────────────────────────────────────────────────────────

  private connect() {
    this.relay = new RelayClient({
      url: () => relayUrl(this.config.id),
      since: this.storedSeq,
      key: new Uint8Array(0), // The app has the key, and seals and opens each frame.
      onUpdate: (update) => Y.applyUpdate(this.ydoc, update, REMOTE),
      onAwareness: (conn, from, bytes) => this.heard(conn, from, bytes),
      onGap: () => new Promise((resolve, reject) => {
        this.gaps.push({ resolve, reject });
        this.load();
      }),
      onStatus: (status) => {
        this.live = status;
        if (status === 'live') this.announce();
        else if (status !== 'connecting') this.peers.clear();
      },
      onLogFull: () => {
        this.dirty = true;
        this.save();
      },
      onRefused: (reason) => this.notice(reason),
      createSocket: (path) => {
        const socket = new PhoneSocket(this.nextId++, (c) => this.send(c));
        this.sockets.set(socket.id, socket);
        this.send({ t: 'connect', socket: socket.id, path });
        return socket as unknown as WebSocket;
      },
      setTimer: (fn, ms) => this.after(ms, fn, true),
      clearTimer: (id) => this.cancel(id as number),
    });
    this.beat();
  }

  private beat() {
    this.after(PRESENCE_INTERVAL, () => {
      const cutoff = Date.now() - PRESENCE_EXPIRY;
      for (const [conn, p] of Array.from(this.peers)) if (p.seenAt < cutoff) this.peers.delete(conn);
      this.announce();
      this.beat();
    });
  }

  private announce(gone = false) {
    if (this.config.sync) return;
    const me = { userId: this.config.me.id, name: this.config.me.name || 'Someone', focus: this.focus, gone };
    this.relay?.sendAwareness(toUtf8(JSON.stringify(me)));
  }

  private heard(conn: number, from: string, bytes: Uint8Array) {
    let state: Record<string, unknown>;
    try {
      state = JSON.parse(fromUtf8(bytes));
    } catch {
      return; // It is repeated soon anyway.
    }
    if (state.gone) {
      this.peers.delete(conn);
      return;
    }
    // Someone new sees this phone now, not at its next beat.
    if (!this.peers.has(conn)) this.announce();
    this.peers.set(conn, {
      conn,
      userId: from,
      name: typeof state.name === 'string' ? state.name : 'Someone',
      focus: typeof state.focus === 'string' ? state.focus : null,
      seenAt: Date.now(),
    });
  }

  // ── Timers, and telling the app ───────────────────────────────────────────

  private after(ms: number, run: () => void, isRetry = false): number {
    const id = this.nextId++;
    this.timers.set(id, run);
    if (isRetry) this.retries.add(id);
    this.send({ t: 'timer', id, ms });
    return id;
  }

  private cancel(id: number) {
    this.retries.delete(id);
    if (this.timers.delete(id)) this.send({ t: 'cancelTimer', id });
  }

  private fire(id: number) {
    const run = this.timers.get(id);
    this.cancel(id);
    run?.();
  }

  private retry(run: () => void) {
    this.after(RETRY_MS[Math.min(this.failures++, RETRY_MS.length - 1)], run, true);
  }

  private notice(text: string) {
    if (this.notices.has(text)) return;
    this.notices.add(text);
    this.send({ t: 'notice', text });
  }

  /** After every event: what changed on the screen, once, and whether this is over. */
  private show() {
    if (this.content === 'ready' && this.stale) {
      this.stale = false;
      this.doc = readList(this.ydoc, this.doc);
      if (this.doc !== this.sentList) {
        this.sentList = this.doc;
        const { extra: _extra, ...list } = this.doc;
        this.send({ t: 'list', list, visible: visibleItems(this.doc).map((i) => i.id) });
      }
    }
    const state: State = {
      content: this.content,
      saved: this.saving ? 'saving' : this.dirty ? 'device' : 'saved',
      live: this.live,
      canEdit: this.canEdit && this.content === 'ready',
      canUndo: this.canEdit && this.undo.canUndo(),
      canRedo: this.canEdit && this.undo.canRedo(),
      peers: Array.from(this.peers.values(), ({ seenAt: _seen, ...p }) => p),
    };
    const text = JSON.stringify(state);
    if (text !== this.sentState) {
      this.sentState = text;
      this.send({ t: 'state', state });
    }
    if (this.config.sync) {
      const sent = !this.dirty && !this.saving && this.loaded && this.relay!.isLive && this.relay!.pending === 0;
      if (sent || this.syncExpired || (this.content !== 'ready' && this.content !== 'none')) this.closing = true;
    }
    this.leaveIfClosing();
  }

  private leaveIfClosing() {
    if (!this.closing || this.closed || this.saving) return;
    this.closed = true;
    this.announce(true);
    this.relay?.close();
    for (const id of Array.from(this.timers.keys())) this.cancel(id);
    this.send({ t: 'closed', dirty: this.dirty });
  }
}

const toUtf8 = (text: string): Uint8Array => {
  const s = unescape(encodeURIComponent(text));
  const out = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
  return out;
};
const fromUtf8 = (bytes: Uint8Array): string => {
  let s = '';
  for (let i = 0; i < bytes.length; i++) s += String.fromCharCode(bytes[i]);
  return decodeURIComponent(escape(s));
};
