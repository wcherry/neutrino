/** A spreadsheet's stored `.xlsx`: reading it, with the live state to go on from. */

import type { FileInfo } from '@/lib/api';
import { measurePhase } from '@neutrino/utils';
import { decryptFile } from '@neutrino/e2e-crypto';
import { serverSource, type FileSource } from '@/lib/offlineFiles';
import { officeAppForFile } from '@/lib/officeFormats';
import { readLiveFile, UnreadableFile, type LiveFile } from '@/lib/liveFile';
import type { LiveStamp } from '@/lib/liveStamp';
import { looksLikeOoxml, readLiveState, readNeutrinoModel } from '@/lib/ooxmlContainer';
import { readXlsx } from '@/lib/ooxml/xlsx/read';
import { yieldToMain } from '@/lib/yieldToMain';
import type { SheetFile } from '../types';
import { buildRawSheetMap, evaluateSheets } from '../hooks/sheetFileUtils';
import { LiveWorkbook } from './liveWorkbook';

export type SheetMeta = FileInfo & { canEdit: boolean };

/** What is stored, when it had to be read: not if it is only the live state that is wanted. */
export interface Workbook {
  /** Its formulas calculated. */
  book: LiveWorkbook;
  /** The package, for the parts of it nothing here understands. Null for a file never written. */
  stored: Uint8Array | null;
  file: SheetFile;
}

export type OpenedSheet = LiveFile<SheetMeta> & { workbook: Workbook | null };

interface Body { bytes: Uint8Array; wasPlaintext: boolean; stamp: LiveStamp | null }

const EMPTY: SheetFile = { sheets: [{ name: 'Sheet 1', cells: {} }] } as SheetFile;

async function readPackage(stored: Uint8Array, dek: Uint8Array | null): Promise<Body> {
  // Nothing yet, for a file created a moment ago; or uploaded before there was encryption. Which it is
  // comes off the bytes: ciphertext never starts as a zip does.
  let bytes = stored;
  const wasPlaintext = stored.byteLength === 0 || looksLikeOoxml(stored);
  if (!wasPlaintext) {
    if (!dek) throw new UnreadableFile('locked');
    try {
      bytes = decryptFile(stored, dek);
    } catch {
      throw new UnreadableFile('undecryptable');
    }
  }
  return { bytes, wasPlaintext, stamp: await readLiveState(bytes) };
}

async function readModel({ bytes, stamp }: Body): Promise<SheetFile> {
  if (bytes.byteLength === 0) return EMPTY;
  // Last saved before the Excel writer was complete: the workbook beside this part was only a
  // projection of it. Nothing writes one any more.
  const legacy = stamp ? null : await readNeutrinoModel(bytes, 'sheets');
  const file = legacy ? JSON.parse(legacy) as SheetFile : await measurePhase('sheet:parse', () => readXlsx(bytes));
  return file.sheets?.length > 0 ? file : EMPTY;
}

const seed = (file: SheetFile) => LiveWorkbook.seed(file.sheets.map((s, i) => ({
  name: s.name ?? `Sheet ${i + 1}`, color: s.color ?? null, charts: s.charts ?? [], formats: s.conditionalFormats ?? [], tables: s.tables ?? [],
})));

const sizes = (of: Record<string, number> | undefined) => new Map(Object.entries(of ?? {}).map(([k, v]) => [Number(k), v]));

/** The live workbook that `file` was saved from. Lets the browser paint as it goes: it is a lot of work. */
async function open(state: Uint8Array, file: SheetFile): Promise<LiveWorkbook> {
  await yieldToMain();
  const book = new LiveWorkbook(state, file.sheets.map((s) => ({
    cells: buildRawSheetMap(s), colWidths: sizes(s.colWidths), rowHeights: sizes(s.rowHeights),
  })));
  await yieldToMain();
  for (const _ of evaluateSheets(book.views().map((v) => ({ name: v.name, data: v.cells })))) await yieldToMain();
  return book;
}

const metaOf = (info: FileInfo): SheetMeta => {
  if (officeAppForFile(info.mimeType ?? '', info.name) !== 'sheets') throw new UnreadableFile('not-a-spreadsheet');
  return { ...info, canEdit: ['owner', 'editor'].includes(info.yourRole ?? 'owner') };
};

/**
 * Read a spreadsheet and the live state to go on from (`readLiveFile`), and any edits `source` holds
 * that it does not have yet. Throws `UnreadableFile` rather than answer with a blank one.
 *
 * `openEpoch` is that of the live state already on screen: if it is still the file's, the workbook
 * isn't read.
 */
export async function readSheetFile(
  sheetId: string,
  dek: Uint8Array | null,
  source: FileSource = serverSource(sheetId),
  openEpoch?: number,
): Promise<OpenedSheet> {
  const models = new Map<Body, Promise<SheetFile>>();
  const modelOf = (body: Body) => {
    let model = models.get(body);
    if (!model) {
      models.set(body, model = readModel(body).catch((err) => {
        console.error('[sheets] could not read the spreadsheet', err);
        throw new UnreadableFile('not-a-spreadsheet');
      }));
    }
    return model;
  };
  const load = async (state: Uint8Array, body: Body): Promise<Workbook> => {
    const file = await modelOf(body);
    return { file, stored: body.bytes.byteLength > 0 ? body.bytes : null, book: await open(state, file) };
  };

  const { file, body } = await readLiveFile<SheetMeta, Body>({
    meta: async () => metaOf(await source.info()),
    body: async (meta) => readPackage(await source.bytes(meta), dek),
    seed: async (b) => seed(await modelOf(b)),
  });
  if (!source.unsent) {
    return { ...file, workbook: file.epoch === openEpoch ? null : await load(file.state, body) };
  }

  const unsent = await readPackage(source.unsent.bytes, dek);
  if (unsent.stamp?.epoch === file.epoch) return { ...file, unsent: unsent.stamp.state, workbook: await load(file.state, body) };
  // Kept here before spreadsheets had a live state: one starts from it, that no other window can be in.
  const { state, epoch, seq } = unsent.stamp ?? { state: seed(await modelOf(unsent)), epoch: (file.meta.contentVersion ?? 0) + 1, seq: 0 };
  return { ...file, state, epoch, seq, detached: true, workbook: await load(state, unsent) };
}
