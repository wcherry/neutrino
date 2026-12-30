/**
 * Joins the inline scripts Next writes one after another into each exported page.
 *
 * Every inline script is named by its hash in the page's Content-Security-Policy header, and a page
 * has around twenty of them: enough to pass the 4 KB nginx allows a proxied answer's headers. They
 * are split for streaming, which a file on disk doesn't do.
 */
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const out = new URL('../out', import.meta.url).pathname;
const BETWEEN = /<\/script><script>(?=self\.__next_f\.push\()/g;
const MOST = 6;

let pages = 0;
for (const name of readdirSync(out, { recursive: true })) {
  if (!name.endsWith('.html')) continue;
  const file = join(out, name);
  const html = readFileSync(file, 'utf8').replace(BETWEEN, ';');
  const inline = html.match(/<script(?![^>]* src=)[^>]*>/g)?.length ?? 0;
  if (inline > MOST) {
    console.error(`[inline-scripts] ${name} still has ${inline} inline scripts; expected at most ${MOST}`);
    process.exit(1);
  }
  writeFileSync(file, html);
  pages++;
}
console.log(`[inline-scripts] joined in ${pages} pages`);
