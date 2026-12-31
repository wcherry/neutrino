/**
 * Slides live editing, end to end: one presentation open in two browser windows, two devices of one
 * account, as in `sheets/sheet-live-editing.spec.ts`.
 *
 * What it checks:
 *   1. What is typed in one window appears in the other as it is typed, in one text box at once too.
 *   2. The slide on screen stays the one it was when somebody adds a slide before it.
 *   3. Nobody is asked about a conflict, a reload shows everything, and a file written outside live
 *      editing is taken up without losing what is typed at that moment.
 *   4. Nothing the relay carries, and nothing the server stores, holds the text typed.
 */

import { test, expect } from '../../fixtures/base';
import { setUpEncryption, waitForKeyring } from '../../fixtures/e2ee';
import type { APIRequestContext, Browser, BrowserContext, Page } from '@playwright/test';
import { randomUUID } from 'node:crypto';

const BASE_URL = 'http://localhost:9880';
const PPTX_MIME = 'application/vnd.openxmlformats-officedocument.presentationml.presentation';
const SYNC_TIMEOUT = 15_000;

async function registerAndLogin(request: APIRequestContext, page: Page): Promise<string> {
  const email = `e2e_slide_live_${Date.now()}_${Math.random().toString(36).slice(2, 8)}@example.com`;
  const password = 'Password123!';
  const res = await request.post(`${BASE_URL}/api/v1/auth/register`, {
    data: { name: 'Slide Live User', email, password },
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
    if (!/\/relay\/|\/slides\/.*\/ws/.test(ws.url())) return;
    urls.push(ws.url());
    ws.on('framesent', (f) => collect(f.payload));
    ws.on('framereceived', (f) => collect(f.payload));
  });
  return { frames, urls };
}

const conflict = (page: Page) => page.getByText('This presentation was changed somewhere else');
const saved = (page: Page, id: string) => page.waitForResponse(
  (r) => r.url().includes(`/api/v1/drive/files/${id}/autosave`) && r.ok(), { timeout: SYNC_TIMEOUT });
const canvas = (page: Page) => page.locator('[data-slide-canvas]');
const box = (page: Page) => canvas(page).locator('textarea');
const notes = (page: Page) => page.getByPlaceholder('Add speaker notes for this slide…');
const thumbs = (page: Page) => page.locator('[data-slide-index]');

async function create(request: APIRequestContext, token: string, page: Page, name: string): Promise<string> {
  const id = randomUUID();
  const created = await request.post(`${BASE_URL}/api/v1/drive/files`, {
    headers: { Authorization: `Bearer ${token}` }, data: { id, name, mimeType: PPTX_MIME, folderId: null },
  });
  expect(created.ok(), await created.text()).toBeTruthy();
  const sealed = saved(page, id);
  await page.goto(`/slides/editor?id=${id}`);
  await sealed;
  return id;
}

test('two windows edit one presentation together, and the server only sees ciphertext', async ({ page, request, browser }) => {
  test.setTimeout(120_000);
  const token = await registerAndLogin(request, page);
  const auth = { Authorization: `Bearer ${token}` };
  const tag = Math.random().toString(36).slice(2, 8);
  const wire = recordFrames(page);
  const id = await create(request, token, page, 'Shared deck.pptx');

  const context = await secondDevice(browser, page.context());
  const other = await context.newPage();
  const otherWire = recordFrames(other);
  await other.goto(`/slides/editor?id=${id}`);
  const both = [page, other];
  for (const p of both) await expect(canvas(p).getByText('Click to add title')).toBeVisible({ timeout: SYNC_TIMEOUT });

  // ── One text box, both typing ─────────────────────────────────────────────
  await canvas(page).getByText('Click to add title').dblclick();
  await box(page).fill(`Plan ${tag}`);
  await expect(canvas(other).getByText(`Plan ${tag}`)).toBeVisible({ timeout: SYNC_TIMEOUT });
  await canvas(other).getByText(`Plan ${tag}`).dblclick();
  await box(other).press('End');
  await box(page).press('Home');
  await Promise.all([box(page).pressSequentially('Our ', { delay: 60 }), box(other).pressSequentially(' for 2027', { delay: 60 })]);
  for (const p of both) {
    await expect(box(p)).toHaveValue(`Our Plan ${tag} for 2027`, { timeout: SYNC_TIMEOUT });
    await box(p).press('Escape');
  }

  // ── A slide added before the one the other is on ──────────────────────────
  await other.getByTitle('Add slide').click();
  await expect(thumbs(page)).toHaveCount(2, { timeout: SYNC_TIMEOUT });
  await notes(other).pressSequentially(`Second ${tag}`);
  await page.getByTitle('Duplicate slide').click();
  await expect(thumbs(other)).toHaveCount(3, { timeout: SYNC_TIMEOUT });
  await expect(notes(other)).toHaveValue(`Second ${tag}`);
  await notes(other).press('End');
  await notes(other).pressSequentially(' too');
  await thumbs(page).nth(2).click();
  await expect(notes(page)).toHaveValue(`Second ${tag} too`, { timeout: SYNC_TIMEOUT });

  // ── Both save, nobody is asked, and it is all in the file ─────────────────
  await page.waitForTimeout(6_000);
  for (const p of both) await expect(conflict(p)).toHaveCount(0);
  await page.reload();
  await expect(thumbs(page)).toHaveCount(3, { timeout: SYNC_TIMEOUT });
  await expect(canvas(page).getByText(`Our Plan ${tag} for 2027`)).toBeVisible();
  await thumbs(page).nth(2).click();
  await expect(notes(page)).toHaveValue(`Second ${tag} too`);

  // ── The file is written by something else ─────────────────────────────────
  // The stored bytes again, as a phone or a restored version would: a new version whose live state
  // says it is an older one.
  const stored = await (await request.get(`${BASE_URL}/api/v1/drive/files/${id}`, { headers: auth })).body();
  const info = await request.get(`${BASE_URL}/api/v1/drive/files/${id}/info`, { headers: auth });
  const { contentVersion } = (await info.json()) as { contentVersion: number };
  const rewritten = await request.put(
    `${BASE_URL}/api/v1/drive/files/${id}/autosave?expectedContentVersion=${contentVersion}`,
    { headers: auth, multipart: { file: { name: 'deck.pptx', mimeType: 'application/octet-stream', buffer: stored } } },
  );
  expect(rewritten.ok(), await rewritten.text()).toBeTruthy();
  await notes(other).press('End');
  await notes(other).pressSequentially(', after');
  for (const p of both) await expect(notes(p)).toHaveValue(`Second ${tag} too, after`, { timeout: SYNC_TIMEOUT });
  await notes(page).press('End');
  await notes(page).pressSequentially(', again');
  for (const p of both) await expect(notes(p)).toHaveValue(`Second ${tag} too, after, again`, { timeout: SYNC_TIMEOUT });
  for (const p of both) await expect(conflict(p)).toHaveCount(0);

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

test('opening a saved presentation does not write it again', async ({ page, request }) => {
  const token = await registerAndLogin(request, page);
  const auth = { Authorization: `Bearer ${token}` };
  const id = await create(request, token, page, 'Quiet.pptx');
  const save = saved(page, id);
  await notes(page).fill('hello');
  await save;
  const version = async () => ((await (await request.get(`${BASE_URL}/api/v1/drive/files/${id}/info`, { headers: auth })).json()) as { contentVersion: number }).contentVersion;
  await page.waitForTimeout(3_000);
  const before = await version();
  await page.reload();
  await expect(notes(page)).toHaveValue('hello', { timeout: SYNC_TIMEOUT });
  // Looking around is not editing.
  await canvas(page).getByText('Click to add title').click();
  await canvas(page).getByText('Click to add title').dblclick();
  await box(page).press('Escape');
  await page.waitForTimeout(5_000);
  expect(await version()).toBe(before);
});
