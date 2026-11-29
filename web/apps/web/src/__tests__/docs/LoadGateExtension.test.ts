/**
 * The load gate (issue #265): before an editor's stored content is in, nothing
 * changes its document except the load itself — a `setContent` that emits no
 * update, or collaboration sync. A toolbar command dispatches whether or not
 * the view is editable, so read-only alone does not stop it.
 */

import { describe, it, expect, afterEach } from 'vitest';
import { Editor } from '@tiptap/react';
import StarterKit from '@tiptap/starter-kit';
import { LoadGateExtension } from '@/lib/extensions/LoadGateExtension';

let editor: Editor | null = null;
let ready = false;

function makeEditor() {
  ready = false;
  editor = new Editor({
    extensions: [StarterKit, LoadGateExtension.configure({ isReady: () => ready })],
    content: '<p></p>',
  });
  return editor;
}

afterEach(() => {
  editor?.destroy();
  editor = null;
});

describe('LoadGateExtension', () => {
  it('refuses an edit before the content is loaded', () => {
    const ed = makeEditor();
    ed.commands.insertContent('typed text here');
    ed.chain().toggleBold().insertContent('bold').run();
    expect(ed.getText()).toBe('');
  });

  it('lets the load write the stored body in', () => {
    const ed = makeEditor();
    ed.commands.setContent('<p>Stored text</p>', false);
    expect(ed.getText()).toBe('Stored text');
  });

  it('refuses a setContent that reports itself as an edit', () => {
    const ed = makeEditor();
    // An import or paste replaces the document with emitUpdate on; that is an edit.
    ed.commands.setContent('<p>Imported</p>', true);
    expect(ed.getText()).toBe('');
  });

  it('lets collaboration sync through', () => {
    const ed = makeEditor();
    const tr = ed.state.tr.insertText('From the room', 1).setMeta('y-sync$', { isChangeOrigin: true });
    ed.view.dispatch(tr);
    expect(ed.getText()).toBe('From the room');
  });

  it('allows everything once the content is loaded', () => {
    const ed = makeEditor();
    ed.commands.setContent('<p>Stored</p>', false);
    ready = true;
    ed.commands.insertContentAt(ed.state.doc.content.size - 1, ' and typed');
    expect(ed.getText()).toBe('Stored and typed');
  });

  it('never blocks a change that leaves the document alone', () => {
    const ed = makeEditor();
    ed.commands.setTextSelection(1);
    expect(ed.state.selection.from).toBe(1);
  });
});
