/**
 * The page policy (agent_docs/security-headers.md) blocks foreign code, and doesn't get in the way of
 * the previews that need the most from it. Every other test fails if a page breaks it; see
 * `fixtures/base.ts`.
 */
import * as fs from 'fs';
import * as path from 'path';
import { test as plain } from '@playwright/test';
import { test, expect } from '../../fixtures/base';
import { setUpEncryption } from '../../fixtures/e2ee';

// Not the shared fixture: these break the policy on purpose.
plain('a page runs no script it was not built with', async ({ page }) => {
  await page.goto('/sign-in');
  await expect(page.getByLabel('Email')).toBeVisible();
  const ran = await page.evaluate(async () => {
    const w = window as unknown as { ran: string[] };
    w.ran = [];
    const inline = document.createElement('script');
    inline.textContent = 'window.ran.push("inline")';
    document.head.append(inline);
    const box = document.createElement('div');
    box.innerHTML = '<img src="data:," onerror="window.ran.push(\'handler\')">';
    document.body.append(box);
    // Code from text, run later: within this call the test's own tool lifts the ban.
    setTimeout('window.ran.push("eval")', 0);
    // A file somebody uploaded is on this site as well.
    const outcome = await new Promise((resolve) => {
      const script = document.createElement('script');
      script.src = '/api/v1/auth/signup-policy';
      script.onload = () => resolve('loaded');
      script.onerror = () => resolve('refused');
      document.head.append(script);
    });
    await new Promise((resolve) => setTimeout(resolve, 200));
    return [...w.ran, outcome];
  });
  expect(ran).toEqual(['refused']);
});

test('HEIC photos and PDFs open', async ({ page, request }) => {
  const email = `policy_${Date.now()}_${Math.random().toString(36).slice(2, 8)}@example.com`;
  const res = await request.post('http://localhost:9880/api/v1/auth/register', {
    data: { name: 'Policy', email, password: 'Password123!' },
  });
  expect(res.ok()).toBeTruthy();
  await page.goto('/sign-in');
  await page.getByLabel('Email').fill(email);
  await page.getByLabel('Password').fill('Password123!');
  await page.getByRole('button', { name: 'Sign in' }).click();
  await expect(page).toHaveURL(/\/drive/, { timeout: 15_000 });
  await setUpEncryption(page);

  const pdf = '%PDF-1.4\n1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj\n2 0 obj<</Type/Pages/Kids[]/Count 0>>endobj\ntrailer<</Root 1 0 R>>\n%%EOF';
  const files = [
    { name: 'photo.heic', type: 'image/heic', bytes: [...fs.readFileSync(path.join(__dirname, '../../fixtures/sample.heic'))] },
    { name: 'paper.pdf', type: 'application/pdf', bytes: [...Buffer.from(pdf)] },
  ];
  await page.getByRole('button', { name: 'Create new item' }).click();
  await page.getByRole('menuitem', { name: 'Upload' }).click();
  const dialog = page.getByRole('dialog', { name: 'Upload files' });
  const dataTransfer = await page.evaluateHandle((list) => {
    const dt = new DataTransfer();
    for (const f of list) dt.items.add(new File([new Uint8Array(f.bytes)], f.name, { type: f.type }));
    return dt;
  }, files);
  await dialog.getByRole('button', { name: 'Drag & drop files here' }).dispatchEvent('drop', { dataTransfer });
  for (let i = 0; i < files.length; i++) {
    await expect(dialog.locator('[role="progressbar"]').nth(i)).toHaveAttribute('aria-valuenow', '100', { timeout: 30_000 });
  }
  await page.getByRole('button', { name: 'Done' }).click();

  await page.getByRole('listitem', { name: 'photo.heic' }).dblclick();
  // It opens in the photo editor: something is drawn in the middle of the canvas.
  await expect(page).toHaveURL(/\/photos\/editor/, { timeout: 15_000 });
  await expect
    .poll(
      () => page.evaluate(() => [...document.querySelectorAll('canvas')].some((c) =>
        c.width > 0 && c.getContext('2d')!.getImageData(c.width / 2 - 40, c.height / 2, 1, 1).data[3] === 255)),
      { timeout: 20_000 },
    )
    .toBe(true);
  await page.goto('/drive');

  await page.getByRole('listitem', { name: 'paper.pdf' }).dblclick();
  await expect(page.locator('iframe[title="paper.pdf"]')).toHaveAttribute('src', /^blob:/, { timeout: 15_000 });
});
