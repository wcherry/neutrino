import { beforeEach, describe, expect, it, vi } from 'vitest';
import 'fake-indexeddb/auto';
import { request } from '@neutrino/api-core';
import { deviceName, PushRefused, startPush, stopPush, thisDevice } from '@/lib/push';

vi.mock('@neutrino/api-core', () => ({ request: vi.fn(), createImageLoader: vi.fn() }));
const api = vi.mocked(request);

const subscription = { endpoint: 'https://fcm.googleapis.com/x', unsubscribe: vi.fn(async () => true) };
const pushManager = { getSubscription: vi.fn(async (): Promise<typeof subscription | null> => null), subscribe: vi.fn(async (_: PushSubscriptionOptionsInit) => subscription) };
const requestPermission = vi.fn(async () => 'granted');

beforeEach(async () => {
  vi.clearAllMocks();
  api.mockResolvedValue({ id: 'd1', token: 't1' });
  vi.stubGlobal('Notification', { requestPermission });
  Object.defineProperty(navigator, 'serviceWorker', {
    configurable: true, value: { ready: Promise.resolve({ pushManager }), getRegistration: async () => ({ pushManager }) },
  });
  await stopPush(false);
  vi.clearAllMocks();
});

describe('signing this device up', () => {
  it('subscribes with the server’s key and remembers the token for the service worker', async () => {
    await startPush('BAEC_-8');
    expect([...(pushManager.subscribe.mock.calls[0][0].applicationServerKey as Uint8Array)]).toEqual([4, 1, 2, 255, 239]);
    expect(JSON.parse(api.mock.calls[0][1]!.body as string)).toMatchObject({ kind: 'web', address: subscription.endpoint });
    expect(await thisDevice()).toEqual({ id: 'd1', token: 't1' });
  });

  it('asks for nothing more once permission is refused', async () => {
    requestPermission.mockResolvedValueOnce('denied');
    await expect(startPush('BAEC')).rejects.toBeInstanceOf(PushRefused);
    expect(pushManager.subscribe).not.toHaveBeenCalled();
  });

  it('undoes the subscription when the server refuses it', async () => {
    api.mockRejectedValueOnce(new Error('no'));
    await expect(startPush('BAEC')).rejects.toThrow('no');
    expect(subscription.unsubscribe).toHaveBeenCalled();
    expect(await thisDevice()).toBeNull();
  });
});

describe('stopping', () => {
  it('forgets the token, unsubscribes and tells the server', async () => {
    await startPush('BAEC');
    pushManager.getSubscription.mockResolvedValueOnce(subscription);
    await stopPush();
    expect(await thisDevice()).toBeNull();
    expect(subscription.unsubscribe).toHaveBeenCalled();
    expect(api).toHaveBeenLastCalledWith('/api/v1/push/devices/d1', { method: 'DELETE' });
  });

  it('never gets in the way of signing out', async () => {
    await startPush('BAEC');
    api.mockRejectedValueOnce(new Error('offline'));
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    await expect(stopPush()).resolves.toBeUndefined();
    expect(await thisDevice()).toBeNull();
  });
});

describe('the name of a device', () => {
  it.each([
    ['Mozilla/5.0 (Windows NT 10.0) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Safari/537.36 Edg/130.0', 'Edge on Windows'],
    ['Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15) AppleWebKit/605 (KHTML, like Gecko) Version/18 Safari/605', 'Safari on Mac'],
    ['Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605 Version/18 Mobile Safari/604', 'Safari on iPhone'],
    ['Mozilla/5.0 (Linux; Android 15) AppleWebKit/537 Chrome/130 Mobile Safari/537', 'Chrome on Android'],
    ['Mozilla/5.0 (X11; Linux x86_64; rv:130.0) Gecko/20100101 Firefox/130.0', 'Firefox on Linux'],
  ])('%s', (ua, name) => expect(deviceName(ua)).toBe(name));
});
