import { createHash, randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { test, expect } from '../../fixtures/base';
import { setUpEncryption } from '../../fixtures/e2ee';

const BASE_URL = 'http://localhost:9880';

/**
 * Connecting an app (agent_docs/claude-connector.md) as an app on this computer does it: from the
 * connector's address alone, through the browser, to reading the calendar, until it is
 * disconnected in Settings.
 */
test('an app is connected in the browser, reads what was ticked, and is disconnected', async ({ page }) => {
  const email = `connect_${Date.now()}@example.com`;
  const password = 'Password123!';
  await page.request.post(`${BASE_URL}/api/v1/auth/register`, { data: { name: 'Connect User', email, password } });

  let arrived: (search: URLSearchParams) => void = () => {};
  const app = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://localhost');
    res.end('Connected');
    if (url.pathname === '/callback') arrived(url.searchParams);
  }).listen(0);
  const redirect = `http://localhost:${(app.address() as AddressInfo).port}/callback`;

  const refused = await page.request.post(`${BASE_URL}/mcp`, { data: {} });
  expect(refused.status()).toBe(401);
  const metadata = /resource_metadata="([^"]+)"/.exec(refused.headers()['www-authenticate'])![1];
  const about = await (await page.request.get(metadata)).json();
  const server = await (await page.request.get(`${about.authorization_servers[0]}/.well-known/oauth-authorization-server`)).json();
  const client = await (await page.request.post(server.registration_endpoint, { data: { redirect_uris: [redirect] } })).json();
  const verifier = randomBytes(32).toString('base64url');
  const address = `${server.authorization_endpoint}?${new URLSearchParams({
    response_type: 'code', client_id: client.client_id, redirect_uri: redirect, state: 'abc', resource: about.resource,
    code_challenge: createHash('sha256').update(verifier).digest('base64url'), code_challenge_method: 'S256',
  })}`;

  // Signed out: sign in, and land back on the same request.
  await page.goto(address);
  await page.getByLabel('Email').fill(email);
  await page.getByLabel('Password').fill(password);
  await page.getByRole('button', { name: 'Sign in' }).click();
  await expect(page.getByRole('heading', { name: /Let an app on this computer/ })).toBeVisible({ timeout: 15_000 });
  await expect(page.getByText(`Signed in as ${email}`)).toBeVisible();

  const no = new Promise<URLSearchParams>((r) => { arrived = r; });
  await page.getByRole('button', { name: 'Cancel' }).click();
  expect((await no).get('error')).toBe('access_denied');

  await page.goto(address);
  const tasksAccess = page.getByRole('radiogroup', { name: 'Tasks access' });
  await tasksAccess.getByRole('radio', { name: 'Read & change' }).click();
  await expect(page.getByLabel('It may also delete tasks')).not.toBeChecked();
  const yes = new Promise<URLSearchParams>((r) => { arrived = r; });
  await page.getByRole('button', { name: 'Connect', exact: true }).click();
  const answer = await yes;
  expect(answer.get('state')).toBe('abc');
  const tokens = await (await page.request.post(server.token_endpoint, {
    form: { grant_type: 'authorization_code', client_id: client.client_id, code: answer.get('code')!, redirect_uri: redirect, code_verifier: verifier },
  })).json();
  const call = (method: string, params = {}) =>
    page.request.post(about.resource, {
      headers: { authorization: `Bearer ${tokens.access_token}` },
      data: { jsonrpc: '2.0', id: 1, method, params },
    });
  const listed = await (await call('tools/call', { name: 'list_calendars', arguments: {} })).json();
  expect(listed.result.structuredContent.calendars.length).toBeGreaterThan(0);
  await call('tools/call', { name: 'create_task', arguments: { title: 'Buy milk' } });
  const tasks = await (await call('tools/call', { name: 'list_tasks', arguments: {} })).json();
  expect(tasks.result.structuredContent.tasks.map((t: { title: string }) => t.title)).toContain('Buy milk');
  const tools = await (await call('tools/list')).json();
  const names = tools.result.tools.map((t: { name: string }) => t.name);
  expect(names).toContain('update_task');
  expect(names).not.toContain('delete_task');
  expect(names).not.toContain('create_event');

  await page.goto(`${BASE_URL}/settings?tab=security`);
  await setUpEncryption(page);
  await page.goto(`${BASE_URL}/settings?tab=security`);
  const row = page.getByTestId('connected-app-row');
  await expect(row).toContainText('Calendar: read (all calendars) · Tasks: read & write (all lists)', { timeout: 15_000 });
  await row.getByRole('button', { name: /^Activity of/ }).click();
  await expect(page.getByText('list_calendars')).toBeVisible();
  await row.getByRole('button', { name: /^Disconnect/ }).click();
  await page.getByRole('button', { name: 'Disconnect', exact: true }).click();
  await expect(row).toHaveCount(0);
  expect((await call('tools/list')).status()).toBe(401);
  app.close();
});
