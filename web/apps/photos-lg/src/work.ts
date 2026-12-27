import type { Converted, Job, Outcome } from './worker';

declare const __WORKER__: string;
declare global { interface Window { HEIC_TO?: string } }

let converter: Promise<string> | null = null;
/** 3 MB of script, so it is read only when there is something for it. */
const loadConverter = () => converter ??= new Promise<string>((resolve, reject) => {
  const script = document.createElement('script');
  script.src = 'heic.js';
  script.onload = () => resolve(window.HEIC_TO!);
  script.onerror = () => { converter = null; reject(new Error('The photo converter did not load.')); };
  document.head.append(script);
});

class Thread {
  private readonly worker: Worker;
  private readonly waiting = new Map<number, { resolve: (v: never) => void; reject: (e: Error) => void }>();
  private last = 0;
  constructor() {
    const url = URL.createObjectURL(new Blob([__WORKER__], { type: 'text/javascript' }));
    this.worker = new Worker(url);
    this.worker.onmessage = ({ data }: MessageEvent<Outcome>) => {
      const job = this.waiting.get(data.id);
      this.waiting.delete(data.id);
      if ('error' in data) job?.reject(new Error(data.error)); else job?.resolve(data.value as never);
    };
    this.worker.onerror = (e) => this.fail(new Error(e.message || 'The worker stopped.'));
  }
  run<T>(job: Job): { done: Promise<T>; cancel: () => void } {
    const id = ++this.last;
    const done = new Promise<T>((resolve, reject) => { this.waiting.set(id, { resolve, reject }); this.worker.postMessage({ id, job }); });
    return { done, cancel: () => this.worker.postMessage({ cancel: id }) };
  }
  private fail(e: Error): void { this.waiting.forEach((w) => w.reject(e)); this.waiting.clear(); }
  stop(): void { this.worker.terminate(); this.fail(new Error('Stopped.')); }
}

export interface Work {
  /** Decrypts. The answer is the caller's own copy. */
  open(body: Uint8Array, dek: Uint8Array): Promise<Uint8Array>;
  /** A HEIC as a JPEG the screen's size. `cancel` stops it within a tile or so. */
  convert(bytes: Uint8Array, dek: Uint8Array | null): { done: Promise<Converted>; cancel: () => void };
}

/** How long the converter waits for another before its memory is given back. */
const IDLE_MILLIS = 60_000;

/** Two threads, so a conversion doesn't hold up photos that need none. */
export class Workers implements Work {
  private opener: Thread | null = null;
  private converter: Thread | null = null;
  private idle: ReturnType<typeof setTimeout> | undefined;

  open(body: Uint8Array, dek: Uint8Array): Promise<Uint8Array> { return (this.opener ??= new Thread()).run<Uint8Array>({ do: 'open', body, dek }).done; }

  convert(bytes: Uint8Array, dek: Uint8Array | null): { done: Promise<Converted>; cancel: () => void } {
    let stopped = false, stop = () => {};
    clearTimeout(this.idle);
    const done = loadConverter().then((converter) => {
      if (stopped) throw new Error('Cancelled.');
      const job = (this.converter ??= new Thread()).run<Converted>({ do: 'convert', bytes, dek, converter });
      stop = job.cancel;
      return job.done;
    }).catch((e) => {
      // One that failed may have left the TV short of memory, so the next has a fresh start.
      if (!stopped) this.rest();
      throw e;
    }).finally(() => { clearTimeout(this.idle); this.idle = setTimeout(() => this.rest(), IDLE_MILLIS); });
    return { done, cancel: () => { stopped = true; stop(); } };
  }

  private rest(): void { this.converter?.stop(); this.converter = null; }
}
