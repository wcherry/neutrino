/** Sealing something for this device alone, under a key it holds: `base64(nonce ‖ XSalsa20-Poly1305)`. */
import { sodium } from './sodium';

export const randomSecretKey = (): Uint8Array => sodium.randombytes_buf(sodium.crypto_secretbox_KEYBYTES);

export function sealSecretBox(text: string, key: Uint8Array): string {
  const nonce = sodium.randombytes_buf(sodium.crypto_secretbox_NONCEBYTES);
  const sealed = sodium.crypto_secretbox_easy(text, nonce, key);
  const out = new Uint8Array(nonce.length + sealed.length);
  out.set(nonce);
  out.set(sealed, nonce.length);
  return sodium.to_base64(out, sodium.base64_variants.ORIGINAL);
}

/** Throws if the key is not the one it was sealed with, or anything was changed. */
export function openSecretBox(box: string, key: Uint8Array): string {
  const raw = sodium.from_base64(box, sodium.base64_variants.ORIGINAL), n = sodium.crypto_secretbox_NONCEBYTES;
  return new TextDecoder().decode(sodium.crypto_secretbox_open_easy(raw.slice(n), raw.slice(0, n), key));
}
