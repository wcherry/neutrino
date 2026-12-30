/**
 * The parts Neutrino adds to an Office file, next to the ones Office reads.
 *
 * `neutrino/live.json` is the live state (below). `neutrino/model.json` is only read: files saved before
 * the writers in `lib/ooxml/` were complete kept the editor's whole model there, and the Office parts beside
 * it held less. It counts only if nothing rewrote the package since, which `digest` tells. The next save
 * writes everything as Office content, and leaves the part out.
 */

import { bytesToBase64 } from '@neutrino/api-lists/base64';
import { parseStamp, type LiveStamp } from '@/lib/liveStamp';
import { stripOoxmlExtension, type OoxmlApp } from '@neutrino/api-core';

/** The part that held the editor's own model. */
export const NEUTRINO_MODEL_PART = 'neutrino/model.json';

const CONTENT_TYPES_PART = '[Content_Types].xml';

/**
 * `[Content_Types].xml` must give every extension in the package a content
 * type, or the package is malformed and Word refuses to open it. `.json` is
 * not one OOXML declares, so adding the model part means adding this too.
 */
const JSON_CONTENT_TYPE = '<Default Extension="json" ContentType="application/json"/>';

interface ModelEnvelope {
  version: 1;
  app: OoxmlApp;
  /** Fingerprint of every part of the package except this one. */
  digest: string;
  /** The editor's serialized model — the same string the legacy format stored. */
  model: string;
}

/** A zip's local file header. Cheap way to reject bytes that cannot be a package. */
export function looksLikeOoxml(bytes: Uint8Array): boolean {
  return bytes.length >= 4
    && bytes[0] === 0x50 && bytes[1] === 0x4b && bytes[2] === 0x03 && bytes[3] === 0x04;
}

type LoadedZip = Awaited<ReturnType<typeof loadZip>>;

async function loadZip(bytes: Uint8Array) {
  const JSZip = (await import('jszip')).default;
  return JSZip.loadAsync(bytes);
}

async function declareJson(zip: LoadedZip): Promise<void> {
  const contentTypes = zip.file(CONTENT_TYPES_PART);
  if (!contentTypes) return;
  const xml = await contentTypes.async('string');
  if (!/Extension="json"/i.test(xml)) {
    zip.file(CONTENT_TYPES_PART, xml.replace(/(<Types\b[^>]*>)/, `$1${JSON_CONTENT_TYPE}`));
  }
}

/**
 * FNV-1a over every part except the model, name included, in a fixed order.
 *
 * Not a cryptographic hash and not meant to be: the question it answers is
 * "did something rewrite this package behind our back", where the alternative
 * to a cheap answer is no answer at all. Names are hashed alongside contents so
 * an added or removed part registers even when nothing else moved.
 */
async function digestParts(zip: LoadedZip): Promise<string> {
  const names = Object.keys(zip.files)
    .filter((name) => name !== NEUTRINO_MODEL_PART && !zip.files[name].dir)
    .sort();

  let hash = 0xcbf29ce484222325n;
  const mask = 0xffffffffffffffffn;
  const prime = 0x100000001b3n;
  const mix = (byte: number) => {
    hash = ((hash ^ BigInt(byte)) * prime) & mask;
  };

  const encoder = new TextEncoder();
  for (const name of names) {
    for (const byte of encoder.encode(name)) mix(byte);
    const content = await zip.files[name].async('uint8array');
    for (const byte of content) mix(byte);
  }
  return hash.toString(16).padStart(16, '0');
}

/**
 * `ooxml` with the editor's `model` stored alongside it. Only for a file that
 * already has one and is changed without being written again (`setPackageKind`).
 *
 * Any model already in `ooxml` is replaced rather than added to, so packing the
 * output of a previous pack is idempotent.
 */
export async function packNeutrinoModel(
  ooxml: Uint8Array,
  app: OoxmlApp,
  model: string,
): Promise<Uint8Array> {
  const zip = await loadZip(ooxml);
  zip.remove(NEUTRINO_MODEL_PART);

  // Declare the extension *before* fingerprinting: the digest has to cover the
  // package as it will be stored, or every read would see a mismatch and throw
  // away the model this just wrote.
  await declareJson(zip);

  const envelope: ModelEnvelope = {
    version: 1,
    app,
    digest: await digestParts(zip),
    model,
  };
  zip.file(NEUTRINO_MODEL_PART, JSON.stringify(envelope));

  return zip.generateAsync({ type: 'uint8array', compression: 'DEFLATE' });
}

/**
 * The editor model stored in `bytes`, or null when there is none to trust —
 * a package written by another tool, one whose model belongs to a different
 * editor, or one whose parts have changed since the model was written. Every
 * null means the same thing to the caller: parse the OOXML instead.
 */
export async function readNeutrinoModel(
  bytes: Uint8Array,
  app: OoxmlApp,
): Promise<string | null> {
  if (!looksLikeOoxml(bytes)) return null;
  try {
    const zip = await loadZip(bytes);
    const entry = zip.file(NEUTRINO_MODEL_PART);
    if (!entry) return null;

    const envelope = JSON.parse(await entry.async('string')) as ModelEnvelope | null;
    if (!envelope || envelope.version !== 1 || envelope.app !== app) return null;
    if (typeof envelope.model !== 'string') return null;
    if (envelope.digest !== (await digestParts(zip))) return null;

    return envelope.model;
  } catch {
    return null;
  }
}

/**
 * The live state a package was saved with (`agent_docs/diagrams-live-editing.md`, "Documents").
 *
 * A loose part, not a `customXml/` one: Office drops it when it saves the file, which is right, as
 * the state is then no longer the document's. Kept or not, `savedAs` says whether it still counts.
 */
export const LIVE_STATE_PART = 'neutrino/live.json';

/** What the part says, for a writer that puts it in itself. */
export const liveStatePart = (stamp: LiveStamp): string => JSON.stringify({ ...stamp, state: bytesToBase64(stamp.state) });

export async function packLiveState(ooxml: Uint8Array, stamp: LiveStamp): Promise<Uint8Array> {
  const zip = await loadZip(ooxml);
  await declareJson(zip);
  zip.file(LIVE_STATE_PART, liveStatePart(stamp));
  return zip.generateAsync({ type: 'uint8array', compression: 'DEFLATE' });
}

/** The live state in `bytes`, or null when there is none. */
export async function readLiveState(bytes: Uint8Array): Promise<LiveStamp | null> {
  if (!looksLikeOoxml(bytes)) return null;
  try {
    const entry = (await loadZip(bytes)).file(LIVE_STATE_PART);
    return entry ? parseStamp(JSON.parse(await entry.async('string'))) : null;
  } catch {
    return null;
  }
}

/**
 * The document title to show for a Drive file the editors opened as OOXML.
 *
 * The file is named `Budget.xlsx` because that is what has to land on disk; the
 * title bar says `Budget`.
 */
export function titleFromFileName(name: string): string {
  return stripOoxmlExtension(name);
}
