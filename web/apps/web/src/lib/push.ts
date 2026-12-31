/**
 * Notifications that arrive with Neutrino closed (`agent_docs/push-notifications.md`).
 *
 * The browser's push service only wakes the service worker (`public/sw.js`), which fetches what
 * there is to show with this device's own token. The token and the device's id are in IndexedDB,
 * because a service worker has no localStorage.
 */

import { request } from '@neutrino/api-core';

export interface PushSettings {
  reminders: boolean;
  shares: boolean;
  comments: boolean;
  requests: boolean;
  invitations: boolean;
  /** Minutes after midnight in `timezone`. Null for none. */
  quietHours: { from: number; to: number } | null;
  timezone: string;
}

export interface PushInfo {
  publicKey: string;
  settings: PushSettings;
  devices: { id: string; kind: 'web' | 'apns' | 'fcm'; name: string; createdAt: string }[];
}

export const pushApi = {
  get: () => request<PushInfo>('/api/v1/push'),
  saveSettings: (settings: PushSettings) =>
    request<PushSettings>('/api/v1/push/settings', { method: 'PUT', body: JSON.stringify(settings) }),
  addDevice: (address: string, name: string) =>
    request<{ id: string; token: string }>('/api/v1/push/devices', { method: 'POST', body: JSON.stringify({ kind: 'web', address, name }) }),
  removeDevice: (id: string) => request<void>(`/api/v1/push/devices/${id}`, { method: 'DELETE' }),
  sendTest: () => request<void>('/api/v1/push/test', { method: 'POST' }),
};

// ── This device ─────────────────────────────────────────────────────────────
// `public/sw.js` opens the same database. Keep the names the same in both.

const DB = 'neutrino-push';
const STORE = 'device';
const KEY = 'this';

export interface ThisDevice {
  id: string;
  token: string;
}

function store<T>(mode: IDBTransactionMode, work: (s: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    const open = indexedDB.open(DB, 1);
    open.onupgradeneeded = () => open.result.createObjectStore(STORE);
    open.onerror = () => reject(open.error);
    open.onsuccess = () => {
      const tx = open.result.transaction(STORE, mode);
      const asked = work(tx.objectStore(STORE));
      tx.oncomplete = () => { open.result.close(); resolve(asked.result); };
      tx.onabort = () => { open.result.close(); reject(tx.error); };
    };
  });
}

/** This device as the server knows it, or null when it isn't signed up. */
export async function thisDevice(): Promise<ThisDevice | null> {
  if (typeof indexedDB === 'undefined') return null;
  return (await store<ThisDevice | undefined>('readonly', (s) => s.get(KEY)).catch(() => undefined)) ?? null;
}

export type PushSupport = 'yes' | 'install-first' | 'no';

/** iPhones and iPads only push to a web app on the Home Screen. */
export function pushSupport(): PushSupport {
  if (typeof window === 'undefined') return 'no';
  if ('serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window) return 'yes';
  const apple = /iPhone|iPad/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  return apple ? 'install-first' : 'no';
}

/** "Firefox on Windows": what the user will know this device by in the list. */
export function deviceName(userAgent: string): string {
  const browser = /Edg\//.test(userAgent) ? 'Edge'
    : /Firefox\//.test(userAgent) ? 'Firefox'
      : /OPR\//.test(userAgent) ? 'Opera'
        : /Chrome\//.test(userAgent) ? 'Chrome'
          : /Safari\//.test(userAgent) ? 'Safari' : 'Browser';
  const system = /iPhone/.test(userAgent) ? 'iPhone'
    : /iPad/.test(userAgent) ? 'iPad'
      : /Android/.test(userAgent) ? 'Android'
        : /Windows/.test(userAgent) ? 'Windows'
          : /Mac OS X/.test(userAgent) ? 'Mac'
            : /CrOS/.test(userAgent) ? 'Chromebook'
              : /Linux/.test(userAgent) ? 'Linux' : '';
  return system ? `${browser} on ${system}` : browser;
}

function keyBytes(base64url: string): Uint8Array<ArrayBuffer> {
  const raw = atob(base64url.replace(/-/g, '+').replace(/_/g, '/'));
  return Uint8Array.from(raw, (c) => c.charCodeAt(0));
}

export class PushRefused extends Error {
  constructor() {
    super('Notifications are blocked for this site. Allow them in your browser’s site settings, then try again.');
    this.name = 'PushRefused';
  }
}

/** Sign this device up. Call it from a click: browsers only show their question then. */
export async function startPush(publicKey: string): Promise<ThisDevice> {
  if ((await Notification.requestPermission()) !== 'granted') throw new PushRefused();
  const registration = await navigator.serviceWorker.ready;
  // One made under another key (the server was set up again) would never be accepted.
  await (await registration.pushManager.getSubscription())?.unsubscribe();
  const subscription = await registration.pushManager.subscribe({
    userVisibleOnly: true, applicationServerKey: keyBytes(publicKey),
  });
  try {
    const device = await pushApi.addDevice(subscription.endpoint, deviceName(navigator.userAgent));
    await store('readwrite', (s) => s.put(device, KEY));
    return device;
  } catch (err) {
    await subscription.unsubscribe().catch(() => {});
    throw err;
  }
}

/**
 * Stop notifying this device. Never throws: it is part of signing out, which has to go on.
 * `tellServer` is false once the account is gone and there is nobody to tell it as.
 */
export async function stopPush(tellServer = true): Promise<void> {
  try {
    const device = await thisDevice();
    if (!device) return;
    await store('readwrite', (s) => s.delete(KEY));
    const registration = await navigator.serviceWorker?.getRegistration();
    await (await registration?.pushManager.getSubscription())?.unsubscribe();
    if (tellServer) await pushApi.removeDevice(device.id);
  } catch (err) {
    // The server finds out by itself: the push service says the subscription is gone.
    console.warn('[push] this device was not removed cleanly', err);
  }
}
