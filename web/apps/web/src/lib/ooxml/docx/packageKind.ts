/**
 * Whether a WordprocessingML package is a document or a template (issue #128).
 *
 * The rewrite itself is format-generic and lives in `../packageKind.ts`, which
 * Sheets and Slides use too (issue #235); these are its WordprocessingML
 * spellings, kept for the Docs code and tests that already call them.
 */

import { readPackageKind, setPackageKind, type PackageKind } from '../packageKind';

export type DocxPackageKind = PackageKind;

/** What `pkg` declares itself to be, or null if it has no main part declared. */
export function readDocxPackageKind(pkg: Uint8Array): Promise<DocxPackageKind | null> {
  return readPackageKind(pkg, 'docs');
}

/** `pkg` declaring its main part as `kind`; the input itself when it already does. */
export function setDocxPackageKind(pkg: Uint8Array, kind: DocxPackageKind): Promise<Uint8Array> {
  return setPackageKind(pkg, 'docs', kind);
}
