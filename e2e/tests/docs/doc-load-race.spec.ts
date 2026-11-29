/**
 * Typing into a `.docx` before its content has loaded must not overwrite it
 * (issue #265).
 *
 * The editor mounts with an empty placeholder paragraph and writes the stored
 * body in once it has been downloaded and decrypted. Keys typed in that window
 * used to go into the placeholder; the load then kept them as "unsaved
 * changes" instead of applying the document, and the next autosave wrote the
 * near-empty result over the file — measured at 21 paragraphs → 1.
 *
 * The window is the download, so this widens it deterministically by holding
 * the download back, rather than hoping a local stack is slow enough. The
 * document is seeded the way the perf suite seeds it (`seedDoc`): a real,
 * sealed `.docx` the app has never saved itself, which is the case the bug hit.
 */

import { test, expect } from '../../fixtures/base';
import { signIn } from '../../perf/fixtures/session';
import { seedDoc } from '../../perf/fixtures/seed';
import { paragraph } from '../../perf/fixtures/documents';

/** How long the body download is held, so the typing lands well inside it. */
const DOWNLOAD_DELAY_MS = 4_000;

test('typing while a .docx is still loading leaves the stored document intact', async ({ page, request }) => {
  const session = await signIn(request, page, 'doc_race');
  const doc = await seedDoc(session, 'S');
  // The seeded text: a heading, then the first paragraph and its neighbours.
  const firstParagraph = paragraph(0).split(' ').slice(0, 6).join(' ');

  // Only the body read is held — `GET /drive/files/{id}` with nothing after the id.
  const isBody = (url: URL) => url.pathname === `/api/v1/drive/files/${doc.id}`;
  await page.route(
    isBody,
    async (route) => {
      if (route.request().method() !== 'GET') return route.continue();
      await new Promise((r) => setTimeout(r, DOWNLOAD_DELAY_MS));
      return route.continue();
    },
  );

  await page.goto(`/docs/editor?id=${doc.id}`);
  const editor = page.locator('.ProseMirror');
  await expect(editor).toBeVisible({ timeout: 15_000 });

  // The editor is there, the document is not: it says so, and takes no input.
  await expect(editor).toHaveAttribute('contenteditable', 'false');
  // The placeholder is drawn by CSS from this attribute (`::before`), so it is
  // never DOM text a `getByText` could find.
  await expect(editor.locator('p.is-editor-empty')).toHaveAttribute('data-placeholder', 'Loading document…');
  await editor.click();
  await page.keyboard.type(' typed text here');

  // The stored body arrives and is applied, typed keys or not.
  await expect(editor.getByText('Section 1')).toBeVisible({ timeout: 15_000 });
  await expect(editor).toContainText(firstParagraph);
  await expect(editor).toHaveAttribute('contenteditable', 'true');
  await expect(editor).not.toContainText('typed text here');

  // Past the autosave delay, so a save the early typing scheduled would have
  // gone out; then read the stored file back through a fresh load.
  await page.waitForTimeout(6_000);
  await page.unroute(isBody);
  await page.reload();
  await expect(editor.getByText('Section 1')).toBeVisible({ timeout: 15_000 });
  await expect(editor).toContainText(firstParagraph);
  await expect(editor).not.toContainText('typed text here');
});
