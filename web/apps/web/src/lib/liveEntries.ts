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
