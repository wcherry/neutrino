/** A presentation as a live document: what two people can change at once, and what a copy reads as. */

import { describe, it, expect } from 'vitest';
import * as Y from 'yjs';
import { LiveDeck, seedDeckState } from '@/app/(apps)/slides/editor/live/liveDeck';
import { mergeText, textChange } from '@/lib/liveEntries';
import type { Slide, SlideElement, SlidePresentation, TextElement } from '@/app/(apps)/slides/editor/slideEditorTypes';
import { SLIDE_STARTER_TEMPLATES } from '@/app/(apps)/slides/editor/slideStarterTemplates';

const text = (id: string, content: string): TextElement => ({
  id, type: 'text', x: 1, y: 2, w: 30, h: 10, content,
  style: { fontSize: 24, bold: false, italic: false, underline: false, color: '#111111', align: 'left', fontFamily: 'Inter' },
});
const slide = (id: string, elements: SlideElement[] = []): Slide =>
  ({ id, background: { type: 'color', value: '#ffffff' }, elements, notes: `notes ${id}`, transition: 'fade' });

const DECK = {
  slides: [slide('a', [text('t', 'hello world'), { id: 'v', type: 'video', x: 0, y: 0, w: 10, h: 10, url: 'u', autoplay: false, loop: false, muted: true, animation: { type: 'fade', duration: 500, delay: 0 } }]), slide('b')],
  theme: { name: 'Plain', primaryColor: '#1', backgroundColor: '#2', textColor: '#3', accentColor: '#4', fontFamily: 'Inter', defaultTransition: 'fade' },
  master: { background: '#fff', titleFontSize: 40, titleBold: true, titleColor: '#1', bodyFontSize: 20, bodyBold: false, bodyColor: '#2' },
} as SlidePresentation;

/** Windows on one presentation. `sync` hands everybody everything. */
function windows(n: number, deck = DECK) {
  const all = Array.from({ length: n }, () => {
    const live = new LiveDeck();
    live.load(seedDeckState(deck));
    return live;
  });
  return {
    all,
    sync: (order = all) => { for (const from of order) for (const to of all) if (to !== from) Y.applyUpdate(to.ydoc, Y.encodeStateAsUpdate(from.ydoc)); },
  };
}
const edit = (live: LiveDeck, change: (d: SlidePresentation) => SlidePresentation) => {
  const prev = live.read();
  live.write(change(prev), prev);
};
const onSlide = (id: string, change: (s: Slide) => Slide) => (d: SlidePresentation) =>
  ({ ...d, slides: d.slides.map((s) => (s.id === id ? change(s) : s)) });
const onElement = (id: string, change: object) => onSlide('a', (s) =>
  ({ ...s, elements: s.elements.map((e) => (e.id === id ? { ...e, ...change } as SlideElement : e)) }));

describe('a presentation as a live document', () => {
  it('reads back as it was', () => {
    expect(windows(1).all[0].read()).toEqual(DECK);
    for (const { build } of SLIDE_STARTER_TEMPLATES) {
      const deck = build();
      expect(windows(1, deck).all[0].read()).toEqual(deck);
    }
  });

  it('starts as the same bytes in every window', () => {
    expect(seedDeckState(DECK)).toEqual(seedDeckState(structuredClone(DECK)));
  });

  it('gives ids of their own to slides and elements that have none, or share one', () => {
    const { slides } = windows(1, { ...DECK, slides: [slide('a', [text('t', '1'), text('t', '2')]), slide('a'), { ...slide(''), id: undefined as unknown as string }] }).all[0].read();
    expect(new Set(slides.map((s) => s.id)).size).toBe(3);
    expect(slides[0].elements.map((e) => (e as TextElement).content)).toEqual(['1', '2']);
  });

  it('keeps both of two changes to one element, and to its style', () => {
    const { all: [a, b], sync } = windows(2);
    edit(a, onElement('t', { x: 50 }));
    edit(a, onElement('t', { style: { ...(DECK.slides[0].elements[0] as TextElement).style, bold: true } }));
    edit(b, onElement('t', { content: 'hello big world', style: { ...(DECK.slides[0].elements[0] as TextElement).style, color: '#ff0000' } }));
    sync();
    expect(a.read()).toEqual(b.read());
    expect(a.read().slides[0].elements[0]).toMatchObject({ x: 50, content: 'hello big world', style: { bold: true, color: '#ff0000', fontSize: 24 } });
  });

  it('merges what two people type in one text box, and in one slide’s notes', () => {
    const { all: [a, b], sync } = windows(2);
    edit(a, onElement('t', { content: 'Oh, hello world' }));
    edit(b, onElement('t', { content: 'hello world!' }));
    edit(a, onSlide('a', (s) => ({ ...s, notes: 'my notes a' })));
    edit(b, onSlide('a', (s) => ({ ...s, notes: 'notes a and b' })));
    sync();
    expect(a.read()).toEqual(b.read());
    expect((a.read().slides[0].elements[0] as TextElement).content).toBe('Oh, hello world!');
    expect(a.read().slides[0].notes).toBe('my notes a and b');
  });

  it('keeps slides added at once, a slide moved, and an edit to the slide that moved', () => {
    const { all: [a, b, c], sync } = windows(3);
    edit(a, (d) => ({ ...d, slides: [d.slides[0], slide('new1'), d.slides[1]] }));
    edit(b, (d) => ({ ...d, slides: [d.slides[0], slide('new2'), d.slides[1]] }));
    edit(c, (d) => ({ ...d, slides: [d.slides[1], d.slides[0]] }));
    edit(a, onElement('t', { x: 9 }));
    sync();
    expect(a.read()).toEqual(b.read());
    expect(a.read()).toEqual(c.read());
    expect(a.read().slides.map((s) => s.id).sort()).toEqual(['a', 'b', 'new1', 'new2']);
    expect(a.read().slides.findIndex((s) => s.id === 'b')).toBeLessThan(a.read().slides.findIndex((s) => s.id === 'a'));
    expect(a.read().slides.find((s) => s.id === 'a')!.elements[0]).toMatchObject({ x: 9 });
  });

  it('leaves a deleted slide deleted, whatever somebody did on it meanwhile', () => {
    const { all: [a, b], sync } = windows(2);
    edit(a, (d) => ({ ...d, slides: [d.slides[1]] }));
    edit(b, onElement('t', { content: 'too late' }));
    sync();
    for (const w of [a, b]) expect(w.read().slides.map((s) => s.id)).toEqual(['b']);
  });

  it('takes a theme as one, and the settings of the slide master one by one', () => {
    const { all: [a, b], sync } = windows(2);
    edit(a, (d) => ({ ...d, theme: { ...d.theme, name: 'Dark', textColor: '#fff' }, master: { ...d.master!, titleBold: false } }));
    edit(b, (d) => ({ ...d, master: { ...d.master!, bodyFontSize: 18 } }));
    sync();
    expect(b.read()).toMatchObject({ theme: { name: 'Dark', textColor: '#fff' }, master: { titleBold: false, bodyFontSize: 18, titleFontSize: 40 } });
  });

  it('hands out the same objects for what did not change, so that it is not drawn again', () => {
    const { all: [a] } = windows(1);
    const before = a.read();
    edit(a, onElement('t', { content: 'hello' }));
    const after = a.read();
    expect(after.slides[1]).toBe(before.slides[1]);
    expect(after.slides[0]).not.toBe(before.slides[0]);
    expect(after.slides[0].elements[1]).toBe(before.slides[0].elements[1]);
  });

  it('does not save what was deleted', () => {
    const { all: [a] } = windows(1);
    edit(a, onElement('t', { content: 'the secret plan' }));
    edit(a, onElement('t', { content: 'nothing here' }));
    expect(new TextDecoder().decode(a.state())).not.toContain('secret');
  });
});

describe('merging text', () => {
  it.each([
    ['both ends', 'one two', 'zero one two', 'one two three', 'zero one two three'],
    ['only theirs', 'one', 'one', 'one two', 'one two'],
    ['only mine', 'one', 'one two', 'one', 'one two'],
    ['the same change', 'one', 'two', 'two', 'two'],
    ['a deletion and a change elsewhere', 'one two three', 'two three', 'one two 3', 'two 3'],
    ['the same word replaced by both', 'a red car', 'a blue car', 'a green car', 'a green'.slice(0, 2)],
  ])('%s', (name, base, mine, theirs, expected) => {
    const merged = mergeText(base, mine, theirs);
    if (name.startsWith('the same word')) {
      expect(merged.startsWith(expected)).toBe(true);
      expect(merged.endsWith(' car')).toBe(true);
    } else expect(merged).toBe(expected);
  });

  it('never cuts an emoji in two', () => {
    // These two share their first half.
    const [a, b] = ['x😀y', 'x😁y'];
    const { at, cut, added } = textChange(a, b);
    expect(a.slice(0, at) + added + a.slice(at + cut)).toBe(b);
    expect([at, cut, added]).toEqual([1, 2, '😁']);
    const { all: [w, v], sync } = windows(2);
    edit(w, onElement('t', { content: a }));
    sync();
    edit(w, onElement('t', { content: b }));
    sync();
    expect((v.read().slides[0].elements[0] as TextElement).content).toBe(b);
  });
});

/** Random edits in three windows, exchanged now and then in random order. `FUZZ=5000` runs more. */
describe('random edits', () => {
  const RUNS = Number(process.env.FUZZ ?? 150);
  it(`agree in every window after each of ${RUNS} rounds`, () => {
    for (let run = 1; run <= RUNS; run += 1) {
      let state = run * 2_654_435_761;
      const random = (n: number) => { state = (Math.imul(state, 1_664_525) + 1_013_904_223) >>> 0; return Math.floor((state / 2 ** 32) * n); };
      let ids = 0;
      const { all, sync } = windows(3);
      for (let step = 0; step < 24; step += 1) {
        const w = all[random(3)];
        const before = w.read();
        // Each of two windows can have deleted the last slide the other kept.
        if (before.slides.length === 0) continue;
        const s = before.slides[random(before.slides.length)];
        const type = (t: string) => { const at = random(t.length + 1); return t.slice(0, at) + 'xyz'.slice(random(3)) + t.slice(at + random(4)); };
        const next = [
          () => ({ ...before, slides: [...before.slides.slice(0, 1), slide(`n${run}-${ids += 1}`, [text('t', 'new')]), ...before.slides.slice(1)] }),
          () => (before.slides.length > 1 ? { ...before, slides: before.slides.filter((x) => x !== s) } : before),
          () => ({ ...before, slides: [...before.slides.filter((x) => x !== s), s] }),
          () => onSlide(s.id, (x) => ({ ...x, notes: type(x.notes) }))(before),
          () => onSlide(s.id, (x) => ({ ...x, elements: x.elements.map((e) => (e.type === 'text' ? { ...e, content: type(e.content), x: random(90) } : e)) }))(before),
          () => onSlide(s.id, (x) => ({ ...x, elements: [...x.elements, text(`e${ids += 1}`, '')] }))(before),
          () => onSlide(s.id, (x) => ({ ...x, elements: [...x.elements].reverse() }))(before),
        ][random(7)]();
        w.write(next, before);
        // An edit reads back as exactly what it was meant to be.
        expect(w.read()).toEqual(next);
        if (random(5) === 0) sync([...all].sort(() => random(3) - 1));
      }
      sync();
      const [a, b, c] = all.map((w) => w.read());
      expect(b).toEqual(a);
      expect(c).toEqual(a);
      const reopened = new LiveDeck();
      reopened.load(all[0].state());
      expect(reopened.read()).toEqual(a);
    }
  });
});
