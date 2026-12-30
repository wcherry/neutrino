/**
 * Sheets live editing, end to end: one spreadsheet open in two browser windows, two devices of one
 * account, as in `docs/doc-live-editing.spec.ts`.
 *
 * What it checks:
 *   1. What is entered in one window appears in the other, calculated, both ways and at once.
 *   2. An edit lands in the row it was made to, though the other window inserted a row above it.
 *   3. What somebody is typing stays theirs while the cells around it change.
 *   4. Undo takes back one's own edits only, and tabs are shared too.
 *   5. Nobody is asked about a conflict, a reload shows everything, and a file written outside live
 *      editing is taken up without losing what is entered at that moment.
 *   6. Nothing the relay carries, and nothing the server stores, holds the text entered.
 */

import { test, expect } from '../../fixtures/base';
import { setUpEncryption, waitForKeyring } from '../../fixtures/e2ee';
import type { APIRequestContext, Browser, BrowserContext, Page } from '@playwright/test';
import { randomUUID } from 'node:crypto';

const BASE_URL = 'http://localhost:9880';
const XLSX_MIME = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
const SYNC_TIMEOUT = 15_000;

async function registerAndLogin(request: APIRequestContext, page: Page): Promise<string> {
  const email = `e2e_sheet_live_${Date.now()}_${Math.random().toString(36).slice(2, 8)}@example.com`;
  const password = 'Password123!';
  const res = await request.post(`${BASE_URL}/api/v1/auth/register`, {
    data: { name: 'Sheet Live User', email, password },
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
    if (!/\/relay\/|\/sheets\/.*\/ws/.test(ws.url())) return;
    urls.push(ws.url());
    ws.on('framesent', (f) => collect(f.payload));
    ws.on('framereceived', (f) => collect(f.payload));
  });
  return { frames, urls };
}

const cell = (page: Page, ref: string) => page.locator(`[data-type="cell"][id="${ref}"]`);
const bar = (page: Page) => page.getByTestId('formula-bar-input');
const conflict = (page: Page) => page.getByText('This spreadsheet was changed somewhere else');
const saved = (page: Page, id: string) => page.waitForResponse(
  (r) => r.url().includes(`/api/v1/drive/files/${id}/autosave`) && r.ok(), { timeout: SYNC_TIMEOUT });

async function enter(page: Page, ref: string, value: string): Promise<void> {
  await cell(page, ref).click();
  await bar(page).fill(value);
  await bar(page).press('Enter');
  // Enter selects the cell below, and a selected cell shows its formula.
  await cell(page, 'E9').click();
}

async function shows(pages: Page[], cells: Record<string, string>): Promise<void> {
  for (const p of pages) {
    for (const [ref, text] of Object.entries(cells)) await expect(cell(p, ref).locator('span')).toHaveText(text, { timeout: SYNC_TIMEOUT });
  }
}

async function menu(page: Page, ref: string, item: string): Promise<void> {
  await cell(page, ref).click({ button: 'right' });
  await page.getByRole('menuitem', { name: item }).click();
}

test('two windows edit one spreadsheet together, and the server only sees ciphertext', async ({ page, request, browser }) => {
  test.setTimeout(120_000);
  const token = await registerAndLogin(request, page);
  const auth = { Authorization: `Bearer ${token}` };
  const id = randomUUID();
  const created = await request.post(`${BASE_URL}/api/v1/drive/files`, {
    headers: auth, data: { id, name: 'Shared budget.xlsx', mimeType: XLSX_MIME, folderId: null },
  });
  expect(created.ok(), await created.text()).toBeTruthy();

  const tag = Math.random().toString(36).slice(2, 8);
  const wire = recordFrames(page);
  const url = `/sheets/editor?id=${id}`;
  const sealed = saved(page, id);
  await page.goto(url);
  await sealed;
  const firstSave = saved(page, id);
  await enter(page, 'A1', `Rent${tag}`);
  await enter(page, 'B1', '100');
  await enter(page, 'B2', '200');
  await enter(page, 'B4', '=SUM(B1:B3)');
  await firstSave;

  const context = await secondDevice(browser, page.context());
  const other = await context.newPage();
  const otherWire = recordFrames(other);
  await other.goto(url);
  const both = [page, other];
  await shows(both, { A1: `Rent${tag}`, B4: '300' });

  // ── Both at once ──────────────────────────────────────────────────────────
  await Promise.all([enter(page, 'A2', `Food${tag}`), enter(other, 'B3', '50')]);
  await shows(both, { A2: `Food${tag}`, B3: '50', B4: '350' });

  // ── Typing in one window while rows move in the other ─────────────────────
  await cell(other, 'A3').click();
  await bar(other).fill(`Fun${tag}`);
  await menu(page, 'A1', 'Insert row above');
  await shows(both, { A2: `Rent${tag}`, B5: '350' });
  await bar(other).press('Enter');
  await shows(both, { A4: `Fun${tag}`, B4: '50' });
  await enter(other, 'B4', '60');
  await shows(both, { B5: '360' });

  // ── Undo takes back one's own ─────────────────────────────────────────────
  await cell(page, 'D9').click();
  await page.keyboard.press('ControlOrMeta+z');
  await shows(both, { A1: `Rent${tag}`, A3: `Fun${tag}`, B3: '60', B4: '360' });

  // ── Tabs ──────────────────────────────────────────────────────────────────
  await other.getByRole('button', { name: '+', exact: true }).click();
  await enter(other, 'A1', "='Sheet 1'!B4*2");
  await expect(page.getByText('Sheet 2', { exact: true })).toBeVisible({ timeout: SYNC_TIMEOUT });
  await shows([page], { B4: '360' });
  await enter(page, 'B2', '240');
  await shows([other], { A1: '800' });
  await other.getByText('Sheet 1', { exact: true }).click();
  await shows(both, { B4: '400' });

  // ── Both save, nobody is asked, and it is all in the file ─────────────────
  await page.waitForTimeout(6_000);
  for (const p of both) await expect(conflict(p)).toHaveCount(0);
  await page.reload();
  await shows([page], { A1: `Rent${tag}`, A2: `Food${tag}`, A3: `Fun${tag}`, B4: '400' });

  // ── The file is written by something else ─────────────────────────────────
  // The stored bytes again, as a phone or a restored version would: a new version whose live state
  // says it is an older one.
  const stored = await (await request.get(`${BASE_URL}/api/v1/drive/files/${id}`, { headers: auth })).body();
  const info = await request.get(`${BASE_URL}/api/v1/drive/files/${id}/info`, { headers: auth });
  const { contentVersion } = (await info.json()) as { contentVersion: number };
  const rewritten = await request.put(
    `${BASE_URL}/api/v1/drive/files/${id}/autosave?expectedContentVersion=${contentVersion}`,
    { headers: auth, multipart: { file: { name: 'budget.xlsx', mimeType: 'application/octet-stream', buffer: stored } } },
  );
  expect(rewritten.ok(), await rewritten.text()).toBeTruthy();
  await enter(other, 'A7', `After${tag}`);
  await shows(both, { A7: `After${tag}`, A1: `Rent${tag}`, B4: '400' });
  await enter(page, 'A8', `Again${tag}`);
  await shows(both, { A8: `Again${tag}` });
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

test('opening a saved spreadsheet does not write it again', async ({ page, request }) => {
  const token = await registerAndLogin(request, page);
  const auth = { Authorization: `Bearer ${token}` };
  const id = randomUUID();
  await request.post(`${BASE_URL}/api/v1/drive/files`, {
    headers: auth, data: { id, name: 'Quiet.xlsx', mimeType: XLSX_MIME, folderId: null },
  });
  const sealed = saved(page, id);
  await page.goto(`/sheets/editor?id=${id}`);
  await sealed;
  const save = saved(page, id);
  await enter(page, 'A1', 'hello');
  await enter(page, 'A2', '=A1&"!"');
  await save;
  const version = async () => ((await (await request.get(`${BASE_URL}/api/v1/drive/files/${id}/info`, { headers: auth })).json()) as { contentVersion: number }).contentVersion;
  await page.waitForTimeout(3_000);
  const before = await version();
  await page.reload();
  await shows([page], { A1: 'hello', A2: 'hello!' });
  // Looking around is not editing.
  await cell(page, 'A2').click();
  await cell(page, 'C5').click();
  await page.waitForTimeout(5_000);
  expect(await version()).toBe(before);
});
