/**
 * Reading a shared file only as far as a bookmark could be: a large file named
 * `.url` is not downloaded in full to look for an address.
 */

import { describe, it, expect, vi } from 'vitest';
import { readAtMost } from '@/lib/readAtMost';

function streamed(chunks: number[], headers: Record<string, string> = {}) {
  const cancel = vi.fn();
  let i = 0;
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (i < chunks.length) controller.enqueue(new Uint8Array(chunks[i++]));
      else controller.close();
    },
    cancel,
  });
  return { response: new Response(body, { headers }), cancel, pulled: () => i };
}

describe('readAtMost', () => {
  it('returns a body within the limit, whole', async () => {
    const { response } = streamed([3, 4]);
    expect((await readAtMost(response, 10))?.length).toBe(7);
  });

  it('stops reading as soon as the body is over the limit', async () => {
    const { response, cancel, pulled } = streamed([6, 6, 6, 6, 6]);
    expect(await readAtMost(response, 10)).toBeNull();
    expect(cancel).toHaveBeenCalled();
    expect(pulled()).toBeLessThan(5);
  });

  it('reads nothing when the declared length is over the limit', async () => {
    const { response, pulled } = streamed([6], { 'content-length': '2000000000' });
    expect(await readAtMost(response, 10)).toBeNull();
    expect(pulled()).toBeLessThanOrEqual(1);
  });
});
