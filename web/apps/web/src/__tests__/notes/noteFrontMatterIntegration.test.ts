/**
 * Front matter through the Markdown layer and search (issue #257): the block is
 * kept out of the body the editor shows, written back byte for byte, and
 * indexed for what it means rather than as YAML.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';

const tagsApi = vi.hoisted(() => ({
  list: vi.fn(),
  forFile: vi.fn(),
  create: vi.fn(),
  addToFile: vi.fn(),
  removeFromFile: vi.fn(),
}));
vi.mock('@neutrino/api-drive', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@neutrino/api-drive')>()),
  tagsApi,
}));

import { parseBlocks, parseNote, serializeNote, serializeBlocks } from '@/app/(apps)/notes/editor/noteMarkdown';
import { extractNoteText, extractNoteSearchText } from '@/lib/noteFiles';
import { noteMeta, splitFrontMatter } from '@/lib/noteFrontMatter';
import { syncFrontMatterTags, sameTags } from '@/lib/noteTagSync';

const NOTE = `---
# kept as written
title: Q3 plans   # shown instead of the file name
tags: [work, "#planning"]
aliases:
  - Roadmap
---

# Goals

- Ship it
`;

describe('the Markdown layer', () => {
  it('keeps the front matter out of the blocks the editor shows', () => {
    const { frontMatter, blocks } = parseNote(NOTE);
    expect(frontMatter?.yaml.startsWith('# kept as written')).toBe(true);
    expect(blocks.map(b => b.content)).toEqual(['# Goals', 'Ship it']);
    // Everything that reads a note body — previews included — sees no YAML.
    expect(parseBlocks(NOTE).map(b => b.content)).toEqual(['# Goals', 'Ship it']);
  });

  it('writes an untouched note back exactly as it was read', () => {
    const { frontMatter, blocks } = parseNote(NOTE);
    expect(serializeNote(frontMatter, blocks)).toBe(NOTE);
  });

  it('writes a note with no front matter as it always did', () => {
    const { frontMatter, blocks } = parseNote('Just text\n');
    expect(frontMatter).toBeNull();
    expect(serializeNote(frontMatter, blocks)).toBe(serializeBlocks(blocks));
  });
});

describe('search', () => {
  it('indexes the title, aliases and tags, and not the YAML around them', async () => {
    const { text } = await extractNoteSearchText(NOTE);
    for (const word of ['Q3 plans', 'Roadmap', 'work', 'planning', '# Goals', 'Ship it']) {
      expect(text).toContain(word);
    }
    expect(text).not.toContain('aliases:');
    expect(text).not.toContain('kept as written');
  });

  it('titles a note by its front matter when it has a title', async () => {
    expect((await extractNoteSearchText(NOTE)).title).toBe('Q3 plans');
    expect((await extractNoteSearchText('No front matter')).title).toBeNull();
  });

  it('takes the meaning from the caller when it has already read the front matter', () => {
    const meta = noteMeta(splitFrontMatter(NOTE).frontMatter);
    expect(extractNoteText(NOTE, meta)).toContain('Roadmap');
    // Without it, the body alone — never the YAML.
    expect(extractNoteText(NOTE)).toBe('# Goals Ship it');
  });
});

describe('syncFrontMatterTags', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    tagsApi.list.mockResolvedValue({ tags: [{ id: 't-work', name: 'Work' }, { id: 't-old', name: 'old' }], total: 2 });
    tagsApi.create.mockImplementation(async (name: string) => ({ id: `t-${name}`, name }));
  });

  it('adds front-matter tags to the file, creating a tag only when the user has none by that name', async () => {
    tagsApi.forFile.mockResolvedValue([]);
    await syncFrontMatterTags('note-1', ['work', 'planning'], []);
    // "work" matches the existing "Work" tag: no second tag is made.
    expect(tagsApi.create).toHaveBeenCalledTimes(1);
    expect(tagsApi.create).toHaveBeenCalledWith('planning');
    expect(tagsApi.addToFile.mock.calls).toEqual([['note-1', 't-work'], ['note-1', 't-planning']]);
  });

  it('takes off a tag the front matter dropped, and leaves one added by hand in Drive', async () => {
    tagsApi.forFile.mockResolvedValue([{ id: 't-work', name: 'Work' }, { id: 't-old', name: 'old' }, { id: 't-manual', name: 'manual' }]);
    await syncFrontMatterTags('note-1', ['work'], ['work', 'old']);
    expect(tagsApi.addToFile).not.toHaveBeenCalled();
    expect(tagsApi.removeFromFile.mock.calls).toEqual([['note-1', 't-old']]);
  });

  it('does nothing at all for a note with no tags, before or after', async () => {
    await syncFrontMatterTags('note-1', [], []);
    expect(tagsApi.list).not.toHaveBeenCalled();
  });

  it('compares tag lists ignoring order and case', () => {
    expect(sameTags(['A', 'b'], ['B', 'a'])).toBe(true);
    expect(sameTags(['a'], ['a', 'b'])).toBe(false);
  });
});
