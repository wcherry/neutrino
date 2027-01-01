/** Memories and the map show real thumbnails, and a locked photo leaves the library (#372). */

import { test, expect } from '../../fixtures/base';
import { setUpEncryption } from '../../fixtures/e2ee';

const BASE_URL = 'http://localhost:9880';
const PASSWORD = 'Password123!';

test('memories and the map show the picture, until it is locked', async ({ page, request }) => {
  const email = `e2e_locked_${Date.now()}_${Math.random().toString(36).slice(2, 8)}@example.com`;
  const registered = await request.post(`${BASE_URL}/api/v1/auth/register`, {
    data: { name: 'Locked Photos User', email, password: PASSWORD },
  });
  expect(registered.ok()).toBeTruthy();
  await page.goto('/sign-in');
  await page.getByLabel('Email').fill(email);
  await page.getByLabel('Password').fill(PASSWORD);
  await page.getByRole('button', { name: 'Sign in' }).click();
  await expect(page).toHaveURL(/\/drive/, { timeout: 15_000 });
  await setUpEncryption(page);

  await page.goto('/photos');
  const jpeg = await page.evaluate(() => {
    const canvas = document.createElement('canvas');
    canvas.width = canvas.height = 20;
    canvas.getContext('2d')!.fillRect(0, 0, 20, 20);
    return canvas.toDataURL('image/jpeg').split(',')[1];
  });
  const saved = page.waitForResponse(
    (r) => r.url().endsWith('/api/v1/photos') && r.request().method() === 'POST',
  );
  const chooser = page.waitForEvent('filechooser');
  await page.getByRole('button', { name: 'Upload Photos', exact: true }).click();
  await (await chooser).setFiles([
    { name: 'secret.jpg', mimeType: 'image/jpeg', buffer: Buffer.from(jpeg, 'base64') },
  ]);
  const { id } = (await (await saved).json()) as { id: string };

  const token = await page.evaluate(() => localStorage.getItem('access_token'));
  const headers = { Authorization: `Bearer ${token}` };
  const taken = new Date();
  // Four, so that 29 February has one.
  taken.setUTCFullYear(taken.getUTCFullYear() - 4);
  const dated = await request.patch(`${BASE_URL}/api/v1/photos/${id}`, {
    headers,
    data: { captureDate: taken.toISOString() },
  });
  expect(dated.ok()).toBeTruthy();
  const placed = await request.patch(`${BASE_URL}/api/v1/photos/${id}/metadata`, {
    headers,
    data: { latitude: 48.8, longitude: 2.3 },
  });
  expect(placed.ok()).toBeTruthy();

  await page.goto('/photos/map');
  await page.locator('.leaflet-marker-icon').click();
  await expect(page.locator('.leaflet-popup img')).toBeVisible();

  await page.goto('/photos');
  await page.getByRole('button', { name: 'Memories' }).click();
  const memory = page.locator('[class*="memoriesThumb"] img');
  await expect(memory).toBeVisible();
  await expect.poll(() => memory.evaluate((img: HTMLImageElement) => img.naturalWidth)).toBeGreaterThan(0);

  const pin = { headers, data: { pin: '2468' } };
  expect((await request.post(`${BASE_URL}/api/v1/photos/locked-folder/setup`, pin)).ok()).toBeTruthy();
  expect((await request.put(`${BASE_URL}/api/v1/photos/${id}/lock`, { headers })).ok()).toBeTruthy();

  await page.reload();
  await expect(page.getByText('Drop photos here or click to upload')).toBeVisible();
  await page.getByRole('button', { name: 'Memories' }).click();
  await expect(page.getByText('No memories yet.', { exact: false })).toBeVisible();
  await page.goto('/drive');
  await expect(page.getByRole('button', { name: 'User menu' })).toBeVisible();
  await expect(page.getByText('secret.jpg')).toHaveCount(0);
});
