/**
 * What the browser tab says (WCAG 2.4.2): the open file's name, or the page's. A screen reader
 * announces it on every navigation, and it is how a person tells ten tabs apart.
 *
 * The shell sets the page's and an editor its file's, in either order: an editor's effects run
 * before the shell's, and a file's name can arrive long after both.
 */
import { useEffect } from 'react';
import { readInstanceBrand } from './instanceBrand';

const PAGES: Record<string, string> = {
  '/drive': 'My Drive',
  '/drive/shared': 'Shared with me',
  '/drive/requests': 'Access requests',
  '/drive/team': 'Shared drives',
  '/drive/tag': 'Tag',
  '/photos/map': 'Photo map',
  '/photos/edit': 'Edit photo',
  '/photos/editor': 'Edit photo',
  '/calendar/settings': 'Calendar settings',
  '/drawing': 'Drawings',
  '/invite': 'Invite friends',
  '/users': 'Profile',
};

let page = '';
let file: string | null = null;
let watching = false;

export function pageName(pathname: string): string {
  const path = pathname.replace(/\/$/, '');
  if (PAGES[path]) return PAGES[path];
  const parts = path.split('/').filter(Boolean);
  // `/drive/starred` is "Starred"; `/docs/editor` and `/teams/space` are named for their app.
  const word = parts[0] === 'drive' ? parts[1] : parts[0];
  if (!word) return '';
  return PAGES[`/${word}`] ?? word[0].toUpperCase() + word.slice(1);
}

function show(): void {
  const brand = readInstanceBrand().name ?? 'Neutrino';
  const title = [file || page, brand].filter(Boolean).join(' | ');
  if (document.title !== title) document.title = title;
  // Next.js puts the site's own title back after it has loaded a page, at a time of its choosing.
  if (!watching) {
    watching = true;
    new MutationObserver(show).observe(document.head, { childList: true, subtree: true, characterData: true });
  }
}

export function usePageTitle(pathname: string): void {
  useEffect(() => {
    page = pageName(pathname);
    show();
  }, [pathname]);
}

/** For an editor: the open file's name, until the editor closes. */
export function useFileTitle(name: string | null | undefined): void {
  useEffect(() => {
    file = name?.trim() || null;
    show();
    return () => {
      file = null;
      show();
    };
  }, [name]);
}
