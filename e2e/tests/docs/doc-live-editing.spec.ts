/**
 * Docs live editing, end to end: one document open in two browser windows.
 *
 * As in `diagrams/diagram-live-editing.spec.ts`, the two windows are two devices of one account.
 *
 * What it checks:
 *   1. Text typed in one window appears in the other without a reload, both ways, and text typed in
 *      both at the same moment all stays.
 *   2. Undo in one window leaves the other's text alone.
 *   3. Nobody is asked about a conflict, and a reload shows everything.
 *   4. When the file is written outside live editing, both windows move to it by themselves, and
 *      what is typed at that moment is not lost.
 *   5. Nothing the relay carries, and nothing the server stores, holds the text typed.
 */

import { test, expect } from '../../fixtures/base';
import { setUpEncryption, waitForKeyring } from '../../fixtures/e2ee';
import type { APIRequestContext, Browser, BrowserContext, Page } from '@playwright/test';
import { randomUUID } from 'node:crypto';

const BASE_URL = 'http://localhost:9880';
const DOCX_MIME = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
const SYNC_TIMEOUT = 15_000;

async function registerAndLogin(request: APIRequestContext, page: Page): Promise<string> {
  const email = `e2e_doc_live_${Date.now()}_${Math.random().toString(36).slice(2, 8)}@example.com`;
  const password = 'Password123!';
  const res = await request.post(`${BASE_URL}/api/v1/auth/register`, {
    data: { name: 'Doc Live User', email, password },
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
    if (!/\/relay\/|\/docs\/.*\/ws/.test(ws.url())) return;
    urls.push(ws.url());
    ws.on('framesent', (f) => collect(f.payload));
    ws.on('framereceived', (f) => collect(f.payload));
  });
  return { frames, urls };
}

const editorOf = (page: Page) => page.locator('.ProseMirror').first();
const conflict = (page: Page) => page.getByText('This document was changed somewhere else');
const saved = (page: Page, id: string) => page.waitForResponse(
  (r) => r.url().includes(`/api/v1/drive/files/${id}/autosave`) && r.ok(), { timeout: SYNC_TIMEOUT });

/** Type a paragraph of its own at the end (or the start) of the document. */
async function typeLine(page: Page, text: string, where: 'End' | 'Home' = 'End'): Promise<void> {
  await editorOf(page).click();
  await page.keyboard.press(`ControlOrMeta+${where === 'End' ? 'ArrowDown' : 'ArrowUp'}`);
  await page.keyboard.press(`ControlOrMeta+${where}`);
  if (where === 'End') await page.keyboard.press('Enter');
  await page.keyboard.type(text, { delay: 15 });
  if (where === 'Home') await page.keyboard.press('Enter');
}

test('two windows edit one document together, and the server only sees ciphertext', async ({ page, request, browser }) => {
  test.setTimeout(120_000);
  const token = await registerAndLogin(request, page);
  const auth = { Authorization: `Bearer ${token}` };
  const id = randomUUID();
  const created = await request.post(`${BASE_URL}/api/v1/drive/files`, {
    headers: auth, data: { id, name: 'Shared document.docx', mimeType: DOCX_MIME, folderId: null },
  });
  expect(created.ok(), await created.text()).toBeTruthy();

  const tag = Math.random().toString(36).slice(2, 8);
  const [first, left, right, late] = ['First', 'Left', 'Right', 'Late'].map((n) => `${n}${tag}`);
  const wire = recordFrames(page);
  const url = `/docs/editor?id=${id}`;

  const sealed = saved(page, id);
  await page.goto(url);
  await sealed;
  const firstSave = saved(page, id);
  await typeLine(page, first);
  await firstSave;

  const context = await secondDevice(browser, page.context());
  const other = await context.newPage();
  const otherWire = recordFrames(other);
  await other.goto(url);
  await expect(editorOf(other)).toContainText(first, { timeout: SYNC_TIMEOUT });

  // ── Both at once ──────────────────────────────────────────────────────────
  await Promise.all([typeLine(page, left, 'Home'), typeLine(other, right)]);
  for (const p of [page, other]) {
    for (const text of [first, left, right]) await expect(editorOf(p)).toContainText(text, { timeout: SYNC_TIMEOUT });
  }

  // ── In the same place ─────────────────────────────────────────────────────
  // The other's cursor right in front of the word used to send letters to the start of it.
  await other.keyboard.press('ControlOrMeta+ArrowUp');
  await page.waitForTimeout(300);
  await page.keyboard.press('ControlOrMeta+ArrowUp');
  for (const word of ['Leftmost', 'Together']) {
    await page.keyboard.type(`${word} `, { delay: 16 });
    await expect(editorOf(other)).toContainText(word, { timeout: SYNC_TIMEOUT });
  }

  // ── Undo takes back one's own ─────────────────────────────────────────────
  await page.waitForTimeout(700); // past the time in which edits are one step
  await typeLine(page, late);
  await expect(editorOf(other)).toContainText(late, { timeout: SYNC_TIMEOUT });
  await page.keyboard.press('ControlOrMeta+z');
  await expect(editorOf(other)).not.toContainText(late, { timeout: SYNC_TIMEOUT });
  for (const p of [page, other]) await expect(editorOf(p)).toContainText(right);

  // ── Both save, nobody is asked, and it is all in the file ─────────────────
  await page.waitForTimeout(6_000);
  for (const p of [page, other]) await expect(conflict(p)).toHaveCount(0);
  await page.reload();
  for (const text of [first, left, right]) await expect(editorOf(page)).toContainText(text, { timeout: SYNC_TIMEOUT });

  // ── The file is written by something else ─────────────────────────────────
  // The stored bytes again, as a restored version or a synced folder would: a new version whose
  // live state says it is an older one.
  const stored = await (await request.get(`${BASE_URL}/api/v1/drive/files/${id}`, { headers: auth })).body();
  const info = await request.get(`${BASE_URL}/api/v1/drive/files/${id}/info`, { headers: auth });
  const { contentVersion } = (await info.json()) as { contentVersion: number };
  const rewritten = await request.put(
    `${BASE_URL}/api/v1/drive/files/${id}/autosave?expectedContentVersion=${contentVersion}`,
    { headers: auth, multipart: { file: { name: 'document.docx', mimeType: 'application/octet-stream', buffer: stored } } },
  );
  expect(rewritten.ok(), await rewritten.text()).toBeTruthy();
  const after = `After${tag}`;
  await typeLine(other, after);
  for (const p of [page, other]) {
    for (const text of [first, right, after]) await expect(editorOf(p)).toContainText(text, { timeout: SYNC_TIMEOUT });
    await expect(conflict(p)).toHaveCount(0);
  }
  // Once each: the old and the new live document were not added together.
  for (const p of [page, other]) expect((await editorOf(p).innerText()).split(first)).toHaveLength(2);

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

test('opening a saved document does not write it again', async ({ page, request }) => {
  const token = await registerAndLogin(request, page);
  const auth = { Authorization: `Bearer ${token}` };
  const id = randomUUID();
  await request.post(`${BASE_URL}/api/v1/drive/files`, {
    headers: auth, data: { id, name: 'Quiet.docx', mimeType: DOCX_MIME, folderId: null },
  });
  const sealed = saved(page, id);
  await page.goto(`/docs/editor?id=${id}`);
  await sealed;
  const save = saved(page, id);
  await typeLine(page, 'hello');
  await save;
  const version = async () => ((await (await request.get(`${BASE_URL}/api/v1/drive/files/${id}/info`, { headers: auth })).json()) as { contentVersion: number }).contentVersion;
  await page.waitForTimeout(3_000);
  const before = await version();
  await page.reload();
  await expect(editorOf(page)).toContainText('hello', { timeout: SYNC_TIMEOUT });
  await page.waitForTimeout(5_000);
  expect(await version()).toBe(before);
});
