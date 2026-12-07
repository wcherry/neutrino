/**
 * A file inside another cloud's .zip download, standing in for a `File` until
 * its upload reads it (#145). Kept apart from `archive.ts` so that the scan
 * and the runner can handle one without loading zip.js.
 */

export interface ArchiveEntryReader {
  bytes(): Promise<Uint8Array>;
  text(): Promise<string>;
}

/**
 * Answers what a scan asks (name, size, date) from the zip's central
 * directory, and inflates the entry only when `blob()` or `text()` is called.
 */
export class ArchiveEntryFile {
  /** Unknown until read; the scan takes the type from the extension, as it does for a bare file. */
  readonly type = '';

  constructor(
    readonly name: string,
    readonly size: number,
    readonly lastModified: number,
    private readonly reader: ArchiveEntryReader,
  ) {}

  /**
   * The inflated bytes, as a `Blob` of this page's own realm, so the `File`
   * the upload wraps it in always accepts it. zip.js's own `BlobWriter`
   * assembles its `Blob` in memory as well, so this costs the same.
   */
  async blob(): Promise<Blob> {
    const bytes = await this.reader.bytes();
    return new Blob([bytes as Uint8Array<ArrayBuffer>]);
  }

  text(): Promise<string> {
    return this.reader.text();
  }
}

/** What a picked file can be: a file from this computer, or an entry in an export. */
export type ImportableFile = File | ArchiveEntryFile;

/** The bytes of a picked file, inflating an archive entry. */
export function blobOf(file: ImportableFile): Promise<Blob> {
  return file instanceof ArchiveEntryFile ? file.blob() : Promise.resolve(file);
}
