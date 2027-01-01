import { beforeAll, describe, expect, it, vi } from 'vitest';
import { initSodium, generateFileKey } from '@neutrino/e2e-crypto';
import { RelayClient, sealFrame, openFrame, type RelayClientOptions } from '@/lib/relayClient';

class FakeSocket {
  readyState = 0;
  sent: Record<string, unknown>[] = [];
  onopen: (() => void) | null = null;
  onmessage: ((ev: { data: string }) => void) | null = null;
  onclose: ((ev: { code: number; reason: string }) => void) | null = null;
  send(text: string) { this.sent.push(JSON.parse(text)); }
  close() { this.readyState = 3; }
  open() { this.readyState = 1; this.onopen?.(); }
  receive(msg: object) { this.onmessage?.({ data: JSON.stringify(msg) }); }
  drop(code = 1006, reason = '') { this.readyState = 3; this.onclose?.({ code, reason }); }
  last() { return this.sent[this.sent.length - 1]; }
}

let key: Uint8Array;
beforeAll(async () => {
  await initSodium();
  key = generateFileKey();
});

const flush = () => new Promise((r) => setTimeout(r, 0));

function setup(overrides: Partial<RelayClientOptions> = {}) {
  const sockets: FakeSocket[] = [];
  const timers: (() => void)[] = [];
  const received: string[] = [];
  const client = new RelayClient({
    url: () => 'ws://test/api/v1/relay/f',
    since: 0,
    key,
    onUpdate: (u) => received.push(new TextDecoder().decode(u)),
    onGap: async () => 0,
    createSocket: () => {
      const s = new FakeSocket();
      sockets.push(s);
      return s as unknown as WebSocket;
    },
    setTimer: (fn) => timers.push(fn),
    clearTimer: () => {},
    ...overrides,
  });
  const socket = () => sockets[sockets.length - 1];
  return { client, sockets, socket, timers, received };
}

const enc = (s: string) => new TextEncoder().encode(s);
const frame = (s: string) => sealFrame(1, enc(s), key);

describe('frames', () => {
  it('seal and open with the file key, and keep updates and presence apart', () => {
    const data = sealFrame(1, enc('hi'), key);
    expect(new TextDecoder().decode(openFrame(1, data, key)!)).toBe('hi');
    expect(openFrame(2, data, key)).toBeNull();
    expect(openFrame(1, data, generateFileKey())).toBeNull();
  });
});

describe('RelayClient', () => {
  it('says hello from the snapshot, applies the catch-up, and goes live', async () => {
    const status = vi.fn();
    const { client, socket, received } = setup({ since: 4, onStatus: status });
    socket().open();
    expect(socket().last()).toEqual({ t: 'hello', since: 4 });
    socket().receive({ t: 'sync', updates: [{ seq: 5, from: 'u2', data: frame('five') }], head: 5 });
    await flush();
    expect(received).toEqual(['five']);
    expect(client.seq).toBe(5);
    expect(status).toHaveBeenLastCalledWith('live');
  });

  it('holds updates until synced, then sends them, and forgets each once acknowledged', async () => {
    const { client, socket } = setup();
    client.send(enc('mine'));
    socket().open();
    expect(socket().sent).toHaveLength(1); // only the hello
    socket().receive({ t: 'sync', updates: [], head: 0 });
    await flush();
    const sent = socket().last() as { t: string; id: string; data: string };
    expect(sent.t).toBe('update');
    expect(new TextDecoder().decode(openFrame(1, sent.data, key)!)).toBe('mine');
    expect(client.pending).toBe(1);
    socket().receive({ t: 'ack', id: sent.id, seq: 1 });
    await flush();
    expect(client.pending).toBe(0);
    expect(client.seq).toBe(1);
  });

  it('advances seq only over numbers it holds every one of', async () => {
    const { client, socket } = setup();
    socket().open();
    socket().receive({ t: 'sync', updates: [], head: 0 });
    client.send(enc('mine'));
    await flush();
    const { id } = socket().last() as { id: string };
    // Our own update was numbered 2, and its ack beat number 1's broadcast here.
    socket().receive({ t: 'ack', id, seq: 2 });
    await flush();
    expect(client.seq).toBe(0);
    socket().receive({ t: 'update', seq: 1, from: 'u2', data: frame('one') });
    await flush();
    expect(client.seq).toBe(2);
  });

  it('reconnects after a drop, resuming from seq and resending what was not acknowledged', async () => {
    const { client, sockets, socket, timers } = setup();
    socket().open();
    socket().receive({ t: 'sync', updates: [], head: 3 });
    await flush();
    client.send(enc('unacked'));
    socket().drop();
    expect(timers).toHaveLength(1);
    timers[0]();
    expect(sockets).toHaveLength(2);
    socket().open();
    expect(socket().last()).toEqual({ t: 'hello', since: 3 });
    socket().receive({ t: 'sync', updates: [], head: 3 });
    await flush();
    expect(socket().last()).toMatchObject({ t: 'update' });
  });

  it('on a gap, reloads the snapshot and resumes from it', async () => {
    const onGap = vi.fn(async () => 9);
    const { client, socket } = setup({ since: 2, onGap });
    socket().open();
    socket().receive({ t: 'gap', compactedThrough: 8, head: 12 });
    await flush();
    expect(onGap).toHaveBeenCalled();
    expect(socket().last()).toEqual({ t: 'hello', since: 9 });
    expect(client.seq).toBe(9);
  });

  it('when the snapshot reload for a gap fails, starts over instead of sitting unsynced', async () => {
    const onGap = vi.fn().mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce(9);
    const { client, sockets, socket, timers } = setup({ since: 2, onGap });
    client.send(enc('kept'));
    socket().open();
    socket().receive({ t: 'gap', compactedThrough: 8, head: 12 });
    await flush();
    expect(sockets[0].readyState).toBe(3);
    expect(timers).toHaveLength(1);
    timers[0]();
    socket().open();
    socket().receive({ t: 'gap', compactedThrough: 8, head: 12 });
    await flush();
    expect(socket().last()).toEqual({ t: 'hello', since: 9 });
    socket().receive({ t: 'sync', updates: [], head: 12 });
    await flush();
    expect(socket().last()).toMatchObject({ t: 'update' });
    expect(client.pending).toBe(1);
  });

  it('keeps an update the server failed to store, reconnects, and resends it', async () => {
    const { client, sockets, socket, timers } = setup();
    socket().open();
    socket().receive({ t: 'sync', updates: [], head: 0 });
    client.send(enc('retry me'));
    await flush();
    const { id } = socket().last() as { id: string };
    socket().receive({ t: 'error', code: 'INTERNAL', message: 'x', id });
    await flush();
    expect(client.pending).toBe(1);
    expect(sockets[0].readyState).toBe(3);
    timers[0]();
    socket().open();
    socket().receive({ t: 'sync', updates: [], head: 0 });
    await flush();
    expect(socket().last()).toMatchObject({ t: 'update', id });
  });

  it('backs off further each time the server keeps failing, even across syncs', async () => {
    const delays: number[] = [];
    const timers: (() => void)[] = [];
    const { socket } = setup({ setTimer: (fn, ms) => { delays.push(ms); timers.push(fn); } });
    for (let i = 0; i < 3; i++) {
      socket().open();
      socket().receive({ t: 'sync', updates: [], head: 0 });
      socket().receive({ t: 'error', code: 'INTERNAL', message: 'x' });
      await flush();
      timers[i]();
    }
    expect(delays).toEqual([1000, 2000, 5000]);
  });

  it('stops for good when access ends', async () => {
    const onRefused = vi.fn();
    const { socket, timers } = setup({ onRefused });
    socket().open();
    socket().drop(1008, 'Access to this file has ended');
    expect(onRefused).toHaveBeenCalledWith('Access to this file has ended');
    expect(timers).toHaveLength(0);
  });

  it('keeps an update refused for a full log, and resends it once compacted', async () => {
    const onLogFull = vi.fn();
    const { client, socket } = setup({ onLogFull });
    socket().open();
    socket().receive({ t: 'sync', updates: [], head: 0 });
    client.send(enc('later'));
    await flush();
    const { id } = socket().last() as { id: string };
    socket().receive({ t: 'error', code: 'LOG_FULL', message: 'x', id });
    await flush();
    expect(onLogFull).toHaveBeenCalled();
    expect(client.pending).toBe(1);
    const before = socket().sent.length;
    socket().receive({ t: 'compacted', through: 5 });
    await flush();
    expect(socket().sent.length).toBe(before + 1);
    expect(socket().last()).toMatchObject({ t: 'update', id });
  });

  it('says which epoch it is on, and ends when the file has moved to another', () => {
    for (const news of [{ t: 'epoch', epoch: 9 }, { t: 'error', code: 'BAD_EPOCH', message: 'x' }]) {
      const onSuperseded = vi.fn();
      const { socket, timers } = setup({ epoch: 7, onSuperseded });
      socket().open();
      expect(socket().last()).toEqual({ t: 'hello', since: 0, epoch: 7 });
      socket().receive(news);
      expect(onSuperseded).toHaveBeenCalledTimes(1);
      expect(socket().readyState).toBe(3);
      expect(timers).toHaveLength(0);
    }
  });

  it('refuses an update too large to relay without sending any of it', async () => {
    const { client, socket } = setup();
    socket().open();
    socket().receive({ t: 'sync', updates: [], head: 0 });
    expect(client.send(new Uint8Array(1_100_000))).toBe(false);
    expect(client.pending).toBe(0);
    expect(client.send(enc('small'))).toBe(true);
  });
});
