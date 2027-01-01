/** The live form of a diagram: what two people editing at once each keep. */

import { describe, it, expect } from 'vitest';
import * as Y from 'yjs';
import {
  LiveDiagram, LOCAL, seedState, withUniqueIds, type DiagramContent,
} from '@/app/(apps)/diagrams/editor/live/liveDiagram';
import { REMOTE } from '@/lib/liveFile';
import type { DiagramConnector, DiagramPage, DiagramShape } from '@/app/(apps)/diagrams/types';

const shape = (id: string, over: Partial<DiagramShape> = {}): DiagramShape => ({
  id, type: 'rectangle', x: 0, y: 0, width: 10, height: 10, label: id,
  style: { fill: '#fff', stroke: '#000', strokeWidth: 1, fontSize: 12, fontFamily: 'Inter', textColor: '#000', opacity: 1 },
  ...over,
});
const connector = (id: string, sourceId: string, targetId: string): DiagramConnector => ({
  id, type: 'straight', sourceId, targetId, waypoints: [], label: '',
  style: { stroke: '#000', strokeWidth: 1, startArrow: 'none', endArrow: 'open', fontSize: 12, fontFamily: 'Inter', textColor: '#000', opacity: 1 },
});
const page = (id: string, shapes: DiagramShape[], connectors: DiagramConnector[] = []): DiagramPage =>
  ({ id, name: id, shapes, connectors, strokes: [] });
const doc = (...pages: DiagramPage[]): DiagramContent => ({ version: 1, pages });

function open(content: DiagramContent) {
  const live = new LiveDiagram();
  live.load(seedState(content));
  return live;
}
/** Edit the page called `id`. */
function edit(live: LiveDiagram, id: string, change: (p: DiagramPage) => DiagramPage) {
  const prev = live.read();
  live.write({ ...prev, pages: prev.pages.map((p) => (p.id === id ? change(p) : p)) }, prev);
}
const set = (live: LiveDiagram, id: string, change: Partial<DiagramShape>) =>
  edit(live, 'p', (p) => ({ ...p, shapes: p.shapes.map((s) => (s.id === id ? { ...s, ...change } : s)) }));
function sync(a: LiveDiagram, b: LiveDiagram) {
  const ua = Y.encodeStateAsUpdate(a.ydoc, Y.encodeStateVector(b.ydoc));
  const ub = Y.encodeStateAsUpdate(b.ydoc, Y.encodeStateVector(a.ydoc));
  Y.applyUpdate(b.ydoc, ua, REMOTE);
  Y.applyUpdate(a.ydoc, ub, REMOTE);
  expect(a.read()).toEqual(b.read());
}
const ids = (live: LiveDiagram, at = 0) => live.read().pages[at].shapes.map((s) => s.id);

describe('LiveDiagram', () => {
  it('gives back the diagram it was given, order and unknown fields included', () => {
    const content = {
      ...doc(page('p', [shape('b'), shape('a', { data: { rows: [1, { k: null }] } })], [connector('c', 'a', 'b')]), page('q', [])),
      madeBy: 'someone newer',
    };
    expect(open(content).read()).toEqual(content);
  });

  it('starts the same file as the same bytes everywhere, so opening it twice does not double it', () => {
    const content = doc(page('p', [shape('a'), shape('b')]));
    expect(seedState(content)).toEqual(seedState(structuredClone(content)));
    const a = open(content);
    const b = open(content);
    sync(a, b);
    expect(ids(a)).toEqual(['a', 'b']);
  });

  it('keeps both edits: different shapes, and different properties of one shape', () => {
    const content = doc(page('p', [shape('a'), shape('b')]));
    const x = open(content);
    const y = open(content);
    set(x, 'a', { x: 50 });
    set(y, 'b', { label: 'B!' });
    set(x, 'b', { y: 70 });
    edit(x, 'p', (p) => ({ ...p, shapes: p.shapes.map((s) => ({ ...s, style: { ...s.style, fill: 'red' } })) }));
    set(y, 'a', { style: { ...shape('a').style, fontSize: 30 } });
    sync(x, y);
    const [a, b] = x.read().pages[0].shapes;
    expect(a).toMatchObject({ x: 50, style: { fill: 'red', fontSize: 30 } });
    expect(b).toMatchObject({ y: 70, label: 'B!', style: { fill: 'red' } });
  });

  it('keeps shapes added at the same moment, and restacks only what was restacked', () => {
    const content = doc(page('p', [shape('a'), shape('b'), shape('c')]));
    const x = open(content);
    const y = open(content);
    edit(x, 'p', (p) => ({ ...p, shapes: [...p.shapes, shape('x')] }));
    edit(y, 'p', (p) => ({ ...p, shapes: [...p.shapes, shape('y')] }));
    edit(y, 'p', (p) => ({ ...p, shapes: [p.shapes[2], ...p.shapes.filter((_, i) => i !== 2)] }));
    sync(x, y);
    expect(ids(x).slice(0, 3)).toEqual(['c', 'a', 'b']);
    expect(ids(x).slice(3).sort()).toEqual(['x', 'y']);
  });

  it('leaves a shape deleted by one while the other moves it, with no line to nowhere', () => {
    const content = doc(page('p', [shape('a'), shape('b')]));
    const x = open(content);
    const y = open(content);
    edit(x, 'p', (p) => ({ ...p, shapes: p.shapes.filter((s) => s.id !== 'a') }));
    set(y, 'a', { x: 9 });
    edit(y, 'p', (p) => ({ ...p, connectors: [connector('c', 'a', 'b')] }));
    sync(x, y);
    expect(ids(x)).toEqual(['b']);
    expect(x.read().pages[0].connectors).toEqual([]);
  });

  it('undoes one’s own edits and nobody else’s, deletions included', () => {
    const content = doc(page('p', [shape('a'), shape('b')], [connector('c', 'a', 'b')]));
    const x = open(content);
    const y = open(content);
    const undo = new Y.UndoManager([x.meta, x.pages], { trackedOrigins: new Set([LOCAL]), captureTimeout: 0 });
    edit(x, 'p', (p) => ({ ...p, shapes: p.shapes.filter((s) => s.id !== 'a'), connectors: [] }));
    set(y, 'b', { label: 'theirs' });
    sync(x, y);
    undo.undo();
    sync(x, y);
    expect(x.read().pages[0].shapes).toEqual([shape('a'), shape('b', { label: 'theirs' })]);
    expect(x.read().pages[0].connectors).toHaveLength(1);
    undo.redo();
    expect(ids(x)).toEqual(['b']);
  });

  it('makes edits again on a file that has since changed, touching only what they touched', () => {
    const before = doc(page('p', [shape('a'), shape('b'), shape('gone')]));
    const mine = open(before);
    const prev = mine.read();
    set(mine, 'a', { x: 5 });
    set(mine, 'gone', { x: 5 });
    edit(mine, 'p', (p) => ({ ...p, shapes: [...p.shapes, shape('new')] }));
    const next = mine.read();

    const theirs = open(doc(page('p', [shape('a', { label: 'renamed' }), shape('b', { y: 3 }), shape('added')])));
    theirs.write(next, prev);
    const shapes = theirs.read().pages[0].shapes;
    expect(shapes.find((s) => s.id === 'a')).toMatchObject({ x: 5, label: 'renamed' });
    expect(shapes.find((s) => s.id === 'b')).toMatchObject({ y: 3 });
    expect(shapes.map((s) => s.id).sort()).toEqual(['a', 'added', 'b', 'new']);
  });

  it('keeps the objects of what did not change', () => {
    const live = open(doc(page('p', [shape('a'), shape('b')]), page('q', [shape('z')])));
    const before = live.read();
    set(live, 'a', { x: 1 });
    const after = live.read();
    expect(after.pages[1]).toBe(before.pages[1]);
    expect(after.pages[0].shapes[1]).toBe(before.pages[0].shapes[1]);
    expect(after.pages[0].shapes[0]).not.toBe(before.pages[0].shapes[0]);
    set(live, 'a', { x: 1 });
    expect(live.read()).toBe(after);
  });

  it('does not save what was deleted, though undo still has it', () => {
    const live = open(doc(page('p', [shape('a')])));
    const undo = new Y.UndoManager([live.meta, live.pages], { trackedOrigins: new Set([LOCAL]), captureTimeout: 0 });
    set(live, 'a', { label: 'SECRET-LABEL' });
    edit(live, 'p', (p) => ({ ...p, shapes: [] }));
    const text = (bytes: Uint8Array) => new TextDecoder().decode(bytes);
    expect(text(Y.encodeStateAsUpdate(live.ydoc))).toContain('SECRET-LABEL');
    expect(text(live.state())).not.toContain('SECRET-LABEL');

    // And the undo still reaches somebody who only ever had the saved state.
    const other = new LiveDiagram();
    other.load(live.state());
    undo.undo();
    sync(live, other);
    expect(other.read().pages[0].shapes[0].label).toBe('SECRET-LABEL');
  });

  it('gives repeated and missing ids ones of their own instead of dropping shapes', () => {
    const messy = doc(page('p', [shape('a'), shape('a', { x: 9 }), { ...shape('z'), id: undefined as unknown as string }]));
    expect(ids(open(messy))).toEqual(['a', 'a~', 'shape-3']);
    expect(withUniqueIds(messy).pages[0].shapes).toHaveLength(3);
  });
});
