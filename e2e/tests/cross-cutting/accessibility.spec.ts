import { test, expect } from '../../fixtures/base';
import { setUpEncryption } from '../../fixtures/e2ee';
import type { APIRequestContext, Locator, Page } from '@playwright/test';

const BASE_URL = 'http://localhost:9880';

function uniqueEmail(prefix: string): string {
  return `${prefix}_${Date.now()}_${Math.random().toString(36).slice(2, 8)}@example.com`;
}

async function registerAndLogin(
  request: APIRequestContext,
  page: Page,
  prefix = 'test',
): Promise<{ email: string; password: string }> {
  const email = uniqueEmail(prefix);
  const password = 'Password123!';
  const res = await request.post(`${BASE_URL}/api/v1/auth/register`, {
    data: { name: 'Test User', email, password },
    headers: { 'Content-Type': 'application/json' },
  });
  expect(res.ok(), `register failed: ${res.status()} ${await res.text()}`).toBeTruthy();
  await page.goto('/sign-in');
  await page.getByLabel('Email').fill(email);
  await page.getByLabel('Password').fill(password);
  await page.getByRole('button', { name: 'Sign in' }).click();
  await expect(page).toHaveURL(/\/drive/, { timeout: 15_000 });
  await setUpEncryption(page);
  return { email, password };
}

/**
 * Upload a small text file to Drive via multipart API and return the file ID.
 */
async function uploadFile(
  request: APIRequestContext,
  token: string,
  filename: string,
): Promise<string> {
  const res = await request.post(`${BASE_URL}/api/v1/drive/files/upload`, {
    headers: { Authorization: `Bearer ${token}` },
    multipart: {
      file: {
        name: filename,
        mimeType: 'text/plain',
        buffer: Buffer.from(`Content of ${filename}`),
      },
    },
  });
  expect(res.ok(), `upload failed: ${res.status()} ${await res.text()}`).toBeTruthy();
  const body = await res.json() as { id: string };
  return body.id;
}

test.describe('Accessibility — keyboard navigation', () => {
  test('sign-in form email input receives focus on first Tab press', async ({ page }) => {
    await page.goto('/sign-in');

    // Tab once from the document body to reach the first interactive element
    await page.keyboard.press('Tab');

    await expect(page.locator('input[type="email"]')).toBeFocused({ timeout: 5_000 });
  });
});

test.describe('Accessibility — ARIA roles in Drive', () => {
  test('create new item button opens a menu with correct role and items', async ({
    page,
    request,
  }) => {
    await registerAndLogin(request, page, 'a11y_menu');
    await page.goto('/drive');

    await page.getByRole('button', { name: 'Create new item' }).click();

    const menu = page.getByRole('menu');
    await expect(menu).toBeVisible({ timeout: 10_000 });

    // The menu must contain the primary create actions as menuitems
    await expect(page.getByRole('menuitem', { name: 'Document' })).toBeVisible({
      timeout: 5_000,
    });
    await expect(page.getByRole('menuitem', { name: 'Spreadsheet' })).toBeVisible({
      timeout: 5_000,
    });
    await expect(page.getByRole('menuitem', { name: 'Presentation' })).toBeVisible({
      timeout: 5_000,
    });
  });

  test('upload dialog has dialog role and accessible name', async ({ page, request }) => {
    await registerAndLogin(request, page, 'a11y_upload');
    await page.goto('/drive');

    await page.getByRole('button', { name: 'Create new item' }).click();
    await page.getByRole('menuitem', { name: 'Upload' }).click();

    await expect(
      page.getByRole('dialog', { name: 'Upload files' }),
    ).toBeVisible({ timeout: 10_000 });
  });
});

test.describe('Accessibility — Settings dialogs', () => {
  test('delete account confirmation has dialog role and descriptive text', async ({
    page,
    request,
  }) => {
    await registerAndLogin(request, page, 'a11y_delete');
    await page.goto('/settings');
    await page.locator('[class*="tabBar"]').getByRole('button', { name: 'Account' }).click();
    await expect(
      page.getByRole('heading', { name: 'Account', level: 2 }),
    ).toBeVisible({ timeout: 10_000 });

    await page.getByRole('button', { name: 'Delete account' }).click();

    const dialog = page.getByRole('dialog');
    await expect(dialog).toBeVisible({ timeout: 10_000 });
    await expect(dialog).toContainText('Delete your account?');
  });
});

test.describe('Accessibility — file list', () => {
  test("drive file row has a 'More options for' button with an accessible label", async ({
    page,
    request,
  }) => {
    await registerAndLogin(request, page, 'a11y_file');
    const token = await page.evaluate(() => localStorage.getItem('access_token'));
    if (!token) throw new Error('access_token not found');

    const filename = `a11y-file-${Date.now()}.txt`;
    await uploadFile(request, token, filename);

    await page.goto('/drive');

    // Wait for the file to appear in the list
    await expect(
      page.getByRole('listitem', { name: filename }),
    ).toBeVisible({ timeout: 10_000 });

    // The "More options" button must have an accessible label referencing the
    // file name — which is the point of the label, and also what keeps this
    // unambiguous: a fresh account already owns an Attachments folder (created
    // by `register`, see `ATTACHMENTS_FOLDER_NAME`), whose row has a menu
    // button of its own. Matching the bare prefix resolves to both and fails on
    // strict mode rather than on anything being wrong.
    await expect(
      page.getByLabel(new RegExp(`More options for ${filename}`, 'i')),
    ).toBeVisible({ timeout: 5_000 });
  });
});

/** Press a key until the wanted element has the focus, as a person would. */
async function pressUntil(page: Page, key: string, target: Locator, most = 80): Promise<void> {
  for (let i = 0; i < most; i += 1) {
    if (await target.evaluate((el) => el === document.activeElement, undefined, { timeout: 1000 }).catch(() => false)) return;
    await page.keyboard.press(key);
  }
  await expect(target, `${key} never reached it`).toBeFocused();
}

/** Nothing here touches the mouse: every step is a key press. */
test.describe('Accessibility — core workflows from the keyboard', () => {
  test('sign in, skip to the content, and open, rename, share and delete a file', async ({ page, request }) => {
    test.setTimeout(120_000);
    const email = uniqueEmail('a11y_keys');
    const password = 'Password123!';
    const res = await request.post(`${BASE_URL}/api/v1/auth/register`, { data: { name: 'Keys Only', email, password } });
    expect(res.ok()).toBeTruthy();
    const colleague = uniqueEmail('a11y_keys_b');
    const second = await request.post(`${BASE_URL}/api/v1/auth/register`, { data: { name: 'Other Person', email: colleague, password } });
    expect(second.ok()).toBeTruthy();

    await page.goto('/sign-in');
    await page.keyboard.press('Tab');
    await page.keyboard.type(email);
    await pressUntil(page, 'Tab', page.getByLabel('Password'), 5);
    await page.keyboard.type(password);
    await page.keyboard.press('Enter');
    await expect(page).toHaveURL(/\/drive/, { timeout: 15_000 });
    await setUpEncryption(page);
    const token = await page.evaluate(() => localStorage.getItem('access_token'));
    await uploadFile(request, token ?? '', 'keyboard.txt');

    await page.goto('/drive');
    await expect(page.getByRole('listitem', { name: 'keyboard.txt' })).toBeVisible({ timeout: 10_000 });

    // The first Tab offers a way past the menus.
    await page.keyboard.press('Tab');
    await expect(page.getByRole('link', { name: 'Skip to main content' })).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(page.locator('main')).toBeFocused();

    // Rename.
    const menuButton = (name: string) => page.getByRole('button', { name: `More options for ${name}` });
    await pressUntil(page, 'Tab', menuButton('keyboard.txt'));
    await page.keyboard.press('Enter');
    await pressUntil(page, 'ArrowDown', page.getByRole('menuitem', { name: /^Rename/ }), 20);
    await page.keyboard.press('Enter');
    const rename = page.getByRole('dialog');
    await expect(rename).toBeVisible();
    await expect(rename.getByRole('textbox')).toBeFocused();
    await page.keyboard.press('ControlOrMeta+a');
    await page.keyboard.type('renamed.txt');
    await page.keyboard.press('Enter');
    await expect(rename).toBeHidden();
    await expect(page.getByRole('listitem', { name: 'renamed.txt' })).toBeVisible();

    // Share. Focus stays in the dialog, and goes back to where it was when it closes.
    await pressUntil(page, 'Tab', menuButton('renamed.txt'));
    await page.keyboard.press('Enter');
    await pressUntil(page, 'ArrowDown', page.getByRole('menuitem', { name: /^Share/ }), 20);
    await page.keyboard.press('Enter');
    const share = page.getByRole('dialog');
    await expect(share).toBeVisible();
    await pressUntil(page, 'Tab', share.getByRole('combobox', { name: /share with/ }), 15);
    await page.keyboard.type(colleague);
    await page.keyboard.press('Enter');
    await expect(share).toContainText('Other Person', { timeout: 10_000 });
    for (let i = 0; i < 25; i += 1) {
      await page.keyboard.press('Tab');
      expect(await page.evaluate(() => !!document.activeElement?.closest('[role=dialog]')), 'focus left the dialog').toBe(true);
    }
    await page.keyboard.press('Escape');
    await expect(share).toBeHidden();

    // Open it, and come back.
    await pressUntil(page, 'Tab', page.getByRole('listitem', { name: 'renamed.txt' }));
    await page.keyboard.press('Enter');
    await expect(page.getByText('Content of keyboard.txt')).toBeVisible({ timeout: 15_000 });
    await expect(page.getByRole('dialog').getByRole('button').first()).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(page.getByText('Content of keyboard.txt')).toBeHidden();
    await expect(page.getByRole('listitem', { name: 'renamed.txt' })).toBeFocused();

    // Delete.
    await pressUntil(page, 'Tab', menuButton('renamed.txt'));
    await page.keyboard.press('Enter');
    await pressUntil(page, 'ArrowDown', page.getByRole('menuitem', { name: /trash|^Delete/i }), 20);
    await page.keyboard.press('Enter');
    await expect(page.getByRole('listitem', { name: 'renamed.txt' })).toBeHidden({ timeout: 10_000 });
  });

  test('a menu closes with Escape and gives the focus back to its button', async ({ page, request }) => {
    await registerAndLogin(request, page, 'a11y_menu');
    const button = page.getByRole('button', { name: 'Create new item' });
    await page.goto('/drive');
    await pressUntil(page, 'Tab', button);
    await page.keyboard.press('Enter');
    await expect(page.getByRole('menu')).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(page.getByRole('menu')).toBeHidden();
    await expect(button).toBeFocused();
  });

  test('write a document, then leave it with Escape and Tab', async ({ page, request }) => {
    await registerAndLogin(request, page, 'a11y_doc');
    await page.goto('/drive');
    await pressUntil(page, 'Tab', page.getByRole('button', { name: 'Create new item' }));
    await page.keyboard.press('Enter');
    await pressUntil(page, 'ArrowDown', page.getByRole('menuitem', { name: 'Document', exact: true }), 20);
    await page.keyboard.press('Enter');
    await expect(page).toHaveURL(/\/docs\/editor/, { timeout: 15_000 });
    const text = page.locator('.ProseMirror').first();
    await expect(text).toBeVisible({ timeout: 15_000 });
    await pressUntil(page, 'Tab', text, 120);
    await page.keyboard.type('Typed without a mouse');
    await expect(text).toContainText('Typed without a mouse');
    // Tab indents here. Escape gives it back.
    await page.keyboard.press('Tab');
    await expect(text).toBeFocused();
    await page.keyboard.press('Escape');
    await page.keyboard.press('Shift+Tab');
    await expect(text).not.toBeFocused();

    // The editor's menu, down into a submenu and back out.
    const menu = page.getByRole('button', { name: 'Open menu' });
    await menu.focus();
    await page.keyboard.press('Enter');
    await expect(page.getByRole('menuitem', { name: 'File', exact: true })).toBeFocused();
    await page.keyboard.press('ArrowRight');
    await pressUntil(page, 'ArrowDown', page.getByRole('menuitem', { name: 'Export as…' }), 20);
    await page.keyboard.press('ArrowRight');
    await expect(page.getByRole('menu', { name: 'Export as…' }).getByRole('menuitem').first()).toBeFocused();
    await page.keyboard.press('ArrowLeft');
    await expect(page.getByRole('menuitem', { name: 'Export as…' })).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(page.getByRole('menu')).toHaveCount(0);
    await expect(menu).toBeFocused();
  });

  test('add a calendar event', async ({ page, request }) => {
    await registerAndLogin(request, page, 'a11y_event');
    await page.goto('/calendar');
    await pressUntil(page, 'Tab', page.getByRole('button', { name: 'Create new item' }));
    await page.keyboard.press('Enter');
    await pressUntil(page, 'ArrowDown', page.getByRole('menuitem', { name: 'Event' }), 20);
    await page.keyboard.press('Enter');
    const dialog = page.getByRole('dialog');
    await expect(dialog).toBeVisible();
    await pressUntil(page, 'Tab', dialog.getByLabel('Title'), 10);
    await page.keyboard.type('Dentist');
    await page.keyboard.press('Enter');
    await expect(dialog).toBeHidden({ timeout: 10_000 });
    await expect(page.getByText('Dentist').first()).toBeVisible();
  });
});
