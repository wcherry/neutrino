/** The caret beside a word that was just underlined goes back into it (see `caretIntoText`). */

import { afterEach, describe, it, expect } from 'vitest';
import type { EditorView } from '@tiptap/pm/view';
import { caretIntoText } from '@/lib/extensions/RemoteCursorsExtension';

function setUp(html: string, offset: number, over: object = {}) {
  document.body.innerHTML = `<div><p>${html}</p></div>`;
  const dom = document.body.firstElementChild as HTMLElement;
  getSelection()!.collapse(dom.firstElementChild, offset);
  caretIntoText({ dom, composing: false, hasFocus: () => true, state: { selection: { empty: true } }, ...over } as unknown as EditorView);
  const { anchorNode, anchorOffset } = getSelection()!;
  return `${anchorNode?.nodeName}:${anchorOffset}`;
}

describe('caretIntoText', () => {
  afterEach(() => { document.body.innerHTML = ''; });

  it('moves to the end of the text before the caret', () => {
    expect(setUp('<i data-name="Ann"></i><span>Lef</span>', 2)).toBe('#text:3');
    expect(setUp('<i></i><span><b>Le</b><b>ft</b></span> go', 2)).toBe('#text:2');
  });

  it('leaves a caret that follows no text', () => {
    expect(setUp('<i></i><br>', 1)).toBe('P:1');
    expect(setUp('<span>Lef</span>', 0)).toBe('P:0');
  });

  it('does not touch a selection, or a caret an input method is using', () => {
    expect(setUp('<span>Lef</span>', 1, { composing: true })).toBe('P:1');
    expect(setUp('<span>Lef</span>', 1, { hasFocus: () => false })).toBe('P:1');
    expect(setUp('<span>Lef</span>', 1, { state: { selection: { empty: false } } })).toBe('P:1');
  });
});
