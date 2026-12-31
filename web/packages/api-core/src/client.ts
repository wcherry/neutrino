/**
 * Core API client — base fetch wrapper, common types, and token management.
 *
 * All responses follow camelCase JSON (Serde rename_all = "camelCase").
 * Error envelope: { error: { code: string; message: string } }
 */

export const BASE_URL = process.env.NEXT_PUBLIC_API_URL ?? '';

// ---------------------------------------------------------------------------
// Common types
// ---------------------------------------------------------------------------

export interface ApiError {
  error: {
    code: string;
    message: string;
  };
}

export interface PaginatedResponse<T> {
  items: T[];
  total: number;
  page: number;
  pageSize: number;
  totalPages: number;
}

export interface ListQuery {
  page?: number;
  pageSize?: number;
  sortBy?: string;
  sortDir?: 'asc' | 'desc';
}

// ---------------------------------------------------------------------------
// Internal HTTP helpers
// ---------------------------------------------------------------------------

export class ApiClientError extends Error {
  constructor(
    public readonly statusCode: number,
    public readonly code: string,
    message: string
  ) {
    super(message);
    this.name = 'ApiClientError';
  }
}

const AUTH_LOGIN_PATH = '/api/v1/auth/login';
const AUTH_REGISTER_PATH = '/api/v1/auth/register';
const AUTH_REFRESH_PATH = '/api/v1/auth/refresh';
const LOGIN_REDIRECT_PATH = '/sign-in/';
/**
 * Pages a signed-out visitor is allowed to stay on. A 401 anywhere else bounces
 * to sign-in, so the marketing pages have to be listed here or the landing page
 * redirects itself away from the very people it exists for. Both slash variants
 * are listed because `trailingSlash` is on but in-app links are written without.
 */
const PUBLIC_PATHS = [
  '/',
  '/sign-in',
  '/sign-in/',
  '/register',
  '/register/',
  '/self-host',
  '/self-host/',
  '/privacy',
  '/privacy/',
  '/terms',
  '/terms/',
  '/share',
];
type Tokens = {
  accessToken: string;
  /** Absent when the server put it in a cookie. */
  refreshToken?: string;
  tokenType: string;
  expiresIn: number;
};

let refreshInFlight: Promise<Tokens | null> | null = null;

/**
 * Header naming the client that made a request, so the live "your drive changed" signal the write
 * provokes can be recognised as our own echo and skipped. Read by `shared::drive_events` on the
 * server and reflected back on the signal as `originClientId`.
 */
const CLIENT_ID_HEADER = 'X-Neutrino-Client-Id';

let clientId: string | null = null;

/**
 * This tab's identity, for the life of the page.
 *
 * Deliberately *not* persisted: two tabs must not share an id, or each would discard the other's
 * change signals and both would sit on a stale listing — the exact bug the signal exists to fix.
 * A reload gets a fresh id, which costs nothing, since the fresh page re-reads everything anyway.
 */
export function getClientId(): string {
  if (clientId) return clientId;
  clientId = Math.random().toString(36).slice(2) + Date.now().toString(36);
  return clientId;
}

function getClientIdHeader(): Record<string, string> {
  if (typeof window === 'undefined') return {};
  return { [CLIENT_ID_HEADER]: getClientId() };
}

/**
 * Asks the server to keep the refresh token in a cookie scripts can't read, rather than hand it
 * over. Only possible when the app is served by the server itself, which is every deployment; a
 * build pointed at another origin keeps the token in `localStorage`.
 */
export function sessionCookieHeader(): Record<string, string> {
  return BASE_URL === '' ? { 'X-Session-Cookie': '1' } : {};
}

/** Keeps what a sign-in or refresh returned. */
export function storeTokens(tokens: Tokens): void {
  localStorage.setItem('access_token', tokens.accessToken);
  if (tokens.refreshToken) localStorage.setItem('refresh_token', tokens.refreshToken);
  // It is in the cookie now, also when it was in here until this refresh.
  else localStorage.removeItem('refresh_token');
}

export function getAuthHeader(): Record<string, string> {
  if (typeof window === 'undefined') return {};
  const token = localStorage.getItem('access_token');
  if (!token || token === 'undefined' || token === 'null') return {};
  return { Authorization: `Bearer ${token}` };
}

/**
 * The signed-in user's id, read from the access token's `sub` claim rather
 * than an extra round trip to `/auth/me` — every drive listing that needs to
 * address the caller's own root folder (whose id *is* the user's id; see
 * `GET /api/v1/drive/folders/{id}`) can resolve it synchronously this way.
 * Not a verification of the token — the server still does that on every
 * request — just a cheap read of a claim already sitting in local storage.
 */
export function getCurrentUserId(): string | null {
  if (typeof window === 'undefined') return null;
  const token = localStorage.getItem('access_token');
  if (!token || token === 'undefined' || token === 'null') return null;
  const payload = token.split('.')[1];
  if (!payload) return null;
  try {
    const json = atob(payload.replace(/-/g, '+').replace(/_/g, '/'));
    const claims = JSON.parse(json) as { sub?: string };
    return claims.sub ?? null;
  } catch {
    return null;
  }
}

export function shouldSkipRefresh(path: string): boolean {
  return (
    path.startsWith(AUTH_LOGIN_PATH) ||
    path.startsWith(AUTH_REGISTER_PATH) ||
    path.startsWith(AUTH_REFRESH_PATH)
  );
}

export function clearAuthAndRedirect(): void {
  if (typeof window === 'undefined') return;
  localStorage.removeItem('access_token');
  localStorage.removeItem('refresh_token');
  if (!PUBLIC_PATHS.includes(window.location.pathname)) {
    window.location.assign(LOGIN_REDIRECT_PATH);
  }
}

function storedRefreshToken(): string | null {
  const token = localStorage.getItem('refresh_token');
  if (!token || token === 'undefined' || token === 'null') return null;
  return token;
}

async function postRefresh(token: string | null): Promise<Tokens | null> {
  try {
    const res = await fetch(`${BASE_URL}${AUTH_REFRESH_PATH}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...sessionCookieHeader() },
      body: JSON.stringify(token ? { refreshToken: token } : {}),
    });

    if (!res.ok) return null;
    const tokens = await res.json() as Tokens;
    storeTokens(tokens);
    return tokens;
  } catch {
    return null;
  }
}

/**
 * Trade the stored refresh token for a new pair.
 *
 * Refresh is rotating, so the token that was sent is spent whether or not this
 * caller is the one that used it. `refreshTokensOnce` keeps one tab from
 * racing itself, but nothing keeps a *second* tab — or the phone signed into
 * the same account — from refreshing at the same moment, and the loser of that
 * race would report failure, which every caller answers by clearing the
 * session and bouncing to sign-in. That is what stopped a Google Takeout
 * import mid-run: hours of uploads across a fifteen-minute access token, so
 * the race comes up every quarter of an hour.
 *
 * The server now honours a token replayed within a short grace window, and
 * this is the other half: if the request failed and the stored tokens have
 * changed underneath us, someone else has already rotated them, so retry once
 * with what they left rather than declaring the session dead.
 *
 * The token is normally in a cookie this code can't see (`sessionCookieHeader`),
 * so it is the access token that shows whether anybody is, or has just been,
 * signed in. A refresh token found in `localStorage` is from before that and is
 * sent once, which moves it to the cookie.
 */
export async function refreshTokens(refreshToken?: string): Promise<Tokens | null> {
  if (typeof window === 'undefined') return null;
  const before = localStorage.getItem('access_token');
  const token = refreshToken ?? storedRefreshToken();
  if (!token && (BASE_URL !== '' || !before)) return null;

  const tokens = await postRefresh(token);
  if (tokens) return tokens;

  const rotated = storedRefreshToken();
  if (rotated && rotated !== token) return postRefresh(rotated);
  const after = localStorage.getItem('access_token');
  return after && after !== before ? postRefresh(null) : null;
}

export async function refreshTokensOnce(): Promise<Tokens | null> {
  if (refreshInFlight) return refreshInFlight;
  refreshInFlight = (async () => {
    try {
      return await refreshTokens();
    } finally {
      refreshInFlight = null;
    }
  })();
  return refreshInFlight;
}

export type RequestConfig = {
  retry?: boolean;
  auth?: 'auto' | 'none';
  responseType?: 'json' | 'blob' | 'text' | 'none';
  onUploadProgress?: (percent: number) => void;
  /** Sees a successful answer's headers. Not with `onUploadProgress`. */
  onHeaders?: (headers: Headers) => void;
};

function requestWithXhr<T>(path: string, options: RequestInit, config: RequestConfig): Promise<T> {
  return new Promise((resolve, reject) => {
    const url = `${BASE_URL}${path}`;
    const includeAuth = config.auth !== 'none';
    const xhr = new XMLHttpRequest();

    if (config.responseType === 'blob') xhr.responseType = 'blob';

    xhr.upload.addEventListener('progress', (e) => {
      if (e.lengthComputable && config.onUploadProgress) {
        config.onUploadProgress(Math.round((e.loaded / e.total) * 100));
      }
    });

    xhr.addEventListener('load', () => {
      if (xhr.status === 401 && includeAuth && !shouldSkipRefresh(path)) {
        if (!config.retry) {
          refreshTokensOnce().then((refreshed) => {
            if (refreshed) {
              requestWithXhr<T>(path, options, { ...config, retry: true }).then(resolve, reject);
            } else {
              clearAuthAndRedirect();
              reject(new ApiClientError(401, 'UNAUTHENTICATED', 'Session expired'));
            }
          }).catch(reject);
          return;
        }
        clearAuthAndRedirect();
        reject(new ApiClientError(401, 'UNAUTHENTICATED', 'Session expired'));
        return;
      }

      if (xhr.status >= 200 && xhr.status < 300) {
        if (xhr.status === 204 || config.responseType === 'none') {
          resolve(undefined as unknown as T);
        } else if (config.responseType === 'blob') {
          resolve(xhr.response as T);
        } else if (config.responseType === 'text') {
          resolve(xhr.responseText as unknown as T);
        } else {
          try {
            resolve(JSON.parse(xhr.responseText) as T);
          } catch {
            reject(new Error('Invalid response from server'));
          }
        }
      } else {
        try {
          const err = JSON.parse(xhr.responseText) as ApiError;
          reject(new ApiClientError(xhr.status, err.error.code, err.error.message));
        } catch {
          reject(new ApiClientError(xhr.status, 'UNKNOWN_ERROR', `HTTP ${xhr.status}`));
        }
      }
    });

    xhr.addEventListener('error', () => reject(new Error('Network error')));
    xhr.addEventListener('abort', () => reject(new Error('Request aborted')));

    xhr.open(options.method ?? 'GET', url);

    if (includeAuth) {
      const authHeaders = getAuthHeader();
      Object.entries(authHeaders).forEach(([k, v]) => xhr.setRequestHeader(k, v));
    }
    // Uploads come through this path, and an upload is the change most likely to race with its own
    // signal — so the echo header matters here at least as much as on `fetch`.
    Object.entries(getClientIdHeader()).forEach(([k, v]) => xhr.setRequestHeader(k, v));
    if (!(options.body instanceof FormData)) {
      xhr.setRequestHeader('Content-Type', 'application/json');
    }

    xhr.send(options.body as XMLHttpRequestBodyInit | null);
  });
}

export async function request<T>(
  path: string,
  options: RequestInit = {},
  config: RequestConfig = {}
): Promise<T> {
  if (config.onUploadProgress) {
    return requestWithXhr<T>(path, options, config);
  }

  const url = `${BASE_URL}${path}`;
  const includeAuth = config.auth !== 'none';
  const isFormData = options.body instanceof FormData;

  const headers: Record<string, string> = {
    ...(isFormData ? {} : { 'Content-Type': 'application/json' }),
    ...(options.headers as Record<string, string> | undefined),
    ...(includeAuth ? getAuthHeader() : {}),
    ...getClientIdHeader(),
  };

  const res = await fetch(url, { ...options, headers });

  if (res.status === 401 && includeAuth && !shouldSkipRefresh(path)) {
    if (!config.retry) {
      const refreshed = await refreshTokensOnce();
      if (refreshed) {
        return request<T>(path, options, { ...config, retry: true });
      }
    }
    clearAuthAndRedirect();
    throw new ApiClientError(401, 'UNAUTHENTICATED', 'Session expired');
  }

  if (!res.ok) {
    let errorBody: ApiError | null = null;
    try {
      errorBody = (await res.json()) as ApiError;
    } catch {
      // response body is not JSON
    }
    throw new ApiClientError(
      res.status,
      errorBody?.error?.code ?? 'UNKNOWN_ERROR',
      errorBody?.error?.message ?? `HTTP ${res.status}`
    );
  }

  config.onHeaders?.(res.headers);
  if (res.status === 204 || config.responseType === 'none') {
    return undefined as unknown as T;
  }

  if (config.responseType === 'blob') {
    return res.blob() as unknown as Promise<T>;
  }

  if (config.responseType === 'text') {
    return res.text() as unknown as Promise<T>;
  }

  return res.json() as Promise<T>;
}

/** Files asked for per request by `listEveryDriveFile`. */
const LIST_EVERY_PAGE_SIZE = 200;
/** A ceiling so a runaway drive cannot keep a caller paging forever (10,000 files). */
const LIST_EVERY_MAX_PAGES = 50;

/**
 * Every file of the given MIME types the caller owns, across all folders, from
 * `GET /api/v1/drive/files` — paged until the server's `total` is reached.
 *
 * The per-app list calls (`listDocs`, `listSheets`, …) used to ask for one page
 * of 200 and stop, so the 201st spreadsheet was missing from the editors'
 * pickers and was never indexed for search.
 */
export async function listEveryDriveFile<T>(mimeTypes: readonly string[]): Promise<T[]> {
  const files: T[] = [];
  for (let page = 0; page < LIST_EVERY_MAX_PAGES; page++) {
    const qs = buildQuery({
      mimeType: mimeTypes.join(','),
      limit: LIST_EVERY_PAGE_SIZE,
      offset: page * LIST_EVERY_PAGE_SIZE,
    });
    const raw = await request<{ files?: T[]; total?: number }>(`/api/v1/drive/files${qs}`);
    const batch = raw.files ?? [];
    files.push(...batch);
    if (batch.length < LIST_EVERY_PAGE_SIZE || (raw.total !== undefined && files.length >= raw.total)) break;
  }
  return files;
}

export function buildQuery(params: Record<string, string | number | boolean | undefined>): string {
  const entries = Object.entries(params).filter(
    ([, v]) => v !== undefined && v !== null && v !== ''
  );
  if (entries.length === 0) return '';
  return '?' + new URLSearchParams(entries.map(([k, v]) => [k, String(v)])).toString();
}

// ---------------------------------------------------------------------------
// Optimistic concurrency for content writes
// ---------------------------------------------------------------------------

/**
 * Error code a content write is rejected with when the file has changed on the
 * server since `expectedContentVersion` was read.
 */
export const CONTENT_VERSION_CONFLICT = 'CONTENT_VERSION_CONFLICT';

/**
 * Guard for a save, mirroring `shared::ContentVersionQuery` on the server.
 *
 * Every content write bumps the file's `contentVersion`. Sending back the one
 * you last read makes the server reject a save that would overwrite someone
 * else's newer revision — the alternative being silent data loss when the same
 * document is open in two tabs, on two devices, or after an offline edit.
 */
export interface ContentVersionCheck {
  /** The `contentVersion` this client last read. Omit to save unconditionally. */
  expectedContentVersion?: number;
  /** Save anyway, whatever the server holds. The user's "keep my copy" answer. */
  force?: boolean;
}

/** Query string for a content write, empty when the save is unguarded. */
export function contentVersionQuery(check?: ContentVersionCheck): string {
  if (!check) return '';
  return buildQuery({
    expectedContentVersion: check.expectedContentVersion,
    force: check.force ? true : undefined,
  });
}

/**
 * True when a request got no answer from the server: no connection, or a proxy in front of a server
 * that is down. What each browser's `fetch` throws for that is a bare `TypeError`, told apart from a
 * programming mistake only by its message.
 */
export function isUnreachable(error: unknown): boolean {
  if (error instanceof ApiClientError) return [502, 503, 504].includes(error.statusCode);
  if (!(error instanceof Error)) return false;
  return error.name === 'TimeoutError'
    || (error instanceof TypeError && /failed to fetch|networkerror|load failed|network connection/i.test(error.message));
}

/** True when a save was rejected because the server has a newer revision. */
export function isContentVersionConflict(error: unknown): boolean {
  return error instanceof ApiClientError && error.code === CONTENT_VERSION_CONFLICT;
}
