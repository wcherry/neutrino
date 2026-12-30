/** `useDiagramEditor` over a real live document, without a file, a server or anybody else. */

import { useState } from 'react';
import * as Y from 'yjs';
import { useDiagramEditor } from '@/app/(apps)/diagrams/editor/hooks/useDiagramEditor';
import { LiveDiagram, LOCAL, seedState } from '@/app/(apps)/diagrams/editor/live/liveDiagram';
import type { DiagramDocument } from '@/app/(apps)/diagrams/types';

export function useLocalEditor(initial: DiagramDocument) {
  const [{ live, history }] = useState(() => {
    const live = new LiveDiagram();
    live.load(seedState(initial));
    return { live, history: new Y.UndoManager([live.meta, live.pages], { trackedOrigins: new Set([LOCAL]) }) };
  });
  const [, redraw] = useState(0);
  const document = { ...live.read(), viewport: initial.viewport };
  const then = (change: () => void) => () => { change(); redraw((n) => n + 1); };
  return useDiagramEditor({
    document,
    canUndo: history.canUndo(),
    canRedo: history.canRedo(),
    apply: (change) => then(() => {
      const prev = { ...live.read(), viewport: initial.viewport };
      live.write(change(prev), prev);
    })(),
    undo: then(() => history.undo()),
    redo: then(() => history.redo()),
    setViewport: () => {},
  });
}
