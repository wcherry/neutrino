/**
 * The note editor with front matter (issue #257), end to end through a save:
 * the block survives a body edit byte for byte, a front-matter `title:` is what
 * the title field shows and edits (the file is not renamed), aliases go to the
 * server with the links, and the tags become Drive tags.
 *
 * The harness is NoteEditorLiveSync's, with the real Markdown layer in place of
 * its JSON stand-in — front matter is a property of the stored Markdown.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor, fireEvent, act } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import React from 'react';

const NOTE_ID = 'note-1';

vi.mock('next/navigation', () => ({
  useSearchParams: () => ({ get: (k: string) => (k === 'id' ? NOTE_ID : null) }),
  useRouter: () => ({ push: vi.fn(), back: vi.fn(), replace: vi.fn() }),
}));

const getFileInfo = vi.fn();
const updateFile = vi.fn();
const driveReadContent = vi.fn();
const autosave = vi.fn();
const tagsApi = vi.hoisted(() => ({
  list: vi.fn(), forFile: vi.fn(), create: vi.fn(), addToFile: vi.fn(), removeFromFile: vi.fn(),
}));

vi.mock('@neutrino/api-drive', () => ({
  filesystemApi: { updateFile: (...a: unknown[]) => updateFile(...a) },
  storageApi: { getFileInfo: (...a: unknown[]) => getFileInfo(...a), downloadFile: vi.fn(), listFiles: vi.fn() },
  driveReadContent: (...a: unknown[]) => driveReadContent(...a),
  encryptionApi: { getFileKey: vi.fn(() => Promise.resolve(null)) },
  driveAutosaveEncryptedContent: (...a: unknown[]) => autosave(...a),
  mintFileKey: vi.fn(),
  canEncryptFor: vi.fn(() => Promise.resolve(true)),
  isMissingEncryptionKey: () => false,
  tagsApi,
}));

vi.mock('@/lib/noteFiles', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/noteFiles')>()),
  listAllNotes: vi.fn(() => Promise.resolve([{ id: 'other', title: 'Other note' }])),
}));

const updateLinks = vi.fn();
vi.mock('@neutrino/api-links', () => ({
  linksApi: {
    listAliases: vi.fn(() => Promise.resolve({ aliases: [{ fileId: 'other', alias: 'Elsewhere' }] })),
    getBacklinks: vi.fn(() => Promise.resolve({ backlinks: [] })),
    updateLinks: (...a: unknown[]) => updateLinks(...a),
  },
}));

const DEK = new Uint8Array(32).fill(3);
vi.mock('@/hooks/useEncryptedDocumentContent', () => ({
  useEncryptedDocumentContent: () => ({
    dekRef: { current: DEK }, dekResolved: true, isNewEncryption: true, awaitDek: () => Promise.resolve(DEK),
  }),
}));
vi.mock('@/hooks/useFileSync', () => ({ useFileSync: () => ({ connected: true, broadcastFileUpdate: vi.fn() }) }));
vi.mock('@/lib/searchIndexUpdate', () => ({ indexOnSave: vi.fn() }));
vi.mock('@neutrino/auth', () => ({ useUser: () => ({ id: 'user-1' }) }));
vi.mock('@neutrino/ui', () => ({
  Spinner: () => <div data-testid="spinner" />,
  useToast: () => ({ success: vi.fn(), error: vi.fn(), warning: vi.fn(), info: vi.fn() }),
}));

const blockEditorProps: Array<{ blocks: unknown[]; onChange: (b: unknown) => void; allNotes: unknown[] }> = [];
const MockBlockEditor = React.forwardRef(function MockBlockEditor(
  props: { blocks: unknown[]; onChange: (b: unknown) => void; allNotes: unknown[] },
  ref: React.Ref<{ selectAll: () => void }>,
) {
  blockEditorProps.push(props);
  React.useImperativeHandle(ref, () => ({ selectAll: vi.fn() }));
  return <div data-testid="block-editor" />;
});
vi.mock('../../app/(apps)/notes/editor/BlockEditor', async () => {
  const md = await vi.importActual<typeof import('../../app/(apps)/notes/editor/noteMarkdown')>(
    '../../app/(apps)/notes/editor/noteMarkdown',
  );
  return {
    __esModule: true,
    default: MockBlockEditor,
    parseBlocks: md.parseBlocks,
    serializeBlocks: md.serializeBlocks,
    parseNote: md.parseNote,
    serializeNote: md.serializeNote,
  };
});
vi.mock('../../app/(apps)/notes/editor/MenuBar', () => ({ HamburgerMenu: () => null }));
vi.mock('../../app/(apps)/notes/editor/page.module.css', () => ({
  default: new Proxy({}, { get: (_t, key) => String(key) }),
}));

const FRONT_MATTER = `---
# from Obsidian
title: Q3 plans   # display name
tags: [work]
aliases:
  - Roadmap
---
`;
const NOTE = `${FRONT_MATTER}
Body text, see [[Elsewhere]]
`;

function info(overrides: Record<string, unknown> = {}) {
  return {
    id: NOTE_ID, name: 'q3-plans', folderId: null, deletedAt: null, yourRole: 'owner',
    mimeType: 'text/markdown', createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z',
    coverThumbnailUrl: null, tags: [], encryptedMetadata: null, contentVersion: 1, ...overrides,
  };
}

async function openNote() {
  const { default: NoteEditorPage } = await import('../../app/(apps)/notes/editor/page');
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(<QueryClientProvider client={qc}><NoteEditorPage /></QueryClientProvider>);
  await waitFor(() => expect(blockEditorProps.at(-1)?.blocks.length).toBe(1));
}

/** Type into the body, then let the autosave debounce run out. */
async function editBodyAndSave(text: string) {
  const props = blockEditorProps.at(-1)!;
  act(() => props.onChange([{ id: 'b1', type: 'paragraph', content: text }]));
  await waitFor(() => expect(autosave).toHaveBeenCalled(), { timeout: 4000 });
}

beforeEach(() => {
  vi.clearAllMocks();
  blockEditorProps.length = 0;
  getFileInfo.mockResolvedValue(info());
  driveReadContent.mockResolvedValue(NOTE);
  autosave.mockResolvedValue({ updatedAt: '2026-01-01T00:05:00Z', contentVersion: 2 });
  updateLinks.mockResolvedValue({ backlinks: [] });
  updateFile.mockResolvedValue({});
  tagsApi.list.mockResolvedValue({ tags: [], total: 0 });
  tagsApi.forFile.mockResolvedValue([]);
  tagsApi.create.mockImplementation(async (name: string) => ({ id: `t-${name}`, name }));
});

describe('the note editor with front matter', () => {
  it('shows Properties, and the front-matter title in place of the file name', async () => {
    await openNote();
    // The panel and the YAML reader load on demand, for a note that has front matter.
    expect(await screen.findByRole('region', { name: 'Properties' })).toBeInTheDocument();
    expect(screen.getByLabelText('Note title')).toHaveValue('Q3 plans');
    // The body the editor holds has no YAML in it.
    expect(blockEditorProps.at(-1)!.blocks).toEqual([expect.objectContaining({ content: 'Body text, see [[Elsewhere]]' })]);
  });

  it('writes the front matter back byte for byte when only the body changed', async () => {
    await openNote();
    await editBodyAndSave('New body');
    const written = autosave.mock.calls[0][1] as string;
    expect(written).toBe(`${FRONT_MATTER}\nNew body\n`);
  }, 10000);

  it('edits the front-matter title rather than renaming the file', async () => {
    await openNote();
    fireEvent.change(screen.getByLabelText('Note title'), { target: { value: 'Q4 plans' } });
    await waitFor(() => expect(autosave).toHaveBeenCalled(), { timeout: 4000 });
    const written = autosave.mock.calls[0][1] as string;
    expect(written).toContain('title: Q4 plans   # display name');
    expect(updateFile).not.toHaveBeenCalled();
  }, 10000);

  it('sends the aliases with the links, and syncs the tags to Drive', async () => {
    await openNote();
    await editBodyAndSave('See [[Elsewhere]]');
    await waitFor(() => expect(updateLinks).toHaveBeenCalled());
    expect(updateLinks).toHaveBeenCalledWith(NOTE_ID, { linkedTitles: ['Elsewhere'], aliases: ['Roadmap'] });
    await waitFor(() => expect(tagsApi.addToFile).toHaveBeenCalledWith(NOTE_ID, 't-work'));
  }, 10000);

  it('resolves [[Alias]] links through other notes\' aliases, never over a title', async () => {
    await openNote();
    await waitFor(() => expect(blockEditorProps.at(-1)!.allNotes).toContainEqual({ id: 'other', title: 'Elsewhere' }));
    expect(blockEditorProps.at(-1)!.allNotes).toContainEqual({ id: 'other', title: 'Other note' });
  });
});
