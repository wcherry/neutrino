/**
 * A diagram's stored body: the plain document every reader understands, in either format, plus the
 * live state it was saved from (`live`). `agent_docs/diagrams-live-editing.md` has the rules.
 */

import { diagramsApi, type DiagramFormat, type DiagramResponse } from '@neutrino/api-diagrams';
import { bytesToBase64 } from '@neutrino/api-lists/live';
import { driveReadBytes } from '@neutrino/api-drive';
import { readLiveFile, UnreadableFile, type LiveFile } from '@/lib/liveFile';
import { parseStamp, type LiveStamp } from '@/lib/liveStamp';
import { readStoredBody, looksLikeJsonBody } from '@/lib/storedBody';
import type { DiagramDocument } from '../../types';
import {
  diagramDocumentToSvg,
  looksLikeSvg,
  parseSvgDiagram,
  svgPictureIndex,
  type SvgBackedDocument,
} from '../io/svgFormat';
import { resolveFillImages } from '../utils/fillImages';
import { seedState } from './liveDiagram';

/** The live state inside a saved body, as `LiveStamp` with its bytes in base64. */
type SavedLive = Omit<LiveStamp, 'state'> & { state: string };

export interface DiagramFile extends LiveFile<DiagramResponse> {
  /** The diagram, without its live state. */
  doc: SvgBackedDocument;
}

/** The body can't be shown as a diagram, and so must not be written over either. */
export class UnreadableDiagram extends UnreadableFile {
  constructor(
    readonly reason: 'locked' | 'undecryptable' | 'not-a-diagram' | 'foreign-svg',
    readonly meta: DiagramResponse,
    /** The picture, for a `foreign-svg`. */
    readonly svg?: string,
  ) {
    super(reason);
  }
}

export function makeEmptyDocument(): DiagramDocument {
  return {
    version: 1,
    pages: [
      {
        id: 'page-1',
        name: 'Page 1',
        shapes: [],
        connectors: [],
        gridEnabled: true,
        gridSize: 20,
        snapEnabled: true,
      },
    ],
    viewport: { x: 0, y: 0, zoom: 1 },
  };
}

type StoredDocument = SvgBackedDocument & { live?: Partial<SavedLive> };

/** The document in a body of either format, or null when there is none. */
function parseStored(raw: string): StoredDocument | null {
  if (!raw) return makeEmptyDocument();
  if (looksLikeSvg(raw)) return parseSvgDiagram(raw);
  try {
    const parsed = JSON.parse(raw) as StoredDocument | null;
    if (!parsed || !Array.isArray(parsed.pages)) return null;
    return parsed;
  } catch {
    return null;
  }
}

async function readText(meta: DiagramResponse, dek: Uint8Array | null) {
  const stored = await driveReadBytes(meta.id);
  if (stored.length === 0) return { text: '', wasPlaintext: true };
  const looksPlain = meta.format === 'svg' ? looksLikeSvg : looksLikeJsonBody;
  if (dek) {
    try {
      return readStoredBody(stored, dek, looksPlain);
    } catch {
      throw new UnreadableDiagram('undecryptable', meta);
    }
  }
  // Without a key a body can still be read if it was never encrypted.
  const text = new TextDecoder().decode(stored);
  if (!looksPlain(text)) throw new UnreadableDiagram('locked', meta);
  return { text, wasPlaintext: true };
}

/**
 * Read a diagram and the live state to go on from (`readLiveFile`).
 *
 * Throws `UnreadableDiagram` rather than ever answering with a blank page the next save would put
 * over the real one.
 */
export async function readDiagramFile(diagramId: string, dek: Uint8Array | null): Promise<DiagramFile> {
  const { file, body } = await readLiveFile({
    meta: () => diagramsApi.getDiagram(diagramId),
    body: async (meta) => {
      const { text, wasPlaintext } = await readText(meta, dek);
      const stored = parseStored(text);
      if (!stored) {
        if (looksLikeSvg(text)) throw new UnreadableDiagram('foreign-svg', meta, text);
        throw new UnreadableDiagram('not-a-diagram', meta);
      }
      const { live, ...doc } = stored;
      if (doc.pages.length === 0) doc.pages = makeEmptyDocument().pages;
      return { doc, wasPlaintext, stamp: parseStamp(live) };
    },
    seed: ({ doc }) => seedState(doc),
  });
  return { ...file, doc: body.doc };
}

/**
 * The bytes to store for a document, in the format the file is held in. Without `live` this is a
 * copy to give away; the live state belongs only in the file it is the state of.
 *
 * An SVG document is one canvas, so its picture is the page that was open when it was saved,
 * recorded as `svgPageIndex` so reopening the file lands back on it. Every page is in the embedded
 * source either way — the choice is only about what a reader outside Neutrino sees.
 *
 * Image fills are resolved to data URLs so the file stands alone: an `<image href>` pointing at a
 * Drive object is a hole in every renderer outside this app, and outside this app is the reason to
 * save as SVG at all. `resolveFillImages` caches per session, so this is one fetch per image rather
 * than one per save.
 */
export async function serializeDiagram(
  doc: DiagramDocument,
  format: DiagramFormat,
  activePageIndex: number,
  live?: LiveStamp,
): Promise<string> {
  const body: StoredDocument = live
    ? { ...doc, live: { ...live, state: bytesToBase64(live.state) } }
    : doc;
  if (format !== 'svg') return JSON.stringify(body);
  const backed: StoredDocument = { ...body, svgPageIndex: activePageIndex };
  const page = backed.pages[svgPictureIndex(backed)];
  const images = await resolveFillImages(page?.shapes ?? []);
  return diagramDocumentToSvg(backed, { images });
}
