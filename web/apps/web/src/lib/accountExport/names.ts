/** File names and paths for an account export: what a disk will take, and no two alike. */

import { isOoxmlTemplateMime, ooxmlAppForMime, withOoxmlExtension } from '@neutrino/api-core';

const WINDOWS_DEVICE = /^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i;
/** Endings a browser refuses to write, because the system acts on them. */
const REFUSED_ENDING = /\.(lnk|local|scf|url)$/i;
const MAX_BYTES = 200;

const byteLength = (s: string) => new TextEncoder().encode(s).length;

function splitExtension(name: string): [string, string] {
  const dot = name.lastIndexOf('.');
  // Not an extension: a leading dot, or a sentence with a full stop in it.
  return dot > 0 && /^\.[A-Za-z0-9]{1,10}$/.test(name.slice(dot)) ? [name.slice(0, dot), name.slice(dot)] : [name, ''];
}

/** `name` as Windows, macOS and Linux will all store it. */
export function safeName(name: string): string {
  let out = name.normalize('NFC')
    // eslint-disable-next-line no-control-regex
    .replace(/[<>:"/\\|?*\u0000-\u001f\u007f]/g, '_')
    .trim()
    .replace(/[. ]+$/, '');
  if (!out) out = 'Untitled';
  if (WINDOWS_DEVICE.test(out)) out = `_${out}`;
  if (REFUSED_ENDING.test(out)) out = `${out}_`;
  if (byteLength(out) > MAX_BYTES) {
    const [stem, ext] = splitExtension(out);
    const letters = [...stem];
    while (letters.length && byteLength(letters.join('')) + ext.length > MAX_BYTES) letters.pop();
    out = letters.join('').trimEnd() + ext;
  }
  return out;
}

const EXTENSION: Record<string, string> = {
  'image/svg+xml': 'svg', 'image/jpeg': 'jpg', 'image/png': 'png', 'image/heic': 'heic', 'image/gif': 'gif',
  'image/webp': 'webp', 'video/mp4': 'mp4', 'video/quicktime': 'mov', 'application/pdf': 'pdf', 'text/plain': 'txt',
};

export const LIST_MIME = 'application/x-neutrino-list';
export const DIAGRAM_MIME = 'application/x-neutrino-diagram';
export const DRAWING_MIME = 'application/x-neutrino-drawing';

/** The name a file is exported under, with the extension that lets other apps open it. */
export function exportName(name: string, mimeType: string): string {
  const safe = safeName(name);
  const office = ooxmlAppForMime(mimeType);
  if (office) return withOoxmlExtension(safe, office, { template: isOoxmlTemplateMime(mimeType) });
  const own = mimeType === LIST_MIME ? 'md' : mimeType === DIAGRAM_MIME ? 'svg' : mimeType === DRAWING_MIME ? 'ora' : null;
  if (own) return safe.toLowerCase().endsWith(`.${own}`) ? safe : `${safe}.${own}`;
  if (mimeType === 'text/markdown') return /\.(md|markdown)$/i.test(safe) ? safe : `${safe}.md`;
  const extension = EXTENSION[mimeType];
  return extension && !splitExtension(safe)[1] ? `${safe}.${extension}` : safe;
}

/** Hands out paths so that no two are the same on a disk that ignores case, as most do. */
export class Paths {
  private readonly taken = new Set<string>();

  constructor(taken: Iterable<string> = []) {
    for (const path of taken) this.taken.add(path.toLowerCase());
  }

  unique(folder: string, name: string): string {
    const [stem, ext] = splitExtension(name);
    const at = (n: string) => (folder ? `${folder}/${n}` : n);
    let path = at(name);
    for (let n = 2; this.taken.has(path.toLowerCase()); n++) path = at(`${stem} (${n})${ext}`);
    this.taken.add(path.toLowerCase());
    return path;
  }
}

/** How a file at `from` links to the one at `to`. */
export function relativeLink(from: string, to: string): string {
  const a = from.split('/').slice(0, -1);
  const b = to.split('/');
  let same = 0;
  while (same < a.length && same < b.length - 1 && a[same] === b[same]) same++;
  return [...a.slice(same).map(() => '..'), ...b.slice(same).map((s) => encodeURIComponent(s).replace(/[()]/g, (c) => (c === '(' ? '%28' : '%29')))].join('/');
}

export function csv(rows: readonly (readonly (string | number | null | undefined)[])[]): string {
  const cell = (v: string | number | null | undefined) => {
    const s = String(v ?? '');
    return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  // The mark is what makes Excel read the file as UTF-8.
  return `\ufeff${rows.map((r) => r.map(cell).join(',')).join('\r\n')}\r\n`;
}
