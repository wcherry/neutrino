// @vitest-environment jsdom
/** `storageApi.getThumbnailUrl`: the address of a file's thumbnail, without the session in it. */
import { describe, it, expect, vi } from 'vitest';

vi.mock('@neutrino/api-core', () => ({
  request: vi.fn(),
  buildQuery: () => '',
  ApiClientError: class ApiClientError extends Error {},
  BASE_URL: 'https://drive.test',
}));

import { storageApi } from '../client';

describe('storageApi.getThumbnailUrl', () => {
  it('adds the origin, keeps the cache-busting `v`, and never adds the token', () => {
    localStorage.setItem('access_token', 'tok-1');
    expect(storageApi.getThumbnailUrl('/api/v1/drive/files/file-1/thumbnail?v=42')).toBe(
      'https://drive.test/api/v1/drive/files/file-1/thumbnail?v=42',
    );
  });

  /** A file with no thumbnail draws its type icon, not a broken image. */
  it('answers null for a file with no thumbnail', () => {
    expect(storageApi.getThumbnailUrl(null)).toBeNull();
    expect(storageApi.getThumbnailUrl(undefined)).toBeNull();
    expect(storageApi.getThumbnailUrl('')).toBeNull();
  });
});
