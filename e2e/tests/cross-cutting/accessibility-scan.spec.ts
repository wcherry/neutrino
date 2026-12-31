/**
 * Every main screen, checked against WCAG 2.2 AA by axe-core (#124), in each look and in light and
 * dark. What a scan can't tell — whether a workflow makes sense from the keyboard — is in
 * `accessibility.spec.ts`. The whole picture is in `agent_docs/accessibility.md`.
 */
import { test, expect } from '../../fixtures/base';
import { setUpEncryption } from '../../fixtures/e2ee';
import AxeBuilder from '@axe-core/playwright';
import type { APIRequestContext, Page } from '@playwright/test';

/** Each look with each scheme. The other six themes are checked colour by colour in the web app's `themeContrast.test.ts`. */
const APPEARANCES = ['Classic', 'Light Flow', 'Quiet Precision', 'Blended Flow'].flatMap((look) =>
  ['Light', 'Dark'].map((scheme) => [look, scheme] as const),
);
const TAGS = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'];

const PUBLIC = ['/', '/sign-in', '/register', '/forgot-password', '/privacy', '/terms', '/self-host'];
const APPS = [
  '/drive', '/drive/recent', '/drive/shared', '/drive/starred', '/drive/tags', '/drive/trash', '/drive/requests',
  '/docs', '/sheets', '/slides', '/diagrams', '/drawing', '/notes', '/lists', '/photos', '/calendar', '/calendar/settings',
  '/teams', '/search', '/profile', '/import', '/atlas',
];
const SETTINGS_TABS = ['appearance', 'keyboard', 'account'];
const KINDS = ['Document', 'Spreadsheet', 'Presentation', 'Diagram', 'Drawing', 'Note', 'List'];

async function signedIn(request: APIRequestContext, page: Page): Promise<void> {
  const email = `a11y_scan_${Date.now()}_${Math.random().toString(36).slice(2, 8)}@example.com`;
  const res = await request.post('/api/v1/auth/register', { data: { name: 'Ada Reader', email, password: 'Password123!' } });
  expect(res.ok(), await res.text()).toBeTruthy();
  await page.goto('/sign-in');
  await page.getByLabel('Email').fill(email);
  await page.getByLabel('Password').fill('Password123!');
  await page.getByRole('button', { name: 'Sign in' }).click();
  await expect(page).toHaveURL(/\/drive/, { timeout: 15_000 });
  await setUpEncryption(page);
}

/** What axe finds on the page as it stands, one line for each element. */
async function scan(page: Page, where: string): Promise<string[]> {
  const { violations } = await new AxeBuilder({ page }).withTags(TAGS).analyze();
  return violations.flatMap((v) =>
    v.nodes.map((n) => {
      const c = n.any.find((a) => a.id === 'color-contrast')?.data;
      return `${where} | ${v.id} | ${n.target.join(' ')} | ${c ? `${c.fgColor} on ${c.bgColor} = ${c.contrastRatio}` : n.html.slice(0, 160)}`;
    }),
  );
}

async function settle(page: Page): Promise<void> {
  await page.waitForLoadState('load');
  await page.waitForTimeout(900);
}

/** Menus and dialogs: how to open each, from its page. */
const OVERLAYS: [string, string, (page: Page) => Promise<unknown>][] = [
  ['New menu', '/drive', (p) => p.getByRole('button', { name: 'Create new item' }).click()],
  ['account menu', '/drive', (p) => p.getByRole('button', { name: /User menu|^Account$/ }).click()],
  ['notifications', '/drive', (p) => p.getByRole('button', { name: 'Notifications', exact: true }).click()],
  ['command palette', '/drive', (p) => p.keyboard.press('ControlOrMeta+k')],
  ['upload', '/drive', async (p) => { await p.getByRole('button', { name: 'Create new item' }).click(); await p.getByRole('menuitem', { name: 'Upload' }).click(); }],
  ['file menu', '/drive', (p) => p.getByRole('button', { name: /^More options for Untitled/ }).first().click()],
  ['share', '/drive', async (p) => { await p.getByRole('button', { name: /^More options for Untitled/ }).first().click(); await p.getByRole('menuitem', { name: /^Share/ }).click(); }],
  ['rename', '/drive', async (p) => { await p.getByRole('button', { name: /^More options for Untitled/ }).first().click(); await p.getByRole('menuitem', { name: /^Rename/ }).click(); }],
  ['preview', '/drive', async (p) => {
    const token = await p.evaluate(() => localStorage.getItem('access_token'));
    await p.request.post('/api/v1/drive/files/upload', { headers: { Authorization: `Bearer ${token}` }, multipart: { file: { name: 'read me.txt', mimeType: 'text/plain', buffer: Buffer.from('Some text') } } });
    await p.reload();
    await p.getByRole('listitem', { name: 'read me.txt' }).click();
    await p.getByText('Some text').waitFor();
  }],
  ['new event', '/calendar', async (p) => { await p.getByRole('button', { name: 'Create new item' }).click(); await p.getByRole('menuitem', { name: 'Event' }).click(); }],
  ['new reminder', '/calendar', async (p) => { await p.getByRole('button', { name: 'Create new item' }).click(); await p.getByRole('menuitem', { name: 'Reminder' }).click(); }],
  ['delete account', '/settings?tab=account', (p) => p.getByRole('button', { name: 'Delete account' }).click()],
];

/** Tab through the page: what is reached with nothing to show for it, and where Tab gets stuck. */
async function tabThrough(page: Page, where: string): Promise<string[]> {
  const problems: string[] = [];
  await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
  const seen = new Set<string>();
  let last = '';
  for (let i = 0; i < 60; i += 1) {
    await page.keyboard.press('Tab');
    // A control that fades in is given time to.
    await page.waitForTimeout(160);
    const at = await page.evaluate((n) => {
      const el = document.activeElement as HTMLElement | null;
      if (!el || el === document.body) return null;
      el.dataset.tabStop ??= String(n);
      // The box drawn for a checkbox, not the invisible input over it, is what shows the ring.
      const hidden = el.matches('[type=checkbox], [type=radio]') && getComputedStyle(el).opacity === '0';
      const drawn = hidden && el.nextElementSibling ? el.nextElementSibling : el;
      const css = getComputedStyle(drawn);
      const box = drawn.getBoundingClientRect();
      let opacity = 1;
      for (let e: Element | null = drawn; e; e = e.parentElement) opacity *= parseFloat(getComputedStyle(e).opacity);
      return {
        id: el.dataset.tabStop,
        html: el.outerHTML.slice(0, 160),
        // A text field shows its caret instead.
        ring: (css.outlineStyle !== 'none' && parseFloat(css.outlineWidth) > 0) || css.boxShadow !== 'none'
          || el.matches('input:not([type=checkbox], [type=radio], [type=range], [type=file], [type=color]), textarea, [contenteditable=true], canvas'),
        visible: opacity > 0.2 && box.width > 0 && box.height > 0,
      };
    }, i);
    if (!at) break;
    if (at.id === last) {
      // Tab types in a document. Escape has to let it go.
      await page.keyboard.press('Escape');
      await page.keyboard.press('Tab');
      const moved = await page.evaluate((id) => (document.activeElement as HTMLElement | null)?.dataset.tabStop !== id, at.id);
      if (!moved) problems.push(`${where} | Tab gets stuck | ${at.html}`);
      break;
    }
    if (seen.has(at.id)) break;
    seen.add(at.id);
    last = at.id;
    if (!at.ring) problems.push(`${where} | no focus ring | ${at.html}`);
    if (!at.visible) problems.push(`${where} | focused but invisible | ${at.html}`);
  }
  if (!seen.size) problems.push(`${where} | nothing can be reached with Tab`);
  return problems;
}

const pathOf = (url: string) => url.replace(/^https?:\/\/[^/]*/, '').replace(/[?&]id=.*/, '');

/** One of each kind of file, made from the New menu. */
async function makeFiles(page: Page): Promise<string[]> {
  const editors: string[] = [];
  for (const kind of KINDS) {
    await page.goto('/drive');
    await page.getByRole('button', { name: 'Create new item' }).click();
    await page.getByRole('menuitem', { name: kind, exact: true }).click();
    await page.waitForURL(/\/editor/, { timeout: 15_000 });
    editors.push(page.url());
  }
  return editors;
}

test.describe.configure({ mode: 'parallel' });

test('the public pages', async ({ page }) => {
  test.setTimeout(120_000);
  const found: string[] = [];
  for (const path of PUBLIC) {
    await page.goto(path);
    await settle(page);
    found.push(...(await scan(page, path)), ...(await tabThrough(page, path)));
  }
  expect(found).toEqual([]);
});

for (const [look, scheme] of APPEARANCES) {
  // Two run on every pull request; the ones tagged `@full` only with the whole suite.
  const smoke = (look === 'Classic' && scheme === 'Light') || (look === 'Blended Flow' && scheme === 'Dark');
  test(`every screen in ${look}, ${scheme.toLowerCase()}`, { tag: smoke ? [] : '@full' }, async ({ page, request }) => {
    test.setTimeout(480_000);
    await signedIn(request, page);
    const editors = await makeFiles(page);
    await page.goto('/settings?tab=appearance');
    await page.getByRole('radio', { name: new RegExp(`^${look}`) }).click();
    await page.getByRole('button', { name: scheme, exact: true }).click();
    await expect(page.locator('html')).toHaveAttribute('data-theme', scheme.toLowerCase());
    await settle(page);

    const found: string[] = [];
    for (const path of [...APPS, ...SETTINGS_TABS.map((t) => `/settings?tab=${t}`), ...editors]) {
      await page.goto(path);
      await settle(page);
      found.push(...(await scan(page, pathOf(path))));
      if (smoke) found.push(...(await tabThrough(page, pathOf(path))));
    }
    for (const [name, path, open] of OVERLAYS) {
      await page.goto(path);
      await settle(page);
      await open(page);
      await page.waitForTimeout(700);
      // What an open menu half covers measures as too small; it can't be pressed until the menu closes.
      found.push(...(await scan(page, name)).filter((f) => !f.includes('| target-size |') || f.includes('role="menuitem"')));
    }
    expect(found).toEqual([]);
  });
}

test('each browser tab says what it shows', async ({ page, request }) => {
  test.setTimeout(120_000);
  await signedIn(request, page);
  const titles = new Map<string, string>();
  for (const path of ['/drive', '/docs', '/photos', '/calendar', '/teams', '/settings', ...(await makeFiles(page))]) {
    await page.goto(path);
    await expect(page).toHaveTitle(/\S+ \| \S+/, { timeout: 15_000 });
    titles.set(pathOf(path), await page.title());
  }
  expect(new Set(titles.values()).size, JSON.stringify([...titles])).toBe(titles.size);
});
