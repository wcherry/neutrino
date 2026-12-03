/**
 * Reading another cloud drive's download (#145): the .zip that Nextcloud,
 * OneDrive, Dropbox, Box or iCloud hands over when you download a folder or
 * export your data, turned into the same picked files a folder drop produces.
 *
 * Unlike a Google Takeout export, these zips carry no metadata worth parsing:
 * each is the folder tree as it was, so there is no per-product converter here.
 * Every entry becomes a `PickedFile` whose path is its path inside the zip, and
 * from then on it is routed, uploaded and retried exactly like a file from this
 * computer. The provider matters only for the instructions (`cloudExports.ts`).
 *
 * Reading follows `lib/takeout/archive.ts`, for the same reason: zip.js seeks
 * into the `File` rather than loading it, so opening a 20 GB export reads its
 * central directory and nothing else, and an entry is inflated only when its
 * upload starts. The readers therefore stay open until the run is over, and
 * whoever opens an export closes it (`useLocalImport` hands it to the run).
 *
 * This module is the only one that loads zip.js, and `useLocalImport` imports
 * it only when a .zip is chosen: the panel is in the welcome wizard and in
 * Drive, and neither should carry an archive reader for a button most people
 * never press. What the rest of the pipeline needs is in `archiveEntry.ts`.
 *
 * Several zips are one export. iCloud splits its data export into numbered
 * parts and a large folder download can arrive the same way; the parts are
 * merged by path, which is also what makes choosing the same zip twice
 * harmless.
 */

import { BlobReader, TextWriter, Uint8ArrayWriter, ZipReader, configure, type Entry, type FileEntry } from '@zip.js/zip.js';
import { logFail, logStep, logWarn } from '@/lib/takeout/log';
import { ArchiveEntryFile } from './archiveEntry';
import type { PickedFile } from './scan';

export { ArchiveEntryFile, blobOf, type ImportableFile } from './archiveEntry';

const SCOPE = 'cloud-export';

export class ExportArchiveError extends Error {
  // Checked by name where this module is loaded on demand, since importing the
  // class to test `instanceof` would load zip.js along with it.
  override name = 'ExportArchiveError';
}

export interface OpenedExport {
  picked: PickedFile[];
  /** How many zips were read. */
  parts: number;
  /** Closes every reader. Safe to call more than once. */
  close(): Promise<void>;
}

/** Workers keep inflation off the main thread; jsdom has none, so tests run inline. */
function configureWorkers(): void {
  configure({ useWebWorkers: typeof Worker !== 'undefined' });
}

function isFileEntry(entry: Entry): entry is FileEntry {
  return !entry.directory;
}

/**
 * A zip path as an import path: '/'-joined, relative, no empty segments.
 *
 * Windows tools write backslashes, and a leading '/' is legal in a zip. A `..`
 * segment is left in place: `isIgnoredPath` drops any dot-segment, so such an
 * entry is counted as ignored rather than recreated as a folder called `..`.
 */
export function importPathOf(zipPath: string): string {
  return zipPath
    .replace(/\\/g, '/')
    .split('/')
    .filter((s) => s.length > 0)
    .join('/');
}

/**
 * An entry's date in ms, or the zip's own when the entry has none worth using.
 *
 * A zip may leave the DOS timestamp at zero, which zip.js reads as an Invalid
 * Date or as 1980; written onto the file, that would pass for a real date.
 */
function entryTime(value: Date | undefined, fallback: number): number {
  if (!(value instanceof Date) || Number.isNaN(value.getTime()) || value.getUTCFullYear() <= 1980) return fallback;
  return value.getTime();
}

/** macOS adds these to a zip it makes; they are never content. */
function isMacMetadata(path: string): boolean {
  return path.startsWith('__MACOSX/');
}

/**
 * Opens every zip and lists its files. Contents are not read.
 *
 * Throws `ExportArchiveError` for a file that is not a readable zip (closing
 * any already opened) and for an export with no files in it at all.
 */
export async function openExportArchives(files: File[]): Promise<OpenedExport> {
  if (files.length === 0) throw new ExportArchiveError('No archive was chosen.');
  configureWorkers();

  const readers: ZipReader<unknown>[] = [];
  let closed = false;
  const close = async () => {
    if (closed) return;
    closed = true;
    await Promise.all(readers.map((r) => r.close().catch((err) => logWarn(SCOPE, 'a reader would not close', err))));
  };

  const picked: PickedFile[] = [];
  const seen = new Set<string>();
  let duplicates = 0;

  // In sequence: each reader brings its own worker pool, and reading a central
  // directory is a seek to the end of the file, so there is nothing to gain.
  for (const archive of files) {
    const reader = new ZipReader(new BlobReader(archive));
    readers.push(reader);
    let entries: Entry[];
    try {
      entries = await reader.getEntries();
    } catch (err) {
      logFail(SCOPE, `${archive.name} could not be read`, err);
      await close();
      throw new ExportArchiveError(`“${archive.name}” is not a readable .zip file.`);
    }

    let added = 0;
    for (const entry of entries.filter(isFileEntry)) {
      const path = importPathOf(entry.filename);
      if (!path || isMacMetadata(path)) continue;
      if (seen.has(path)) {
        duplicates++;
        continue;
      }
      seen.add(path);
      const name = path.slice(path.lastIndexOf('/') + 1);
      const file = new ArchiveEntryFile(name, entry.uncompressedSize ?? 0, entryTime(entry.lastModDate, archive.lastModified), {
        bytes: () => entry.getData(new Uint8ArrayWriter()),
        text: () => entry.getData(new TextWriter()),
      });
      picked.push({ file, path });
      added++;
    }
    logStep(SCOPE, `listed ${archive.name}`, { files: added });
  }

  if (picked.length === 0) {
    await close();
    throw new ExportArchiveError(files.length === 1 ? 'That archive is empty.' : 'Those archives are empty.');
  }
  if (duplicates > 0) logStep(SCOPE, `skipped ${duplicates} files listed in more than one part`);
  return { picked, parts: files.length, close };
}
