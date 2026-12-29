/**
 * How a preview is cut down to the part of the page it draws: everything under it is left out, and
 * nothing whose absence would move what is drawn; and how a block is taken back out of its SVG.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { elementsBelow, foreignContent } from '@/lib/documentPreview';

/** jsdom lays nothing out, so each element says where it is: `data-y="top,height"`. */
function page(html: string, { height = 1000, scale = 1 } = {}): HTMLElement {
  const root = document.createElement('div');
  root.innerHTML = html;
  root.dataset.y = `0,${height * scale}`;
  Object.defineProperty(root, 'offsetHeight', { value: height });
  document.body.append(root);
  for (const el of [root, ...root.querySelectorAll<HTMLElement>('[data-y]')]) {
    const [top, h] = el.dataset.y!.split(',').map(Number);
    el.getBoundingClientRect = () => new DOMRect(0, top, 100, h);
  }
  return root;
}

const ids = (set: Set<Element>) => [...set].map((el) => el.id).sort();

afterEach(() => { document.body.innerHTML = ''; });

describe('elementsBelow', () => {
  it('drops the blocks after page one and keeps the one across its edge', () => {
    const root = page(`
      <div id="editor" data-y="0,1000">
        <p id="a" data-y="0,90"></p><p id="b" data-y="90,20"></p>
        <p id="c" data-y="110,90"></p><p id="d" data-y="200,90"></p>
      </div>`);
    expect(ids(elementsBelow(root, 100))).toEqual(['c', 'd']);
  });

  it('keeps a block below the edge when a later one is above it', () => {
    const root = page('<p id="a" data-y="0,50"></p><p id="b" data-y="150,50"></p><p id="c" data-y="10,50"></p>');
    expect(ids(elementsBelow(root, 100))).toEqual([]);
  });

  it('leaves a table across the edge whole', () => {
    const root = page(`
      <table id="t" data-y="50,200"><tbody data-y="50,200">
        <tr id="r1" data-y="50,50"></tr><tr id="r2" data-y="150,50"></tr>
      </tbody></table>`);
    expect(ids(elementsBelow(root, 100))).toEqual([]);
  });

  it('measures at the zoom the page is shown at', () => {
    const root = page('<p id="a" data-y="0,50"></p><p id="b" data-y="60,50"></p>', { scale: 0.5 });
    expect(ids(elementsBelow(root, 100))).toEqual(['b']);
  });

  it('measures from the top of a page that is scrolled down', () => {
    const root = page('<p id="a" data-y="-80,50"></p><p id="b" data-y="10,50"></p><p id="c" data-y="60,50"></p>');
    root.scrollTop = 80;
    expect(ids(elementsBelow(root, 100))).toEqual(['c']);
  });
});

describe('foreignContent', () => {
  const url = (inner: string) => `data:image/svg+xml;charset=utf-8,${encodeURIComponent(
    `<svg><foreignObject width="100%" x="0">${inner}</foreignObject></svg>`)}`;

  it('takes the drawn element out of its SVG, still encoded', () => {
    const p = '<p style="color: red">50% > 40% <svg><foreignObject>é</foreignObject></svg></p>';
    expect(decodeURIComponent(foreignContent(url(p)))).toBe(p);
  });

  it('is empty when there is nothing to take', () => {
    expect(foreignContent(url(''))).toBe('');
    expect(foreignContent(`data:image/svg+xml,${encodeURIComponent('<svg/>')}`)).toBe('');
  });
});
