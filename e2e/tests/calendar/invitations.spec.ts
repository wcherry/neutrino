import * as fs from 'fs';
import * as path from 'path';
import type { APIRequestContext, Browser, Page } from '@playwright/test';
import { test, expect } from '../../fixtures/base';
import { setUpEncryption } from '../../fixtures/e2ee';

/**
 * Inviting people to an event (agent_docs/calendar-invitations.md): a guest with an account answers
 * in the app and has the event in their calendar, one without answers by the link they are mailed,
 * and the organiser sees both. Mail is read from the test server's outbox.
 */

const BASE_URL = 'http://localhost:9880';
const PASSWORD = 'Password123!';
const OUTBOX = path.join(process.env.RUN_DIR ?? '/tmp/neutrino-e2e/default', 'data', 'outbox.jsonl');

const unique = (prefix: string) => `${prefix}_${Date.now()}_${Math.random().toString(36).slice(2, 8)}@example.com`;

interface Mail { to: string; subject: string; body: string; calendar?: { method: string; ics: string } }

async function mailTo(to: string, subject: string): Promise<Mail> {
  let found: Mail | undefined;
  await expect.poll(() => {
    found = fs.readFileSync(OUTBOX, 'utf8').split('\n').filter((l) => l.includes(to))
      .map((l) => JSON.parse(l) as Mail).find((m) => m.to === to && m.subject.includes(subject));
    return !!found;
  }, { timeout: 60_000 }).toBe(true);
  return found!;
}

async function signUp(request: APIRequestContext, page: Page, name: string, email: string) {
  const res = await request.post(`${BASE_URL}/api/v1/auth/register`, { data: { name, email, password: PASSWORD } });
  expect(res.ok(), await res.text()).toBeTruthy();
  // Only an address its owner has proved is theirs gets invitations in the app.
  const link = (await mailTo(email, 'erify')).body.match(/\/verify-email\?token=\S+/)![0];
  await page.goto(link);
  await expect(page.getByText('Email address verified')).toBeVisible();
  await page.goto('/sign-in');
  await page.getByLabel('Email').fill(email);
  await page.getByLabel('Password').fill(PASSWORD);
  await page.getByRole('button', { name: 'Sign in' }).click();
  await expect(page).toHaveURL(/\/drive/, { timeout: 15_000 });
  await setUpEncryption(page);
}

const other = async (browser: Browser) => (await browser.newContext({ baseURL: BASE_URL })).newPage();

test('people are invited, answer in the app or by email, and hear of changes', async ({ page, request, browser }) => {
  test.setTimeout(180_000);
  const [ada, bob, out] = [unique('ada'), unique('bob'), unique('out')];
  const bobs = await other(browser);
  await signUp(request, page, 'Ada', ada);
  await signUp(request, bobs, 'Bob', bob);

  await page.goto('/calendar');
  await page.getByRole('button', { name: 'New Event' }).click();
  await page.getByPlaceholder('Event title').fill('Team lunch');
  for (const guest of [bob, out]) {
    await page.getByPlaceholder('Add guest email').fill(guest);
    await page.getByRole('button', { name: 'Add', exact: true }).first().click();
  }
  await expect(page.getByRole('checkbox', { name: /Send an invitation to/ })).toBeChecked();
  await page.getByRole('button', { name: 'Create Event' }).click();

  // Without an account: a calendar file and a link, which asks before it answers.
  const mail = await mailTo(out, 'Invitation: Team lunch');
  expect(mail.calendar!.method).toBe('REQUEST');
  expect(JSON.stringify(mail)).not.toContain(bob);
  const stranger = await other(browser);
  await stranger.goto(mail.body.match(/Maybe: \S+?(\/invitation#\S+)/)![1]!);
  await expect(stranger.getByRole('heading', { name: 'Team lunch' })).toBeVisible();
  await stranger.getByRole('button', { name: 'Maybe' }).click();
  await expect(stranger.getByText(/You said maybe/)).toBeVisible();

  // With one: asked in the app, and in the calendar once they say yes.
  await bobs.goto('/calendar?invitations=1');
  const asked = bobs.getByRole('dialog').getByTestId('invitation');
  await expect(asked).toContainText(`From Ada (${ada})`, { timeout: 30_000 });
  await expect(bobs.getByTestId('calendar-drop-area').getByText('Team lunch')).toHaveCount(0);
  await asked.getByRole('button', { name: 'Yes' }).click();
  await expect(asked.getByRole('button', { name: 'Yes' })).toHaveAttribute('aria-pressed', 'true');
  await bobs.keyboard.press('Escape');
  await bobs.getByTestId('calendar-drop-area').getByText('Team lunch').click();
  await expect(bobs.getByText('Only they can change it')).toBeVisible();
  await expect(bobs.getByRole('button', { name: 'Edit' })).toHaveCount(0);

  await page.reload();
  await page.getByTestId('calendar-drop-area').getByText('Team lunch').click();
  await expect(page.getByTestId('event-guest').filter({ hasText: bob })).toContainText('Yes');
  await expect(page.getByTestId('event-guest').filter({ hasText: out })).toContainText('Maybe');

  await page.getByRole('button', { name: 'Edit' }).click();
  await page.getByPlaceholder('Event title').fill('Team dinner');
  await page.getByRole('button', { name: 'Save Changes' }).click();
  const changed = await mailTo(out, 'Changed: Team dinner');
  expect(changed.calendar!.ics).toContain('SEQUENCE:1');
  await bobs.reload();
  await expect(bobs.getByTestId('calendar-drop-area').getByText('Team dinner')).toBeVisible();
});
