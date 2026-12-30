/**
 * Collab sync only runs when somebody else is in the room.
 *
 * Every editor keeps its presence (awareness) socket chatty — that is how a
 * peer's arrival is noticed — but document content is held back while this
 * client is alone, then handed over on arrival. These tests pin both halves:
 * nothing on the wire when solo, and nothing lost when the room fills up.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { renderHook, act, waitFor } from '@testing-library/react';
import * as Y from 'yjs';
import { readVarint } from '@neutrino/collab-core';

import { useSheetPresence, type CellSyncItem } from '@/hooks/useSheetPresence';
import { useSlidePresence } from '@/hooks/useSlidePresence';
import { usePresence } from '@/hooks/usePresence';
import { useContentVersionGuard, type ContentVersionGuard } from '@/hooks/useContentVersionGuard';
import { useDiagramCollab } from '@/app/(apps)/diagrams/editor/hooks/useDiagramCollab';

const TOKEN = 'test-token';

// ---------------------------------------------------------------------------
// Fake WebSocket
// ---------------------------------------------------------------------------

class FakeWebSocket {
  static OPEN = 1;
  static CLOSED = 3;
  static instances: FakeWebSocket[] = [];

  url: string;
  binaryType = '';
  readyState = FakeWebSocket.OPEN;
  sent: Uint8Array[] = [];

  onopen: (() => void) | null = null;
  onclose: ((e?: unknown) => void) | null = null;
  onerror: ((e?: unknown) => void) | null = null;
  onmessage: ((e: MessageEvent) => void) | null = null;

  constructor(url: string) {
    this.url = url;
    FakeWebSocket.instances.push(this);
  }

  send(data: Uint8Array) {
    this.sent.push(data);
  }

  close() {
    this.readyState = FakeWebSocket.CLOSED;
  }

  receive(bytes: Uint8Array) {
    this.onmessage?.({ data: bytes.buffer } as MessageEvent);
  }
}

/** Messages of the given top-level type, payload decoded as JSON. */
function jsonMessages(ws: FakeWebSocket, type: number): Record<string, unknown>[] {
  return ws.sent
    .map((bytes) => {
      const [msgType, offset] = readVarint(bytes, 0);
      if (msgType !== type) return null;
      return JSON.parse(new TextDecoder().decode(bytes.slice(offset))) as Record<string, unknown>;
    })
    .filter((m): m is Record<string, unknown> => m !== null);
}

/** Yjs sync messages (top-level type 0) of the given sub-type. */
function syncMessages(ws: FakeWebSocket, subType: number): Uint8Array[] {
  return ws.sent.filter((bytes) => {
    const [msgType, offset] = readVarint(bytes, 0);
    if (msgType !== 0) return false;
    return readVarint(bytes, offset)[0] === subType;
  });
}

/** An awareness frame as the server relays it from another client. */
function peerAwareness(clientId: string, extra: Record<string, unknown> = {}): Uint8Array {
  const payload = new TextEncoder().encode(
    JSON.stringify({
      clientId,
      user: { name: 'Peer', color: '#1e40af' },
      cursor: null,
      joinedAt: Date.now() + 1000,
      ...extra,
    })
  );
  const buf = new Uint8Array(payload.length + 1);
  buf[0] = 1; // awareness
  buf.set(payload, 1);
  return buf;
}

beforeEach(() => {
  FakeWebSocket.instances = [];
  vi.stubGlobal('WebSocket', FakeWebSocket);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

// ---------------------------------------------------------------------------
// Sheets
// ---------------------------------------------------------------------------

describe('useSheetPresence — cell sync', () => {
  async function connect() {
    const hook = renderHook(() =>
      useSheetPresence({ sheetId: 's1', userName: 'Me', authToken: TOKEN, enabled: true })
    );
    await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1));
    const ws = FakeWebSocket.instances[0];
    await act(async () => { ws.onopen?.(); });
    ws.sent = []; // drop the opening awareness announce
    return { hook, ws };
  }

  const cell = (id: string, raw: string): CellSyncItem => ({ id, raw });

  it('sends nothing while alone in the room', async () => {
    const { hook, ws } = await connect();

    act(() => hook.result.current.broadcastCells(0, [cell('A1', 'hello')]));

    expect(jsonMessages(ws, 2)).toHaveLength(0);
  });

  it('hands over the cells edited while alone when a peer joins', async () => {
    const { hook, ws } = await connect();

    act(() => hook.result.current.broadcastCells(0, [cell('A1', 'first')]));
    act(() => hook.result.current.broadcastCells(0, [cell('A1', 'second'), cell('B2', 'other')]));
    await act(async () => { ws.receive(peerAwareness('peer-1')); });

    await waitFor(() => expect(jsonMessages(ws, 2)).toHaveLength(1));
    const [update] = jsonMessages(ws, 2);
    expect(update.sheetIndex).toBe(0);
    // Latest value per cell, not one message per edit.
    expect(update.cells).toEqual([cell('A1', 'second'), cell('B2', 'other')]);
  });

  it('sends immediately once a peer is present', async () => {
    const { hook, ws } = await connect();
    await act(async () => { ws.receive(peerAwareness('peer-1')); });
    await waitFor(() => expect(hook.result.current.remoteUsers).toHaveLength(1));

    act(() => hook.result.current.broadcastCells(1, [cell('C3', 'live')]));

    const updates = jsonMessages(ws, 2);
    expect(updates).toHaveLength(1);
    expect(updates[0].cells).toEqual([cell('C3', 'live')]);
  });
});

// ---------------------------------------------------------------------------
// Slides
// ---------------------------------------------------------------------------

describe('useSlidePresence — presentation sync', () => {
  async function connect() {
    const hook = renderHook(() =>
      useSlidePresence({ slideId: 'p1', userName: 'Me', authToken: TOKEN, enabled: true })
    );
    await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1));
    const ws = FakeWebSocket.instances[0];
    await act(async () => { ws.onopen?.(); });
    ws.sent = [];
    return { hook, ws };
  }

  it('sends nothing while alone in the room', async () => {
    const { hook, ws } = await connect();

    act(() => hook.result.current.broadcastPresentation({ slides: [1] }));

    expect(jsonMessages(ws, 2)).toHaveLength(0);
  });

  it('hands over the newest presentation when a peer joins', async () => {
    const { hook, ws } = await connect();

    act(() => hook.result.current.broadcastPresentation({ slides: [1] }));
    act(() => hook.result.current.broadcastPresentation({ slides: [1, 2] }));
    await act(async () => { ws.receive(peerAwareness('peer-1')); });

    await waitFor(() => expect(jsonMessages(ws, 2)).toHaveLength(1));
    expect(jsonMessages(ws, 2)[0].presentation).toEqual({ slides: [1, 2] });
  });

  it('sends immediately once a peer is present', async () => {
    const { hook, ws } = await connect();
    await act(async () => { ws.receive(peerAwareness('peer-1')); });
    await waitFor(() => expect(hook.result.current.remoteUsers).toHaveLength(1));

    act(() => hook.result.current.broadcastPresentation({ slides: [9] }));

    expect(jsonMessages(ws, 2)).toHaveLength(1);
  });
});

// ---------------------------------------------------------------------------
// Docs
// ---------------------------------------------------------------------------

describe('usePresence — Y.Doc sync', () => {
  async function connect(ydoc: Y.Doc) {
    const hook = renderHook(() =>
      usePresence({ docId: 'd1', userName: 'Me', authToken: TOKEN, editor: null, enabled: true, ydoc })
    );
    await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1));
    const ws = FakeWebSocket.instances[0];
    await act(async () => { ws.onopen?.(); });
    ws.sent = []; // drop SyncStep1 and the opening awareness announce
    return { hook, ws };
  }

  it('sends the first update — the seed — then holds the rest back while alone', async () => {
    const ydoc = new Y.Doc();
    const { ws } = await connect(ydoc);

    // The editor seeding the doc from the stored file. Without this reaching
    // the server, a client connecting later would find the room empty and seed
    // a second, divergent copy.
    act(() => { ydoc.getText('content').insert(0, 'seed'); });
    expect(syncMessages(ws, 2)).toHaveLength(1);

    act(() => { ydoc.getText('content').insert(4, ' typing'); });
    act(() => { ydoc.getText('content').insert(11, ' more'); });

    expect(syncMessages(ws, 2)).toHaveLength(1);
  });

  it('flushes the held-back state when a peer joins', async () => {
    const ydoc = new Y.Doc();
    const { ws } = await connect(ydoc);
    act(() => { ydoc.getText('content').insert(0, 'seed'); });
    act(() => { ydoc.getText('content').insert(4, ' typed alone'); });
    ws.sent = [];

    await act(async () => { ws.receive(peerAwareness('peer-1')); });

    await waitFor(() => expect(syncMessages(ws, 2)).toHaveLength(1));
    // Full state, so the peer sees everything typed before it arrived.
    const applied = new Y.Doc();
    const [, offset] = readVarint(syncMessages(ws, 2)[0], 0);
    const [, afterSub] = readVarint(syncMessages(ws, 2)[0], offset);
    const [len, afterLen] = readVarint(syncMessages(ws, 2)[0], afterSub);
    Y.applyUpdate(applied, syncMessages(ws, 2)[0].slice(afterLen, afterLen + len));
    expect(applied.getText('content').toString()).toBe('seed typed alone');
  });

  it('flushes the held-back state when the session ends', async () => {
    const ydoc = new Y.Doc();
    const { hook, ws } = await connect(ydoc);
    act(() => { ydoc.getText('content').insert(0, 'seed'); });
    act(() => { ydoc.getText('content').insert(4, ' typed alone'); });
    ws.sent = [];

    // The server persists the room's Y.Doc when the last session leaves and
    // seeds the next one from it, so leaving without flushing would strand the
    // solo edits behind a stale copy.
    act(() => { hook.unmount(); });

    expect(syncMessages(ws, 2)).toHaveLength(1);
  });

  it('sends updates immediately once a peer is present', async () => {
    const ydoc = new Y.Doc();
    const { ws } = await connect(ydoc);
    await act(async () => { ws.receive(peerAwareness('peer-1')); });
    ws.sent = [];

    act(() => { ydoc.getText('content').insert(0, 'a'); });
    act(() => { ydoc.getText('content').insert(1, 'b'); });

    expect(syncMessages(ws, 2)).toHaveLength(2);
  });
});

// ---------------------------------------------------------------------------
// Followers: people who can open the file but not change it (#381)
// ---------------------------------------------------------------------------

/** The server's "permission denied", as it sends it. */
const READ_ONLY = new Uint8Array([2, 0, 9, ...new TextEncoder().encode('read-only')]);

/** A Yjs sync message from the server: 1 is the room's full state, 2 a peer's edit. */
function syncMessage(subType: 1 | 2, update: Uint8Array): Uint8Array {
  const len = update.length;
  const head = len < 128 ? [len] : [(len & 0x7f) | 0x80, len >> 7];
  return new Uint8Array([0, subType, ...head, ...update]);
}

function body(ydoc: Y.Doc): string {
  return ydoc.getXmlFragment('default').toString();
}

function write(ydoc: Y.Doc, text: string) {
  const p = new Y.XmlElement('paragraph');
  p.insert(0, [new Y.XmlText(text)]);
  ydoc.getXmlFragment('default').push([p]);
}

describe('usePresence — following without edit access', () => {
  async function follow(ydoc: Y.Doc) {
    const hook = renderHook(() =>
      usePresence({ docId: 'd1', userName: 'Me', authToken: TOKEN, editor: null, enabled: true, ydoc })
    );
    await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1));
    const ws = FakeWebSocket.instances[0];
    await act(async () => { ws.onopen?.(); });
    ws.sent = [];
    await act(async () => { ws.receive(READ_ONLY); });
    return { hook, ws };
  }
  const empty = () => syncMessage(1, Y.encodeStateAsUpdate(new Y.Doc()));

  it('never sends content, alone or with company', async () => {
    const ydoc = new Y.Doc();
    const { hook, ws } = await follow(ydoc);
    await act(async () => { ws.receive(empty()); });
    expect(hook.result.current).toMatchObject({ readOnly: true, syncReady: true });
    act(() => { write(ydoc, 'stored'); });
    await act(async () => { ws.receive(peerAwareness('peer-1')); });
    act(() => { write(ydoc, 'more'); });
    act(() => { hook.unmount(); });
    expect(syncMessages(ws, 2)).toHaveLength(0);
  });

  it('shows the document once when an editor arrives after them', async () => {
    const ydoc = new Y.Doc();
    const { ws } = await follow(ydoc);
    await act(async () => { ws.receive(empty()); });
    act(() => { write(ydoc, 'stored'); }); // the editor showing the stored file

    const editor = new Y.Doc();
    write(editor, 'stored');
    await act(async () => { ws.receive(syncMessage(2, Y.encodeStateAsUpdate(editor))); });
    expect(body(ydoc)).toBe('<paragraph>stored</paragraph>');

    const before = Y.encodeStateVector(editor);
    write(editor, 'new');
    await act(async () => { ws.receive(syncMessage(2, Y.encodeStateAsUpdate(editor, before))); });
    expect(body(ydoc)).toBe(body(editor));
  });

  it('is never the writer, whoever came first', async () => {
    const { hook, ws } = await follow(new Y.Doc());
    expect(hook.result.current.isLocalWriter).toBe(false);
    const announced = jsonMessages(ws, 1).at(-1)!;
    expect(announced.joinedAt).toBe(Number.MAX_SAFE_INTEGER);

    // On the other side: an editor who joined later than the follower did still saves.
    FakeWebSocket.instances = [];
    const other = renderHook(() =>
      usePresence({ docId: 'd1', userName: 'Ed', authToken: TOKEN, editor: null, enabled: true, ydoc: new Y.Doc() })
    );
    await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1));
    await act(async () => {
      FakeWebSocket.instances[0].receive(peerAwareness('follower', { joinedAt: announced.joinedAt }));
    });
    expect(other.result.current.isLocalWriter).toBe(true);
  });

  it('keeps shared work on screen when an editor is made a viewer', async () => {
    const ydoc = new Y.Doc();
    const hook = renderHook(() =>
      usePresence({ docId: 'd1', userName: 'Me', authToken: TOKEN, editor: null, enabled: true, ydoc })
    );
    await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1));
    const ws = FakeWebSocket.instances[0];
    await act(async () => { ws.receive(empty()); });
    act(() => { write(ydoc, 'mine'); });
    await act(async () => { ws.receive(READ_ONLY); });
    const peer = new Y.Doc();
    Y.applyUpdate(peer, Y.encodeStateAsUpdate(ydoc));
    const before = Y.encodeStateVector(peer);
    write(peer, 'theirs');
    await act(async () => { ws.receive(syncMessage(2, Y.encodeStateAsUpdate(peer, before))); });
    expect(body(ydoc)).toBe(body(peer));
    expect(hook.result.current.readOnly).toBe(true);
  });
});

describe('useDiagramCollab — following without edit access', () => {
  it('sends no changes and still shows other people\'s', async () => {
    const onRemoteDocument = vi.fn();
    const hook = renderHook(() =>
      useDiagramCollab({ diagramId: 'g1', userName: 'Me', authToken: TOKEN, enabled: true, onRemoteDocument })
    );
    await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1));
    const ws = FakeWebSocket.instances[0];
    await act(async () => { ws.onopen?.(); ws.receive(READ_ONLY); });
    await act(async () => { ws.receive(peerAwareness('peer-1')); });
    act(() => { hook.result.current.broadcastDocument({ mine: true } as never); });

    const peer = new Y.Doc();
    peer.getText('content').insert(0, '{"theirs":true}');
    await act(async () => { ws.receive(syncMessage(2, Y.encodeStateAsUpdate(peer))); });
    expect(onRemoteDocument).toHaveBeenLastCalledWith({ theirs: true });
    act(() => { hook.unmount(); });
    expect(syncMessages(ws, 2)).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// The saved file wins: telling the server which version the room holds
// ---------------------------------------------------------------------------

const ASK_VERSION = new Uint8Array([3]);

/** What was sent, in order: an edit, or the file version vouched for. */
function trail(ws: FakeWebSocket): (string | number)[] {
  return ws.sent.flatMap((bytes): (string | number)[] => {
    const [type, offset] = readVarint(bytes, 0);
    if (type === 3) return [readVarint(bytes, offset)[0]];
    return type === 0 && readVarint(bytes, offset)[0] === 2 ? ['edit'] : [];
  });
}

describe.each(['docs', 'diagrams'] as const)('file version — %s', (app) => {
  async function open() {
    const fileVersion: { current: number | undefined } = { current: undefined };
    const onReplaced = vi.fn();
    const ydoc = new Y.Doc();
    let n = 0;
    const hook = renderHook(() => {
      const shared = { userName: 'Me', authToken: TOKEN, enabled: true, fileVersion, onReplaced };
      /* eslint-disable react-hooks/rules-of-hooks -- `app` never changes within a test */
      if (app === 'docs') {
        usePresence({ ...shared, docId: 'd1', editor: null, ydoc });
        return () => { ydoc.getText('content').insert(0, 'x'); };
      }
      const { broadcastDocument } = useDiagramCollab({ ...shared, diagramId: 'g1' });
      return () => { broadcastDocument({ n: n++ } as never); };
      /* eslint-enable react-hooks/rules-of-hooks */
    });
    await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1));
    const ws = FakeWebSocket.instances[0];
    await act(async () => { ws.onopen?.(); });
    ws.sent = [];
    const change = () => act(() => { hook.result.current(); });
    return { hook, ws, fileVersion, onReplaced, change };
  }

  it('sends what it was holding back before vouching for a version', async () => {
    const { ws, fileVersion, change } = await open();
    fileVersion.current = 5;
    change();
    change();
    fileVersion.current = 6; // saved
    ws.sent = [];
    await act(async () => { ws.receive(ASK_VERSION); });
    expect(trail(ws)).toEqual(['edit', 6]);
  });

  it('vouches on the way out', async () => {
    const { hook, ws, fileVersion, change } = await open();
    fileVersion.current = 5;
    change();
    change();
    ws.sent = [];
    act(() => { hook.unmount(); });
    expect(trail(ws)).toEqual(['edit', 5]);
  });

  it('does not vouch for content that came from the room, or as a viewer', async () => {
    const { ws, fileVersion } = await open();
    await act(async () => { ws.receive(ASK_VERSION); });
    expect(trail(ws)).toEqual([]);
    fileVersion.current = 5;
    await act(async () => { ws.receive(READ_ONLY); });
    await act(async () => { ws.receive(ASK_VERSION); });
    expect(trail(ws)).toEqual([]);
  });

  it('says so when the file has replaced the room, and not when the socket just closes', async () => {
    const { ws, onReplaced } = await open();
    act(() => { ws.onclose?.({ code: 1006 }); });
    expect(onReplaced).not.toHaveBeenCalled();
    act(() => { ws.onclose?.({ code: 4409 }); });
    expect(onReplaced).toHaveBeenCalledOnce();
  });
});

it('vouches for the stored file as soon as it is put in an empty room', async () => {
  const ydoc = new Y.Doc();
  renderHook(() =>
    usePresence({
      docId: 'd1', userName: 'Me', authToken: TOKEN, editor: null, enabled: true, ydoc,
      fileVersion: { current: 5 },
    })
  );
  await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1));
  const ws = FakeWebSocket.instances[0];
  act(() => { ydoc.getText('content').insert(0, 'stored'); });
  expect(trail(ws)).toEqual(['edit', 5]);
});

// ---------------------------------------------------------------------------
// Saves (issue #413)
// ---------------------------------------------------------------------------

/** What the server relays when somebody in the session saved. */
const peerSave = (from: number, to: number) => new Uint8Array([4, from, to]);
const saves = (ws: FakeWebSocket) => ws.sent.filter((m) => m[0] === 4).map((m) => [...m]);

const EDITORS = {
  useSheets: (versionGuard: ContentVersionGuard) =>
    useSheetPresence({ sheetId: 'f', userName: 'Me', authToken: TOKEN, enabled: true, versionGuard }),
  useSlides: (versionGuard: ContentVersionGuard) =>
    useSlidePresence({ slideId: 'f', userName: 'Me', authToken: TOKEN, enabled: true, versionGuard }),
  useDocs: (versionGuard: ContentVersionGuard) =>
    usePresence({
      docId: 'f', userName: 'Me', authToken: TOKEN, editor: null, enabled: true, ydoc: YDOC,
      fileVersion: HELD, versionGuard,
    }),
  useDiagrams: (versionGuard: ContentVersionGuard) =>
    useDiagramCollab({
      diagramId: 'f', userName: 'Me', authToken: TOKEN, enabled: true, fileVersion: HELD, versionGuard,
    }),
};
const YDOC = new Y.Doc();
const HELD = { current: 5 as number | undefined };

describe.each(Object.keys(EDITORS) as (keyof typeof EDITORS)[])('%s — each other\'s saves', (app) => {
  const shared = app === 'useDocs' || app === 'useDiagrams';

  async function connect() {
    const hook = renderHook(() => {
      const guard = useContentVersionGuard(5);
      EDITORS[app](guard);
      return guard;
    });
    await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1));
    const ws = FakeWebSocket.instances[0];
    await act(async () => { ws.onopen?.(); });
    return { guard: () => hook.result.current, ws };
  }

  it('are announced to company, and only to company', async () => {
    const { guard, ws } = await connect();
    await act(async () => { await guard().write(async () => ({ contentVersion: 6 })); });
    expect(saves(ws)).toEqual([]);

    await act(async () => { ws.receive(peerAwareness('peer-1')); });
    // Someone new hears which version the room holds, where the room is the document.
    expect(saves(ws)).toEqual(shared ? [[4, 5, 5]] : []);
    ws.sent = [];
    await act(async () => { await guard().write(async () => ({ contentVersion: 7 })); });
    expect(saves(ws)).toEqual([[4, 6, 7]]);
  });

  it('are not taken for a change from somewhere else', async () => {
    const { guard, ws } = await connect();
    await act(async () => { ws.receive(peerSave(5, 6)); });
    expect(guard().check()).toEqual({ expectedContentVersion: 6 });
  });

  it(`${shared ? 'count whatever' : 'do not count if'} the sender's copy held before`, async () => {
    const { guard, ws } = await connect();
    await act(async () => { ws.receive(peerSave(6, 7)); });
    expect(guard().check()).toEqual({ expectedContentVersion: shared ? 7 : 5 });
  });
});
