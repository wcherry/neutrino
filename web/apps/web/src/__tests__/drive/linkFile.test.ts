/**
 * Reading bookmark files: macOS `.webloc`, in both the XML and the binary
 * property list forms Finder has written, and Windows `.url` Internet
 * Shortcuts. Any address that would run code if opened is refused.
 */

import { describe, it, expect } from 'vitest';
import { isLinkFile, parseLinkFile, safeLinkUrl, linkFileTitle, MAX_LINK_FILE_BYTES } from '@/lib/linkFile';

const enc = (s: string) => new TextEncoder().encode(s);

function xmlWebloc(url: string, extra = ''): Uint8Array {
  return enc(`<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
    ${extra}
    <key>URL</key>
    <string>${url}</string>
</dict>
</plist>`);
}

/** A binary plist `{ URL: url }`, with the value as ASCII or UTF-16. */
function binaryWebloc(url: string, utf16 = false): Uint8Array {
  const out: number[] = [...enc('bplist00')];
  const offsets: number[] = [];
  offsets.push(out.length);
  out.push(0xd1, 0x01, 0x02); // dict, one pair: key ref 1, value ref 2
  offsets.push(out.length);
  out.push(0x53, ...enc('URL'));
  offsets.push(out.length);
  // The count as an int object: one byte, or two for a long address.
  if (url.length < 256) out.push(utf16 ? 0x6f : 0x5f, 0x10, url.length);
  else out.push(utf16 ? 0x6f : 0x5f, 0x11, url.length >> 8, url.length & 0xff);
  for (const ch of url) {
    const code = ch.charCodeAt(0);
    if (utf16) out.push(code >> 8, code & 0xff);
    else out.push(code);
  }
  const tableOffset = out.length;
  out.push(...offsets);
  const be8 = (n: number) => [0, 0, 0, 0, 0, (n >> 16) & 0xff, (n >> 8) & 0xff, n & 0xff];
  out.push(0, 0, 0, 0, 0, 0, 1, 1, ...be8(3), ...be8(0), ...be8(tableOffset));
  return new Uint8Array(out);
}

const SHARE = 'https://chatgpt.com/share/6b199f94-5284-83e8-8cdf-91bb5e4af3d9';

describe('parseLinkFile: webloc', () => {
  it('reads the URL from an XML webloc', () => {
    expect(parseLinkFile(xmlWebloc(SHARE))).toBe(SHARE);
  });

  it('finds URL among other keys', () => {
    expect(parseLinkFile(xmlWebloc(SHARE, '<key>Title</key><string>x</string>'))).toBe(SHARE);
  });

  it('decodes entities in the address', () => {
    expect(parseLinkFile(xmlWebloc('https://example.com/?a=1&amp;b=2'))).toBe('https://example.com/?a=1&b=2');
  });

  it('reads a binary webloc, ASCII and UTF-16', () => {
    expect(parseLinkFile(binaryWebloc(SHARE))).toBe(SHARE);
    expect(parseLinkFile(binaryWebloc(SHARE, true))).toBe(SHARE);
  });

  it('reads a long address without blowing the stack', () => {
    const long = `https://example.com/${'a'.repeat(40_000)}`;
    expect(parseLinkFile(binaryWebloc(long))).toBe(long);
  });

  it('refuses addresses that would run code', () => {
    expect(parseLinkFile(xmlWebloc('javascript:alert(1)'))).toBeNull();
    expect(parseLinkFile(xmlWebloc('data:text/html,hi'))).toBeNull();
    expect(parseLinkFile(binaryWebloc('javascript:alert(1)'))).toBeNull();
  });

  it('is null for anything that is not a webloc', () => {
    expect(parseLinkFile(enc('hello'))).toBeNull();
    expect(parseLinkFile(enc('<plist><dict><key>Other</key><string>x</string></dict></plist>'))).toBeNull();
    expect(parseLinkFile(enc('bplist00'))).toBeNull();
    // A truncated binary plist: its trailer points past the end.
    expect(parseLinkFile(binaryWebloc(SHARE).subarray(0, 50))).toBeNull();
  });
});

describe('parseLinkFile: Windows .url', () => {
  const shortcut = (body: string) => enc(body.replace(/\n/g, '\r\n'));

  it('reads URL from the InternetShortcut section', () => {
    expect(parseLinkFile(shortcut(`[InternetShortcut]\nURL=${SHARE}\n`))).toBe(SHARE);
  });

  it('ignores other sections, case and a byte-order mark', () => {
    const body = `\uFEFF[DEFAULT]\nBASEURL=https://wrong.example/\n[internetshortcut]\nIconIndex=0\nurl = ${SHARE}\n`;
    expect(parseLinkFile(shortcut(body))).toBe(SHARE);
  });

  it('is null without the section, or with an unsafe address', () => {
    expect(parseLinkFile(shortcut(`URL=${SHARE}\n`))).toBeNull();
    expect(parseLinkFile(shortcut('[InternetShortcut]\nURL=javascript:alert(1)\n'))).toBeNull();
    expect(parseLinkFile(shortcut('[InternetShortcut]\nURL=file:///C:/Windows\n'))).toBeNull();
  });
});

describe('link file helpers', () => {
  it('knows a bookmark by name or type', () => {
    expect(isLinkFile({ name: 'Chat.webloc', mimeType: 'application/octet-stream' })).toBe(true);
    expect(isLinkFile({ name: 'CHAT.WEBLOC', mimeType: '' })).toBe(true);
    expect(isLinkFile({ name: 'chat', mimeType: 'application/x-webloc' })).toBe(true);
    expect(isLinkFile({ name: 'Site.url', mimeType: '' })).toBe(true);
    expect(isLinkFile({ name: 'site', mimeType: 'application/internet-shortcut' })).toBe(true);
    expect(isLinkFile({ name: 'chat.xml', mimeType: 'application/xml' })).toBe(false);
    expect(isLinkFile({ name: 'url.txt', mimeType: 'text/plain' })).toBe(false);
  });

  it('is not a bookmark, or read as one, over the size cap', () => {
    expect(isLinkFile({ name: 'movie.url', mimeType: '', sizeBytes: 2_000_000_000 })).toBe(false);
    expect(isLinkFile({ name: 'site.url', mimeType: '', sizeBytes: 120 })).toBe(true);
    const padded = enc(`[InternetShortcut]\nURL=${SHARE}\n${' '.repeat(MAX_LINK_FILE_BYTES)}`);
    expect(parseLinkFile(padded)).toBeNull();
  });

  it('allows only http, https and mailto', () => {
    expect(safeLinkUrl(' https://example.com ')).toBe('https://example.com/');
    expect(safeLinkUrl('mailto:a@example.com')).toBe('mailto:a@example.com');
    expect(safeLinkUrl('file:///etc/passwd')).toBeNull();
    expect(safeLinkUrl('not a url')).toBeNull();
  });

  it('titles a card without the extension', () => {
    expect(linkFileTitle('ChatGPT share.webloc')).toBe('ChatGPT share');
    expect(linkFileTitle('Site.URL')).toBe('Site');
    expect(linkFileTitle('.webloc')).toBe('.webloc');
  });
});
