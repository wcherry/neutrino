/** Preview pictures are sealed with their file's key (#383), and still show in Drive. */

import { test, expect } from '../../fixtures/base';
import { setUpEncryption } from '../../fixtures/e2ee';
import type { APIRequestContext, Page } from '@playwright/test';

const API = 'http://localhost:9880/api/v1';

async function start(request: APIRequestContext, page: Page): Promise<Record<string, string>> {
  const email = `thumbs_${Date.now()}_${Math.random().toString(36).slice(2, 8)}@example.com`;
  const password = 'Password123!';
  const res = await request.post(`${API}/auth/register`, { data: { name: 'Thumbs', email, password } });
  expect(res.ok(), await res.text()).toBeTruthy();
  await page.goto('/sign-in');
  await page.getByLabel('Email').fill(email);
  await page.getByLabel('Password').fill(password);
  await page.getByRole('button', { name: 'Sign in' }).click();
  await expect(page).toHaveURL(/\/drive/, { timeout: 15_000 });
  await setUpEncryption(page);
  const token = await page.evaluate(() => localStorage.getItem('access_token'));
  return { Authorization: `Bearer ${token}` };
}

/** Uploads a red picture through the upload dialog, and answers its file ID. */
async function uploadPicture(request: APIRequestContext, page: Page, headers: Record<string, string>) {
  await page.goto('/drive');
  await page.getByRole('button', { name: 'Create new item' }).click();
  await page.getByRole('menuitem', { name: 'Upload' }).click();
  const dialog = page.getByRole('dialog', { name: 'Upload files' });
  const dataTransfer = await page.evaluateHandle(async () => {
    const canvas = Object.assign(document.createElement('canvas'), { width: 300, height: 200 });
    const ctx = canvas.getContext('2d')!;
    ctx.fillStyle = 'red';
    ctx.fillRect(0, 0, 300, 200);
    const blob = await new Promise<Blob>((done) => canvas.toBlob((b) => done(b!)));
    const dt = new DataTransfer();
    dt.items.add(new File([blob], 'red.png', { type: 'image/png' }));
    return dt;
  });
  await dialog.getByRole('button', { name: 'Drag & drop files here' }).dispatchEvent('drop', { dataTransfer });
  await expect(dialog.locator('[role="progressbar"]')).toHaveAttribute('aria-valuenow', '100', { timeout: 30_000 });
  await page.getByRole('button', { name: 'Done' }).click();
  const list = await (await request.get(`${API}/drive/files`, { headers })).json() as { files: { id: string; name: string }[] };
  return list.files.find((f) => f.name === 'red.png')!.id;
}

/** Whether a picture 300 by 200 is showing on the page, whatever its size there. */
function showsPicture(page: Page) {
  return expect.poll(() => page.evaluate(() =>
    [...document.querySelectorAll('img')].some((i) => i.naturalWidth > 0 && Math.abs(i.naturalWidth / i.naturalHeight - 1.5) < 0.02),
  ), { timeout: 15_000 }).toBe(true);
}

test('an uploaded picture shows in Drive, and its thumbnail is sealed on the server', async ({ page, request }) => {
  const headers = await start(request, page);
  const id = await uploadPicture(request, page, headers);
  await page.reload();
  await showsPicture(page);
  const stored = await request.get(`${API}/drive/files/${id}/thumbnail`, { headers });
  expect((await stored.body()).subarray(0, 4).toString()).toBe('NTH1');
});

test('a readable thumbnail from an older app is sealed in the background', async ({ page, request }) => {
  test.setTimeout(90_000);
  const headers = await start(request, page);
  const id = await uploadPicture(request, page, headers);
  const picture = await page.evaluate(async () => {
    const canvas = Object.assign(document.createElement('canvas'), { width: 300, height: 200 });
    return canvas.toDataURL('image/jpeg').split(',')[1]!;
  });
  const url = `${API}/drive/files/${id}/thumbnail`;
  const put = await request.put(url, { headers: { ...headers, 'Content-Type': 'image/jpeg' }, data: Buffer.from(picture, 'base64') });
  expect(put.ok(), await put.text()).toBeTruthy();
  const start4 = async () => (await (await request.get(url, { headers })).body()).subarray(0, 4).toString('latin1');
  expect(await start4()).not.toBe('NTH1');

  await page.reload();
  await expect.poll(start4, { timeout: 45_000 }).toBe('NTH1');
  await page.reload();
  await showsPicture(page);
});
