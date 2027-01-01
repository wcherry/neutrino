/**
 * A file's cover thumbnail, sealed with the file's own key so the server can't see it
 * (`agent_docs/sealed-thumbnails.md`): the letters `NTH1`, then what `encryptFile` makes of the image.
 */
import { decryptFile, encryptFile } from './crypto';

const MAGIC = new TextEncoder().encode('NTH1');

/** Whether these bytes are a sealed thumbnail, not a picture anyone can open. */
export function isSealedThumbnail(bytes: Uint8Array): boolean {
  return MAGIC.every((byte, i) => bytes[i] === byte);
}

export function sealThumbnail(image: Uint8Array, dek: Uint8Array): Uint8Array {
  const body = encryptFile(image, dek);
  const sealed = new Uint8Array(MAGIC.length + body.length);
  sealed.set(MAGIC);
  sealed.set(body, MAGIC.length);
  return sealed;
}

export function openThumbnail(sealed: Uint8Array, dek: Uint8Array): Uint8Array {
  if (!isSealedThumbnail(sealed)) throw new Error('Not a sealed thumbnail');
  return decryptFile(sealed.subarray(MAGIC.length), dek);
}
