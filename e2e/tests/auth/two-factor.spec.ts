/** Signing in to an account with two-factor on, and the wait after several wrong tries. */
import { createHmac } from 'crypto';
import { test, expect } from '../../fixtures/base';

const BASE_URL = 'http://localhost:9880';
const PASSWORD = 'Password123!';

/** What an authenticator app shows for `secret` now (RFC 6238). */
function totp(secret: string): string {
  const bits = [...secret.replace(/=+$/, '')]
    .map((c) => 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'.indexOf(c).toString(2).padStart(5, '0'))
    .join('');
  const key = Buffer.from((bits.match(/.{8}/g) ?? []).map((b) => parseInt(b, 2)));
  const step = Buffer.alloc(8);
  step.writeBigUInt64BE(BigInt(Math.floor(Date.now() / 30_000)));
  const mac = createHmac('sha1', key).update(step).digest();
  const at = mac[19] & 15;
  return String((mac.readUInt32BE(at) & 0x7fffffff) % 1_000_000).padStart(6, '0');
}

test('two-factor sign-in asks for the code, and wrong tries have to wait', async ({ page, request }) => {
  const email = `two_${Date.now()}_${Math.random().toString(36).slice(2, 8)}@example.com`;
  const post = (path: string, data: unknown, token?: string) =>
    request.post(`${BASE_URL}/api/v1/auth/${path}`, {
      data,
      headers: token ? { Authorization: `Bearer ${token}` } : {},
    });
  expect((await post('register', { email, name: 'Two', password: PASSWORD })).ok()).toBeTruthy();
  const { accessToken } = await (await post('login', { email, password: PASSWORD })).json();
  const { secret } = await (await post('2fa/enroll', {}, accessToken)).json();
  expect((await post('2fa/confirm', { code: totp(secret) }, accessToken)).ok()).toBeTruthy();

  await page.goto('/sign-in');
  await page.getByLabel('Email').fill(email);
  await page.getByLabel('Password').fill(PASSWORD);
  await page.getByRole('button', { name: 'Sign in' }).click();
  const code = page.getByLabel('Code from your authenticator app');
  await expect(code).toBeFocused();

  await code.fill('000000');
  await page.getByRole('button', { name: 'Sign in' }).click();
  await expect(page.locator('form [role="alert"]')).toHaveText('Invalid two-factor code');
  await code.fill(totp(secret));
  await page.getByRole('button', { name: 'Sign in' }).click();
  await expect(page).toHaveURL(/\/drive/, { timeout: 15_000 });

  for (let n = 0; n < 5; n++) {
    expect((await post('login', { email, password: PASSWORD, totpCode: '000000' })).status()).toBe(401);
  }
  // From a page that needs no session: Drive, still loading, would go to sign-in by itself once its
  // token is gone, and cut off the visit below.
  await page.goto('/privacy');
  await page.evaluate(() => localStorage.clear());
  await page.goto('/sign-in');
  await page.getByLabel('Email').fill(email);
  await page.getByLabel('Password').fill(PASSWORD);
  await page.getByRole('button', { name: 'Sign in' }).click();
  await expect(page.locator('form [role="alert"]')).toHaveText(/^Too many attempts\. Try again in \d+ seconds\.$/);
});
