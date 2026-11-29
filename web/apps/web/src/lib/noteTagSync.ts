/**
 * A note's front-matter `tags:` as Drive tags (issue #257).
 *
 * Tags written in a note's front matter also tag the note's Drive file, so it
 * shows on Drive's tag pages and in its filters. That was a choice made on the
 * issue knowing its cost: the note body is end-to-end encrypted, and Drive keeps
 * tag names in plaintext, so the server learns these names.
 *
 * Front matter only manages the tags it put there. A Drive tag someone added
 * by hand in Drive, which the front matter never listed, is left alone; one the
 * front matter listed and then stopped listing is taken off. "What it listed" is
 * the set this was last called with for the note, which the editor seeds with
 * the tags the note had when it was opened.
 */

import { tagsApi, type Tag } from '@neutrino/api-drive';

const key = (name: string) => name.trim().toLowerCase();

/**
 * Bring `fileId`'s Drive tags in line with its front matter: add every tag in
 * `next` (creating the tag if the user has none by that name), and remove each
 * tag in `previous` that `next` no longer lists. Tag names match case-
 * insensitively, as Drive's own do.
 */
export async function syncFrontMatterTags(fileId: string, next: string[], previous: string[]): Promise<void> {
  const wanted = new Map(next.map(t => [key(t), t.trim()] as const).filter(([k]) => k !== ''));
  const dropped = new Set(previous.map(key).filter(k => k !== '' && !wanted.has(k)));
  if (wanted.size === 0 && dropped.size === 0) return;

  const [{ tags: all }, onFile] = await Promise.all([tagsApi.list(), tagsApi.forFile(fileId)]);
  const byName = new Map<string, Tag>(all.map(t => [key(t.name), t]));
  const present = new Set(onFile.map(t => key(t.name)));

  for (const [k, name] of wanted) {
    if (present.has(k)) continue;
    const tag = byName.get(k) ?? (await tagsApi.create(name));
    await tagsApi.addToFile(fileId, tag.id);
  }
  for (const tag of onFile) {
    if (dropped.has(key(tag.name))) await tagsApi.removeFromFile(fileId, tag.id);
  }
}

/** Whether two tag lists name the same tags, ignoring order and case. */
export function sameTags(a: string[], b: string[]): boolean {
  const sa = new Set(a.map(key));
  const sb = new Set(b.map(key));
  return sa.size === sb.size && [...sa].every(k => sb.has(k));
}
