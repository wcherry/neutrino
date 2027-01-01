/**
 * The client end of the encrypted relay (`src/relay/` on the server, agent_docs/lists-app.md).
 *
 * Sends this replica's CRDT updates, encrypted with the file's key, and hands back everyone
 * else's, decrypted. The server only orders and stores ciphertext. This class knows nothing about
 * lists or diagrams: the caller supplies the bytes, the key, and what to do on a gap.
 *
 * It keeps:
 * - `seq`, the highest relay number this replica holds every update up to. It goes into the
 *   saved snapshot, and is where `hello` resumes after a reconnect.
 * - an outbox of updates not yet acknowledged, resent after a reconnect. Applying an update twice
 *   is harmless for a CRDT, so a resend that the server had in fact stored costs only space.
 */

import { encryptFile, decryptFile } from '@neutrino/e2e-crypto';
import { openSocket } from '@neutrino/api-core';

/** What the first byte of a decrypted frame says it is, so an update can never be read as presence. */
const KIND_UPDATE = 1;
const KIND_AWARENESS = 2;

export type RelayStatus = 'connecting' | 'live' | 'offline' | 'closed';

export interface RelayClientOptions {
  /** Read on every connect, so a reconnect after the access token was refreshed uses the new one. */
  url: () => string | null;
  /** The relay number the loaded snapshot is current to. */
  since: number;
  /**
   * The file version the loaded live state was started from, for a kind of file that can also be
   * rewritten outside live editing (agent_docs/lists-app.md, "Epochs").
   */
  epoch?: number;
  key: Uint8Array;
  /** What the file is called in messages. */
  noun?: string;
  onUpdate(update: Uint8Array, from: string): void;
  onAwareness?(conn: number, from: string, state: Uint8Array): void;
  /**
   * The log no longer reaches back to `seq`: reload the snapshot into the replica (merging) and
   * return the relay number it is current to.
   */
  onGap(): Promise<number>;
  /**
   * The file was rewritten outside live editing, so this live state is over, and so is this
   * client. Load the file again and make a new one. What was not sent is the caller's to redo.
   */
  onSuperseded?(): void;
  onStatus?(status: RelayStatus): void;
  /** The server refused writes until the log is compacted: save a snapshot soon. */
  onLogFull?(): void;
  /** Access ended, or the server refused this socket: stop, and say so. */
  onRefused?(reason: string): void;
  /** Injected in tests. */
  createSocket?: (url: string) => WebSocket;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (handle: unknown) => void;
}

interface Pending {
  id: string;
  data: string;
}

function toBase64(bytes: Uint8Array): string {
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
}

function fromBase64(text: string): Uint8Array {
  const s = atob(text);
  const out = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
  return out;
}

export function sealFrame(kind: number, payload: Uint8Array, key: Uint8Array): string {
  const plain = new Uint8Array(payload.length + 1);
  plain[0] = kind;
  plain.set(payload, 1);
  return toBase64(encryptFile(plain, key));
}

export function openFrame(kind: number, data: string, key: Uint8Array): Uint8Array | null {
  try {
    const plain = decryptFile(fromBase64(data), key);
    return plain[0] === kind ? plain.subarray(1) : null;
  } catch {
    return null;
  }
}

const BACKOFF_MS = [500, 1000, 2000, 5000, 10000, 30000];
/** The server's limit on one update (`MAX_UPDATE_B64`), in base64 characters. */
const MAX_UPDATE_B64 = 1_400_000;
/** Gaps in a row before giving up: the snapshot keeps not reaching the log. */
const MAX_GAPS = 3;

export class RelayClient {
  private socket: WebSocket | null = null;
  private seqValue: number;
  /** Numbers received out of order, above `seq`. */
  private ahead = new Set<number>();
  private outbox: Pending[] = [];
  /** Outbox ids the server refused because its log was full; resent once it is compacted. */
  private blocked = new Set<string>();
  private nextId = 1;
  private synced = false;
  private attempts = 0;
  /**
   * Server-side failures in a row (an `INTERNAL` error, or a snapshot reload that failed). Unlike
   * `attempts` a sync does not reset it, only an acknowledged update does, so a server that keeps
   * failing is retried ever more slowly rather than in a tight loop.
   */
  private failures = 0;
  private gaps = 0;
  private timer: unknown = null;
  private stopped = false;
  private status: RelayStatus = 'connecting';

  constructor(private readonly opts: RelayClientOptions) {
    this.seqValue = opts.since;
    this.connect();
  }

  /** The highest relay number this replica holds every update up to. */
  get seq(): number {
    return this.seqValue;
  }

  /** Connected and caught up: what is sent now goes out at once. */
  get isLive(): boolean {
    return this.synced && this.socket?.readyState === 1;
  }

  get pending(): number {
    return this.outbox.length;
  }

  /** False if the update is too large to relay, in which case it is not sent at all. */
  send(update: Uint8Array): boolean {
    const item = { id: `u${this.nextId++}`, data: sealFrame(KIND_UPDATE, update, this.opts.key) };
    if (item.data.length > MAX_UPDATE_B64) return false;
    this.outbox.push(item);
    if (this.synced) this.write({ t: 'update', id: item.id, data: item.data });
    return true;
  }

  sendAwareness(state: Uint8Array): void {
    if (this.synced) this.write({ t: 'awareness', data: sealFrame(KIND_AWARENESS, state, this.opts.key) });
  }

  /** Let the server drop every update up to `through`, now that a saved snapshot holds them. */
  compact(through: number): void {
    if (this.synced && through > 0) this.write({ t: 'compact', through });
  }

  close(): void {
    this.stopped = true;
    if (this.timer !== null) (this.opts.clearTimer ?? clearTimeout)(this.timer as ReturnType<typeof setTimeout>);
    this.socket?.close();
    this.socket = null;
    this.setStatus('closed');
  }

  // ── Internals ─────────────────────────────────────────────────────────────

  private setStatus(status: RelayStatus) {
    if (this.status === status) return;
    this.status = status;
    this.opts.onStatus?.(status);
  }

  private write(msg: object) {
    if (this.socket?.readyState === 1) this.socket.send(JSON.stringify(msg));
  }

  private connect() {
    if (this.stopped) return;
    this.synced = false;
    this.setStatus(this.attempts === 0 ? 'connecting' : 'offline');
    const url = this.opts.url();
    if (!url) {
      this.reconnectLater();
      return;
    }
    const socket = (this.opts.createSocket ?? ((u) => openSocket(u)))(url);
    this.socket = socket;
    socket.onopen = () => this.hello();
    socket.onmessage = (ev) => {
      if (typeof ev.data === 'string') void this.receive(ev.data);
    };
    socket.onclose = (ev) => {
      if (this.socket !== socket) return;
      this.socket = null;
      this.synced = false;
      // 1008 is the server's "access to this file has ended"; anything in 4xxx is a refusal too.
      if (ev.code === 1008 || (ev.code >= 4000 && ev.code < 5000)) {
        this.stopped = true;
        this.setStatus('closed');
        this.opts.onRefused?.(ev.reason || 'The live connection was closed.');
        return;
      }
      this.reconnectLater();
    };
  }

  private hello() {
    const { epoch } = this.opts;
    this.write({ t: 'hello', since: this.seqValue, ...(epoch === undefined ? {} : { epoch }) });
  }

  private superseded() {
    this.close();
    this.opts.onSuperseded?.();
  }

  private reconnectLater() {
    if (this.stopped) return;
    this.setStatus('offline');
    const delay = BACKOFF_MS[Math.min(Math.max(this.attempts, this.failures), BACKOFF_MS.length - 1)];
    this.attempts++;
    this.timer = (this.opts.setTimer ?? setTimeout)(() => {
      this.timer = null;
      this.connect();
    }, delay);
  }

  /**
   * Drop this socket and connect again after a backoff. The outbox survives and is resent once the
   * new socket has synced, so nothing waiting on the server is lost.
   */
  private retryLater() {
    this.failures++;
    const socket = this.socket;
    this.socket = null; // so its onclose, when it comes, is ignored
    this.synced = false;
    socket?.close();
    this.reconnectLater();
  }

  /** Mark `seq` as held, and move `seq` up past every number now contiguous. */
  private hold(seq: number) {
    if (seq <= this.seqValue) return;
    this.ahead.add(seq);
    while (this.ahead.has(this.seqValue + 1)) {
      this.seqValue++;
      this.ahead.delete(this.seqValue);
    }
  }

  private apply(data: string, from: string) {
    const update = openFrame(KIND_UPDATE, data, this.opts.key);
    // A frame this key cannot open is not ours to apply; it still counts as received, or `seq`
    // would stop there for good.
    if (update) this.opts.onUpdate(update, from);
  }

  private async receive(text: string) {
    let msg: Record<string, unknown>;
    try {
      msg = JSON.parse(text);
    } catch {
      return;
    }
    switch (msg.t) {
      case 'sync': {
        for (const u of msg.updates as { seq: number; from: string; data: string }[]) {
          if (u.seq > this.seqValue) this.apply(u.data, u.from);
        }
        this.ahead.clear();
        this.seqValue = Math.max(this.seqValue, msg.head as number);
        this.synced = true;
        this.attempts = 0;
        this.gaps = 0;
        this.setStatus('live');
        this.blocked.clear();
        for (const p of this.outbox) this.write({ t: 'update', id: p.id, data: p.data });
        return;
      }
      case 'compacted':
        for (const p of this.outbox) {
          if (this.blocked.delete(p.id)) this.write({ t: 'update', id: p.id, data: p.data });
        }
        return;
      case 'gap': {
        this.gaps++;
        if (this.gaps > MAX_GAPS) {
          this.close();
          this.opts.onRefused?.(`The live copy could not be brought up to date. Reload the ${this.opts.noun ?? 'list'}.`);
          return;
        }
        const socket = this.socket;
        let snapshotSeq: number;
        try {
          snapshotSeq = await this.opts.onGap();
        } catch {
          // The snapshot could not be read (offline, a server error). Start over rather than sit on
          // an open socket that never syncs.
          if (this.socket === socket && !this.stopped) this.retryLater();
          return;
        }
        if (this.socket !== socket || this.stopped) return;
        // Everything up to the compaction point is in the snapshot by construction; resume from
        // the later of the two, so a snapshot saved by something that kept no number still works.
        this.seqValue = Math.max(snapshotSeq, msg.compactedThrough as number);
        this.ahead.clear();
        this.hello();
        return;
      }
      case 'update':
        this.apply(msg.data as string, msg.from as string);
        this.hold(msg.seq as number);
        return;
      case 'ack': {
        this.failures = 0;
        this.outbox = this.outbox.filter((p) => p.id !== msg.id);
        this.hold(msg.seq as number);
        return;
      }
      case 'awareness': {
        const state = openFrame(KIND_AWARENESS, msg.data as string, this.opts.key);
        if (state) this.opts.onAwareness?.(msg.conn as number, msg.from as string, state);
        return;
      }
      case 'epoch':
        this.superseded();
        return;
      case 'error':
        // A refusal for a full log is temporary: keep the update, and resend it after compaction.
        // A storage failure is temporary too, and may have been the reply to `hello`: reconnect,
        // which resends the outbox. Any other refusal of an update is final, so it leaves the outbox.
        // So is being on another epoch than the log: the next `hello` is told which, or starts it.
        if (msg.code === 'BAD_EPOCH') {
          this.superseded();
          return;
        }
        if (msg.code === 'INTERNAL' || msg.code === 'WRONG_EPOCH') {
          this.retryLater();
          return;
        }
        if (msg.code === 'LOG_FULL') {
          if (typeof msg.id === 'string') this.blocked.add(msg.id);
          this.opts.onLogFull?.();
        } else if (msg.id) {
          this.outbox = this.outbox.filter((p) => p.id !== msg.id);
        }
        if (msg.code === 'FORBIDDEN') this.opts.onRefused?.(`You can view this ${this.opts.noun ?? 'list'} but not edit it.`);
        return;
      default:
    }
  }
}

/** Where a file's relay is. */
export function relayUrl(fileId: string): string {
  return `/api/v1/relay/${encodeURIComponent(fileId)}`;
}
