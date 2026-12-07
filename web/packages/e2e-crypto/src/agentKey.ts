/**
 * The key an agent opens Drive files with (#361).
 *
 * A personal access token with `drive:read` or `drive:write` is a recipient of its own, like a
 * folder link: files under its folders have their DEK sealed to the agent's X25519 public key with
 * the same `crypto_box_seal` every other recipient gets, and filed under `pat:{tokenId}`. The
 * secret half lives only with the agent. When Settings makes the pair, this browser hands the
 * secret over exactly once, as the key file below, and keeps nothing.
 *
 * Key file (`neutrino-agent-key.json`):
 *
 * ```json
 * { "type": "neutrino-agent-key", "version": 1, "keySubject": "pat:…",
 *   "publicKey": "<base64url, 32 bytes>", "secretKey": "<base64url, 32 bytes>" }
 * ```
 *
 * An agent opens a file key from `GET /drive/files/{id}/key` with
 * `crypto_box_seal_open(encryptedFileKey, publicKey, secretKey)`.
 */

import { generateKeyPair, initSodium, toBase64url } from './crypto';

export const AGENT_KEY_FILE_TYPE = 'neutrino-agent-key';

export interface AgentKeyPair {
  /** base64url, no padding. */
  publicKey: string;
  /** base64url, no padding. Never sent to the server. */
  secretKey: string;
}

export interface AgentKeyFile extends AgentKeyPair {
  type: typeof AGENT_KEY_FILE_TYPE;
  version: 1;
  /** The token's key subject, `pat:{id}`. */
  keySubject: string;
}

/** A fresh agent keypair. */
export async function generateAgentKeyPair(): Promise<AgentKeyPair> {
  await initSodium();
  const kp = generateKeyPair();
  return { publicKey: toBase64url(kp.publicKey), secretKey: toBase64url(kp.secretKey) };
}

/** The key file to hand the agent, as pretty-printed JSON. */
export function agentKeyFileJson(pair: AgentKeyPair, keySubject: string): string {
  const file: AgentKeyFile = {
    type: AGENT_KEY_FILE_TYPE,
    version: 1,
    keySubject,
    publicKey: pair.publicKey,
    secretKey: pair.secretKey,
  };
  return `${JSON.stringify(file, null, 2)}\n`;
}

/** Whether `key` looks like a 32-byte X25519 public key in base64url (what the server accepts). */
export function isAgentPublicKey(key: string): boolean {
  return /^[A-Za-z0-9_-]{43}=?$/.test(key.trim());
}
