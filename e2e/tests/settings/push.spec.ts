import { test, expect } from '../../fixtures/base';
import { setUpEncryption } from '../../fixtures/e2ee';
import type { Page } from '@playwright/test';

/**
 * The browsers' push services aren't there in a test, so this stands in for one at both ends: the
 * page is given a made-up subscription, and the push itself is delivered to the service worker over
 * DevTools. The server has to be run with `PUSH_ENDPOINT_HOSTS=push.invalid` to accept it.
 */

const BASE_URL = 'http://localhost:9880';

async function signIn(page: Page): Promise<void> {
  const email = `push_${Date.now()}_${Math.random().toString(36).slice(2, 6)}@example.com`;
  const password = 'Password123!';
  await page.request.post(`${BASE_URL}/api/v1/auth/register`, { data: { name: 'Push User', email, password } });
  await page.goto('/sign-in');
  await page.getByLabel('Email').fill(email);
  await page.getByLabel('Password').fill(password);
  await page.getByRole('button', { name: 'Sign in' }).click();
  await expect(page).toHaveURL(/\/drive/, { timeout: 15_000 });
  await setUpEncryption(page);
}

test('a reminder arrives with no Neutrino page open', async ({ page, context }) => {
  await context.grantPermissions(['notifications'], { origin: BASE_URL });
  await page.addInitScript(() => {
    const endpoint = `https://push.invalid/${crypto.randomUUID()}`;
    PushManager.prototype.subscribe = async () => ({ endpoint, unsubscribe: async () => true }) as unknown as PushSubscription;
  });
  await signIn(page);

  await page.goto('/settings?tab=notifications');
  const section = page.getByTestId('push-section');
  await section.getByRole('button', { name: 'Turn on notifications' }).click();
  await expect(section.getByText(/\(this one\)/)).toBeVisible({ timeout: 10_000 });
  await section.getByLabel('Quiet hours').click();
  await expect(section.getByLabel('From')).toHaveValue('22:00');
  await page.reload();
  await expect(section.getByLabel('Quiet hours')).toBeChecked({ timeout: 10_000 });

  const headers = { authorization: `Bearer ${await page.evaluate(() => localStorage.getItem('access_token'))}` };
  const made = await page.request.post(`${BASE_URL}/api/v1/calendar/reminders`, {
    headers, data: { title: 'Take the bread out', dueTime: new Date(Date.now() - 1000).toISOString() },
  });
  expect(made.ok(), await made.text()).toBeTruthy();

  // Somewhere else entirely, with the worker still registered.
  const cdp = await context.newCDPSession(page);
  const registration = new Promise<string>((resolve) => {
    cdp.on('ServiceWorker.workerRegistrationUpdated', ({ registrations }) => {
      const ours = registrations.find((r) => r.scopeURL.startsWith(BASE_URL) && !r.isDeleted);
      if (ours) resolve(ours.registrationId);
    });
  });
  await cdp.send('ServiceWorker.enable');
  const registrationId = await registration;
  const [worker] = context.serviceWorkers();
  // The headless browser refuses notifications in a worker, whatever is granted, so keep what it is
  // asked to show.
  await worker.evaluate(() => {
    const scope = globalThis as unknown as { registration: ServiceWorkerRegistration; shown: string[] };
    scope.shown = [];
    scope.registration.showNotification = async (title, options) => {
      scope.shown.push(`${title}|${options?.body}|${options?.data.path}`);
    };
  });
  await page.goto('about:blank');

  // The server looks for due reminders every ten seconds.
  await expect(async () => {
    await cdp.send('ServiceWorker.deliverPushMessage', { origin: BASE_URL, registrationId, data: '' });
    const shown = await worker.evaluate(() => (globalThis as unknown as { shown: string[] }).shown);
    expect(shown).toContain('Take the bread out|Reminder|/calendar');
  }).toPass({ timeout: 30_000, intervals: [2000] });
});
