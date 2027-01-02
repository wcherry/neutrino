import { test, expect } from '../../fixtures/base';
import { setUpEncryption } from '../../fixtures/e2ee';
import type { APIRequestContext, Page } from '@playwright/test';

const BASE_URL = 'http://localhost:9880';
const SHEET_SELECTION_MIME = 'application/x-neutrino-sheet-selection';

function uniqueEmail(): string {
  return `sheet_embed_test_${Date.now()}_${Math.random().toString(36).slice(2, 8)}@example.com`;
}

async function registerAndLogin(request: APIRequestContext, page: Page): Promise<void> {
  const email = uniqueEmail();
  const password = 'Password123!';
  const res = await request.post(`${BASE_URL}/api/v1/auth/register`, {
    data: { name: 'Sheet Embed Test User', email, password },
    headers: { 'Content-Type': 'application/json' },
  });
  expect(res.ok(), `register failed: ${res.status()} ${await res.text()}`).toBeTruthy();
  await page.goto('/sign-in');
  await page.getByLabel('Email').fill(email);
  await page.getByLabel('Password').fill(password);
  await page.getByRole('button', { name: 'Sign in' }).click();
  await expect(page).toHaveURL(/\/drive/, { timeout: 15_000 });
  await setUpEncryption(page);
}

async function createSpreadsheet(page: Page): Promise<string> {
  await page.goto('/drive');
  await page.getByRole('button', { name: 'Create new item' }).click();
  await page.getByRole('menuitem', { name: 'Spreadsheet' }).click();
  await expect(page).toHaveURL(/\/sheets\/editor\/?\?id=/, { timeout: 15_000 });
  await expect(page.getByRole('button', { name: 'Sheets', exact: true })).toBeVisible({ timeout: 10_000 });
  const match = page.url().match(/[?&]id=([^&]+)/);
  if (!match) throw new Error(`Could not extract spreadsheet ID from URL: ${page.url()}`);
  return match[1];
}

async function createDoc(page: Page): Promise<void> {
  await page.goto('/drive');
  await page.getByRole('button', { name: 'Create new item' }).click();
  await page.getByRole('menuitem', { name: 'Document' }).click();
  await expect(page).toHaveURL(/\/docs\/editor\/?\?id=/, { timeout: 15_000 });
  await expect(page.getByRole('button', { name: 'Docs', exact: true })).toBeVisible({ timeout: 10_000 });
}

async function dispatchSheetPaste(page: Page, spreadsheetId: string): Promise<void> {
  const previewData = [
    ['Q1 Revenue', 'Q2 Revenue'],
    ['12500', '15800'],
  ];
  const payload = JSON.stringify({
    spreadsheetId,
    sheetId: '0',
    startRow: 0,
    startCol: 0,
    endRow: 1,
    endCol: 1,
    previewData,
  });

  await page.evaluate(
    ({ mimeType, payloadStr }) => {
      const editor = document.querySelector('.ProseMirror');
      if (!editor) throw new Error('.ProseMirror not found');
      const event = new Event('paste', { bubbles: true, cancelable: true });
      Object.defineProperty(event, 'clipboardData', {
        value: {
          getData: (type: string) => (type === mimeType ? payloadStr : ''),
          setData: () => {},
          clearData: () => {},
          files: [],
          items: [],
          types: [mimeType],
        },
      });
      editor.dispatchEvent(event);
    },
    { mimeType: SHEET_SELECTION_MIME, payloadStr: payload },
  );
}

test.describe('Sheet embed paste into doc', () => {
  test('paste as table inserts a static HTML table in the doc editor', async ({ page, request }) => {
    await registerAndLogin(request, page);
    await createDoc(page);

    const editor = page.locator('.ProseMirror');
    await expect(editor).toHaveAttribute('contenteditable', 'true', { timeout: 10_000 });
    await editor.click();

    await dispatchSheetPaste(page, 'fake-spreadsheet-id');

    await expect(page.getByTestId('paste-choice-dialog')).toBeVisible({ timeout: 5_000 });
    await page.getByTestId('paste-as-table-btn').click();

    const table = editor.locator('table');
    await expect(table).toBeVisible({ timeout: 5_000 });
    await expect(table).toContainText('Q1 Revenue');
    await expect(table).toContainText('12500');
  });

  test('paste as live view inserts a sheet embed block in the doc editor', async ({ page, request }) => {
    await registerAndLogin(request, page);
    const spreadsheetId = await createSpreadsheet(page);
    await createDoc(page);

    const editor = page.locator('.ProseMirror');
    await expect(editor).toHaveAttribute('contenteditable', 'true', { timeout: 10_000 });
    await editor.click();

    const namedRangeCreated = page.waitForResponse(
      (r) =>
        r.url().includes(`/api/v1/sheets/${spreadsheetId}/named-ranges`) &&
        r.request().method() === 'POST',
      { timeout: 15_000 },
    );

    await dispatchSheetPaste(page, spreadsheetId);

    await expect(page.getByTestId('paste-choice-dialog')).toBeVisible({ timeout: 5_000 });
    await page.getByTestId('paste-as-live-btn').click();

    await namedRangeCreated;

    await expect(page.getByTestId('sheet-embed')).toBeVisible({ timeout: 10_000 });
  });
});

/**
 * What Sheets' copy really puts on the clipboard — tab-separated text beside the
 * selection — and a real `ClipboardEvent`, rather than a fake that carries only
 * the selection. With only the selection there is nothing else to paste, so the
 * spec above could not see that the doc took the text as well: the interceptor
 * decided in a promise, `preventDefault` came after ProseMirror had pasted, and
 * every paste into a doc arrived twice.
 */
test('a real sheet copy pastes into a doc once, after the choice', async ({ page, request }) => {
  await registerAndLogin(request, page);
  await createDoc(page);

  const editor = page.locator('.ProseMirror');
  await expect(editor).toHaveAttribute('contenteditable', 'true', { timeout: 10_000 });
  await editor.click();

  const payload = JSON.stringify({
    spreadsheetId: 'fake-spreadsheet-id', sheetId: '0',
    startRow: 0, startCol: 0, endRow: 1, endCol: 1,
    previewData: [['Q1 Revenue', 'Q2 Revenue'], ['12500', '15800']],
  });
  await page.evaluate(({ mime, payloadStr }) => {
    const dt = new DataTransfer();
    dt.setData('text/plain', 'Q1 Revenue\tQ2 Revenue\n12500\t15800');
    dt.setData(mime, payloadStr);
    document.querySelector('.ProseMirror')!.dispatchEvent(
      new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData: dt }),
    );
  }, { mime: SHEET_SELECTION_MIME, payloadStr: payload });

  await expect(page.getByTestId('paste-choice-dialog')).toBeVisible({ timeout: 5_000 });
  await expect(editor).not.toContainText('Q1 Revenue');

  await page.getByTestId('paste-as-table-btn').click();
  await expect(editor.locator('table')).toBeVisible({ timeout: 5_000 });
  const text = await editor.innerText();
  expect(text.split('Q1 Revenue').length - 1, 'the selection appears once').toBe(1);
});
