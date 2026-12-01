// Issue #305, the Sheets items #313 left open: AutoComplete from the column (3),
// sorting a range with a header row (4), Redo repeating an insert (5), typing
// then pasting (6), cut as a move (7), deleting several selected rows from the
// cell menu (8) and circular references (19).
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

async function openCellMenu(page: Page, ref: string) {
  await cell(page, ref).click({ button: 'right' });
  const menu = page.getByRole('menu', { name: 'Cell options' });
  await expect(menu).toBeVisible({ timeout: 5_000 });
  return menu;
}

test.describe('Issue #305 — Sheets', () => {
  test('typing offers to finish a value already in the column', async ({ page, request }) => {
    test.setTimeout(60_000);
    await registerAndLogin(request, page, 's305ac');
    await openNewSheet(page);
    await setCell(page, 'A1', 'Groceries');
    await setCell(page, 'A2', 'Rent');

    await cell(page, 'A3').click();
    await page.keyboard.type('Gr');
    await expect(formulaBar(page)).toHaveValue('Groceries');
    await page.keyboard.press('Enter');
    await expectCell(page, 'A3', 'Groceries');

    // Backspace removes the suggestion instead of accepting it.
    await cell(page, 'A4').click();
    await page.keyboard.type('Re');
    await expect(formulaBar(page)).toHaveValue('Rent');
    await page.keyboard.press('Backspace');
    await page.keyboard.press('Enter');
    await expectCell(page, 'A4', 'Re');
  });

  test('Sort range keeps the header row and sorts by the chosen column', async ({ page, request }) => {
    test.setTimeout(90_000);
    await registerAndLogin(request, page, 's305sort');
    await openNewSheet(page);
    await setCell(page, 'A1', 'Name');
    await setCell(page, 'B1', 'Amount');
    await setCell(page, 'A2', 'Cara');
    await setCell(page, 'B2', '30');
    await setCell(page, 'A3', 'Abe');
    await setCell(page, 'B3', '5');
    await setCell(page, 'A4', 'Bea');
    await setCell(page, 'B4', '100');

    const menu = await openCellMenu(page, 'B2');
    await menu.getByRole('menuitem', { name: 'Sort range…' }).click();
    const dialog = page.getByRole('dialog', { name: 'Sort range' });
    await expect(dialog.getByLabel('Data has a header row')).toBeChecked();
    await dialog.getByLabel('Sort by column').selectOption({ label: 'Amount (column B)' });
    await dialog.getByLabel('Sort order').selectOption('desc');
    await dialog.getByRole('button', { name: 'Sort', exact: true }).click();

    await expectCell(page, 'A1', 'Name');
    await expectCell(page, 'A2', 'Bea');
    await expectCell(page, 'A3', 'Cara');
    await expectCell(page, 'A4', 'Abe');
  });

  test('Redo repeats Insert row above on the selected cell', async ({ page, request }) => {
    test.setTimeout(60_000);
    await registerAndLogin(request, page, 's305redo');
    await openNewSheet(page);
    await setCell(page, 'A1', 'one');
    await setCell(page, 'A2', 'two');

    const menu = await openCellMenu(page, 'A1');
    await menu.getByRole('menuitem', { name: 'Insert row above' }).click();
    await expectCell(page, 'A2', 'one');

    await cell(page, 'A3').click();
    const redo = page.getByTitle(/^Redo/);
    await expect(redo).toBeEnabled();
    await redo.click();
    await expectCell(page, 'A2', 'one');
    await expectCell(page, 'A4', 'two');
    await expectCell(page, 'A3', '');
  });

  test('pasting while typing pastes into the text, and the next cell keeps its value', async ({ page, request }) => {
    test.setTimeout(60_000);
    await registerAndLogin(request, page, 's305paste');
    await openNewSheet(page);
    await setCell(page, 'B1', 'copied');
    await cell(page, 'B1').click();
    await page.keyboard.press('ControlOrMeta+c');

    await cell(page, 'A1').click();
    await page.keyboard.type('typed ');
    await page.keyboard.press('ControlOrMeta+v');
    await page.keyboard.press('Enter');
    await expect(cell(page, 'A1').locator('span')).not.toHaveText('', { timeout: 8_000 });
    expect(await rawOf(page, 'A1')).toContain('typed');
    await expectCell(page, 'B1', 'copied');
  });

  test('cut and paste moves cells and formulas follow them', async ({ page, request }) => {
    test.setTimeout(60_000);
    await registerAndLogin(request, page, 's305cut');
    await openNewSheet(page);
    await setCell(page, 'A1', '5');
    await setCell(page, 'B1', '=A1*2');
    await setCell(page, 'C1', '=A1+1');

    await cell(page, 'A1').click();
    await page.keyboard.press('ControlOrMeta+x');
    await cell(page, 'A5').click();
    await page.keyboard.press('ControlOrMeta+v');

    // Values first: selecting a cell shows its formula in place of its value.
    await expectCell(page, 'A1', '');
    await expectCell(page, 'A5', '5');
    await expectCell(page, 'B1', '10');
    await expectCell(page, 'C1', '6');
    expect(await rawOf(page, 'B1')).toBe('=A5*2');
  });

  test('the cell menu deletes every selected row', async ({ page, request }) => {
    test.setTimeout(60_000);
    await registerAndLogin(request, page, 's305rows');
    await openNewSheet(page);
    for (const [ref, v] of [['A1', 'keep1'], ['A2', 'drop2'], ['A3', 'drop3'], ['A4', 'keep4']] as const) {
      await setCell(page, ref, v);
    }
    await cell(page, 'A2').click();
    await cell(page, 'A3').click({ modifiers: ['Shift'] });

    const menu = await openCellMenu(page, 'A3');
    await menu.getByRole('menuitem', { name: 'Delete 2 rows' }).click();
    await expectCell(page, 'A1', 'keep1');
    await expectCell(page, 'A2', 'keep4');
  });

  test('a formula that refers to its own cell shows an error', async ({ page, request }) => {
    test.setTimeout(60_000);
    await registerAndLogin(request, page, 's305circ');
    await openNewSheet(page);
    await setCell(page, 'G2', '1');
    await setCell(page, 'G3', '2');
    await setCell(page, 'G4', '=G3+G2+G4');
    await expectCell(page, 'G4', '#REF!');
    await setCell(page, 'G4', '=G3+G2');
    await expectCell(page, 'G4', '3');
  });
});
