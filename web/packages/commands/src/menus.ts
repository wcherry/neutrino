/**
 * The keyboard in menus and dialogs (#124): every open `role="menu"` and `aria-modal` dialog in
 * the app, whichever component drew it.
 *
 * - Opening one from the keyboard moves the focus to its first item; opening it with the pointer
 *   leaves the focus alone, and the first arrow key then goes to the menu.
 * - Up and Down move through the items and wrap; Home and End go to the ends; a letter goes to the
 *   next item that starts with it.
 * - When the menu closes after a key, the focus goes back to what opened it. A dialog that opens
 *   from the menu asks for the same place with `focusBeforeMenu`, to return there when it closes.
 */
import { addKeyHandler, isEditableTarget } from './dispatcher';

const DIALOG = '[aria-modal="true"]';
const FOCUSABLE = ':is(button, input, select, textarea):not([disabled]), a[href], [contenteditable="true"], [tabindex]:not([tabindex="-1"])';
const ITEM = '[role^="menuitem"]:not([disabled]):not([aria-disabled="true"])';
/** Frames to wait for a menu to appear or go: it may be drawn after a request, or fade out. */
const FRAMES = 30;

let opener: HTMLElement | null = null;

function topMenu(): HTMLElement | null {
  const inside = document.activeElement?.closest<HTMLElement>('[role="menu"]');
  if (inside) return inside;
  // The last one drawn is on top; a menu inside another is reached through it.
  const open = [...document.querySelectorAll<HTMLElement>('[role="menu"]')].filter((m) => !m.parentElement?.closest('[role="menu"]'));
  return open[open.length - 1] ?? null;
}

/** The menu's own items, not those of a menu inside it. */
function itemsOf(menu: HTMLElement): HTMLElement[] {
  return [...menu.querySelectorAll<HTMLElement>(ITEM)].filter((el) => el.closest('[role="menu"]') === menu);
}

function focusItem(el: HTMLElement | undefined): void {
  if (!el) return;
  if (!el.hasAttribute('tabindex') && el.tabIndex < 0) el.tabIndex = -1;
  el.focus();
}

export function focusFirstItem(menu: HTMLElement): void {
  focusItem(itemsOf(menu)[0]);
}

/** Run `step` each frame until it returns true. */
function untilDone(step: () => boolean, frames = FRAMES): void {
  if (frames > 0) requestAnimationFrame(() => { if (!step()) untilDone(step, frames - 1); });
}

/** Where the focus was before the menu that just closed, if it is lost now; otherwise where it is. */
export function focusBeforeMenu(): HTMLElement | null {
  const now = document.activeElement as HTMLElement | null;
  const lost = !now || now === document.body || !!now.closest('[role="menu"]');
  return lost && opener?.isConnected ? opener : now;
}

function topDialog(): HTMLElement | null {
  const open = document.querySelectorAll<HTMLElement>(DIALOG);
  return open[open.length - 1] ?? null;
}

function stopsIn(dialog: HTMLElement): HTMLElement[] {
  return [...dialog.querySelectorAll<HTMLElement>(FOCUSABLE)].filter((el) => el.tabIndex >= 0 && el.getClientRects().length > 0);
}

/** After a key or a click: if a dialog opened over `before`, move into it, and back when it closes. */
function watchForDialog(before: HTMLElement | null, had: HTMLElement | null): void {
  untilDone(() => {
    const dialog = topDialog();
    if (!dialog || dialog === had) return false;
    // One that manages its own focus (`Modal`) has it by now, and gives it back itself.
    if (dialog.contains(document.activeElement)) return true;
    const back = focusBeforeMenu() ?? before;
    const first = stopsIn(dialog)[0];
    if (first) first.focus({ preventScroll: true });
    else {
      dialog.tabIndex = -1;
      dialog.focus({ preventScroll: true });
    }
    const gone = new MutationObserver(() => {
      if (dialog.isConnected) return;
      gone.disconnect();
      if (document.activeElement === document.body && back?.isConnected) back.focus({ preventScroll: true });
    });
    gone.observe(document.body, { childList: true, subtree: true });
    return true;
    // Longer than for a menu: a dialog's code may still have to load.
  }, 120);
}

function onClick(): void {
  watchForDialog(document.activeElement as HTMLElement | null, topDialog());
}

/** Tab in a dialog goes round it. True if the key was used. */
function tabInDialog(e: KeyboardEvent): boolean {
  const dialog = topDialog();
  // Something opened from the dialog (a colour picker, a suggestion list) may be drawn outside it.
  const active = document.activeElement as HTMLElement | null;
  if (!dialog || (active && active !== document.body && !dialog.contains(active) && active.closest('[role="dialog"], [role="menu"], [role="listbox"]'))) return false;
  const stops = stopsIn(dialog);
  if (!stops.length) return false;
  const [first, last] = [stops[0], stops[stops.length - 1]];
  if (active && dialog.contains(active) && active !== (e.shiftKey ? first : last)) return false;
  (e.shiftKey ? last : first).focus();
  return true;
}

function onKeyDown(e: KeyboardEvent): void {
  if (e.isComposing) return;
  if (e.key === 'Tab' && !e.ctrlKey && !e.metaKey && !e.altKey) {
    if (tabInDialog(e)) {
      e.preventDefault();
      e.stopImmediatePropagation();
    }
    return;
  }
  if (e.ctrlKey || e.metaKey || e.altKey) return;
  const active = document.activeElement as HTMLElement | null;
  const inMenu = active?.closest<HTMLElement>('[role="menu"]') ?? null;

  // Opening a row of a list is a key press and no click.
  if (e.key === 'Enter' && !isEditableTarget(e.target)) watchForDialog(active, topDialog());

  // A key that may open a menu.
  if (!inMenu && (e.key === 'Enter' || e.key === ' ' || e.key === 'ContextMenu' || (e.key === 'F10' && e.shiftKey)) && !isEditableTarget(e.target)) {
    if (!active || active === document.body || topMenu()) return;
    untilDone(() => {
      const menu = topMenu();
      if (!menu) return document.activeElement !== active;
      if (!menu.contains(document.activeElement)) {
        opener = active;
        focusFirstItem(menu);
      }
      return true;
    }, 10);
    return;
  }

  // A key that may close the one the focus is in.
  if (inMenu && (e.key === 'Enter' || e.key === ' ' || e.key === 'Escape')) {
    untilDone(() => {
      if (inMenu.isConnected) return document.activeElement !== active;
      if (document.activeElement === document.body && opener?.isConnected) opener.focus();
      return true;
    });
    return;
  }

  const letter = e.key.length === 1 && e.key !== ' ' && !!inMenu;
  if (!letter && !['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(e.key)) return;
  // Typing in a menu's own search box, or anywhere with no menu open.
  if (isEditableTarget(e.target) && inMenu) return;
  const menu = inMenu ?? topMenu();
  if (!menu) return;
  const items = itemsOf(menu);
  if (!items.length) return;
  const at = active ? items.indexOf(active) : -1;
  if (!inMenu) opener = active === document.body ? null : active;

  let next: HTMLElement | undefined;
  if (e.key === 'ArrowDown') next = items[(at + 1) % items.length];
  else if (e.key === 'ArrowUp') next = items[at <= 0 ? items.length - 1 : at - 1];
  else if (e.key === 'Home') next = items[0];
  else if (e.key === 'End') next = items[items.length - 1];
  else {
    const key = e.key.toLowerCase();
    next = [...items.slice(at + 1), ...items.slice(0, at + 1)]
      .find((el) => (el.getAttribute('aria-label') ?? el.textContent ?? '').trim().toLowerCase().startsWith(key));
    if (!next) return;
  }
  // The sheet, canvas or list under the menu must not move as well.
  e.preventDefault();
  e.stopImmediatePropagation();
  focusItem(next);
}

/** Listen until the returned function is called. The app shell does this once. */
export function installMenuKeys(): () => void {
  const offKeys = addKeyHandler('keydown', onKeyDown, 'capture');
  // Capture, so that what had the focus before the click's own handlers ran is known. Enter and
  // Space on a button are clicks too.
  document.addEventListener('click', onClick, true);
  return () => {
    offKeys();
    document.removeEventListener('click', onClick, true);
  };
}
