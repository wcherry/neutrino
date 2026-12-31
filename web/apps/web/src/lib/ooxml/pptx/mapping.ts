/**
 * What the Slides model and PresentationML have in common, shared by `write.ts` and `read.ts`.
 *
 * Three things a deck holds have no PowerPoint form: which element is which (live editing needs the
 * ids), elements that show another Neutrino file, and a few properties (an animation, a picture's
 * tint). They travel as **tags**, PowerPoint's own place for what an add-in knows about a shape, a
 * slide or a presentation: it keeps them through a save, and copies them with the shape. A tag holds
 * the original element; `read.ts` uses each of its values only where the PowerPoint content still says
 * what that value was written as, so an edit made in PowerPoint always wins.
 */

import type { Theme } from '@/app/(apps)/slides/editor/slideEditorTypes';

export const NS_A = 'http://schemas.openxmlformats.org/drawingml/2006/main';
export const NS_P = 'http://schemas.openxmlformats.org/presentationml/2006/main';
export const NS_R = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
export const NS_P14 = 'http://schemas.microsoft.com/office/powerpoint/2010/main';
export const NS_MC = 'http://schemas.openxmlformats.org/markup-compatibility/2006';
export const XML_DECL = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>';

/** 16:9 at ten inches wide, in EMU. */
export const SLIDE_W = 9_144_000;
export const SLIDE_H = 5_143_500;
export const EMU_PER_PT = 12_700;
/** The deck measures text in pixels of a 960-pixel slide, PowerPoint in points of a 720-point one. */
export const PT_PER_PX = 0.75;
/** A line at 100% in PowerPoint is about this many times the font size, which is what CSS counts in. */
export const NATURAL_LINE = 1.2;

export const TAG_NAME = 'NEUTRINO';

/** Our shape → PowerPoint's. A left chevron is the right one, mirrored. */
export const PRESET: Record<string, string> = {
  rect: 'rect', 'rounded-rect': 'roundRect', circle: 'ellipse',
  triangle: 'triangle', 'right-triangle': 'rtTriangle', parallelogram: 'parallelogram',
  trapezoid: 'trapezoid', diamond: 'diamond', pentagon: 'pentagon', hexagon: 'hexagon',
  octagon: 'octagon', cross: 'plus', heart: 'heart', star4: 'star4', star5: 'star5', star6: 'star6',
  'arrow-right': 'rightArrow', 'arrow-left': 'leftArrow', 'arrow-up': 'upArrow', 'arrow-down': 'downArrow',
  'arrow-lr': 'leftRightArrow', 'arrow-ud': 'upDownArrow', 'chevron-r': 'chevron', 'chevron-l': 'chevron',
  'arrow-pentagon': 'homePlate', 'arrow-notched': 'notchedRightArrow', 'arrow-quad': 'quadArrow',
  'callout-rect': 'wedgeRectCallout', 'callout-rounded': 'wedgeRoundRectCallout',
  'callout-oval': 'wedgeEllipseCallout', 'callout-cloud': 'cloudCallout',
};

export const SHAPE_OF_PRESET: Record<string, string> = {
  ...Object.fromEntries(Object.entries(PRESET).filter(([shape]) => shape !== 'chevron-l').map(([shape, preset]) => [preset, shape])),
  cross: 'cross', leftChevron: 'chevron-l',
  star7: 'star5', star8: 'star5', star10: 'star5', star12: 'star5', star16: 'star5',
};

export type Transition = Theme['defaultTransition'];

/** `p14` ones came with PowerPoint 2010; an older one, or LibreOffice, fades instead. */
export const TRANSITIONS: Record<Exclude<Transition, 'none'>, { xml: string; p14?: boolean }> = {
  fade: { xml: '<p:fade/>' },
  dissolve: { xml: '<p:dissolve/>' },
  zoom: { xml: '<p:zoom/>' },
  wipe: { xml: '<p:wipe/>' },
  cover: { xml: '<p:cover/>' },
  pixelate: { xml: '<p:checker/>' },
  slide: { xml: '<p:push/>' },
  'slide-left': { xml: '<p:push dir="r"/>' },
  flip: { xml: '<p14:flip dir="r"/>', p14: true },
  cube: { xml: '<p14:prism/>', p14: true },
  gallery: { xml: '<p14:gallery dir="l"/>', p14: true },
};

export function transitionOf(name: string, dir: string): Transition {
  switch (name) {
    case 'fade': case 'smoothFade': return 'fade';
    case 'dissolve': return 'dissolve';
    case 'zoom': case 'flythrough': return 'zoom';
    case 'flip': return 'flip';
    case 'cube': case 'prism': return 'cube';
    case 'wipe': return 'wipe';
    case 'cover': case 'uncover': return 'cover';
    case 'push': case 'pull': return dir === 'r' || dir === 'd' ? 'slide-left' : 'slide';
    case 'conveyor': return dir === 'r' ? 'slide-left' : 'slide';
    case 'gallery': return 'gallery';
    case 'checker': case 'blinds': case 'circle': return 'pixelate';
    default: return 'none';
  }
}

// ── Colours ───────────────────────────────────────────────────────────────────

/** Six lower-case hex digits and an opacity. */
export interface Paint { hex: string; alpha: number }
export interface Gradient { angle: number; stops: { paint: Paint; at: number }[] }

export const NAMED_COLORS: Record<string, string> = {
  white: 'ffffff', black: '000000', red: 'ff0000', green: '008000', blue: '0000ff', yellow: 'ffff00',
  cyan: '00ffff', magenta: 'ff00ff', orange: 'ffa500', purple: '800080', gray: '808080', grey: '808080',
  darkgray: 'a9a9a9', lightgray: 'd3d3d3', brown: 'a52a2a', pink: 'ffc0cb', navy: '000080', teal: '008080', steelblue: '4682b4',
};

const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v));

/** A CSS colour, or null for `transparent`, `none` and anything else that isn't one. */
export function parsePaint(css: string | null | undefined): Paint | null {
  const value = (css ?? '').trim().toLowerCase();
  const hex = /^#([0-9a-f]{3,8})$/.exec(value)?.[1];
  if (hex) {
    if (hex.length === 5 || hex.length === 7) return null;
    const full = hex.length <= 4 ? [...hex].map((c) => c + c).join('') : hex;
    return { hex: full.slice(0, 6), alpha: full.length === 8 ? parseInt(full.slice(6), 16) / 255 : 1 };
  }
  const args = /^rgba?\(([^)]*)\)$/.exec(value)?.[1]?.split(/[\s,/]+/).filter(Boolean);
  if (args && args.length >= 3) {
    const channel = (t: string) => clamp(Math.round(t.endsWith('%') ? parseFloat(t) * 2.55 : parseFloat(t)), 0, 255);
    const rgb = args.slice(0, 3).map(channel);
    if (rgb.some(Number.isNaN)) return null;
    const alpha = args[3] === undefined ? 1 : args[3].endsWith('%') ? parseFloat(args[3]) / 100 : parseFloat(args[3]);
    return { hex: rgb.map((c) => c.toString(16).padStart(2, '0')).join(''), alpha: clamp(alpha, 0, 1) };
  }
  return NAMED_COLORS[value] ? { hex: NAMED_COLORS[value], alpha: 1 } : null;
}

export function paintCss({ hex, alpha }: Paint): string {
  if (alpha >= 1) return `#${hex}`;
  const [r, g, b] = [0, 2, 4].map((i) => parseInt(hex.slice(i, i + 2), 16));
  return `rgba(${r}, ${g}, ${b}, ${Math.round(alpha * 1000) / 1000})`;
}

const DIRECTIONS: Record<string, number> = {
  'to top': 0, 'to right': 90, 'to bottom': 180, 'to left': 270,
  'to top right': 45, 'to right top': 45, 'to bottom right': 135, 'to right bottom': 135,
  'to bottom left': 225, 'to left bottom': 225, 'to top left': 315, 'to left top': 315,
};

/** A `linear-gradient(…)` with at least two colours it can read. */
export function parseGradient(css: string | null | undefined): Gradient | null {
  const inner = /^linear-gradient\((.*)\)$/i.exec((css ?? '').trim())?.[1];
  if (!inner) return null;
  // Commas between the arguments, not the ones inside `rgb(…)`.
  const parts = inner.split(/,(?![^(]*\))/).map((p) => p.trim());
  let angle = 180;
  const head = parts[0].toLowerCase();
  if (/^-?[\d.]+deg$/.test(head)) { angle = parseFloat(head); parts.shift(); }
  else if (head.startsWith('to ')) { angle = DIRECTIONS[head] ?? 180; parts.shift(); }
  const stops: { paint: Paint; at: number | null }[] = [];
  for (const part of parts) {
    const at = /^(.*?)\s+(-?[\d.]+)%$/.exec(part);
    const paint = parsePaint(at ? at[1] : part);
    if (paint) stops.push({ paint, at: at ? parseFloat(at[2]) : null });
  }
  if (stops.length < 2) return null;
  return { angle, stops: stops.map((s, i) => ({ paint: s.paint, at: s.at ?? (i / (stops.length - 1)) * 100 })) };
}

export const gradientCss = ({ angle, stops }: Gradient): string =>
  `linear-gradient(${Math.round(angle)}deg, ${stops.map((s) => `${paintCss(s.paint)} ${Math.round(s.at * 100) / 100}%`).join(', ')})`;

// ── Pictures ──────────────────────────────────────────────────────────────────

export interface Picture {
  bytes: Uint8Array;
  /** Its file extension and content type. */
  ext: string;
  mime: string;
  /** In pixels; 0 when the format doesn't say. */
  width: number;
  height: number;
}

export const MIME_OF_EXT: Record<string, string> = {
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', bmp: 'image/bmp',
  webp: 'image/webp', svg: 'image/svg+xml', tiff: 'image/tiff', tif: 'image/tiff', emf: 'image/x-emf', wmf: 'image/x-wmf',
};

/** What picture these bytes are, going by the bytes. Null for something that isn't one. */
export function sniffPicture(bytes: Uint8Array): Picture | null {
  const v = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const as = (ext: string, width: number, height: number): Picture => ({ bytes, ext, mime: MIME_OF_EXT[ext], width, height });
  const text = (at: number, n: number) => String.fromCharCode(...bytes.subarray(at, at + n));
  if (bytes.length > 24 && v.getUint32(0) === 0x89504e47) return as('png', v.getUint32(16), v.getUint32(20));
  if (bytes.length > 10 && text(0, 4) === 'GIF8') return as('gif', v.getUint16(6, true), v.getUint16(8, true));
  if (bytes.length > 26 && text(0, 2) === 'BM') return as('bmp', v.getInt32(18, true), Math.abs(v.getInt32(22, true)));
  if (bytes.length > 12 && text(0, 4) === 'RIFF' && text(8, 4) === 'WEBP') return as('webp', 0, 0);
  if (bytes.length > 4 && v.getUint16(0) === 0xffd8) {
    for (let at = 2; at + 9 < bytes.length && bytes[at] === 0xff;) {
      const marker = bytes[at + 1];
      if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
        return as('jpeg', v.getUint16(at + 7), v.getUint16(at + 5));
      }
      at += 2 + v.getUint16(at + 2);
    }
    return as('jpeg', 0, 0);
  }
  if (/^\s*(<\?xml|<!--|<svg)/.test(text(0, 60)) && /<svg[\s>]/.test(new TextDecoder().decode(bytes.subarray(0, 4000)))) return as('svg', 0, 0);
  return null;
}

/** FNV-1a: whether a picture in the package is still the one that was put there. */
export function pictureHash(bytes: Uint8Array): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < bytes.length; i += 1) hash = Math.imul(hash ^ bytes[i], 0x01000193);
  return `${(hash >>> 0).toString(16)}-${bytes.length}`;
}
