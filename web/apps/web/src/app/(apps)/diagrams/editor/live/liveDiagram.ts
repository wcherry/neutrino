/**
 * A diagram as a Yjs document, for live editing (agent_docs/diagrams-live-editing.md).
 *
 * The editor keeps working on plain `DiagramDocument`s. `write` folds one edit into the shared
 * document as the smallest set of field changes, and `read` gives the result back, so two people
 * editing different shapes, or different properties of one shape, both keep their change. Every
 * field is last-writer-wins on its own; text is not merged character by character.
 *
 * Layout of the Y.Doc:
 * - `meta`  Y.Map: `version`, and any top-level field this build does not know
 * - `pages` Y.Map<id, Y.Map>: the page's own fields, `pos` (its fractional position), and
 *   `shapes`, `connectors` and `strokes`, each a Y.Map<id, Y.Map> of the entry's fields and `pos`.
 *   A `style` is spread over one `style.<name>` key per property.
 *
 * The viewport is not in here: where somebody is looking is their own business.
 */

import * as Y from 'yjs';
import { positionsFor } from '@neutrino/api-lists/live';
import type { DiagramDocument, DiagramPage } from '../../types';

/** Origins for transactions, so the editor can tell its own changes from arrivals. */
export const LOCAL = 'local';
export const REMOTE = 'remote';
export const SNAPSHOT = 'snapshot';

/** What is shared of a diagram: everything but the viewport. */
export type DiagramContent = Omit<DiagramDocument, 'viewport'>;

type Fields = Record<string, unknown>;
type Entry = Fields & { id: string };
type YMap = Y.Map<unknown>;

const COLLECTIONS = ['shapes', 'connectors', 'strokes'] as const;
/** Top-level fields that are not the shared document's. */
const NOT_SHARED = new Set(['pages', 'viewport', 'live', 'svgPageIndex']);
const NOT_PAGE_FIELDS = new Set<string>(['id', 'pos', ...COLLECTIONS]);
const STYLE = 'style.';

const EMPTY: DiagramContent = { version: 1, pages: [] };

function same(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== 'object' || typeof b !== 'object' || !a || !b) return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  const x = a as Fields;
  const y = b as Fields;
  const keys = Object.keys(x).filter((k) => x[k] !== undefined);
  return keys.length === Object.keys(y).filter((k) => y[k] !== undefined).length
    && keys.every((k) => same(x[k], y[k]));
}

// ── Plain → fields ──────────────────────────────────────────────────────────

/** An entry's fields as they are stored: no id, no `undefined`, `style` spread out. */
function entryFields(entry: Entry | undefined): Fields {
  const out: Fields = {};
  for (const [key, value] of Object.entries(entry ?? {})) {
    if (key === 'id' || key === 'pos' || value === undefined) continue;
    if (key === 'style' && value && typeof value === 'object') {
      for (const [name, v] of Object.entries(value)) if (v !== undefined) out[STYLE + name] = v;
    } else {
      out[key] = value;
    }
  }
  return out;
}

function pageFields(page: DiagramPage | undefined): Fields {
  const out: Fields = {};
  for (const [key, value] of Object.entries(page ?? {})) {
    if (!NOT_PAGE_FIELDS.has(key) && value !== undefined) out[key] = value;
  }
  return out;
}

function metaFields(doc: DiagramContent): Fields {
  const out: Fields = {};
  for (const [key, value] of Object.entries(doc)) {
    if (!NOT_SHARED.has(key) && value !== undefined) out[key] = value;
  }
  return out;
}

/** Apply what changed from `prev` to `next`, and nothing else, to `map`. */
function putFields(map: YMap, prev: Fields, next: Fields) {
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
function putCollection<T extends { id: string }>(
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

  // A diagram has at least one page: with none left, the one being edited comes back.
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

function putPage(m: YMap, prev: DiagramPage | undefined, next: DiagramPage) {
  putFields(m, pageFields(prev), pageFields(next));
  for (const name of COLLECTIONS) {
    let map = m.get(name) as Y.Map<YMap> | undefined;
    // All three from the start: made later, two people adding the first stroke at once would each
    // make a collection, and only one would survive.
    if (!map) {
      map = new Y.Map<YMap>();
      m.set(name, map);
    }
    putCollection<Entry>(
      map,
      (prev?.[name] ?? []) as unknown as Entry[],
      (next[name] ?? []) as unknown as Entry[],
      (e, p, n) => putFields(e, entryFields(p), entryFields(n)),
    );
  }
}

// ── The document ────────────────────────────────────────────────────────────

export class LiveDiagram {
  readonly ydoc = new Y.Doc();
  readonly meta = this.ydoc.getMap<unknown>('meta');
  readonly pages = this.ydoc.getMap<YMap>('pages');
  /** What each part last read as. Dropped, with everything it is in, when it changes. */
  private readonly cache = new Map<object, unknown>();

  constructor() {
    this.ydoc.on('afterTransaction', (tr: Y.Transaction) => {
      tr.changed.forEach((_keys, type) => {
        let t: Y.AbstractType<unknown> | null = type as unknown as Y.AbstractType<unknown>;
        while (t) {
          this.cache.delete(t);
          t = t.parent as Y.AbstractType<unknown> | null;
        }
      });
      if (tr.changed.size > 0) this.cache.delete(this);
    });
  }

  /** The diagram as it stands. What did not change is the same object as last time. */
  read(): DiagramContent {
    return this.cached(this, () => {
      const pages = this.entries(this.pages, (m, id) => this.readPage(m, id));
      return {
        version: 1,
        ...this.meta.toJSON(),
        pages,
      };
    });
  }

  /**
   * Make the edit that turned `prev` into `next`. Only the difference between the two is applied,
   * so whatever others changed since `prev` stays.
   */
  write(next: DiagramContent, prev: DiagramContent, origin: unknown = LOCAL): void {
    if (next === prev) return;
    this.ydoc.transact(() => {
      putFields(this.meta, metaFields(prev), metaFields(next));
      putCollection(this.pages, prev.pages, next.pages, putPage, true);
    }, origin);
  }

  /** Merge a saved live state in. */
  load(state: Uint8Array, origin: unknown = SNAPSHOT): void {
    Y.applyUpdate(this.ydoc, state, origin);
  }

  /**
   * The state to save. Read back through a fresh document first, which drops the content of
   * everything deleted: this one keeps it for undo, and a saved file must not.
   */
  state(): Uint8Array {
    const clean = new Y.Doc();
    Y.applyUpdate(clean, Y.encodeStateAsUpdate(this.ydoc));
    return Y.encodeStateAsUpdate(clean);
  }

  private cached<T>(key: object, make: () => T): T {
    const hit = this.cache.get(key);
    if (hit !== undefined) return hit as T;
    const value = make();
    this.cache.set(key, value);
    return value;
  }

  private entries<T>(map: Y.Map<YMap>, make: (m: YMap, id: string) => T): T[] {
    return this.cached(map, () => {
      const rows: { id: string; pos: string; value: T }[] = [];
      map.forEach((m, id) => rows.push({ id, pos: String(m.get('pos') ?? ''), value: make(m, id) }));
      rows.sort((a, b) => (a.pos < b.pos ? -1 : a.pos > b.pos ? 1 : a.id < b.id ? -1 : 1));
      return rows.map((r) => r.value);
    });
  }

  private readPage(m: YMap, id: string): DiagramPage {
    return this.cached(m, () => {
      const page: Fields = { id, name: '' };
      m.forEach((value, key) => { if (!NOT_PAGE_FIELDS.has(key)) page[key] = value; });
      for (const name of COLLECTIONS) {
        const map = m.get(name) as Y.Map<YMap> | undefined;
        page[name] = map ? this.entries(map, (e, eid) => this.readEntry(e, eid, name !== 'strokes')) : [];
      }
      const out = page as unknown as DiagramPage;
      // Somebody deleted a shape while somebody else was connecting it. There is nothing to draw
      // the line to, and it comes back with the shape if the deletion is undone.
      const ids = new Set(out.shapes.map((s) => s.id));
      const attached = (end: string | null, point: unknown) => !end || ids.has(end) || !!point;
      if (out.connectors.some((c) => !attached(c.sourceId, c.startPoint) || !attached(c.targetId, c.endPoint))) {
        out.connectors = out.connectors.filter(
          (c) => attached(c.sourceId, c.startPoint) && attached(c.targetId, c.endPoint),
        );
      }
      return out;
    });
  }

  private readEntry(m: YMap, id: string, styled: boolean): Entry {
    return this.cached(m, () => {
      const entry: Entry = { id };
      const style: Fields = {};
      m.forEach((value, key) => {
        if (key.startsWith(STYLE)) style[key.slice(STYLE.length)] = value;
        else if (key !== 'pos') entry[key] = value;
      });
      if (styled) entry.style = style;
      return entry;
    });
  }
}

/** Every entry needs an id of its own here; a file from elsewhere may have none, or repeat one. */
function withIds<T extends { id: string }>(entries: readonly T[] | undefined, kind: string): T[] {
  const seen = new Set<string>();
  return (entries ?? []).map((entry, i) => {
    let id = typeof entry.id === 'string' && entry.id ? entry.id : `${kind}-${i + 1}`;
    while (seen.has(id)) id += '~';
    seen.add(id);
    return id === entry.id ? entry : { ...entry, id };
  });
}

export function withUniqueIds<T extends DiagramContent>(doc: T): T {
  const pages = withIds(doc.pages, 'page').map((p) => ({
    ...p,
    shapes: withIds(p.shapes, 'shape'),
    connectors: withIds(p.connectors, 'connector'),
    strokes: withIds(p.strokes, 'stroke'),
  }));
  return { ...doc, pages };
}

/**
 * The live state a plain diagram starts from. Built under one fixed client id and from the content
 * alone, so everybody who opens the same file builds the same bytes, which merge into one copy.
 * Anything that changes those bytes for the same diagram needs a new `SEED_CLIENT`.
 */
const SEED_CLIENT = 1;

export function seedState(doc: DiagramContent): Uint8Array {
  const seed = new LiveDiagram();
  seed.ydoc.clientID = SEED_CLIENT;
  seed.write(withUniqueIds(doc), EMPTY, SNAPSHOT);
  return Y.encodeStateAsUpdate(seed.ydoc);
}
