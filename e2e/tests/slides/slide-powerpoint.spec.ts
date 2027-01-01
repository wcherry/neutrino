import { execFileSync } from 'node:child_process';
import pptxgen from 'pptxgenjs';
import { test, expect } from '../../fixtures/base';
import { setUpEncryption } from '../../fixtures/e2ee';

const BASE_URL = 'http://localhost:9880';
const part = (file: string, name: string) => execFileSync('unzip', ['-p', file, name]).toString();

/** What only a browser can do for the file: fetch a picture, and redraw one PowerPoint may not show. */
test('a deck from PowerPoint is imported, kept, and exported as a complete file', async ({ page, request }) => {
  const email = `slides_pptx_${Date.now()}_${Math.random().toString(36).slice(2, 8)}@example.com`;
  const password = 'Password123!';
  const res = await request.post(`${BASE_URL}/api/v1/auth/register`, { data: { name: 'Test User', email, password } });
  expect(res.ok(), await res.text()).toBeTruthy();
  await page.goto('/sign-in');
  await page.getByLabel('Email').fill(email);
  await page.getByLabel('Password').fill(password);
  await page.getByRole('button', { name: 'Sign in' }).click();
  await expect(page).toHaveURL(/\/drive/, { timeout: 15_000 });
  await setUpEncryption(page);

  const webp = await page.evaluate(() => {
    const canvas = Object.assign(document.createElement('canvas'), { width: 40, height: 20 });
    canvas.getContext('2d')!.fillRect(0, 0, 20, 20);
    return canvas.toDataURL('image/webp').replace(/^data:/, '');
  });
  const source = new pptxgen();
  source.layout = 'LAYOUT_16x9';
  const slide = source.addSlide();
  slide.background = { color: 'FDE68A' };
  slide.addText('From PowerPoint', { x: 1, y: 0.5, w: 6, h: 1, fontSize: 30, bold: true, color: '1E40AF' });
  slide.addShape('roundRect', { x: 1, y: 3, w: 2, h: 1, fill: { color: '10B981' } });
  slide.addImage({ data: webp, x: 5, y: 3, w: 2, h: 1 });
  const bytes = (await source.write({ outputType: 'nodebuffer' })) as Buffer;

  await page.getByRole('button', { name: 'Create new item' }).click();
  await page.getByRole('menuitem', { name: 'Presentation' }).click();
  await expect(page).toHaveURL(/\/slides\/editor\/?\?id=/, { timeout: 15_000 });
  await expect(page.getByRole('button', { name: 'Slides', exact: true })).toBeVisible({ timeout: 10_000 });
  await page.locator('input[type=file][accept*=pptx]').first().setInputFiles({ name: 'deck.pptx', mimeType: 'application/octet-stream', buffer: bytes });
  await expect(page.getByText('From PowerPoint').first()).toBeVisible({ timeout: 15_000 });
  await expect(page.getByText('All changes saved').first()).toBeVisible({ timeout: 30_000 });

  await page.reload();
  await expect(page.getByText('From PowerPoint').first()).toBeVisible({ timeout: 15_000 });
  await expect(page.locator('img[src^="data:image/webp"]').first()).toBeVisible();

  const downloading = page.waitForEvent('download', { timeout: 30_000 });
  await page.getByRole('button', { name: /Export/ }).click();
  await page.getByText('PowerPoint (.pptx)').click();
  const file = (await (await downloading).path())!;
  const xml = part(file, 'ppt/slides/slide1.xml');
  expect(xml).toContain('From PowerPoint');
  expect(xml).toContain('prst="roundRect"');
  expect(xml).toContain('FDE68A');
  // The WebP is a PNG now, with a picture in it.
  expect(xml).toContain('<p:pic>');
  const png = execFileSync('unzip', ['-p', file, 'ppt/media/image1.png']);
  expect(png.readUInt32BE(16)).toBe(40);
  expect(png.readUInt32BE(20)).toBe(20);
});
