/**
 * A bookmark (`.webloc`, `.url`) in a folder link: the preview shows the
 * address it opens, decrypted with the link key like any other file, not its
 * XML or INI.
 */

import React from 'react';
import { describe, it, expect } from 'vitest';
import { render, screen } from '@testing-library/react';
import type { FileItem } from '@neutrino/api-drive';
import { LinkFilePreview, previewKind } from '@/app/(public)/share/LinkFilePreview';

const URL_ = 'https://chatgpt.com/share/6b199f94-5284-83e8-8cdf-91bb5e4af3d9';
const webloc = `<?xml version="1.0"?><plist version="1.0"><dict><key>URL</key><string>${URL_}</string></dict></plist>`;

function file(name: string): FileItem {
  return { id: name, name, mimeType: 'application/xml' } as FileItem;
}

function renderPreview(f: FileItem, text: string) {
  render(
    <LinkFilePreview
      files={[f]}
      index={0}
      onIndexChange={() => {}}
      onClose={() => {}}
      read={async () => new TextEncoder().encode(text)}
      onDownload={() => {}}
    />,
  );
}

describe('folder-link bookmark preview', () => {
  it('treats bookmarks as links, ahead of text', () => {
    expect(previewKind(file('Chat.webloc'))).toBe('link');
    expect(previewKind({ name: 'Site.url', mimeType: '' })).toBe('link');
  });

  it('shows the address and an Open link button', async () => {
    renderPreview(file('Chat.webloc'), webloc);
    const open = await screen.findByRole('link', { name: /open link/i });
    expect(open.getAttribute('href')).toBe(URL_);
    expect(open.getAttribute('rel')).toContain('noopener');
  });

  it('says so when the bookmark holds no address it will open', async () => {
    renderPreview(file('Bad.url'), '[InternetShortcut]\nURL=javascript:alert(1)\n');
    expect(await screen.findByText(/no link Neutrino can open/i)).toBeTruthy();
    expect(screen.queryByRole('link', { name: /open link/i })).toBeNull();
  });
});
