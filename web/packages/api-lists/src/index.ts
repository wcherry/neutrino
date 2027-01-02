import { request, contentVersionQuery, ApiClientError, type ContentVersionCheck, listEveryDriveFile } from '@neutrino/api-core';

export * from './model';

/**
 * A file is a list because it carries this mime type.
 * Mirrors `LIST` in `src/drive/storage/native_types.rs` on the backend.
 */
export const LIST_MIME_TYPE = 'application/x-neutrino-list';

/** The name the encrypted body is uploaded under. */
export const LIST_FILENAME = 'list.json';

export interface ListMetaResponse {
  id: string;
  /** The list's name — the Drive file name. */
  title: string;
  folderId: string | null;
  createdAt: string;
  updatedAt: string;
  /** Server-side content revision; sent back as `expectedContentVersion` on save. */
  contentVersion: number;
  /** Drive's picture of the list, drawn by the editor; null until one has been stored. */
  coverThumbnailUrl: string | null;
}

export interface ListResponse extends ListMetaResponse {
  contentUrl: string;
  /** Whether the caller may change the list: its owner or an editor. */
  canEdit: boolean;
}

/** Drive roles that may write a file; the relay and the autosave endpoint allow the same. */
const EDIT_ROLES = new Set(['owner', 'editor']);

/** The subset of drive's file DTOs these adapters read. */
interface DriveFileDto {
  id: string;
  name: string;
  folderId: string | null;
  mimeType?: string | null;
  createdAt: string;
  updatedAt: string;
  contentVersion: number;
  coverThumbnailUrl?: string | null;
  /** Only on `/info`, which is permission-checked. */
  yourRole?: string;
}

/** Drive's timestamps are naive UTC; say so, or `new Date()` reads them as local. */
function toIsoUtc(timestamp: string): string {
  if (!timestamp) return timestamp;
  return /(?:Z|[+-]\d{2}:?\d{2})$/.test(timestamp) ? timestamp : `${timestamp}Z`;
}

function toMeta(file: DriveFileDto): ListMetaResponse {
  return {
    id: file.id,
    title: file.name,
    folderId: file.folderId ?? null,
    createdAt: toIsoUtc(file.createdAt),
    updatedAt: toIsoUtc(file.updatedAt),
    contentVersion: file.contentVersion,
    coverThumbnailUrl: file.coverThumbnailUrl ?? null,
  };
}

/**
 * Lists have no backend module: a list is a Drive file with `LIST_MIME_TYPE`,
 * served by the generic drive endpoints, exactly like a drawing.
 */
export const listsApi = {
  async listLists(): Promise<ListMetaResponse[]> {
    return (await listEveryDriveFile<DriveFileDto>([LIST_MIME_TYPE])).map(toMeta);
  },

  /**
   * Create an empty list. The server writes no seed (see `native_types.rs`), so the
   * file is zero bytes until the editor's first save writes the body, encrypted.
   */
  async createList(body: { title: string; folderId?: string | null }): Promise<ListResponse> {
    const title = body.title.trim();
    if (!title) throw new ApiClientError(400, 'BAD_REQUEST', 'List name cannot be empty');
    const file = await request<DriveFileDto>('/api/v1/drive/files', {
      method: 'POST',
      body: JSON.stringify({
        id: crypto.randomUUID(),
        name: title,
        mimeType: LIST_MIME_TYPE,
        folderId: body.folderId ?? null,
      }),
    });
    return { ...toMeta(file), contentUrl: `/api/v1/drive/files/${file.id}`, canEdit: true };
  },

  async getList(listId: string): Promise<ListResponse> {
    const file = await request<DriveFileDto>(`/api/v1/drive/files/${listId}/info`);
    if (file.mimeType !== LIST_MIME_TYPE) throw new ApiClientError(404, 'NOT_FOUND', 'List not found');
    return {
      ...toMeta(file),
      contentUrl: `/api/v1/drive/files/${file.id}`,
      canEdit: EDIT_ROLES.has(file.yourRole ?? 'owner'),
    };
  },

  async renameList(listId: string, title: string): Promise<ListMetaResponse> {
    const file = await request<DriveFileDto>(`/api/v1/drive/files/${listId}`, {
      method: 'PATCH',
      body: JSON.stringify({ name: title }),
    });
    return toMeta(file);
  },

  /**
   * Write the list body, encrypted with the file's DEK. There is no plaintext
   * counterpart: the editor refuses to save without a key rather than write one.
   */
  async saveEncryptedContent(
    listId: string,
    content: string,
    dek: Uint8Array,
    versionCheck?: ContentVersionCheck,
  ): Promise<ListMetaResponse> {
    const { initSodium, encryptFile } = await import('@neutrino/e2e-crypto');
    await initSodium();
    const cipherBytes = encryptFile(new TextEncoder().encode(content), dek);
    const blob = new Blob([cipherBytes.buffer as ArrayBuffer], { type: 'application/octet-stream' });
    const formData = new FormData();
    formData.append('file', blob, LIST_FILENAME);
    const file = await request<DriveFileDto>(
      `/api/v1/drive/files/${listId}/autosave${contentVersionQuery(versionCheck)}`,
      { method: 'PUT', body: formData },
    );
    return toMeta(file);
  },
};
