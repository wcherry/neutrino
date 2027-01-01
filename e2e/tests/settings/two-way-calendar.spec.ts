import type { Page } from '@playwright/test';
import { test, expect } from '../../fixtures/base';
import { setUpEncryption } from '../../fixtures/e2ee';

const BASE_URL = 'http://localhost:9880';

async function signIn(page: Page): Promise<void> {
  const email = `twoway_${Date.now()}_${Math.random().toString(36).slice(2, 6)}@example.com`;
  const password = 'Password123!';
  await page.request.post(`${BASE_URL}/api/v1/auth/register`, { data: { name: 'Two Way', email, password } });
  await page.goto('/sign-in');
  await page.getByLabel('Email').fill(email);
  await page.getByLabel('Password').fill(password);
  await page.getByRole('button', { name: 'Sign in' }).click();
  await expect(page).toHaveURL(/\/drive/, { timeout: 15_000 });
  await setUpEncryption(page);
}

/**
 * Settings → Calendar: sending changes back to a connected account (#404). The account is a stand-in,
 * since connecting a real one needs Google; what the server does with it is tested there.
 */
test.describe('Two-way calendar sync', () => {
  const google = {
    id: 'c1', provider: 'google', email: 'ada@example.com', caldavUrl: null, expiresAt: null, syncCursor: null,
    createdAt: '2026-12-30T10:00:00Z', twoWay: false, twoWayAvailable: true, writeError: null as string | null,
  };

  test.beforeEach(({ page }) => signIn(page));

  test('is turned on after saying what it does, and off again', async ({ page }) => {
    const account = { ...google };
    const asked: unknown[] = [];
    await page.route('**/api/v1/calendar/connections', (r) => r.fulfill({ json: { connections: [account] } }));
    await page.route('**/api/v1/calendar/sync/trigger', (r) => r.fulfill({ json: { eventsSynced: 0 } }));
    await page.route('**/api/v1/calendar/connections/c1/two-way', async (r) => {
      const body = r.request().postDataJSON() as { enabled: boolean };
      asked.push(body);
      account.twoWay = body.enabled;
      account.writeError = body.enabled ? 'Google Calendar didn’t accept the change to “Board”, so it was put back.' : null;
      await r.fulfill({ json: { connection: account } });
    });
    await page.goto('/settings?tab=calendar');
    const theSwitch = page.getByRole('switch', { name: 'Send my changes back', exact: true });
    await expect(theSwitch).not.toBeChecked();

    await theSwitch.focus();
    await page.keyboard.press('Space');
    const dialog = page.getByRole('alertdialog');
    await expect(dialog).toContainText('their guests will be told');
    await dialog.getByRole('button', { name: 'Turn on', exact: true }).click();
    await expect(theSwitch).toBeChecked();
    await expect(page.getByText('so it was put back')).toBeVisible();

    await theSwitch.focus();
    await page.keyboard.press('Space');
    await expect(theSwitch).not.toBeChecked();
    expect(asked).toEqual([{ enabled: true }, { enabled: false }]);
  });

  test('a sign-in that was not started here is refused', async ({ page }) => {
    await page.goto('/calendar/settings/oauth/google/callback?code=somebody-elses&state=made-up');
    await expect(page.getByText('That sign-in has expired. Connect the account again')).toBeVisible();
  });
});
