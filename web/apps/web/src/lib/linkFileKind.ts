/**
 * Whether a file is a bookmark (`.webloc`, `.url`), apart from the parser in
 * `linkFile.ts` so a page can decide without loading it: the signed-out
 * `/share` page has a tight script budget.
 */

/** Types browsers and servers have been seen to give bookmark files. */
const LINK_FILE_MIMES = new Set([
  'application/x-webloc',
  'application/internet-shortcut',
  'application/x-url',
  'application/x-mswinurl',
]);

/**
 * The largest file read as a bookmark. A real one is a few hundred bytes; the
 * cap is what keeps a large file someone named `.url` from being downloaded in
 * full just to look for an address.
 */
export const MAX_LINK_FILE_BYTES = 64 * 1024;

/**
 * Whether a file is a bookmark. The name decides: browsers rarely know the
 * type, and upload both as `application/octet-stream` or nothing. A file over
 * `MAX_LINK_FILE_BYTES` is not one, whatever it is called.
 */
export function isLinkFile(file: { name: string; mimeType: string; sizeBytes?: number }): boolean {
  if (file.sizeBytes !== undefined && file.sizeBytes > MAX_LINK_FILE_BYTES) return false;
  return LINK_FILE_MIMES.has(file.mimeType.toLowerCase()) || /\.(webloc|url)$/i.test(file.name);
}
