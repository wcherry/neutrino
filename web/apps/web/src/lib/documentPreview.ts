/**
 * Drawing a document's preview — the picture Drive's grid shows for it.
 *
 * Every editor's content is end-to-end encrypted, so the server cannot draw a
 * preview itself: the editor that holds the plaintext renders its first page
 * and stores it with `driveSetThumbnail`. These are the two ways an editor gets
 * from what it has to the JPEG that is stored — rasterising part of its own DOM
 * (Docs, Sheets, Slides, Notes), or shrinking a picture it can already paint
 * (Drawing, Diagrams).
 *
 * `useDocumentPreview` decides *when*; this file only knows *how*.
 */

import { createSlicer, yieldToMain } from './yieldToMain';

/** The longest edge of a stored preview, in pixels — the size uploads use too. */
export const PREVIEW_MAX_EDGE = 512;

/** Small enough to keep a preview in the tens of kilobytes, sharp enough for a tile. */
const PREVIEW_JPEG_QUALITY = 0.82;

/**
 * Scale `source` down so its longer edge is at most `PREVIEW_MAX_EDGE`, flatten
 * it onto `background` (a JPEG has no alpha, and a transparent drawing would
 * otherwise come out black) and encode it as a JPEG.
 */
export async function toPreviewJpeg(
  source: CanvasImageSource & { width: number; height: number },
  background = '#ffffff',
): Promise<Blob | null> {
  const { width, height } = source;
  if (!width || !height) return null;
  const scale = Math.min(1, PREVIEW_MAX_EDGE / Math.max(width, height));
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.round(width * scale));
  canvas.height = Math.max(1, Math.round(height * scale));
  const ctx = canvas.getContext('2d');
  if (!ctx) return null;
  ctx.fillStyle = background;
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(source, 0, 0, canvas.width, canvas.height);
  return new Promise((resolve) => canvas.toBlob(resolve, 'image/jpeg', PREVIEW_JPEG_QUALITY));
}

/** `toPreviewJpeg` for an image an editor already encoded, such as Drawing's PNG thumbnail. */
export async function blobToPreviewJpeg(image: Blob, background = '#ffffff'): Promise<Blob | null> {
  const bitmap = await createImageBitmap(image);
  try {
    return await toPreviewJpeg(bitmap, background);
  } finally {
    bitmap.close();
  }
}

export interface ElementPreviewOptions {
  /**
   * The region to keep, from the element's top-left, in CSS pixels. Defaults
   * to the whole element; Docs passes one page's height so a long document is
   * not rasterised in full to keep its top.
   */
  width?: number;
  height?: number;
  background?: string;
  /**
   * Inline styles applied to the cloned root only — for undoing what the
   * editor does to the live element for the screen, such as a zoom transform.
   */
  style?: Partial<CSSStyleDeclaration>;
  /**
   * Selector of the element whose children are cloned one at a time, with the
   * page free to answer input in between. For Docs, whose page of text was
   * otherwise one long task in the middle of typing.
   */
  sliceChildrenOf?: string;
}

/**
 * Computed properties a still picture cannot show, or that repeat another one under its logical
 * name. The rasteriser copies every property onto every element, some 400 of them, so what is left
 * out here is left out of each word with a squiggle under it.
 */
const STYLE_NOT_IN_PICTURE = new RegExp(
  '^(animation|transition|scroll|overscroll|view-|timeline|offset-|anchor-|position-(anchor|area|try|visibility)' +
  '|container-|touch-|cursor|pointer-events|user-|will-change|interactivity|app-region|caret|speak' +
  '|buffered-|content-visibility|contain-intrinsic|interpolate-size|field-sizing|math-' +
  '|(min-|max-)?(inline|block)-size|(margin|padding|inset|border)-(inline|block)|border-(start|end)-' +
  '|-webkit-(user|tap|app|locale|rtl)|perspective|backface)',
);

let pictureProperties: string[] | undefined;

function stylePropertiesInPicture(): string[] {
  pictureProperties ??= Array.from(getComputedStyle(document.documentElement))
    .filter((name) => !STYLE_NOT_IN_PICTURE.test(name));
  return pictureProperties;
}

/** Other people's carets and name tags, and anything an editor marks as chrome. */
const PREVIEW_EXCLUDED = '[data-preview-exclude], .collaboration-cursor__caret, .collaboration-cursor__label';

/**
 * The elements under `root` that a picture of its top `height` CSS pixels does not need.
 *
 * Rasterising clones every element with its computed style, whether or not it lands inside the
 * picture: for a 1 000-paragraph document that held the main thread for seconds after an autosave,
 * to draw one page. Only *trailing* children are dropped, so nothing that is kept moves; a block
 * across the boundary is looked into, but only a plain block — a table, flex or multi-column box
 * lays its children out together, and would shift if it lost some.
 */
export function elementsBelow(root: HTMLElement, height: number): Set<Element> {
  const below = new Set<Element>();
  const box = root.getBoundingClientRect();
  // The rects are on screen, so scaled by the editor's zoom; `height` is not.
  const scale = root.offsetHeight ? box.height / root.offsetHeight : 1;
  // A root scrolled down is still drawn from its top.
  const limit = box.top + (height - root.scrollTop) * scale;
  const visit = (parent: Element) => {
    let trailing = true;
    for (let child = parent.lastElementChild; child; child = child.previousElementSibling) {
      const rect = child.getBoundingClientRect();
      if (trailing && rect.height > 0 && rect.top >= limit) {
        below.add(child);
        continue;
      }
      trailing = false;
      if (rect.top < limit && rect.bottom > limit) {
        const { display, columnCount, columnWidth } = getComputedStyle(child);
        const columns = [columnCount, columnWidth].some((v) => v && v !== 'auto');
        if (display === 'block' && !columns) visit(child);
      }
    }
  };
  visit(root);
  return below;
}

/** Stands in for the sliced children in the shell's markup until they are put back. */
const SLICE_MARK = 'neutrino-preview-slices';
const FOREIGN_OPEN = encodeURIComponent('<foreignObject');
const FOREIGN_CLOSE = encodeURIComponent('</foreignObject>');
const TAG_END = encodeURIComponent('>');

/** The percent-encoded markup inside the `<foreignObject>` of an SVG data URL from html-to-image. */
export function foreignContent(svgUrl: string): string {
  const open = svgUrl.indexOf(FOREIGN_OPEN);
  const start = svgUrl.indexOf(TAG_END, open) + TAG_END.length;
  const end = svgUrl.lastIndexOf(FOREIGN_CLOSE);
  // A self-closing or missing foreignObject holds nothing.
  return open < 0 || end < start ? '' : svgUrl.slice(start, end);
}

type ToSvg = typeof import('html-to-image').toSvg;
type RenderOptions = NonNullable<Parameters<ToSvg>[1]>;

/**
 * `toSvg`, with the children of `container` cloned in slices. They are put back into one document,
 * so they are laid out together: text still wraps round a floated image from the block before.
 */
async function toSvgInSlices(
  toSvg: ToSvg,
  element: HTMLElement,
  container: Element,
  selector: string,
  options: RenderOptions,
): Promise<string> {
  const keep = options.filter ?? (() => true);
  const slicer = createSlicer();
  const shell = await toSvg(element, {
    ...options,
    filter: (node) => node.parentNode !== container && keep(node),
  });
  await slicer.yield();
  const doc = new DOMParser().parseFromString(
    decodeURIComponent(shell.slice(shell.indexOf(',') + 1)),
    'image/svg+xml',
  );
  await slicer.yield();
  const target = doc.querySelector(selector);
  if (!target) return toSvg(element, options);
  target.append(SLICE_MARK);
  const [head, tail] = encodeURIComponent(new XMLSerializer().serializeToString(doc)).split(SLICE_MARK);

  // Only what applies to any element: the size, background and style are the page's own.
  const { skipFonts, filter, includeStyleProperties } = options;
  const sliceOptions = { skipFonts, filter, includeStyleProperties };
  const slices: string[] = [];
  for (const child of Array.from(container.children) as HTMLElement[]) {
    if (!keep(child)) continue;
    if (slicer.due()) await slicer.yield();
    // Edited away while this was yielding; the save that edit leads to draws again.
    if (!child.isConnected) continue;
    slices.push(foreignContent(await toSvg(child, sliceOptions)));
  }
  await slicer.yield();
  return `data:image/svg+xml;charset=utf-8,${head}${slices.join('')}${tail}`;
}

/**
 * Rasterise `element` (or its top-left `width` × `height`) into a preview.
 *
 * Rendered at whatever pixel ratio lands the longer edge on `PREVIEW_MAX_EDGE`
 * rather than at the screen's: a Letter page is drawn below 1×, so a 4K display
 * does not pay to draw it at four times the size it is about to be shrunk to,
 * and Slides' 160px rail thumbnail is drawn above it, so it is not blurry.
 */
export async function renderElementPreview(
  element: HTMLElement,
  options: ElementPreviewOptions = {},
): Promise<Blob | null> {
  const width = Math.round(options.width ?? element.scrollWidth);
  const height = Math.round(options.height ?? element.scrollHeight);
  if (!width || !height) return null;
  const background = options.background ?? '#ffffff';
  // Loaded here rather than at the top of the file: this runs when the browser
  // is idle, and every editor imports this module, so a static import would put
  // the library in each editor's first-load JS (route-budgets.json), including
  // Drawing's and Diagrams', which never rasterise their DOM.
  const { toCanvas, toSvg } = await import('html-to-image');
  // Otherwise this carries on in the task that has just evaluated the library.
  await yieldToMain();
  const below = options.height ? elementsBelow(element, height) : null;
  await yieldToMain();
  const render = {
    width,
    height,
    backgroundColor: background,
    style: options.style,
    includeStyleProperties: stylePropertiesInPicture(),
    // Web fonts are re-fetched and inlined unless told otherwise; a preview
    // that falls back to a system face is fine, a slow autosave is not.
    skipFonts: true,
    // Cursors, selection handles, collaborators' carets: chrome, not content.
    filter: (node) => !(node instanceof Element && (below?.has(node) || node.matches(PREVIEW_EXCLUDED))),
  } satisfies RenderOptions;
  const pixelRatio = PREVIEW_MAX_EDGE / Math.max(width, height);

  const container = options.sliceChildrenOf ? element.querySelector(options.sliceChildrenOf) : null;
  if (container && options.sliceChildrenOf) {
    const image = new Image();
    image.src = await toSvgInSlices(toSvg, element, container, options.sliceChildrenOf, render);
    await image.decode();
    const canvas = document.createElement('canvas');
    canvas.width = Math.floor(width * pixelRatio);
    canvas.height = Math.floor(height * pixelRatio);
    canvas.getContext('2d')?.drawImage(image, 0, 0, canvas.width, canvas.height);
    return toPreviewJpeg(canvas, background);
  }

  const canvas = await toCanvas(element, { ...render, canvasWidth: width, canvasHeight: height, pixelRatio });
  return toPreviewJpeg(canvas, background);
}
