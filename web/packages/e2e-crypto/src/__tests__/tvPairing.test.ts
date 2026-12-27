import { beforeAll, describe, expect, it } from 'vitest';
import sodium from 'libsodium-wrappers';
import { initSodium } from '../crypto';
import { activeEntry, createKeyring, serializeKeyring } from '../keyring';
import { closeTvPairing, createTvPairing, openTvPairingReply, pkceChallenge, type TvPairingAttempt } from '../tvPairing';
import fixture from './fixtures/tv_pairing_vectors.json';

const b64u = (b: Uint8Array) => sodium.to_base64(b, sodium.base64_variants.URLSAFE_NO_PADDING);
const unb64u = (s: string) => sodium.from_base64(s, sodium.base64_variants.URLSAFE_NO_PADDING);
const attempt = () => createTvPairing('neutrino-photos-lg', ['192.168.1.40:49213'], 'Den TV');

function reply(to: TvPairingAttempt, change: Record<string, unknown> = {}, envelope: Record<string, unknown> = {}): string {
  const pkg = { v: 1, n: to.offer.n, server: 'https://www.example.app/', code: 'the-code', keyring: serializeKeyring(createKeyring('user-1')), ...change };
  return JSON.stringify({ t: 'neutrino-tv-response', v: 1, ct: b64u(sodium.crypto_box_seal(JSON.stringify(pkg), unb64u(to.offer.pk))), ...envelope });
}

describe('TV pairing', () => {
  beforeAll(initSodium);

  it('opens the packages the iPhone sealed', () => {
    expect(fixture.vectors.length).toBeGreaterThan(1);
    for (const v of fixture.vectors) {
      const opened = openTvPairingReply(v.response, { offer: JSON.parse(v.offer), secretKey: unb64u(v.secretKey), codeVerifier: 'v' });
      expect(opened.serverUrl).toBe(v.server);
      expect(opened.code).toBe(v.code);
      expect(opened.keyring.userId).toBe(v.userId);
      expect(opened.keyring.entries.map((e) => b64u(e.secretKey))).toEqual(v.secretKeys);
      expect(activeEntry(opened.keyring).version).toBe(v.activeVersion);
    }
  });

  it('offers a challenge for a verifier that stays on the TV', async () => {
    // RFC 7636, appendix B.
    expect(await pkceChallenge('dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk')).toBe('E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM');
    const a = await attempt();
    expect(a.offer.cc).toBe(await pkceChallenge(a.codeVerifier));
    expect(JSON.stringify(a.offer)).not.toContain(a.codeVerifier);
    expect(JSON.stringify(a.offer)).not.toContain(b64u(a.secretKey));
    expect(unb64u(a.offer.n)).toHaveLength(16);
  });

  it('opens a reply to its own code, and drops a trailing slash from the server', async () => {
    const a = await attempt();
    expect(openTvPairingReply(reply(a), a)).toMatchObject({ serverUrl: 'https://www.example.app', code: 'the-code', codeVerifier: a.codeVerifier });
  });

  it('refuses anything else, always with the same message', async () => {
    const a = await attempt(), other = await attempt();
    const refused = [
      'not json', '{}', 'null', reply(other), reply(a, { n: other.offer.n }), reply(a, { v: 2 }), reply(a, { code: '' }),
      reply(a, { server: 'file:///etc/passwd' }), reply(a, { server: 'nowhere' }), reply(a, { server: null }),
      reply(a, { keyring: null }), reply(a, { keyring: { v: 1, userId: 'u', entries: [] } }),
      reply(a, {}, { t: 'neutrino-pairing-response' }), reply(a, {}, { v: 2 }), reply(a, {}, { ct: 'AAAA' }),
    ];
    for (const body of refused) expect(() => openTvPairingReply(body, a)).toThrow('That reply was not for the code on this screen.');
    expect(openTvPairingReply(reply(a), a).code).toBe('the-code');
  });

  it('opens nothing once closed', async () => {
    const a = await attempt(), body = reply(a);
    closeTvPairing(a);
    expect(() => openTvPairingReply(body, a)).toThrow();
    expect(a.secretKey.every((b) => b === 0)).toBe(true);
  });
});
