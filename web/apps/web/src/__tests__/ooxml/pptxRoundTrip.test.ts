/**
 * `writePptx` and `readPptx` are two halves of one mapping (`lib/ooxml/pptx/mapping.ts`).
 *
 * Three things are held here. A deck comes back as it was. What PowerPoint itself reads is really in the
 * slides, so with our tags taken out the deck still looks the same. And where someone changed the slides
 * in PowerPoint, the change wins over what a tag remembers.
 */

import { describe, it, expect } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import JSZip from 'jszip';

import { readPptx } from '@/lib/ooxml/pptx/read';
import { writePptx } from '@/lib/ooxml/pptx/write';
import { PRESET, TRANSITIONS, parseGradient, parsePaint, sniffPicture, type Picture } from '@/lib/ooxml/pptx/mapping';
import type { ImageElement, ShapeElement, Slide, SlideElement, SlidePresentation, TextElement } from '@/app/(apps)/slides/editor/slideEditorTypes';

const PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAIAAAABCAYAAAD0In+KAAAAEUlEQVR42mP8z8BQz0AEYBxVSF+FAEE2BP9SKQAAAABJRU5ErkJggg==';
const bytesOf = (url: string) => Uint8Array.from(atob(url.split(',')[1]), (c) => c.charCodeAt(0));
const picture = (): Picture => sniffPicture(bytesOf(PNG))!;

const TEXT: TextElement = {
  id: 'title', type: 'text', x: 8.3333, y: 10, w: 80, h: 20, content: 'Q3 <results> & "more"\n\n  indented',
  style: {
    fontSize: 40, bold: true, italic: true, underline: true, strikethrough: true, color: 'white', align: 'center',
    fontFamily: 'Inter, sans-serif', lineHeight: 1.4, spaceBefore: 6, spaceAfter: 3, listType: 'bullet',
    backgroundColor: 'rgba(0, 0, 0, 0.5)', shadow: true, shadowColor: '#112233',
  },
  animation: { type: 'fly-in', duration: 500, delay: 100, direction: 'left' },
};
const SHAPE: ShapeElement = { id: 'box', type: 'shape', shape: 'star5', x: 10, y: 20, w: 30, h: 40, fill: '#4f46e5', stroke: '#1f2937', strokeWidth: 2, strokeDash: '8 4' };
const IMAGE: ImageElement = {
  id: 'photo', type: 'image', x: 5, y: 5, w: 20, h: 60, src: 'neutrino-drive:abc', driveFileId: 'abc', opacity: 0.8,
  tintColor: '#ff0000', tintStrength: 30, brightness: 10, contrast: -5, saturation: 20, warmth: 4, objectFit: 'contain',
};
const ELEMENTS: SlideElement[] = [
  TEXT, SHAPE, IMAGE,
  { ...IMAGE, id: 'inline', src: PNG, driveFileId: undefined, objectFit: 'cover' } as ImageElement,
  { id: 'line', type: 'line', x1: 90, y1: 10, x2: 20, y2: 70, stroke: '#ef4444', strokeWidth: 3, startArrow: 'none', endArrow: 'triangle' },
  { id: 'video', type: 'video', x: 1, y: 2, w: 30, h: 40, url: 'https://youtu.be/x?a=1&b=2', autoplay: true, loop: false, muted: true, startSeconds: 4 },
  { id: 'sheet', type: 'sheetEmbed', x: 50, y: 50, w: 40, h: 40, spreadsheetId: 's', sheetId: '0', namedRangeId: 'r', cachedData: '[["Month",1],["May",null]]', cachedAt: null, title: 'Sales' },
  { id: 'diagram', type: 'diagram', x: 1, y: 50, w: 30, h: 40, diagramId: 'd', pageIndex: 1, shapeIds: ['a'] },
  { id: 'drawing', type: 'drawing', x: 33, y: 50, w: 10, h: 40, drawingId: 'g', title: 'Sketch' },
];
const DECK: SlidePresentation = {
  slides: [
    { id: 'one', background: { type: 'color', value: '#FFF' }, elements: ELEMENTS, notes: 'Say hello\n\nThen <wait>', transition: 'cube' },
    { id: 'two', background: { type: 'gradient', value: 'linear-gradient(135deg, #667eea 0%, #764ba2 100%)' }, elements: [], notes: '', transition: 'none' },
    { id: 'three', background: { type: 'image', value: 'neutrino-drive:bg', objectFit: 'contain' }, elements: [], notes: '', transition: 'fade' },
    { id: 'four', background: { type: 'image', value: PNG }, elements: [], notes: '', transition: 'slide-left' },
  ],
  theme: { name: 'Dusk', primaryColor: '#112233', backgroundColor: '#fefefe', textColor: '#222222', accentColor: '#abcdef', fontFamily: 'Georgia, serif', gradient: 'linear-gradient(red, blue)', defaultTransition: 'fade' },
  master: { background: '#fafafa', titleFontSize: 44, titleBold: true, titleColor: '#111111', bodyFontSize: 20, bodyBold: false, bodyColor: '#333333' },
};
const pictures = () => new Map([['neutrino-drive:abc', picture()], ['neutrino-drive:bg', picture()], [PNG, picture()]]);
const write = (deck = DECK) => writePptx(deck, { pictures: pictures() });
const plain = <T,>(value: T): T => JSON.parse(JSON.stringify(value)) as T;

/** The file with some of its parts changed, as another program would leave it. */
async function edited(bytes: Uint8Array, edit: (xml: string, name: string) => string | null): Promise<Uint8Array> {
  const zip = await JSZip.loadAsync(bytes);
  for (const name of Object.keys(zip.files).filter((n) => /\.(xml|rels)$/.test(n))) {
    const out = edit(await zip.file(name)!.async('text'), name);
    if (out === null) zip.remove(name);
    else zip.file(name, out);
  }
  return zip.generateAsync({ type: 'uint8array' });
}
const withoutTags = (bytes: Uint8Array) =>
  edited(bytes, (xml, name) => (name.startsWith('ppt/tags/') ? null : xml.replace(/<p:custDataLst>.*?<\/p:custDataLst>/g, '')));
const one = (...elements: SlideElement[]): SlidePresentation => ({ ...DECK, slides: [{ ...DECK.slides[0], elements }] });
const slideEdit = (from: string | RegExp, to: string) => (xml: string, name: string) => {
  if (name !== 'ppt/slides/slide1.xml') return xml;
  expect(xml).toMatch(from);
  return xml.replace(from, to);
};

describe('writePptx → readPptx', () => {
  it('brings a deck back exactly', async () => {
    expect(plain(await readPptx(await write()))).toEqual(plain(DECK));
  });

  it('is stable: writing what was read gives the same deck again', async () => {
    expect(plain(await readPptx(await write(await readPptx(await write()))))).toEqual(plain(DECK));
  });

  it('keeps which picture belongs there when its bytes could not be fetched', async () => {
    const out = await readPptx(await writePptx(DECK, { pictures: new Map() }));
    expect((out.slides[0].elements[2] as ImageElement).src).toBe('neutrino-drive:abc');
    expect((out.slides[0].elements[3] as ImageElement).src).toBe(PNG);
    expect(out.slides[2].background).toEqual(DECK.slides[2].background);
  });

  it('writes every part as well-formed XML, and names each in the package', async () => {
    const zip = await JSZip.loadAsync(await write());
    const types = await zip.file('[Content_Types].xml')!.async('text');
    for (const name of Object.keys(zip.files).filter((n) => /\.(xml|rels)$/.test(n))) {
      const doc = new DOMParser().parseFromString(await zip.file(name)!.async('text'), 'application/xml');
      expect(doc.getElementsByTagName('parsererror'), name).toHaveLength(0);
      if (name.endsWith('.xml') && name !== '[Content_Types].xml') expect(types).toContain(`"/${name}"`);
      if (!name.endsWith('.rels')) continue;
      for (const rel of [...doc.getElementsByTagName('Relationship')].filter((r) => r.getAttribute('TargetMode') !== 'External')) {
        const path = new URL(rel.getAttribute('Target')!, `https://x/${name.replace('_rels/', '')}`).pathname.slice(1);
        expect(zip.file(path), `${name} → ${path}`).toBeTruthy();
      }
    }
  });
});

/**
 * One deck, as each client writes it. The iOS app's tests hold copies of `web-deck.*` and check that they
 * read as the same deck. After a change to the format, `UPDATE_FIXTURES=1` rewrites those two here and
 * `FIXTURES=<folder>` makes the iOS and the Android tests write theirs (their READMEs); then copy each to the other.
 */
describe('with the phone apps', () => {
  const fixture = (name: string) => path.resolve(__dirname, 'fixtures', name);

  it('has given it what this app writes', async () => {
    if (process.env.UPDATE_FIXTURES) {
      fs.writeFileSync(fixture('web-deck.pptx'), await write());
      fs.writeFileSync(fixture('web-deck.json'), `${JSON.stringify(DECK, null, 1)}\n`);
    }
    const [kept, now] = await Promise.all([fs.readFileSync(fixture('web-deck.pptx')), await write()].map((b) => JSZip.loadAsync(b)));
    expect(Object.keys(kept.files).sort()).toEqual(Object.keys(now.files).sort());
    for (const name of Object.keys(now.files)) expect(await kept.file(name)!.async('text'), name).toBe(await now.file(name)!.async('text'));
  });

  it.each(['ios-deck.pptx', 'android-deck.pptx'])('reads the same deck in %s', async (name) => {
    expect(plain(await readPptx(fs.readFileSync(fixture(name))))).toEqual(plain(DECK));
  });
});

describe('without the tags, from the PowerPoint content alone', () => {
  const bare = async (deck = DECK) => plain(await readPptx(await withoutTags(await write(deck))));

  it('keeps the text and how it looks', async () => {
    const [el] = (await bare()).slides[0].elements as TextElement[];
    expect(el.content.replace(/\s+/g, ' ')).toBe('Q3 <results> & "more" indented');
    expect(el.style).toEqual({ ...TEXT.style, color: '#ffffff', fontFamily: 'Inter' });
  });

  it('keeps every shape', async () => {
    for (const shape of Object.keys(PRESET)) {
      const [el] = (await bare(one({ ...SHAPE, shape }))).slides[0].elements as ShapeElement[];
      expect(el, shape).toMatchObject({ shape, fill: '#4f46e5', stroke: '#1f2937', strokeWidth: 2, strokeDash: '8 4' });
    }
  });

  it('keeps every transition', async () => {
    for (const transition of ['none', ...Object.keys(TRANSITIONS)] as Slide['transition'][]) {
      const deck = { ...DECK, slides: [{ ...DECK.slides[1], transition }] };
      expect((await bare(deck)).slides[0].transition).toBe(transition);
    }
  });

  it('keeps backgrounds, notes, the direction of a line and the pictures', async () => {
    const { slides } = await bare();
    expect(slides.map((s) => s.background.type)).toEqual(['color', 'gradient', 'image', 'image']);
    expect(slides[1].background.value).toBe('linear-gradient(135deg, #667eea 0%, #764ba2 100%)');
    expect(slides[3].background.value).toBe(PNG);
    expect(slides[0].notes).toBe(DECK.slides[0].notes);
    const line = slides[0].elements.find((e) => e.type === 'line')!;
    expect(line).toMatchObject({ endArrow: 'triangle', startArrow: 'none' });
    expect([line.x1, line.y1, line.x2, line.y2].map(Math.round)).toEqual([90, 10, 20, 70]);
    expect(slides[0].elements.filter((e) => e.type === 'image')).toHaveLength(2);
  });

  it('keeps the theme and the master', async () => {
    const { theme, master } = await bare();
    expect(theme).toMatchObject({ name: 'Dusk', primaryColor: '#112233', backgroundColor: '#fefefe', textColor: '#222222', accentColor: '#abcdef', fontFamily: 'Georgia' });
    expect(master).toEqual(DECK.master);
  });
});

describe('after an edit in PowerPoint', () => {
  it('takes the new text and leaves the rest', async () => {
    const out = await readPptx(await edited(await write(one(TEXT)), slideEdit('  indented', 'changed')));
    expect(out.slides[0].elements[0]).toEqual({ ...TEXT, content: 'Q3 <results> & "more"\n\nchanged' });
  });

  it('takes a new place, size and colour, and keeps the animation', async () => {
    const bytes = await edited(await write(one(TEXT, SHAPE)), slideEdit(/<a:off x="914400" y="1028700"\/>/, '<a:off x="4572000" y="1028700"/>'));
    const out = await readPptx(await edited(bytes, slideEdit(/4F46E5/, '00FF00')));
    expect(out.slides[0].elements).toEqual([TEXT, { ...SHAPE, x: 50, fill: '#00ff00' }]);
  });

  it('moves a video without losing it', async () => {
    const out = await readPptx(await edited(await write(one(ELEMENTS[5])), slideEdit(/<a:off x="[1-9]\d*"/, '<a:off x="4572000"')));
    expect(out.slides[0].elements[0]).toEqual({ ...ELEMENTS[5], x: 50 });
  });

  it('gives a copied shape an id of its own', async () => {
    const out = await readPptx(await edited(await write(one(SHAPE)), slideEdit(/<p:sp>.*<\/p:sp>/, '$&$&')));
    expect(out.slides[0].elements.map((e) => e.id)).toEqual(['box', 'onee2']);
  });

  it('takes a new background and transition', async () => {
    const out = await readPptx(await edited(await write(one()), (xml, name) =>
      slideEdit('FFFFFF', '123456')(name === 'ppt/slides/slide1.xml' ? xml.replace(/<mc:Alt.*<\/mc:AlternateContent>/, '<p:transition><p:wipe/></p:transition>') : xml, name)));
    expect(out.slides[0]).toMatchObject({ background: { type: 'color', value: '#123456' }, transition: 'wipe' });
  });

  it('takes a replaced picture', async () => {
    const zip = await JSZip.loadAsync(await write(one(IMAGE)));
    const other = 'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7';
    zip.file('ppt/media/image1.png', bytesOf(other));
    const [el] = (await readPptx(await zip.generateAsync({ type: 'uint8array' }))).slides[0].elements as ImageElement[];
    expect(el.src).toContain(other.split(',')[1]);
  });

  it('shows words typed into a shape on top of it', async () => {
    const body = '<p:txBody><a:bodyPr anchor="ctr"/><a:p><a:r><a:t>Go</a:t></a:r></a:p></p:txBody>';
    const out = await readPptx(await edited(await write(one(SHAPE)), slideEdit(/<\/p:spPr><\/p:sp>/, `</p:spPr>${body}</p:sp>`)));
    const [shape, words] = out.slides[0].elements as [ShapeElement, TextElement];
    expect(shape).toEqual(SHAPE);
    expect(words).toMatchObject({ type: 'text', content: 'Go', x: 10, w: 30 });
    expect(words.y + words.h / 2).toBeCloseTo(40);
  });
});

describe('colours', () => {
  it('reads the CSS a deck may hold', () => {
    expect(parsePaint('#abc')).toEqual({ hex: 'aabbcc', alpha: 1 });
    expect(parsePaint('rgb(100% 0% 0% / 50%)')).toEqual({ hex: 'ff0000', alpha: 0.5 });
    expect(parsePaint('transparent')).toBeNull();
    expect(parseGradient('linear-gradient(to right, rgb(1, 2, 3), white 80%)')).toMatchObject({ angle: 90, stops: [{ at: 0 }, { at: 80 }] });
  });
});
