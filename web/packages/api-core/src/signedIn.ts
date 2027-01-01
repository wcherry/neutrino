/**
 * Sockets and images for the signed-in user, without the access token in an address: addresses end
 * up in logs, histories and copied links.
 */
import { BASE_URL, request } from './client';

/** Opens a WebSocket. The token goes in the handshake; see `src/shared/auth/socket.rs`. */
export function openSocket(path: string): WebSocket {
  const origin = BASE_URL || window.location.origin;
  const token = localStorage.getItem('access_token') ?? '';
  return new WebSocket(`${origin.replace(/^http/, 'ws')}${path}`, ['neutrino', `bearer.${token}`]);
}

/** A picture stored on the server, such as a file's thumbnail. */
export function readStoredImage(src: string): Promise<Blob> {
  return request<Blob>(src.slice(BASE_URL.length), {}, { responseType: 'blob' });
}

/** How many pictures stay loaded, so scrolling back doesn't fetch them again. */
const KEPT = 400;

/**
 * A loader for `StoredImage`: what an `<img>` can show for an address, which is a copy in memory
 * for a picture on the server, since only `read` can get at it.
 */
export function createImageLoader(read: (src: string) => Promise<Blob>): (src: string) => string | Promise<string> {
  const loaded = new Map<string, Promise<string>>();
  return (src) => {
    if (!src.startsWith(`${BASE_URL}/api/v1/`)) return src;
    const known = loaded.get(src);
    if (known) {
      loaded.delete(src);
      loaded.set(src, known);
      return known;
    }
    const url = read(src).then((blob) => URL.createObjectURL(blob));
    loaded.set(src, url);
    url.catch(() => loaded.delete(src));
    if (loaded.size > KEPT) {
      const [oldest, its] = loaded.entries().next().value!;
      loaded.delete(oldest);
      // Pictures already on the page keep showing it.
      void its.then(URL.revokeObjectURL, () => {});
    }
    return url;
  };
}

export const loadStoredImage = createImageLoader(readStoredImage);
