/**
 * A bookmark (`.webloc`, `.url`) in Drive: clicking it opens the address in a
 * new window, and its preview is a card with the address and an "Open link"
 * button, not the file's XML or INI.
 */

import { describe, it, expect, vi, beforeEach, afterEach, type MockInstance } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import React from 'react';

const fetchPreviewBlob = vi.fn();
const downloadAndDecryptFile = vi.fn();

vi.mock('@/lib/api', () => ({
  storageApi: {
    fetchPreviewBlob: (...a: unknown[]) => fetchPreviewBlob(...a),
    fetchPreviewBlobUrl: vi.fn(),
    fetchPreviewText: vi.fn(),
    downloadFile: vi.fn(),
  },
  authApi: { getProfile: vi.fn(async () => ({ id: 'user-1' })) },
  downloadAndDecryptFile: (...a: unknown[]) => downloadAndDecryptFile(...a),
}));

const getFileKey = vi.fn();
// `openLinkFile` imports from the packages, `PreviewModal` from `@/lib/api`: both reach the same fakes.
vi.mock('@neutrino/api-drive', () => ({
  storageApi: { fetchPreviewBlob: (...a: unknown[]) => fetchPreviewBlob(...a) },
  downloadAndDecryptFile: (...a: unknown[]) => downloadAndDecryptFile(...a),
  encryptionApi: { getFileKey: (...a: unknown[]) => getFileKey(...a) },
}));

vi.mock('@neutrino/auth', () => ({
  useUser: () => ({ id: 'user-1' }),
  authApi: { getProfile: vi.fn(async () => ({ id: 'user-1' })) },
}));
const loadKeyPair = vi.fn((): unknown => ({ publicKey: 'pk', privateKey: 'sk' }));
vi.mock('@neutrino/e2e-crypto', () => ({
  initSodium: vi.fn(async () => {}),
  loadKeyPair: () => loadKeyPair(),
}));
vi.mock('@neutrino/ui', () => ({
  Text: ({ children }: { children?: React.ReactNode }) => <span>{children}</span>,
  Spinner: () => <div data-testid="spinner" />,
}));
vi.mock('@/lib/livePhotos/resolvePreviewClip', () => ({ resolvePreviewClip: vi.fn(async () => null) }));
vi.mock('../../app/(apps)/drive/PreviewModal.module.css', () => ({
  default: new Proxy({}, { get: (_t, k) => String(k) }),
}));

import { PreviewModal } from '../../app/(apps)/drive/PreviewModal';
import { openLinkFileInNewWindow } from '@/lib/linkFile';
import { readTeamFileBytes } from '../../app/(apps)/drive/openLinkFile';
import type { FileItem } from '@/lib/api';

const URL_ = 'https://chatgpt.com/share/6b199f94-5284-83e8-8cdf-91bb5e4af3d9';
const xml = (url: string) =>
  `<?xml version="1.0" encoding="UTF-8"?><plist version="1.0"><dict><key>URL</key><string>${url}</string></dict></plist>`;

function file(over: Partial<FileItem> = {}): FileItem {
  return { id: 'f1', name: 'Chat.webloc', mimeType: 'application/octet-stream', ...over } as FileItem;
}

beforeEach(() => {
  fetchPreviewBlob.mockReset();
  downloadAndDecryptFile.mockReset();
  getFileKey.mockReset();
  loadKeyPair.mockReturnValue({ publicKey: 'pk', privateKey: 'sk' });
});

describe('bookmark preview', () => {
  it('shows a link card with the address and an Open link button', async () => {
    fetchPreviewBlob.mockResolvedValue(new Blob([xml(URL_)]));
    render(<PreviewModal file={file()} onClose={() => {}} />);
    const open = await screen.findByRole('link', { name: /open link/i });
    expect(open.getAttribute('href')).toBe(URL_);
    expect(open.getAttribute('target')).toBe('_blank');
    expect(open.getAttribute('rel')).toContain('noopener');
    expect(screen.getByText('Chat')).toBeTruthy();
    expect(screen.getByText('chatgpt.com')).toBeTruthy();
  });

  it('previews a Windows .url the same way', async () => {
    fetchPreviewBlob.mockResolvedValue(new Blob([`[InternetShortcut]\r\nURL=${URL_}\r\n`]));
    render(<PreviewModal file={file({ name: 'Chat.url' })} onClose={() => {}} />);
    const open = await screen.findByRole('link', { name: /open link/i });
    expect(open.getAttribute('href')).toBe(URL_);
    expect(screen.getByText('Chat')).toBeTruthy();
  });

  it('decrypts an encrypted webloc', async () => {
    downloadAndDecryptFile.mockResolvedValue(new TextEncoder().encode(xml(URL_)));
    render(<PreviewModal file={file({ encryptedMetadata: 'x' } as Partial<FileItem>)} onClose={() => {}} />);
    await screen.findByRole('link', { name: /open link/i });
    expect(downloadAndDecryptFile).toHaveBeenCalledWith('f1', 'user-1');
    expect(fetchPreviewBlob).not.toHaveBeenCalled();
  });

  it('says so when the bookmark holds an address it will not open', async () => {
    fetchPreviewBlob.mockResolvedValue(new Blob([xml('javascript:alert(1)')]));
    render(<PreviewModal file={file()} onClose={() => {}} />);
    await screen.findByText(/no link Neutrino can open/i);
    expect(screen.queryByRole('link')).toBeNull();
  });
});

describe('openLinkFileInNewWindow', () => {
  let win: { opener: unknown; closed: boolean; close: ReturnType<typeof vi.fn>; location: { replace: ReturnType<typeof vi.fn> } };
  let openSpy: MockInstance<typeof window.open>;
  const bytes = (s: string) => async () => new TextEncoder().encode(s);
  const handlers = () => ({ onBlocked: vi.fn(), onUnreadable: vi.fn() });

  beforeEach(() => {
    win = { opener: window, closed: false, close: vi.fn(), location: { replace: vi.fn() } };
    openSpy = vi.spyOn(window, 'open').mockReturnValue(win as unknown as Window);
  });
  afterEach(() => openSpy.mockRestore());

  it('opens the window during the click and sends it to the address', async () => {
    const h = handlers();
    openLinkFileInNewWindow(bytes(xml(URL_)), h);
    // Synchronously, before any download: a later open is a blocked pop-up.
    expect(openSpy).toHaveBeenCalledWith('', '_blank');
    await waitFor(() => expect(win.location.replace).toHaveBeenCalledWith(URL_));
    expect(win.opener).toBeNull();
    expect(h.onBlocked).not.toHaveBeenCalled();
    expect(h.onUnreadable).not.toHaveBeenCalled();
  });

  it('closes the window when there is no safe address', async () => {
    const h = handlers();
    openLinkFileInNewWindow(bytes(xml('javascript:alert(1)')), h);
    await waitFor(() => expect(h.onUnreadable).toHaveBeenCalled());
    expect(win.close).toHaveBeenCalled();
    expect(win.location.replace).not.toHaveBeenCalled();
  });

  it('closes the window when the file has no bytes or the read fails', async () => {
    const h = handlers();
    openLinkFileInNewWindow(async () => null, h);
    await waitFor(() => expect(h.onUnreadable).toHaveBeenCalledTimes(1));
    openLinkFileInNewWindow(async () => Promise.reject(new Error('offline')), h);
    await waitFor(() => expect(h.onUnreadable).toHaveBeenCalledTimes(2));
    expect(win.close).toHaveBeenCalledTimes(2);
  });

  it('closes the window and reports the error when sending it on throws', async () => {
    win.location.replace.mockImplementation(() => {
      throw new Error('navigation refused');
    });
    const h = handlers();
    openLinkFileInNewWindow(bytes(xml(URL_)), h);
    await waitFor(() => expect(h.onUnreadable).toHaveBeenCalledWith(expect.any(Error)));
    expect(win.close).toHaveBeenCalled();
  });

  it('hands a mailto address to the mail app and leaves no empty window', async () => {
    const h = handlers();
    openLinkFileInNewWindow(bytes('[InternetShortcut]\nURL=mailto:a@example.com\n'), h);
    await waitFor(() => expect(win.close).toHaveBeenCalled());
    expect(win.location.replace).not.toHaveBeenCalled();
    expect(h.onUnreadable).not.toHaveBeenCalled();
  });

  it('tells a failed read apart from a file with no address', async () => {
    const h = handlers();
    openLinkFileInNewWindow(bytes('hello'), h);
    await waitFor(() => expect(h.onUnreadable).toHaveBeenCalledWith());
    openLinkFileInNewWindow(async () => Promise.reject(new Error('offline')), h);
    await waitFor(() => expect(h.onUnreadable).toHaveBeenLastCalledWith(new Error('offline')));
  });

  it('hands over the address when the pop-up was blocked', async () => {
    openSpy.mockReturnValue(null);
    const h = handlers();
    openLinkFileInNewWindow(bytes(`[InternetShortcut]\nURL=${URL_}\n`), h);
    await waitFor(() => expect(h.onBlocked).toHaveBeenCalledWith(URL_));
  });
});

describe('readTeamFileBytes', () => {
  it('reads a plain team file on a device with no keypair', async () => {
    loadKeyPair.mockReturnValue(null);
    getFileKey.mockResolvedValue(null);
    fetchPreviewBlob.mockResolvedValue(new Blob(['plain']));
    expect(new TextDecoder().decode(await readTeamFileBytes('f1', 'user-1'))).toBe('plain');
    expect(downloadAndDecryptFile).not.toHaveBeenCalled();
  });

  it('decrypts a team file that has a key', async () => {
    getFileKey.mockResolvedValue({ encryptedDek: 'x' });
    downloadAndDecryptFile.mockResolvedValue(new TextEncoder().encode('secret'));
    expect(new TextDecoder().decode(await readTeamFileBytes('f1', 'user-1'))).toBe('secret');
    expect(fetchPreviewBlob).not.toHaveBeenCalled();
  });
});
