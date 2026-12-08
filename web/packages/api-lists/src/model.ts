/**
 * The list document — the decrypted body of an `application/x-neutrino-list` file.
 * The format is specified in `agent_docs/lists-app.md`; this module is its only
 * reader and writer on the web.
 *
 * Two rules shape everything here:
 *
 *  - **Lenient in, faithful out.** A body from a newer client may carry fields this
 *    build has never heard of. They are kept (`extra`) and written back, so opening a
 *    list in an older tab never strips what a newer one added.
 *  - **Pure.** Every operation returns a new document; nothing mutates. The editor's
 *    undo history and the live sync's diffing both rely on reference inequality
 *    meaning "changed".
 *
 * The list's *name* is not in here: it is the Drive file name, so a rename is a
 * Drive rename and there is no second copy to drift.
 */

export const LIST_FORMAT_VERSION = 1;

export const LIST_TYPES = ['checklist', 'numbered', 'bulleted', 'board'] as const;
export type ListType = (typeof LIST_TYPES)[number];

export const LIST_DENSITIES = ['comfortable', 'compact'] as const;
export type ListDensity = (typeof LIST_DENSITIES)[number];

/** Where completed items go: left in place, sunk to the bottom, or hidden. */
export const COMPLETED_PLACEMENTS = ['inline', 'bottom', 'hidden'] as const;
export type CompletedPlacement = (typeof COMPLETED_PLACEMENTS)[number];

/**
 * Palette names, not hex — each maps to a theme token in the editor's CSS, so a
 * list's color follows light/dark and the looks rather than baking one in.
 */
export const LIST_COLORS = ['gray', 'red', 'orange', 'amber', 'green', 'teal', 'blue', 'indigo', 'purple', 'pink'] as const;
export type ListColor = (typeof LIST_COLORS)[number];

/** A person on an item: a Neutrino user by id, or any name typed in. */
export type ListPerson = { userId: string; name?: string } | { name: string };

export interface BoardColumn {
  id: string;
  name: string;
}

export interface ListSettings {
  type: ListType;
  color: ListColor;
  /** A single emoji, or absent. */
  icon?: string;
  density: ListDensity;
  completed: CompletedPlacement;
  /** Board columns, in order. Always present so switching to a board is instant. */
  columns: BoardColumn[];
}

export interface ListItem {
  id: string;
  name: string;
  description?: string;
  /** `YYYY-MM-DD` or an RFC 3339 date-time. */
  due?: string;
  /** RFC 3339. Present exactly when the item is completed. */
  completedAt?: string;
  completedBy?: ListPerson;
  owner?: ListPerson;
  /** Board column id. Items with none (or an unknown one) show in the first column. */
  column?: string;
  /** Fields this build does not know, kept verbatim. */
  extra?: Record<string, unknown>;
}

/** Front matter values are scalars or string lists, like Notes' properties. */
export type FrontMatterValue = string | number | boolean | string[];

export interface ListDocument {
  version: number;
  frontMatter: Record<string, FrontMatterValue>;
  settings: ListSettings;
  items: ListItem[];
  /** Top-level fields this build does not know, kept verbatim. */
  extra?: Record<string, unknown>;
}

export const DEFAULT_COLUMNS: readonly BoardColumn[] = [
  { id: 'todo', name: 'To do' },
  { id: 'doing', name: 'Doing' },
  { id: 'done', name: 'Done' },
];

export const DEFAULT_SETTINGS: Readonly<ListSettings> = {
  type: 'checklist',
  color: 'blue',
  density: 'comfortable',
  completed: 'inline',
  columns: DEFAULT_COLUMNS.map((c) => ({ ...c })),
};

function newId(): string {
  return globalThis.crypto.randomUUID();
}

export function createList(overrides: Partial<ListSettings> = {}): ListDocument {
  return {
    version: LIST_FORMAT_VERSION,
    frontMatter: {},
    settings: { ...DEFAULT_SETTINGS, columns: DEFAULT_SETTINGS.columns.map((c) => ({ ...c })), ...overrides },
    items: [],
  };
}

export function createItem(fields: Partial<Omit<ListItem, 'id'>> = {}): ListItem {
  return { id: newId(), name: '', ...fields };
}

// ── Parsing ───────────────────────────────────────────────────────────────────

const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const str = (v: unknown): string | undefined => (typeof v === 'string' ? v : undefined);
const oneOf = <T extends string>(options: readonly T[], v: unknown, fallback: T): T =>
  options.includes(v as T) ? (v as T) : fallback;

function parsePerson(v: unknown): ListPerson | undefined {
  if (!isObject(v)) return undefined;
  const userId = str(v.userId);
  const name = str(v.name);
  if (userId) return name ? { userId, name } : { userId };
  if (name && name.trim()) return { name };
  return undefined;
}

function parseFrontMatter(v: unknown): Record<string, FrontMatterValue> {
  if (!isObject(v)) return {};
  const out: Record<string, FrontMatterValue> = {};
  for (const [key, value] of Object.entries(v)) {
    if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') out[key] = value;
    else if (Array.isArray(value)) out[key] = value.filter((x): x is string => typeof x === 'string');
  }
  return out;
}

function parseColumns(v: unknown): BoardColumn[] {
  if (!Array.isArray(v)) return DEFAULT_COLUMNS.map((c) => ({ ...c }));
  const seen = new Set<string>();
  const columns: BoardColumn[] = [];
  for (const c of v) {
    if (!isObject(c)) continue;
    const id = str(c.id);
    if (!id || seen.has(id)) continue;
    seen.add(id);
    columns.push({ id, name: str(c.name) ?? id });
  }
  return columns.length ? columns : DEFAULT_COLUMNS.map((c) => ({ ...c }));
}

function parseSettings(v: unknown): ListSettings {
  const s = isObject(v) ? v : {};
  const icon = str(s.icon);
  return {
    type: oneOf(LIST_TYPES, s.type, DEFAULT_SETTINGS.type),
    color: oneOf(LIST_COLORS, s.color, DEFAULT_SETTINGS.color),
    ...(icon ? { icon } : {}),
    density: oneOf(LIST_DENSITIES, s.density, DEFAULT_SETTINGS.density),
    completed: oneOf(COMPLETED_PLACEMENTS, s.completed, DEFAULT_SETTINGS.completed),
    columns: parseColumns(s.columns),
  };
}

const ITEM_KEYS = new Set(['id', 'name', 'description', 'due', 'completedAt', 'completedBy', 'owner', 'column']);
const DOC_KEYS = new Set(['version', 'frontMatter', 'settings', 'items']);

function extraOf(v: Record<string, unknown>, known: Set<string>): Record<string, unknown> | undefined {
  const extra = Object.fromEntries(Object.entries(v).filter(([k]) => !known.has(k)));
  return Object.keys(extra).length ? extra : undefined;
}

function parseItem(v: unknown, seen: Set<string>): ListItem | null {
  if (!isObject(v)) return null;
  let id = str(v.id);
  // A duplicate or missing id would make two rows one in React and in the live sync.
  if (!id || seen.has(id)) id = newId();
  seen.add(id);
  const item: ListItem = { id, name: str(v.name) ?? '' };
  const description = str(v.description);
  if (description) item.description = description;
  const due = str(v.due);
  if (due) item.due = due;
  const completedAt = str(v.completedAt);
  if (completedAt) item.completedAt = completedAt;
  const completedBy = parsePerson(v.completedBy);
  if (completedBy) item.completedBy = completedBy;
  const owner = parsePerson(v.owner);
  if (owner) item.owner = owner;
  const column = str(v.column);
  if (column) item.column = column;
  const extra = extraOf(v, ITEM_KEYS);
  if (extra) item.extra = extra;
  return item;
}

/**
 * Read a stored body. Returns `null` for bytes that are not a list at all — the
 * editor then refuses to open rather than offering a blank list whose first
 * autosave would overwrite them. An empty body is a newly created list (the server
 * writes no seed), and the caller handles that before calling this.
 */
export function parseList(raw: string): ListDocument | null {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!isObject(value) || !Array.isArray(value.items)) return null;
  const seen = new Set<string>();
  const doc: ListDocument = {
    version: typeof value.version === 'number' ? value.version : LIST_FORMAT_VERSION,
    frontMatter: parseFrontMatter(value.frontMatter),
    settings: parseSettings(value.settings),
    items: value.items.map((i) => parseItem(i, seen)).filter((i): i is ListItem => i !== null),
  };
  const extra = extraOf(value, DOC_KEYS);
  if (extra) doc.extra = extra;
  return doc;
}

export function serializeList(doc: ListDocument): string {
  const items = doc.items.map(({ extra, ...item }) => ({ ...extra, ...item }));
  return JSON.stringify({
    ...doc.extra,
    version: Math.max(doc.version, LIST_FORMAT_VERSION),
    frontMatter: doc.frontMatter,
    settings: doc.settings,
    items,
  });
}

// ── Operations ────────────────────────────────────────────────────────────────

export function updateSettings(doc: ListDocument, patch: Partial<ListSettings>): ListDocument {
  return { ...doc, settings: { ...doc.settings, ...patch } };
}

export function setFrontMatter(doc: ListDocument, frontMatter: Record<string, FrontMatterValue>): ListDocument {
  return { ...doc, frontMatter };
}

/** Insert `item` after the item with id `afterId`, or at the end when there is none. */
export function insertItem(doc: ListDocument, item: ListItem, afterId?: string | null): ListDocument {
  const at = afterId ? doc.items.findIndex((i) => i.id === afterId) : -1;
  const items = [...doc.items];
  items.splice(at < 0 ? items.length : at + 1, 0, item);
  return { ...doc, items };
}

/**
 * Change one item. Optional fields set to `undefined` (or an empty string, for the
 * text ones) are removed rather than stored empty, so "clear the due date" leaves
 * no `"due": ""` behind.
 */
export function updateItem(doc: ListDocument, id: string, patch: Partial<Omit<ListItem, 'id'>>): ListDocument {
  let changed = false;
  const items = doc.items.map((item) => {
    if (item.id !== id) return item;
    changed = true;
    const next: ListItem = { ...item, ...patch };
    for (const key of ['description', 'due', 'completedAt', 'completedBy', 'owner', 'column'] as const) {
      if (next[key] === undefined || next[key] === '') delete next[key];
    }
    return next;
  });
  return changed ? { ...doc, items } : doc;
}

export function removeItem(doc: ListDocument, id: string): ListDocument {
  const items = doc.items.filter((i) => i.id !== id);
  return items.length === doc.items.length ? doc : { ...doc, items };
}

/** Move an item to `toIndex` in the whole list (not the visible subset). */
export function moveItem(doc: ListDocument, id: string, toIndex: number): ListDocument {
  const from = doc.items.findIndex((i) => i.id === id);
  if (from < 0) return doc;
  const items = [...doc.items];
  const [item] = items.splice(from, 1);
  const to = Math.max(0, Math.min(items.length, toIndex));
  if (to === from) return doc;
  items.splice(to, 0, item);
  return { ...doc, items };
}

export const isCompleted = (item: ListItem): boolean => !!item.completedAt;

/**
 * Check an item off, or back on. Completing records when and by whom; on a board
 * it also moves the card to the last column, which is where "done" lives.
 */
export function setCompleted(
  doc: ListDocument,
  id: string,
  completed: boolean,
  by?: ListPerson,
  now: () => Date = () => new Date(),
): ListDocument {
  const lastColumn = doc.settings.columns[doc.settings.columns.length - 1]?.id;
  const firstColumn = doc.settings.columns[0]?.id;
  if (completed) {
    return updateItem(doc, id, {
      completedAt: now().toISOString(),
      completedBy: by,
      ...(doc.settings.type === 'board' && lastColumn ? { column: lastColumn } : {}),
    });
  }
  const item = doc.items.find((i) => i.id === id);
  return updateItem(doc, id, {
    completedAt: undefined,
    completedBy: undefined,
    // Unchecking a card in Done sends it back to the start; one elsewhere stays put.
    ...(doc.settings.type === 'board' && item?.column === lastColumn && firstColumn && firstColumn !== lastColumn
      ? { column: firstColumn }
      : {}),
  });
}

/** The column an item shows in: its own if it still exists, else the first. */
export function columnOf(doc: ListDocument, item: ListItem): string | undefined {
  const ids = doc.settings.columns.map((c) => c.id);
  return item.column && ids.includes(item.column) ? item.column : ids[0];
}

/**
 * Move a card to a column. Landing in the last column completes it and leaving it
 * un-completes it, so the board and the checklist view of the same list agree.
 */
export function moveToColumn(
  doc: ListDocument,
  id: string,
  columnId: string,
  by?: ListPerson,
  now: () => Date = () => new Date(),
): ListDocument {
  const item = doc.items.find((i) => i.id === id);
  if (!item) return doc;
  const lastColumn = doc.settings.columns[doc.settings.columns.length - 1]?.id;
  const done = columnId === lastColumn;
  return updateItem(doc, id, {
    column: columnId,
    ...(done && !item.completedAt ? { completedAt: now().toISOString(), completedBy: by } : {}),
    ...(!done && item.completedAt ? { completedAt: undefined, completedBy: undefined } : {}),
  });
}

/**
 * A card dropped on a board: into `columnId`, before the card `beforeId`, or after
 * the column's last card when there is none. Completion follows the column, as in
 * `moveToColumn`. Position is in the whole list, so the order survives switching
 * the list back to a checklist.
 */
export function placeCard(
  doc: ListDocument,
  id: string,
  columnId: string,
  beforeId: string | null,
  by?: ListPerson,
  now: () => Date = () => new Date(),
): ListDocument {
  if (beforeId === id) return doc;
  const moved = moveToColumn(doc, id, columnId, by, now);
  const without = moved.items.filter((i) => i.id !== id);
  const card = moved.items.find((i) => i.id === id);
  if (!card) return doc;
  let at: number;
  if (beforeId) {
    at = without.findIndex((i) => i.id === beforeId);
  } else {
    // After the column's last card; an empty column puts it at the end of the list.
    let last = -1;
    without.forEach((i, index) => { if (columnOf(moved, i) === columnId) last = index; });
    at = last < 0 ? without.length : last + 1;
  }
  if (at < 0) at = without.length;
  const items = [...without.slice(0, at), card, ...without.slice(at)];
  return items.every((item, index) => item === doc.items[index]) ? doc : { ...moved, items };
}

/**
 * The items in display order for a non-board list: `bottom` sinks completed ones
 * (stable, so each group keeps its own order), `hidden` drops them. A bulleted list
 * has no completion state on screen, so placement does not apply to it.
 */
export function visibleItems(doc: ListDocument): ListItem[] {
  const { type, completed } = doc.settings;
  if (type === 'bulleted' || completed === 'inline') return doc.items;
  if (completed === 'hidden') return doc.items.filter((i) => !isCompleted(i));
  return [...doc.items.filter((i) => !isCompleted(i)), ...doc.items.filter(isCompleted)];
}

/** A due date's day, for comparing with today regardless of a time part. */
export function dueDay(due: string): string {
  return due.slice(0, 10);
}

/** Whether an open item's due date has passed, as of `today` (`YYYY-MM-DD`). */
export function isOverdue(item: ListItem, today: string): boolean {
  return !!item.due && !isCompleted(item) && dueDay(item.due) < today;
}

/** Searchable plain text of a list: item names and descriptions, and front matter values. */
export function extractListText(raw: string): string {
  const doc = raw ? parseList(raw) : null;
  if (!doc) return '';
  const parts: string[] = [];
  for (const value of Object.values(doc.frontMatter)) {
    if (Array.isArray(value)) parts.push(...value);
    else parts.push(String(value));
  }
  for (const item of doc.items) {
    if (item.name) parts.push(item.name);
    if (item.description) parts.push(item.description);
  }
  return parts.join(' ').replace(/\s+/g, ' ').trim();
}

export function personLabel(person: ListPerson | undefined): string {
  if (!person) return '';
  return person.name ?? ('userId' in person ? 'Unknown user' : '');
}
