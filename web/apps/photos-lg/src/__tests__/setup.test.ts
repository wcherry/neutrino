import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildKeyFile, createKeyring, decryptFile, encryptFileKey, encryptFileNeb1, generateFileKey, initSodium, rotateKeyring, sealThumbnail, serializeKeyring, type Keyring } from '@neutrino/e2e-crypto';
import sodium from 'libsodium-wrappers';
import { Session, SessionEnded, Stalled, headerSafe, type Saved } from '../session';
import { CODE_MILLIS, Setup, type SetupState } from '../setup';
import { Vault } from '../vault';
import { FakeServer, FakeTv, b64u } from './fakes';

let tv: FakeTv, server: FakeServer, ring: Keyring, setup: Setup;
const STORED = 'nphotolg.vault';

const open = async (session: Session, id: string) => { const sealed = await session.sealedFile(id); return decryptFile(sealed.body, session.fileKey(sealed)!); };
const reach = async <S extends SetupState['step']>(step: S) => {
  await vi.waitFor(() => { if (setup.state.step !== step) throw new Error(`at ${setup.state.step}, not ${step}`); }, { timeout: 3000, interval: 2 });
  return setup.state as Extract<SetupState, { step: S }>;
};
const offer = async () => JSON.parse((await reach('showing')).code) as { pk: string; n: string; addr: string[]; cid: string; name: string };
const sealed = (to: { pk: string; n: string }, change: object = {}) => JSON.stringify({
  t: 'neutrino-tv-response', v: 1,
  ct: b64u(sodium.crypto_box_seal(JSON.stringify({ v: 1, n: to.n, server: server.url, code: 'the-code', keyring: serializeKeyring(ring), ...change }), sodium.from_base64(to.pk, sodium.base64_variants.URLSAFE_NO_PADDING))),
});
const publish = (k = ring) => { const e = k.entries.find((x) => !x.retiredAt)!; server.published = { publicKey: b64u(e.publicKey), version: e.version }; };
async function paired(): Promise<Session> {
  void setup.show();
  tv.phoneSends(sealed(await offer()));
  await reach('confirm');
  await setup.confirm();
  return (await reach('done')).session;
}

beforeAll(initSodium);
beforeEach(() => {
  localStorage.clear();
  (tv = new FakeTv()).install();
  (server = new FakeServer()).install();
  ring = createKeyring('user-1');
  publish();
  setup = new Setup(new Vault<Saved>(), 'LG OLED77C4PUA');
});
afterEach(() => { setup.hide(); vi.useRealTimers(); vi.unstubAllGlobals(); });

describe('setting up', () => {
  it('stores nothing until the account is confirmed, then keeps it sealed', async () => {
    void setup.show();
    const o = await offer();
    expect(o).toMatchObject({ cid: 'neutrino-photos-lg', addr: ['192.168.1.40:49213'], name: 'LG OLED77C4PUA' });
    tv.phoneSends(sealed(o));
    expect((await reach('confirm')).session.email).toBe('a@example.com');
    expect(tv.listening).toBe(false);
    expect(localStorage.getItem(STORED)).toBeNull();
    expect(server.tokenRequests[0].device).toBe('LG OLED77C4PUA - Neutrino Photos');

    await setup.confirm();
    await reach('done');
    const stored = localStorage.getItem(STORED)!;
    expect(stored).not.toContain(b64u(ring.entries[0].secretKey));
    expect(stored).not.toContain('refresh-1');
    expect(Object.keys(localStorage)).toEqual([STORED]);
    expect((await Session.restore(new Vault<Saved>()))!.email).toBe('a@example.com');
  });

  it('answers a reply that is not for this code and goes on listening', async () => {
    void setup.show();
    const o = await offer();
    for (const bad of ['junk', sealed(o, { n: 'AAAA' }), sealed({ ...o, pk: b64u(sodium.crypto_box_keypair().publicKey) })]) tv.phoneSends(bad);
    await vi.waitFor(() => expect(tv.answers.map((a) => a.accepted)).toEqual([false, false, false]));
    expect(setup.state.step).toBe('showing');
    tv.phoneSends(sealed(o));
    await reach('confirm');
  });

  it('cancelling signs out and shows a new code', async () => {
    void setup.show();
    const first = await offer();
    tv.phoneSends(sealed(first));
    await reach('confirm');
    await setup.cancel();
    expect(server.revoked).toEqual(['refresh-1']);
    expect((await offer()).pk).not.toBe(first.pk);
    expect(localStorage.getItem(STORED)).toBeNull();
  });

  it.each([
    ['another account’s key', () => { server.userId = 'user-2'; }, /different account/],
    ['a key the account does not publish', () => publish(createKeyring('user-1')), /not your account’s current key/],
    ['an account that publishes none', () => { server.published = null; }, /not your account’s current key/],
  ])('refuses %s and leaves no session', async (_name, arrange, message) => {
    arrange();
    void setup.show();
    tv.phoneSends(sealed(await offer()));
    expect((await reach('failed')).message).toMatch(message);
    expect(server.revoked).toEqual(['refresh-1']);
    expect(localStorage.getItem(STORED)).toBeNull();
  });

  it('files a key under the number the account gives it', async () => {
    server.published!.version = 4;
    const session = await paired(), dek = generateFileKey(), body = new Uint8Array([1, 2, 3]);
    server.files.set('f', { sealed: encryptFileKey(dek, ring.entries[0].publicKey), version: 4, body: encryptFileNeb1(body, dek) });
    expect(await open(session, 'f')).toEqual(body);
    await expect(open(session, 'missing')).rejects.toThrow('404');
  });

  it('replaces the code before the server would stop honouring it', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    void setup.show();
    await vi.waitFor(() => expect(setup.state.step).toBe('showing'));
    const old = JSON.parse((setup.state as { code: string }).code);
    vi.advanceTimersByTime(CODE_MILLIS);
    await vi.waitFor(() => expect(JSON.parse((setup.state as { code: string }).code).pk).not.toBe(old.pk));
    tv.phoneSends(sealed(old));
    await vi.waitFor(() => expect(tv.answers).toEqual([{ id: expect.any(Number), accepted: false }]));
  });

  it('says so when there is no network, and before the phone is asked when the TV cannot keep a key', async () => {
    tv.addresses = [];
    void setup.show();
    await reach('no-network');
    setup.hide();
    tv.secure = false;
    void setup.show();
    expect((await reach('unsupported')).message).toMatch(/webOS 24/);
    expect(tv.listening).toBe(false);
  });
});

describe('a TV that is set up', () => {
  it('fetches the older keys, keeps them, and opens an older file', async () => {
    const old = ring.entries[0];
    ring = rotateKeyring(ring);
    publish();
    server.keyFile = buildKeyFile(ring);
    ring = { ...ring, entries: ring.entries.filter((e) => !e.retiredAt) };
    await paired();
    const session = (await Session.restore(new Vault<Saved>()))!, dek = generateFileKey(), body = new Uint8Array(100).fill(7);
    server.files.set('f', { sealed: encryptFileKey(dek, old.publicKey), version: 1, body: encryptFileNeb1(body, dek) });
    expect(await open(session, 'f')).toEqual(body);
  });

  it('opens a sealed cover with the key sent along, or asks an older server for it', async () => {
    const session = await paired(), dek = generateFileKey(), cover = new Uint8Array([0xff, 0xd8, 0xff, 5]);
    const entry = ring.entries.at(-1)!;
    server.files.set('f', { sealed: encryptFileKey(dek, entry.publicKey), version: entry.version, body: sealThumbnail(cover, dek) });
    for (const sent of [true, false]) {
      server.keyWithCover = sent;
      expect(await session.cover('f', '/api/v1/drive/files/f/thumbnail?v=1')).toEqual(cover);
    }
    server.files.get('f')!.body = cover;
    expect(await session.cover('f', '/api/v1/drive/files/f/thumbnail?v=2')).toEqual(cover);
  });

  it('refreshes once for requests made together, and saves the new token', async () => {
    const session = await paired();
    server.forgetAccess();
    server.keyFile = [];
    await Promise.all([session.json('/drive/key-file'), session.json('/drive/key-file'), session.json('/drive/key-file')]);
    expect(server.refreshes).toBe(1);
    const again = (await Session.restore(new Vault<Saved>()))!;
    server.forgetAccess();
    await again.json('/drive/key-file');
    expect(server.tokenRequests.at(-1)!.fields.get('refresh_token')).toBe('refresh-2');
  });

  it('forgets the account when the server ends the session', async () => {
    const session = await paired(), ended = vi.fn();
    session.onEnded = ended;
    server.forgetAccess();
    server.rejectRefresh = 400;
    await expect(session.json('/drive/key-file')).rejects.toBeInstanceOf(SessionEnded);
    expect(ended).toHaveBeenCalledOnce();
    expect(localStorage.getItem(STORED)).toBeNull();
    expect(tv.hardwareKey).toBeNull();
  });

  it('forgets nothing when the server is busy, broken or out of reach', async () => {
    const session = await paired();
    session.onEnded = () => { throw new Error('ended'); };
    server.forgetAccess();
    for (const status of [429, 408, 500, 503]) { server.rejectRefresh = status; await expect(session.json('/drive/key-file')).rejects.toThrow(); }
    server.offline = true;
    await expect(session.json('/drive/key-file')).rejects.toThrow();
    expect(localStorage.getItem(STORED)).not.toBeNull();
    expect(tv.hardwareKey).not.toBeNull();
  });

  it('asks again for a download that stops half-way, and gives up if it stops twice', async () => {
    const session = await paired(), dek = generateFileKey(), body = new Uint8Array([1, 2, 3]);
    server.files.set('f', { sealed: encryptFileKey(dek, ring.entries[0].publicKey), version: 1, body: encryptFileNeb1(body, dek) });
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const settle = async (p: Promise<unknown>) => {
      let done = false;
      p.catch(() => {}).finally(() => { done = true; });
      for (let i = 0; i < 100 && !done; i++) { await new Promise((r) => setImmediate(r)); vi.advanceTimersByTime(1000); }
      return p;
    };
    server.stalls = 1;
    expect(await settle(open(session, 'f'))).toEqual(body);
    server.stalls = 2;
    await expect(settle(open(session, 'f'))).rejects.toBeInstanceOf(Stalled);
    expect(localStorage.getItem(STORED)).not.toBeNull();
  });

  it('is removed even with no connection', async () => {
    const session = await paired();
    server.offline = true;
    await session.leave();
    expect(localStorage.getItem(STORED)).toBeNull();
    expect(await Session.restore(new Vault<Saved>())).toBeNull();
  });

  it('does not take a bus that fails for an empty vault, nor open a changed one', async () => {
    await paired();
    tv.broken = true;
    await expect(Session.restore(new Vault<Saved>())).rejects.toThrow();
    tv.broken = false;
    const stored = JSON.parse(localStorage.getItem(STORED)!);
    localStorage.setItem(STORED, JSON.stringify({ ...stored, key: btoa('x'.repeat(32)) }));
    expect(await Session.restore(new Vault<Saved>())).toBeNull();
    localStorage.setItem(STORED, JSON.stringify(stored));
    tv.hardwareKey = null;
    expect(await Session.restore(new Vault<Saved>())).toBeNull();
  });
});

it('names the TV in plain ASCII', () => {
  expect(headerSafe('LG Fernseher Küche ')).toBe('LG Fernseher Kuche');
  expect(headerSafe('电视')).toBe('LG TV');
});
