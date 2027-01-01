/**
 * Whether an OOXML package is a document or a template (issues #128, #235).
 *
 * A `.docx` and a `.dotx`, an `.xlsx` and an `.xltx`, a `.pptx` and a `.potx`
 * are each the same package with one difference: the content type
 * `[Content_Types].xml` declares for the main part. Every other part is
 * identical, which is why each editor's reader reads both without knowing
 * which it has, and why turning one into the other is a rewrite of one
 * attribute rather than a conversion through the editor's model.
 *
 * The attribute is not cosmetic. Word, Excel and PowerPoint check it against
 * the file's extension and refuse a template whose main part says "document"
 * (and the reverse) as a corrupt file, so a template that kept the document
 * content type would only be a template inside Neutrino.
 */

import type { OoxmlApp } from '@neutrino/api-core';
import { packNeutrinoModel, readNeutrinoModel } from '@/lib/ooxmlContainer';

export type PackageKind = 'document' | 'template';

const PREFIX = 'application/vnd.openxmlformats-officedocument';

/** The main part's content type, per app and kind. */
const MAIN_CONTENT_TYPE: Record<OoxmlApp, Record<PackageKind, string>> = {
  docs: {
    document: `${PREFIX}.wordprocessingml.document.main+xml`,
    template: `${PREFIX}.wordprocessingml.template.main+xml`,
  },
  sheets: {
    document: `${PREFIX}.spreadsheetml.sheet.main+xml`,
    template: `${PREFIX}.spreadsheetml.template.main+xml`,
  },
  slides: {
    document: `${PREFIX}.presentationml.presentation.main+xml`,
    template: `${PREFIX}.presentationml.template.main+xml`,
  },
};

// Matched by suffix so the rewrite does not depend on how the writer spelled
// the part name or ordered the attributes — Office, LibreOffice, `writePptx`
// and the `docx` package all differ.
const MAIN_CONTENT_TYPE_RE: Record<OoxmlApp, RegExp> = {
  docs: /application\/vnd\.openxmlformats-officedocument\.wordprocessingml\.(?:document|template)\.main\+xml/,
  sheets: /application\/vnd\.openxmlformats-officedocument\.spreadsheetml\.(?:sheet|template)\.main\+xml/,
  slides: /application\/vnd\.openxmlformats-officedocument\.presentationml\.(?:presentation|template)\.main\+xml/,
};

/** What `pkg` declares itself to be, or null if it has no `app` main part declared. */
export async function readPackageKind(pkg: Uint8Array, app: OoxmlApp): Promise<PackageKind | null> {
  const JSZip = (await import('jszip')).default;
  const zip = await JSZip.loadAsync(pkg);
  const xml = await zip.file('[Content_Types].xml')?.async('string');
  const match = xml?.match(MAIN_CONTENT_TYPE_RE[app])?.[0];
  if (!match) return null;
  return match === MAIN_CONTENT_TYPE[app].template ? 'template' : 'document';
}

/**
 * `pkg` declaring its main part as `kind`.
 *
 * Returns the input untouched when it already says so, which is the common
 * case on the autosave path — re-zipping a package costs a deflate of every
 * part for nothing. Throws `not-a-<app>` when the package has no main part of
 * that app's kind declared.
 */
export async function setPackageKind(
  pkg: Uint8Array,
  app: OoxmlApp,
  kind: PackageKind,
): Promise<Uint8Array> {
  const JSZip = (await import('jszip')).default;
  const zip = await JSZip.loadAsync(pkg);
  const entry = zip.file('[Content_Types].xml');
  const notOurs = new Error(`not-a-${app === 'docs' ? 'docx' : app === 'sheets' ? 'xlsx' : 'pptx'}`);
  if (!entry) throw notOurs;
  const xml = await entry.async('string');
  if (!MAIN_CONTENT_TYPE_RE[app].test(xml)) throw notOurs;
  const next = xml.replace(MAIN_CONTENT_TYPE_RE[app], MAIN_CONTENT_TYPE[app][kind]);
  if (next === xml) return pkg;
  zip.file('[Content_Types].xml', next);
  const out = await zip.generateAsync({ type: 'uint8array', compression: 'DEFLATE' });
  // The editor's model counts only while the rest of the package is as it was when the model was
  // written, and this has just changed the rest.
  const model = await readNeutrinoModel(pkg, app);
  return model === null ? out : packNeutrinoModel(out, app, model);
}
