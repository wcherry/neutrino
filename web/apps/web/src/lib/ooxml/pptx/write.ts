/**
 * The Slides model → a real `.pptx`.
 *
 * Text, shapes, lines, pictures, backgrounds, notes, transitions, the theme and the master are written
 * as the PresentationML that means them. An embedded sheet is a table of the values it showed; a video
 * is a black box that links to it; an embedded diagram or drawing is a picture when the caller has one,
 * and otherwise a box with its name. `mapping.ts` explains the tags that carry the rest.
 *
 * Read together with `read.ts`: `__tests__/ooxml/pptxRoundTrip.test.ts` holds the two to each other.
 */

import type {
  DiagramElement, DrawingElement, ImageElement, LineElement, ShapeElement, SheetEmbedElement, Slide,
  SlideBackground, SlideElement, SlidePresentation, TextElement, TextStyle, VideoElement,
} from '@/app/(apps)/slides/editor/slideEditorTypes';
import { DEFAULT_THEME, makeDefaultMaster } from '@/app/(apps)/slides/editor/slideEditorConstants';
import { bytesToBase64 } from '@neutrino/api-lists/base64';
import { xmlEscape, xmlSafe } from '../xlsx/mapping';
import {
  EMU_PER_PT, NATURAL_LINE, NS_A, NS_MC, NS_P, NS_P14, NS_R, PRESET, PT_PER_PX, SLIDE_H, SLIDE_W, TAG_NAME,
  TRANSITIONS, XML_DECL, parseGradient, parsePaint, pictureHash, sniffPicture,
  type Gradient, type Paint, type Picture,
} from './mapping';

export interface PptxAssets {
  /** A picture's `src`, or a background's value → the picture to put in the file. */
  pictures: Map<string, Picture>;
  /** A diagram or drawing element's id → what it looks like. */
  renders?: Map<string, Picture>;
}

const REL = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const PML = 'application/vnd.openxmlformats-officedocument.presentationml';
const NAMESPACES = `xmlns:a="${NS_A}" xmlns:r="${NS_R}" xmlns:p="${NS_P}"`;
const attr = (value: string) => xmlEscape(xmlSafe(value));
const text = attr;

/** A transparent pixel, for a picture that couldn't be fetched: its tag still says which one it is. */
export const MISSING_PICTURE = sniffPicture(Uint8Array.from(
  atob('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg=='),
  (c) => c.charCodeAt(0),
))!;

/** What writing one element needs of the slide around it. */
export interface SlideContext {
  nextId: () => number;
  relate: (type: string, target: string, external?: boolean) => string;
  picture: (key: string) => Picture;
  embed: (picture: Picture) => string;
  render: (id: string) => Picture | null;
  /** The tag's relationship id; null to write none. */
  tag: (value: unknown) => string | null;
}

// ── Pieces of DrawingML ───────────────────────────────────────────────────────

const emu = (percent: number, of: number) => (Number.isFinite(percent) ? Math.round((percent / 100) * of) : 0);

const colorXml = ({ hex, alpha }: Paint) =>
  alpha < 1
    ? `<a:srgbClr val="${hex.toUpperCase()}"><a:alpha val="${Math.round(alpha * 100_000)}"/></a:srgbClr>`
    : `<a:srgbClr val="${hex.toUpperCase()}"/>`;
const solidXml = (paint: Paint) => `<a:solidFill>${colorXml(paint)}</a:solidFill>`;

function gradientXml({ angle, stops }: Gradient): string {
  // CSS counts from "to top", DrawingML from "to right"; both clockwise.
  const degrees = (((angle - 90) % 360) + 360) % 360;
  const list = stops.map((s) => `<a:gs pos="${Math.round(Math.max(0, Math.min(100, s.at)) * 1000)}">${colorXml(s.paint)}</a:gs>`).join('');
  return `<a:gradFill rotWithShape="1"><a:gsLst>${list}</a:gsLst><a:lin ang="${Math.round(degrees * 60_000)}" scaled="0"/></a:gradFill>`;
}

/** The value decides, not a declared type: applying a theme stores a gradient as a "colour". */
function fillXml(css: string | undefined): string {
  const gradient = parseGradient(css);
  if (gradient) return gradientXml(gradient);
  const paint = parsePaint(css);
  return paint ? solidXml(paint) : '<a:noFill/>';
}

interface Box { x: number; y: number; w: number; h: number }

const offExt = (box: Box) =>
  `<a:off x="${emu(box.x, SLIDE_W)}" y="${emu(box.y, SLIDE_H)}"/>`
  + `<a:ext cx="${Math.max(1, emu(box.w, SLIDE_W))}" cy="${Math.max(1, emu(box.h, SLIDE_H))}"/>`;
const xfrmXml = (box: Box, flips = '') => `<a:xfrm${flips}>${offExt(box)}</a:xfrm>`;
const presetXml = (name: string) => `<a:prstGeom prst="${name}"><a:avLst/></a:prstGeom>`;

function outlineXml(stroke: string, width: number, dash: string | undefined, ends = ''): string {
  const paint = parsePaint(stroke);
  if (!paint || !(width > 0)) return '<a:ln><a:noFill/></a:ln>';
  const dashXml = dash ? `<a:prstDash val="${parseFloat(dash) <= 3 ? 'sysDot' : 'dash'}"/>` : '';
  return `<a:ln w="${Math.round(width * EMU_PER_PT)}">${solidXml(paint)}${dashXml}${ends}</a:ln>`;
}

/** A picture in its box: `cover` cuts off what doesn't fit, `contain` leaves a margin. */
function stretchXml(picture: Picture, box: { w: number; h: number }, fit: 'cover' | 'contain' | 'fill' | undefined): string {
  let crop = '';
  let inset = '<a:fillRect/>';
  if (picture.width && picture.height && box.w > 0 && box.h > 0) {
    const ratio = (picture.width / picture.height) / ((box.w * SLIDE_W) / (box.h * SLIDE_H));
    const side = (r: number) => Math.round((1 - r) * 50_000);
    const [wide, across, down] = [ratio > 1, ratio > 1 ? 1 / ratio : 1, ratio > 1 ? 1 : ratio];
    if (fit === 'contain') {
      const n = side(wide ? across : down);
      if (n > 0) inset = wide ? `<a:fillRect t="${n}" b="${n}"/>` : `<a:fillRect l="${n}" r="${n}"/>`;
    } else if (fit !== 'fill') {
      const n = side(wide ? across : down);
      if (n > 0) crop = wide ? `<a:srcRect l="${n}" r="${n}"/>` : `<a:srcRect t="${n}" b="${n}"/>`;
    }
  }
  return `${crop}<a:stretch>${inset}</a:stretch>`;
}

// ── Text ──────────────────────────────────────────────────────────────────────

const ALIGN: Record<TextStyle['align'], string> = { left: 'l', center: 'ctr', right: 'r', justify: 'just' };
const sizeOf = (px: number) => Math.max(100, Math.min(400_000, Math.round(px * PT_PER_PX * 100)));
const spacing = (tag: string, px: number) => `<a:${tag}><a:spcPts val="${Math.round(px * PT_PER_PX * 100)}"/></a:${tag}>`;
/** `Inter, sans-serif` is a list of choices; PowerPoint takes one name. */
export const firstFamily = (css: string) => (css.split(',')[0] ?? '').trim().replace(/^['"]|['"]$/g, '');

function runXml(style: TextStyle): (tag: string) => string {
  const attrs = ` lang="en-US" sz="${sizeOf(style.fontSize)}"`
    + ` b="${style.bold ? 1 : 0}" i="${style.italic ? 1 : 0}"`
    + (style.underline ? ' u="sng"' : '') + (style.strikethrough ? ' strike="sngStrike"' : '') + ' dirty="0"';
  const color = parsePaint(style.color);
  const shadow = style.shadow ? parsePaint(style.shadowColor ?? 'rgba(0,0,0,0.5)') : null;
  const face = attr(firstFamily(style.fontFamily));
  const children = (color ? solidXml(color) : '')
    + (shadow ? `<a:effectLst><a:outerShdw blurRad="38100" dist="26940" dir="2700000" algn="tl" rotWithShape="0">${colorXml(shadow)}</a:outerShdw></a:effectLst>` : '')
    + (face ? `<a:latin typeface="${face}"/><a:ea typeface="${face}"/><a:cs typeface="${face}"/>` : '');
  return (tag) => `<a:${tag}${attrs}>${children}</a:${tag}>`;
}

function paragraphsXml(content: string, style: TextStyle): string {
  const run = runXml(style);
  const listed = style.listType === 'bullet' || style.listType === 'numbered';
  const hang = Math.round(style.fontSize * PT_PER_PX * EMU_PER_PT);
  const attrs = ` algn="${ALIGN[style.align] ?? 'l'}"` + (listed ? ` marL="${hang}" indent="-${hang}"` : '');
  const bullet = style.listType === 'bullet' ? '<a:buFont typeface="Arial"/><a:buChar char="•"/>'
    : style.listType === 'numbered' ? '<a:buFont typeface="+mj-lt"/><a:buAutoNum type="arabicPeriod"/>'
      : '<a:buNone/>';
  const lines = content.split('\n');
  return lines.map((line, i) => {
    const properties = (style.lineHeight ? `<a:lnSpc><a:spcPct val="${Math.round((style.lineHeight / NATURAL_LINE) * 100_000)}"/></a:lnSpc>` : '')
      + (style.spaceBefore && i > 0 ? spacing('spcBef', style.spaceBefore) : '')
      + (style.spaceAfter && i < lines.length - 1 ? spacing('spcAft', style.spaceAfter) : '')
      + bullet;
    return `<a:p><a:pPr${attrs}>${properties}</a:pPr>${line ? `<a:r>${run('rPr')}<a:t>${text(line)}</a:t></a:r>` : run('endParaRPr')}</a:p>`;
  }).join('');
}

const NO_INSETS = 'wrap="square" lIns="0" tIns="0" rIns="0" bIns="0" rtlCol="0"';

/** One line of plain text in the middle of a box, for what stands in for something else. */
const captionXml = (value: string, hex: string) =>
  `<p:txBody><a:bodyPr ${NO_INSETS} anchor="ctr"><a:normAutofit/></a:bodyPr><a:lstStyle/><a:p><a:pPr algn="ctr"/>`
  + `<a:r><a:rPr lang="en-US" sz="1200" dirty="0">${solidXml({ hex, alpha: 1 })}</a:rPr><a:t>${text(value)}</a:t></a:r></a:p></p:txBody>`;

// ── Elements ──────────────────────────────────────────────────────────────────

/** What the tag keeps of an element. Its text is in the shape, and so are the bytes of its picture. */
function tagOf(el: SlideElement, written?: Picture, key?: string): unknown {
  const kept: Record<string, unknown> = { ...el };
  delete kept.content;
  if (!written) return kept;
  const inline = key?.startsWith('data:') && key.endsWith(bytesToBase64(written.bytes));
  if (inline) delete kept.src;
  return { ...kept, picture: pictureHash(written.bytes) };
}

const nvPr = (tag: string | null) => (tag ? `<p:nvPr><p:custDataLst><p:tags r:id="${tag}"/></p:custDataLst></p:nvPr>` : '<p:nvPr/>');

/** The parts every shape starts with. */
const shapeHead = (name: string, ctx: SlideContext, tag: string | null, { box = '', inside = '' } = {}) => {
  const id = ctx.nextId();
  return `<p:nvSpPr><p:cNvPr id="${id}" name="${attr(name)} ${id}"${inside ? `>${inside}</p:cNvPr>` : '/>'}<p:cNvSpPr${box}/>${nvPr(tag)}</p:nvSpPr>`;
};

function textXml(el: TextElement, ctx: SlideContext): string {
  const fill = parsePaint(el.style.backgroundColor);
  return `<p:sp>${shapeHead('Text', ctx, ctx.tag(tagOf(el)), { box: ' txBox="1"' })}`
    + `<p:spPr>${xfrmXml(el)}${presetXml('rect')}${fill ? solidXml(fill) : '<a:noFill/>'}</p:spPr>`
    + `<p:txBody><a:bodyPr ${NO_INSETS}><a:noAutofit/></a:bodyPr><a:lstStyle/>${paragraphsXml(el.content, el.style)}</p:txBody></p:sp>`;
}

function shapeXml(el: ShapeElement, ctx: SlideContext): string {
  return `<p:sp>${shapeHead('Shape', ctx, ctx.tag(tagOf(el)))}`
    + `<p:spPr>${xfrmXml(el, el.shape === 'chevron-l' ? ' flipH="1"' : '')}${presetXml(PRESET[el.shape] ?? 'rect')}`
    + `${fillXml(el.fill)}${outlineXml(el.stroke, el.strokeWidth, el.strokeDash)}</p:spPr></p:sp>`;
}

function lineXml(el: LineElement, ctx: SlideContext): string {
  const id = ctx.nextId();
  // A line is a box and the corners it runs between, which the two flips say.
  const flips = (el.x1 > el.x2 ? ' flipH="1"' : '') + (el.y1 > el.y2 ? ' flipV="1"' : '');
  const box = { x: Math.min(el.x1, el.x2), y: Math.min(el.y1, el.y2), w: Math.abs(el.x2 - el.x1), h: Math.abs(el.y2 - el.y1) };
  const end = (tag: string, kind: LineElement['endArrow']) => (kind && kind !== 'none' ? `<a:${tag} type="${kind}"/>` : '');
  return `<p:cxnSp><p:nvCxnSpPr><p:cNvPr id="${id}" name="Line ${id}"/><p:cNvCxnSpPr/>${nvPr(ctx.tag(tagOf(el)))}</p:nvCxnSpPr>`
    + `<p:spPr><a:xfrm${flips}><a:off x="${emu(box.x, SLIDE_W)}" y="${emu(box.y, SLIDE_H)}"/>`
    + `<a:ext cx="${emu(box.w, SLIDE_W)}" cy="${emu(box.h, SLIDE_H)}"/></a:xfrm>${presetXml('line')}`
    + `${outlineXml(el.stroke, Math.max(el.strokeWidth, 0.5), el.strokeDash, end('headEnd', el.startArrow) + end('tailEnd', el.endArrow))}</p:spPr></p:cxnSp>`;
}

function pictureXml(
  name: string, box: Box, picture: Picture, ctx: SlideContext, tag: unknown,
  { fit, effects = '' }: { fit?: 'cover' | 'contain' | 'fill'; effects?: string } = {},
): string {
  const id = ctx.nextId();
  return `<p:pic><p:nvPicPr><p:cNvPr id="${id}" name="${name} ${id}"/><p:cNvPicPr><a:picLocks noChangeAspect="1"/></p:cNvPicPr>${nvPr(ctx.tag(tag))}</p:nvPicPr>`
    + `<p:blipFill><a:blip r:embed="${ctx.embed(picture)}">${effects}</a:blip>${stretchXml(picture, box, fit)}</p:blipFill>`
    + `<p:spPr>${xfrmXml(box)}${presetXml('rect')}</p:spPr></p:pic>`;
}

function imageXml(el: ImageElement, ctx: SlideContext): string {
  const picture = ctx.picture(el.src);
  const effects = ((el.opacity ?? 1) < 1 ? `<a:alphaModFix amt="${Math.round(Math.max(0, el.opacity) * 100_000)}"/>` : '')
    + (el.brightness || el.contrast ? `<a:lum bright="${Math.round((el.brightness || 0) * 1000)}" contrast="${Math.round((el.contrast || 0) * 1000)}"/>` : '');
  return pictureXml('Picture', el, picture, ctx, tagOf(el, picture, el.src), { fit: el.objectFit, effects });
}

/** A box that says what belongs there, for something PowerPoint has no form for. */
function standInXml(el: Box & SlideElement, label: string, ctx: SlideContext, look: { fill: string; ink: string; link?: string }): string {
  const link = look.link ? `<a:hlinkClick r:id="${ctx.relate(`${REL}/hyperlink`, look.link, true)}"/>` : '';
  return `<p:sp>${shapeHead('Embed', ctx, ctx.tag(tagOf(el)), { inside: link })}<p:spPr>${xfrmXml(el)}${presetXml('rect')}`
    + `${solidXml({ hex: look.fill, alpha: 1 })}${outlineXml('#d1d5db', 0.75, undefined)}</p:spPr>${captionXml(label, look.ink)}</p:sp>`;
}

const videoXml = (el: VideoElement, ctx: SlideContext) =>
  standInXml(el, `▶ ${el.url}`, ctx, { fill: '000000', ink: 'ffffff', link: /^https?:\/\//i.test(el.url) ? el.url : undefined });

function embedXml(el: DiagramElement | DrawingElement, ctx: SlideContext): string {
  const picture = ctx.render(el.id);
  if (picture) return pictureXml('Embed', el, picture, ctx, tagOf(el), { fit: 'contain' });
  const label = el.type === 'drawing' ? el.title || 'Drawing' : 'Diagram';
  return standInXml(el, label, ctx, { fill: 'f9fafb', ink: '6b7280' });
}

const MAX_COLUMNS = 26;
/** Points: small enough for a sheet to fit, large enough to read. */
const ROW_HEIGHT = 14;

function sheetXml(el: SheetEmbedElement, ctx: SlideContext): string {
  let rows: unknown[][] = [];
  try {
    const parsed: unknown = JSON.parse(el.cachedData ?? 'null');
    if (Array.isArray(parsed)) rows = parsed.filter(Array.isArray) as unknown[][];
  } catch { /* Drawn as a box with the sheet's name. */ }
  const columns = Math.min(MAX_COLUMNS, Math.max(0, ...rows.map((r) => r.length)));
  if (!columns) return standInXml(el, el.title || 'Spreadsheet', ctx, { fill: 'f9fafb', ink: '6b7280' });

  const height = emu(el.h, SLIDE_H);
  const row = ROW_HEIGHT * EMU_PER_PT;
  rows = rows.slice(0, Math.max(1, Math.floor(height / row)));
  const each = Math.floor(emu(el.w, SLIDE_W) / columns);
  const rule = (side: string) => `<a:ln${side} w="6350">${solidXml({ hex: 'd1d5db', alpha: 1 })}</a:ln${side}>`;
  const properties = `<a:tcPr marL="36000" marR="36000" marT="0" marB="0" anchor="ctr">${['L', 'R', 'T', 'B'].map(rule).join('')}${solidXml({ hex: 'ffffff', alpha: 1 })}</a:tcPr>`;
  const run = `lang="en-US" sz="800" dirty="0"`;
  const cell = (value: unknown) => {
    const shown = value === null || value === undefined ? '' : String(value);
    const ink = solidXml({ hex: '1f2937', alpha: 1 });
    return `<a:tc><a:txBody><a:bodyPr/><a:lstStyle/><a:p>${shown ? `<a:r><a:rPr ${run}>${ink}</a:rPr><a:t>${text(shown)}</a:t></a:r>` : `<a:endParaRPr ${run}/>`}</a:p></a:txBody>${properties}</a:tc>`;
  };
  const id = ctx.nextId();
  return `<p:graphicFrame><p:nvGraphicFramePr><p:cNvPr id="${id}" name="Sheet ${id}"/><p:cNvGraphicFramePr><a:graphicFrameLocks noGrp="1"/></p:cNvGraphicFramePr>`
    + `${nvPr(ctx.tag(tagOf(el)))}</p:nvGraphicFramePr><p:xfrm>${offExt(el)}</p:xfrm>`
    + '<a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/table"><a:tbl><a:tblPr/>'
    + `<a:tblGrid>${`<a:gridCol w="${each}"/>`.repeat(columns)}</a:tblGrid>`
    + rows.map((r) => `<a:tr h="${row}">${Array.from({ length: columns }, (_, c) => cell(r[c])).join('')}</a:tr>`).join('')
    + '</a:tbl></a:graphicData></a:graphic></p:graphicFrame>';
}

export function elementXml(el: SlideElement, ctx: SlideContext): string {
  switch (el.type) {
    case 'text': return textXml(el, ctx);
    case 'shape': return shapeXml(el, ctx);
    case 'line': return lineXml(el, ctx);
    case 'image': return imageXml(el, ctx);
    case 'video': return videoXml(el, ctx);
    case 'sheetEmbed': return sheetXml(el, ctx);
    case 'diagram': case 'drawing': return embedXml(el, ctx);
    default: return '';
  }
}

// ── Slides ────────────────────────────────────────────────────────────────────

const GROUP = '<p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr><a:xfrm>'
  + '<a:off x="0" y="0"/><a:ext cx="0" cy="0"/><a:chOff x="0" y="0"/><a:chExt cx="0" cy="0"/></a:xfrm></p:grpSpPr>';

export function backgroundXml(bg: SlideBackground, ctx: SlideContext): string {
  let fill: string;
  if (bg.type === 'image') {
    const picture = ctx.picture(bg.value);
    fill = `<a:blipFill dpi="0" rotWithShape="1"><a:blip r:embed="${ctx.embed(picture)}"/>${stretchXml(picture, { w: 100, h: 100 }, bg.objectFit)}</a:blipFill>`;
  } else {
    fill = fillXml(bg.value);
    if (fill === '<a:noFill/>') return '';
  }
  return `<p:bg><p:bgPr>${fill}<a:effectLst/></p:bgPr></p:bg>`;
}

function transitionXml(name: Slide['transition']): string {
  const known = name === 'none' ? undefined : TRANSITIONS[name];
  if (!known) return '';
  if (!known.p14) return `<p:transition>${known.xml}</p:transition>`;
  return `<mc:AlternateContent xmlns:mc="${NS_MC}"><mc:Choice xmlns:p14="${NS_P14}" Requires="p14">`
    + `<p:transition spd="slow" p14:dur="1200">${known.xml}</p:transition></mc:Choice>`
    + '<mc:Fallback><p:transition spd="slow"><p:fade/></p:transition></mc:Fallback></mc:AlternateContent>';
}

/** What the slide's own tag keeps. */
function slideTag(slide: Slide, ctx: SlideContext): unknown {
  const { background: bg } = slide;
  if (bg.type !== 'image') return { id: slide.id, background: bg, transition: slide.transition };
  const { src, picture } = tagOf({ type: 'image', src: bg.value } as ImageElement, ctx.picture(bg.value), bg.value) as Record<string, string>;
  return { id: slide.id, background: { ...bg, value: src }, picture, transition: slide.transition };
}

const custData = (tag: string | null) => (tag ? `<p:custDataLst><p:tags r:id="${tag}"/></p:custDataLst>` : '');

function slideXml(slide: Slide, ctx: SlideContext): string {
  const background = backgroundXml(slide.background, ctx);
  const elements = slide.elements.map((el) => elementXml(el, ctx)).join('');
  return `${XML_DECL}<p:sld ${NAMESPACES}><p:cSld>${background}<p:spTree>${GROUP}${elements}</p:spTree>`
    + `${custData(ctx.tag(slideTag(slide, ctx)))}</p:cSld><p:clrMapOvr><a:masterClrMapping/></p:clrMapOvr>${transitionXml(slide.transition)}</p:sld>`;
}

const placeholder = (id: number, name: string, ph: string, properties: string, body = '') =>
  `<p:sp><p:nvSpPr><p:cNvPr id="${id}" name="${name}"/><p:cNvSpPr><a:spLocks noGrp="1"/></p:cNvSpPr><p:nvPr><p:ph ${ph}/></p:nvPr></p:nvSpPr>`
  + `<p:spPr>${properties}</p:spPr>${body && `<p:txBody>${body}</p:txBody>`}</p:sp>`;
const prompt = (value: string) => `<a:bodyPr/><a:lstStyle/><a:p><a:r><a:rPr lang="en-US"/><a:t>${value}</a:t></a:r><a:endParaRPr lang="en-US"/></a:p>`;

function notesXml(notes: string): string {
  const paragraphs = notes.split('\n').map((line) =>
    line ? `<a:p><a:r><a:rPr lang="en-US" dirty="0"/><a:t>${text(line)}</a:t></a:r></a:p>` : '<a:p><a:endParaRPr lang="en-US" dirty="0"/></a:p>').join('');
  return `${XML_DECL}<p:notes ${NAMESPACES}><p:cSld><p:spTree>${GROUP}`
    + '<p:sp><p:nvSpPr><p:cNvPr id="2" name="Slide Image Placeholder 1"/><p:cNvSpPr><a:spLocks noGrp="1" noRot="1" noChangeAspect="1"/></p:cNvSpPr>'
    + '<p:nvPr><p:ph type="sldImg"/></p:nvPr></p:nvSpPr><p:spPr/></p:sp>'
    + placeholder(3, 'Notes Placeholder 2', 'type="body" idx="1"', '', `<a:bodyPr/><a:lstStyle/>${paragraphs}`)
    + '</p:spTree></p:cSld><p:clrMapOvr><a:masterClrMapping/></p:clrMapOvr></p:notes>';
}

// ── The theme and the master ──────────────────────────────────────────────────

export function themeXml(theme: SlidePresentation['theme']): string {
  const rgb = (slot: string, css: string, otherwise: string) => `<a:${slot}><a:srgbClr val="${(parsePaint(css)?.hex ?? otherwise).toUpperCase()}"/></a:${slot}>`;
  const face = attr(firstFamily(theme.fontFamily) || 'Inter');
  const font = (slot: string) => `<a:${slot}><a:latin typeface="${face}"/><a:ea typeface=""/><a:cs typeface=""/></a:${slot}>`;
  const fill = '<a:solidFill><a:schemeClr val="phClr"/></a:solidFill>';
  const line = `<a:ln w="6350">${fill}</a:ln>`;
  const name = attr(theme.name || 'Neutrino');
  // Every list here is one the schema requires; without them PowerPoint offers to repair the file.
  return `${XML_DECL}<a:theme xmlns:a="${NS_A}" name="${name}"><a:themeElements><a:clrScheme name="${name}">`
    + rgb('dk1', theme.textColor, '1f2937') + rgb('lt1', theme.backgroundColor, 'ffffff')
    + rgb('dk2', theme.textColor, '1f2937') + rgb('lt2', '#f3f4f6', 'f3f4f6')
    + rgb('accent1', theme.primaryColor, '4f46e5') + rgb('accent2', theme.accentColor, '818cf8')
    + rgb('accent3', '#ec4899', '') + rgb('accent4', '#f59e0b', '') + rgb('accent5', '#10b981', '') + rgb('accent6', '#3b82f6', '')
    + rgb('hlink', '#2563eb', '') + rgb('folHlink', '#7c3aed', '')
    + `</a:clrScheme><a:fontScheme name="${name}">${font('majorFont')}${font('minorFont')}</a:fontScheme><a:fmtScheme name="Neutrino">`
    + `<a:fillStyleLst>${fill.repeat(3)}</a:fillStyleLst><a:lnStyleLst>${line.repeat(3)}</a:lnStyleLst>`
    + `<a:effectStyleLst>${'<a:effectStyle><a:effectLst/></a:effectStyle>'.repeat(3)}</a:effectStyleLst>`
    + `<a:bgFillStyleLst>${fill.repeat(3)}</a:bgFillStyleLst></a:fmtScheme></a:themeElements><a:objectDefaults/><a:extraClrSchemeLst/></a:theme>`;
}

const COLOR_MAP = 'bg1="lt1" tx1="dk1" bg2="lt2" tx2="dk2" accent1="accent1" accent2="accent2" accent3="accent3" accent4="accent4" accent5="accent5" accent6="accent6" hlink="hlink" folHlink="folHlink"';
const TITLE_BOX = { x: 8, y: 6, w: 84, h: 16 };
const BODY_BOX = { x: 8, y: 26, w: 84, h: 64 };

/** Layouts for a slide added in PowerPoint. Ours all use the blank one: every element places itself. */
const LAYOUTS: [name: string, type: string, shapes: string][] = [
  ['Blank', 'blank', ''],
  ['Title Slide', 'title', placeholder(2, 'Title 1', 'type="ctrTitle"', xfrmXml({ x: 10, y: 30, w: 80, h: 20 }), prompt('Click to add title'))
    + placeholder(3, 'Subtitle 2', 'type="subTitle" idx="1"', xfrmXml({ x: 15, y: 55, w: 70, h: 15 }), prompt('Click to add subtitle'))],
  ['Title and Content', 'obj', placeholder(2, 'Title 1', 'type="title"', '', prompt('Click to add title'))
    + placeholder(3, 'Content Placeholder 2', 'idx="1"', '', prompt('Click to add text'))],
];

export function masterXml(master: NonNullable<SlidePresentation['master']>): string {
  const style = (size: number, bold: boolean, css: string) => {
    const paint = parsePaint(css);
    return `<a:defRPr sz="${sizeOf(size)}" b="${bold ? 1 : 0}" kern="1200">${paint ? solidXml(paint) : ''}<a:latin typeface="+mn-lt"/><a:ea typeface="+mn-ea"/><a:cs typeface="+mn-cs"/></a:defRPr>`;
  };
  const background = parsePaint(master.background);
  const body = (level: number) => `<a:lvl${level}pPr marL="${level * 228600}" indent="-228600" algn="l"><a:buFont typeface="Arial"/><a:buChar char="•"/>`
    + `${style(master.bodyFontSize, master.bodyBold, master.bodyColor)}</a:lvl${level}pPr>`;
  return `${XML_DECL}<p:sldMaster ${NAMESPACES}><p:cSld><p:bg><p:bgPr>${background ? solidXml(background) : '<a:solidFill><a:schemeClr val="bg1"/></a:solidFill>'}<a:effectLst/></p:bgPr></p:bg>`
    + `<p:spTree>${GROUP}${placeholder(2, 'Title Placeholder 1', 'type="title"', xfrmXml(TITLE_BOX) + presetXml('rect'), prompt('Click to add title'))}`
    + `${placeholder(3, 'Text Placeholder 2', 'type="body" idx="1"', xfrmXml(BODY_BOX) + presetXml('rect'), prompt('Click to add text'))}</p:spTree></p:cSld>`
    + `<p:clrMap ${COLOR_MAP}/><p:sldLayoutIdLst>${LAYOUTS.map((_, i) => `<p:sldLayoutId id="${2147483649 + i}" r:id="rId${i + 1}"/>`).join('')}</p:sldLayoutIdLst>`
    + `<p:txStyles><p:titleStyle><a:lvl1pPr algn="l"><a:buNone/>${style(master.titleFontSize, master.titleBold, master.titleColor)}</a:lvl1pPr></p:titleStyle>`
    + `<p:bodyStyle>${[1, 2, 3, 4, 5].map(body).join('')}</p:bodyStyle><p:otherStyle/></p:txStyles></p:sldMaster>`;
}

// ── The package ───────────────────────────────────────────────────────────────

class Rels {
  private readonly entries: string[] = [];
  add(type: string, target: string, external = false): string {
    const id = `rId${this.entries.length + 1}`;
    this.entries.push(`<Relationship Id="${id}" Type="${type}" Target="${attr(target)}"${external ? ' TargetMode="External"' : ''}/>`);
    return id;
  }
  get xml(): string {
    return `${XML_DECL}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${this.entries.join('')}</Relationships>`;
  }
}

export async function writePptx(deck: SlidePresentation, assets: PptxAssets): Promise<Uint8Array> {
  const JSZip = (await import('jszip')).default;
  const zip = new JSZip();
  const overrides: [string, string][] = [];
  // Without entries for the folders, which some services refuse.
  const file = (path: string, data: string | Uint8Array, stored = false) =>
    zip.file(path, data, { createFolders: false, compression: stored ? 'STORE' : 'DEFLATE' });
  const part = (path: string, xml: string, type?: string) => {
    file(path, xml);
    if (type) overrides.push([`/${path}`, type]);
  };
  const extensions = new Map<string, string>();
  const media = new Map<Picture, string>();
  const embed = (picture: Picture): string => {
    let name = media.get(picture);
    if (!name) {
      name = `image${media.size + 1}.${picture.ext}`;
      media.set(picture, name);
      extensions.set(picture.ext, picture.mime);
      // Already compressed, and doing it again takes a while with photographs.
      file(`ppt/media/${name}`, picture.bytes, true);
    }
    return name;
  };
  let tags = 0;
  const addTag = (rels: Rels, folder: string, value: unknown): string => {
    const name = `tag${tags += 1}.xml`;
    part(`ppt/tags/${name}`, `${XML_DECL}<p:tagLst ${NAMESPACES}><p:tag name="${TAG_NAME}" val="${attr(JSON.stringify(value))}"/></p:tagLst>`, `${PML}.tags+xml`);
    return rels.add(`${REL}/tags`, `${folder}tags/${name}`);
  };

  const master = deck.master ?? makeDefaultMaster();
  const theme = deck.theme ?? DEFAULT_THEME;
  const presentation = new Rels();
  presentation.add(`${REL}/slideMaster`, 'slideMasters/slideMaster1.xml');
  presentation.add(`${REL}/notesMaster`, 'notesMasters/notesMaster1.xml');

  const slideIds = deck.slides.map((slide, i) => {
    const n = i + 1;
    const rels = new Rels();
    rels.add(`${REL}/slideLayout`, '../slideLayouts/slideLayout1.xml');
    let id = 1;
    const ctx: SlideContext = {
      nextId: () => (id += 1),
      relate: (type, target, external) => rels.add(type, target, external),
      picture: (key) => assets.pictures.get(key) ?? MISSING_PICTURE,
      embed: (picture) => rels.add(`${REL}/image`, `../media/${embed(picture)}`),
      render: (element) => assets.renders?.get(element) ?? null,
      tag: (value) => addTag(rels, '../', value),
    };
    part(`ppt/slides/slide${n}.xml`, slideXml(slide, ctx), `${PML}.slide+xml`);
    if (slide.notes?.trim()) {
      rels.add(`${REL}/notesSlide`, `../notesSlides/notesSlide${n}.xml`);
      part(`ppt/notesSlides/notesSlide${n}.xml`, notesXml(slide.notes), `${PML}.notesSlide+xml`);
      const back = new Rels();
      back.add(`${REL}/notesMaster`, '../notesMasters/notesMaster1.xml');
      back.add(`${REL}/slide`, `../slides/slide${n}.xml`);
      part(`ppt/notesSlides/_rels/notesSlide${n}.xml.rels`, back.xml);
    }
    part(`ppt/slides/_rels/slide${n}.xml.rels`, rels.xml);
    return `<p:sldId id="${256 + i}" r:id="${presentation.add(`${REL}/slide`, `slides/slide${n}.xml`)}"/>`;
  }).join('');

  presentation.add(`${REL}/theme`, 'theme/theme1.xml');
  presentation.add(`${REL}/presProps`, 'presProps.xml');
  presentation.add(`${REL}/viewProps`, 'viewProps.xml');
  presentation.add(`${REL}/tableStyles`, 'tableStyles.xml');
  const deckTag = addTag(presentation, '', { theme: deck.theme, master: deck.master });
  part('ppt/presentation.xml', `${XML_DECL}<p:presentation ${NAMESPACES} saveSubsetFonts="1"><p:sldMasterIdLst><p:sldMasterId id="2147483648" r:id="rId1"/></p:sldMasterIdLst>`
    + `<p:notesMasterIdLst><p:notesMasterId r:id="rId2"/></p:notesMasterIdLst><p:sldIdLst>${slideIds}</p:sldIdLst>`
    + `<p:sldSz cx="${SLIDE_W}" cy="${SLIDE_H}" type="screen16x9"/><p:notesSz cx="6858000" cy="9144000"/>${custData(deckTag)}</p:presentation>`, `${PML}.presentation.main+xml`);
  part('ppt/_rels/presentation.xml.rels', presentation.xml);
  part('ppt/presProps.xml', `${XML_DECL}<p:presentationPr ${NAMESPACES}/>`, `${PML}.presProps+xml`);
  part('ppt/viewProps.xml', `${XML_DECL}<p:viewPr ${NAMESPACES}><p:gridSpacing cx="76200" cy="76200"/></p:viewPr>`, `${PML}.viewProps+xml`);
  part('ppt/tableStyles.xml', `${XML_DECL}<a:tblStyleLst xmlns:a="${NS_A}" def="{5C22544A-7EE6-4342-B048-85BDC9FD1C3A}"/>`, `${PML}.tableStyles+xml`);

  const masterRels = new Rels();
  LAYOUTS.forEach(([name, type, shapes], i) => {
    const path = `slideLayouts/slideLayout${i + 1}.xml`;
    masterRels.add(`${REL}/slideLayout`, `../${path}`);
    part(`ppt/${path}`, `${XML_DECL}<p:sldLayout ${NAMESPACES} type="${type}" preserve="1"><p:cSld name="${name}"><p:spTree>${GROUP}${shapes}</p:spTree></p:cSld>`
      + '<p:clrMapOvr><a:masterClrMapping/></p:clrMapOvr></p:sldLayout>', `${PML}.slideLayout+xml`);
    const rels = new Rels();
    rels.add(`${REL}/slideMaster`, '../slideMasters/slideMaster1.xml');
    part(`ppt/slideLayouts/_rels/slideLayout${i + 1}.xml.rels`, rels.xml);
  });
  masterRels.add(`${REL}/theme`, '../theme/theme1.xml');
  part('ppt/slideMasters/slideMaster1.xml', masterXml(master), `${PML}.slideMaster+xml`);
  part('ppt/slideMasters/_rels/slideMaster1.xml.rels', masterRels.xml);

  const notesRels = new Rels();
  notesRels.add(`${REL}/theme`, '../theme/theme2.xml');
  part('ppt/notesMasters/notesMaster1.xml', `${XML_DECL}<p:notesMaster ${NAMESPACES}><p:cSld><p:bg><p:bgRef idx="1001"><a:schemeClr val="bg1"/></p:bgRef></p:bg><p:spTree>${GROUP}`
    + '<p:sp><p:nvSpPr><p:cNvPr id="2" name="Slide Image Placeholder 1"/><p:cNvSpPr><a:spLocks noGrp="1" noRot="1" noChangeAspect="1"/></p:cNvSpPr><p:nvPr><p:ph type="sldImg" idx="2"/></p:nvPr></p:nvSpPr>'
    + '<p:spPr><a:xfrm><a:off x="685800" y="1143000"/><a:ext cx="5486400" cy="3086100"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></p:spPr></p:sp>'
    + placeholder(3, 'Notes Placeholder 2', 'type="body" sz="quarter" idx="3"', '<a:xfrm><a:off x="685800" y="4400550"/><a:ext cx="5486400" cy="3600450"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom>', prompt('Notes'))
    + `</p:spTree></p:cSld><p:clrMap ${COLOR_MAP}/></p:notesMaster>`, `${PML}.notesMaster+xml`);
  part('ppt/notesMasters/_rels/notesMaster1.xml.rels', notesRels.xml);
  const themeType = 'application/vnd.openxmlformats-officedocument.theme+xml';
  part('ppt/theme/theme1.xml', themeXml(theme), themeType);
  part('ppt/theme/theme2.xml', themeXml({ ...DEFAULT_THEME, name: 'Notes', textColor: '#000000' }), themeType);

  part('docProps/core.xml', `${XML_DECL}<cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:creator>Neutrino</dc:creator></cp:coreProperties>`, 'application/vnd.openxmlformats-package.core-properties+xml');
  part('docProps/app.xml', `${XML_DECL}<Properties xmlns="http://schemas.openxmlformats.org/officeDocument/2006/extended-properties"><Application>Neutrino Slides</Application><Slides>${deck.slides.length}</Slides></Properties>`, 'application/vnd.openxmlformats-officedocument.extended-properties+xml');
  const root = new Rels();
  root.add(`${REL}/officeDocument`, 'ppt/presentation.xml');
  root.add('http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties', 'docProps/core.xml');
  root.add(`${REL}/extended-properties`, 'docProps/app.xml');
  part('_rels/.rels', root.xml);
  file('[Content_Types].xml', `${XML_DECL}<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">`
    + '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/>'
    + [...extensions].map(([ext, mime]) => `<Default Extension="${ext}" ContentType="${mime}"/>`).join('')
    + overrides.map(([name, type]) => `<Override PartName="${name}" ContentType="${type}"/>`).join('') + '</Types>');
  return zip.generateAsync({ type: 'uint8array' });
}
