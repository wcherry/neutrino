/**
 * Excel and PowerPoint templates (issue #235).
 *
 * As with Word's, what makes an `.xltx` or a `.potx` one is a single content
 * type in `[Content_Types].xml`, and Excel and PowerPoint check it against the
 * extension. These pin down that the rewrite lands on real packages from each
 * writer, is reversible, leaves the reader seeing the same spreadsheet, and that
 * "use template" makes a sealed document — never a template — for each app.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';

const api = vi.hoisted(() => ({
  docsApi: { createDoc: vi.fn() },
  sheetsApi: { createSheet: vi.fn() },
  slidesApi: { createSlide: vi.fn() },
  driveReadBytes: vi.fn(),
  driveCreateEncryptedVersionBytes: vi.fn(),
  mintFileKey: vi.fn(),
  canEncryptFor: vi.fn(),
}));
vi.mock('@/lib/api', () => api);

const resolveDek = vi.hoisted(() => vi.fn());
vi.mock('@/lib/documentContent', () => ({ resolveDek }));

const crypto = vi.hoisted(() => ({
  initSodium: vi.fn(async () => {}),
  decryptFile: vi.fn(),
}));
vi.mock('@neutrino/e2e-crypto', () => crypto);

import JSZip from 'jszip';
import { writeXlsx } from '@/lib/ooxml/xlsx/write';
import { readXlsx } from '@/lib/ooxml/xlsx/read';
import { readPackageKind, setPackageKind } from '@/lib/ooxml/packageKind';
import { createFromTemplate, TemplateEncryptionUnavailableError } from '@/lib/officeTemplates';
import type { SheetFile } from '@/app/(apps)/sheets/editor/types';

const XLSX_MAIN = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml';
const XLTX_MAIN = 'application/vnd.openxmlformats-officedocument.spreadsheetml.template.main+xml';
const PPTX_MAIN = 'application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml';
const POTX_MAIN = 'application/vnd.openxmlformats-officedocument.presentationml.template.main+xml';

const budget: SheetFile = {
  sheets: [{ name: 'Budget', cells: { A1: { id: 'A1', raw: 'Rent' }, B1: { id: 'B1', raw: '1200' } } }],
} as SheetFile;

async function contentTypes(pkg: Uint8Array): Promise<string> {
  return (await (await JSZip.loadAsync(pkg)).file('[Content_Types].xml')!.async('string'));
}

/** The shape pptxgenjs writes: a presentation main part declared by override. */
async function deckPackage(main = PPTX_MAIN): Promise<Uint8Array> {
  const zip = new JSZip();
  zip.file('[Content_Types].xml',
    '<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">'
    + `<Override PartName="/ppt/presentation.xml" ContentType="${main}"/></Types>`);
  zip.file('ppt/presentation.xml', '<p:presentation/>');
  return zip.generateAsync({ type: 'uint8array' });
}

describe('package kind', () => {
  it('declares a workbook a template and back, and the reader sees the same spreadsheet', async () => {
    const doc = await writeXlsx(budget);
    expect(await readPackageKind(doc, 'sheets')).toBe('document');

    const template = await setPackageKind(doc, 'sheets', 'template');
    expect(await readPackageKind(template, 'sheets')).toBe('template');
    expect(await contentTypes(template)).toContain(XLTX_MAIN);
    expect(await contentTypes(template)).not.toContain(XLSX_MAIN);
    const read = await readXlsx(template);
    expect(read.sheets[0].name).toBe('Budget');
    expect(read.sheets[0].cells.A1?.raw).toBe('Rent');

    const back = await setPackageKind(template, 'sheets', 'document');
    expect(await readPackageKind(back, 'sheets')).toBe('document');
  });

  it('declares a deck a template and back', async () => {
    const deck = await deckPackage();
    const template = await setPackageKind(deck, 'slides', 'template');
    expect(await readPackageKind(template, 'slides')).toBe('template');
    expect(await contentTypes(template)).toContain(POTX_MAIN);
    expect(await readPackageKind(await setPackageKind(template, 'slides', 'document'), 'slides')).toBe('document');
  });

  it('hands back the same bytes when the package already says so', async () => {
    const doc = await writeXlsx(budget);
    expect(await setPackageKind(doc, 'sheets', 'document')).toBe(doc);
  });

  it('refuses a package of another app rather than writing a mismatched one', async () => {
    const workbook = await writeXlsx(budget);
    await expect(setPackageKind(workbook, 'slides', 'template')).rejects.toThrow('not-a-pptx');
    expect(await readPackageKind(workbook, 'slides')).toBeNull();
  });
});

const NEW_DEK = new Uint8Array([2]);

beforeEach(() => {
  vi.clearAllMocks();
  api.canEncryptFor.mockResolvedValue(true);
  api.sheetsApi.createSheet.mockResolvedValue({ id: 'new-sheet' });
  api.slidesApi.createSlide.mockResolvedValue({ id: 'new-deck' });
  api.mintFileKey.mockResolvedValue(NEW_DEK);
  api.driveCreateEncryptedVersionBytes.mockResolvedValue({});
  // A plaintext template (no key ref): used as stored.
  resolveDek.mockResolvedValue(null);
});

describe('createFromTemplate', () => {
  it('makes a sealed .xlsx declared as a workbook from an Excel template', async () => {
    api.driveReadBytes.mockResolvedValue(await setPackageKind(await writeXlsx(budget), 'sheets', 'template'));

    const id = await createFromTemplate({ app: 'sheets', userId: 'u1', templateId: 't1', title: 'May budget', folderId: 'f1' });

    expect(id).toBe('new-sheet');
    expect(api.sheetsApi.createSheet).toHaveBeenCalledWith({ title: 'May budget', folderId: 'f1' });
    expect(api.mintFileKey).toHaveBeenCalledWith('u1', 'new-sheet');
    const [fileId, body, name, dek] = api.driveCreateEncryptedVersionBytes.mock.calls[0];
    expect([fileId, name, dek]).toEqual(['new-sheet', 'May budget.xlsx', NEW_DEK]);
    expect(await readPackageKind(body, 'sheets')).toBe('document');
  });

  it('makes a sealed .pptx declared as a presentation from a PowerPoint template', async () => {
    api.driveReadBytes.mockResolvedValue(await deckPackage(POTX_MAIN));

    const id = await createFromTemplate({ app: 'slides', userId: 'u1', templateId: 't2', title: 'Kickoff' });

    expect(id).toBe('new-deck');
    expect(api.slidesApi.createSlide).toHaveBeenCalledWith({ title: 'Kickoff', folderId: null });
    const [, body, name] = api.driveCreateEncryptedVersionBytes.mock.calls[0];
    expect(name).toBe('Kickoff.pptx');
    expect(await readPackageKind(body, 'slides')).toBe('document');
  });

  it('creates nothing when the session cannot encrypt', async () => {
    api.canEncryptFor.mockResolvedValue(false);
    await expect(createFromTemplate({ app: 'sheets', userId: 'u1', templateId: 't1', title: 'X' }))
      .rejects.toBeInstanceOf(TemplateEncryptionUnavailableError);
    expect(api.sheetsApi.createSheet).not.toHaveBeenCalled();
    expect(api.driveReadBytes).not.toHaveBeenCalled();
  });
});
