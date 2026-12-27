/**
 * Setting up a TV from a phone, in one scan (agent_docs/photos-tv.md §2): the TV's half.
 *
 * `pairing.ts` needs both devices to scan and a TV has no camera, so only the first code is shown
 * and the reply comes back over the local network:
 *
 *   1. the TV shows an offer: a one-time public key, a nonce, a PKCE challenge and its address
 *   2. the phone asks the server for a code for that challenge, and seals it with the keyring
 *   3. the TV opens the package, redeems the code, and asks the user to confirm the account
 *
 * The phone's half is `TVPairing.swift`; `TvPairing.kt` is this half for Android TV. The fixture
 * `tv_pairing_vectors.json` holds packages the Swift side sealed. The format is shared by all three.
 */
import { sodium } from './sodium';
import { deserializeKeyring, type Keyring } from './keyring';

export const TV_OFFER_TYPE = 'neutrino-tv-offer';
export const TV_RESPONSE_TYPE = 'neutrino-tv-response';
const NONCE_BYTES = 16;

/** The QR code. Nothing in it is secret. */
export interface TvOffer {
  t: string;
  v: number;
  /** base64url one-time X25519 public key. */
  pk: string;
  /** base64url, 16 random bytes. */
  n: string;
  /** PKCE S256 challenge. */
  cc: string;
  /** The OAuth client the code is for. */
  cid: string;
  /** `ip:port` of the listener. The phone accepts private IPv4 only. */
  addr: string[];
  name: string;
}

/** One code on screen: the offer, and the two secrets that never leave the TV. */
export interface TvPairingAttempt {
  offer: TvOffer;
  secretKey: Uint8Array;
  codeVerifier: string;
}

/** A package that opened. The code is not yet redeemed and the keyring not yet stored. */
export interface TvPairingPackage {
  serverUrl: string;
  code: string;
  codeVerifier: string;
  keyring: Keyring;
}

export class TvPairingError extends Error {
  constructor() {
    super('That reply was not for the code on this screen.');
    this.name = 'TvPairingError';
  }
}

const b64u = (bytes: Uint8Array) => sodium.to_base64(bytes, sodium.base64_variants.URLSAFE_NO_PADDING);
const unb64u = (text: string) => sodium.from_base64(text, sodium.base64_variants.URLSAFE_NO_PADDING);

/** base64url SHA-256 of the verifier's ASCII, as PKCE's S256 defines it. */
export async function pkceChallenge(verifier: string): Promise<string> {
  return b64u(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier))));
}

export async function createTvPairing(clientId: string, addresses: string[], name: string): Promise<TvPairingAttempt> {
  const pair = sodium.crypto_box_keypair();
  const codeVerifier = b64u(sodium.randombytes_buf(32));
  return {
    offer: {
      t: TV_OFFER_TYPE,
      v: 1,
      pk: b64u(pair.publicKey),
      n: b64u(sodium.randombytes_buf(NONCE_BYTES)),
      cc: await pkceChallenge(codeVerifier),
      cid: clientId,
      addr: addresses,
      name,
    },
    secretKey: pair.privateKey,
    codeVerifier,
  };
}

/** Forgets the attempt's secrets: a reply to it no longer opens. */
export function closeTvPairing(attempt: TvPairingAttempt): void {
  attempt.secretKey.fill(0);
  attempt.codeVerifier = '';
}

function httpUrl(raw: unknown): string {
  const url = new URL(raw as string);
  if (url.protocol !== 'https:' && url.protocol !== 'http:') throw new TvPairingError();
  return (raw as string).replace(/\/+$/, '');
}

/** Opens the phone's reply, or throws without saying which check failed: the sender may be anyone on the network. */
export function openTvPairingReply(body: string, attempt: TvPairingAttempt): TvPairingPackage {
  try {
    const response = JSON.parse(body) as { t?: unknown; v?: unknown; ct?: unknown };
    if (response.t !== TV_RESPONSE_TYPE || response.v !== 1 || !attempt.codeVerifier) throw new TvPairingError();
    const opened = sodium.crypto_box_seal_open(unb64u(response.ct as string), unb64u(attempt.offer.pk), attempt.secretKey);
    let pkg: { v?: unknown; n?: unknown; server?: unknown; code?: unknown; keyring?: unknown };
    try {
      pkg = JSON.parse(new TextDecoder().decode(opened));
    } finally {
      opened.fill(0);
    }
    if (pkg.v !== 1 || pkg.n !== attempt.offer.n || typeof pkg.code !== 'string' || !pkg.code) throw new TvPairingError();
    return {
      serverUrl: httpUrl(pkg.server),
      code: pkg.code,
      codeVerifier: attempt.codeVerifier,
      keyring: deserializeKeyring(pkg.keyring),
    };
  } catch {
    throw new TvPairingError();
  }
}
