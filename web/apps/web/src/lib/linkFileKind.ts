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
 * Whether a file is a bookmark. The name decides: browsers rarely know the
 * type, and upload both as `application/octet-stream` or nothing.
 */
export function isLinkFile(file: { name: string; mimeType: string }): boolean {
  return LINK_FILE_MIMES.has(file.mimeType.toLowerCase()) || /\.(webloc|url)$/i.test(file.name);
}
