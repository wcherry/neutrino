import * as Y from 'yjs';

/**
 * A document's whole state, less the content of everything deleted from it: an open document keeps
 * that for undo, and a saved file must not. Apart from `liveFile.ts` so the editor worker can run it
 * without what that imports.
 */
export function cleanUpdate(state: Uint8Array): Uint8Array {
  const clean = new Y.Doc();
  Y.applyUpdate(clean, state);
  const out = Y.encodeStateAsUpdate(clean);
  clean.destroy();
  return out;
}
