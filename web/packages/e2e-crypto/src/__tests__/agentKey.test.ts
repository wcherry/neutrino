/**
 * Agent keys (#361): a key file the agent can open what the owner sealed to it with.
 */
import { describe, it, expect, beforeAll } from 'vitest';
import { agentKeyFileJson, generateAgentKeyPair, isAgentPublicKey } from '../agentKey';
import { decryptFileKey, encryptFileKey, generateFileKey, initSodium } from '../crypto';
import { fromBase64url } from '../keystore';

beforeAll(async () => {
  await initSodium();
});

describe('agent keys', () => {
  it('opens a DEK sealed to its public key with the secret from its key file', async () => {
    const pair = await generateAgentKeyPair();
    expect(isAgentPublicKey(pair.publicKey)).toBe(true);

    const file = JSON.parse(agentKeyFileJson(pair, 'pat:t1'));
    expect(file).toMatchObject({ type: 'neutrino-agent-key', version: 1, keySubject: 'pat:t1' });

    const dek = generateFileKey();
    const sealed = encryptFileKey(dek, fromBase64url(pair.publicKey));
    const opened = decryptFileKey(sealed, fromBase64url(file.publicKey), fromBase64url(file.secretKey));
    expect(Array.from(opened)).toEqual(Array.from(dek));
  });

  it('accepts only 32-byte base64url public keys', () => {
    expect(isAgentPublicKey('AQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQE')).toBe(true);
    expect(isAgentPublicKey('AQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQE=')).toBe(true);
    expect(isAgentPublicKey('too-short')).toBe(false);
    expect(isAgentPublicKey('AQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBA+/')).toBe(false);
  });
});
