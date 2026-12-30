/** The live form of a document, and putting unsaved edits on a file something else rewrote. */

import { describe, it, expect } from 'vitest';
import * as Y from 'yjs';
import { getSchema } from '@tiptap/react';
import StarterKit from '@tiptap/starter-kit';
import { carryEdits, LiveDoc, seedDocState } from '@/app/(apps)/docs/editor/live/liveDoc';
import { cleanState, REMOTE } from '@/lib/liveFile';
import { DEFAULT_PAGE_SETUP } from '@neutrino/api-docs';
import { defaultHeaderFooterConfig } from '@/lib/docHeaderFooter';
import { readLiveState } from '@/lib/ooxmlContainer';
import { writeDocx } from '@/lib/ooxml/docx/write';
import { readDocx } from '@/lib/ooxml/docx/read';
import type { DocModel, DocNode } from '@/lib/ooxml/docx/mapping';

const schema = getSchema([StarterKit]);
const p = (text: string, bold = false): DocNode => ({
  type: 'paragraph',
  ...(text ? { content: [{ type: 'text', text, ...(bold ? { marks: [{ type: 'bold' }] } : {}) }] } : {}),
});
const doc = (...content: DocNode[]) => ({ type: 'doc', content });
const model = (content: object, meta: object | null = null) => ({ doc: content, meta: meta as never });
const open = (state: Uint8Array) => new LiveDoc().load(state);
const texts = (live: LiveDoc) => (live.readBody(schema).content ?? []).map((n) => (n.content ?? []).map((t) => t.text).join(''));
const edit = (live: LiveDoc, ...content: DocNode[]) => live.writeNode(schema.nodeFromJSON(doc(...content)), 'local');

describe('seedDocState', () => {
  it('holds the document and its layout, the same bytes each time', () => {
    const given = model(doc(p('one'), p('two', true)), { watermarkText: 'DRAFT' });
    const live = open(seedDocState(schema, given));
    expect(live.readBody(schema)).toEqual(given.doc);
    expect(live.readLayout()).toEqual({ watermarkText: 'DRAFT' });
    expect(seedDocState(schema, structuredClone(given))).toEqual(seedDocState(schema, given));

    // Opened twice, it is still one document.
    live.load(seedDocState(schema, structuredClone(given)));
    expect(texts(live)).toEqual(['one', 'two']);
  });

  it('starts a new document as one empty paragraph with the default layout', () => {
    const live = open(seedDocState(schema, null));
    expect(live.readBody(schema)).toEqual(doc(p('')));
    expect(live.readLayout()).toBeNull();
    expect(open(seedDocState(schema, model({ type: 'doc', content: [] }))).readBody(schema)).toEqual(doc(p('')));
  });

  it('mends what breaks the schema instead of losing it', () => {
    const live = open(seedDocState(schema, model({ type: 'doc', content: [{ type: 'text', text: 'loose' }, p('fine')] })));
    expect(texts(live)).toEqual(['loose', 'fine']);
  });
});

describe('carryEdits', () => {
  function rewritten(before: DocNode[], mine: DocNode[], theirs: DocNode[], layouts: object[] = [{}, {}, {}]) {
    const base = seedDocState(schema, model(doc(...before), layouts[0]));
    const editor = open(base);
    edit(editor, ...mine);
    editor.writeLayout(layouts[1]);
    const file = open(seedDocState(schema, model(doc(...theirs), layouts[2])));
    carryEdits(schema, file, base, Y.encodeStateAsUpdate(editor.ydoc));
    return file;
  }

  it('puts an edit in one paragraph next to theirs in another', () => {
    const file = rewritten([p('first'), p('second')], [p('first, mine'), p('second')], [p('first'), p('second, theirs'), p('third')]);
    expect(texts(file)).toEqual(['first, mine', 'second, theirs', 'third']);
  });

  it('merges two edits of one paragraph', () => {
    const file = rewritten([p('the quick fox')], [p('the very quick fox')], [p('the quick brown fox')]);
    expect(texts(file)).toEqual(['the very quick brown fox']);
  });

  it('keeps a paragraph typed here, and their deletion elsewhere', () => {
    const file = rewritten([p('a'), p('b'), p('c')], [p('a'), p('new'), p('b'), p('c')], [p('a'), p('b')]);
    expect(texts(file)).toEqual(['a', 'new', 'b']);
  });

  it('carries over the settings changed here and no others', () => {
    const file = rewritten([p('a')], [p('a')], [p('a')], [
      { watermarkText: '', bgColor: '', docTheme: 'default' },
      { watermarkText: 'DRAFT' },
      { watermarkText: '', bgColor: '#eee', docTheme: 'dark' },
    ]);
    expect(file.readLayout()).toEqual({ watermarkText: 'DRAFT', bgColor: '#eee', docTheme: 'dark' });
  });
});

describe('a document edited by two', () => {
  it('keeps both, and saves nothing of what was deleted', () => {
    const state = seedDocState(schema, model(doc(p('hello'), p('SECRET-TEXT'))));
    const x = open(state);
    const y = open(state);
    edit(x, p('hello x'), p('SECRET-TEXT'));
    edit(y, p('hello'), p(''), p('y'));
    Y.applyUpdate(x.ydoc, Y.encodeStateAsUpdate(y.ydoc), REMOTE);
    Y.applyUpdate(y.ydoc, Y.encodeStateAsUpdate(x.ydoc), REMOTE);
    expect(texts(x)).toEqual(['hello x', '', 'y']);
    expect(texts(y)).toEqual(texts(x));
    expect(new TextDecoder().decode(cleanState(x.ydoc))).not.toContain('SECRET');
  });
});

describe('the live state in a .docx', () => {
  const stamp = { file: 'd', epoch: 3, savedAs: 9, seq: 41, state: new Uint8Array([1, 2, 250]) };

  it('comes back as it was, beside a document any reader can still read', async () => {
    const meta = { pageSetup: DEFAULT_PAGE_SETUP, headerFooter: defaultHeaderFooterConfig(), properties: {} };
    const written = { doc: doc(p('hello')), meta } as unknown as DocModel;
    const plain = await writeDocx(written, { title: 'T' });
    const bytes = await writeDocx(written, { title: 'T', live: stamp });
    expect(await readLiveState(bytes)).toEqual(stamp);
    expect((await readDocx(bytes)).doc.content?.[0].content?.[0].text).toBe('hello');
    expect(await readLiveState(plain)).toBeNull();
    expect(await readLiveState(new Uint8Array([1, 2, 3]))).toBeNull();
  });
});
