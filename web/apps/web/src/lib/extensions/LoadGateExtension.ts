/**
 * Holds an editor's document still until its stored content has been loaded
 * (issue #265).
 *
 * An editor mounts with an empty placeholder paragraph and the stored body is
 * written in later, once it has been downloaded and decrypted. Anything that
 * changes the document in that window lands in the placeholder — and, with
 * collaboration on, in the Y.Doc, which the load then reads as a body already
 * present and skips the stored one for. The next save writes the placeholder
 * over the file. Making the editor read-only stops typing; this stops the rest
 * (a toolbar command, a paste handler, a keyboard shortcut), since a command
 * dispatches whether or not the view is editable.
 *
 * Two kinds of change still pass, because they are the load itself:
 *  - a `setContent` that emits no update (`preventUpdate`), which is how the
 *    stored body is written in;
 *  - collaboration sync (`y-sync$`), which is how a body the collab room
 *    already holds arrives.
 */

import { Extension } from '@tiptap/react';
import { Plugin, PluginKey, type Transaction } from '@tiptap/pm/state';

export interface LoadGateOptions {
  /** Whether the document's stored content is in the editor. Read per transaction. */
  isReady: () => boolean;
}

/** y-prosemirror's sync plugin key, as its transactions carry it. */
const Y_SYNC_META = 'y-sync$';

export const loadGatePluginKey = new PluginKey('loadGate');

/** Whether `tr` may change the document of an editor whose content is not loaded yet. */
export function isLoadTransaction(tr: Transaction): boolean {
  return Boolean(tr.getMeta('preventUpdate')) || tr.getMeta(Y_SYNC_META) !== undefined;
}

export const LoadGateExtension = Extension.create<LoadGateOptions>({
  name: 'loadGate',

  addOptions() {
    return { isReady: () => true };
  },

  addProseMirrorPlugins() {
    const { isReady } = this.options;
    return [
      new Plugin({
        key: loadGatePluginKey,
        filterTransaction: (tr) => !tr.docChanged || isReady() || isLoadTransaction(tr),
      }),
    ];
  },
});
