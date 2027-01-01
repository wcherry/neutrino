/**
 * A diagram's stored body: the plain document every reader understands, in either format, plus the
 * live state it was saved from (`live`). `agent_docs/diagrams-live-editing.md` has the rules.
 */

import { diagramsApi, type DiagramFormat, type DiagramResponse } from '@neutrino/api-diagrams';
import { base64ToBytes, bytesToBase64 } from '@neutrino/api-lists/live';
import { driveReadBytes } from '@neutrino/api-drive';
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

/** The live state inside a saved body. */
interface SavedLive {
  /** The file version this live state was started from (agent_docs/lists-app.md, "Epochs"). */
  epoch: number;
  /** The version this save was going to be. Any other, and something else wrote the file since. */
  savedAs: number;
  /** The relay number whose updates, and all before it, `state` holds. */
  seq: number;
  /** Base64 of the Yjs state. */
  state: string;
}

export interface DiagramFile {
  meta: DiagramResponse;
  /** The diagram, without its live state. */
  doc: SvgBackedDocument;
  epoch: number;
  seq: number;
  state: Uint8Array;
  /** Stored in the clear, so it still has to be written back encrypted. */
  wasPlaintext: boolean;
}

/** The body can't be shown as a diagram, and so must not be written over either. */
export class UnreadableDiagram extends Error {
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

function liveOf(doc: StoredDocument): (Omit<SavedLive, 'state'> & { state: Uint8Array }) | null {
  const { epoch, savedAs, seq, state } = doc.live ?? {};
  if (typeof epoch !== 'number' || typeof savedAs !== 'number' || typeof seq !== 'number' || typeof state !== 'string') {
    return null;
  }
  try {
    return { epoch, savedAs, seq, state: base64ToBytes(state) };
  } catch {
    return null;
  }
}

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

const MAX_READS = 5;

/**
 * Read a diagram and the live state to go on from.
 *
 * A body whose live state was saved as the version the file is at carries on with that state. Any
 * other was written by something that knows nothing of it (a restored version, a synced folder), so
 * the plain content is what counts, and a new live state starts from it at this version.
 *
 * Throws `UnreadableDiagram` rather than ever answering with a blank page the next save would put
 * over the real one.
 */
export async function readDiagramFile(diagramId: string, dek: Uint8Array | null): Promise<DiagramFile> {
  let meta = await diagramsApi.getDiagram(diagramId);
  for (let reads = 1; ; reads += 1) {
    const { text, wasPlaintext } = await readText(meta, dek);
    const stored = parseStored(text);
    if (!stored) {
      if (looksLikeSvg(text)) throw new UnreadableDiagram('foreign-svg', meta, text);
      throw new UnreadableDiagram('not-a-diagram', meta);
    }
    const live = liveOf(stored);
    const { live: _live, ...doc } = stored;
    if (doc.pages.length === 0) doc.pages = makeEmptyDocument().pages;
    if (live && live.savedAs === meta.contentVersion) {
      return { meta, doc, wasPlaintext, epoch: live.epoch, seq: live.seq, state: live.state };
    }
    // Before calling it somebody else's, make sure a save did not land between the two reads:
    // starting over would turn everyone else out of a live session that is perfectly good.
    const now = await diagramsApi.getDiagram(diagramId);
    if (now.contentVersion === meta.contentVersion) {
      return { meta, doc, wasPlaintext, epoch: meta.contentVersion, seq: 0, state: seedState(doc) };
    }
    if (reads >= MAX_READS) throw new Error('the diagram keeps changing');
    meta = now;
  }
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
  live?: Omit<SavedLive, 'state'> & { state: Uint8Array },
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
