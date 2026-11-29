import { request } from '@neutrino/api-core';

// ---------------------------------------------------------------------------
// Links types
// ---------------------------------------------------------------------------

export interface UpdateLinksRequest {
  /**
   * Wiki-link target titles extracted client-side from a file's plaintext
   * content. Resolved case-insensitively against the caller's own files;
   * titles that don't resolve, resolve to a deleted file, or resolve to a
   * file the caller can't read are silently dropped server-side — that's
   * normal, not an error.
   */
  linkedTitles?: string[];
  /**
   * This file's own aliases (a note's front-matter `aliases:`, issue #257).
   * Present replaces the stored set — an empty list clears it — and a
   * `[[link]]` naming one resolves to this file. Absent leaves them as they are.
   * The server stores them in plaintext, as it does the file's name.
   */
  aliases?: string[];
}

export interface FileAliasItem {
  fileId: string;
  alias: string;
}

export interface AliasesResponse {
  aliases: FileAliasItem[];
}

export interface FileLinkItem {
  id: string;
  title: string;
  /** Short label derived from the linked file's drive MIME type, e.g. "note", "doc", "sheet". */
  fileType: string;
}

export interface BacklinksResponse {
  backlinks: FileLinkItem[];
}

// ---------------------------------------------------------------------------
// Links API
// ---------------------------------------------------------------------------

export const linksApi = {
  async getBacklinks(fileId: string): Promise<BacklinksResponse> {
    return request<BacklinksResponse>(`/api/v1/links/${fileId}/backlinks`);
  },

  /** Every alias of the caller's files, to resolve and suggest `[[Alias]]` by (issue #257). */
  async listAliases(): Promise<AliasesResponse> {
    return request<AliasesResponse>('/api/v1/links/aliases');
  },

  async updateLinks(fileId: string, body: UpdateLinksRequest): Promise<BacklinksResponse> {
    return request<BacklinksResponse>(`/api/v1/links/${fileId}`, {
      method: 'PATCH',
      body: JSON.stringify(body),
    });
  },
};
