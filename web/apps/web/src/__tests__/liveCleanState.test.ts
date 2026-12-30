import { afterEach, describe, expect, it, vi } from 'vitest';
import * as Y from 'yjs';

const worker = vi.hoisted(() => ({ has: true, call: vi.fn() }));
vi.mock('@/lib/workers/editorWorkerClient', () => ({
  hasEditorWorker: () => worker.has,
  callEditorWorker: worker.call,
}));

import { cleanUpdate } from '@/lib/cleanUpdate';
import { cleanUpdateOffThread } from '@/lib/liveFile';

function stateWithSecretDeleted(): Uint8Array {
  const doc = new Y.Doc({ gc: false });
  const text = doc.getText('t');
  text.insert(0, 'kept SECRET');
  text.delete(5, 6);
  return Y.encodeStateAsUpdate(doc);
}
const holds = (state: Uint8Array, word: string) => new TextDecoder().decode(state).includes(word);

describe('the state a live file is saved with', () => {
  afterEach(() => { worker.has = true; worker.call.mockReset(); vi.restoreAllMocks(); });

  it('is prepared by the worker', async () => {
    worker.call.mockImplementation(async (_op: string, { state }: { state: Uint8Array }) => cleanUpdate(state));
    const whole = stateWithSecretDeleted();
    expect(holds(whole, 'SECRET')).toBe(true);
    const saved = await cleanUpdateOffThread(whole);
    expect(worker.call).toHaveBeenCalledWith('live.clean', { state: whole });
    expect(holds(saved, 'SECRET')).toBe(false);
    expect(holds(saved, 'kept')).toBe(true);
  });

  it('never holds deleted content, even when the worker fails or there is none', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    worker.call.mockRejectedValue(new Error('gone'));
    expect(holds(await cleanUpdateOffThread(stateWithSecretDeleted()), 'SECRET')).toBe(false);
    worker.has = false;
    expect(holds(await cleanUpdateOffThread(stateWithSecretDeleted()), 'SECRET')).toBe(false);
    expect(worker.call).toHaveBeenCalledTimes(1);
  });
});
