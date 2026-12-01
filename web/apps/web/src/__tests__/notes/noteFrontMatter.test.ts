/**
 * Note front matter (issue #257): recognised as the Atlas spec recognises it,
 * read for its known keys, and edited one property at a time — every byte the
 * edit was not about stays as it was, because Obsidian and the iOS app edit the
 * same file.
 */

import { describe, it, expect } from 'vitest';
import {
  splitFrontMatter,
  joinFrontMatter,
  readProperties,
  noteMeta,
  setProperty,
  deleteProperty,
  canAddKey,
  isReadable,
} from '@/lib/noteFrontMatter';

const OBSIDIAN = `# from Obsidian
title: Plans   # display name
tags: [work, "#urgent"]
aliases:
  - Roadmap
  - Q3 plan
created: 2024-01-05
updated: 2024-01-05T10:30:00Z
rating: 4
draft: false
nested:
  a: 1`;

describe('splitFrontMatter / joinFrontMatter', () => {
  it('lifts a --- block off the top and gives back the body under it', () => {
    const note = `---\n${OBSIDIAN}\n---\n\n# Heading\n\nBody text\n`;
    const { frontMatter, body } = splitFrontMatter(note);
    expect(frontMatter).toEqual({ yaml: OBSIDIAN, close: '---' });
    expect(body).toBe('# Heading\n\nBody text\n');
    expect(joinFrontMatter(frontMatter, body)).toBe(note);
  });

  it('accepts ... as the closing fence and writes it back that way', () => {
    const note = '---\ntitle: X\n...\n\nBody\n';
    const parts = splitFrontMatter(note);
    expect(parts.frontMatter?.close).toBe('...');
    expect(joinFrontMatter(parts.frontMatter, parts.body)).toBe(note);
  });

  it('leaves a note without front matter, or with an unclosed fence, as it is', () => {
    expect(splitFrontMatter('# Just a note\n')).toEqual({ frontMatter: null, body: '# Just a note\n' });
    const unclosed = '---\ntitle: X\nno close';
    expect(splitFrontMatter(unclosed)).toEqual({ frontMatter: null, body: unclosed });
    // A divider later in a note is not front matter.
    expect(splitFrontMatter('Intro\n\n---\n\nMore\n').frontMatter).toBeNull();
  });

  it('round-trips a note that is all front matter, and an empty block', () => {
    for (const note of ['---\ntitle: X\n---\n', '---\n---\n']) {
      const parts = splitFrontMatter(note);
      expect(joinFrontMatter(parts.frontMatter, parts.body)).toBe(note);
    }
  });

  it('reads Windows line endings and a byte-order mark', () => {
    const parts = splitFrontMatter('﻿---\r\ntitle: X\r\n---\r\nBody');
    expect(parts.frontMatter?.yaml).toBe('title: X');
    expect(noteMeta(parts.frontMatter).title).toBe('X');
  });
});

describe('reading', () => {
  it('lists every property in order, with a kind for each', () => {
    const props = readProperties(OBSIDIAN);
    expect(props.map(p => [p.key, p.kind])).toEqual([
      ['title', 'text'], ['tags', 'list'], ['aliases', 'list'], ['created', 'date'],
      ['updated', 'datetime'], ['rating', 'number'], ['draft', 'checkbox'], ['nested', 'other'],
    ]);
    expect(props.find(p => p.key === 'tags')?.value).toEqual(['work', '#urgent']);
    expect(props.find(p => p.key === 'created')?.value).toBe('2024-01-05');
  });

  it('gives the known keys their meaning', () => {
    expect(noteMeta({ yaml: OBSIDIAN, close: '---' })).toEqual({
      title: 'Plans',
      tags: ['work', 'urgent'],
      aliases: ['Roadmap', 'Q3 plan'],
      created: '2024-01-05',
      updated: '2024-01-05T10:30:00.000Z',
    });
  });

  it('reads tags and aliases written as strings, and drops duplicates', () => {
    const meta = noteMeta({ yaml: 'tags: "#a, b c"\naliases: Only one', close: '---' });
    expect(meta.tags).toEqual(['a', 'b', 'c']);
    expect(meta.aliases).toEqual(['Only one']);
    expect(noteMeta({ yaml: 'tags: [a, A, a]', close: '---' }).tags).toEqual(['a']);
  });

  it('treats unreadable YAML as no properties, never as an error', () => {
    const bad = { yaml: 'title: [unclosed', close: '---' as const };
    expect(isReadable(bad.yaml)).toBe(false);
    expect(readProperties(bad.yaml)).toEqual([]);
    expect(noteMeta(bad)).toEqual({ title: null, tags: [], aliases: [], created: null, updated: null });
    expect(noteMeta({ yaml: '- a list\n- not a map', close: '---' }).tags).toEqual([]);
  });
});

describe('editing one property', () => {
  it('changes only that property, keeping comments, spacing and the other keys byte for byte', () => {
    const next = setProperty(OBSIDIAN, 'rating', { kind: 'number', value: 5 })!;
    expect(next).toBe(OBSIDIAN.replace('rating: 4', 'rating: 5'));
  });

  it('keeps an inline comment after the value it replaces', () => {
    const next = setProperty(OBSIDIAN, 'title', { kind: 'text', value: 'Big plans' })!;
    expect(next).toBe(OBSIDIAN.replace('title: Plans', 'title: Big plans'));
  });

  it('keeps a flow list a flow list, and a block list a block list', () => {
    const tags = setProperty(OBSIDIAN, 'tags', { kind: 'list', value: ['work', 'home'] })!;
    expect(tags.split('\n')[2]).toBe('tags: [ work, home ]');
    const aliases = setProperty(OBSIDIAN, 'aliases', { kind: 'list', value: ['Roadmap'] })!;
    expect(aliases).toContain('aliases:\n  - Roadmap\ncreated: 2024-01-05');
    // Nothing else moved.
    expect(aliases.replace('aliases:\n  - Roadmap\n', '')).toBe(OBSIDIAN.replace('aliases:\n  - Roadmap\n  - Q3 plan\n', ''));
  });

  it('writes a date as a plain YAML date, and a checkbox as a boolean', () => {
    const date = setProperty(OBSIDIAN, 'created', { kind: 'date', value: '2025-02-03' })!;
    expect(date).toContain('\ncreated: 2025-02-03\n');
    expect(noteMeta({ yaml: date, close: '---' }).created).toBe('2025-02-03');
    expect(setProperty(OBSIDIAN, 'draft', { kind: 'checkbox', value: true })).toContain('\ndraft: true\n');
  });

  it('quotes a text value only when YAML needs it to', () => {
    const next = setProperty('title: X', 'title', { kind: 'text', value: 'Plans: Q3' })!;
    expect(noteMeta({ yaml: next, close: '---' }).title).toBe('Plans: Q3');
  });

  it('adds a new property at the end', () => {
    expect(setProperty('title: X', 'status', { kind: 'text', value: 'draft' })).toBe('title: X\nstatus: draft');
    expect(setProperty('', 'title', { kind: 'text', value: 'X' })).toBe('title: X');
  });

  it('deletes a property\'s lines and nothing else', () => {
    expect(deleteProperty(OBSIDIAN, 'aliases')).toBe(OBSIDIAN.replace('aliases:\n  - Roadmap\n  - Q3 plan\n', ''));
    expect(deleteProperty(OBSIDIAN, 'nested')).toBe(OBSIDIAN.replace('\nnested:\n  a: 1', ''));
    expect(deleteProperty(OBSIDIAN, 'missing')).toBe(OBSIDIAN);
  });

  it('refuses to edit YAML it cannot read, rather than guess', () => {
    expect(setProperty('title: [unclosed', 'title', { kind: 'text', value: 'X' })).toBeNull();
    expect(deleteProperty('title: [unclosed', 'title')).toBeNull();
  });

  it('only offers a key that is plain and unused', () => {
    expect(canAddKey(OBSIDIAN, 'status')).toBe(true);
    expect(canAddKey(OBSIDIAN, 'title')).toBe(false);
    expect(canAddKey(OBSIDIAN, 'a: b')).toBe(false);
    expect(canAddKey(OBSIDIAN, '  ')).toBe(false);
  });
});
