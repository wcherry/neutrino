// Runs off the page's thread: opening a large photo, and above all converting a HEIC, would freeze the
// remote for seconds. Bundled as text and started from a blob, since a page loaded from a file can't
// start a worker from another file.
import { decryptFile, encryptFileNeb1, initSodium } from '@neutrino/e2e-crypto';
import { drawHeif, readHeif, type Convert, type Heif } from './heif';

export type Job =
  | { do: 'open'; body: Uint8Array; dek: Uint8Array }
  /** `converter` is heic-to's source. With a key, the result also comes back sealed under it, to keep. */
  | { do: 'convert'; bytes: Uint8Array; dek: Uint8Array | null; converter: string };
export interface Converted { jpeg: Uint8Array; body: Uint8Array }
export type Request = { id: number; job: Job } | { cancel: number };
export type Outcome = { id: number; value: Uint8Array | Converted } | { id: number; error: string };

const EDGE = 2048;
/** The TV has four cores; one is left for the remote. */
const AT_ONCE = 3;
const scope = self as unknown as { onmessage: (e: MessageEvent<Request>) => void; postMessage(m: Outcome, transfer?: Transferable[]): void };
const ready = initSodium();
const cancelled = new Set<number>();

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
  const jpeg = new Uint8Array(await (await canvas.convertToBlob({ type: 'image/jpeg', quality: 0.9 })).arrayBuffer());
  return { jpeg, body: dek ? encryptFileNeb1(jpeg, dek) : jpeg };
}

scope.onmessage = async ({ data }) => {
  if ('cancel' in data) { cancelled.add(data.cancel); return; }
  const { id, job } = data;
  try {
    await ready;
    if (job.do === 'open') {
      const value = decryptFile(job.body, job.dek);
      scope.postMessage({ id, value }, [value.buffer]);
    } else scope.postMessage({ id, value: await convert(id, job) });
  } catch (e) { scope.postMessage({ id, error: String(e) }); }
};
