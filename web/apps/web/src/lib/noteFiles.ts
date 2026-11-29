/**
 * A note is a Drive file with the `text/markdown` MIME type and nothing else
 * notes-specific server-side (see `agent_docs/notes-links-roadmap.md`
 * Phase 3) — these are the helpers `@neutrino/api-notes` used to centralize:
 * creating one, listing every note the caller owns across all folders (the
 * generic `filesystemApi.getFolderContents` is folder-scoped, so a global
 * list needs its own pass over `storageApi.listFiles`), and flattening a
 * stored note body to plain text for search indexing.
 */

import { storageApi, type FileInfo } from '@neutrino/api-drive';
import { NOTE_MIME } from '@/app/(apps)/drive/routeForFile';
import { markdownToBlocks } from '@/app/(apps)/notes/editor/noteMarkdown';
import { splitFrontMatter } from '@/lib/noteFrontMatterBlock';

const LIST_PAGE_SIZE = 200;
const LIST_MAX_PAGES = 5;

export interface NoteMeta {
  id: string;
  title: string;
  createdAt: string;
  updatedAt: string;
}

/** Create a new, empty note at the given title/folder. */
export async function createNote(title: string, folderId?: string | null): Promise<FileInfo> {
  return storageApi.createFile({
    id: crypto.randomUUID(),
    name: title,
    mimeType: NOTE_MIME,
    folderId,
  });
}

/**
 * Every note the caller owns, across all folders — mirrors what the old
 * `notesApi.listNotes()` returned. Paged with a hard cap so a huge drive
 * can't stall the caller (same cap `searchIndexer.ts` uses for its own
 * whole-drive listing).
 *
 * The server filters to notes (`type=note`, the same `text/markdown` match).
 * Listing every file and filtering here took five requests in a row on a
 * 1,000-file drive, every time the editor opened, to find a handful of notes,
 * and the cap counted files rather than notes, so a note past the first 1,000
 * files was never found. The MIME check below stays as a guard.
 */
export async function listAllNotes(): Promise<NoteMeta[]> {
  const notes: NoteMeta[] = [];
  for (let page = 0; page < LIST_MAX_PAGES; page++) {
    const res = await storageApi.listFiles({ type: 'note', limit: LIST_PAGE_SIZE, offset: page * LIST_PAGE_SIZE });
    for (const f of res.items) {
      if (f.mimeType === NOTE_MIME) {
        notes.push({ id: f.id, title: f.name, createdAt: f.createdAt, updatedAt: f.updatedAt });
      }
    }
    // A full page that already covers `total` is the last one; without the
    // check the loop asks for the next offset just to be told it is empty.
    if (res.items.length < LIST_PAGE_SIZE || (page + 1) * LIST_PAGE_SIZE >= res.total) break;
  }
  return notes;
}

/**
 * Flatten a stored note body into searchable plain text — every block's prose
 * plus any table cells, and its front matter's title, aliases and tags.
 *
 * A note body is Markdown, so this parses it the way the editor does rather
 * than indexing the raw string: a table's metadata comment and its `|` row
 * pipes are structure, and feeding them to the tokenizer indexes punctuation
 * as words. Inline markers (`**bold**`, `[[wiki link]]`) are left in place —
 * they are part of the prose, and the tokenizer splits them off either way.
 *
 * Takes the already-decrypted body rather than fetching it: note content is
 * E2EE, so only the caller holds the DEK needed to read it (see
 * `readDocumentText` in the web app).
 */
export function extractNoteText(
  raw: string,
  meta?: { title: string | null; aliases: string[]; tags: string[] },
): string {
  if (!raw.trim()) return '';

  // Front matter is not prose (issue #257): its YAML is left out, and what it
  // means is indexed instead — the display title, the aliases a note is also
  // known by, and its tags — so searching for any of them finds the note. The
  // meaning is passed in (`noteMeta`), so this stays free of a YAML parser:
  // it is on every route's path. `extractNoteSearchText` reads it for you.
  const { body } = splitFrontMatter(raw);
  const parts: string[] = meta ? [meta.title ?? '', ...meta.aliases, ...meta.tags].filter(Boolean) : [];
  for (const block of markdownToBlocks(body)) {
    if (block.content) parts.push(block.content);
    for (const row of block.tableData?.rows ?? []) {
      for (const cell of row.cells) {
        if (cell.content) parts.push(cell.content);
      }
    }
  }
  return parts.join(' ').replace(/\s+/g, ' ').trim();
}

/**
 * A note's search text and display title, front matter read (issue #257). The
 * YAML reader is loaded on first use: this runs in the background indexer,
 * which every route carries.
 */
export async function extractNoteSearchText(raw: string): Promise<{ text: string; title: string | null }> {
  const { frontMatter } = splitFrontMatter(raw);
  if (!frontMatter) return { text: extractNoteText(raw), title: null };
  const { noteMeta } = await import('@/lib/noteFrontMatter');
  const meta = noteMeta(frontMatter);
  return { text: extractNoteText(raw, meta), title: meta.title };
}
