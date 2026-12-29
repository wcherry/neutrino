/**
 * The page-driving vocabulary the scenarios share.
 *
 * Deliberately thin. A perf scenario should read as "open this, do that,
 * assert the median" — the selectors and the waiting belong here so that a
 * change to the Drive markup is one edit rather than forty, and so that a
 * scenario body contains nothing but the thing being measured.
 *
 * Everything here waits on something the *user* would see. A scenario that
 * waits on a network response instead reports the server's time and not the
 * app's, which is the misattribution §11 warns about.
 */

import { expect, type Locator, type Page } from '@playwright/test';

/** How long a fixture-scale render is allowed to take before it is a failure. */
export const RENDER_TIMEOUT = 120_000;

// ── Drive ───────────────────────────────────────────────────────────────────

/** The Files section of `/drive` — the grid, not Quick access above it. */
export function filesSection(page: Page): Locator {
  return page.locator('[aria-labelledby="all-files-heading"]');
}

export function driveRows(page: Page): Locator {
  return filesSection(page).getByRole('listitem');
}

/** Wait until at least one row has painted. */
export async function waitForFirstRow(page: Page): Promise<void> {
  await expect(driveRows(page).first()).toBeVisible({ timeout: RENDER_TIMEOUT });
}

/**
 * Scroll until Drive has loaded and rendered every file it has.
 *
 * `/drive` fetches 200 at a time and appends on an IntersectionObserver at the
 * bottom of the list (`CONTENTS_PAGE_SIZE` in `drive/page.tsx`), so a bare
 * `goto` renders 200 rows however many the account holds. That matters for the
 * unvirtualized-grid hypothesis in §8: the cost does not arrive on load, it
 * arrives as you scroll, and each page appends to a list that is never
 * windowed. This is what actually grows the DOM to `expected` rows.
 */
export async function loadAllDriveRows(page: Page, expected: number): Promise<number> {
  await waitForFirstRow(page);

  let previous = -1;
  for (let guard = 0; guard < 200; guard += 1) {
    const count = await loadedRowCount(page);
    if (count >= expected) break;
    if (count === previous) {
      // Two passes with no growth and the list is as long as it gets — an
      // account with fewer files than asked for, or a page that stopped
      // fetching. Either way there is nothing left to wait on.
      break;
    }
    previous = count;
    await scrollToBottom(page);
    await page
      .waitForFunction(
        ({ sel, n }) => {
          const row = document.querySelector(`${sel} [role="listitem"]`);
          return Number(row?.getAttribute('aria-setsize') ?? 0) > n;
        },
        { sel: FILES_LIST, n: count },
        { timeout: 20_000 },
      )
      .catch(() => {
        // Falls through to the no-growth check above on the next pass.
      });
  }
  // End at the bottom with the last page painted, so a scenario that wants the
  // final rows finds them in the window.
  await scrollToBottom(page);
  return loadedRowCount(page);
}

const FILES_LIST = '[aria-labelledby="all-files-heading"]';

/**
 * How many rows the listing holds — not how many are in the DOM.
 *
 * `FileGrid` renders only the rows on screen (performance roadmap P1), so a
 * count of `listitem`s is the size of the window. Every rendered row carries
 * the listing's length as `aria-setsize`, which is what this reads; a grid
 * without it (an older build) falls back to counting.
 */
async function loadedRowCount(page: Page): Promise<number> {
  return page.evaluate((sel) => {
    const rows = document.querySelectorAll(`${sel} [role="listitem"]`);
    const size = rows[0]?.getAttribute('aria-setsize');
    return size ? Number(size) : rows.length;
  }, FILES_LIST);
}

/**
 * Scroll the listing to its last row, the way a user's scrolling would.
 *
 * Deliberately not "set the scroller's `scrollTop` to its `scrollHeight`": which element scrolls
 * is only knowable once the windowed list has applied its full height, and asking a moment
 * earlier — the first paint renders a short slice — picks `<html>`, which does not scroll here
 * (the app shell's main area does). That silently left Drive at its first page of 200 in four of
 * five repeats of the first baseline run. Bringing the last *rendered* row into view instead moves
 * whatever really scrolls, and the window follows it; the walk stops when the last rendered row is
 * the last row of the listing (`aria-posinset` equals `aria-setsize`), which is where the
 * infinite-scroll sentinel sits.
 */
async function scrollToBottom(page: Page): Promise<void> {
  await page.evaluate(async (sel) => {
    const frame = () => new Promise<void>((r) => requestAnimationFrame(() => requestAnimationFrame(() => r())));
    // The element that scrolls the list: the nearest ancestor that overflows and is taller inside
    // than out. Looked up again on every pass, because which one it is only settles once the
    // windowed list has its full height.
    const scroller = (el: HTMLElement): HTMLElement | null => {
      for (let n = el.parentElement; n; n = n.parentElement) {
        const o = getComputedStyle(n).overflowY;
        if ((o === 'auto' || o === 'scroll') && n.scrollHeight > n.clientHeight) return n;
      }
      return null;
    };
    for (let i = 0; i < 200; i += 1) {
      const rows = document.querySelectorAll(`${sel} [role="listitem"]`);
      const last = rows[rows.length - 1] as HTMLElement | undefined;
      if (!last) return;
      // To the end of what is loaded, in one move. Bringing the last *rendered* row into view
      // advanced only by the window's overscan per pass — four rows in the list, four rows of six
      // in the large grid — so B1 timed this walk, six times longer in the list, rather than the
      // listing. A scroller that cannot be found yet falls back to that walk.
      const box = scroller(last);
      if (box) box.scrollTop = box.scrollHeight;
      else last.scrollIntoView({ block: 'end' });
      await frame();
      const now = document.querySelectorAll(`${sel} [role="listitem"]`);
      const end = now[now.length - 1] as HTMLElement | undefined;
      const pos = Number(end?.getAttribute('aria-posinset') ?? 0);
      const size = Number(end?.getAttribute('aria-setsize') ?? 0);
      if (!size || pos >= size) break;
    }
    document.querySelector(`${sel} [aria-live="polite"]`)?.scrollIntoView({ block: 'end' });
    await frame();
  }, FILES_LIST);
}

/**
 * Bring a row into the rendered window by scrolling the listing to it, the
 * way a user would — a windowed list only has the rows on screen in the DOM.
 * Walks the scroller a viewport at a time from the top until the row exists.
 */
export async function scrollRowIntoWindow(page: Page, fileName: string): Promise<void> {
  const row = page.getByRole('listitem', { name: fileName });
  if ((await row.count()) > 0) return;
  const scroller = await scrollerFor(page, FILES_LIST);
  await page.evaluate(
    async ({ sel, name }) => {
      const el = document.querySelector(sel);
      if (!el) return;
      const frame = () => new Promise<void>((r) => requestAnimationFrame(() => requestAnimationFrame(() => r())));
      const present = () => !!document.querySelector(`[role="listitem"][aria-label="${CSS.escape(name)}"]`);
      el.scrollTop = 0;
      await frame();
      while (!present() && el.scrollTop + el.clientHeight < el.scrollHeight) {
        el.scrollTop += el.clientHeight;
        await frame();
      }
    },
    { sel: scroller, name: fileName },
  );
}

/** Open a file's three-dot menu, the way the functional specs do. */
export async function openRowMenu(page: Page, fileName: string): Promise<void> {
  await scrollRowIntoWindow(page, fileName);
  await page.getByRole('listitem', { name: fileName }).first().hover();
  await page.getByLabel(`More options for ${fileName}`).click();
  await expect(page.getByRole('menu', { name: 'File options' })).toBeVisible({
    timeout: 15_000,
  });
}

export type ViewMode = 'Large grid' | 'Small grid' | 'Detailed list';

export async function switchView(page: Page, mode: ViewMode): Promise<void> {
  await page.getByRole('group', { name: 'View mode' }).getByLabel(mode).click();
}

export async function toggleFilterChip(page: Page, label: string): Promise<void> {
  await page.getByRole('group', { name: 'Filter files' }).getByText(label, { exact: true }).click();
}

// ── Navigation ──────────────────────────────────────────────────────────────

/** What is on screen once a page has arrived: a visible element, holding `text` if given. */
export interface Arrival {
  selector: string;
  text?: string;
}

/**
 * Click `link` and return the milliseconds from that click to `arrival` being painted.
 *
 * Timed in the page. From out here the clock also runs while Playwright finds the link, checks it
 * is stable and polls for the result, which on a slow runner came to as much as the navigation.
 * The click's own timestamp is when the input arrived, so time it spent queued behind a busy main
 * thread still counts.
 */
export async function timeNavigation(page: Page, link: Locator, arrival: Arrival): Promise<number> {
  await page.evaluate(({ selector, text }) => {
    const arrived = () => Array.from(document.querySelectorAll(selector))
      .some((el) => el.checkVisibility() && (!text || !!el.textContent?.includes(text)));
    // Something already on screen says nothing about the page being navigated to.
    if (arrived()) throw new Error(`"${selector}" is on screen before the navigation`);
    const store = window as unknown as { __hop?: Promise<number> };
    store.__hop = new Promise((resolve) => {
      window.addEventListener('click', (click) => {
        const check = () => {
          // A task queued from a frame callback runs once that frame is painted.
          if (arrived()) setTimeout(() => resolve(performance.now() - click.timeStamp), 0);
          else requestAnimationFrame(check);
        };
        requestAnimationFrame(check);
      }, { capture: true, once: true });
    });
  }, arrival);
  await link.click();
  await expect(page.locator(arrival.selector).filter({ hasText: arrival.text ?? '' }).first())
    .toBeVisible({ timeout: RENDER_TIMEOUT });
  return page.evaluate(() => (window as unknown as { __hop: Promise<number> }).__hop);
}

// ── Search ──────────────────────────────────────────────────────────────────

/** Open the command palette and return its search field and its rows for `text`. */
export async function openPalette(page: Page): Promise<{ search: Locator; hits: (text: string) => Locator }> {
  await page.getByRole('button', { name: 'Search and commands' }).click();
  const palette = page.getByRole('dialog', { name: 'Search and commands' });
  const search = palette.getByRole('combobox');
  await expect(search).toBeFocused();
  return { search, hits: (text) => palette.getByRole('option').filter({ hasText: text }) };
}

/**
 * Build the search index for what the spec seeded, and wait until `text` is found in it.
 *
 * The index syncs in the background and then not again for five minutes, and signing in already
 * spent that sync on an empty account. Without this the search runs against an empty index.
 */
export async function indexSeededFiles(page: Page, text: string): Promise<void> {
  await page.evaluate(() => {
    for (const key of Object.keys(localStorage)) {
      if (key.startsWith('neutrino:search:lastSync:')) localStorage.removeItem(key);
    }
  });
  await page.goto('/drive');
  const { search, hits } = await openPalette(page);
  await expect(async () => {
    await search.fill('');
    await search.fill(text);
    await expect(hits(text).first()).toBeVisible({ timeout: 2_000 });
  }).toPass({ timeout: RENDER_TIMEOUT });
}

// ── Editors ─────────────────────────────────────────────────────────────────

/**
 * Open an editor by file id and wait for it to be usable.
 *
 * The wait is on the editing surface rather than on the route, because every
 * one of these editors renders its chrome before the content is decrypted and
 * parsed — a scenario that stopped at the URL would report the time to paint
 * a toolbar.
 */
export async function openDoc(page: Page, fileId: string): Promise<void> {
  await page.goto(`/docs/editor?id=${fileId}`);
  await expect(page.locator('.ProseMirror')).toBeVisible({ timeout: RENDER_TIMEOUT });
  // Editable is what "the document's own content is in" looks like (issue #265):
  // the editor mounts read-only on an empty placeholder paragraph, which the
  // paragraph check below would otherwise accept, and opens once the stored
  // body has been applied.
  await expect(page.locator('.ProseMirror[contenteditable="true"]'))
    .toBeVisible({ timeout: RENDER_TIMEOUT });
  await expect(page.locator('.ProseMirror p, .ProseMirror h1, .ProseMirror h2').first())
    .toBeVisible({ timeout: RENDER_TIMEOUT });
}

/**
 * Click a button in the Docs toolbar, wherever the toolbar has put it.
 *
 * At the suite's viewport the toolbar does not fit, so it folds groups into one button each, from
 * the far end back (issue #57). A folded group's buttons are in a panel that opens from it and
 * stays open while it is used.
 */
export async function clickDocTool(page: Page, group: string, title: string): Promise<void> {
  const tool = page.getByTitle(title, { exact: true });
  const folded = page.locator('[data-tool][data-folded]').getByRole('button', { name: group, exact: true });
  await expect(tool.or(folded).first()).toBeVisible();
  if (!(await tool.isVisible())) await folded.click();
  await tool.click();
}

/**
 * Open a sheet and wait for the grid to paint — which it does before the workbook is in. Follow
 * with `waitForSheetContent` for anything that edits.
 */
export async function openSheet(page: Page, fileId: string): Promise<void> {
  await page.goto(`/sheets/editor?id=${fileId}`);
  await expect(page.locator('[data-type="cell"][id="A1"]')).toBeVisible({
    timeout: RENDER_TIMEOUT,
  });
}

/**
 * Wait until an open sheet accepts edits: its stored workbook has been applied.
 *
 * Until then the editor is locked (issue #265) and ignores a right-click, among others. The main
 * thread can be idle all through that, while the file downloads and is parsed in a worker, so
 * `waitForIdle` alone does not cover it.
 */
export async function waitForSheetContent(page: Page): Promise<void> {
  await expect(page.getByTestId('formula-bar-input')).toBeEditable({ timeout: RENDER_TIMEOUT });
}

export async function openSlides(page: Page, fileId: string): Promise<void> {
  await page.goto(`/slides/editor?id=${fileId}`);
  await expect(page.getByRole('button', { name: 'Slides' })).toBeVisible({
    timeout: RENDER_TIMEOUT,
  });
}

/**
 * How many slides the rail says the open deck has, or `null` before it knows.
 *
 * Read out of the page's text rather than with a `text=Slides (6)` locator.
 * The rail's label is split across elements and CSS-uppercased, so no single
 * element's text is the string being looked for — the locator matches nothing
 * and waits out its timeout while the number is plainly on screen.
 */
export async function slideCount(page: Page): Promise<number | null> {
  const text = await page.locator('body').innerText().catch(() => '');
  const match = /slides\s*\((\d+)\)/i.exec(text);
  return match ? Number(match[1]) : null;
}

/** Wait for the deck's thumbnail rail to report `expected` slides. */
export async function waitForSlideCount(page: Page, expected: number): Promise<void> {
  await expect
    .poll(() => slideCount(page), {
      timeout: RENDER_TIMEOUT,
      message: `the slide rail never reported ${expected} slides`,
    })
    .toBe(expected);
}

export async function openDiagram(page: Page, fileId: string): Promise<void> {
  await page.goto(`/diagrams/editor?id=${fileId}`);
  // `DiagramCanvas` draws in **SVG**, not on a `<canvas>` — Konva is the
  // Drawing app. Waiting for a `<canvas>` here waits out the full timeout on a
  // diagram that rendered correctly.
  await expect(page.getByTitle('Select (V)')).toBeVisible({ timeout: RENDER_TIMEOUT });
  await expect(page.locator('svg').first()).toBeVisible({ timeout: RENDER_TIMEOUT });
}

/** Set one cell through the formula bar — the same path `sheet-formulas.spec` uses. */
export async function setCell(page: Page, ref: string, value: string): Promise<void> {
  await page.locator(`[data-type="cell"][id="${ref}"]`).click();
  const input = page.getByTestId('formula-bar-input');
  await input.fill(value);
  await input.press('Enter');
}

// ── Scrolling ───────────────────────────────────────────────────────────────

/**
 * The element that actually scrolls under `selector`.
 *
 * The app shell scrolls a pane, not the document, and which pane differs per
 * app. Rather than hard-coding one selector per scenario, this walks up from a
 * known element and returns the first ancestor that can scroll — including
 * `document.scrollingElement`, when the page really is the scroller.
 */
async function scrollerFor(page: Page, selector: string): Promise<string> {
  return page.evaluate((sel) => {
    const start = document.querySelector(sel);
    let node: Element | null = start;
    while (node) {
      const style = getComputedStyle(node);
      const scrollable = /auto|scroll|overlay/.test(style.overflowY);
      if (scrollable && node.scrollHeight > node.clientHeight + 8) {
        // Tag it so the scroll loop can find the same element again without
        // re-walking, and without needing a stable class name.
        node.setAttribute('data-perf-scroller', '1');
        return '[data-perf-scroller="1"]';
      }
      node = node.parentElement;
    }
    document.scrollingElement?.setAttribute('data-perf-scroller', '1');
    return '[data-perf-scroller="1"]';
  }, selector);
}

/**
 * Scroll `distance` pixels in fixed steps, one per animation frame.
 *
 * A `mouse.wheel` loop would be more faithful to a user, and is also what makes
 * this measurement unusable: the wheel events are delivered asynchronously and
 * coalesced, so the scroll distance per run varies and so does everything
 * derived from it. Driving `scrollTop` frame by frame gives every repeat the
 * same distance in the same number of frames, which is what a dropped-frame
 * ratio needs to mean anything.
 */
export async function scrollThrough(
  page: Page,
  anchorSelector: string,
  opts: { distance: number; step?: number },
): Promise<void> {
  const scroller = await scrollerFor(page, anchorSelector);
  await page.evaluate(
    async ({ sel, distance, step }) => {
      const el = document.querySelector(sel);
      if (!el) return;
      const frame = (): Promise<void> =>
        new Promise((resolve) => requestAnimationFrame(() => resolve()));
      let moved = 0;
      while (moved < distance) {
        el.scrollTop += step;
        moved += step;
        await frame();
      }
    },
    { sel: scroller, distance: opts.distance, step: opts.step ?? 40 },
  );
}

/** Horizontal counterpart, for the Sheets grid. */
export async function scrollAcross(
  page: Page,
  anchorSelector: string,
  opts: { distance: number; step?: number },
): Promise<void> {
  const scroller = await scrollerFor(page, anchorSelector);
  await page.evaluate(
    async ({ sel, distance, step }) => {
      const el = document.querySelector(sel);
      if (!el) return;
      const frame = (): Promise<void> =>
        new Promise((resolve) => requestAnimationFrame(() => resolve()));
      let moved = 0;
      while (moved < distance) {
        el.scrollLeft += step;
        moved += step;
        await frame();
      }
    },
    { sel: scroller, distance: opts.distance, step: opts.step ?? 40 },
  );
}

// ── Idle ────────────────────────────────────────────────────────────────────

/**
 * Wait until the main thread has been quiet for `quietMs`.
 *
 * The "time to interactive" proxy in §5. Not the standardised TTI — that is
 * defined against a five-second window and needs a trace — but the same idea
 * and enough to tell "the page settled" from "the page is still working".
 */
export async function waitForIdle(page: Page, quietMs = 500, timeout = 30_000): Promise<void> {
  await page.evaluate(
    async ({ quiet, limit }) => {
      const start = performance.now();
      let lastLongTask = performance.now();
      const observer = new PerformanceObserver((list) => {
        for (const entry of list.getEntries()) {
          lastLongTask = Math.max(lastLongTask, entry.startTime + entry.duration);
        }
      });
      try {
        observer.observe({ type: 'longtask', buffered: true });
      } catch {
        return;
      }
      const frame = (): Promise<void> =>
        new Promise((resolve) => requestAnimationFrame(() => resolve()));
      while (performance.now() - start < limit) {
        if (performance.now() - lastLongTask > quiet) break;
        await frame();
      }
      observer.disconnect();
    },
    { quiet: quietMs, limit: timeout },
  );
}

/** Type `text` one character at a time, so each keystroke is its own interaction. */
export async function typeSlowly(
  target: Locator,
  text: string,
  delayMs = 30,
): Promise<void> {
  await target.pressSequentially(text, { delay: delayMs });
}
