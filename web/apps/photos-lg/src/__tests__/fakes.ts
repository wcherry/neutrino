import { vi } from 'vitest';
import sodium from 'libsodium-wrappers';

/** The TV's bus: `keymanager3` with one real property, that a wrapped key opens only while its hardware key exists; and our service. */
export class FakeTv {
  hardwareKey: string | null = null;
  secure = true;
  /** Every call fails, as when the bus is not up yet. */
  broken = false;
  addresses = ['192.168.1.40'];
  answers: { id: number; accepted: boolean }[] = [];
  private listeners: ((m: object) => void)[] = [];
  private handles = new Map<string, string>();
  private n = 0;

  install(): void {
    const tv = this;
    window.PalmServiceBridge = class {
      onservicecallback: (m: string) => void = () => {};
      private live = true;
      private readonly send = (m: object) => { if (this.live) this.onservicecallback(JSON.stringify(m)); };
      call(uri: string, payload: string) { queueMicrotask(() => tv.handle(uri.replace(/^luna:\/\/[^/]+\//, ''), JSON.parse(payload), this.send)); }
      cancel() { this.live = false; tv.listeners = tv.listeners.filter((l) => l !== this.send); }
    };
  }

  get listening(): boolean { return this.listeners.length > 0; }
  phoneSends(body: string): void { const id = ++this.n; this.listeners.forEach((l) => l({ returnValue: true, reply: { id, body } })); }

  private handle(method: string, p: Record<string, any>, send: (m: object) => void): void {
    const no = (errorCode: number) => send({ returnValue: false, errorCode, errorText: 'no' });
    if (this.broken) return no(-1);
    switch (method) {
      case 'listen': this.listeners.push(send); return send({ returnValue: true, port: 49213, addresses: this.addresses });
      case 'answer': this.answers.push(p as { id: number; accepted: boolean }); return send({ returnValue: true, won: p.accepted });
      case 'generateKey':
        if (!this.secure) return no(-1);
        if (this.hardwareKey) return no(-10002);
        this.hardwareKey = `hw${++this.n}`;
        return send({ returnValue: true });
      case 'removeKey': this.hardwareKey = null; return send({ returnValue: true });
      case 'begin': {
        if (!this.hardwareKey) return no(-10001);
        const handle = String(++this.n);
        this.handles.set(handle, p.params.purpose[0]);
        return send({ returnValue: true, handle, ...(p.params.purpose[0] === 'encrypt' ? { iv: 'aXY=' } : {}) });
      }
      case 'finish': {
        const mask = [...this.hardwareKey!.padEnd(32, '.')].map((c) => c.charCodeAt(0));
        return send({ returnValue: true, output: btoa(String.fromCharCode(...[...atob(p.data)].map((c, i) => c.charCodeAt(0) ^ mask[i % 32]))) });
      }
    }
  }
}

const token = (claims: object) => `h.${btoa(JSON.stringify(claims))}.s`;
export const b64u = (b: Uint8Array) => sodium.to_base64(b, sodium.base64_variants.URLSAFE_NO_PADDING);

/** The server, as far as setup and one file need it. */
export class FakeServer {
  url = 'https://photos.example';
  userId = 'user-1';
  published: { publicKey: string; version: number } | null = null;
  keyFile: object[] | null = null;
  files = new Map<string, { sealed: string; version: number; body: Uint8Array }>();
  expiresIn = 900;
  offline = false;
  /** How many file downloads stop half-way, without an error. */
  stalls = 0;
  rejectRefresh: number | null = null;
  revoked: string[] = [];
  refreshes = 0;
  tokenRequests: { fields: URLSearchParams; device: string | null }[] = [];
  private access = '';
  private n = 0;

  install(): void {
    vi.stubGlobal('fetch', async (input: string, init: RequestInit = {}) => {
      if (this.offline) throw new TypeError('Failed to fetch');
      const path = input.replace(`${this.url}/api/v1`, ''), headers = new Headers(init.headers);
      const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status });
      if (path === '/oauth/token') {
        const fields = init.body as URLSearchParams;
        this.tokenRequests.push({ fields, device: headers.get('X-Device-Name') });
        if (fields.get('grant_type') === 'refresh_token') {
          this.refreshes++;
          if (this.rejectRefresh) return json({}, this.rejectRefresh);
        } else if (fields.get('code') !== 'the-code') return json({}, 400);
        this.access = token({ sub: this.userId, email: 'a@example.com', n: ++this.n });
        return json({ access_token: this.access, refresh_token: `refresh-${this.n}`, expires_in: this.expiresIn });
      }
      if (path === '/oauth/revoke') { this.revoked.push((init.body as URLSearchParams).get('token')!); return json({}); }
      if (headers.get('Authorization') !== `Bearer ${this.access}`) return json({}, 401);
      if (path === `/auth/users/${this.userId}/public-key`) return this.published ? json(this.published) : json({}, 404);
      if (path === '/drive/key-file') return this.keyFile ? json({ keys: this.keyFile }) : json({}, 404);
      const file = this.files.get(path.split('/')[3]);
      if (!file) return json({}, 404);
      if (!path.endsWith('/key') && this.stalls > 0) {
        this.stalls--;
        return new Response(new ReadableStream({ start: (c) => c.enqueue(file.body.slice(0, 2)) }));
      }
      return path.endsWith('/key') ? json({ encryptedFileKey: file.sealed, keyVersion: file.version }) : new Response(file.body as BodyInit, {
        headers: this.keyWithCover && path.includes('/thumbnail') ? { 'x-file-key': file.sealed, 'x-file-key-version': String(file.version) } : {},
      });
    });
  }

  /** Off for an older server. */
  keyWithCover = true;

  /** The access token stops working, as when it expires early or the server's secret changes. */
  forgetAccess(): void { this.access = 'none'; }
}
