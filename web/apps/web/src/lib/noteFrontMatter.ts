/**
 * A note's YAML front matter (issue #257).
 *
 * A note is Markdown, and a `---` block at its very top holds structured
 * properties — what Obsidian, Jekyll and Hugo write, and what notes imported
 * from them carry. The block is recognised exactly as the Atlas spec (§4.1)
 * recognises one: `---` as the first line, closed by `---` or `...`, read as
 * YAML 1.1. Until this it fell through to the block parser, which showed it as
 * a divider and a paragraph of raw YAML.
 *
 * **Untouched front matter is written back byte for byte.** That is a promise to
 * whatever else edits the note — Obsidian, the iOS app — so nothing here ever
 * re-serialises the whole document: the `yaml` library's printer reformats keys
 * it was never asked to touch and drops the `Z` off a timestamp. An edit
 * replaces only the source text of the one property it changes, and everything
 * else in the block, comments and key order included, is left as it was.
 *
 * A few keys mean something (`title`, `tags`, `aliases`, `created`, `updated`);
 * every other key is kept and shown as a free-form property. Unreadable YAML is
 * never an error: the note opens, its properties read as empty, and the block
 * is kept exactly as it was until the user edits it as text.
 */

import { Document, isMap, isPair, isScalar, isSeq, parseDocument, Scalar, type Pair } from 'yaml';

export { splitFrontMatter, joinFrontMatter, type FrontMatter, type NoteParts } from './noteFrontMatterBlock';
import type { FrontMatter } from './noteFrontMatterBlock';

const YAML_OPTIONS = { version: '1.1' as const };

// ── Reading ─────────────────────────────────────────────────────────────────

export type PropertyKind = 'text' | 'list' | 'number' | 'checkbox' | 'date' | 'datetime' | 'other';

export interface NoteProperty {
  key: string;
  kind: PropertyKind;
  /** The value as the editor shows it: a string, a list of strings, a number or a boolean. */
  value: string | string[] | number | boolean | null;
}

/** The keys that mean something, in the order they are listed first. */
export const KNOWN_KEYS = ['title', 'aliases', 'tags', 'created', 'updated'] as const;

function parse(yaml: string) {
  const doc = parseDocument(yaml, YAML_OPTIONS);
  return doc.errors.length > 0 ? null : doc;
}

/** Whether `yaml` reads as a mapping (or is empty): anything else has no properties to show. */
export function isReadable(yaml: string): boolean {
  if (!yaml.trim()) return true;
  const doc = parse(yaml);
  return !!doc && (doc.contents === null || isMap(doc.contents));
}

function dateOnly(d: Date): boolean {
  return d.getUTCHours() === 0 && d.getUTCMinutes() === 0 && d.getUTCSeconds() === 0 && d.getUTCMilliseconds() === 0;
}

function kindOf(value: unknown): { kind: PropertyKind; value: NoteProperty['value'] } {
  if (value === null || value === undefined) return { kind: 'text', value: '' };
  if (value instanceof Date) {
    return dateOnly(value)
      ? { kind: 'date', value: value.toISOString().slice(0, 10) }
      : { kind: 'datetime', value: value.toISOString() };
  }
  if (typeof value === 'string') return { kind: 'text', value };
  if (typeof value === 'number') return { kind: 'number', value };
  if (typeof value === 'boolean') return { kind: 'checkbox', value };
  if (Array.isArray(value) && value.every(v => typeof v === 'string' || typeof v === 'number')) {
    return { kind: 'list', value: value.map(String) };
  }
  return { kind: 'other', value: null };
}

/**
 * The properties in a front matter, in the order they are written. Keys that are
 * not plain strings (`? [a, b]: x`) are left out: they cannot be edited here, and
 * they stay in the block untouched.
 */
export function readProperties(yaml: string): NoteProperty[] {
  const doc = parse(yaml);
  if (!doc || !isMap(doc.contents)) return [];
  const out: NoteProperty[] = [];
  for (const item of doc.contents.items) {
    if (!isScalar(item.key) || typeof item.key.value !== 'string') continue;
    const node = item.value;
    // A mapping, or anything else that is not a scalar or a list, is shown as `other`.
    const js = node === null || node === undefined ? null
      : isScalar(node) ? node.value
        : isSeq(node) ? node.toJSON()
          : {};
    out.push({ key: item.key.value, ...kindOf(js) });
  }
  return out;
}

/** The meaning of a front matter's known keys. Anything unreadable contributes nothing. */
export interface NoteMeta {
  title: string | null;
  tags: string[];
  aliases: string[];
  created: string | null;
  updated: string | null;
}

const EMPTY_META: NoteMeta = { title: null, tags: [], aliases: [], created: null, updated: null };

function strings(value: unknown, splitter: RegExp): string[] {
  if (Array.isArray(value)) return value.filter(v => typeof v === 'string' || typeof v === 'number').map(v => String(v));
  if (typeof value === 'string') return value.split(splitter);
  return [];
}

function unique(values: string[]): string[] {
  const seen = new Set<string>();
  return values.filter(v => v !== '' && !seen.has(v.toLowerCase()) && !!seen.add(v.toLowerCase()));
}

/**
 * Tags and aliases are read as the Atlas spec (§6) reads them — a list, or a
 * string of comma- or space-separated tags; a tag's leading `#` is not part of
 * its name — so a note means the same thing in Notes and in an Atlas vault.
 */
export function noteMeta(frontMatter: FrontMatter | null): NoteMeta {
  if (!frontMatter) return EMPTY_META;
  const doc = parse(frontMatter.yaml);
  if (!doc || !isMap(doc.contents)) return EMPTY_META;
  const m = doc.toJS() as Record<string, unknown>;
  const title = typeof m.title === 'string' && m.title.trim() ? m.title.trim() : null;
  const tags = unique(strings(m.tags, /[,\s]+/u).map(t => t.trim().replace(/^#/, '')));
  const aliases = unique(strings(m.aliases, /,/u).map(a => a.trim()));
  const when = (v: unknown) => (v instanceof Date ? (dateOnly(v) ? v.toISOString().slice(0, 10) : v.toISOString())
    : typeof v === 'string' && v.trim() ? v.trim() : null);
  return { title, tags, aliases, created: when(m.created), updated: when(m.updated) };
}

// ── Editing ─────────────────────────────────────────────────────────────────

/** What an edit writes: the editor's value for a property of a given kind. */
export type PropertyInput =
  | { kind: 'text'; value: string }
  | { kind: 'list'; value: string[] }
  | { kind: 'number'; value: number }
  | { kind: 'checkbox'; value: boolean }
  | { kind: 'date'; value: string }
  | { kind: 'datetime'; value: string };

/** `key: value` as YAML, on as many lines as the value needs, with no trailing newline. */
function render(key: string, input: PropertyInput, flowList: boolean): string {
  const doc = new Document({}, YAML_OPTIONS);
  let node;
  switch (input.kind) {
    case 'date':
    case 'datetime': {
      const date = new Date(input.kind === 'date' ? `${input.value}T00:00:00Z` : input.value);
      // A date the browser cannot read is written as the text it is.
      node = Number.isNaN(date.getTime()) ? doc.createNode(input.value) : new Scalar(date);
      break;
    }
    case 'list': {
      node = doc.createNode(input.value);
      if (flowList && isSeq(node)) node.flow = true;
      break;
    }
    default:
      node = doc.createNode(input.value);
  }
  doc.set(doc.createNode(key), node);
  return String(doc).replace(/\n$/, '');
}

function pairFor(yaml: string, key: string): { doc: ReturnType<typeof parseDocument>; pair: Pair } | null {
  const doc = parse(yaml);
  if (!doc || !isMap(doc.contents)) return null;
  const pair = doc.contents.items.find(p => isScalar(p.key) && p.key.value === key);
  return pair && isPair(pair) ? { doc, pair } : null;
}

/**
 * The offsets a pair's text runs over: from its key to the end of its value. A
 * block collection's range runs on past its last line's newline, which belongs
 * to whatever follows, so trailing whitespace is left out of the span.
 */
function pairSpan(yaml: string, pair: Pair): [number, number] | null {
  const key = pair.key as { range?: [number, number, number] } | null;
  const value = pair.value as { range?: [number, number, number] } | null;
  if (!key?.range) return null;
  let end = value?.range ? value.range[1] : key.range[1];
  while (end > key.range[0] && /\s/.test(yaml[end - 1])) end--;
  return [key.range[0], end];
}

/**
 * `yaml` with `key` set to `input`. Only that property's text changes: its key
 * through the end of its value is replaced, so an inline comment after it, and
 * every other line, stay as written. A key that is not there yet is added at
 * the end. A flow list (`[a, b]`) stays a flow list.
 *
 * Returns null when `yaml` is not a readable mapping — the caller then leaves
 * the block alone rather than guess at it.
 */
export function setProperty(yaml: string, key: string, input: PropertyInput): string | null {
  if (!isReadable(yaml)) return null;
  const found = pairFor(yaml, key);
  if (!found) {
    const line = render(key, input, false);
    const trimmed = yaml.replace(/\s+$/, '');
    return trimmed ? `${trimmed}\n${line}` : line;
  }
  const span = pairSpan(yaml, found.pair);
  if (!span) return null;
  const flow = isSeq(found.pair.value) && !!found.pair.value.flow;
  return yaml.slice(0, span[0]) + render(key, input, flow) + yaml.slice(span[1]);
}

/** `yaml` without `key`: its lines go, everything else stays as written. */
export function deleteProperty(yaml: string, key: string): string | null {
  if (!isReadable(yaml)) return null;
  const found = pairFor(yaml, key);
  if (!found) return yaml;
  const span = pairSpan(yaml, found.pair);
  if (!span) return null;
  // Whole lines: from the start of the key's line to the end of the value's.
  const start = yaml.lastIndexOf('\n', span[0] - 1) + 1;
  const nl = yaml.indexOf('\n', span[1]);
  const end = nl < 0 ? yaml.length : nl + 1;
  return (yaml.slice(0, start) + yaml.slice(end)).replace(/\n$/, '');
}

/** Whether `key` can name a new property: a plain, unused key. */
export function canAddKey(yaml: string, key: string): boolean {
  const k = key.trim();
  if (!k || /[:#\n]/.test(k)) return false;
  return !readProperties(yaml).some(p => p.key === k);
}
