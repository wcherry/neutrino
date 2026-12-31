// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { focusBeforeMenu, installMenuKeys } from '../menus';

let off: () => void;
const press = (key: string) => (document.activeElement ?? document.body).dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }));
const frames = () => new Promise((r) => setTimeout(r, 80));
const focused = () => document.activeElement?.textContent;

function openMenu(): HTMLElement {
  const menu = document.createElement('div');
  menu.setAttribute('role', 'menu');
  menu.innerHTML = '<button role="menuitem">Open</button><button role="menuitem" disabled>Off</button><button role="menuitem">Rename</button>'
    + '<div role="menuitem" tabindex="-1" aria-label="Export"><div role="menu"><button role="menuitem">PDF</button></div></div>';
  document.body.append(menu);
  return menu;
}

beforeEach(() => {
  document.body.innerHTML = '<button id="opener">Menu</button>';
  document.getElementById('opener')!.focus();
  off = installMenuKeys();
});
afterEach(() => off());

describe('menus from the keyboard', () => {
  it('moves into a menu that a key opened, and back when a key closes it', async () => {
    press('Enter');
    const menu = openMenu();
    await frames();
    expect(focused()).toBe('Open');
    press('Escape');
    menu.remove();
    await frames();
    expect(focused()).toBe('Menu');
  });

  it('moves through the items, past the ones that are off and those of a menu inside', () => {
    openMenu();
    press('ArrowDown');
    expect(focused()).toBe('Open');
    press('ArrowDown');
    expect(focused()).toBe('Rename');
    press('End');
    expect(document.activeElement?.getAttribute('aria-label')).toBe('Export');
    press('ArrowDown');
    expect(focused()).toBe('Open');
    press('r');
    expect(focused()).toBe('Rename');
    press('Home');
    expect(focused()).toBe('Open');
    press('ArrowUp');
    expect(document.activeElement?.getAttribute('aria-label')).toBe('Export');
  });

  it('leaves the arrow keys alone when no menu is open', () => {
    expect(press('ArrowDown')).toBe(true);
    expect(focused()).toBe('Menu');
  });

  it('tells a dialog opened from a menu where to return to', async () => {
    press('Enter');
    const menu = openMenu();
    await frames();
    expect(focusBeforeMenu()?.id).toBe('opener');
    menu.remove();
    expect(focusBeforeMenu()?.id).toBe('opener');
    const field = document.body.appendChild(document.createElement('input'));
    field.focus();
    expect(focusBeforeMenu()).toBe(field);
  });
});

describe('dialogs', () => {
  it('takes the focus from a click, keeps Tab inside and gives the focus back', async () => {
    // jsdom lays nothing out, so say that everything is drawn.
    Element.prototype.getClientRects = () => [{}] as unknown as DOMRectList;
    document.getElementById('opener')!.click();
    const dialog = document.createElement('div');
    dialog.setAttribute('aria-modal', 'true');
    dialog.innerHTML = '<button>One</button><button>Two</button>';
    document.body.append(dialog);
    await frames();
    expect(focused()).toBe('One');
    (dialog.lastChild as HTMLElement).focus();
    press('Tab');
    expect(focused()).toBe('One');
    dialog.remove();
    await frames();
    expect(focused()).toBe('Menu');
  });
});
