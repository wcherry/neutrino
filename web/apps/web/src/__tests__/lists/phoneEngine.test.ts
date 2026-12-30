/**
 * What the phone apps run (specs/lists/engine.js), as they run it: the bundle in a bare script engine, told
 * what happened and asked what to do. `Phone` does what an app does, `Server` what the file API and the relay do.
 */
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import * as path from 'node:path';
import * as vm from 'node:vm';
import { beforeAll, describe, expect, it } from 'vitest';
import { decryptFile, encryptFile, generateFileKey, initSodium } from '@neutrino/e2e-crypto';
import { createItem, createList, insertItem, parseList, serializeList, type ListDocument } from '@neutrino/api-lists/model';
import type { Command, Config, Edit, Event, State } from '@/app/(apps)/lists/editor/phoneSession';

const ROOT = path.resolve(__dirname, '../../../../../..');
const script = new vm.Script(readFileSync(`${ROOT}/specs/lists/engine.js`, 'utf8'));
const b64 = (b: Uint8Array) => Buffer.from(b).toString('base64');
const bytes = (s: string) => new Uint8Array(Buffer.from(s, 'base64'));
let key: Uint8Array;
beforeAll(async () => {
  await initSodium();
  key = generateFileKey();
});

interface Frame { t: string; id: string; data: string; since: number; through: number }

class Server {
  body = '';
  version = 1;
  saves = 0;
  log: { seq: number; from: string; data: string }[] = [];
  head = 0;
  compacted = 0;
  sockets = new Map<string, { phone: Phone; id: number; synced: boolean; conn: number }>();
  conns = 0;

  send(phone: Phone, socket: number, text: string) {
    const me = this.sockets.get(`${phone.name}/${socket}`);
    if (!me) return;
    const msg = JSON.parse(text) as Frame;
    const tell = (to: typeof me, m: object) => to.phone.later({ t: 'socketText', socket: to.id, text: JSON.stringify(m) });
    const others = () => [...this.sockets.values()].filter((s) => s !== me && s.synced);
    if (msg.t === 'hello') {
      if (msg.since < this.compacted) return tell(me, { t: 'gap', compactedThrough: this.compacted });
      me.synced = true;
      tell(me, { t: 'sync', updates: this.log.filter((u) => u.seq > msg.since), head: this.head });
    } else if (msg.t === 'update') {
      const u = { seq: ++this.head, from: phone.name, data: msg.data };
      this.log.push(u);
      for (const s of others()) tell(s, { t: 'update', ...u });
      tell(me, { t: 'ack', id: msg.id, seq: u.seq });
    } else if (msg.t === 'awareness') {
      for (const s of others()) tell(s, { t: 'awareness', conn: me.conn, from: phone.name, data: msg.data });
    } else if (msg.t === 'compact') {
      this.compacted = Math.max(this.compacted, msg.through);
      this.log = this.log.filter((u) => u.seq > this.compacted);
    }
  }
}

class Phone {
  list: ListDocument = createList();
  visible: string[] = [];
  state!: State;
  notices: string[] = [];
  /** What is on the device. */
  local: Config['local'] = null;
  closed: { dirty: boolean } | null = null;
  canEdit = true;
  signal = true;
  timers = new Map<number, number>();
  now = 0;
  queue: Event[] = [];
  private engine!: { start(c: string): string; event(e: string): string; rest(): string };

  constructor(readonly name: string, readonly server: Server) {}

  open(options: { sync?: boolean } = {}) {
    const context = vm.createContext({
      NeutrinoHost: {
        random: (n: number) => randomBytes(n).toString('base64'),
        seal: (s: string) => b64(encryptFile(bytes(s), key)),
        open: (s: string) => { try { return b64(decryptFile(bytes(s), key)); } catch { return ''; } },
      },
    });
    (context as { clock?: () => number }).clock = () => this.now;
    vm.runInContext('Date.now = function () { return clock(); };', context);
    script.runInContext(context);
    this.engine = vm.runInContext('NeutrinoLists', context);
    this.closed = null;
    this.timers.clear();
    this.do(this.engine.start(JSON.stringify({ id: 'f', me: { id: this.name, name: `Name of ${this.name}` }, local: this.local, ...options })));
    return this;
  }

  later(event: Event) { this.queue.push(event); }
  edit(edit: Edit) { this.tell({ t: 'edit', edit }); }
  tell(event: Event) { this.do(this.engine.event(JSON.stringify(event))); }

  async run() {
    const event = this.queue.shift();
    if (event && !this.closed) this.tell(event);
    for (let i = 0; i < 5; i++) await Promise.resolve();
    if (!this.closed) this.do(this.engine.rest());
  }

  lose() {
    this.signal = false;
    for (const [k, s] of this.server.sockets) {
      if (s.phone !== this) continue;
      this.server.sockets.delete(k);
      this.queue = this.queue.filter((e) => e.t !== 'socketText');
      this.later({ t: 'socketClosed', socket: s.id, code: 1006, reason: '' });
    }
  }

  private do(json: string) {
    for (const c of JSON.parse(json) as Command[]) {
      switch (c.t) {
        case 'list': this.list = c.list; this.visible = c.visible; break;
        case 'state': this.state = c.state; break;
        case 'keep': this.local = { body: c.body, dirty: c.dirty }; break;
        case 'notice': this.notices.push(c.text); break;
        case 'closed': this.closed = c; break;
        case 'timer': this.timers.set(c.id, this.now + c.ms); break;
        case 'cancelTimer': this.timers.delete(c.id); break;
        case 'load':
          this.later(this.signal
            ? { t: 'loaded', contentVersion: this.server.version, canEdit: this.canEdit, body: this.server.body }
            : { t: 'loadFailed', reason: 'offline' });
          break;
        case 'save':
          if (!this.signal) this.later({ t: 'saveFailed', reason: 'offline' });
          else if (c.contentVersion !== this.server.version) this.later({ t: 'saveFailed', reason: 'conflict' });
          else {
            Object.assign(this.server, { body: c.body, version: this.server.version + 1, saves: this.server.saves + 1 });
            this.later({ t: 'saved', contentVersion: this.server.version });
          }
          break;
        case 'connect':
          if (this.signal) {
            this.server.sockets.set(`${this.name}/${c.socket}`, { phone: this, id: c.socket, synced: false, conn: ++this.server.conns });
            this.later({ t: 'socketOpen', socket: c.socket });
          } else this.later({ t: 'socketClosed', socket: c.socket, code: 1006, reason: '' });
          break;
        case 'send': if (this.signal) this.server.send(this, c.socket, c.text); break;
        case 'disconnect': this.server.sockets.delete(`${this.name}/${c.socket}`); break;
        default:
      }
    }
  }
}

/** Deliver everything, letting `ms` go by. */
async function pass(ms: number, ...phones: Phone[]) {
  const end = Math.max(...phones.map((p) => p.now)) + ms;
  for (;;) {
    while (phones.some((p) => p.queue.length && !p.closed)) for (const p of phones) await p.run();
    const next = phones.filter((p) => !p.closed).flatMap((p) => [...p.timers].map(([id, at]) => ({ p, id, at }))).sort((a, b) => a.at - b.at)[0];
    if (!next || next.at > end) break;
    for (const p of phones) p.now = Math.max(p.now, next.at);
    next.p.timers.delete(next.id);
    next.p.tell({ t: 'timer', id: next.id });
  }
  for (const p of phones) p.now = end;
}

const names = (l: ListDocument) => l.items.map((i) => i.name);
const add = (name: string): Edit => ({ op: 'add', fields: { name } });
const item = (p: Phone, name: string) => p.list.items.find((i) => i.name === name)!;
const stored = (s: Server) => parseList(s.body)!;

/** Two phones with the same open list of three things. */
async function shopping() {
  const server = new Server();
  server.body = serializeList(['Milk', 'Bread', 'Tea'].reduce((l, name) => insertItem(l, createItem({ name })), createList()));
  const [a, b] = [new Phone('ann', server).open(), new Phone('bob', server).open()];
  await pass(3000, a, b);
  return { server, a, b };
}

it('is built from the current source', () => {
  execFileSync('node', [`${ROOT}/web/scripts/build-list-engine.mjs`, '--check'], { stdio: 'pipe' });
}, 60_000);

describe('a list on a phone', () => {
  it('gives a new list its first content', async () => {
    const server = new Server();
    const a = new Phone('ann', server).open();
    expect(a.state.content).toBe('none');
    await pass(3000, a);
    expect(a.state).toMatchObject({ content: 'ready', saved: 'saved', live: 'live', canEdit: true, canUndo: false });
    expect(stored(server).items).toEqual([]);
    expect(server.saves).toBe(1);
  });

  it('shows the other phone a tick at once, says who ticked it, and stores it', async () => {
    const { server, a, b } = await shopping();
    expect(server.saves).toBe(0);
    a.edit({ op: 'complete', item: item(a, 'Bread').id, done: true });
    expect(a.state).toMatchObject({ saved: 'device', canUndo: true });
    await pass(100, a, b);
    expect(item(b, 'Bread')).toMatchObject({ completedAt: expect.any(String), completedBy: { userId: 'ann', name: 'Name of ann' } });
    expect(server.saves).toBe(0);
    await pass(2000, a, b);
    expect(stored(server).items[1].completedAt).toBeTruthy();
    expect(server.saves).toBe(1); // by the one who made the change
    a.edit({ op: 'undo' });
    await pass(100, a, b);
    expect(item(b, 'Bread').completedAt).toBeUndefined();
  });

  it('opens and changes without a signal, and sends that when there is one', async () => {
    const { server, a, b } = await shopping();
    for (const p of [a, b]) p.tell({ t: 'close' });
    a.signal = false;
    a.open();
    expect(names(a.list)).toEqual(['Milk', 'Bread', 'Tea']);
    a.edit({ op: 'complete', item: item(a, 'Milk').id, done: true });
    a.edit(add('Eggs'));
    await pass(5000, a);
    expect(a.state).toMatchObject({ saved: 'device', live: 'connecting' });
    a.tell({ t: 'close' });
    expect(a.closed).toEqual({ t: 'closed', dirty: true });
    expect(a.local!.dirty).toBe(true);

    // Meanwhile, on the other one.
    b.open();
    await pass(1000, b);
    b.edit({ op: 'remove', item: item(b, 'Bread').id });
    await pass(3000, b);

    a.signal = true;
    a.open();
    await pass(200, a, b);
    expect(names(b.list)).toEqual(['Milk', 'Tea', 'Eggs']); // live, before it is saved
    expect(item(b, 'Milk').completedAt).toBeTruthy();
    await pass(3000, a, b);
    expect(names(stored(server))).toEqual(['Milk', 'Tea', 'Eggs']);
    expect(a.list).toEqual(b.list);
    expect(a.local!.dirty).toBe(false);
  });

  it('sends what is waiting without being opened, also to who has the list open', async () => {
    const { server, a, b } = await shopping();
    a.lose();
    a.edit(add('Eggs'));
    await pass(1000, a, b);
    a.tell({ t: 'close' });
    await pass(1000, a, b);
    expect(a.closed!.dirty).toBe(true);
    await pass(70_000, b);
    expect(b.state.peers).toEqual([]); // it stopped answering
    a.signal = true;
    a.open({ sync: true });
    await pass(5000, a, b);
    expect(a.closed).toEqual({ t: 'closed', dirty: false });
    expect(names(b.list)).toContain('Eggs');
    expect(names(stored(server))).toContain('Eggs');
    expect(b.state.peers).toEqual([]); // nobody is looking at it on that phone
  });

  it('gives up a sync that gets nowhere, and keeps the changes', async () => {
    const { a, b } = await shopping();
    b.tell({ t: 'close' });
    a.lose();
    a.edit(add('Eggs'));
    a.tell({ t: 'close' });
    await pass(1000, a);
    a.open({ sync: true });
    await pass(20_000, a);
    expect(a.closed!.dirty).toBe(true);
    expect(parseList(a.local!.body)!.items.map((i) => i.name)).toContain('Eggs');
  });

  it('tries again at once when the network is back', async () => {
    const { a, b } = await shopping();
    a.lose();
    await pass(200_000, a, b);
    expect(a.state.live).toBe('offline');
    b.edit(add('Eggs'));
    await pass(3000, b);
    a.signal = true;
    a.tell({ t: 'online' });
    await pass(10, a, b);
    expect(a.state.live).toBe('live');
    expect(names(a.list)).toContain('Eggs');
  });

  it('shows who else is here, until they leave', async () => {
    const { a, b } = await shopping();
    expect(a.state.peers).toMatchObject([{ userId: 'bob', name: 'Name of bob', focus: null }]);
    expect(b.state.peers).toMatchObject([{ userId: 'ann' }]);
    b.tell({ t: 'focus', item: item(b, 'Tea').id });
    await pass(10, a, b);
    expect(a.state.peers[0].focus).toBe(item(a, 'Tea').id);
    b.tell({ t: 'close' });
    await pass(10, a, b);
    expect(a.state.peers).toEqual([]);
  });

  it('merges a list someone saved without the relay', async () => {
    const { server, a, b } = await shopping();
    b.lose();
    b.edit(add('Eggs'));
    a.edit(add('Jam'));
    await pass(3000, a, b);
    b.signal = true;
    b.tell({ t: 'online' });
    await pass(5000, a, b);
    expect(new Set(names(stored(server)))).toEqual(new Set(['Milk', 'Bread', 'Tea', 'Eggs', 'Jam']));
    expect(a.list).toEqual(b.list);
  });

  it('takes the stored list as it is when it has nothing to add, so that a restored version stays', async () => {
    const { server, a, b } = await shopping();
    const before = server.body;
    a.edit(add('Eggs'));
    await pass(3000, a, b);
    for (const p of [a, b]) p.tell({ t: 'close' });
    Object.assign(server, { body: before, version: server.version + 1, log: [], compacted: 0, head: 0 });
    a.open();
    expect(names(a.list)).toContain('Eggs');
    await pass(3000, a);
    expect(names(a.list)).toEqual(['Milk', 'Bread', 'Tea']);
  });

  it('changes nothing for a viewer, who still sees the others’ edits', async () => {
    const { server, a, b } = await shopping();
    b.tell({ t: 'close' });
    b.canEdit = false;
    b.open();
    await pass(1000, a, b);
    b.edit(add('Nope'));
    a.edit(add('Eggs'));
    await pass(3000, a, b);
    expect(names(b.list)).toEqual(['Milk', 'Bread', 'Tea', 'Eggs']);
    expect(server.saves).toBe(1);
    expect(b.state).toMatchObject({ canEdit: false, saved: 'saved' });
  });

  it('writes nothing over a file it can’t read', async () => {
    const server = new Server();
    server.body = '{"not":"a list"}';
    const a = new Phone('ann', server).open();
    await pass(5000, a);
    a.edit(add('x'));
    expect(a.state).toMatchObject({ content: 'unreadable', canEdit: false });
    expect(server.saves).toBe(0);
    a.tell({ t: 'close' });
    expect(a.closed).toBeTruthy();
    expect(a.local).toBeNull();
  });

  it('moves, places, changes and clears', async () => {
    const { a, b } = await shopping();
    a.edit({ op: 'move', item: item(a, 'Tea').id, before: item(a, 'Milk').id });
    expect(names(a.list)).toEqual(['Tea', 'Milk', 'Bread']);
    a.edit({ op: 'move', item: item(a, 'Tea').id, before: null });
    expect(names(a.list)).toEqual(['Milk', 'Bread', 'Tea']);
    a.edit({ op: 'update', item: item(a, 'Milk').id, fields: { due: '2027-01-02', description: '2 litres' } });
    a.edit({ op: 'update', item: item(a, 'Milk').id, fields: { due: null } });
    a.edit({ op: 'settings', settings: { completed: 'hidden', icon: '🛒' } });
    a.edit({ op: 'complete', item: item(a, 'Bread').id, done: true });
    expect(a.visible).toEqual([item(a, 'Milk').id, item(a, 'Tea').id]);
    a.edit({ op: 'settings', settings: { type: 'board' } });
    a.edit({ op: 'place', item: item(a, 'Tea').id, column: 'done', before: item(a, 'Bread').id });
    await pass(100, a, b);
    expect(item(b, 'Milk')).toEqual({ id: item(a, 'Milk').id, name: 'Milk', description: '2 litres' });
    expect(item(b, 'Tea').completedAt).toBeTruthy();
    expect(names(b.list)).toEqual(['Milk', 'Tea', 'Bread']);
    expect(b.list.settings).toMatchObject({ type: 'board', icon: '🛒' });
  });

  it('ends the same on every phone, whatever order things arrive in', async () => {
    const { server, a, b } = await shopping();
    const c = new Phone('cat', server).open();
    const phones = [a, b, c];
    let seed = 7;
    const random = (n: number) => (seed = (seed * 48271) % 2147483647) % n;
    const added = new Set<string>();
    for (let i = 0; i < 150; i++) {
      const p = phones[random(3)];
      if (p.closed) { p.open(); continue; }
      const some = p.list.items[random(p.list.items.length)];
      const turn = random(12);
      if (turn < 4) { added.add(`n${i}`); p.edit(add(`n${i}`)); }
      else if (turn < 6) p.edit({ op: 'complete', item: some.id, done: !some.completedAt });
      else if (turn < 7) p.edit({ op: 'move', item: some.id, before: null });
      else if (turn < 8) p.lose();
      else if (turn < 10) { p.signal = true; p.tell({ t: 'online' }); }
      else if (turn < 11) p.tell({ t: 'close' });
      await pass(random(3) ? random(400) : 3000, ...phones);
    }
    for (const p of phones) {
      p.signal = true;
      if (p.closed) p.open();
      p.tell({ t: 'online' });
    }
    await pass(120_000, ...phones);
    expect(b.list).toEqual(a.list);
    expect(c.list).toEqual(a.list);
    expect(names(stored(server))).toEqual(names(a.list));
    for (const name of added) expect(names(a.list)).toContain(name);
    for (const p of phones) expect(p.local!.dirty).toBe(false);
  }, 60_000);
});
