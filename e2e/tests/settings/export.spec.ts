import { test, expect } from '../../fixtures/base';
import { setUpEncryption } from '../../fixtures/e2ee';
import { readZip } from '../../fixtures/zip';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import type { Page } from '@playwright/test';

const BASE_URL = 'http://localhost:9880';
const DRAWING = path.join(__dirname, '../../fixtures/sample.drawing.json');
const diagramPage = (id: string, text: string) => ({
  id, name: text, width: 800, height: 600, connectors: [], groups: [],
  shapes: [{ id: `${id}-s`, type: 'rectangle', x: 10, y: 10, width: 120, height: 60, rotation: 0, label: text, style: {}, zIndex: 0 }],
});
const DIAGRAM = { version: 1, pages: [diagramPage('p1', 'Start'), diagramPage('p2', 'Finish')] };
const DOCX = path.join(__dirname, '../../fixtures/sample.docx');

async function signIn(page: Page): Promise<void> {
  const email = `export_${Date.now()}_${Math.random().toString(36).slice(2, 6)}@example.com`;
  const password = 'Password123!';
  await page.request.post(`${BASE_URL}/api/v1/auth/register`, { data: { name: 'Export User', email, password } });
  await page.goto('/sign-in');
  await page.getByLabel('Email').fill(email);
  await page.getByLabel('Password').fill(password);
  await page.getByRole('button', { name: 'Sign in' }).click();
  await expect(page).toHaveURL(/\/drive/, { timeout: 15_000 });
  await setUpEncryption(page);
}

/** Two encrypted files in Drive, an event and a task. */
async function fill(page: Page): Promise<void> {
  await page.goto('/drive');
  const login = page.waitForRequest((r) => r.url().includes('/api/v1/') && !!r.headers().authorization);
  await page.reload();
  // The page is only listening for files once it has loaded.
  const headers = { authorization: (await login).headers().authorization };
  await expect(page.getByText('Attachments').first()).toBeVisible({ timeout: 15_000 });
  await page.locator('input[type="file"]').first().setInputFiles([
    { name: 'hello.txt', mimeType: 'text/plain', buffer: Buffer.from('Grüße aus Drive') },
    { name: 'letter.docx', mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', buffer: await readFile(DOCX) },
    { name: 'Shopping', mimeType: 'application/x-neutrino-list', buffer: Buffer.from(JSON.stringify({ version: 1, settings: { type: 'checklist' }, items: [{ id: '1', name: 'Milk' }] })) },
    { name: 'Flow', mimeType: 'application/x-neutrino-diagram', buffer: Buffer.from(JSON.stringify(DIAGRAM)) },
    { name: 'Fox', mimeType: 'application/x-neutrino-drawing', buffer: await readFile(DRAWING) },
  ]);
  await expect(page.getByText('letter.docx').first()).toBeVisible({ timeout: 20_000 });
  await expect(page.getByText('Fox').first()).toBeVisible({ timeout: 20_000 });
  await expect(page.getByText('hello.txt').first()).toBeVisible({ timeout: 20_000 });
  const event = await page.request.post(`${BASE_URL}/api/v1/calendar/events`, {
    headers, data: { title: 'Dentist', startTime: '2026-05-01T08:00:00Z', endTime: '2026-05-01T09:00:00Z', allDay: false, attendees: [] },
  });
  expect(event.ok(), await event.text()).toBeTruthy();
  const task = await page.request.post(`${BASE_URL}/api/v1/calendar/tasks`, { headers, data: { title: 'Paint the door' } });
  expect(task.ok(), await task.text()).toBeTruthy();
}

async function openExport(page: Page) {
  await page.goto('/settings?tab=account');
  return page.getByTestId('export-section');
}

test.describe('Downloading an account', () => {
  test.beforeEach(async ({ page }) => {
    await signIn(page);
    await fill(page);
  });

  test('as a ZIP holds the decrypted files, the calendar and a summary', async ({ page }) => {
    const section = await openExport(page);
    const download = page.waitForEvent('download');
    await section.getByRole('button', { name: 'Download as ZIP files' }).click();
    const file = await download;
    expect(file.suggestedFilename()).toMatch(/^Neutrino export \d{4}-\d\d-\d\d part 1\.zip$/);
    await expect(section.getByText(/Your export is finished/)).toBeVisible({ timeout: 20_000 });

    const zip = readZip(await readFile(await file.path()));
    const text = (name: string) => zip.get(name)?.toString('utf8');
    expect(text('Drive/hello.txt')).toBe('Grüße aus Drive');
    expect(zip.get('Drive/letter.docx')).toEqual(await readFile(DOCX));
    expect(text('Drive/Shopping.md')).toContain('- [ ] Milk');
    expect(text('Drive/Flow.svg')).toMatch(/<svg[^]*Start/);
    expect(text('Drive/Flow - page 2.svg')).toMatch(/<svg[^]*Finish/);
    const ora = readZip(zip.get('Drive/Fox.ora')!);
    expect(ora.get('mimetype')?.toString()).toBe('image/openraster');
    expect(ora.get('mergedimage.png')?.length).toBeGreaterThan(100);
    expect(text('Calendars/Calendar.ics')).toContain('SUMMARY:Dentist');
    expect(text('Tasks/Tasks.ics')).toContain('SUMMARY:Paint the door');
    expect(text('README.txt')).toContain('every file was saved');
    expect(text('files.csv')).toContain('Drive/letter.docx');
  });

  test('into a folder carries on after an interruption', async ({ page }) => {
    // The browser's own private folder stands in for the one a person would pick.
    await page.addInitScript(() => {
      (window as unknown as { showDirectoryPicker: unknown }).showDirectoryPicker = () => navigator.storage.getDirectory();
    });
    let blocked = 0;
    await page.route(/\/api\/v1\/drive\/files\/[0-9a-f-]+$/, async (route) => {
      if (route.request().method() !== 'GET') return route.continue();
      blocked += 1;
      return route.abort('internetdisconnected');
    });
    let section = await openExport(page);
    await section.getByRole('button', { name: 'Save to a folder' }).click();
    await expect(section.getByText('Waiting for the server…')).toBeVisible({ timeout: 20_000 });
    await section.getByRole('button', { name: 'Stop' }).click();
    await expect(section.getByText(/The export was stopped/)).toBeVisible();
    expect(blocked).toBeGreaterThan(0);

    await page.unroute(/\/api\/v1\/drive\/files\/[0-9a-f-]+$/);
    section = await openExport(page);
    await section.getByRole('button', { name: 'Save to a folder' }).click();
    await expect(section.getByText(/Your export is finished/)).toBeVisible({ timeout: 20_000 });

    const found = await page.evaluate(async () => {
      const out: Record<string, string> = {};
      type Dir = FileSystemDirectoryHandle & { entries(): AsyncIterable<[string, FileSystemHandle]> };
      async function walk(dir: Dir, at: string) {
        for await (const [name, handle] of dir.entries()) {
          if (handle.kind === 'directory') await walk(handle as Dir, `${at}${name}/`);
          else out[`${at}${name}`] = await (await (handle as FileSystemFileHandle).getFile()).text();
        }
      }
      await walk((await navigator.storage.getDirectory()) as Dir, '');
      return out;
    });
    const names = Object.keys(found);
    // One export folder, not a second beside the interrupted one, and no leftover state.
    expect(new Set(names.map((n) => n.split('/')[0])).size).toBe(1);
    expect(names.some((n) => n.endsWith('unfinished-export.json'))).toBe(false);
    expect(found[names.find((n) => n.endsWith('/Drive/hello.txt'))!]).toBe('Grüße aus Drive');
  });
});
