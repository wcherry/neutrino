/**
 * A document as several people can edit it at once: the text as the Collaboration extension keeps
 * it, plus the layout (page setup, header and footer, watermark, theme, properties), one field per
 * setting. `agent_docs/diagrams-live-editing.md`, "Documents", is the design.
 */

import * as Y from 'yjs';
import { DOMParser, DOMSerializer, type Node, type Schema } from '@tiptap/pm/model';
import { prosemirrorToYXmlFragment, yXmlFragmentToProseMirrorRootNode } from 'y-prosemirror';
import type { DocModel, DocNode } from '@/lib/ooxml/docx/mapping';
import type { LayoutMeta } from '@/lib/docBody';
import { SNAPSHOT } from '@/lib/liveFile';

/** Edits made again after the file was rewritten (`carry`). */
const CARRIED = Symbol('carried');

const same = (a: unknown, b: unknown) => a === b || JSON.stringify(a) === JSON.stringify(b);

export class LiveDoc {
  /** The name the Collaboration extension uses. */
  readonly body: Y.XmlFragment;
  readonly layout: Y.Map<unknown>;

  constructor(readonly ydoc: Y.Doc = new Y.Doc()) {
    this.body = ydoc.getXmlFragment('default');
    this.layout = ydoc.getMap('layout');
  }

  load(state: Uint8Array): this {
    Y.applyUpdate(this.ydoc, state, SNAPSHOT);
    return this;
  }

  readNode(schema: Schema): Node {
    return yXmlFragmentToProseMirrorRootNode(this.body, schema);
  }

  readBody(schema: Schema): DocNode {
    return this.readNode(schema).toJSON() as DocNode;
  }

  /** Null when the document has no layout of its own, and so has the defaults. */
  readLayout(): Partial<LayoutMeta> | null {
    return this.layout.size > 0 ? (this.layout.toJSON() as Partial<LayoutMeta>) : null;
  }

  /** Change settings. One that already has the value given is left alone. */
  writeLayout(change: Partial<LayoutMeta>, origin: unknown = 'layout'): void {
    this.ydoc.transact(() => {
      for (const [key, value] of Object.entries(change)) {
        if (value !== undefined && !same(this.layout.get(key), value)) this.layout.set(key, value);
      }
    }, origin);
  }

  /** Make the text `node`, touching only what differs. */
  writeNode(node: Node, origin: unknown): void {
    this.ydoc.transact(() => { prosemirrorToYXmlFragment(node, this.body); }, origin);
  }
}

/**
 * A stored document as the editor's schema has it. One that breaks the schema's rules is put
 * through the HTML parser, which mends it: the live document would drop the offending parts.
 */
function nodeOf(schema: Schema, json: object): Node {
  const node = schema.nodeFromJSON(json);
  if (node.childCount === 0) return schema.topNodeType.createAndFill()!;
  try {
    node.check();
    return node;
  } catch {
    const holder = document.createElement('div');
    holder.appendChild(DOMSerializer.fromSchema(schema).serializeFragment(node.content));
    return DOMParser.fromSchema(schema).parse(holder);
  }
}

/**
 * The client id the starting state is made under: from the content, so everybody who opens the same
 * file builds the same bytes, which merge into one copy, and two builds of the app that read the
 * file differently can't mix up theirs.
 */
function clientFor(text: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i += 1) hash = Math.imul(hash ^ text.charCodeAt(i), 0x01000193) >>> 0;
  return hash || 1;
}

/** The live state a plain document starts from; `null` for one with nothing in it yet. */
export function seedDocState(schema: Schema, model: { doc: object; meta: Partial<LayoutMeta> | null } | null): Uint8Array {
  const node = model ? nodeOf(schema, model.doc) : schema.topNodeType.createAndFill()!;
  const live = new LiveDoc();
  live.ydoc.clientID = clientFor(JSON.stringify([node.toJSON(), model?.meta ?? null]));
  live.writeNode(node, SNAPSHOT);
  if (model?.meta) live.writeLayout(model.meta, SNAPSHOT);
  return Y.encodeStateAsUpdate(live.ydoc);
}

/**
 * Make again on `live`, the document as something else has since rewritten it, the edits that turned
 * `base` into `mine`.
 *
 * The rewritten text is put on top of `base` as if somebody had typed the difference there, and
 * merged with `mine` like any two people's edits. The result is then what `live` is changed to.
 */
export function carryEdits(schema: Schema, live: LiveDoc, base: Uint8Array, mine: Uint8Array): void {
  const before = new LiveDoc().load(base);
  const layoutBefore = before.layout.toJSON();
  before.writeNode(live.readNode(schema), CARRIED);
  before.load(mine);
  live.writeNode(before.readNode(schema), CARRIED);

  const after = new LiveDoc().load(mine).layout.toJSON();
  const changed = Object.entries(after).filter(([key, value]) => !same(layoutBefore[key], value));
  live.writeLayout(Object.fromEntries(changed), CARRIED);
}

export type { DocModel };
