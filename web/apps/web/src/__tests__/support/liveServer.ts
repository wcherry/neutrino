/**
 * A pretend server and a pretend relay, for testing an editor's stored, live file with nothing else
 * replaced. Every window under test shares them.
 *
 *     vi.mock('@/lib/api', async () => (await import('../support/liveServer')).api({ …what else the editor uses }));
 *     vi.mock('@/lib/relayClient', async () => (await import('../support/liveServer')).relayClient);
 *     vi.mock('@/hooks/useEncryptedDocumentContent', async () => (await import('../support/liveServer')).fileKeys);
 *     vi.mock('@neutrino/e2e-crypto', async () => ({ decryptFile: (await import('../support/liveServer')).unseal }));
 */

import { act } from '@testing-library/react';
import { ApiClientError } from '@neutrino/api-core';

export const DEK = new Uint8Array(32).fill(6);

/** "Encrypted" is the same bytes behind a marker, so that it can't be taken for a package. */
const MARKER = [0xc1, 0xc2, 0xc3, 0xc4];
export const seal = (bytes: Uint8Array) => {
  const out = new Uint8Array(bytes.length + MARKER.length);
  out.set(MARKER);
  out.set(bytes, MARKER.length);
  return out;
};
export const unseal = (bytes: Uint8Array) => {
  if (bytes[0] !== MARKER[0]) throw new Error('not ciphertext');
  return bytes.slice(MARKER.length);
};

interface Write { bytes: Uint8Array; name: string; dek: Uint8Array; kind: 'autosave' | 'version' }

const fresh = () => ({
  /** Another file for every test: a window that is left saves on its way out. */
  id: `file-${Math.random()}`,
  bytes: new Uint8Array(0) as Uint8Array, version: 1, name: '', mime: '', role: 'owner',
  missing: false,
  /** What a read waits for before it answers. */
  hold: null as Promise<void> | null,
  /** What every save fails with. */
  refuses: null as Error | null,
  writes: [] as Write[],
  reads: 0,
});

export const server = fresh();
/** The key this session holds. `resolved` goes off and on while it is looked for. */
export const session = { dek: DEK as Uint8Array | null, resolved: true };
/** Passes each window's updates on, and keeps those of the live state it is at. */
export const relay = { epoch: -1, log: [] as Uint8Array[], windows: new Set<Window>() };

export function startOver(file: Partial<typeof server>) {
  localStorage.setItem('access_token', 'token');
  Object.assign(server, fresh(), file);
  Object.assign(session, { dek: DEK, resolved: true });
  Object.assign(relay, { epoch: -1, log: [], windows: new Set() });
}

export const lastWrite = () => server.writes[server.writes.length - 1];
export const settle = (ms = 0) => act(async () => { await new Promise((r) => { setTimeout(r, ms); }); });

/** Something that knows nothing of live editing writes the file: a phone. */
export function writeElsewhere(bytes: Uint8Array) {
  server.bytes = seal(bytes);
  server.version += 1;
}

type Check = { expectedContentVersion?: number; force?: boolean };

async function write(kind: Write['kind'], id: string, bytes: Uint8Array, name: string, dek: Uint8Array, check?: Check) {
  if (id !== server.id) return { id, contentVersion: 99 };
  if (server.refuses) throw server.refuses;
  if (check?.expectedContentVersion !== undefined && check.expectedContentVersion !== server.version) {
    throw new ApiClientError(409, 'CONTENT_VERSION_CONFLICT', 'changed on the server');
  }
  server.writes.push({ bytes, name, dek, kind });
  server.bytes = seal(bytes);
  server.version += 1;
  return { id, contentVersion: server.version };
}

export const api = (more: object) => ({
  storageApi: {
    getFileInfo: async () => {
      if (server.missing) throw new ApiClientError(404, 'NOT_FOUND', 'File not found');
      return {
        id: server.id, name: server.name, mimeType: server.mime, contentVersion: server.version,
        yourRole: server.role, coverThumbnailUrl: 'x',
      };
    },
  },
  driveReadBytes: async () => {
    server.reads += 1;
    const { bytes } = server;
    await server.hold;
    return bytes;
  },
  driveAutosaveEncryptedBytes: (id: string, bytes: Uint8Array, name: string, dek: Uint8Array, check?: Check) =>
    write('autosave', id, bytes, name, dek, check),
  driveCreateEncryptedVersionBytes: (id: string, bytes: Uint8Array, name: string, dek: Uint8Array, _label: undefined, check?: Check) =>
    write('version', id, bytes, name, dek, check),
  ...more,
});

const dekRef = { get current() { return session.dek; } };
export const fileKeys = {
  useEncryptedDocumentContent: () => ({ dekRef, dekResolved: session.resolved, awaitDek: async () => session.dek }),
};

interface Options {
  since: number;
  epoch: number;
  onSuperseded: () => void;
  onUpdate: (update: Uint8Array, from: string) => void;
  onStatus: (status: string) => void;
  onAwareness?: (conn: number, from: string, state: Uint8Array) => void;
}

let connections = 0;

class Window {
  seq: number;
  readonly conn = (connections += 1);
  private closed = false;

  constructor(readonly o: Options) {
    this.seq = o.since;
    setTimeout(() => {
      if (this.closed) return;
      if (o.epoch < relay.epoch) { o.onSuperseded(); return; }
      if (o.epoch > relay.epoch) {
        relay.epoch = o.epoch;
        relay.log = [];
        for (const w of [...relay.windows]) { relay.windows.delete(w); w.o.onSuperseded(); }
      }
      relay.windows.add(this);
      for (const update of relay.log.slice(this.seq)) o.onUpdate(update, 'other');
      this.seq = relay.log.length;
      o.onStatus('live');
    });
  }

  get isLive() { return relay.windows.has(this); }

  send(update: Uint8Array) {
    if (this.o.epoch !== relay.epoch) return true;
    relay.log.push(update);
    const seq = relay.log.length;
    // Later, as over a network: never in the middle of something this window is doing.
    setTimeout(() => {
      for (const w of relay.windows) {
        if (w.o.epoch !== this.o.epoch || w.seq >= seq) continue;
        if (w !== this) w.o.onUpdate(update, 'other');
        w.seq = seq;
      }
    });
    return true;
  }

  sendAwareness(state: Uint8Array) {
    setTimeout(() => { for (const w of relay.windows) if (w !== this) w.o.onAwareness?.(this.conn, 'other', state); });
  }

  compact() {}
  close() { this.closed = true; relay.windows.delete(this); }
}

export const relayClient = { relayUrl: () => 'ws://test', RelayClient: Window };
