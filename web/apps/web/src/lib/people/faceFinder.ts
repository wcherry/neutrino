import type { FoundFace } from './grouping';

export interface FaceRequest { picture: Blob }
export type FaceReply = { ratio: number; faces: FoundFace[] } | { unreadable: true } | { error: string };

/** The first picture also waits for 12 MB of models and for the graphics chip to get ready. */
const TIMEOUT_MS = 180_000;

/** The page's side of `faceWorker.ts`. One picture at a time; `close` gives its memory back. */
export class FaceFinder {
  private worker: Worker | undefined;

  static readonly supported = () => typeof Worker !== 'undefined' && typeof OffscreenCanvas !== 'undefined';

  find(picture: Blob): Promise<Exclude<FaceReply, { error: string }>> {
    const worker = (this.worker ??= new Worker(new URL('./faceWorker.ts', import.meta.url), { type: 'module', name: 'neutrino-faces' }));
    return new Promise((resolve, reject) => {
      const fail = (message: string) => {
        clearTimeout(timer);
        this.close(); // It may be stuck on this one; the next picture gets a new one.
        reject(new Error(message));
      };
      const timer = setTimeout(() => fail('Finding faces took too long'), TIMEOUT_MS);
      worker.onerror = (e) => fail(e.message || 'The face finder failed');
      worker.onmessage = ({ data }: MessageEvent<FaceReply>) => {
        if ('error' in data) return fail(data.error);
        clearTimeout(timer);
        resolve(data);
      };
      worker.postMessage({ picture } satisfies FaceRequest);
    });
  }

  close() {
    this.worker?.terminate();
    this.worker = undefined;
  }
}
