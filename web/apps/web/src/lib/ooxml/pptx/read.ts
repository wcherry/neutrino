/**
 * A `.pptx` → the Slides model: one Neutrino wrote, one PowerPoint has saved since, or one that was
 * never here.
 *
 * What the slides say is read first, from the PresentationML alone. Then, for something that carries
 * one of our tags (`mapping.ts`), each value the tag remembers is used where the slides still say what
 * writing it says. That is worked out by writing the remembered element again and reading that, so
 * there is no second list of what survives and what doesn't.
 *
 * Lossy for a deck from elsewhere, by design: one text style for each box, no tables, charts or
 * SmartArt, nothing a layout or a master draws besides the background.
 */

import type JSZip from 'jszip';
import type {
  ImageElement, LineElement, Slide, SlideBackground, SlideElement, SlideMaster, SlidePresentation,
  TextElement, TextStyle, Theme,
} from '@/app/(apps)/slides/editor/slideEditorTypes';
import { DEFAULT_THEME, makeDefaultMaster, makeDefaultPresentation } from '@/app/(apps)/slides/editor/slideEditorConstants';
import { bytesToBase64 } from '@neutrino/api-lists/base64';
import {
  EMU_PER_PT, MIME_OF_EXT, NAMED_COLORS, NATURAL_LINE, NS_A, NS_P, NS_R, PT_PER_PX, SHAPE_OF_PRESET, SLIDE_H, SLIDE_W,
  TAG_NAME, gradientCss, paintCss, pictureHash, transitionOf, type Paint,
} from './mapping';
import { backgroundXml, elementXml, masterXml, themeXml, MISSING_PICTURE, type SlideContext } from './write';

const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v));
const round = (v: number, places: number) => Math.round(v * 10 ** places) / 10 ** places;

// ── XML ───────────────────────────────────────────────────────────────────────

const children = (el: Element | null | undefined, name?: string): Element[] =>
  [...(el?.childNodes ?? [])].filter((n): n is Element => n.nodeType === 1 && (!name || (n as Element).localName === name));
/** The child at the end of a path of names. */
const at = (el: Element | null | undefined, ...path: string[]): Element | undefined =>
  path.reduce<Element | undefined>((from, name) => children(from, name)[0], el ?? undefined);
const all = (el: Element | Document | null | undefined, ns: string, name: string): Element[] => [...(el?.getElementsByTagNameNS(ns, name) ?? [])];
const num = (el: Element | null | undefined, name: string): number | undefined => {
  const value = parseFloat(el?.getAttribute(name) ?? '');
  return Number.isFinite(value) ? value : undefined;
};
const relId = (el: Element | null | undefined, name = 'embed') => el?.getAttributeNS(NS_R, name) || el?.getAttribute(`r:${name}`) || '';
const parse = (xml: string) => new DOMParser().parseFromString(xml, 'application/xml');

// ── Colours ───────────────────────────────────────────────────────────────────

type Colors = Record<string, string>;

function modified(hex: string, el: Element): Paint {
  const [r, g, b] = [0, 2, 4].map((i) => parseInt(hex.padStart(6, '0').slice(i, i + 2), 16) / 255);
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const d = max - min;
  let l = (max + min) / 2;
  const s = d === 0 ? 0 : l > 0.5 ? d / (2 - max - min) : d / (max + min);
  const h = d === 0 ? 0 : (max === r ? (g - b) / d + (g < b ? 6 : 0) : max === g ? (b - r) / d + 2 : (r - g) / d + 4) / 6;
  const mod = (name: string) => { const v = num(at(el, name), 'val'); return v === undefined ? undefined : v / 100_000; };
  const [lumMod, lumOff, shade, tint] = ['lumMod', 'lumOff', 'shade', 'tint'].map(mod);
  const alpha = clamp(mod('alpha') ?? 1, 0, 1);
  if ([lumMod, lumOff, shade, tint].every((v) => v === undefined)) return { hex: hex.toLowerCase().padStart(6, '0'), alpha };
  l = clamp((l * (lumMod ?? 1) + (lumOff ?? 0)) * (shade ?? 1), 0, 1);
  if (tint !== undefined) l += (1 - l) * (1 - tint);
  const q = l < 0.5 ? l * (1 + s) : l + s - l * s;
  const p = 2 * l - q;
  const channel = (from: number) => {
    const t = (from + 1) % 1;
    const v = t < 1 / 6 ? p + (q - p) * 6 * t : t < 1 / 2 ? q : t < 2 / 3 ? p + (q - p) * (2 / 3 - t) * 6 : p;
    return clamp(Math.round(v * 255), 0, 255).toString(16).padStart(2, '0');
  };
  return { hex: channel(h + 1 / 3) + channel(h) + channel(h - 1 / 3), alpha };
}

/** The colour directly inside a fill, a gradient stop or a style reference. */
function paintIn(el: Element | null | undefined, colors: Colors): Paint | null {
  for (const c of children(el)) {
    const val = c.getAttribute('val') ?? '';
    if (c.localName === 'srgbClr') return modified(val, c);
    if (c.localName === 'schemeClr') return modified(colors[val] ?? '000000', c);
    if (c.localName === 'sysClr') return modified(c.getAttribute('lastClr') ?? '000000', c);
    if (c.localName === 'prstClr') return modified(NAMED_COLORS[val.toLowerCase()] ?? '000000', c);
  }
  return null;
}

const colorCss = (el: Element | null | undefined, colors: Colors) => { const p = paintIn(el, colors); return p && paintCss(p); };

function gradientIn(el: Element, colors: Colors): string {
  const stops = children(at(el, 'gsLst'), 'gs').map((gs) => ({ paint: paintIn(gs, colors) ?? { hex: '000000', alpha: 1 }, at: (num(gs, 'pos') ?? 0) / 1000 }));
  if (stops.length < 2) return stops[0] ? paintCss(stops[0].paint) : 'linear-gradient(90deg, #cccccc, #ffffff)';
  return gradientCss({ angle: ((num(at(el, 'lin'), 'ang') ?? 0) / 60_000 + 90) % 360, stops: stops.sort((a, b) => a.at - b.at) });
}

// ── What reading a slide needs of the file around it ──────────────────────────

interface Shared {
  colors: Colors;
  font: string;
  width: number;
  height: number;
  layout?: Element;
  master?: Element;
  /** A relationship id on the slide → that picture. */
  picture: (id: string) => { bytes: Uint8Array; mime: string } | null;
}

/** Out of the coordinates of the groups a shape sits in. */
interface Transform { sx: number; sy: number; dx: number; dy: number }
const IDENTITY: Transform = { sx: 1, sy: 1, dx: 0, dy: 0 };

function intoGroup(outer: Transform, xfrm: Element | undefined): Transform {
  const [off, ext, chOff, chExt] = ['off', 'ext', 'chOff', 'chExt'].map((n) => at(xfrm, n));
  if (!off || !ext) return outer;
  const sx = num(chExt, 'cx') ? (num(ext, 'cx') ?? 0) / num(chExt, 'cx')! : 1;
  const sy = num(chExt, 'cy') ? (num(ext, 'cy') ?? 0) / num(chExt, 'cy')! : 1;
  const dx = (num(off, 'x') ?? 0) - (num(chOff, 'x') ?? 0) * sx;
  const dy = (num(off, 'y') ?? 0) - (num(chOff, 'y') ?? 0) * sy;
  return { sx: outer.sx * sx, sy: outer.sy * sy, dx: outer.dx + dx * outer.sx, dy: outer.dy + dy * outer.sy };
}

/** Where a shape is, in percent of the slide. */
function boxOf(xfrm: Element | undefined, t: Transform, from: Shared) {
  const [off, ext] = [at(xfrm, 'off'), at(xfrm, 'ext')];
  if (!off || !ext) return null;
  return {
    x: ((t.dx + (num(off, 'x') ?? 0) * t.sx) / from.width) * 100,
    y: ((t.dy + (num(off, 'y') ?? 0) * t.sy) / from.height) * 100,
    w: (((num(ext, 'cx') ?? 0) * t.sx) / from.width) * 100,
    h: (((num(ext, 'cy') ?? 0) * t.sy) / from.height) * 100,
  };
}

// ── Elements, from the PresentationML alone ───────────────────────────────────

/** An element as the slide has it; what it is called is settled later. */
type Parsed<T = SlideElement> = T extends unknown ? Omit<T, 'id'> : never;

const isOn = (value: string | undefined) => value === '1' || value === 'true';
const pxOf = (hundredths: number) => hundredths / 100 / PT_PER_PX;

function lineIn(spPr: Element | undefined, colors: Colors) {
  const ln = at(spPr, 'ln');
  const stroke = ln && !at(ln, 'noFill') ? colorCss(at(ln, 'solidFill'), colors) : null;
  const w = num(ln, 'w');
  const dash = at(ln, 'prstDash')?.getAttribute('val');
  return {
    stroke,
    width: w === undefined ? 1 : round(w / EMU_PER_PT, 2),
    dash: !dash || dash === 'solid' ? undefined : /dot/i.test(dash) ? '2 4' : '8 4',
    ln,
  };
}

function connectorIn(spPr: Element | undefined, t: Transform, from: Shared): Parsed<LineElement> | null {
  const xfrm = at(spPr, 'xfrm');
  const box = boxOf(xfrm, t, from);
  if (!box || (box.w === 0 && box.h === 0)) return null;
  const [flipH, flipV] = ['flipH', 'flipV'].map((n) => isOn(xfrm?.getAttribute(n) ?? undefined));
  const { stroke, width, dash, ln } = lineIn(spPr, from.colors);
  const end = (tag: string): LineElement['endArrow'] => {
    const type = at(ln, tag)?.getAttribute('type') ?? 'none';
    return type === 'none' ? 'none' : type === 'triangle' || type === 'stealth' ? 'triangle' : 'arrow';
  };
  return {
    type: 'line',
    x1: flipH ? box.x + box.w : box.x, y1: flipV ? box.y + box.h : box.y,
    x2: flipH ? box.x : box.x + box.w, y2: flipV ? box.y : box.y + box.h,
    stroke: stroke ?? '#000000', strokeWidth: width, ...(dash && { strokeDash: dash }),
    startArrow: end('headEnd'), endArrow: end('tailEnd'),
  };
}

const placeholderOf = (sp: Element) => at(sp, 'nvSpPr', 'nvPr', 'ph');

/** The same placeholder in the layout or the master, which a slide's own leaves its place and style to. */
function samePlaceholder(tree: Element | undefined, ph: Element | undefined): Element | undefined {
  if (!tree || !ph) return undefined;
  const kind = (el: Element) => { const type = el.getAttribute('type') ?? 'body'; return type === 'ctrTitle' ? 'title' : type === 'subTitle' || type === 'obj' ? 'body' : type; };
  const shapes = all(tree, NS_P, 'sp').filter(placeholderOf);
  return shapes.find((sp) => ph.hasAttribute('idx') && placeholderOf(sp)!.getAttribute('idx') === ph.getAttribute('idx') && kind(placeholderOf(sp)!) === kind(ph))
    ?? shapes.find((sp) => kind(placeholderOf(sp)!) === kind(ph));
}

function contentOf(body: Element | undefined): string {
  return children(body, 'p').map((p) => children(p).map((c) =>
    c.localName === 'br' ? '\n' : c.localName === 'r' || c.localName === 'fld' ? at(c, 't')?.textContent ?? '' : '').join('')).join('\n');
}

function textStyleIn(sp: Element, from: Shared): TextStyle {
  const body = at(sp, 'txBody');
  const ph = placeholderOf(sp);
  const paragraphs = children(body, 'p');
  const first = paragraphs.find((p) => at(p, 'r')) ?? paragraphs[0];
  const pPr = at(first, 'pPr');
  const level = `lvl${(num(pPr, 'lvl') ?? 0) + 1}pPr`;
  const role = !ph ? 'otherStyle' : /title/i.test(ph.getAttribute('type') ?? '') ? 'titleStyle' : 'bodyStyle';
  const inherited = [
    at(body, 'lstStyle', level),
    ...[from.layout, from.master].map((tree) => at(samePlaceholder(tree, ph), 'txBody', 'lstStyle', level)),
    at(from.master, 'txStyles', role, level),
  ];
  // Nearest first: the run, then its paragraph, then what the placeholder inherits.
  const runs = [at(first, 'r', 'rPr') ?? at(first, 'endParaRPr'), at(pPr, 'defRPr'), ...inherited.map((l) => at(l, 'defRPr'))].filter((e) => e !== undefined);
  const paras = [pPr, ...inherited].filter((e) => e !== undefined);
  const attribute = (name: string) => runs.map((r) => r.getAttribute(name)).find((v) => v !== null) ?? undefined;

  const shrunk = (num(at(body, 'bodyPr', 'normAutofit'), 'fontScale') ?? 100_000) / 100_000;
  const size = parseFloat(attribute('sz') ?? '1800') * shrunk;
  const color = runs.map((r) => colorCss(at(r, 'solidFill'), from.colors)).find(Boolean) ?? (from.colors.tx1 ? `#${from.colors.tx1}` : '#1f2937');
  const face = runs.map((r) => at(r, 'latin')?.getAttribute('typeface')).find((f) => f && !f.startsWith('+')) ?? from.font;
  const shadow = runs.map((r) => at(r, 'effectLst', 'outerShdw')).find(Boolean);
  const aligned = paras.map((p) => p.getAttribute('algn')).find(Boolean);
  const bulleted = paras.map((p) => children(p).find((c) => /^bu(None|Char|AutoNum)$/.test(c.localName))?.localName).find(Boolean);
  const line = num(paras.map((p) => at(p, 'lnSpc', 'spcPct')).find(Boolean), 'val');
  const space = (tag: string, among: Element[]): number | undefined => {
    const most = Math.max(0, ...among.map((p) => {
      const el = at(p, 'pPr', tag);
      return num(at(el, 'spcPts'), 'val') ?? ((num(at(el, 'spcPct'), 'val') ?? 0) / 100_000) * size;
    }));
    return most > 0 ? round(pxOf(most), 2) : undefined;
  };
  const fill = colorCss(at(sp, 'spPr', 'solidFill'), from.colors);
  const [before, after] = [space('spcBef', paragraphs.slice(1)), space('spcAft', paragraphs.slice(0, -1))];
  return {
    fontSize: clamp(round(pxOf(size), 2), 1, 1000),
    bold: isOn(attribute('b')),
    italic: isOn(attribute('i')),
    underline: (attribute('u') ?? 'none') !== 'none',
    strikethrough: (attribute('strike') ?? 'noStrike') !== 'noStrike',
    color,
    align: ({ ctr: 'center', r: 'right', just: 'justify', dist: 'justify' } as const)[aligned as 'ctr'] ?? 'left',
    fontFamily: face,
    ...(line !== undefined && { lineHeight: round((line / 100_000) * NATURAL_LINE, 2) }),
    ...(before && { spaceBefore: before }),
    ...(after && { spaceAfter: after }),
    ...(bulleted === 'buChar' && { listType: 'bullet' as const }),
    ...(bulleted === 'buAutoNum' && { listType: 'numbered' as const }),
    ...(fill && { backgroundColor: fill }),
    ...(shadow && { shadow: true, shadowColor: colorCss(shadow, from.colors) ?? undefined }),
  };
}

/** `as` is what our tag says the shape is: a text box is one even while it is empty. */
function shapeIn(sp: Element, t: Transform, from: Shared, as?: SlideElement['type']): Parsed | null {
  const spPr = at(sp, 'spPr');
  const ph = placeholderOf(sp);
  if (/^(sldNum|dt|ftr|hdr)$/.test(ph?.getAttribute('type') ?? '')) return null;
  const preset = at(spPr, 'prstGeom')?.getAttribute('prst') ?? 'rect';
  if (preset === 'line') return connectorIn(spPr, t, from);
  const own = at(spPr, 'xfrm');
  // A placeholder says where it is only when that isn't where its layout has it.
  const place = [own, ...[from.layout, from.master].map((tree) => at(samePlaceholder(tree, ph), 'spPr', 'xfrm'))].find(Boolean);
  const box = boxOf(place, own ? t : IDENTITY, from);
  if (!box || box.w <= 0 || box.h <= 0) return null;

  const content = contentOf(at(sp, 'txBody'));
  if (as === 'text' || (!as && content.trim())) {
    return { type: 'text', ...box, content: as ? content : content.trim(), style: textStyleIn(sp, from) };
  }
  if (ph) return null;

  const gradient = at(spPr, 'gradFill');
  const fill = (gradient && gradientIn(gradient, from.colors))
    ?? colorCss(at(spPr, 'solidFill'), from.colors)
    // No fill of its own: the style's, which is how a shape drawn from PowerPoint's gallery gets one.
    ?? (at(spPr, 'noFill') ? null : colorCss(at(sp, 'style', 'fillRef'), from.colors));
  const { stroke, width, dash } = lineIn(spPr, from.colors);
  if (!as && !fill && !stroke) return null;
  const mirrored = preset === 'chevron' && isOn(own?.getAttribute('flipH') ?? undefined);
  return {
    type: 'shape', shape: mirrored ? 'chevron-l' : SHAPE_OF_PRESET[preset] ?? 'rect', ...box,
    fill: fill ?? 'transparent', stroke: stroke ?? 'transparent', strokeWidth: stroke ? width : 0, ...(dash && { strokeDash: dash }),
  };
}

/**
 * A shape with words in it, as the two elements it takes here: the shape, and its words on top at the
 * height PowerPoint shows them. Null for one that is only a shape, or only a box of text.
 */
function labelledShape(sp: Element, t: Transform, from: Shared): [Parsed, Parsed] | null {
  if (sp.localName !== 'sp' || placeholderOf(sp) || at(sp, 'nvSpPr', 'cNvSpPr')?.getAttribute('txBox') === '1') return null;
  const body = at(sp, 'txBody');
  if (!contentOf(body).trim()) return null;
  const shape = shapeIn(sp, t, from, 'shape');
  const words = shapeIn(sp, t, from);
  if (shape?.type !== 'shape' || words?.type !== 'text') return null;
  if (shape.fill === 'transparent' && shape.stroke === 'transparent') return null;
  const { backgroundColor: _drawnByTheShape, ...style } = words.style;
  const lines = words.content.split('\n').length * style.fontSize * (style.lineHeight ?? NATURAL_LINE);
  const h = Math.min(shape.h, ((lines * PT_PER_PX * EMU_PER_PT) / from.height) * 100);
  const anchor = at(body, 'bodyPr')?.getAttribute('anchor');
  const down = anchor === 'ctr' ? (shape.h - h) / 2 : anchor === 'b' ? shape.h - h : 0;
  return [shape, { ...words, y: shape.y + down, h, style }];
}

function pictureIn(pic: Element, t: Transform, from: Shared): Parsed<ImageElement> | null {
  const blip = at(pic, 'blipFill', 'blip');
  const box = boxOf(at(pic, 'spPr', 'xfrm'), t, from);
  const found = from.picture(relId(blip));
  if (!box || box.w <= 0 || box.h <= 0 || !found) return null;
  const amount = (name: string) => round((num(at(blip, 'lum'), name) ?? 0) / 1000, 2);
  return {
    type: 'image', ...box, src: `data:${found.mime};base64,${bytesToBase64(found.bytes)}`,
    opacity: round((num(at(blip, 'alphaModFix'), 'amt') ?? 100_000) / 100_000, 3),
    tintStrength: 0, brightness: amount('bright'), contrast: amount('contrast'), saturation: 0, warmth: 0,
    objectFit: 'cover',
  };
}

function parsedElement(node: Element, t: Transform, from: Shared, as?: SlideElement['type']): Parsed | null {
  switch (node.localName) {
    case 'sp': return shapeIn(node, t, from, as);
    case 'pic': return pictureIn(node, t, from);
    case 'cxnSp': return connectorIn(at(node, 'spPr'), t, from);
    default: return null;
  }
}

// ── With what the tags remember ───────────────────────────────────────────────

/**
 * `now` is what the file says. Where that is what writing `then` says (`written`), it is still `then`:
 * a font list, a colour by name, a position to the last decimal. Anywhere else someone changed it.
 */
function remembered<T extends object>(now: T, then: T, written: T): T {
  const out = { ...now } as Record<string, unknown>;
  const [from, was, unchanged] = [now, then, written] as Record<string, unknown>[];
  for (const key of new Set([...Object.keys(from), ...Object.keys(was), ...Object.keys(unchanged)])) {
    const [a, b, c] = [from[key], was[key], unchanged[key]];
    if (key === 'style' && a && b && c) out[key] = remembered(a, b, c);
    else if (JSON.stringify(a) === JSON.stringify(c)) {
      if (b === undefined) delete out[key];
      else out[key] = b;
    }
  }
  return out as T;
}

const STUB: Omit<SlideContext, 'picture'> = { nextId: () => 1, relate: () => 'r', embed: () => 'r', render: () => null, tag: () => null };
const withNamespaces = (xml: string) => parse(`<x xmlns:a="${NS_A}" xmlns:p="${NS_P}" xmlns:r="${NS_R}">${xml}</x>`).documentElement;
/** What our own writer refers to: nothing but literal colours. */
const PLAIN: Shared = { colors: {}, font: '', width: SLIDE_W, height: SLIDE_H, picture: () => null };

type Tagged = SlideElement & { picture?: string };

/** Compared at the precision an EMU has, on a slide of any size. */
const settled = <T extends object>(el: T): T => Object.fromEntries(Object.entries(el).map(([k, v]) =>
  [k, ['x', 'y', 'w', 'h', 'x1', 'y1', 'x2', 'y2'].includes(k) ? round(v as number, 3) : v])) as T;

function taggedElement(node: Element, tag: Tagged, t: Transform, from: Shared): SlideElement | null {
  const { picture, ...then } = tag;
  const native = then.type === 'text' || then.type === 'shape' || then.type === 'line' || then.type === 'image';
  if (!native) {
    // It stands for something PowerPoint can only move and size.
    const place = node.localName === 'graphicFrame' ? at(node, 'xfrm') : at(node, 'spPr', 'xfrm');
    const box = boxOf(place, t, from);
    if (!box) return null;
    const written = { x: round((Math.round((then.x / 100) * SLIDE_W) / SLIDE_W) * 100, 3), y: round((Math.round((then.y / 100) * SLIDE_H) / SLIDE_H) * 100, 3), w: round((Math.round((then.w / 100) * SLIDE_W) / SLIDE_W) * 100, 3), h: round((Math.round((then.h / 100) * SLIDE_H) / SLIDE_H) * 100, 3) };
    const { x, y, w, h } = then;
    return { ...then, ...remembered(settled(box), { x, y, w, h }, written) };
  }

  const now = parsedElement(node, t, from, then.type);
  if (!now || now.type !== then.type) return now as SlideElement | null;
  if (then.type === 'image' && now.type === 'image') {
    const bytes = from.picture(relId(at(node, 'blipFill', 'blip')))?.bytes;
    const missing = !!bytes && pictureHash(bytes) === pictureHash(MISSING_PICTURE.bytes);
    // Another picture has been put in its place, or a smaller copy of it.
    const same = !!bytes && (missing || pictureHash(bytes) === picture);
    const src = same && then.src ? then.src : now.src;
    const written = parsedElement(children(withNamespaces(elementXml({ ...then, src: '' }, { ...STUB, picture: () => MISSING_PICTURE })))[0], IDENTITY, { ...PLAIN, picture: () => ({ bytes: MISSING_PICTURE.bytes, mime: '' }) });
    return { ...remembered(settled({ ...now, src: '' }), { ...then, src: '' }, settled({ ...written, src: '' } as ImageElement)), src } as ImageElement;
  }
  const content = now.type === 'text' ? { content: (now as TextElement).content } : {};
  const written = parsedElement(children(withNamespaces(elementXml({ ...then, ...content } as SlideElement, { ...STUB, picture: () => MISSING_PICTURE })))[0], IDENTITY, PLAIN, then.type);
  return remembered(settled(now), { ...then, ...content } as Parsed, settled(written ?? now)) as SlideElement;
}

// ── The package ───────────────────────────────────────────────────────────────

class Package {
  private readonly docs = new Map<string, Promise<Element | undefined>>();
  constructor(readonly zip: JSZip) {}

  xml(path: string | undefined): Promise<Element | undefined> {
    if (!path) return Promise.resolve(undefined);
    let doc = this.docs.get(path);
    if (!doc) {
      doc = (async () => {
        const text = await this.zip.file(path)?.async('text');
        const root = text === undefined ? undefined : parse(text).documentElement;
        return root && all(root, '*', 'parsererror').length === 0 && root.localName !== 'parsererror' ? root : undefined;
      })();
      this.docs.set(path, doc);
    }
    return doc;
  }

  /** A part's relationships: id → where it leads and what it is. */
  async rels(path: string): Promise<Map<string, { type: string; target: string }>> {
    const [folder, file] = [path.split('/').slice(0, -1), path.split('/').at(-1)];
    const root = await this.xml([...folder, '_rels', `${file}.rels`].join('/'));
    const out = new Map<string, { type: string; target: string }>();
    for (const rel of children(root, 'Relationship')) {
      if (rel.getAttribute('TargetMode') === 'External') continue;
      const target = rel.getAttribute('Target') ?? '';
      const parts = target.startsWith('/') ? [] : [...folder];
      for (const step of target.split('/')) {
        if (step === '..') parts.pop();
        else if (step && step !== '.') parts.push(step);
      }
      out.set(rel.getAttribute('Id') ?? '', { type: (rel.getAttribute('Type') ?? '').split('/').at(-1) ?? '', target: parts.join('/') });
    }
    return out;
  }

  async related(path: string | undefined, type: string): Promise<string | undefined> {
    if (!path) return undefined;
    return [...(await this.rels(path)).values()].find((r) => r.type === type)?.target;
  }

  /** What we wrote on the tag that `holder`'s `custDataLst` names, if it is one of ours. */
  async tag<T>(path: string, holder: Element | undefined): Promise<T | null> {
    const rels = await this.rels(path);
    for (const ref of children(at(holder, 'custDataLst'), 'tags')) {
      const root = await this.xml(rels.get(relId(ref, 'id'))?.target);
      const ours = children(root, 'tag').find((t) => t.getAttribute('name') === TAG_NAME);
      try {
        if (ours) return JSON.parse(ours.getAttribute('val') ?? '') as T;
      } catch { /* Not one we can read: as good as none. */ }
    }
    return null;
  }

  async slidePaths(): Promise<string[]> {
    const [root, rels] = await Promise.all([this.xml('ppt/presentation.xml'), this.rels('ppt/presentation.xml')]);
    const listed = children(at(root, 'sldIdLst'), 'sldId').map((s) => rels.get(relId(s, 'id'))?.target ?? '').filter((p) => this.zip.file(p));
    if (listed.length) return listed;
    const number = (path: string) => parseInt(/(\d+)\.xml$/.exec(path)![1], 10);
    return Object.keys(this.zip.files).filter((n) => /^ppt\/slides\/slide\d+\.xml$/.test(n)).sort((a, b) => number(a) - number(b));
  }
}

function themeIn(root: Element | undefined, clrMap: Element | undefined): { colors: Colors; font: string; name: string } {
  const colors: Colors = {};
  for (const slot of children(at(root, 'themeElements', 'clrScheme'))) {
    const c = children(slot)[0];
    colors[slot.localName] = (c?.getAttribute(c.localName === 'sysClr' ? 'lastClr' : 'val') ?? '000000').toLowerCase();
  }
  // A slide asks for a role, and the master says which of the theme's colours has it.
  for (const [role, slot] of [['bg1', 'lt1'], ['tx1', 'dk1'], ['bg2', 'lt2'], ['tx2', 'dk2']]) {
    const mapped = colors[clrMap?.getAttribute(role) || slot];
    if (mapped) colors[role] = mapped;
  }
  const font = at(root, 'themeElements', 'fontScheme', 'minorFont', 'latin')?.getAttribute('typeface');
  return { colors, font: font && !font.startsWith('+') ? font : 'Inter', name: root?.getAttribute('name') ?? '' };
}

const themeFrom = ({ colors, font, name }: ReturnType<typeof themeIn>): Theme => {
  const css = (slot: string, otherwise: string) => (colors[slot] ? `#${colors[slot]}` : otherwise);
  return {
    name: name || DEFAULT_THEME.name,
    primaryColor: css('accent1', DEFAULT_THEME.primaryColor),
    backgroundColor: css('lt1', DEFAULT_THEME.backgroundColor),
    textColor: css('dk1', DEFAULT_THEME.textColor),
    accentColor: css('accent2', DEFAULT_THEME.accentColor),
    fontFamily: font,
    defaultTransition: DEFAULT_THEME.defaultTransition,
  };
};

function masterFrom(root: Element | undefined, colors: Colors): SlideMaster {
  const plain = makeDefaultMaster();
  const style = (role: string) => at(root, 'txStyles', role, 'lvl1pPr', 'defRPr');
  const [title, body] = [style('titleStyle'), style('bodyStyle')];
  const size = (el: Element | undefined, otherwise: number) => { const sz = num(el, 'sz'); return sz === undefined ? otherwise : round(pxOf(sz), 2); };
  return {
    background: colorCss(at(root, 'cSld', 'bg', 'bgPr', 'solidFill') ?? at(root, 'cSld', 'bg', 'bgRef'), colors) ?? plain.background,
    titleFontSize: size(title, plain.titleFontSize),
    titleBold: isOn(title?.getAttribute('b') ?? undefined),
    titleColor: colorCss(at(title, 'solidFill'), colors) ?? plain.titleColor,
    bodyFontSize: size(body, plain.bodyFontSize),
    bodyBold: isOn(body?.getAttribute('b') ?? undefined),
    bodyColor: colorCss(at(body, 'solidFill'), colors) ?? plain.bodyColor,
  };
}

type Pictures = (path: string) => Promise<(id: string) => { bytes: Uint8Array; mime: string } | null>;

function backgroundIn(root: Element | undefined, colors: Colors, picture: Shared['picture']): SlideBackground | null {
  const bg = at(root, 'cSld', 'bg');
  const properties = at(bg, 'bgPr');
  const gradient = at(properties, 'gradFill');
  if (gradient) return { type: 'gradient', value: gradientIn(gradient, colors) };
  const found = at(properties, 'blipFill') && picture(relId(at(properties, 'blipFill', 'blip')));
  if (found) return { type: 'image', value: `data:${found.mime};base64,${bytesToBase64(found.bytes)}`, objectFit: 'cover' };
  const color = colorCss(at(properties, 'solidFill') ?? at(bg, 'bgRef'), colors);
  return color ? { type: 'color', value: color } : null;
}

interface SlideTag { id: string; background: SlideBackground & { value?: string }; picture?: string; transition: Slide['transition'] }

function transitionIn(root: Element): Slide['transition'] {
  // Newer ones sit in a choice, with a plain fade for a program that doesn't know them.
  const el = all(root, NS_P, 'transition')[0];
  const effect = children(el).find((c) => c.localName !== 'sndAc' && c.localName !== 'extLst');
  if (!el) return 'none';
  return effect ? transitionOf(effect.localName, effect.getAttribute('dir') ?? '') : 'none';
}

/** `id`, or the next free name: PowerPoint copies a shape's tag along with the shape. */
function uniqueId(id: string | undefined, otherwise: string, taken: Set<string>): string {
  let name = id && !taken.has(id) ? id : otherwise;
  for (let n = 2; taken.has(name); n += 1) name = `${otherwise}-${n}`;
  taken.add(name);
  return name;
}

/**
 * Read a package. Everybody who reads the same file gets the same ids, which live editing relies on.
 * Throws for bytes that aren't one; a package with no slides is a new presentation. */
export async function readPptx(bytes: Uint8Array | ArrayBuffer): Promise<SlidePresentation> {
  const pkg = new Package(await (await import('jszip')).default.loadAsync(bytes));
  const paths = await pkg.slidePaths();
  if (!paths.length) return makeDefaultPresentation();

  const media = new Map<string, Promise<Uint8Array | undefined>>();
  const picturesOf: Pictures = async (path) => {
    const found = new Map<string, { bytes: Uint8Array; mime: string }>();
    await Promise.all([...(await pkg.rels(path))].filter(([, r]) => r.type === 'image').map(async ([id, { target }]) => {
      if (!media.has(target)) media.set(target, Promise.resolve(pkg.zip.file(target)?.async('uint8array')));
      const data = await media.get(target);
      if (data) found.set(id, { bytes: data, mime: MIME_OF_EXT[target.split('.').at(-1)!.toLowerCase()] ?? 'image/png' });
    }));
    return (id) => found.get(id) ?? null;
  };

  const presentation = await pkg.xml('ppt/presentation.xml');
  const size = at(presentation, 'sldSz');
  const themes = new Map<string | undefined, Promise<ReturnType<typeof themeIn>>>();
  const themeOf = (masterPath: string | undefined) => {
    if (!themes.has(masterPath)) {
      themes.set(masterPath, (async () => themeIn(
        await pkg.xml(await pkg.related(masterPath, 'theme') ?? Object.keys(pkg.zip.files).sort().find((n) => /^ppt\/theme\/theme\d+\.xml$/.test(n))),
        at(await pkg.xml(masterPath), 'clrMap'),
      ))());
    }
    return themes.get(masterPath)!;
  };

  const slideIds = new Set<string>();
  const elementIds = new Set<string>();
  const slides: Slide[] = [];
  let firstMaster: string | undefined;
  for (const [i, path] of paths.entries()) {
    const root = await pkg.xml(path);
    if (!root) continue;
    const layoutPath = await pkg.related(path, 'slideLayout');
    const masterPath = await pkg.related(layoutPath, 'slideMaster');
    firstMaster ??= masterPath;
    const [layout, master, { colors, font }, picture] = await Promise.all([pkg.xml(layoutPath), pkg.xml(masterPath), themeOf(masterPath), picturesOf(path)]);
    const from: Shared = { colors, font, layout, master, picture, width: num(size, 'cx') || SLIDE_W, height: num(size, 'cy') || SLIDE_H };
    const tag = await pkg.tag<SlideTag>(path, at(root, 'cSld'));
    const id = uniqueId(tag?.id, `s${i + 1}`, slideIds);

    const elements: SlideElement[] = [];
    const collect = async (tree: Element | undefined, t: Transform): Promise<void> => {
      for (const node of children(tree)) {
        if (node.localName === 'grpSp') {
          await collect(node, intoGroup(t, at(node, 'grpSpPr', 'xfrm')));
          continue;
        }
        const holder = children(node).find((c) => /^nv\w+Pr$/.test(c.localName));
        const known = await pkg.tag<Tagged>(path, at(holder, 'nvPr'));
        const add = (el: Parsed | null, own?: string) => {
          if (el) elements.push({ ...el, id: uniqueId(own, `${id}e${elements.length + 1}`, elementIds) } as SlideElement);
        };
        // One of our text elements is a plain box even when it has been given an outline since.
        const labelled = !known?.type || known.type === 'shape' ? labelledShape(node, t, from) : null;
        add(known?.type ? taggedElement(node, known, t, from) : labelled?.[0] ?? parsedElement(node, t, from), known?.id);
        if (labelled) add(labelled[1]);
      }
    };
    await collect(at(root, 'cSld', 'spTree'), IDENTITY);

    let background = backgroundIn(root, colors, picture);
    if (tag?.background && background) background = rememberedBackground(background, tag, picture(relId(at(root, 'cSld', 'bg', 'bgPr', 'blipFill', 'blip')))?.bytes);
    background ??= (layoutPath && backgroundIn(layout, colors, await picturesOf(layoutPath))) || (masterPath && backgroundIn(master, colors, await picturesOf(masterPath))) || { type: 'color', value: '#ffffff' };

    const notesRoot = await pkg.xml(await pkg.related(path, 'notesSlide'));
    const notesBody = all(notesRoot, NS_P, 'sp').find((sp) => placeholderOf(sp)?.getAttribute('type') === 'body')
      ?? all(notesRoot, NS_P, 'sp').slice(1).find((sp) => contentOf(at(sp, 'txBody')).trim() && !/^(sldNum|dt|ftr|hdr)$/.test(placeholderOf(sp)?.getAttribute('type') ?? ''));
    slides.push({ id, background, elements, notes: contentOf(at(notesBody, 'txBody')).trim(), transition: transitionIn(root) });
  }
  if (!slides.length) return makeDefaultPresentation();

  const found = await themeOf(firstMaster);
  const theme = themeFrom(found);
  const master = masterFrom(await pkg.xml(firstMaster), found.colors);
  const tag = await pkg.tag<Pick<SlidePresentation, 'theme' | 'master'>>('ppt/presentation.xml', presentation);
  if (!tag?.theme) return { slides, theme, master };
  const wrote = themeIn(parse(themeXml(tag.theme)).documentElement, undefined);
  const asWritten = tag.master && masterFrom(parse(masterXml(tag.master)).documentElement, wrote.colors);
  return {
    slides,
    theme: remembered(theme, tag.theme, themeFrom(wrote)),
    ...(tag.master && asWritten ? { master: remembered(master, tag.master, asWritten) } : {}),
  };
}

function rememberedBackground(now: SlideBackground, tag: SlideTag, bytes: Uint8Array | undefined): SlideBackground {
  const then = tag.background;
  if (then.type === 'image') {
    const hash = bytes && pictureHash(bytes);
    const same = now.type === 'image' && (hash === tag.picture || hash === pictureHash(MISSING_PICTURE.bytes));
    return same ? { ...then, value: then.value ?? now.value } : now;
  }
  const written = backgroundIn(
    parse(`<p:sld xmlns:a="${NS_A}" xmlns:p="${NS_P}" xmlns:r="${NS_R}"><p:cSld>${backgroundXml(then, { ...STUB, picture: () => MISSING_PICTURE })}</p:cSld></p:sld>`).documentElement,
    {}, () => null,
  );
  return written && JSON.stringify(written) === JSON.stringify(now) ? then : now;
}

