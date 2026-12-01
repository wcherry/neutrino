// Issue #338: pasting a cut moves the cells, and formulas that pointed at them
// follow, on this tab and on others. A range follows only when it lies wholly
// inside the cut block, as in Excel and Google Sheets.
import { test, expect } from '../../fixtures/base';
import { setUpEncryption } from '../../fixtures/e2ee';
import type { APIRequestContext, Page } from '@playwright/test';

const BASE_URL = 'http://localhost:9880';

async function registerAndLogin(request: APIRequestContext, page: Page, prefix: string): Promise<void> {
  const email = `${prefix}_${Date.now()}_${Math.random().toString(36).slice(2, 8)}@example.com`;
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
}

async function openNewSheet(page: Page): Promise<void> {
  await page.goto('/drive');
  await page.getByRole('button', { name: 'Create new item' }).click();
  await page.getByRole('menuitem', { name: 'Spreadsheet' }).click();
  await expect(page).toHaveURL(/\/sheets\/editor\/?\?id=/, { timeout: 15_000 });
  await expect(page.locator('[data-type="cell"][id="A1"]')).toBeVisible({ timeout: 15_000 });
}

const cell = (page: Page, ref: string) => page.locator(`[data-type="cell"][id="${ref}"]`);
const formulaBar = (page: Page) => page.getByTestId('formula-bar-input');

async function setCell(page: Page, ref: string, value: string): Promise<void> {
  await cell(page, ref).click();
  await formulaBar(page).fill(value);
  await formulaBar(page).press('Enter');
}

async function expectCell(page: Page, ref: string, expected: string): Promise<void> {
  await expect(cell(page, ref).locator('span')).toHaveText(expected, { timeout: 8_000 });
}

async function rawOf(page: Page, ref: string): Promise<string> {
  await cell(page, ref).click();
  return formulaBar(page).inputValue();
}

async function cutPaste(page: Page, from: string, to: string): Promise<void> {
  await cell(page, from).click();
  await page.keyboard.press('ControlOrMeta+x');
  await cell(page, to).click();
  await page.keyboard.press('ControlOrMeta+v');
}

async function showTab(page: Page, name: string): Promise<void> {
  await page.getByText(name, { exact: true }).click();
  await expect(cell(page, 'A1')).toBeVisible({ timeout: 10_000 });
}

test.describe('Issue #338 — cut and paste moves references', () => {
  test('a cell cut out of a SUM range leaves the range, and a direct reference follows it', async ({ page, request }) => {
    test.setTimeout(60_000);
    await registerAndLogin(request, page, 's338sum');
    await openNewSheet(page);
    for (const [ref, v] of [['A1', '1'], ['A2', '2'], ['A3', '3'], ['A4', '4'], ['A5', '=SUM(A1:A4)'], ['C1', '=A2*10']] as const) {
      await setCell(page, ref, v);
    }
    await expectCell(page, 'A5', '10');

    await cutPaste(page, 'A2', 'B2');

    // Values first: selecting a cell shows its formula in place of its value.
    await expectCell(page, 'B2', '2');
    await expectCell(page, 'A5', '8');
    await expectCell(page, 'C1', '20');
    expect(await rawOf(page, 'A5')).toBe('=SUM(A1:A4)');
    expect(await rawOf(page, 'C1')).toBe('=B2*10');
  });

  test('formulas on another tab follow the moved cell, including onto that tab', async ({ page, request }) => {
    test.setTimeout(90_000);
    await registerAndLogin(request, page, 's338tabs');
    await openNewSheet(page);
    await setCell(page, 'A2', '2');

    await page.getByTitle('Add sheet').click();
    await expect(cell(page, 'A1')).toBeVisible({ timeout: 10_000 });
    await page.getByText('Sheet 2', { exact: true }).dblclick();
    const rename = page.getByTestId('sheet-tab-rename-input');
    await rename.fill('Beta');
    await rename.press('Enter');
    await expect(page.getByText('Beta', { exact: true })).toBeVisible({ timeout: 5_000 });
    await setCell(page, 'A1', "='Sheet 1'!A2*3");
    await expectCell(page, 'A1', '6');

    // Moved on its own tab: the reference from Beta follows.
    await showTab(page, 'Sheet 1');
    await cutPaste(page, 'A2', 'A6');
    await showTab(page, 'Beta');
    await expectCell(page, 'A1', '6');
    expect(await rawOf(page, 'A1')).toBe("='Sheet 1'!A6*3");

    // Moved onto Beta: the reference names Beta, and Sheet 1 no longer has it.
    await showTab(page, 'Sheet 1');
    await cell(page, 'A6').click();
    await page.keyboard.press('ControlOrMeta+x');
    await showTab(page, 'Beta');
    await cell(page, 'B2').click();
    await page.keyboard.press('ControlOrMeta+v');
    await expectCell(page, 'B2', '2');
    await expectCell(page, 'A1', '6');
    expect(await rawOf(page, 'A1')).toBe('=Beta!B2*3');
    await showTab(page, 'Sheet 1');
    await expectCell(page, 'A6', '');
  });
});
