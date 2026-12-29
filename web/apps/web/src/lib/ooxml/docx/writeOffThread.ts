import { callEditorWorker, hasEditorWorker } from '@/lib/workers/editorWorkerClient';
import type { DocModel } from './mapping';
import type { WriteDocxOptions } from './write';

/**
 * `writeDocx` in the editor worker, so that packing a large document does not hold up typing: the
 * autosave runs it while the user is still writing.
 *
 * Falls back to this thread on any failure, not just when there is no worker. These bytes are the
 * document's save, and a real fault in the writer throws again here with its own stack.
 */
export async function writeDocxOffThread(model: DocModel, opts: WriteDocxOptions): Promise<Uint8Array> {
  if (hasEditorWorker()) {
    try {
      return await callEditorWorker('docx.write', { model, opts });
    } catch (err) {
      console.warn('[docx] the worker could not write this document; writing it here', err);
    }
  }
  const { writeDocx } = await import('./write');
  return writeDocx(model, opts);
}
