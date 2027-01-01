/** A document's stored `.docx`: reading it, with the live state to go on from. */

import type { Schema } from '@tiptap/pm/model';
import { driveDownloadVersionBytes, type FileInfo } from '@/lib/api';
import { measurePhase } from '@neutrino/utils';
import { decryptFile } from '@neutrino/e2e-crypto';
import { serverSource, type FileSource } from '@/lib/offlineFiles';
import type { LayoutMeta } from '@/lib/docBody';
import { readLiveFile, UnreadableFile, type LiveFile } from '@/lib/liveFile';
import { looksLikeOoxml, readLiveState, readNeutrinoModel } from '@/lib/ooxmlContainer';
import { seedDocState } from './liveDoc';

export type DocMeta = FileInfo & { canEdit: boolean };
export type DocFile = LiveFile<DocMeta>;

/** The stored package, decrypted if it needs it. Empty for a document that was never saved. */
async function readPackage(stored: Uint8Array, dek: Uint8Array | null): Promise<{ bytes: Uint8Array; wasPlaintext: boolean }> {
  // Created here a moment ago: a `.docx` is a zip, which the server can't make.
  if (stored.byteLength === 0) return { bytes: stored, wasPlaintext: true };
  // Uploaded before there was encryption. Ciphertext never starts as a zip does.
  if (looksLikeOoxml(stored)) return { bytes: stored, wasPlaintext: true };
  if (!dek) throw new UnreadableFile('locked');
  try {
    return { bytes: await measurePhase('doc:decrypt', async () => decryptFile(stored, dek)), wasPlaintext: false };
  } catch {
    throw new UnreadableFile('undecryptable');
  }
}

/** What is in the package, when its live state is not to be used. */
async function readModel(bytes: Uint8Array): Promise<{ doc: object; meta: Partial<LayoutMeta> | null } | null> {
  if (bytes.byteLength === 0) return null;
  // Last saved before the Word writer was complete: the Word document beside this part was only a
  // projection of it. Nothing writes one any more.
  const legacy = await readNeutrinoModel(bytes, 'docs');
  if (legacy) {
    const parsed = JSON.parse(legacy) as { doc?: object; _meta?: Partial<LayoutMeta> };
    return parsed?._meta ? { doc: parsed.doc as object, meta: parsed._meta } : { doc: parsed as object, meta: null };
  }
  const { readDocx } = await import('@/lib/ooxml/docx/read');
  const model = await measurePhase('doc:parse', () => readDocx(bytes));
  return { doc: model.doc, meta: model.meta };
}

const metaOf = (info: FileInfo): DocMeta => ({ ...info, canEdit: ['owner', 'editor'].includes(info.yourRole ?? 'owner') });

/**
 * Read a document and the live state to go on from (`readLiveFile`), and any edits `source` holds that
 * it does not have yet. Throws `UnreadableFile` rather than answer with a blank document.
 */
export async function readDocFile(
  docId: string,
  dek: Uint8Array | null,
  schema: () => Promise<Schema>,
  source: FileSource = serverSource(docId),
): Promise<DocFile> {
  const { file } = await readLiveFile({
    meta: async () => metaOf(await source.info()),
    body: async (meta) => {
      const { bytes, wasPlaintext } = await readPackage(await measurePhase('doc:fetch', () => source.bytes(meta)), dek);
      return { bytes, wasPlaintext, stamp: await readLiveState(bytes) };
    },
    seed: async ({ bytes }) => {
      try {
        const [model, ready] = await Promise.all([readModel(bytes), schema()]);
        return seedDocState(ready, model);
      } catch (err) {
        console.error('[docs] could not read the document', err);
        throw new UnreadableFile('not-a-document');
      }
    },
  });
  if (!source.unsent) return file;
  const unsent = await readLiveState((await readPackage(source.unsent.bytes, dek)).bytes);
  if (!unsent) throw new UnreadableFile('not-a-document');
  return unsent.epoch === file.epoch
    ? { ...file, unsent: unsent.state }
    : { ...file, state: unsent.state, epoch: unsent.epoch, seq: unsent.seq, detached: true };
}

/** What a document said in one of its saved versions. */
export async function readDocVersion(docId: string, versionId: string, dek: Uint8Array | null): Promise<object | null> {
  const { bytes } = await readPackage(await driveDownloadVersionBytes(docId, versionId), dek);
  return (await readModel(bytes))?.doc ?? null;
}
