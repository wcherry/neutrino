/**
 * Lists live editing, end to end: one list open in two browser windows.
 *
 * The two windows are two browser contexts for the same account — two devices.
 * That exercises everything live editing adds (the relay WebSocket, frame
 * encryption, presence, the Yjs merge and the merge-on-save) without having to
 * share the list's key with a second account first. The second context gets the
 * first one's sign-in and keyring by copying its storage state, IndexedDB
 * included, which is where the keyring lives (see `fixtures/e2ee.ts`).
 *
 * What it checks:
 *   1. The second window opens the saved list and both show the other as present.
 *   2. An edit in one window appears in the other without a reload, both ways.
 *   3. Items added in both windows at the same moment converge to the same order.
 *   4. After both save, a reload shows the merged list.
 *   5. Nothing the relay carries, and nothing the server stores, holds the text
 *      typed into the list.
 */

import { test, expect } from '../../fixtures/base';
import { setUpEncryption, waitForKeyring } from '../../fixtures/e2ee';
import type { APIRequestContext, Browser, BrowserContext, Page, WebSocket } from '@playwright/test';

const BASE_URL = 'http://localhost:9880';
const SYNC_TIMEOUT = 15_000;

function uniqueEmail(): string {
  return `e2e_list_live_${Date.now()}_${Math.random().toString(36).slice(2, 8)}@example.com`;
}

async function registerAndLogin(request: APIRequestContext, page: Page): Promise<string> {
  const email = uniqueEmail();
  const password = 'Password123!';
  const res = await request.post(`${BASE_URL}/api/v1/auth/register`, {
    data: { name: 'List Live User', email, password },
    headers: { 'Content-Type': 'application/json' },
  });
  expect(res.ok(), `register failed: ${res.status()} ${await res.text()}`).toBeTruthy();

  await page.goto('/sign-in');
  await page.getByLabel('Email').fill(email);
  await page.getByLabel('Password').fill(password);
  await page.getByRole('button', { name: 'Sign in' }).click();
  await expect(page).toHaveURL(/\/drive/, { timeout: 15_000 });
  await setUpEncryption(page);

  const token = await page.evaluate(() => localStorage.getItem('access_token'));
  if (!token) throw new Error('access_token not found in localStorage');
  const me = await request.get(`${BASE_URL}/api/v1/auth/me`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  expect(me.ok(), `me fetch failed: ${me.status()}`).toBeTruthy();
  const { id } = (await me.json()) as { id: string };
  await waitForKeyring(page, id);
  return token;
}

/** A second window for the same account: its sign-in and keyring, copied. */
async function secondDevice(browser: Browser, first: BrowserContext): Promise<BrowserContext> {
  const state = await first.storageState({ indexedDB: true });
  return browser.newContext({ storageState: state, baseURL: BASE_URL });
}

const itemNames = (page: Page) => page.getByRole('textbox', { name: 'Item name' });

async function values(page: Page): Promise<string[]> {
  return itemNames(page).evaluateAll((inputs) => inputs.map((i) => (i as HTMLInputElement).value));
}

/**
 * Add an item at the end of the list by typing, as a person would. The new row
 * is found by focus, not position: in a live list another window's item can
 * land where this one was expected.
 */
async function addItem(page: Page, name: string): Promise<void> {
  await page.getByRole('button', { name: 'Add item' }).click();
  const row = page.locator('input[aria-label="Item name"]:focus');
  await expect(row).toHaveValue('');
  await page.keyboard.type(name);
  await expect(row).toHaveValue(name);
}

/**
 * Resolves on the next successful save of `fileId`. Call before the edit it is
 * waiting for. The save indicator is not used: it only shows with the new look.
 */
function nextSave(page: Page, fileId: string): Promise<unknown> {
  return page.waitForResponse(
    (r) => r.url().includes(`/api/v1/drive/files/${fileId}/autosave`) && r.ok(),
    { timeout: SYNC_TIMEOUT },
  );
}

/**
 * Every payload the page sends or receives on the relay socket, with each
 * base64 field decoded. A Yjs update carries its strings as raw UTF-8, so text
 * typed into the list would show up in these bytes if a frame went out unsealed.
 */
function recordRelayFrames(page: Page): Buffer[] {
  const seen: Buffer[] = [];
  const collect = (payload: string | Buffer) => {
    const raw = typeof payload === 'string' ? payload : payload.toString('utf8');
    seen.push(Buffer.from(raw, 'utf8'));
    try {
      walkStrings(JSON.parse(raw), (s) => seen.push(Buffer.from(s, 'base64')));
    } catch {
      // Not JSON; the raw bytes are already recorded.
    }
  };
  page.on('websocket', (ws: WebSocket) => {
    if (!ws.url().includes('/api/v1/relay/')) return;
    ws.on('framesent', (f) => collect(f.payload));
    ws.on('framereceived', (f) => collect(f.payload));
  });
  return seen;
}

function walkStrings(value: unknown, visit: (s: string) => void): void {
  if (typeof value === 'string') visit(value);
  else if (Array.isArray(value)) value.forEach((v) => walkStrings(v, visit));
  else if (value && typeof value === 'object') Object.values(value).forEach((v) => walkStrings(v, visit));
}

test.describe('Lists live editing', () => {
  test('two windows edit one list together, and the relay only sees ciphertext', async ({
    page,
    request,
    browser,
  }) => {
    const tag = Math.random().toString(36).slice(2, 8);
    const milk = `Milk ${tag}`;
    const eggs = `Eggs ${tag}`;
    const bread = `Bread ${tag}`;
    const butter = `Butter ${tag}`;

    const token = await registerAndLogin(request, page);
    const framesA = recordRelayFrames(page);

    // ── Window A creates the list and saves its first item ──────────────────
    await page.goto('/lists');
    await page.getByRole('button', { name: /new list/i }).first().click();
    await expect(page).toHaveURL(/\/lists\/editor\/?\?id=/, { timeout: 15_000 });
    const listUrl = page.url();
    const listId = new URL(listUrl).searchParams.get('id')!;
    expect(listId, 'list id must be in the URL').toBeTruthy();

    const firstSave = nextSave(page, listId);
    await addItem(page, milk);
    await firstSave;

    // ── Window B opens it ───────────────────────────────────────────────────
    const contextB = await secondDevice(browser, page.context());
    try {
      const pageB = await contextB.newPage();
      const framesB = recordRelayFrames(pageB);
      await pageB.goto(listUrl);

      await expect(itemNames(pageB)).toHaveCount(1, { timeout: SYNC_TIMEOUT });
      await expect(itemNames(pageB).first()).toHaveValue(milk);

      // Presence: each window shows the other.
      for (const p of [page, pageB]) {
        await expect(p.getByRole('group', { name: /^Also here: List Live User/ })).toBeVisible({
          timeout: SYNC_TIMEOUT,
        });
      }

      // ── Edits cross without a reload, both ways ───────────────────────────
      await addItem(pageB, eggs);
      await expect.poll(() => values(page), { timeout: SYNC_TIMEOUT }).toEqual([milk, eggs]);

      await page.getByRole('checkbox', { name: `Mark “${milk}” done` }).check();
      await expect(pageB.getByRole('checkbox', { name: `Mark “${milk}” not done` })).toBeChecked({
        timeout: SYNC_TIMEOUT,
      });

      // ── Both add an item at the same moment ───────────────────────────────
      const savedA = nextSave(page, listId);
      const savedB = nextSave(pageB, listId);
      await Promise.all([addItem(page, bread), addItem(pageB, butter)]);
      await expect
        .poll(async () => (await values(page)).sort(), { timeout: SYNC_TIMEOUT })
        .toEqual([bread, butter, eggs, milk].sort());
      await expect
        .poll(async () => JSON.stringify(await values(pageB)), { timeout: SYNC_TIMEOUT })
        .toBe(JSON.stringify(await values(page)));
      const merged = await values(page);

      // ── Both save; a fresh load shows the merged list ─────────────────────
      await Promise.all([savedA, savedB]);
      await pageB.reload();
      await expect.poll(() => values(pageB), { timeout: SYNC_TIMEOUT }).toEqual(merged);
      await expect(pageB.getByRole('checkbox', { name: `Mark “${milk}” not done` })).toBeChecked();

      // ── Nothing on the wire or on disk holds the text ─────────────────────
      const frames = [...framesA, ...framesB];
      expect(frames.length, 'the relay socket must have carried frames').toBeGreaterThan(0);
      for (const text of [milk, eggs, bread, butter]) {
        const leaked = frames.some((f) => f.includes(Buffer.from(text, 'utf8')));
        expect(leaked, `relay frames must not contain "${text}"`).toBe(false);
      }

      const stored = await request.get(`${BASE_URL}/api/v1/drive/files/${listId}`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      expect(stored.ok(), `download failed: ${stored.status()}`).toBeTruthy();
      const body = Buffer.from(await stored.body());
      for (const text of [milk, eggs, bread, butter]) {
        expect(body.includes(Buffer.from(text, 'utf8')), `stored list must not contain "${text}"`).toBe(false);
      }
    } finally {
      await contextB.close();
    }
  });
});
