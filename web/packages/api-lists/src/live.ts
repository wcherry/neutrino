/**
 * A list as a Yjs document, for live editing (agent_docs/lists-app.md, Phase 3).
 *
 * The editor keeps working on plain `ListDocument`s. `writeList` folds a changed document into
 * the shared one as the smallest set of field changes, and `readList` reads it back, so two
 * people editing different items (or different fields of one item) both keep their change.
 * Every field is last-writer-wins on its own; text is not merged character by character.
 *
 * Layout of the Y.Doc:
 * - `meta`        Y.Map: `version`, `extra` (top-level fields this build does not know)
 * - `settings`    Y.Map: one key per setting
 * - `frontMatter` Y.Map: one key per property
 * - `items`       Y.Map<id, Y.Map>: each item's fields, plus `pos`, its fractional position
 *
 * Kept on its own entry point (`@neutrino/api-lists/live`) so the package index, which the app
 * shell loads, does not bring Yjs with it.
 */

import * as Y from 'yjs';
import { createList, parseList, serializeList, type ListDocument, type ListItem } from './model';

/** Origins for transactions, so the editor can tell its own changes from arrivals. */
export const LOCAL = 'local';
export const REMOTE = 'remote';
export const SNAPSHOT = 'snapshot';
/** A correction made on load (see `loadSnapshot`): sent to others, but not the user's to undo. */
export const RECONCILE = 'reconcile';

/** The live state carried in the saved body: the Yjs state, and the last relay update in it. */
export interface RelaySnapshot {
  seq: number;
  /** Base64 of `Y.encodeStateAsUpdate`. */
  state: string;
}

const ITEM_FIELDS = ['name', 'description', 'due', 'completedAt', 'completedBy', 'owner', 'column', 'extra'] as const;

// ── Fractional positions ──────────────────────────────────────────────────────

const DIGITS = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz';

/**
 * A key strictly between `a` and `b` in string order (`''` is the start, `null` the end). Keys
 * never end in `0`, which is what keeps a midpoint always available.
 */
function midpoint(a: string, b: string | null): string {
  if (b !== null) {
    let n = 0;
    while ((a[n] ?? '0') === b[n]) n++;
    if (n > 0) return b.slice(0, n) + midpoint(a.slice(n), b.slice(n));
  }
  const da = a ? DIGITS.indexOf(a[0]) : 0;
  const db = b !== null ? DIGITS.indexOf(b[0]) : DIGITS.length;
  if (db - da > 1) return DIGITS[Math.round((da + db) / 2)];
  if (b !== null && b.length > 1) return b.slice(0, 1);
  return DIGITS[da] + midpoint(a.slice(1), null);
}

export function keyBetween(a: string | null, b: string | null): string {
  if (a !== null && b !== null && a >= b) throw new Error(`keyBetween: ${a} >= ${b}`);
  return midpoint(a ?? '', b);
}

/** `n` keys between `a` and `b`, in order, splitting the gap evenly so keys stay short. */
export function keysBetween(a: string | null, b: string | null, n: number): string[] {
  if (n <= 0) return [];
  const c = keyBetween(a, b);
  if (n === 1) return [c];
  const left = Math.floor((n - 1) / 2);
  return [...keysBetween(a, c, left), c, ...keysBetween(c, b, n - 1 - left)];
}

/** Indexes of a longest strictly increasing run in `values` (nulls never take part). */
function longestIncreasing(values: (string | null)[]): Set<number> {
  const tails: number[] = [];
  const prev: number[] = new Array(values.length).fill(-1);
  values.forEach((v, i) => {
    if (v === null) return;
    let lo = 0;
    let hi = tails.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if ((values[tails[mid]] as string) < v) lo = mid + 1;
      else hi = mid;
    }
    if (lo > 0) prev[i] = tails[lo - 1];
    tails[lo] = i;
  });
  const keep = new Set<number>();
  for (let i = tails.length ? tails[tails.length - 1] : -1; i !== -1; i = prev[i]) keep.add(i);
  return keep;
}

/**
 * Positions for `ids` in this order, keeping every existing position it can (the longest run
 * already in order) and giving the rest new ones between their kept neighbours. Moving one item
 * therefore changes one position, not every item after it.
 */
export function positionsFor(ids: string[], existing: Map<string, string>): Map<string, string> {
  const current = ids.map((id) => existing.get(id) ?? null);
  const keep = longestIncreasing(current);
  const out = new Map<string, string>();
  let i = 0;
  while (i < ids.length) {
    if (keep.has(i)) {
      out.set(ids[i], current[i] as string);
      i++;
      continue;
    }
    let j = i;
    while (j < ids.length && !keep.has(j)) j++;
    const lower = i > 0 ? out.get(ids[i - 1]) ?? null : null;
    const upper = j < ids.length ? (current[j] as string) : null;
    keysBetween(lower, upper, j - i).forEach((key, k) => out.set(ids[i + k], key));
    i = j;
  }
  return out;
}

// ── Reading and writing ───────────────────────────────────────────────────────

function same(a: unknown, b: unknown): boolean {
  return a === b || JSON.stringify(a) === JSON.stringify(b);
}

/** Set `key` only when it changed, and delete it for `undefined`. */
function put(map: Y.Map<unknown>, key: string, value: unknown) {
  if (value === undefined) {
    if (map.has(key)) map.delete(key);
  } else if (!same(map.get(key), value)) {
    map.set(key, value);
  }
}

function syncRecord(map: Y.Map<unknown>, record: Record<string, unknown>) {
  for (const key of Array.from(map.keys())) if (!(key in record)) map.delete(key);
  for (const [key, value] of Object.entries(record)) put(map, key, value);
}

/**
 * Fold `doc` into `ydoc`, changing only what differs. Runs in one transaction with `origin`;
 * pass `LOCAL` for the user's edits so they are sent, and undone by the undo manager.
 */
export function writeList(ydoc: Y.Doc, doc: ListDocument, origin: unknown = LOCAL): void {
  ydoc.transact(() => {
    const meta = ydoc.getMap<unknown>('meta');
    put(meta, 'version', doc.version);
    const { relay: _relay, ...extra } = doc.extra ?? {};
    put(meta, 'extra', Object.keys(extra).length ? extra : undefined);
    syncRecord(ydoc.getMap('settings'), doc.settings as unknown as Record<string, unknown>);
    syncRecord(ydoc.getMap('frontMatter'), doc.frontMatter);

    const items = ydoc.getMap<Y.Map<unknown>>('items');
    const wanted = new Set(doc.items.map((i) => i.id));
    for (const id of Array.from(items.keys())) if (!wanted.has(id)) items.delete(id);

    const existing = new Map<string, string>();
    items.forEach((m, id) => {
      const pos = m.get('pos');
      if (typeof pos === 'string') existing.set(id, pos);
    });
    const positions = positionsFor(doc.items.map((i) => i.id), existing);

    for (const item of doc.items) {
      let m = items.get(item.id);
      if (!m) {
        m = new Y.Map<unknown>();
        items.set(item.id, m);
      }
      put(m, 'pos', positions.get(item.id));
      for (const field of ITEM_FIELDS) put(m, field, item[field]);
    }
  }, origin);
}

/**
 * The list `ydoc` holds. Pass the previous result as `prev` to keep the objects of items that
 * did not change, so React only re-renders the rows that did.
 */
export function readList(ydoc: Y.Doc, prev?: ListDocument): ListDocument {
  const meta = ydoc.getMap<unknown>('meta');
  const base = createList();
  const settings = { ...base.settings, ...(ydoc.getMap('settings').toJSON() as Partial<ListDocument['settings']>) };
  const frontMatter = ydoc.getMap('frontMatter').toJSON() as ListDocument['frontMatter'];

  const before = new Map(prev?.items.map((i) => [i.id, i]));
  const rows: { pos: string; item: ListItem }[] = [];
  ydoc.getMap<Y.Map<unknown>>('items').forEach((m, id) => {
    const item: ListItem = { id, name: '' };
    for (const field of ITEM_FIELDS) {
      const value = m.get(field);
      if (value !== undefined) (item as unknown as Record<string, unknown>)[field] = value;
    }
    if (typeof item.name !== 'string') item.name = '';
    const old = before.get(id);
    rows.push({ pos: String(m.get('pos') ?? ''), item: old && same(old, item) ? old : item });
  });
  rows.sort((a, b) => (a.pos < b.pos ? -1 : a.pos > b.pos ? 1 : a.item.id < b.item.id ? -1 : 1));

  const extra = meta.get('extra') as Record<string, unknown> | undefined;
  const doc: ListDocument = {
    version: typeof meta.get('version') === 'number' ? (meta.get('version') as number) : base.version,
    frontMatter: prev && same(prev.frontMatter, frontMatter) ? prev.frontMatter : frontMatter,
    settings: prev && same(prev.settings, settings) ? prev.settings : settings,
    items: rows.map((r) => r.item),
  };
  if (extra) doc.extra = extra;
  if (prev && serializeList(prev) === serializeList(doc)) return prev;
  return doc;
}

/**
 * A Y.Doc for a list that has never been live. Built under one fixed client id, so two people
 * opening the same plain list at once build byte-identical histories that merge into one copy
 * rather than two. The caller then loads it into a doc of its own.
 */
export function seedState(doc: ListDocument): Uint8Array {
  const seed = new Y.Doc();
  seed.clientID = 1;
  writeList(seed, doc, SNAPSHOT);
  return Y.encodeStateAsUpdate(seed);
}

// ── The saved body ────────────────────────────────────────────────────────────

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

export { toBase64 as bytesToBase64, fromBase64 as base64ToBytes };

/** The relay state a saved body carries, or null for a list saved before it went live. */
export function relayOf(doc: ListDocument): { seq: number; state: Uint8Array } | null {
  const relay = doc.extra?.relay as Partial<RelaySnapshot> | undefined;
  if (!relay || typeof relay.seq !== 'number' || typeof relay.state !== 'string') return null;
  try {
    return { seq: relay.seq, state: fromBase64(relay.state) };
  } catch {
    return null;
  }
}

/**
 * Load a saved body into `ydoc`, merging with whatever it already holds (a reload after the relay
 * reported a gap keeps the user's unsent edits), and return the relay number it is current to.
 *
 * A body whose plain fields disagree with its own Yjs state was saved by something that does not
 * keep the state (an older build, another client): the plain fields win. The correction is worked
 * out against the snapshot alone, never against `ydoc`, so it cannot undo local edits; it arrives
 * with origin `RECONCILE`, which the editor sends on like an edit.
 */
export function loadSnapshot(ydoc: Y.Doc, raw: string): number {
  const doc = parseList(raw);
  if (!doc) throw new Error('not a list');
  const relay = relayOf(doc);
  if (!relay) {
    Y.applyUpdate(ydoc, seedState(doc), SNAPSHOT);
    return 0;
  }
  Y.applyUpdate(ydoc, relay.state, SNAPSHOT);

  const { relay: _relay, ...rest } = doc.extra ?? {};
  const plain: ListDocument = { ...doc };
  if (Object.keys(rest).length) plain.extra = rest;
  else delete plain.extra;
  const saved = new Y.Doc();
  Y.applyUpdate(saved, relay.state);
  if (serializeList(readList(saved)) !== serializeList(plain)) {
    const before = Y.encodeStateVector(saved);
    writeList(saved, plain, RECONCILE);
    Y.applyUpdate(ydoc, Y.encodeStateAsUpdate(saved, before), RECONCILE);
  }
  return relay.seq;
}

/** The body to save: the plain list, which every reader understands, plus the live state. */
export function serializeLive(ydoc: Y.Doc, seq: number): string {
  const doc = readList(ydoc);
  const relay: RelaySnapshot = { seq, state: toBase64(Y.encodeStateAsUpdate(ydoc)) };
  return serializeList({ ...doc, extra: { ...doc.extra, relay } });
}
