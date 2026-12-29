/** A document's save is packed in the worker, and here if the worker cannot. */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { DocModel } from '@/lib/ooxml/docx/mapping';
import { DEFAULT_PAGE_SETUP } from '@neutrino/api-docs';
import type { LayoutMeta } from '@/lib/docBody';

const worker = vi.hoisted(() => ({ has: vi.fn(), call: vi.fn() }));
vi.mock('@/lib/workers/editorWorkerClient', () => ({ hasEditorWorker: worker.has, callEditorWorker: worker.call }));

import { writeDocxOffThread } from '@/lib/ooxml/docx/writeOffThread';

const model: DocModel = {
  doc: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'hello' }] }] },
  meta: {
    headerText: '', footerText: '', showPageNumbers: false,
    watermarkText: '', bgColor: '', docTheme: 'default', pageSetup: DEFAULT_PAGE_SETUP,
  } as LayoutMeta,
};
const isZip = (bytes: Uint8Array) => bytes[0] === 0x50 && bytes[1] === 0x4b;

beforeEach(() => { worker.has.mockReset(); worker.call.mockReset(); });

describe('writeDocxOffThread', () => {
  it('returns what the worker packed, from a model that can be posted to it', async () => {
    const packed = new Uint8Array([1, 2, 3]);
    worker.has.mockReturnValue(true);
    worker.call.mockImplementation(async (_op, args) => { structuredClone(args); return packed; });
    const opts = { title: 'T', images: new Map([['a', new Uint8Array([9])]]) };
    expect(await writeDocxOffThread(model, opts)).toBe(packed);
    expect(worker.call).toHaveBeenCalledWith('docx.write', { model, opts });
  });

  it('packs here when the worker fails', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    worker.has.mockReturnValue(true);
    worker.call.mockRejectedValue(new Error('editor worker failed'));
    expect(isZip(await writeDocxOffThread(model, { title: 'T' }))).toBe(true);
  });

  it('packs here when there is no worker', async () => {
    worker.has.mockReturnValue(false);
    expect(isZip(await writeDocxOffThread(model, { title: 'T' }))).toBe(true);
    expect(worker.call).not.toHaveBeenCalled();
  });
});
