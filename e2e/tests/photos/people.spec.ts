/**
 * The people in somebody's photos: found in the browser, named, and kept where the server cannot
 * read them (#392, agent_docs/faces-on-device.md).
 */

import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { test, expect } from '../../fixtures/base';
import { setUpEncryption } from '../../fixtures/e2ee';

const BASE_URL = 'http://localhost:9880';
const PASSWORD = 'Password123!';
/** Three people in costume, from the face library's own examples. */
const PICTURE = path.resolve(__dirname, '../../../web/apps/web/node_modules/@vladmandic/face-api/demo/sample1.jpg');

test('people are found on the device and named, and the server is told neither', async ({ page, request }) => {
  test.skip(!existsSync(PICTURE), 'needs the web dependencies for a photo of people');
  test.setTimeout(240_000); // Without a graphics chip the first picture takes a while.
  const email = `e2e_people_${Date.now()}_${Math.random().toString(36).slice(2, 8)}@example.com`;
  const registered = await request.post(`${BASE_URL}/api/v1/auth/register`, {
    data: { name: 'People User', email, password: PASSWORD },
  });
  expect(registered.ok()).toBeTruthy();
  await page.goto('/sign-in');
  await page.getByLabel('Email').fill(email);
  await page.getByLabel('Password').fill(PASSWORD);
  await page.getByRole('button', { name: 'Sign in' }).click();
  await expect(page).toHaveURL(/\/drive/, { timeout: 15_000 });
  await setUpEncryption(page);

  await page.goto('/photos');
  // The same people again in another light and at another size.
  const whole = readFileSync(PICTURE).toString('base64');
  const [first, second] = await page.evaluate(async (b64) => {
    const img = new Image();
    img.src = `data:image/jpeg;base64,${b64}`;
    await img.decode();
    return [1, 0.7].map((scale) => {
      const canvas = document.createElement('canvas');
      canvas.width = img.width * scale;
      canvas.height = img.height * scale;
      const ctx = canvas.getContext('2d')!;
      if (scale < 1) ctx.filter = 'brightness(1.4) contrast(0.8)';
      ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
      return canvas.toDataURL('image/jpeg').split(',')[1];
    });
  }, whole);
  for (const [name, b64] of [['one.jpg', first], ['two.jpg', second]] as const) {
    const saved = page.waitForResponse((r) => r.url().endsWith('/api/v1/photos') && r.request().method() === 'POST');
    await page.locator('#main-content input[type=file]').setInputFiles({ name, mimeType: 'image/jpeg', buffer: Buffer.from(b64, 'base64') });
    await saved;
  }

  // Everything that leaves the browser from here on.
  const sent: string[] = [];
  page.on('request', (r) => sent.push(`${r.url()} ${r.postDataBuffer()?.toString('latin1') ?? ''}`));

  await page.getByRole('button', { name: 'People', exact: true }).click();
  await page.getByRole('button', { name: 'Find people' }).click();
  const cards = page.getByRole('button', { name: /^Unknown person 2 photos$/ });
  await expect(cards).toHaveCount(3, { timeout: 180_000 });

  await cards.first().click();
  await page.getByTitle('Rename').click();
  await page.getByPlaceholder('Enter a name').fill('Rosalind');
  const kept = page.waitForResponse((r) => r.url().includes('/photos/people/document') && r.request().method() === 'PUT' && r.ok());
  await page.getByTitle('Save name').click();
  await kept;
  await expect(page.getByRole('button', { name: 'Rosalind 2 photos' })).toBeVisible();
  // A preference and the sealed document were saved; a name or a face's numbers were not.
  expect(sent.some((r) => r.includes('/photos/people/document'))).toBe(true);
  expect(sent.filter((r) => /Rosalind|"faces"|"print"/.test(r))).toEqual([]);

  // Read back from the server and opened again.
  await page.reload();
  await page.getByRole('button', { name: 'People', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Rosalind 2 photos' })).toBeVisible({ timeout: 20_000 });
  await page.screenshot({ path: process.env.PEOPLE_SHOT ?? 'test-results/people.png' });
  await expect(page.getByRole('status').filter({ hasText: 'Looking' })).toHaveCount(0);
});
