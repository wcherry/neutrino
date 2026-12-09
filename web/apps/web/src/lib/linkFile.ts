/**
 * Bookmark files: a link saved as a file. Two kinds are read here.
 *
 * - macOS `.webloc`, written by Finder and Safari when a link is dragged to the
 *   desktop: a property list holding one dictionary whose `URL` key is the
 *   address. Finder writes it as XML today; older versions (and some apps
 *   still) write the same dictionary as a binary plist, so both are read.
 * - Windows `.url` (an "Internet Shortcut"): an INI file whose
 *   `[InternetShortcut]` section has a `URL=` line.
 *
 * A bookmark opens the address in a new window rather than showing the file,
 * and previews as a link card. Only `http`, `https` and `mailto` addresses are
 * ever returned: a bookmark is a file someone else may have shared, and a
 * `javascript:` or `data:` URL opened from it would run with this app's origin.
 */

import { MAX_LINK_FILE_BYTES } from './linkFileKind';

export { isLinkFile, MAX_LINK_FILE_BYTES } from './linkFileKind';

const SAFE_PROTOCOLS = new Set(['http:', 'https:', 'mailto:']);

/** The address, normalised, when it is one a link may safely open; otherwise null. */
export function safeLinkUrl(raw: string): string | null {
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    return null;
  }
  return SAFE_PROTOCOLS.has(url.protocol) ? url.href : null;
}

/**
 * The address a bookmark file points to, or null when the bytes are not a
 * bookmark with a usable address. An address with an unsafe scheme is null too.
 * The format is read from the bytes, not the name.
 */
export function parseLinkFile(bytes: Uint8Array): string | null {
  if (bytes.length > MAX_LINK_FILE_BYTES) return null;
  let raw: string | null;
  if (startsWith(bytes, 'bplist00')) {
    raw = readBinaryPlistUrl(bytes);
  } else {
    const text = new TextDecoder().decode(bytes).replace(/^\uFEFF/, '');
    raw = text.trimStart().startsWith('<') ? readXmlPlistUrl(text) : readInternetShortcutUrl(text);
  }
  return raw === null ? null : safeLinkUrl(raw);
}

/** The file name without its `.webloc` or `.url`, for a link card's title. */
export function linkFileTitle(name: string): string {
  return name.replace(/\.(webloc|url)$/i, '') || name;
}

/**
 * Opens a bookmark's address in a new window. Must be called from the click
 * itself.
 *
 * The address is inside the file, and the file may be end-to-end encrypted,
 * so it can't be known until the bytes are read. A window opened after that
 * wait is no longer a response to the click, and Safari (and Chrome, past a
 * few seconds) blocks it as a pop-up. So the window is opened empty now and
 * sent to the address once it is known.
 *
 * `onBlocked` gets the address when the browser refused the window anyway, so
 * the caller can offer it as a link to click. `onUnreadable` is called with no
 * argument when the file holds no address Neutrino will open, and with the
 * error when it couldn't be read at all.
 */
export function openLinkFileInNewWindow(
  read: () => Promise<Uint8Array | null>,
  handlers: { onBlocked: (url: string) => void; onUnreadable: (err?: unknown) => void },
): void {
  // Not `noopener`: that makes `open` return null, and the window is needed to
  // send it on. The opener is cut below, before the address loads.
  const win = window.open('', '_blank');
  read()
    .then((bytes) => {
      const url = bytes ? parseLinkFile(bytes) : null;
      if (!url) {
        win?.close();
        handlers.onUnreadable();
      } else if (url.startsWith('mailto:')) {
        // Handed to the mail app, which loads nothing in a window: the empty
        // one would be left behind. From this page it starts the mail app
        // without leaving the page.
        win?.close();
        window.location.href = url;
      } else if (!win || win.closed) {
        handlers.onBlocked(url);
      } else {
        win.opener = null;
        win.location.replace(url);
      }
    })
    // Also what the step above throws: an empty window is never left open.
    .catch((err: unknown) => {
      win?.close();
      handlers.onUnreadable(err ?? new Error('Could not read the file.'));
    });
}

function startsWith(bytes: Uint8Array, ascii: string): boolean {
  if (bytes.length < ascii.length) return false;
  for (let i = 0; i < ascii.length; i++) if (bytes[i] !== ascii.charCodeAt(i)) return false;
  return true;
}

// ── XML ────────────────────────────────────────────────────────────────────

function readXmlPlistUrl(text: string): string | null {
  let doc: Document;
  try {
    doc = new DOMParser().parseFromString(text, 'application/xml');
  } catch {
    return null;
  }
  if (doc.getElementsByTagName('parsererror').length > 0) return null;
  const dict = doc.querySelector('plist > dict');
  if (!dict) return null;
  // A plist dictionary is alternating <key> and value elements.
  const children = Array.from(dict.children);
  for (let i = 0; i < children.length - 1; i++) {
    const key = children[i];
    const value = children[i + 1];
    if (key.tagName === 'key' && key.textContent === 'URL' && value.tagName === 'string') {
      return value.textContent ?? '';
    }
  }
  return null;
}

// ── Windows Internet Shortcut ──────────────────────────────────────────────

/** The `URL=` line of the `[InternetShortcut]` section. Section and key names are not case-sensitive. */
function readInternetShortcutUrl(text: string): string | null {
  let inSection = false;
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line.startsWith('[')) {
      inSection = /^\[internetshortcut\]$/i.test(line);
      continue;
    }
    if (!inSection) continue;
    const eq = line.indexOf('=');
    if (eq > 0 && line.slice(0, eq).trim().toLowerCase() === 'url') return line.slice(eq + 1).trim();
  }
  return null;
}

// ── Binary ─────────────────────────────────────────────────────────────────

/**
 * Just enough of Apple's binary property list format to read a dictionary of
 * strings: the trailer, the offset table, and the dict, ASCII-string and
 * UTF-16-string objects. Anything else, or any offset out of range, is null.
 */
function readBinaryPlistUrl(bytes: Uint8Array): string | null {
  const len = bytes.length;
  if (len < 8 + 32) return null;
  const trailer = len - 32;
  const offsetSize = bytes[trailer + 6];
  const refSize = bytes[trailer + 7];
  const numObjects = readUInt(bytes, trailer + 8, 8);
  const topObject = readUInt(bytes, trailer + 16, 8);
  const tableOffset = readUInt(bytes, trailer + 24, 8);
  if (
    offsetSize < 1 || offsetSize > 8 || refSize < 1 || refSize > 8 ||
    numObjects === null || topObject === null || tableOffset === null ||
    topObject >= numObjects || tableOffset + numObjects * offsetSize > trailer
  ) {
    return null;
  }

  const objectOffset = (ref: number): number | null => {
    if (ref >= numObjects) return null;
    const offset = readUInt(bytes, tableOffset + ref * offsetSize, offsetSize);
    return offset !== null && offset >= 8 && offset < tableOffset ? offset : null;
  };

  /** An object's count, and where its contents start. */
  const header = (at: number): { count: number; start: number } | null => {
    const info = bytes[at] & 0x0f;
    if (info !== 0x0f) return { count: info, start: at + 1 };
    // The count is an int object of its own: 0x1n, then 2^n bytes.
    const marker = bytes[at + 1];
    if (marker === undefined || marker >> 4 !== 0x1) return null;
    const size = 1 << (marker & 0x0f);
    const count = readUInt(bytes, at + 2, size);
    return count === null ? null : { count, start: at + 2 + size };
  };

  const readString = (ref: number): string | null => {
    const at = objectOffset(ref);
    if (at === null) return null;
    const type = bytes[at] >> 4;
    const h = header(at);
    if (!h) return null;
    if (type === 0x5) {
      if (h.start + h.count > tableOffset) return null;
      return new TextDecoder('latin1').decode(bytes.subarray(h.start, h.start + h.count));
    }
    if (type === 0x6) {
      if (h.start + h.count * 2 > tableOffset) return null;
      let out = '';
      for (let i = 0; i < h.count; i++) out += String.fromCharCode((bytes[h.start + 2 * i] << 8) | bytes[h.start + 2 * i + 1]);
      return out;
    }
    return null;
  };

  const top = objectOffset(topObject);
  if (top === null || bytes[top] >> 4 !== 0xd) return null;
  const dict = header(top);
  if (!dict || dict.start + dict.count * 2 * refSize > tableOffset) return null;
  for (let i = 0; i < dict.count; i++) {
    const keyRef = readUInt(bytes, dict.start + i * refSize, refSize);
    if (keyRef === null || readString(keyRef) !== 'URL') continue;
    const valueRef = readUInt(bytes, dict.start + (dict.count + i) * refSize, refSize);
    return valueRef === null ? null : readString(valueRef);
  }
  return null;
}

/** A big-endian unsigned integer, or null past the end or beyond safe integers. */
function readUInt(bytes: Uint8Array, at: number, size: number): number | null {
  if (at < 0 || at + size > bytes.length) return null;
  let value = 0;
  for (let i = 0; i < size; i++) value = value * 256 + bytes[at + i];
  return Number.isSafeInteger(value) ? value : null;
}
