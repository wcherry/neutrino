/**
 * Editing without a connection (issue #391), end to end in the three editors that do it.
 *
 * A file is kept on the device, the network goes, the file is opened from nothing and edited, the
 * tab is closed, the network comes back, and the edit is in the file on the server.
 *
 * And when the file was changed somewhere else in the meantime: a document takes both sides, a
 * spreadsheet and a note ask which copy to keep.
 */

import { test, expect } from '../../fixtures/base';
import { setUpEncryption, waitForKeyring } from '../../fixtures/e2ee';
import type { APIRequestContext, Browser, BrowserContext, Page } from '@playwright/test';
import { randomUUID } from 'node:crypto';

const BASE_URL = 'http://localhost:9880';
const LONG = 30_000;

interface Editor {
  noun: string;
  path: string;
  file: { name: string; mimeType: string };
  type: (page: Page, text: string, at?: string) => Promise<void>;
  text: (page: Page, at?: string) => ReturnType<Page['locator']>;
}

const cell = (page: Page, ref: string) => page.locator(`[data-type="cell"][id="${ref}"]`);

const EDITORS: Record<'docs' | 'sheets' | 'notes', Editor> = {
  docs: {
    noun: 'document',
    path: '/docs/editor',
    file: { name: 'Offline.docx', mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' },
    type: async (page, text) => {
      await page.locator('.ProseMirror').first().click();
      await page.keyboard.press('ControlOrMeta+End');
      await page.keyboard.press('Enter');
      await page.keyboard.type(text);
    },
    text: (page) => page.locator('.ProseMirror').first(),
  },
  sheets: {
    noun: 'spreadsheet',
    path: '/sheets/editor',
    file: { name: 'Offline.xlsx', mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' },
    type: async (page, text, at = 'A1') => {
      await cell(page, at).click();
      const formula = page.getByTestId('formula-bar-input');
      const before = await formula.inputValue();
      await formula.fill(`${before} ${text}`.trim());
      await formula.press('Enter');
    },
    text: (page, at = 'A1') => cell(page, at),
  },
  notes: {
    noun: 'note',
    path: '/notes/editor',
    file: { name: 'Offline', mimeType: 'text/markdown' },
    type: async (page, text) => {
      const empty = page.getByText('Start writing…', { exact: false });
      const block = page.getByText(/^Before\w/).first();
      await expect(empty.or(block).first()).toBeVisible({ timeout: LONG });
      await (await empty.count() ? empty.first().locator('xpath=..') : block).click();
      const input = page.getByRole('textbox', { name: 'Block 1' });
      await input.fill(`${await input.inputValue().catch(() => input.innerText())} ${text}`.trim());
      await page.getByLabel('Note title').click();
    },
    text: (page) => page.locator('body'),
  },
};

async function register(request: APIRequestContext, page: Page): Promise<Record<string, string>> {
  const email = `e2e_offline_${Date.now()}_${Math.random().toString(36).slice(2, 8)}@example.com`;
  const password = 'Password123!';
  const res = await request.post(`${BASE_URL}/api/v1/auth/register`, { data: { name: 'Offline User', email, password } });
  expect(res.ok(), await res.text()).toBeTruthy();
  await page.goto('/sign-in');
  await page.getByLabel('Email').fill(email);
  await page.getByLabel('Password').fill(password);
  await page.getByRole('button', { name: 'Sign in' }).click();
  await expect(page).toHaveURL(/\/drive/, { timeout: 15_000 });
  await setUpEncryption(page);
  const token = await page.evaluate(() => localStorage.getItem('access_token'));
  const headers = { Authorization: `Bearer ${token}` };
  const me = await request.get(`${BASE_URL}/api/v1/auth/me`, { headers });
  await waitForKeyring(page, ((await me.json()) as { id: string }).id);
  return headers;
}

async function version(request: APIRequestContext, headers: Record<string, string>, id: string): Promise<number> {
  const res = await request.get(`${BASE_URL}/api/v1/drive/files/${id}/info`, {
    // Asked seconds apart, which is when the server closes an idle connection.
    headers: { ...headers, Connection: 'close' },
  });
  return ((await res.json()) as { contentVersion: number }).contentVersion;
}

/** The version once nothing has changed it for a while: the editors' own first saves are over. */
async function settled(request: APIRequestContext, headers: Record<string, string>, id: string, after = 0): Promise<number> {
  let last = -1;
  await expect.poll(async () => {
    const now = await version(request, headers, id);
    const still = now === last && now > after;
    last = now;
    return still;
  }, { timeout: LONG, intervals: [4_500] }).toBe(true);
  return last;
}

async function keepOffline(page: Page): Promise<void> {
  await page.getByRole('button', { name: 'Open menu' }).click();
  await page.getByRole('menu').getByText('File', { exact: true }).hover();
  await page.getByText('Make available offline').click();
  await expect(page.getByText('Kept on this device, encrypted.', { exact: false })).toBeVisible({ timeout: LONG });
  // The app itself, which the service worker fetches meanwhile.
  await expect.poll(() => page.evaluate(async () => !!(await caches.match('/offline-files.json'))), { timeout: 60_000 }).toBe(true);
}

/** What this device's store of copies holds, as text. */
const stored = (page: Page) => page.evaluate(() => new Promise<string>((resolve, reject) => {
  const open = indexedDB.open('neutrino_offline');
  open.onerror = () => reject(open.error);
  open.onsuccess = () => {
    const all = open.result.transaction('copies').objectStore('copies').getAll();
    all.onsuccess = () => {
      open.result.close();
      const text = (b?: ArrayBuffer) => (b ? new TextDecoder('latin1').decode(b) : '');
      resolve(all.result.map((c) => JSON.stringify(c) + text(c.content) + text(c.unsent?.content)).join('\n'));
    };
  };
}));

async function openKept(editor: Editor, request: APIRequestContext, page: Page) {
  const headers = await register(request, page);
  const id = randomUUID();
  const created = await request.post(`${BASE_URL}/api/v1/drive/files`, { headers, data: { id, folderId: null, ...editor.file } });
  expect(created.ok(), await created.text()).toBeTruthy();
  const tag = Math.random().toString(36).slice(2, 8);
  const url = `${editor.path}?id=${id}`;
  await page.goto(url);
  await expect(editor.text(page)).toBeVisible({ timeout: LONG });
  await settled(request, headers, id, editor.noun === 'note' ? 0 : 1);
  await editor.type(page, `Before${tag}`);
  const before = await settled(request, headers, id, editor.noun === 'note' ? 1 : 2);
  await keepOffline(page);
  return { headers, id, tag, url, before };
}

const secondDevice = async (browser: Browser, first: BrowserContext) =>
  browser.newContext({ storageState: await first.storageState({ indexedDB: true }), baseURL: BASE_URL });

for (const editor of Object.values(EDITORS)) {
  test(`a ${editor.noun} is opened and edited offline, and saved when the connection is back`, async ({ page, request, browser }) => {
    test.setTimeout(180_000);
    const { headers, id, tag, url, before } = await openKept(editor, request, page);
    const context = page.context();

    await context.setOffline(true);
    // From nothing: a new tab, with no page of the app in memory.
    await page.goto('about:blank');
    await page.goto(url);
    await expect(editor.text(page)).toContainText(`Before${tag}`, { timeout: LONG });
    await editor.type(page, `During${tag}`);
    await expect(page.getByText('Saved on this device').first()).toBeVisible({ timeout: LONG });

    // Closed and opened again, still offline: the edit is there.
    await page.goto('about:blank');
    await page.goto(url);
    await expect(editor.text(page)).toContainText(`During${tag}`, { timeout: LONG });
    await expect(page.getByText('Saved on this device').first()).toBeVisible({ timeout: LONG });
    const kept = await stored(page);
    expect(kept).toContain(id);
    expect(kept).not.toContain(tag);

    await context.setOffline(false);
    await expect.poll(() => version(request, headers, id), { timeout: LONG }).toBeGreaterThan(before);
    await expect(page.getByText('Saved on this device')).toHaveCount(0, { timeout: LONG });
    await expect(page.getByText('was changed somewhere else')).toHaveCount(0);

    const other = await secondDevice(browser, context);
    const elsewhere = await other.newPage();
    await elsewhere.goto(url);
    for (const text of [`Before${tag}`, `During${tag}`]) {
      await expect(editor.text(elsewhere)).toContainText(text, { timeout: LONG });
    }
    await other.close();
  });

  test(`a ${editor.noun} edited offline and elsewhere loses neither side`, async ({ page, request, browser }) => {
    test.setTimeout(180_000);
    const { headers, id, tag, url, before } = await openKept(editor, request, page);
    const context = page.context();
    const other = await secondDevice(browser, context);
    const elsewhere = await other.newPage();
    await elsewhere.goto(url);
    await expect(editor.text(elsewhere)).toContainText(`Before${tag}`, { timeout: LONG });

    await context.setOffline(true);
    await editor.type(page, `During${tag}`);
    await expect(page.getByText('Saved on this device').first()).toBeVisible({ timeout: LONG });
    await page.goto('about:blank');

    // Two people in one cell: the later one wins, as in any spreadsheet. So each has their own.
    await editor.type(elsewhere, `Elsewhere${tag}`, 'A2');
    const theirs = await settled(request, headers, id, before);
    await other.close();

    await context.setOffline(false);
    await page.goto(url);
    if (editor.noun !== 'note') {
      for (const text of [`Before${tag}`, `During${tag}`]) {
        await expect(editor.text(page)).toContainText(text, { timeout: LONG });
      }
      await expect(editor.text(page, 'A2')).toContainText(`Elsewhere${tag}`, { timeout: LONG });
      await expect.poll(() => version(request, headers, id), { timeout: LONG }).toBeGreaterThan(theirs);
      await expect(page.getByText('was changed somewhere else')).toHaveCount(0);
      return;
    }
    await expect(editor.text(page)).toContainText(`During${tag}`, { timeout: LONG });
    await expect(page.getByText(`This ${editor.noun} was changed somewhere else`)).toBeVisible({ timeout: LONG });
    expect(await version(request, headers, id)).toBe(theirs);
    await page.getByRole('button', { name: 'Reload' }).click();
    await expect(editor.text(page)).toContainText(`Elsewhere${tag}`, { timeout: LONG });
    await expect(editor.text(page)).not.toContainText(`During${tag}`);
  });
}

test('edits are sent from another page once the file is closed', async ({ page, request }) => {
  test.setTimeout(180_000);
  const { headers, id, tag, before } = await openKept(EDITORS.notes, request, page);
  await page.context().setOffline(true);
  await EDITORS.notes.type(page, `During${tag}`);
  await expect(page.getByText('Saved on this device').first()).toBeVisible({ timeout: LONG });
  await page.goto('/drive');
  await expect(page.getByRole('region', { name: 'Offline' })).toContainText('changes waiting', { timeout: LONG });
  await page.context().setOffline(false);
  await expect.poll(() => version(request, headers, id), { timeout: LONG }).toBeGreaterThan(before);
  await expect(page.getByRole('region', { name: 'Offline' })).toHaveCount(0);
});
