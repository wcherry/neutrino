// @vitest-environment node
import http from 'node:http';
import net from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { MAX_BODY, PairingListener, isPrivate } from '../service/listener';

let listener: PairingListener;
afterEach(() => listener?.close());

const post = (port: number, body: string, path = '/pair', method = 'POST') => new Promise<number>((resolve, reject) => {
  const req = http.request({ port, path, method, agent: false }, (res) => { res.resume(); resolve(res.statusCode!); });
  req.on('error', reject);
  req.end(body);
});

describe('the pairing listener', () => {
  it('passes a reply on and answers with the verdict; the first accepted ends it', async () => {
    const seen: string[] = [];
    let accepted = 0;
    listener = new PairingListener((id, body) => { seen.push(body); listener.answer(id, body === 'good'); }, () => { accepted++; });
    const port = await listener.listen();
    expect(await post(port, 'stray')).toBe(400);
    expect(await post(port, 'good')).toBe(204);
    expect(seen).toEqual(['stray', 'good']);
    expect(accepted).toBe(1);
    await expect(post(port, 'good')).rejects.toThrow();
  });

  it('lets only one of two good replies win', async () => {
    const ids: number[] = [];
    listener = new PairingListener((id) => { ids.push(id); if (ids.length === 2) { expect(ids.map((i) => listener.answer(i, true))).toEqual([true, false]); } });
    const port = await listener.listen();
    expect((await Promise.all([post(port, 'a'), post(port, 'b')])).sort()).toEqual([204, 400]);
  });

  it('refuses other paths, other methods and large bodies without passing them on', async () => {
    let seen = 0;
    listener = new PairingListener((id) => { seen++; listener.answer(id, true); });
    const port = await listener.listen();
    expect(await post(port, 'x', '/')).toBe(404);
    expect(await post(port, '', '/pair', 'GET')).toBe(404);
    expect(await post(port, 'x'.repeat(MAX_BODY + 1)).catch(() => 400)).toBe(400);
    // Without a declared length, the limit is found while reading.
    const raw = net.connect(port);
    raw.on('error', () => {}).resume();
    raw.write('POST /pair HTTP/1.1\r\nHost: tv\r\nTransfer-Encoding: chunked\r\n\r\n11000\r\n' + 'x'.repeat(0x11000) + '\r\n0\r\n\r\n');
    await new Promise((r) => raw.on('close', r));
    expect(seen).toBe(0);
    expect(await post(port, 'ok')).toBe(204);
  });

  it('knows a private address from a public one', () => {
    expect(['10.0.0.57', '192.168.1.4', '172.16.0.1', '172.31.9.9'].every(isPrivate)).toBe(true);
    expect(['8.8.8.8', '172.32.0.1', '169.254.1.1', '192.169.0.1', '127.0.0.1'].some(isPrivate)).toBe(false);
  });
});
