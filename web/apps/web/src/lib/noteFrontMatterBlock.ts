/**
 * The front-matter block of a note, found and put back (issue #257) — without
 * reading it. Kept apart from `noteFrontMatter.ts` so the code every route loads
 * (the New menu and the search indexer reach `noteMarkdown.ts` through
 * `noteFiles.ts`) does not load a YAML parser; only what reads properties does.
 */

/** The front-matter block of a note: its YAML, and the line that closed it. */
export interface FrontMatter {
  /** The lines between the fences, joined with `\n`, fences excluded. */
  yaml: string;
  /** `---` or `...`: kept so a block closed with `...` is written back that way. */
  close: '---' | '...';
}

export interface NoteParts {
  frontMatter: FrontMatter | null;
  /** Everything after the closing fence. */
  body: string;
}

function isFence(line: string, marks: string[]): boolean {
  return marks.includes(line.replace(/[ \t]+$/, ''));
}

/** Split a stored note into its front matter and the Markdown body under it. */
export function splitFrontMatter(note: string): NoteParts {
  const text = note.startsWith('﻿') ? note.slice(1) : note;
  const lines = text.split('\n');
  const strip = (l: string) => l.replace(/\r$/, '');
  if (lines.length === 0 || !isFence(strip(lines[0]), ['---'])) return { frontMatter: null, body: note };
  const close = lines.findIndex((l, i) => i > 0 && isFence(strip(l), ['---', '...']));
  // An unclosed fence is not front matter: the note is read as it always was.
  if (close < 0) return { frontMatter: null, body: note };
  return {
    frontMatter: {
      yaml: lines.slice(1, close).map(strip).join('\n'),
      close: isFence(strip(lines[close]), ['...']) ? '...' : '---',
    },
    body: lines.slice(close + 1).join('\n').replace(/^\n/, ''),
  };
}

/** The stored note for a front matter and a Markdown body. */
export function joinFrontMatter(frontMatter: FrontMatter | null, body: string): string {
  if (!frontMatter) return body;
  const block = frontMatter.yaml === ''
    ? `---\n${frontMatter.close}\n`
    : `---\n${frontMatter.yaml}\n${frontMatter.close}\n`;
  return body ? `${block}\n${body}` : block;
}

