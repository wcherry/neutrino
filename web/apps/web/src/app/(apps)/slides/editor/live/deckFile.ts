/** A presentation's stored `.pptx`: reading it with the live state to go on from, and writing it. */

import type { FileInfo } from '@/lib/api';
import { measurePhase } from '@neutrino/utils';
import { decryptFile } from '@neutrino/e2e-crypto';
import { serverSource, type FileSource } from '@/lib/offlineFiles';
import { officeAppForFile } from '@/lib/officeFormats';
import { setPackageKind, type PackageKind } from '@/lib/ooxml/packageKind';
import { readLiveFile, UnreadableFile, type LiveFile } from '@/lib/liveFile';
import type { LiveStamp } from '@/lib/liveStamp';
import { looksLikeOoxml, packLiveState, packNeutrinoModel, readLiveState, readNeutrinoModel } from '@/lib/ooxmlContainer';
import { exportAsPptxBytes } from '../pptxExport';
import { makeDefaultPresentation } from '../slideEditorConstants';
import type { SlidePresentation } from '../slideEditorTypes';
import { seedDeckState } from './liveDeck';

export type DeckMeta = FileInfo & { canEdit: boolean };
export type DeckFile = LiveFile<DeckMeta> & {
  /** Created a moment ago, with nothing stored yet. */
  isNew: boolean;
};

interface Body { bytes: Uint8Array; wasPlaintext: boolean; stamp: LiveStamp | null }

async function readPackage(stored: Uint8Array, dek: Uint8Array | null): Promise<Body> {
  let bytes = stored;
  // Nothing yet, for a file created a moment ago; or uploaded before there was encryption. Which it is
  // comes off the bytes: ciphertext never starts as a zip does.
  const wasPlaintext = stored.byteLength === 0 || looksLikeOoxml(stored);
  if (!wasPlaintext) {
    if (!dek) throw new UnreadableFile('locked');
    try {
      bytes = await measurePhase('slide:decrypt', async () => decryptFile(stored, dek));
    } catch {
      throw new UnreadableFile('undecryptable');
    }
  }
  return { bytes, wasPlaintext, stamp: await readLiveState(bytes) };
}

/** The same ids for everybody who reads the same file. The ones made while reading it are random. */
const withPlainIds = (deck: SlidePresentation): SlidePresentation => ({
  ...deck,
  slides: deck.slides.map((slide, i) => ({
    ...slide,
    id: `s${i + 1}`,
    elements: slide.elements.map((el, j) => ({ ...el, id: `s${i + 1}e${j + 1}` })),
  })),
});

/** What is in the package, when its live state is not to be used. */
async function readModel(bytes: Uint8Array, { name, mimeType }: DeckMeta): Promise<SlidePresentation> {
  if (bytes.byteLength > 0) {
    // The model beside the slides is the complete copy: PowerPoint's own part of the package has no
    // gradients, pictures or themes yet (issue #399). It counts only if nothing changed the slides since.
    const model = await readNeutrinoModel(bytes, 'slides');
    if (model) {
      const deck = JSON.parse(model) as SlidePresentation;
      if (deck.slides?.length > 0) return deck;
    }
    const { importFromPptx } = await import('../pptxImport');
    const file = new File([bytes as Uint8Array<ArrayBuffer>], name, { type: mimeType ?? '' });
    const deck = await measurePhase('slide:import', () => importFromPptx(file));
    if (deck.slides.length > 0) return withPlainIds(deck);
  }
  return withPlainIds(makeDefaultPresentation());
}

const metaOf = (info: FileInfo): DeckMeta => {
  if (officeAppForFile(info.mimeType ?? '', info.name) !== 'slides') throw new UnreadableFile('not-a-presentation');
  return { ...info, canEdit: ['owner', 'editor'].includes(info.yourRole ?? 'owner') };
};

/**
 * Read a presentation and the live state to go on from (`readLiveFile`), and any edits `source` holds
 * that it does not have yet. Throws `UnreadableFile` rather than answer with a blank one.
 */
export async function readDeckFile(
  slideId: string,
  dek: Uint8Array | null,
  source: FileSource = serverSource(slideId),
): Promise<DeckFile> {
  let meta: DeckMeta;
  const seed = async ({ bytes }: Body) => {
    try {
      return seedDeckState(await readModel(bytes, meta));
    } catch (err) {
      console.error('[slides] could not read the presentation', err);
      throw new UnreadableFile('not-a-presentation');
    }
  };
  const { file, body } = await readLiveFile<DeckMeta, Body>({
    meta: async () => (meta = metaOf(await source.info())),
    body: async (m) => readPackage(await measurePhase('slide:fetch', () => source.bytes(m)), dek),
    seed,
  });
  const isNew = body.bytes.byteLength === 0;
  if (!source.unsent) return { ...file, isNew };
  const { stamp } = await readPackage(source.unsent.bytes, dek);
  if (!stamp) throw new UnreadableFile('not-a-presentation');
  return stamp.epoch === file.epoch
    ? { ...file, isNew, unsent: stamp.state }
    : { ...file, isNew, state: stamp.state, epoch: stamp.epoch, seq: stamp.seq, detached: true };
}

/**
 * The bytes a deck is stored as: the PowerPoint file other tools read, the live state when it is this
 * file that is saved rather than a copy, and this editor's own model. The model goes in last, as it
 * says what the rest of the package was when it was written.
 */
export async function packDeck(deck: SlidePresentation, kind: PackageKind = 'document', stamp?: LiveStamp): Promise<Uint8Array> {
  let bytes = await exportAsPptxBytes(deck);
  if (kind === 'template') bytes = await setPackageKind(bytes, 'slides', 'template');
  if (stamp) bytes = await packLiveState(bytes, stamp);
  return packNeutrinoModel(bytes, 'slides', JSON.stringify(deck));
}
