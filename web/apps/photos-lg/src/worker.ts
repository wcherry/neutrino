// Runs off the page's thread: opening a large photo, and above all converting a HEIC, would freeze the
// remote for seconds. Bundled as text and started from a blob, since a page loaded from a file can't
// start a worker from another file.
import { decryptFile, encryptFileNeb1, initSodium } from '@neutrino/e2e-crypto';
import { Arranger, type Answer, type Step } from './arrange';
import { drawHeif, drawingOn, readHeif, type Convert, type Heif } from './heif';
import type { Item } from './model';
import { sizeOf } from './pictureSize';

export type Job =
  /** Decrypts, unless there is no key, and makes a photo far larger than the screen fit it. */
  | { do: 'open'; body: Uint8Array; dek: Uint8Array | null }
  /** Steps go to the one library this worker is putting in order. */
  | { do: 'arrange'; step: Step }
  /** `converter` is heic-to's source. With a key, the result also comes back sealed under it, to keep. */
  | { do: 'convert'; bytes: Uint8Array; dek: Uint8Array | null; converter: string };
/** `body` is what to keep in place of the original, sealed like it, when it was made smaller. */
export interface Opened { bytes: Uint8Array; body: Uint8Array | null }
export interface Converted { jpeg: Uint8Array; body: Uint8Array }
export type Request = { id: number; job: Job } | { cancel: number };
export type Outcome = { id: number; value: Opened | Converted | Answer } | { id: number; part: Item[] } | { id: number; error: string };

const EDGE = 2048;
/** The TV has four cores; one is left for the remote. */
const AT_ONCE = 3;
const scope = self as unknown as { onmessage: (e: MessageEvent<Request>) => void; postMessage(m: Outcome, transfer?: Transferable[]): void };
const ready = initSodium();
const cancelled = new Set<number>();
const arranger = new Arranger();
/** Between parts of the library, for the page to draw a frame. */
const FRAME_MILLIS = 16;

let converters: Convert[] = [];
/** Each time heic-to's source is run it has a worker of its own. */
function converterFrom(source: string): Convert {
  const heicTo = new Function(`${source};return HeicTo`)() as (o: { blob: Blob; type: 'bitmap' }) => Promise<ImageBitmap>;
  return (blob) => heicTo({ blob, type: 'bitmap' });
}

async function convert(id: number, { bytes, dek, converter }: Extract<Job, { do: 'convert' }>): Promise<Converted> {
  if (!converters.length) converters = Array.from({ length: AT_ONCE }, () => converterFrom(converter));
  let heif: Heif, use = converters;
  try { heif = readHeif(bytes); } catch (e) {
    console.warn('converting whole, because', e);
    const whole = await converters[0](new Blob([bytes as BlobPart])), { width, height } = whole;
    // It is then a picture of one tile, already converted.
    heif = { width, height, columns: 1, rows: 1, tileWidth: width, tileHeight: height, tiles: [() => bytes], p3: false, turns: [] };
    use = [async () => whole];
  }
  const canvas = await drawHeif(heif, EDGE, use, () => cancelled.has(id));
  const jpeg = await jpegOf(canvas);
  return { jpeg, body: dek ? encryptFileNeb1(jpeg, dek) : jpeg };
}

const jpegOf = async (canvas: OffscreenCanvas) => new Uint8Array(await (await canvas.convertToBlob({ type: 'image/jpeg', quality: 0.9 })).arrayBuffer());

async function open({ body, dek }: Extract<Job, { do: 'open' }>): Promise<Opened> {
  const bytes = dek ? decryptFile(body, dek) : body, size = sizeOf(bytes);
  if (!size || Math.max(...size) <= EDGE * 1.25) return { bytes, body: null };
  try {
    const whole = await createImageBitmap(new Blob([bytes as BlobPart])), scale = EDGE / Math.max(whole.width, whole.height);
    const canvas = new OffscreenCanvas(Math.round(whole.width * scale), Math.round(whole.height * scale)), context = drawingOn(canvas);
    // At about half its size the quick way looks as good, and takes the TV half as long.
    context.imageSmoothingQuality = scale < 0.45 ? 'medium' : 'low';
    context.drawImage(whole, 0, 0, canvas.width, canvas.height);
    whole.close();
    const jpeg = await jpegOf(canvas);
    return { bytes: jpeg, body: dek ? encryptFileNeb1(jpeg, dek) : jpeg.slice() };
  } catch (e) {
    console.warn('shown at its full size, because', e);
    return { bytes, body: null };
  }
}

scope.onmessage = async ({ data }) => {
  if ('cancel' in data) { cancelled.add(data.cancel); return; }
  const { id, job } = data;
  try {
    await ready;
    if (job.do === 'open') {
      const value = await open(job);
      scope.postMessage({ id, value }, [value.bytes.buffer]);
    } else if (job.do === 'arrange') {
      // At the start there is nothing to draw meanwhile.
      const pause = job.step.is === 'finish' ? FRAME_MILLIS : 0;
      const value = await arranger.step(job.step, async (part) => { scope.postMessage({ id, part }); if (pause) await new Promise((r) => { setTimeout(r, pause); }); });
      scope.postMessage({ id, value }, value.bytes ? [value.bytes.buffer] : []);
    } else scope.postMessage({ id, value: await convert(id, job) });
  } catch (e) { scope.postMessage({ id, error: String(e) }); }
};
