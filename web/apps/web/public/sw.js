// Hand-rolled service worker for the Neutrino app shell — deliberately not
// Workbox/next-pwa (no such tooling exists in this build).
//
// Strategy:
//   - API calls (`/api/*`) are left completely untouched: `fetch` returns
//     without calling `event.respondWith(...)`, so the request goes straight
//     to the network. The `@neutrino/offline` IndexedDB layer already owns
//     per-file, DEK-aware, revision-tracked offline handling for API data —
//     a second SW-level cache of API responses would create an uncoordinated
//     stale-data source and undermine that revision-based conflict
//     detection. This is load-bearing, not an oversight.
//   - Pages (navigations) are network-first, falling back to the cached copy
//     only when the network fails. The server writes the instance's brand and
//     the organisation's preference defaults into every page it serves
//     (src/branding/inject.rs); a page served from cache would show them as
//     they were when it was cached, until the next deploy. Revalidating costs
//     a 304 when nothing changed — the page's ETag covers the injected part.
//   - Once a file is kept on this device, the page asks for every part of the
//     app to be here ('keep-app-offline'): the pages in offline-files.json and
//     all the scripts, not only those used so far. It asks again as it runs, so
//     a new deploy's are fetched too.
//   - Everything else (the static app shell: JS/CSS/manifest/icons) uses a
//     cache-first strategy: serve from cache if present, otherwise fetch from
//     the network and populate the cache for next time.
//
// __BUILD_ID__ is a placeholder replaced at build time (see
// scripts/stamp-sw-build-id.mjs) with a short git SHA (or a timestamp
// fallback), so every deploy gets a fresh cache name and the activate
// handler evicts the previous shell.
const CACHE_NAME = 'neutrino-shell-__BUILD_ID__';

const API_PATH_PREFIX = '/api/';

self.addEventListener('install', () => {
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    (async () => {
      const cacheNames = await caches.keys();
      await Promise.all(
        cacheNames
          .filter((name) => name !== CACHE_NAME)
          .map((name) => caches.delete(name)),
      );
      await self.clients.claim();
    })(),
  );
});

/** A page is one file whatever its query (`/docs/editor?id=…`), with or without the last slash. */
async function cachedPage(cache, request) {
  const exact = await cache.match(request, { ignoreSearch: true });
  if (exact) return exact;
  const { pathname } = new URL(request.url);
  return cache.match(pathname.endsWith('/') ? pathname.slice(0, -1) : `${pathname}/`, { ignoreSearch: true });
}

const FILE_LIST = '/offline-files.json';
let keeping = null;

/** Fetch what is missing of the app, a few files at a time. The list itself goes in last, to say so. */
async function keepAppOffline() {
  const cache = await caches.open(CACHE_NAME);
  if (await cache.match(FILE_LIST)) return;
  const list = await fetch(FILE_LIST, { cache: 'no-cache' });
  if (!list.ok) return;
  const files = await list.clone().json();
  const next = async () => {
    for (let file = files.pop(); file; file = files.pop()) {
      if (await cache.match(file)) continue;
      const response = await fetch(file);
      if (!response.ok) throw new Error(`${file}: ${response.status}`);
      await cache.put(file, response);
    }
  };
  await Promise.all(Array.from({ length: 6 }, next));
  await cache.put(FILE_LIST, list);
}

self.addEventListener('message', (event) => {
  if (event.data?.type !== 'keep-app-offline') return;
  keeping ??= keepAppOffline()
    .catch((err) => { console.warn('[sw] could not keep the app offline', err); })
    .finally(() => { keeping = null; });
  event.waitUntil(keeping);
});

// ── Push notifications (agent_docs/push-notifications.md) ───────────────────
//
// A push has no content. It says there is something to fetch, and this asks the server for it with
// the token this device was given (src/lib/push.ts puts it in IndexedDB, under the same names).

function pushDevice() {
  return new Promise((resolve, reject) => {
    const open = indexedDB.open('neutrino-push', 1);
    open.onupgradeneeded = () => open.result.createObjectStore('device');
    open.onerror = () => reject(open.error);
    open.onsuccess = () => {
      const tx = open.result.transaction('device', 'readonly');
      const asked = tx.objectStore('device').get('this');
      tx.oncomplete = () => { open.result.close(); resolve(asked.result); };
      tx.onabort = () => { open.result.close(); reject(tx.error); };
    };
  });
}

async function pushRequest(path, body) {
  const device = await pushDevice();
  if (!device) return null;
  const response = await fetch(`/api/v1/push/${path}`, {
    method: 'POST',
    headers: { 'X-Push-Token': device.token, 'Content-Type': 'application/json' },
    body: body && JSON.stringify(body),
  });
  if (!response.ok) throw new Error(`push ${path}: ${response.status}`);
  return response.status === 204 ? null : response.json();
}

const NOTIFICATION = { icon: '/favicon.ico' };
/** More than this at once, and one notification says how many. */
const MOST_AT_ONCE = 4;

async function showNews() {
  let messages;
  try {
    messages = (await pushRequest('fetch'))?.messages ?? [];
  } catch (err) {
    console.warn('[sw] could not fetch notifications', err);
    // A browser that was woken has to show something, or it takes the permission away.
    messages = [{ tag: 'news', title: 'Neutrino', body: 'You have something new.', path: '/' }];
  }
  if (messages.length > MOST_AT_ONCE) {
    messages = [{ tag: 'news', title: 'Neutrino', body: `You have ${messages.length} new notifications.`, path: '/drive' }];
  }
  await Promise.all(messages.map(({ tag, title, body, path }) =>
    self.registration.showNotification(title, { ...NOTIFICATION, body, tag, data: { path } })));
}

self.addEventListener('push', (event) => {
  event.waitUntil(showNews());
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const target = new URL(event.notification.data?.path ?? '/', self.location.origin);
  event.waitUntil(
    (async () => {
      const windows = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
      // One that is there already. Any other may be a document someone is writing in.
      const there = windows.find((w) => {
        const url = new URL(w.url);
        return url.pathname.replace(/\/$/, '') === target.pathname.replace(/\/$/, '') && (!target.search || url.search === target.search);
      });
      if (there) await there.focus();
      else await self.clients.openWindow(target.href);
    })(),
  );
});

// The browser replaced the subscription by itself; the old address no longer works.
self.addEventListener('pushsubscriptionchange', (event) => {
  event.waitUntil(
    (async () => {
      const options = event.oldSubscription?.options;
      const next = event.newSubscription ?? (options && (await self.registration.pushManager.subscribe(options)));
      if (next) await pushRequest('move', { address: next.endpoint });
    })(),
  );
});

self.addEventListener('fetch', (event) => {
  const url = new URL(event.request.url);

  // Never intercept API calls — let them hit the network directly.
  if (url.pathname.startsWith(API_PATH_PREFIX)) {
    return;
  }

  // Only handle same-origin GET requests for the app shell.
  if (event.request.method !== 'GET' || url.origin !== self.location.origin) {
    return;
  }

  if (event.request.mode === 'navigate') {
    event.respondWith(
      (async () => {
        const cache = await caches.open(CACHE_NAME);
        try {
          const response = await fetch(event.request);
          if (response && response.status === 200) {
            cache.put(event.request, response.clone());
          }
          return response;
        } catch (err) {
          const cached = await cachedPage(cache, event.request);
          if (cached) return cached;
          throw err;
        }
      })(),
    );
    return;
  }

  event.respondWith(
    (async () => {
      const cache = await caches.open(CACHE_NAME);
      const cached = await cache.match(event.request);
      if (cached) {
        return cached;
      }

      const response = await fetch(event.request);
      // Response bodies can only be read once — clone before caching so the
      // browser can still consume the original for this request.
      if (response && response.status === 200) {
        cache.put(event.request, response.clone());
      }
      return response;
    })(),
  );
});
