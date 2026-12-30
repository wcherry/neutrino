/**
 * RemoteCursorsExtension
 *
 * A Tiptap/ProseMirror extension that renders colored caret widgets for
 * remote collaborators' cursor positions, pushed into this plugin via a
 * command.
 *
 * Each remote cursor is drawn as an inline widget decoration at the `anchor`
 * position. A tiny colored label floats above showing the user's name.
 */

import { Extension } from '@tiptap/react';
import { Plugin, PluginKey } from '@tiptap/pm/state';
import { Decoration, DecorationSet, type EditorView } from '@tiptap/pm/view';

export interface RemoteUser {
  clientId: string;
  name: string;
  color: string;
  cursor: { anchor: number; head: number } | null;
}

// ── Plugin key ────────────────────────────────────────────────────────────────

export const remoteCursorsPluginKey = new PluginKey<RemoteCursorsState>('remoteCursors');

interface RemoteCursorsState {
  users: RemoteUser[];
  decorations: DecorationSet;
}

// ── Decoration builder ────────────────────────────────────────────────────────

function buildDecorations(doc: Parameters<typeof DecorationSet.create>[0], users: RemoteUser[]): DecorationSet {
  const decorations: Decoration[] = [];

  for (const user of users) {
    if (!user.cursor) continue;
    const { anchor } = user.cursor;

    // Clamp to valid document positions
    const pos = Math.max(0, Math.min(anchor, doc.content.size));

    const widget = document.createElement('span');
    widget.className = 'remote-cursor';
    widget.style.setProperty('--cursor-color', user.color);

    // The name is drawn by the stylesheet, not put in the page as text: with text in the marker,
    // Chrome could put the next letter typed beside it at the start of the word.
    widget.dataset.name = user.name;

    decorations.push(
      Decoration.widget(pos, widget, {
        key: `cursor-${user.clientId}`,
        side: -1,
      })
    );
  }

  return DecorationSet.create(doc, decorations);
}

/**
 * Put the caret back into the text it follows.
 *
 * When a word is wrapped while it is being typed (the spelling underline), the browser is left with
 * a caret behind the wrapper instead of in the word. That is the same place, except that Chrome,
 * with a marker in front of the word, puts the next letter at the word's start.
 */
export function caretIntoText(view: EditorView): void {
  if (!view.state.selection.empty || view.composing || !view.hasFocus()) return;
  const selection = view.dom.ownerDocument.getSelection();
  const at = selection?.anchorNode;
  if (!selection?.isCollapsed || !(at instanceof Element) || !view.dom.contains(at)) return;
  let last: Node | null = at.childNodes[selection.anchorOffset - 1] ?? null;
  while (last instanceof HTMLElement && last.contentEditable !== 'false') last = last.lastChild;
  if (last instanceof Text) selection.collapse(last, last.length);
}

// ── Command type augmentation ─────────────────────────────────────────────────

declare module '@tiptap/react' {
  interface Commands<ReturnType> {
    remoteCursors: {
      updateRemoteCursors: (users: RemoteUser[]) => ReturnType;
    };
  }
}

// ── Extension ──────────────────────────────────────────────────────────────────

export const RemoteCursorsExtension = Extension.create({
  name: 'remoteCursors',

  addProseMirrorPlugins() {
    return [
      new Plugin<RemoteCursorsState>({
        key: remoteCursorsPluginKey,

        state: {
          init(_config, state) {
            return { users: [], decorations: DecorationSet.empty };
          },

          apply(tr, old, _oldState, newState) {
            const meta = tr.getMeta(remoteCursorsPluginKey) as RemoteUser[] | undefined;
            const users = meta ?? old.users;

            // Remap existing decorations when the document changes
            if (tr.docChanged && !meta) {
              return {
                users,
                decorations: old.decorations.map(tr.mapping, tr.doc),
              };
            }

            return {
              users,
              decorations: buildDecorations(newState.doc, users),
            };
          },
        },

        view: () => ({
          update(view) {
            if (remoteCursorsPluginKey.getState(view.state)?.users.some((u) => u.cursor)) caretIntoText(view);
          },
        }),

        props: {
          decorations(state) {
            return remoteCursorsPluginKey.getState(state)?.decorations ?? DecorationSet.empty;
          },
        },
      }),
    ];
  },

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  addCommands(): any {
    return {
      updateRemoteCursors:
        (users: RemoteUser[]) =>
        ({ tr, dispatch }: { tr: import('@tiptap/pm/state').Transaction; dispatch: ((tr: import('@tiptap/pm/state').Transaction) => void) | undefined }) => {
          if (dispatch) {
            tr.setMeta(remoteCursorsPluginKey, users);
            dispatch(tr);
          }
          return true;
        },
    };
  },
});
