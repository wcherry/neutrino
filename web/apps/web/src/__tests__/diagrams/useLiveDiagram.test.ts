/**
 * Several people in one diagram, over the real relay client and encryption. `Server` is a stand-in
 * for the file endpoints and the relay, with the rules of `src/relay/` that matter here: numbered
 * updates, epochs, and version checks on saves.
 */

import { describe, it, expect, vi, beforeAll, beforeEach, afterEach } from 'vitest';
import { Fragment, createElement } from 'react';
import { act, cleanup, render, renderHook } from '@testing-library/react';
import { ApiClientError } from '@neutrino/api-core';
import { decryptFile, encryptFile, generateFileKey, initSodium } from '@neutrino/e2e-crypto';

const h = vi.hoisted(() => ({
  server: null as unknown as { read: () => Uint8Array; info: () => unknown; save: (...a: unknown[]) => unknown },
  dek: { current: null as Uint8Array | null },
  toast: { warning: vi.fn(), error: vi.fn(), success: vi.fn(), info: vi.fn() },
}));

vi.mock('@neutrino/ui', () => ({ useToast: () => h.toast }));
vi.mock('@neutrino/auth', () => ({ useUser: () => ({ id: 'u', name: 'Me' }) }));
vi.mock('@neutrino/api-drive', () => ({ driveReadBytes: async () => h.server.read() }));
vi.mock('@neutrino/api-diagrams', async (original) => ({
  ...(await original<object>()),
  diagramsApi: {
    getDiagram: async () => h.server.info(),
    autosaveEncryptedContent: async (...a: unknown[]) => h.server.save(...a),
  },
}));
vi.mock('@/hooks/useEncryptedDocumentContent', () => ({
  useEncryptedDocumentContent: () => ({ dekRef: h.dek, dekResolved: true, awaitDek: async () => h.dek.current }),
}));

import { useLiveDiagram } from '@/app/(apps)/diagrams/editor/hooks/useLiveDiagram';
import type { DiagramDocument, DiagramShape } from '@/app/(apps)/diagrams/types';

let key: Uint8Array;
beforeAll(async () => {
  await initSodium();
  key = generateFileKey();
});

const seal = (text: string) => encryptFile(new Uint8Array(new TextEncoder().encode(text)), key);
const unseal = (bytes: Uint8Array) => new TextDecoder().decode(decryptFile(bytes, key));

class Server {
  version = 1;
  body: Uint8Array;
  canEdit = true;
  offline = false;
  saves: { check: unknown; body: string; meta: unknown }[] = [];
  epoch = 0;
  log: { seq: number; data: string }[] = [];
  head = 0;
  sockets = new Set<Socket>();

  constructor(body: string) { this.body = seal(body); }

  read() {
    if (this.offline) throw new Error('offline');
    return this.body;
  }
  info() {
    if (this.offline) throw new Error('offline');
    return { id: 'd', title: 'D', format: 'diagram', contentUrl: '/d', contentVersion: this.version, canEdit: this.canEdit, coverThumbnailUrl: null };
  }
  save(_id: unknown, content: unknown, _name: unknown, _dek: unknown, meta: unknown, check: unknown) {
    if (this.offline) throw new Error('offline');
    const c = check as { expectedContentVersion?: number; force?: boolean };
    if (!c.force && c.expectedContentVersion !== this.version) {
      throw new ApiClientError(409, 'CONTENT_VERSION_CONFLICT', 'stale');
    }
    this.version += 1;
    this.body = seal(content as string);
    this.saves.push({ check, body: content as string, meta });
    return { contentVersion: this.version, coverThumbnailUrl: null };
  }
  /** Something that knows nothing of live editing writes the file. */
  rewrite(body: string) {
    this.version += 1;
    this.body = seal(body);
  }
  get stored(): DiagramDocument { return JSON.parse(unseal(this.body)); }
}
let server: Server;

class Socket {
  readyState = 1;
  epoch = -1;
  static next = 0;
  conn = (Socket.next += 1);
  onopen: (() => void) | null = null;
  onmessage: ((e: { data: string }) => void) | null = null;
  onclose: ((e: { code: number; reason: string }) => void) | null = null;
  constructor() {
    server.sockets.add(this);
    queueMicrotask(() => this.onopen?.());
  }
  close() { this.readyState = 3; server.sockets.delete(this); }
  tell(msg: object) { queueMicrotask(() => { if (this.readyState === 1) this.onmessage?.({ data: JSON.stringify(msg) }); }); }
  others(msg: object) { for (const s of server.sockets) if (s !== this && s.epoch === this.epoch) s.tell(msg); }
  send(text: string) {
    const m = JSON.parse(text);
    if (m.t === 'hello') {
      this.epoch = m.epoch;
      if (m.epoch > server.epoch && server.canEdit) {
        Object.assign(server, { epoch: m.epoch, log: [], head: 0 });
        for (const s of server.sockets) if (s !== this && s.epoch < m.epoch && s.epoch >= 0) s.tell({ t: 'epoch', epoch: m.epoch });
      }
      if (m.epoch < server.epoch) return this.tell({ t: 'epoch', epoch: server.epoch });
      return this.tell({ t: 'sync', updates: server.log.filter((u) => u.seq > m.since).map((u) => ({ ...u, from: 'u' })), head: server.head });
    }
    if (m.t === 'awareness') return this.others({ t: 'awareness', conn: this.conn, from: 'u', data: m.data });
    if (this.epoch !== server.epoch) return this.tell({ t: 'error', code: 'WRONG_EPOCH', id: m.id });
    if (m.t === 'update') {
      server.head += 1;
      server.log.push({ seq: server.head, data: m.data });
      this.tell({ t: 'ack', id: m.id, seq: server.head });
      this.others({ t: 'update', seq: server.head, from: 'u', data: m.data });
    } else {
      server.log = server.log.filter((u) => u.seq > m.through);
      this.tell({ t: 'compacted', through: m.through });
    }
  }
}

const shape = (id: string, x = 0): DiagramShape => ({
  id, type: 'rectangle', x, y: 0, width: 10, height: 10, label: `label-${id}`,
  style: { fill: '#fff', stroke: '#000', strokeWidth: 1, fontSize: 12, fontFamily: 'Inter', textColor: '#000', opacity: 1 },
});
const body = (...shapes: DiagramShape[]) => JSON.stringify({
  version: 1, pages: [{ id: 'p', name: 'P', shapes, connectors: [], strokes: [] }], viewport: { x: 1, y: 2, zoom: 3 },
});

const pass = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });

function join() {
  const saved = vi.fn();
  const view = renderHook(() => useLiveDiagram('d', { activePageIndex: () => 0, onLoaded: () => {}, onSaved: saved }));
  const shapes = () => view.result.current.document.pages[0].shapes;
  return {
    ...view,
    now: () => view.result.current,
    ids: () => shapes().map((s) => s.id),
    at: (id: string) => shapes().find((s) => s.id === id)?.x,
    edit: (change: (s: DiagramShape[]) => DiagramShape[]) => act(() => view.result.current.apply((d) => ({
      ...d, pages: d.pages.map((p, i) => (i === 0 ? { ...p, shapes: change(p.shapes) } : p)),
    }))),
  };
}
type Editor = ReturnType<typeof join>;
const add = (e: Editor, id: string) => e.edit((s) => [...s, shape(id)]);
const move = (e: Editor, id: string, x: number) => e.edit((s) => s.map((o) => (o.id === id ? { ...o, x } : o)));

beforeEach(() => {
  vi.useFakeTimers();
  vi.clearAllMocks();
  vi.stubGlobal('WebSocket', Socket);
  localStorage.setItem('access_token', 'jwt');
  h.dek.current = key;
  server = new Server(body(shape('a'), shape('b')));
  h.server = server as unknown as typeof h.server;
});
afterEach(async () => {
  cleanup();
  await vi.advanceTimersByTimeAsync(20_000);
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('useLiveDiagram', () => {
  it('two people editing different shapes both keep their change, on screen and in the file', async () => {
    const x = join();
    const y = join();
    await pass(100);
    expect(x.now().status.state).toBe('ready');
    move(x, 'a', 50);
    move(y, 'b', 70);
    add(x, 'x');
    await pass(1_500);
    for (const e of [x, y]) expect([e.at('a'), e.at('b'), e.ids().length]).toEqual([50, 70, 3]);
    expect(x.now().remoteUsers).toHaveLength(1);

    await pass(5_000);
    expect(server.stored.pages[0].shapes.map((s) => [s.id, s.x])).toEqual([['a', 50], ['b', 70], ['x', 0]]);
    expect(x.now().guard.hasConflict || y.now().guard.hasConflict).toBe(false);
    expect(server.saves.every((s) => !(s.check as { force?: boolean }).force)).toBe(true);
    // A save must not undo a rename made elsewhere.
    expect(server.saves.every((s) => s.meta === undefined)).toBe(true);
    expect(h.toast.error).not.toHaveBeenCalled();
  });

  it('sends and stores nothing readable', async () => {
    const x = join();
    await pass(100);
    add(x, 'private');
    await pass(1_100);
    expect(server.log.length).toBeGreaterThan(0);
    expect(server.log.map((u) => atob(u.data)).join('')).not.toContain('label-private');
  });

  it('neither saves nor keeps an undo step for looking around', async () => {
    const x = join();
    await pass(100);
    expect(x.now().document.viewport).toEqual({ x: 1, y: 2, zoom: 3 });
    act(() => x.now().setViewport({ zoom: 1 }));
    await pass(15_000);
    expect(server.saves).toHaveLength(0);
    expect(x.now().canUndo).toBe(false);
    expect(x.now().document.viewport.zoom).toBe(1);
  });

  it('keeps saving while somebody else keeps drawing', async () => {
    const x = join();
    const y = join();
    await pass(100);
    for (let i = 1; i <= 24; i += 1) {
      move(x, 'a', i);
      move(y, 'b', i);
      await pass(500);
    }
    expect(server.saves.length).toBeGreaterThan(0);
  });

  it('gives the next person edits that were sent but never saved', async () => {
    const x = join();
    await pass(100);
    add(x, 'x');
    await pass(1_100);
    expect(server.saves).toHaveLength(0);
    // The browser dies here.
    server.offline = true;
    x.unmount();
    await pass(5_000);
    server.offline = false;
    const y = join();
    await pass(100);
    expect(y.ids()).toEqual(['a', 'b', 'x']);
  });

  it('puts unsaved edits on top of a file something else rewrote, and brings everybody along', async () => {
    const x = join();
    const y = join();
    await pass(100);
    move(x, 'a', 50);
    await pass(100);
    expect(y.at('a')).toBe(50);
    // Without `b`, and with something new.
    server.rewrite(body(shape('a'), shape('phone')));
    await pass(5_000);

    for (const e of [x, y]) {
      expect(e.ids()).toEqual(['a', 'phone']);
      expect(e.at('a')).toBe(50);
      expect(e.now().guard.hasConflict).toBe(false);
    }
    expect(server.stored.pages[0].shapes.map((s) => s.id)).toEqual(['a', 'phone']);
    // And they are together again.
    add(y, 'y');
    await pass(1_500);
    expect(x.ids()).toEqual(['a', 'phone', 'y']);
  });

  it('starts again from a restored version, though that has a live state of its own', async () => {
    const x = join();
    await pass(100);
    add(x, 'x');
    await pass(3_000);
    const old = unseal(server.body);
    add(x, 'later');
    await pass(3_000);
    expect(server.stored.pages[0].shapes).toHaveLength(4);

    server.rewrite(old);
    const y = join();
    await pass(2_000);
    for (const e of [x, y]) expect(e.ids()).toEqual(['a', 'b', 'x']);
  });

  it('does not take the live state of the file this one is a copy of', async () => {
    const x = join();
    await pass(100);
    add(x, 'x');
    await pass(3_000);
    x.unmount();
    await pass(1_000);
    // The same bytes under another id, at the very version they were saved as, with no relay log.
    const copied = server.body;
    server = new Server('');
    Object.assign(server, { body: copied, version: 2 });
    const stored = JSON.parse(unseal(copied));
    server.body = seal(JSON.stringify({ ...stored, live: { ...stored.live, file: 'original' } }));
    h.server = server as unknown as typeof h.server;
    const y = join();
    await pass(100);
    expect(y.ids()).toEqual(['a', 'b', 'x']);
    expect(server.epoch).toBe(2);
  });

  it('does not take a save that lands while it is opening for somebody else’s file', async () => {
    const x = join();
    await pass(100);
    add(x, 'x');
    await pass(1_900);
    const info = server.info.bind(server);
    // The version is read just before x's save, and the body just after.
    server.info = vi.fn(info).mockReturnValueOnce(info());
    const y = join();
    await act(async () => { await x.now().save(); });
    await pass(500);
    expect(y.ids()).toEqual(['a', 'b', 'x']);
    const { epoch } = server;
    add(y, 'y');
    await pass(1_500);
    expect(server.epoch).toBe(epoch);
    expect(x.ids()).toEqual(['a', 'b', 'x', 'y']);
  });

  it('passes on an edit too large for the relay through the file', async () => {
    const x = join();
    const y = join();
    await pass(100);
    x.edit((s) => [...s, { ...shape('big'), data: { imageUrl: 'x'.repeat(1_500_000) } }]);
    await pass(3_000);
    expect(y.ids()).toEqual(['a', 'b', 'big']);
    move(x, 'big', 5);
    await pass(1_500);
    expect(y.at('big')).toBe(5);
  });

  it('for a viewer, follows but sends and saves nothing', async () => {
    const x = join();
    await pass(100);
    server.canEdit = false;
    const y = join();
    await pass(100);
    add(y, 'no');
    add(y, 'no');
    expect(y.ids()).toEqual(['a', 'b']);
    expect(h.toast.info).toHaveBeenCalledTimes(1);
    move(x, 'a', 5);
    await pass(1_500);
    expect(y.at('a')).toBe(5);
    y.unmount();
    expect(server.saves).toHaveLength(0);
  });

  it.each([
    ['bytes the key cannot open', () => { server.body = new Uint8Array([1, 2, 3]); }, /could not be decrypted/],
    ['something that is no diagram', () => { server.rewrite('{"root":{}}'); }, /not a diagram/],
    ['a locked key', () => { h.dek.current = null; }, /Unlock/],
    ['a failed download', () => { server.offline = true; }, /could not be loaded/],
  ])('opens nothing and writes nothing over %s', async (_name, prepare, message) => {
    prepare();
    const x = join();
    await pass(100);
    expect(x.now().status).toMatchObject({ state: 'error', message: expect.stringMatching(message) });
    server.offline = false;
    add(x, 'x');
    await pass(15_000);
    x.unmount();
    await pass(1_000);
    expect(server.saves).toHaveLength(0);
  });

  it('asks only when the newer file is no diagram, and then keeps the copy it is told to', async () => {
    const x = join();
    await pass(100);
    add(x, 'x');
    server.rewrite('not a diagram');
    await pass(20_000);
    expect(x.now().guard.hasConflict).toBe(true);
    expect(server.saves).toHaveLength(0);

    act(() => x.now().guard.keepMine());
    await act(async () => { await x.now().save(); });
    expect(server.saves.map((s) => s.check)).toEqual([{ force: true }]);
    add(x, 'more');
    await pass(3_000);
    expect(server.stored.pages[0].shapes.map((s) => s.id)).toEqual(['a', 'b', 'x', 'more']);
  });

  it('tries a failed save again once the connection is back', async () => {
    const x = join();
    await pass(100);
    server.offline = true;
    add(x, 'x');
    await pass(3_000);
    expect(h.toast.error).toHaveBeenCalledTimes(1);
    server.offline = false;
    const [socket] = server.sockets;
    server.sockets.delete(socket);
    socket.readyState = 3;
    act(() => socket.onclose?.({ code: 1006, reason: '' }));
    await pass(5_000);
    expect(server.stored.pages[0].shapes).toHaveLength(3);
  });

  it('keeps edits made while the key is locked, says so, and saves none of them in the clear', async () => {
    const x = join();
    await pass(100);
    h.dek.current = null;
    add(x, 'x');
    await pass(3_000);
    expect(server.saves).toHaveLength(0);
    const { getByRole } = render(createElement(Fragment, null, h.toast.warning.mock.calls[0][0]));
    expect(getByRole('link')).toHaveAttribute('href', '/settings?tab=security');

    h.dek.current = key;
    await act(async () => { await x.now().save(); });
    expect(server.stored.pages[0].shapes).toHaveLength(3);
  });

  it('undoes a drag as one step', async () => {
    const x = join();
    await pass(1_000);
    for (let i = 1; i <= 10; i += 1) { move(x, 'a', i); await pass(16); }
    await pass(1_000);
    act(() => x.now().undo());
    expect(x.at('a')).toBe(0);
    act(() => x.now().redo());
    expect(x.at('a')).toBe(10);
  });
});
