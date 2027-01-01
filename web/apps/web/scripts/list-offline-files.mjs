/**
 * Writes out/offline-files.json: what the service worker fetches so that the app opens without a
 * connection, once somebody keeps a file on their device. The pages are those a kept file is opened
 * from; the scripts are all of them, as which page loads which part later is not written anywhere.
 */
import { existsSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const out = new URL('../out', import.meta.url).pathname;
const PAGES = ['/drive', '/docs', '/docs/editor', '/sheets', '/sheets/editor', '/notes', '/notes/editor'];

if (!existsSync(out)) {
  console.log('[offline-files] no out/ directory — nothing to list');
  process.exit(0);
}

// Finding faces needs the photos themselves, so a connection: its 14 MB stay out.
const findsFaces = (path) => path.endsWith('.js') && readFileSync(join(out, path)).includes('ssdMobilenetv1');

const under = (dir) => readdirSync(join(out, dir), { recursive: true })
  .map((name) => `/${dir}/${name}`)
  .filter((path) => !/\.(map|bin)$/.test(path) && statSync(join(out, path)).isFile() && !findsFaces(path));

for (const page of PAGES) {
  if (!existsSync(join(out, page, 'index.html'))) {
    console.error(`[offline-files] ${page} is not a page any more; update PAGES`);
    process.exit(1);
  }
}
const files = [...PAGES, '/manifest.json', ...under('dictionaries'), ...under('_next/static')];
writeFileSync(join(out, 'offline-files.json'), JSON.stringify(files));
console.log(`[offline-files] ${files.length} files`);
