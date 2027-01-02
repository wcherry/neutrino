/**
 * A presentation as a Yjs document, for live editing (`agent_docs/live-slides.md`).
 *
 * The editor keeps working on plain `SlidePresentation`s, as Diagrams does on its documents: `write`
 * folds one edit in as the smallest set of field changes, and `read` gives the result back.
 *
 * Layout of the Y.Doc:
 * - `meta`   Y.Map: `theme` as one value, the slide master as `master.<name>`, and any other
 *   top-level field
 * - `slides` Y.Map<id, Y.Map>: the slide's fields, `pos` (its fractional position), `notes` as a
 *   Y.Text, and `elements`, a Y.Map<id, Y.Map> of each element's fields and `pos`. A `style` or
 *   `animation` is spread over one key per property, and a text box's `content` is a Y.Text.
 */

import * as Y from 'yjs';
import { cleanState, SNAPSHOT } from '@/lib/liveFile';
import { putCollection, putFields, putText, ReadCache, withIds, type Fields, type YMap } from '@/lib/liveEntries';
import type { Slide, SlideElement, SlidePresentation } from '../slideEditorTypes';

/** The origin of edits made here. */
export const LOCAL = 'local';

/** Fields that are objects of settings, each kept as `<field>.<name>`. */
const SPREAD = ['style', 'animation', 'master'];
/** Not fields: the entry's id and place, and what is shared as text or as a collection. */
const APART = new Set(['id', 'pos', 'content', 'notes', 'elements', 'slides']);

function fieldsOf(entry: object | undefined): Fields {
  const out: Fields = {};
  for (const [key, value] of Object.entries(entry ?? {})) {
    if (APART.has(key) || value === undefined) continue;
    if (SPREAD.includes(key) && value && typeof value === 'object') {
      for (const [name, v] of Object.entries(value)) if (v !== undefined) out[`${key}.${name}`] = v;
    } else {
      out[key] = value;
    }
  }
  return out;
}

/** The reverse of `fieldsOf`, into `out`. */
function readFields(m: YMap, out: Fields): Fields {
  m.forEach((value, key) => {
    if (APART.has(key)) return;
    const dot = key.indexOf('.');
    const field = key.slice(0, dot);
    if (dot > 0 && SPREAD.includes(field)) {
      ((out[field] ??= {}) as Fields)[key.slice(dot + 1)] = value;
    } else {
      out[key] = value;
    }
  });
  return out;
}

const contentOf = (el: SlideElement | undefined) => (el?.type === 'text' ? el.content ?? '' : undefined);

function putElement(m: YMap, prev: SlideElement | undefined, next: SlideElement) {
  putFields(m, fieldsOf(prev), fieldsOf(next));
  const content = contentOf(next);
  if (content !== undefined) putText(m, 'content', contentOf(prev), content);
}

function putSlide(m: YMap, prev: Slide | undefined, next: Slide) {
  putFields(m, fieldsOf(prev), fieldsOf(next));
  putText(m, 'notes', prev && (prev.notes ?? ''), next.notes ?? '');
  let elements = m.get('elements') as Y.Map<YMap> | undefined;
  if (!elements) {
    elements = new Y.Map<YMap>();
    m.set('elements', elements);
  }
  putCollection<SlideElement>(elements, prev?.elements ?? [], next.elements ?? [], putElement);
}

/** Changes within this long of each other are one undo step: a drag, not each move of the mouse. */
const HISTORY_DELAY = 500;

const EMPTY = { slides: [] } as unknown as SlidePresentation;

export class LiveDeck {
  readonly ydoc = new Y.Doc();
  private readonly meta = this.ydoc.getMap<unknown>('meta');
  private readonly slides = this.ydoc.getMap<YMap>('slides');
  private readonly cache = new ReadCache(this.ydoc);

  /** The presentation as it stands. What did not change is the same object as last time. */
  read(): SlidePresentation {
    return this.cache.get(this.ydoc, () => ({
      ...readFields(this.meta, {}),
      slides: this.cache.entries(this.slides, (m, id) => this.readSlide(m, id)),
    } as unknown as SlidePresentation));
  }

  /**
   * Make the edit that turned `prev` into `next`. Only the difference between the two is applied, so
   * whatever others changed since `prev` stays.
   */
  write(next: SlidePresentation, prev: SlidePresentation, origin: unknown = LOCAL): void {
    if (next === prev) return;
    this.ydoc.transact(() => {
      putFields(this.meta, fieldsOf(prev), fieldsOf(next));
      putCollection(this.slides, prev.slides, next.slides, putSlide, true);
    }, origin);
  }

  load(state: Uint8Array): void {
    Y.applyUpdate(this.ydoc, state, SNAPSHOT);
  }

  /** Undo and redo of the edits made here. What others did is left as it is. */
  history(): Y.UndoManager {
    return new Y.UndoManager([this.meta, this.slides], { trackedOrigins: new Set([LOCAL]), captureTimeout: HISTORY_DELAY });
  }

  /** The state to save, without the content of anything deleted. */
  state(): Uint8Array {
    return cleanState(this.ydoc);
  }

  private readSlide(m: YMap, id: string): Slide {
    return this.cache.get(m, () => {
      const elements = m.get('elements') as Y.Map<YMap> | undefined;
      return {
        ...readFields(m, { id }),
        elements: elements ? this.cache.entries(elements, (e, eid) => this.readElement(e, eid)) : [],
        notes: String(m.get('notes') ?? ''),
      } as unknown as Slide;
    });
  }

  private readElement(m: YMap, id: string): SlideElement {
    return this.cache.get(m, () => {
      const element = readFields(m, { id });
      if (element.type === 'text') {
        element.content = String(m.get('content') ?? '');
        element.style ??= {};
      }
      return element as unknown as SlideElement;
    });
  }
}

/**
 * The live state a plain presentation starts from. Built under one fixed client id and from the
 * content alone, so everybody who opens the same file builds the same bytes, which merge into one
 * copy. Anything that changes those bytes for the same presentation needs a new `SEED_CLIENT`.
 */
const SEED_CLIENT = 1;

export function seedDeckState(deck: SlidePresentation): Uint8Array {
  const seed = new LiveDeck();
  seed.ydoc.clientID = SEED_CLIENT;
  const slides = withIds(deck.slides, 'slide').map((s) => ({ ...s, elements: withIds(s.elements, 'element') }));
  seed.write({ ...deck, slides }, EMPTY, SNAPSHOT);
  return Y.encodeStateAsUpdate(seed.ydoc);
}
