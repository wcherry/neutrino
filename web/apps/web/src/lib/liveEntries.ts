/**
 * Plain objects kept in a Yjs document one field at a time, so that two people changing different
 * things about one object both keep their change. Diagrams, Sheets and Slides sit on this.
 */

import * as Y from 'yjs';
import { positionsFor } from '@neutrino/api-lists/live';

export type Fields = Record<string, unknown>;
export type YMap = Y.Map<unknown>;

export function same(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== 'object' || typeof b !== 'object' || !a || !b) return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  const x = a as Fields;
  const y = b as Fields;
  const keys = Object.keys(x).filter((k) => x[k] !== undefined);
  return keys.length === Object.keys(y).filter((k) => y[k] !== undefined).length
    && keys.every((k) => same(x[k], y[k]));
}

/** Apply what changed from `prev` to `next`, and nothing else, to `map`. */
export function putFields(map: YMap, prev: Fields, next: Fields) {
  for (const key of Object.keys(prev)) if (!(key in next) && map.has(key)) map.delete(key);
  for (const [key, value] of Object.entries(next)) {
    if (!same(prev[key], value) && !same(map.get(key), value)) map.set(key, value);
  }
}

/** The one stretch `after` replaced in `before`: `cut` characters at `at`, by `added`. */
export function textChange(before: string, after: string): { at: number; cut: number; added: string } {
  const shorter = Math.min(before.length, after.length);
  let at = 0;
  while (at < shorter && before[at] === after[at]) at += 1;
  // Never between the two halves of an emoji: half of one can't be stored.
  const isHigh = (c: string | undefined) => !!c && c >= '\ud800' && c <= '\udbff';
  if (isHigh(before[at - 1])) at -= 1;
  let end = 0;
  while (end < shorter - at && before[before.length - 1 - end] === after[after.length - 1 - end]) end += 1;
  if (end > 0 && isHigh(before[before.length - 1 - end])) end -= 1;
  return { at, cut: before.length - end - at, added: after.slice(at, after.length - end) };
}

/** `theirs` with the change that turned `base` into `mine` made to it as well. */
export function mergeText(base: string, mine: string, theirs: string): string {
  if (mine === base || mine === theirs) return theirs;
  if (theirs === base) return mine;
  const a = textChange(base, mine);
  const b = textChange(base, theirs);
  const [first, second, isMineFirst] = a.at <= b.at ? [a, b, true] : [b, a, false];
  const firstEnd = first.at + first.cut;
  if (firstEnd <= second.at) {
    // Both at one place: what is stored already goes first, so that typing on doesn't get in front of it.
    if (firstEnd === second.at && first.cut === 0 && second.cut === 0 && isMineFirst) {
      return base.slice(0, b.at) + b.added + a.added + base.slice(b.at);
    }
    return base.slice(0, first.at) + first.added + base.slice(firstEnd, second.at) + second.added + base.slice(second.at + second.cut);
  }
  // They replaced some of the same text: that goes, and both replacements stay.
  return base.slice(0, first.at) + b.added + a.added + base.slice(Math.max(firstEnd, second.at + second.cut));
}

/** Put the change from `prev` to `next` into a shared text, leaving what others changed in it. */
export function putText(map: YMap, key: string, prev: string | undefined, next: string) {
  let text = map.get(key);
  if (!(text instanceof Y.Text)) {
    text = new Y.Text();
    map.set(key, text);
  }
  const shared = text as Y.Text;
  if (prev === next && shared.length > 0) return;
  const now = shared.toString();
  const { at, cut, added } = textChange(now, prev === undefined ? next : mergeText(prev, next, now));
  if (cut > 0) shared.delete(at, cut);
  if (added) shared.insert(at, added);
}

/** What each part of a shared document last read as: forgotten, with all it is in, when it changes. */
export class ReadCache {
  private readonly values = new Map<object, unknown>();

  constructor(private readonly ydoc: Y.Doc) {
    ydoc.on('afterTransaction', (tr: Y.Transaction) => {
      tr.changed.forEach((_keys, type) => {
        let t: Y.AbstractType<unknown> | null = type as unknown as Y.AbstractType<unknown>;
        while (t) {
          this.values.delete(t);
          t = t.parent as Y.AbstractType<unknown> | null;
        }
      });
      if (tr.changed.size > 0) this.values.delete(this.ydoc);
    });
  }

  /** `key` is a part of the document, or the document for all of it. */
  get<T>(key: object, make: () => T): T {
    const hit = this.values.get(key);
    if (hit !== undefined) return hit as T;
    const value = make();
    this.values.set(key, value);
    return value;
  }

  entries<T>(map: Y.Map<YMap>, make: (m: YMap, id: string) => T): T[] {
    return this.get(map, () => readCollection(map, make));
  }
}

/** Every entry needs an id of its own here; a file from elsewhere may have none, or repeat one. */
export function withIds<T extends { id: string }>(entries: readonly T[] | undefined, kind: string): T[] {
  const seen = new Set<string>();
  return (entries ?? []).map((entry, i) => {
    let id = typeof entry.id === 'string' && entry.id ? entry.id : `${kind}-${i + 1}`;
    while (seen.has(id)) id += '~';
    seen.add(id);
    return id === entry.id ? entry : { ...entry, id };
  });
}

const sameOrder = (a: readonly { id: string }[], b: readonly { id: string }[]) =>
  a.length === b.length && a.every((e, i) => e.id === b[i].id);

/**
 * Apply what changed from `prev` to `next` to a collection. An entry that both have but the shared
 * document no longer does was deleted by somebody else, and stays deleted.
 */
export function putCollection<T extends { id: string }>(
  map: Y.Map<YMap>,
  prev: readonly T[],
  next: readonly T[],
  put: (m: YMap, prev: T | undefined, next: T) => void,
  keepOne = false,
) {
  if (prev === next) return;
  const before = new Map(prev.map((e) => [e.id, e]));
  const wanted = new Set(next.map((e) => e.id));
  for (const id of before.keys()) if (!wanted.has(id) && map.has(id)) map.delete(id);

  // `keepOne`: with none left, the one being edited comes back.
  const bringBack = keepOne && map.size === 0;
  for (const entry of next) {
    const old = before.get(entry.id);
    let m = map.get(entry.id);
    if (!m) {
      if (old && !bringBack) continue;
      m = new Y.Map<unknown>();
      map.set(entry.id, m);
      put(m, undefined, entry);
    } else if (old !== entry) {
      put(m, old, entry);
    }
  }

  if (sameOrder(prev, next)) return;
  const ids = next.map((e) => e.id).filter((id) => map.has(id));
  const existing = new Map<string, string>();
  for (const id of ids) {
    const pos = map.get(id)?.get('pos');
    if (typeof pos === 'string') existing.set(id, pos);
  }
  positionsFor(ids, existing).forEach((pos, id) => {
    if (existing.get(id) !== pos) map.get(id)?.set('pos', pos);
  });
}

/** The entries of a collection in their order, each made by `make`. */
export function readCollection<T>(map: Y.Map<YMap>, make: (m: YMap, id: string) => T): T[] {
  const rows: { id: string; pos: string; value: T }[] = [];
  map.forEach((m, id) => rows.push({ id, pos: String(m.get('pos') ?? ''), value: make(m, id) }));
  rows.sort((a, b) => (a.pos < b.pos ? -1 : a.pos > b.pos ? 1 : a.id < b.id ? -1 : 1));
  return rows.map((r) => r.value);
}
