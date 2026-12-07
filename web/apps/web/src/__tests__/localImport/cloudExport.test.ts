/**
 * Another cloud drive's .zip download (#145): `lib/localImport/archive.ts`.
 *
 * The archives are built with JSZip while the module reads with zip.js, as in
 * the Takeout tests, so the layout each test depends on is in the test. What
 * matters: the folder tree comes across as paths, the parts of a split export
 * are one export, nothing is inflated until an upload asks, and an entry's
 * date is carried unless it is the zero a zip may leave there.
 */

import { describe, it, expect } from 'vitest';
import JSZip from 'jszip';
import {
  ArchiveEntryFile,
  blobOf,
  ExportArchiveError,
  importPathOf,
  openExportArchives,
} from '@/lib/localImport/archive';
import { scanFiles } from '@/lib/localImport/scan';
import { CLOUD_EXPORT_PROVIDERS, cloudExportProvider } from '@/lib/localImport/cloudExports';

const ZIP_TIME = Date.UTC(2026, 11, 1, 12, 0, 0);

async function zipFile(
  name: string,
  files: Record<string, string | { content: string; date: Date }>,
): Promise<File> {
  const zip = new JSZip();
  for (const [path, value] of Object.entries(files)) {
    if (typeof value === 'string') zip.file(path, value);
    else zip.file(path, value.content, { date: value.date });
  }
  const blob = await zip.generateAsync({ type: 'blob' });
  return new File([blob], name, { type: 'application/zip', lastModified: ZIP_TIME });
}

/** Counts the bytes sliced out of a file: a random-access reader's seeks. */
function counting(file: File): { file: File; read: () => number } {
  let read = 0;
  const slice = file.slice.bind(file);
  Object.defineProperty(file, 'slice', {
    value: (start?: number, end?: number) => {
      const part = slice(start, end);
      read += part.size;
      return part;
    },
  });
  return { file, read: () => read };
}

describe('openExportArchives', () => {
  it('lists every file under its path in the zip, folders and all', async () => {
    const opened = await openExportArchives([
      await zipFile('Work.zip', {
        'Work/plan.docx': 'docx',
        'Work/2026/budget.xlsx': 'xlsx',
        'Work/photos/beach.jpg': 'jpg',
      }),
    ]);

    expect(opened.picked.map((p) => p.path).sort()).toEqual([
      'Work/2026/budget.xlsx',
      'Work/photos/beach.jpg',
      'Work/plan.docx',
    ]);
    expect(opened.picked.every((p) => p.file instanceof ArchiveEntryFile)).toBe(true);
    expect(opened.picked.find((p) => p.path.endsWith('plan.docx'))?.file.name).toBe('plan.docx');
    await opened.close();
  });

  it('keeps loose files at the top, as OneDrive zips several picked files', async () => {
    const opened = await openExportArchives([await zipFile('OneDrive_1_01-12-2026.zip', { 'a.pdf': 'a', 'b.txt': 'b' })]);
    expect(opened.picked.map((p) => p.path).sort()).toEqual(['a.pdf', 'b.txt']);
    await opened.close();
  });

  it('leaves out the metadata macOS adds to a zip', async () => {
    const opened = await openExportArchives([
      await zipFile('Docs.zip', { 'Docs/a.txt': 'a', '__MACOSX/Docs/._a.txt': 'junk' }),
    ]);
    expect(opened.picked.map((p) => p.path)).toEqual(['Docs/a.txt']);
    await opened.close();
  });

  it('reads the parts of a split export as one, a file listed twice coming across once', async () => {
    const opened = await openExportArchives([
      await zipFile('iCloud Drive Part 1 of 2.zip', { 'iCloud Drive/Notes/a.md': 'a', 'iCloud Drive/b.pdf': 'b' }),
      await zipFile('iCloud Drive Part 2 of 2.zip', { 'iCloud Drive/Notes/c.md': 'c', 'iCloud Drive/b.pdf': 'b' }),
    ]);
    expect(opened.parts).toBe(2);
    expect(opened.picked.map((p) => p.path).sort()).toEqual([
      'iCloud Drive/Notes/a.md',
      'iCloud Drive/Notes/c.md',
      'iCloud Drive/b.pdf',
    ]);
    await opened.close();
  });

  it('carries an entry’s date, and the zip’s own where the entry has none', async () => {
    const taken = new Date(Date.UTC(2019, 3, 2, 8, 0, 0));
    const opened = await openExportArchives([
      await zipFile('Box.zip', {
        'Box/dated.txt': { content: 'x', date: taken },
        'Box/undated.txt': { content: 'y', date: new Date(Date.UTC(1980, 0, 1)) },
      }),
    ]);
    const byPath = new Map(opened.picked.map((p) => [p.path, p.file.lastModified]));
    // A zip stores local time to two seconds; the day is what must survive.
    expect(Math.abs(byPath.get('Box/dated.txt')! - taken.getTime())).toBeLessThan(24 * 3600 * 1000);
    expect(byPath.get('Box/undated.txt')).toBe(ZIP_TIME);
    await opened.close();
  });

  it('reads an entry only when asked, and then reads that entry', async () => {
    const big = 'x'.repeat(200_000);
    const { file, read } = counting(await zipFile('Dropbox.zip', { 'Dropbox/big.bin': big, 'Dropbox/note.md': '# Hi' }));
    const opened = await openExportArchives([file]);
    const listed = read();
    expect(listed).toBeLessThan(file.size);

    const note = opened.picked.find((p) => p.path === 'Dropbox/note.md')!.file as ArchiveEntryFile;
    expect(note.size).toBe(4);
    expect(await note.text()).toBe('# Hi');
    expect(await (await blobOf(note)).text()).toBe('# Hi');
    await opened.close();
  });

  it('scans like files from this computer, so routing and totals need nothing new', async () => {
    const opened = await openExportArchives([
      await zipFile('Nextcloud.zip', { 'Files/beach.jpg': 'jpg', 'Files/plan.docx': 'docx', 'Files/ideas.md': 'md' }),
    ]);
    const scan = scanFiles(opened.picked);
    expect(scan.roots).toEqual(['Files']);
    expect(scan.byKind.media.count).toBe(1);
    expect(scan.byKind.office.count).toBe(1);
    expect(scan.byKind.markdown.count).toBe(1);
    await opened.close();
  });

  it('refuses a file that is not a zip, naming it', async () => {
    const notZip = new File(['hello'], 'notes.zip');
    await expect(openExportArchives([notZip])).rejects.toThrow(ExportArchiveError);
    await expect(openExportArchives([notZip])).rejects.toThrow('“notes.zip” is not a readable .zip file.');
  });

  it('refuses an export with no files in it', async () => {
    await expect(openExportArchives([await zipFile('empty.zip', {})])).rejects.toThrow('That archive is empty.');
  });

  it('can be closed twice', async () => {
    const opened = await openExportArchives([await zipFile('a.zip', { 'a.txt': 'a' })]);
    await opened.close();
    await expect(opened.close()).resolves.toBeUndefined();
  });
});

describe('importPathOf', () => {
  it('normalises separators and drops empty segments', () => {
    expect(importPathOf('/Work\\2026//plan.docx')).toBe('Work/2026/plan.docx');
  });
});

describe('cloud export providers', () => {
  it('covers every drive #145 names, each with steps', () => {
    expect(CLOUD_EXPORT_PROVIDERS.map((p) => p.name)).toEqual(['Nextcloud', 'OneDrive', 'Dropbox', 'Box', 'iCloud Drive']);
    for (const p of CLOUD_EXPORT_PROVIDERS) expect(p.steps.length).toBeGreaterThan(0);
    expect(cloudExportProvider('icloud').name).toBe('iCloud Drive');
  });
});
