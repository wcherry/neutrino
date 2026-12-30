/**
 * The few kinds of file only Neutrino reads, turned into ones other apps do. Documents, sheets and
 * decks are stored as Office files and notes as Markdown, so those need nothing, or next to it.
 */

import { createList, parseList } from '@neutrino/api-lists';
import { listToMarkdown } from './listMarkdown';
import { DIAGRAM_MIME, DRAWING_MIME, LIST_MIME, relativeLink } from './names';

export interface Converted {
  /** Added to the file's name, before its extension: the later pages of a diagram. */
  suffix: string;
  blob: Blob;
}

export const needsConverting = (mimeType: string) =>
  [LIST_MIME, DIAGRAM_MIME, DRAWING_MIME, 'text/markdown'].includes(mimeType);

/** Pictures in a note are stored as Drive ids. Point each at where its file is in the export. */
export function linkImages(markdown: string, from: string, pathOf: (fileId: string) => string | undefined): string {
  return markdown.replace(/neutrino-drive:([A-Za-z0-9-]+)/g, (whole, id: string) => {
    const to = pathOf(id);
    return to ? relativeLink(from, to) : whole;
  });
}

export async function convert(
  file: { name: string; mimeType: string; path: string },
  bytes: Uint8Array,
  pathOf: (fileId: string) => string | undefined,
): Promise<Converted[]> {
  const text = new TextDecoder().decode(bytes);
  const markdown = (s: string) => [{ suffix: '', blob: new Blob([linkImages(s, file.path, pathOf)], { type: 'text/markdown' }) }];

  if (file.mimeType === 'text/markdown') return markdown(text);
  if (file.mimeType === LIST_MIME) {
    const list = text.trim() ? parseList(text) : createList();
    if (!list) throw new Error('This list could not be read.');
    return markdown(listToMarkdown(file.name, list));
  }

  if (file.mimeType === DIAGRAM_MIME) {
    const { serializeDiagram } = await import('@/app/(apps)/diagrams/editor/live/diagramFile');
    const { live: _live, ...doc } = JSON.parse(text);
    if (!Array.isArray(doc.pages) || !doc.pages.length) throw new Error('This diagram could not be read.');
    const out: Converted[] = [];
    // An SVG is one picture, so each page is its own. All of them hold the whole diagram for Neutrino.
    for (let page = 0; page < doc.pages.length; page++) {
      const svg = await serializeDiagram(doc, 'svg', page);
      out.push({ suffix: page ? ` - page ${page + 1}` : '', blob: new Blob([svg], { type: 'image/svg+xml' }) });
    }
    return out;
  }

  const [{ parseDocument }, { loadDocumentBitmaps }, { createCanvasRenderer, writeOra }] = await Promise.all([
    import('@/app/(apps)/drawing/editor/document/serialize'),
    import('@/app/(apps)/drawing/editor/render/renderDocument'),
    import('@/app/(apps)/drawing/editor/io/ora/writeOra'),
  ]);
  const drawing = parseDocument(text);
  if (!drawing) throw new Error('This drawing could not be read.');
  const bitmaps = await loadDocumentBitmaps(drawing);
  return [{ suffix: '', blob: await writeOra(drawing, createCanvasRenderer(drawing, { bitmaps })) }];
}
