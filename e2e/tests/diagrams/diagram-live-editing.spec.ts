/**
 * Diagrams live editing, end to end: one diagram open in two browser windows.
 *
 * As in `lists/list-live-editing.spec.ts`, the two windows are two devices of one account: the
 * second gets the first one's sign-in and keyring by copying its storage state.
 *
 * What it checks:
 *   1. An edit in one window appears in the other without a reload, both ways, and edits made in
 *      both at the same moment all stay.
 *   2. Undo in one window leaves the other's shape alone.
 *   3. Nobody is asked about a conflict, and a reload shows everything.
 *   4. When the file is written outside live editing, both windows move to it by themselves.
 *   5. Nothing the relay carries, and nothing the server stores, holds the text typed.
 */

import { test, expect } from '../../fixtures/base';
import { setUpEncryption, waitForKeyring } from '../../fixtures/e2ee';
import type { APIRequestContext, Browser, BrowserContext, Page } from '@playwright/test';
import { randomUUID } from 'node:crypto';

const BASE_URL = 'http://localhost:9880';
const SYNC_TIMEOUT = 15_000;

async function registerAndLogin(request: APIRequestContext, page: Page): Promise<string> {
  const email = `e2e_diagram_live_${Date.now()}_${Math.random().toString(36).slice(2, 8)}@example.com`;
  const password = 'Password123!';
  const res = await request.post(`${BASE_URL}/api/v1/auth/register`, {
    data: { name: 'Diagram Live User', email, password },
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
  const me = await request.get(`${BASE_URL}/api/v1/auth/me`, { headers: { Authorization: `Bearer ${token}` } });
  await waitForKeyring(page, ((await me.json()) as { id: string }).id);
  return token;
}

async function secondDevice(browser: Browser, first: BrowserContext): Promise<BrowserContext> {
  return browser.newContext({ storageState: await first.storageState({ indexedDB: true }), baseURL: BASE_URL });
}

/** Everything the page sends or receives on a live-editing socket, with base64 fields decoded. */
function recordFrames(page: Page): { frames: Buffer[]; urls: string[] } {
  const frames: Buffer[] = [];
  const urls: string[] = [];
  const collect = (payload: string | Buffer) => {
    const raw = payload.toString();
    frames.push(Buffer.from(raw));
    for (const [text] of raw.matchAll(/[A-Za-z0-9+/=]{16,}/g)) frames.push(Buffer.from(text, 'base64'));
  };
  page.on('websocket', (ws) => {
    if (!/\/relay\/|\/diagrams\/.*\/ws/.test(ws.url())) return;
    urls.push(ws.url());
    ws.on('framesent', (f) => collect(f.payload));
    ws.on('framereceived', (f) => collect(f.payload));
  });
  return { frames, urls };
}

const label = (page: Page, text: string) => page.locator('svg text').filter({ hasText: text });
const conflict = (page: Page) => page.getByText('This diagram was changed somewhere else');

/** Add a shape from the panel, then name it as a double click does. */
async function addLabelled(page: Page, shape: string, text: string): Promise<void> {
  await page.getByTitle(shape, { exact: true }).first().click();
  // Sent to the shape itself: new shapes land on top of each other.
  await label(page, shape).last().dispatchEvent('dblclick');
  const field = page.locator('input:focus');
  await field.fill(text);
  await field.press('Enter');
  await expect(label(page, text).first()).toBeVisible();
}

const saved = (page: Page, id: string) => page.waitForResponse(
  (r) => r.url().includes(`/api/v1/drive/files/${id}/autosave`) && r.ok(), { timeout: SYNC_TIMEOUT });

test('two windows edit one diagram together, and the server only sees ciphertext', async ({ page, request, browser }) => {
  test.setTimeout(120_000);
  const token = await registerAndLogin(request, page);
  const auth = { Authorization: `Bearer ${token}` };
  const id = randomUUID();
  const created = await request.post(`${BASE_URL}/api/v1/drive/files`, {
    headers: auth, data: { id, name: 'Shared diagram', mimeType: 'application/x-neutrino-diagram', folderId: null },
  });
  expect(created.ok()).toBeTruthy();

  const tag = Math.random().toString(36).slice(2, 8);
  const [first, left, right, late] = ['First', 'Left', 'Right', 'Late'].map((n) => `${n}${tag}`);
  const wire = recordFrames(page);
  const url = `/diagrams/editor?id=${id}`;

  const sealed = saved(page, id);
  await page.goto(url);
  await sealed;
  const firstSave = saved(page, id);
  await addLabelled(page, 'Rectangle', first);
  await firstSave;

  const context = await secondDevice(browser, page.context());
  const other = await context.newPage();
  const otherWire = recordFrames(other);
  await other.goto(url);
  await expect(label(other, first).first()).toBeVisible({ timeout: SYNC_TIMEOUT });

  // ── Both at once ──────────────────────────────────────────────────────────
  await Promise.all([addLabelled(page, 'Ellipse', left), addLabelled(other, 'Diamond', right)]);
  for (const p of [page, other]) {
    for (const text of [first, left, right]) await expect(label(p, text).first()).toBeVisible({ timeout: SYNC_TIMEOUT });
  }

  // ── Undo takes back one's own ─────────────────────────────────────────────
  await page.waitForTimeout(600); // past the time in which edits are one step
  await addLabelled(page, 'Triangle', late);
  await expect(label(other, late).first()).toBeVisible({ timeout: SYNC_TIMEOUT });
  await page.getByTitle('Undo (⌘Z)').click();
  await expect(label(other, late)).toHaveCount(0, { timeout: SYNC_TIMEOUT });
  for (const p of [page, other]) await expect(label(p, right).first()).toBeVisible();

  // ── Both save, nobody is asked, and it is all in the file ─────────────────
  await page.waitForTimeout(6_000);
  for (const p of [page, other]) await expect(conflict(p)).toHaveCount(0);
  await page.reload();
  for (const text of [first, left, right]) await expect(label(page, text).first()).toBeVisible({ timeout: SYNC_TIMEOUT });

  // ── The file is written by something else ─────────────────────────────────
  // The stored bytes again, as a restored version or a synced folder would: a new version whose
  // live state says it is an older one.
  const stored = await (await request.get(`${BASE_URL}/api/v1/drive/files/${id}`, { headers: auth })).body();
  const info = async () => (await (await request.get(`${BASE_URL}/api/v1/drive/files/${id}/info`, { headers: auth })).json()) as { contentVersion: number };
  const { contentVersion } = await info();
  const rewritten = await request.put(
    `${BASE_URL}/api/v1/drive/files/${id}/autosave?expectedContentVersion=${contentVersion}`,
    { headers: auth, multipart: { file: { name: 'diagram.json', mimeType: 'application/octet-stream', buffer: stored } } },
  );
  expect(rewritten.ok(), await rewritten.text()).toBeTruthy();
  const after = `After${tag}`;
  await addLabelled(other, 'Hexagon', after);
  for (const p of [page, other]) {
    for (const text of [first, right, after]) await expect(label(p, text).first()).toBeVisible({ timeout: SYNC_TIMEOUT });
    await expect(conflict(p)).toHaveCount(0);
  }

  // ── Ciphertext only ───────────────────────────────────────────────────────
  for (const { frames, urls } of [wire, otherWire]) {
    expect(urls.length).toBeGreaterThan(0);
    expect(urls.every((u) => u.includes('/relay/'))).toBe(true);
    expect(frames.length).toBeGreaterThan(4);
    expect(Buffer.concat(frames).includes(tag)).toBe(false);
  }
  const final = await (await request.get(`${BASE_URL}/api/v1/drive/files/${id}`, { headers: auth })).body();
  expect(final.includes(tag)).toBe(false);
  await context.close();
});
