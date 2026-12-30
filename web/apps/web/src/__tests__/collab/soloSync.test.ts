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
import { useContentVersionGuard, type ContentVersionGuard } from '@/hooks/useContentVersionGuard';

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
};

describe.each(Object.keys(EDITORS) as (keyof typeof EDITORS)[])('%s — each other\'s saves', (app) => {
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
    expect(saves(ws)).toEqual([]);
    await act(async () => { await guard().write(async () => ({ contentVersion: 7 })); });
    expect(saves(ws)).toEqual([[4, 6, 7]]);
  });

  it('are not taken for a change from somewhere else', async () => {
    const { guard, ws } = await connect();
    await act(async () => { ws.receive(peerSave(5, 6)); });
    expect(guard().check()).toEqual({ expectedContentVersion: 6 });
  });

  it('do not count if the sender held another version before', async () => {
    const { guard, ws } = await connect();
    await act(async () => { ws.receive(peerSave(6, 7)); });
    expect(guard().check()).toEqual({ expectedContentVersion: 5 });
  });
});
