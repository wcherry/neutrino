import { request, buildQuery, ApiClientError, BASE_URL,
  contentVersionQuery,
  type ContentVersionCheck,
} from '@neutrino/api-core';
import type { PaginatedResponse } from '@neutrino/api-core';
import { measurePhase } from '@neutrino/utils';
import type {
  FileItem,
  FileInfo,
  CreateFileRequest,
  SetImportMetadataRequest,
  FileListQuery,
  DriveFileType,
  QuotaInfo,
  QuotaRequestItem,
  FileVersionItem,
  ListVersionsResponse,
  ZipContentsResponse,
  Folder,
  FolderContentsResponse,
  StarredContentsResponse,
  FolderCreateRequest,
  FolderUpdateRequest,
  FileUpdateRequest,
  BulkMoveRequest,
  BulkDeleteRequest,
  Shortcut,
  ShortcutCreateRequest,
  ShortcutListResponse,
  Permission,
  ListPermissionsResponse,
  GrantPermissionRequest,
  UpdatePermissionRequest,
  ShareLink,
  UpsertShareLinkRequest,
  UpdateShareLinkRequest,
  ResolvedShareLink,
  GuestSessionResponse,
  KeyRecipient,
  UnkeyedFilesResponse,
  UserLookup,
  AccessRequest,
  ListAccessRequestsResponse,
  CreateAccessRequestRequest,
  ApproveAccessRequestRequest,
  SharedWithMeResponse,
  Comment,
  CommentReply,
  CommentListResponse,
  BackendFileListResponse,
  ResourceType,
  TrashContentsResponse,
  SharedDriveListResponse,
  FileKeyResponse,
  SetFileKeyRequest,
  ShareFileKeyRequest,
  PutKeyFileRequest,
  KeyFileResponse,
  NotificationListResponse,
  Tag,
  ListTagsResponse,
  CreateTagRequest,
  UpdateTagRequest,
  SetFileTagsRequest,
  ListTaggedFilesResponse,
} from './types';

// ---------------------------------------------------------------------------
// Normalization helpers
// ---------------------------------------------------------------------------

function normalizeShareLinkVisibility(
  visibility: string | null | undefined
): ShareLink['visibility'] {
  if (visibility === 'public') return 'public';
  if (visibility === 'anyoneWithLink') return 'anyoneWithLink';
  if (visibility === 'anyone_with_link') return 'anyoneWithLink';
  return 'anyoneWithLink';
}

function normalizeShareLink(link: ShareLink): ShareLink {
  return { ...link, visibility: normalizeShareLinkVisibility((link as ShareLink).visibility) };
}

function normalizeResolvedShareLink(link: ResolvedShareLink): ResolvedShareLink {
  return { ...link, visibility: normalizeShareLinkVisibility(link.visibility) };
}

// ---------------------------------------------------------------------------
// Storage API
// ---------------------------------------------------------------------------


// ── Sealing file bytes ───────────────────────────────────────────────────────

/** Seals `bytes` under `dek` as `encryptFile` does; somewhere other than the main thread, ideally. */
export type BytesSealer = (bytes: Uint8Array, dek: Uint8Array) => Promise<Uint8Array>;

let bytesSealer: BytesSealer | null = null;

/**
 * Hands every encrypted upload and autosave in this client to `sealer` — the web app registers its
 * worker (UI roadmap P6), which keeps a 16 MB upload from holding the page while it is sealed.
 * Same cipher, same output; a sealer that fails falls back to sealing here.
 */
export function setBytesSealer(sealer: BytesSealer | null): void {
  bytesSealer = sealer;
}

/**
 * Called after anything is moved into a folder, with that folder's id.
 *
 * A file moved into a folder that has a link keeps only the keys it had, so the link cannot open it
 * until its key is sealed to the link (#321). Sealing needs the signed-in user's keyring, which this
 * package does not know about, so the app registers the work here once (`useSealMovesIntoLinks`)
 * and every move — Move to, drag and drop, bulk move — goes through it without the call sites
 * having to remember. It runs after the move has succeeded and is never awaited by it: a key that
 * did not reach the link is caught up the next time the owner opens the folder's Share dialog.
 */
export type MovedIntoFolderHook = (folderId: string) => void;

let movedIntoFolder: MovedIntoFolderHook | null = null;

export function setMovedIntoFolderHook(hook: MovedIntoFolderHook | null): void {
  movedIntoFolder = hook;
}

function notifyMovedInto(folderId: string): void {
  try {
    movedIntoFolder?.(folderId);
  } catch (e) {
    console.warn('[api-drive] moved-into-folder hook failed (non-fatal):', e);
  }
}

export async function sealBytes(bytes: Uint8Array, dek: Uint8Array): Promise<Uint8Array> {
  if (bytesSealer) {
    try {
      return await bytesSealer(bytes, dek);
    } catch {
      // fall through to the main thread
    }
  }
  const { initSodium, encryptFile } = await import('@neutrino/e2e-crypto');
  await initSodium();
  return encryptFile(bytes, dek);
}

export const storageApi = {
  // There is deliberately no `uploadFile` here. It wrote the user's bytes to
  // Drive in the clear, and a file that lands unencrypted stays that way
  // forever — issue #95. Upload through `uploadDriveFile` in
  // `encryptedWrites.ts`, which refuses to write at all without a key.

  /**
   * The caller's files, flat and paged — folder structure ignored.
   *
   * `type` is sent now rather than dropped: it is answered in SQL against the
   * same `MimeFilter` patterns as the folder listing's, which is what makes
   * this the endpoint an app-wide library should read. Photos used to list the
   * *root folder* and so showed nothing at all for a library imported from
   * Google Takeout, which files every picture under a `Google Photos` folder.
   */
  async listFiles(
    query: FileListQuery = {}
  ): Promise<PaginatedResponse<FileItem>> {
    const { limit = 50, offset = 0, orderBy, direction, type, mimeType } = query;
    const qs = buildQuery({ limit, offset, orderBy, direction, type, mimeType: mimeType?.join(',') });
    const raw = await request<BackendFileListResponse>(`/api/v1/drive/files${qs}`);
    return {
      items: raw.files,
      total: raw.total,
      page: Math.floor(raw.offset / raw.limit) + 1,
      pageSize: raw.limit,
      totalPages: Math.ceil(raw.total / raw.limit),
    };
  },

  async getFileMetadata(fileId: string): Promise<FileItem> {
    return request<FileItem>(`/api/v1/drive/files/${fileId}/metadata`);
  },

  /** Permission-checked file metadata — works for any file the caller can access, not just ones they own. */
  async getFileInfo(fileId: string): Promise<FileInfo> {
    return request<FileInfo>(`/api/v1/drive/files/${fileId}/info`);
  },

  /** Create an empty file record (no content yet) with a client-generated id. */
  async createFile(body: CreateFileRequest): Promise<FileInfo> {
    return request<FileInfo>('/api/v1/drive/files', {
      method: 'POST',
      body: JSON.stringify(body),
    });
  },

  /**
   * Give an imported file back the dates its source file had, and record where
   * they came from.
   *
   * Called by the Takeout import after each file's content is in place —
   * writing the content is what stamps `updatedAt` with the current time, so
   * this cannot be folded into the create call.
   */
  async setImportMetadata(fileId: string, body: SetImportMetadataRequest): Promise<FileItem> {
    return request<FileItem>(`/api/v1/drive/files/${fileId}/import-metadata`, {
      method: 'PATCH',
      body: JSON.stringify(body),
    });
  },

  getFileDownloadUrl(fileId: string): string {
    const token = typeof window !== 'undefined' ? localStorage.getItem('access_token') : '';
    return `${BASE_URL}/api/v1/drive/files/${fileId}?token=${token ?? ''}`;
  },

  /**
   * Turn a `coverThumbnailUrl` from the API into something an `<img src>` can
   * load, or null when the file has no thumbnail.
   *
   * Same shape as `getFileDownloadUrl`: the API hands back a relative path, and
   * the origin and the token are added here. The path already carries the `v`
   * that busts the cache when the thumbnail is replaced, so this only ever
   * appends the token.
   */
  getThumbnailUrl(coverThumbnailUrl: string | null | undefined): string | null {
    if (!coverThumbnailUrl) return null;
    const token = typeof window !== 'undefined' ? localStorage.getItem('access_token') : '';
    const separator = coverThumbnailUrl.includes('?') ? '&' : '?';
    return `${BASE_URL}${coverThumbnailUrl}${separator}token=${token ?? ''}`;
  },

  async downloadFile(fileId: string): Promise<Blob> {
    return request<Blob>(`/api/v1/drive/files/${fileId}`, {}, { responseType: 'blob' });
  },

  async getQuota(): Promise<QuotaInfo> {
    return request<QuotaInfo>('/api/v1/drive/quota');
  },

  /**
   * Ask an administrator for a bigger storage limit (issue #144).
   *
   * `requestedBytes` is the new *total* limit, not an increment. Nothing about
   * the quota changes here — the ask lands in the admin console's work queue,
   * and approving it is what raises the limit. A second ask while the first is
   * unanswered is refused with 409 rather than filed twice.
   */
  async requestQuotaIncrease(requestedBytes: number, reason?: string): Promise<QuotaRequestItem> {
    return request<QuotaRequestItem>('/api/v1/drive/quota/requests', {
      method: 'POST',
      body: JSON.stringify({ requestedBytes, reason }),
    });
  },

  /** The caller's own storage requests, newest first. */
  async listQuotaRequests(): Promise<QuotaRequestItem[]> {
    return request<QuotaRequestItem[]>('/api/v1/drive/quota/requests');
  },

  async deleteFile(fileId: string): Promise<void> {
    return request<void>(`/api/v1/drive/files/${fileId}`, { method: 'DELETE' });
  },

  /**
   * Fetch file content as a Blob for in-browser preview.
   *
   * The bytes rather than an object URL, because some of them need looking at
   * before the browser is handed them — a HEIC has to be transcoded first, and
   * that decision is made from the file's own header (see `lib/heic.ts`).
   */
  async fetchPreviewBlob(fileId: string): Promise<Blob> {
    return request<Blob>(`/api/v1/drive/files/${fileId}/preview`, {}, { responseType: 'blob' });
  },

  /** Fetch file content as a Blob URL for in-browser preview. Caller must call URL.revokeObjectURL when done. */
  async fetchPreviewBlobUrl(fileId: string): Promise<string> {
    const blob = await request<Blob>(`/api/v1/drive/files/${fileId}/preview`, {}, { responseType: 'blob' });
    return URL.createObjectURL(blob);
  },

  /** Fetch text content of a file for preview (text/code files). */
  async fetchPreviewText(fileId: string): Promise<string> {
    return request<string>(`/api/v1/drive/files/${fileId}/preview`, {}, { responseType: 'text' });
  },

  async getZipContents(fileId: string): Promise<ZipContentsResponse> {
    return request<ZipContentsResponse>(`/api/v1/drive/files/${fileId}/zip-contents`);
  },

  async listVersions(fileId: string): Promise<ListVersionsResponse> {
    return request<ListVersionsResponse>(`/api/v1/drive/files/${fileId}/versions`);
  },

  async labelVersion(fileId: string, versionId: string, label: string): Promise<FileVersionItem> {
    return request<FileVersionItem>(`/api/v1/drive/files/${fileId}/versions/${versionId}`, {
      method: 'PATCH',
      body: JSON.stringify({ label }),
    });
  },

  async restoreVersion(fileId: string, versionId: string): Promise<void> {
    return request<void>(`/api/v1/drive/files/${fileId}/versions/${versionId}/restore`, {
      method: 'POST',
    });
  },

  /** Download the raw content of a specific version snapshot as text. */
  async downloadVersionContent(fileId: string, versionId: string): Promise<string> {
    const res = await fetch(`/api/v1/drive/files/${fileId}/versions/${versionId}/download`, {
      credentials: 'include',
    });
    if (!res.ok) throw new Error(`Failed to download version: ${res.status}`);
    return res.text();
  },
};

// ---------------------------------------------------------------------------
// Filesystem API
// ---------------------------------------------------------------------------

export const filesystemApi = {
  async getStarred(limit = 5, type?: DriveFileType): Promise<StarredContentsResponse> {
    const qs = buildQuery({ limit, type });
    return request<StarredContentsResponse>(`/api/v1/drive/starred${qs}`);
  },

  /** Most recently modified files, across the whole drive. */
  async getRecent(query: FileListQuery = {}): Promise<FolderContentsResponse> {
    const { limit = 50, type } = query;
    const qs = buildQuery({ limit, type });
    return request<FolderContentsResponse>(`/api/v1/drive/recent${qs}`);
  },

  /**
   * A folder's contents. `folderId` must be a real folder id, or the caller's
   * own user id (see `authApi.getProfile`/`useUser`) to list the drive root —
   * a user's root folder has no id of its own.
   */
  async getFolderContents(folderId: string, query: FileListQuery = {}): Promise<FolderContentsResponse> {
    const { limit = 200, offset = 0, orderBy, direction, type } = query;
    const qs = buildQuery({ limit, offset, orderBy, direction, type });
    return request<FolderContentsResponse>(`/api/v1/drive/folders/${folderId}${qs}`);
  },

  async createFolder(body: FolderCreateRequest): Promise<Folder> {
    return request<Folder>('/api/v1/drive/folders', {
      method: 'POST',
      body: JSON.stringify(body),
    });
  },

  async updateFolder(folderId: string, body: FolderUpdateRequest): Promise<Folder> {
    const folder = await request<Folder>(`/api/v1/drive/folders/${folderId}`, {
      method: 'PATCH',
      body: JSON.stringify(body),
    });
    if (body.parentId) notifyMovedInto(body.parentId);
    return folder;
  },

  async deleteFolder(folderId: string): Promise<void> {
    return request<void>(`/api/v1/drive/folders/${folderId}`, { method: 'DELETE' });
  },

  async updateFile(fileId: string, body: FileUpdateRequest): Promise<FileItem> {
    const file = await request<FileItem>(`/api/v1/drive/files/${fileId}`, {
      method: 'PATCH',
      body: JSON.stringify(body),
    });
    if (body.folderId) notifyMovedInto(body.folderId);
    return file;
  },

  async bulkMove(body: BulkMoveRequest): Promise<void> {
    await request<void>('/api/v1/drive/bulk/move', {
      method: 'POST',
      body: JSON.stringify(body),
    });
    if (body.targetFolderId) notifyMovedInto(body.targetFolderId);
  },

  async bulkDelete(body: BulkDeleteRequest): Promise<void> {
    return request<void>('/api/v1/drive/bulk/trash', {
      method: 'POST',
      body: JSON.stringify(body),
    });
  },

  async listTrash(): Promise<TrashContentsResponse> {
    return request<TrashContentsResponse>('/api/v1/drive/trash');
  },

  async emptyTrash(): Promise<void> {
    return request<void>('/api/v1/drive/trash', { method: 'DELETE' });
  },

  async restoreFile(fileId: string): Promise<void> {
    return request<void>(`/api/v1/drive/trash/files/${fileId}/restore`, { method: 'POST' });
  },

  async deleteFilePermanently(fileId: string): Promise<void> {
    return request<void>(`/api/v1/drive/trash/files/${fileId}`, { method: 'DELETE' });
  },

  async restoreFolder(folderId: string): Promise<void> {
    return request<void>(`/api/v1/drive/trash/folders/${folderId}/restore`, { method: 'POST' });
  },

  async deleteFolderPermanently(folderId: string): Promise<void> {
    return request<void>(`/api/v1/drive/trash/folders/${folderId}`, { method: 'DELETE' });
  },

  async createShortcut(body: ShortcutCreateRequest): Promise<Shortcut> {
    return request<Shortcut>('/api/v1/drive/shortcuts', {
      method: 'POST',
      body: JSON.stringify(body),
    });
  },

  async deleteShortcut(shortcutId: string): Promise<void> {
    return request<void>(`/api/v1/drive/shortcuts/${shortcutId}`, { method: 'DELETE' });
  },

  /** All of the caller's shortcuts, anywhere in the drive. */
  async listShortcuts(): Promise<ShortcutListResponse> {
    return request<ShortcutListResponse>('/api/v1/drive/shortcuts');
  },
};

// ---------------------------------------------------------------------------
// Permissions API
// ---------------------------------------------------------------------------

export const permissionsApi = {
  async listPermissions(resourceType: ResourceType, resourceId: string): Promise<ListPermissionsResponse> {
    const path = resourceType === 'file'
      ? `/api/v1/drive/files/${resourceId}/permissions`
      : `/api/v1/drive/folders/${resourceId}/permissions`;
    return request<ListPermissionsResponse>(path);
  },

  async grantPermission(resourceType: ResourceType, resourceId: string, body: GrantPermissionRequest): Promise<Permission> {
    const path = resourceType === 'file'
      ? `/api/v1/drive/files/${resourceId}/permissions`
      : `/api/v1/drive/folders/${resourceId}/permissions`;
    return request<Permission>(path, { method: 'POST', body: JSON.stringify(body) });
  },

  async updatePermission(resourceType: ResourceType, resourceId: string, userId: string, body: UpdatePermissionRequest): Promise<Permission> {
    const path = resourceType === 'file'
      ? `/api/v1/drive/files/${resourceId}/permissions/${userId}`
      : `/api/v1/drive/folders/${resourceId}/permissions/${userId}`;
    return request<Permission>(path, { method: 'PATCH', body: JSON.stringify(body) });
  },

  async revokePermission(resourceType: ResourceType, resourceId: string, userId: string): Promise<void> {
    const path = resourceType === 'file'
      ? `/api/v1/drive/files/${resourceId}/permissions/${userId}`
      : `/api/v1/drive/folders/${resourceId}/permissions/${userId}`;
    return request<void>(path, { method: 'DELETE' });
  },

  async transferOwnership(resourceType: ResourceType, resourceId: string, newOwnerId: string): Promise<void> {
    const path = resourceType === 'file'
      ? `/api/v1/drive/files/${resourceId}/transfer-ownership`
      : `/api/v1/drive/folders/${resourceId}/transfer-ownership`;
    return request<void>(path, { method: 'POST', body: JSON.stringify({ newOwnerId }) });
  },
};

// ---------------------------------------------------------------------------
// Sharing (share link) API
// ---------------------------------------------------------------------------

export const sharingApi = {
  async getShareLink(resourceType: ResourceType, resourceId: string): Promise<ShareLink | null> {
    const path = resourceType === 'file'
      ? `/api/v1/drive/files/${resourceId}/share-link`
      : `/api/v1/drive/folders/${resourceId}/share-link`;
    try {
      const link = await request<ShareLink>(path);
      return normalizeShareLink(link);
    } catch (e) {
      if (e instanceof ApiClientError && e.statusCode === 404) return null;
      throw e;
    }
  },

  async upsertShareLink(resourceType: ResourceType, resourceId: string, body: UpsertShareLinkRequest): Promise<ShareLink> {
    const path = resourceType === 'file'
      ? `/api/v1/drive/files/${resourceId}/share-link`
      : `/api/v1/drive/folders/${resourceId}/share-link`;
    const link = await request<ShareLink>(path, { method: 'PUT', body: JSON.stringify(body) });
    return normalizeShareLink(link);
  },

  async updateShareLink(resourceType: ResourceType, resourceId: string, body: UpdateShareLinkRequest): Promise<ShareLink> {
    const path = resourceType === 'file'
      ? `/api/v1/drive/files/${resourceId}/share-link`
      : `/api/v1/drive/folders/${resourceId}/share-link`;
    const link = await request<ShareLink>(path, { method: 'PATCH', body: JSON.stringify(body) });
    return normalizeShareLink(link);
  },

  async deleteShareLink(resourceType: ResourceType, resourceId: string): Promise<void> {
    const path = resourceType === 'file'
      ? `/api/v1/drive/files/${resourceId}/share-link`
      : `/api/v1/drive/folders/${resourceId}/share-link`;
    return request<void>(path, { method: 'DELETE' });
  },

  async resolveToken(token: string): Promise<ResolvedShareLink> {
    const link = await request<ResolvedShareLink>(`/api/v1/share/${token}`, {}, { auth: 'none' });
    return normalizeResolvedShareLink(link);
  },

  /** `password` only for a link that has one; a wrong one rejects 401 `SHARE_PASSWORD_INVALID`. */
  async createGuestSession(token: string, password?: string): Promise<GuestSessionResponse> {
    return request<GuestSessionResponse>(
      `/api/v1/share/${token}/session`,
      { method: 'POST', body: JSON.stringify(password ? { password } : {}) },
      { auth: 'none' },
    );
  },

  /** Who a new file in `folderId` must also be sealed to: its owner and any folder link's key. */
  async getKeyRecipients(folderId: string): Promise<KeyRecipient[]> {
    const res = await request<{ recipients: KeyRecipient[] }>(
      `/api/v1/drive/folders/${folderId}/key-recipients`,
    );
    return res.recipients;
  },

  /** Encrypted files under a folder's link not yet sealed to the link key. Owners only. */
  async getUnkeyedFiles(folderId: string): Promise<UnkeyedFilesResponse> {
    return request<UnkeyedFilesResponse>(
      `/api/v1/drive/folders/${folderId}/share-link/unkeyed-files`,
    );
  },
};

export function getShareDownloadUrl(token: string): string {
  return `${BASE_URL}/api/v1/share/${token}/download`;
}

export function getSharePreviewUrl(token: string): string {
  return `${BASE_URL}/api/v1/share/${token}/preview`;
}

// ---------------------------------------------------------------------------
// Users API
// ---------------------------------------------------------------------------

export const usersApi = {
  async lookupByEmail(email: string): Promise<UserLookup | null> {
    try {
      return await request<UserLookup>(`/api/v1/auth/users/lookup?email=${encodeURIComponent(email)}`);
    } catch (e) {
      if (e instanceof ApiClientError && e.statusCode === 404) return null;
      throw e;
    }
  },

  async getById(userId: string): Promise<UserLookup | null> {
    try {
      return await request<UserLookup>(`/api/v1/auth/users/${userId}`);
    } catch (e) {
      if (e instanceof ApiClientError && e.statusCode === 404) return null;
      throw e;
    }
  },

  async searchUsers(query: string): Promise<UserLookup[]> {
    if (!query.trim()) return [];
    return request<UserLookup[]>(`/api/v1/auth/users/search?q=${encodeURIComponent(query.trim())}`);
  },
};

// ---------------------------------------------------------------------------
// Access Requests API
// ---------------------------------------------------------------------------

export const accessRequestsApi = {
  async requestFileAccess(fileId: string, body: CreateAccessRequestRequest): Promise<AccessRequest> {
    return request<AccessRequest>(`/api/v1/drive/files/${fileId}/request-access`, {
      method: 'POST',
      body: JSON.stringify(body),
    });
  },

  async requestFolderAccess(folderId: string, body: CreateAccessRequestRequest): Promise<AccessRequest> {
    return request<AccessRequest>(`/api/v1/drive/folders/${folderId}/request-access`, {
      method: 'POST',
      body: JSON.stringify(body),
    });
  },

  async listPending(): Promise<ListAccessRequestsResponse> {
    return request<ListAccessRequestsResponse>('/api/v1/drive/access-requests');
  },

  async approve(requestId: string, body: ApproveAccessRequestRequest): Promise<AccessRequest> {
    return request<AccessRequest>(`/api/v1/drive/access-requests/${requestId}/approve`, {
      method: 'POST',
      body: JSON.stringify(body),
    });
  },

  async deny(requestId: string): Promise<AccessRequest> {
    return request<AccessRequest>(`/api/v1/drive/access-requests/${requestId}/deny`, {
      method: 'POST',
    });
  },
};

// ---------------------------------------------------------------------------
// Shared With Me API
// ---------------------------------------------------------------------------

export const sharedWithMeApi = {
  async list(): Promise<SharedWithMeResponse> {
    return request<SharedWithMeResponse>('/api/v1/drive/shared-with-me');
  },
};

// ---------------------------------------------------------------------------
// Shared Drives API
// ---------------------------------------------------------------------------

export const sharedDrivesApi = {
  async list(): Promise<SharedDriveListResponse> {
    return request<SharedDriveListResponse>('/api/v1/drive/shared-drives');
  },
};

// ---------------------------------------------------------------------------
// Drive content helpers
// ---------------------------------------------------------------------------

/**
 * Read a document's stored text content, treating "never written" as empty.
 *
 * A file whose content has never been uploaded answers this endpoint with 409
 * `NO_CONTENT` (see `no_content_error` in `src/drive/storage/service.rs`), and
 * that is the *normal* state of a document between being created and being
 * saved for the first time: `createNote`, and the create path of every other
 * editor, insert the Drive row with no body. Letting the 409 reject made the
 * open-a-brand-new-document case an error the editor retried three times and
 * then sat on, never leaving its loading state — so a new note could not be
 * typed into at all.
 *
 * Only `NO_CONTENT` is swallowed. `CONTENT_MISSING` — the row outliving its
 * blob — is a real fault and still throws, which is the distinction the server
 * introduced those two codes to preserve.
 */
export async function driveReadContent(path: string): Promise<string> {
  try {
    return await request<string>(path, {}, { responseType: 'text' });
  } catch (err) {
    if (err instanceof ApiClientError && err.code === 'NO_CONTENT') return '';
    throw err;
  }
}

/**
 * Read a file's stored bytes, treating "never written" as zero bytes.
 *
 * `driveReadContent`'s counterpart for the editors that store an OOXML package
 * rather than text, and it exists for the same reason. A `.docx`, `.xlsx` or
 * `.pptx` is a zip, so `createDoc`/`createSheet`/`createSlide` deliberately
 * insert the Drive row with no body at all — the server has no business
 * building a package, and could only write one in the clear. The row's
 * `storage_path` is therefore empty until the editor's first save, and the
 * download endpoint answers an empty path with 409 `NO_CONTENT`.
 *
 * Each office-mode reader already had a branch for "zero bytes: open the blank
 * default and let the first save write a real package" — but the 409 threw
 * before that branch could be reached, so creating a document ended on "Failed
 * to open this file for editing" instead. Reading no content as no bytes is
 * what makes those branches reachable.
 *
 * As with `driveReadContent`, only `NO_CONTENT` is swallowed: `CONTENT_MISSING`
 * means the row outlived its blob, which is a real fault and still throws.
 */
export async function driveReadBytes(fileId: string): Promise<Uint8Array> {
  try {
    const blob = await storageApi.downloadFile(fileId);
    return new Uint8Array(await blob.arrayBuffer());
  } catch (err) {
    if (err instanceof ApiClientError && err.code === 'NO_CONTENT') return new Uint8Array(0);
    throw err;
  }
}

// `driveWriteContent`, `driveAutosaveContent` and `driveCreateVersion` used to
// sit here. All three wrote a document's JSON to Drive as plaintext, and every
// editor called one of them as the `else` branch of a key check — which is how
// notes, docs, sheets and slides ended up with files that had no key ref and
// so could never be encrypted (issue #95). Their encrypted counterparts are
// below, and `encryptedWrites.ts` wraps them in a form that resolves the key
// itself and throws rather than degrade.

// ---------------------------------------------------------------------------
// Binary-safe (raw bytes) transport — for arbitrary binary content such as
// Office OOXML files (.docx/.xlsx/.pptx) that must never be run through
// TextEncoder/TextDecoder or wrapped in an 'application/json' Blob, both of
// which corrupt non-UTF8 binary data. Siblings of the string-based helpers
// above; those are untouched and remain in use everywhere else.
// ---------------------------------------------------------------------------

function toUint8Array(bytes: Uint8Array | ArrayBuffer): Uint8Array {
  return bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
}

/**
 * Extract a real ArrayBuffer slice matching a Uint8Array view exactly
 * (respecting byteOffset/byteLength), typed as plain `ArrayBuffer` so it
 * satisfies `BlobPart` regardless of the view's backing-buffer generic
 * (`ArrayBufferLike` vs `ArrayBuffer`).
 */
function toBlobPart(bytes: Uint8Array): ArrayBuffer {
  return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
}

/** How an autosave request should behave on the wire. */
export interface AutosaveTransport {
  /** Abort the request if it has not completed — frees a stuck connection. */
  signal?: AbortSignal;
  /**
   * Let the request outlive the document, for the save an editor fires as the
   * user navigates away. A normal `fetch` started while the page is unloading
   * is cancelled with it, so the last edit before a link click or a tab close
   * is lost roughly whenever the browser wins the race.
   */
  keepalive?: boolean;
}

/**
 * Total body budget for `keepalive` requests, per the Fetch standard. Going
 * over makes the browser reject the fetch outright, so a body this big has to
 * take its chances as an ordinary request rather than not be sent at all.
 */
const KEEPALIVE_MAX_BYTES = 64 * 1024;

function transportInit(transport: AutosaveTransport | undefined, bodyBytes: number): RequestInit {
  if (!transport) return {};
  const keepalive = transport.keepalive === true && bodyBytes <= KEEPALIVE_MAX_BYTES;
  // A signal is pointless alongside keepalive: whatever holds it is being torn
  // down with the page, and aborting is the outcome we are trying to avoid.
  return keepalive ? { keepalive: true } : { signal: transport.signal };
}

// `driveAutosaveBytes` and `driveCreateVersionBytes` used to sit here: the
// binary counterparts of the string helpers above, and the last plaintext
// writers left. Office mode was their only caller, on the reasoning that a
// .docx/.xlsx/.pptx must stay real OOXML at rest so the raw file opens in Word
// (issue #43, criterion 3) — but Drive's download decrypts client-side, so what
// reaches the user's disk is the same file either way, and what the plaintext
// write actually bought was a readable document in object storage (issue #95).
// The editors now use `driveAutosaveEncryptedBytes` /
// `driveCreateEncryptedVersionBytes` below, which take the file's DEK.

// ---------------------------------------------------------------------------
// E2EE Upload helpers
// ---------------------------------------------------------------------------

/**
 * Encrypt a file client-side and upload the ciphertext to the server.
 * After a successful upload, stores the encrypted DEK as a key_ref.
 *
 * @param file       The plaintext file chosen by the user.
 * @param dek        The 32-byte DEK generated for this file.
 * @param encryptedFileKey  The DEK sealed to the owner's public key (base64url).
 * @param encryptedMetadata The metadata JSON encrypted with the DEK (base64url).
 * @param onProgress Optional progress callback (0–100).
 * @param folderId   Optional target folder.
 */
export async function uploadEncryptedFile(
  file: File,
  dek: Uint8Array,
  encryptedFileKey: string,
  encryptedMetadata: string,
  onProgress?: (percent: number) => void,
  folderId?: string | null,
  thumbnailB64?: string | null,
  /**
   * Which of the uploader's key versions `encryptedFileKey` is sealed to.
   * Omitted by callers that predate rotation; the server defaults it to 1.
   */
  keyVersion?: number,
): Promise<FileItem> {
  // Encrypt the file bytes.
  const plainBytes = new Uint8Array(await file.arrayBuffer());
  // The measure covers `encryptFile` alone, not the read before it: this is
  // the main-thread block a large upload costs, and the number that decides
  // whether the work belongs in a worker.
  const cipherBytes = await measurePhase('crypto:encrypt', async () =>
    sealBytes(plainBytes, dek),
  );
  // Cast to ArrayBuffer for Blob compatibility across TS targets.
  const cipherBlob = new Blob([cipherBytes.buffer as ArrayBuffer], { type: 'application/octet-stream' });
  const encryptedFile = new File([cipherBlob], file.name, { type: 'application/octet-stream' });

  const formData = new FormData();
  if (folderId) formData.append('folder_id', folderId);
  // Pass encrypted_metadata so the server stores it alongside the blob.
  formData.append('encrypted_metadata', encryptedMetadata);
  // Pass the original MIME type explicitly — the encrypted blob is typed as
  // application/octet-stream, so the server can't infer the real type from it.
  if (file.type) formData.append('mime_type', file.type);
  if (thumbnailB64) {
    console.log('[uploadEncryptedFile] appending thumbnail_b64, length:', thumbnailB64.length);
    formData.append('thumbnail_b64', thumbnailB64);
  } else {
    console.log('[uploadEncryptedFile] no thumbnail_b64 to append');
  }
  formData.append('file', encryptedFile);

  const item = await request<FileItem>('/api/v1/drive/files/upload', {
    method: 'POST',
    body: formData,
  }, { onUploadProgress: onProgress });

  // Store the encrypted DEK on the server.
  await request<FileKeyResponse>(`/api/v1/drive/files/${item.id}/key`, {
    method: 'PUT',
    body: JSON.stringify({ encryptedFileKey, keyVersion }),
  });

  if (folderId) await sealToFolderRecipients(item.id, dek, folderId);

  return item;
}

/** Recipients per folder, briefly: a folder upload of a thousand files asks once, not a thousand times. */
const recipientCache = new Map<string, { at: number; recipients: Promise<KeyRecipient[]> }>();
const RECIPIENT_TTL_MS = 30_000;

function folderRecipients(folderId: string): Promise<KeyRecipient[]> {
  const hit = recipientCache.get(folderId);
  if (hit && Date.now() - hit.at < RECIPIENT_TTL_MS) return hit.recipients;
  const recipients = sharingApi.getKeyRecipients(folderId).catch((e) => {
    recipientCache.delete(folderId);
    throw e;
  });
  recipientCache.set(folderId, { at: Date.now(), recipients });
  return recipients;
}

/**
 * Seal a new file's DEK to everyone else who must open it from its folder (#321): the key of
 * any folder link covering it, and the folder's owner when that is not the uploader.
 *
 * Best effort. The file is already stored and the uploader can open it; a key that did not reach
 * a link is picked up the next time the owner opens the folder's Share dialog (`unkeyed-files`).
 * Failing the upload over it would lose the file to save a convenience.
 */
async function sealToFolderRecipients(
  fileId: string,
  dek: Uint8Array,
  folderId: string,
): Promise<void> {
  try {
    const recipients = await folderRecipients(folderId);
    if (recipients.length === 0) return;
    const { initSodium, encryptFileKey, fromBase64url } = await import('@neutrino/e2e-crypto');
    await initSodium();
    for (const r of recipients) {
      await request<FileKeyResponse>(`/api/v1/drive/files/${fileId}/key/share`, {
        method: 'POST',
        body: JSON.stringify({
          recipientId: r.recipientId,
          encryptedFileKey: encryptFileKey(dek, fromBase64url(r.publicKey)),
          keyVersion: r.keyVersion,
        }),
      });
    }
  } catch (e) {
    console.warn('[uploadEncryptedFile] could not seal to folder recipients (non-fatal):', e);
  }
}

/**
 * Download an E2EE file and decrypt it client-side.
 *
 * Takes a user id rather than a keypair: which key opens the file depends on the
 * version its DEK was sealed to, and only the session's keyring can resolve
 * that. Passing a fixed pair would silently fail on anything sealed before a
 * rotation.
 *
 * @param fileId  The file to download.
 * @param userId  Whose keyring to resolve the file's key version against.
 * @returns       The decrypted plaintext, or null if no key ref exists.
 */
export async function downloadAndDecryptFile(
  fileId: string,
  userId: string,
): Promise<Uint8Array | null> {
  const { initSodium, decryptFile } = await import('@neutrino/e2e-crypto');
  await initSodium();

  // Fetch the encrypted DEK.
  const keyRef = await request<FileKeyResponse>(`/api/v1/drive/files/${fileId}/key`).catch(
    (e) => {
      if (e instanceof ApiClientError && e.statusCode === 404) return null;
      throw e;
    },
  );
  if (!keyRef) return null;

  const dek = await openFileKey(userId, fileId, keyRef);

  // Download the encrypted blob.
  const cipherBlob = await request<Blob>(
    `/api/v1/drive/files/${fileId}`,
    {},
    { responseType: 'blob' },
  );
  const cipherBytes = new Uint8Array(await cipherBlob.arrayBuffer());

  const doc = await measurePhase('crypto:decrypt', async () =>
    decryptFile(cipherBytes, dek),
  );
  console.log("downloadAndDecryptFile",doc);
  return doc;
}

/**
 * Encrypt `content` with `dek` and write it as an autosave (no version snapshot).
 */
export async function driveAutosaveEncryptedContent(
  fileId: string,
  content: string,
  filename: string,
  dek: Uint8Array,
  versionCheck?: ContentVersionCheck,
  transport?: AutosaveTransport,
): Promise<FileItem> {
  const plainBytes = new TextEncoder().encode(content);
  // Split from the upload below: an autosave that gets slower as a document
  // grows is either re-encrypting more bytes or sending more of them, and
  // those have different fixes.
  const cipherBytes = await measurePhase('crypto:encrypt', async () =>
    sealBytes(plainBytes, dek),
  );
  const blob = new Blob([cipherBytes.buffer as ArrayBuffer], { type: 'application/octet-stream' });
  const formData = new FormData();
  formData.append('file', blob, filename);
  return measurePhase('autosave:upload', () =>
    request<FileItem>(
      `/api/v1/drive/files/${fileId}/autosave${contentVersionQuery(versionCheck)}`,
      { method: 'PUT', body: formData, ...transportInit(transport, cipherBytes.byteLength) },
    ),
  );
}

/**
 * Encrypt `content` with `dek` and save it as a named version snapshot.
 */
export async function driveCreateEncryptedVersion(
  fileId: string,
  content: string,
  filename: string,
  dek: Uint8Array,
  label?: string,
): Promise<FileVersionItem> {
  const plainBytes = new TextEncoder().encode(content);
  const cipherBytes = await sealBytes(plainBytes, dek);
  const blob = new Blob([cipherBytes.buffer as ArrayBuffer], { type: 'application/octet-stream' });
  const formData = new FormData();
  formData.append('file', blob, filename);
  if (label) formData.append('label', label);
  return request<FileVersionItem>(`/api/v1/drive/files/${fileId}/versions`, { method: 'POST', body: formData });
}

/**
 * Encrypt raw `bytes` with `dek` and write it as an autosave (no version
 * snapshot). Unlike `driveAutosaveEncryptedContent`, the plaintext is passed
 * to `encryptFile` exactly as given — no `TextEncoder` re-encoding, which
 * would corrupt arbitrary binary content (e.g. a zip-based OOXML file).
 *
 * `versionCheck` and the returned `FileItem` are what let a binary save chain
 * the same stale-write guard the text one does. They used not to be here,
 * which was survivable while this transport only carried uploads being edited
 * in place; since issue #127 it carries every document Docs, Sheets and Slides
 * create, so a save that overwrote another device's newer revision in silence
 * would be the normal case rather than the exotic one.
 */
export async function driveAutosaveEncryptedBytes(
  fileId: string,
  bytes: Uint8Array | ArrayBuffer,
  filename: string,
  dek: Uint8Array,
  versionCheck?: ContentVersionCheck,
  transport?: AutosaveTransport,
): Promise<FileItem> {
  const plainBytes = toUint8Array(bytes);
  const cipherBytes = await measurePhase('crypto:encrypt', async () =>
    sealBytes(plainBytes, dek),
  );
  const blob = new Blob([cipherBytes.buffer as ArrayBuffer], { type: 'application/octet-stream' });
  const formData = new FormData();
  formData.append('file', blob, filename);
  return measurePhase('autosave:upload', () =>
    request<FileItem>(
      `/api/v1/drive/files/${fileId}/autosave${contentVersionQuery(versionCheck)}`,
      { method: 'PUT', body: formData, ...transportInit(transport, cipherBytes.byteLength) },
    ),
  );
}

/** What a content write may change about the file besides its bytes. */
export interface ReplaceFileExtras {
  /** A new name for the file, applied once the content lands. */
  name?: string;
  /** A new MIME type, for a write that changes what the file is. */
  mimeType?: string;
  /** A new cover thumbnail, base64 JPEG/PNG/WebP as an upload sends it. */
  thumbnailB64?: string | null;
}

/**
 * Encrypt `bytes` with `dek` and write them as the file's live content, with a
 * new name, type and thumbnail landing alongside (issue #317 — a Live Photo's
 * HEIC still replaced by a JPEG frame).
 *
 * The same autosave route and the same stale-write guard as
 * `driveAutosaveEncryptedBytes`; the extras ride as the optional `metadata`,
 * `mime_type` and `thumbnail_b64` parts and are applied only once the content
 * lands, so a rejected write leaves the name and type alone too.
 */
export async function driveReplaceEncryptedBytes(
  fileId: string,
  bytes: Uint8Array | ArrayBuffer,
  dek: Uint8Array,
  extras: ReplaceFileExtras = {},
  versionCheck?: ContentVersionCheck,
): Promise<FileItem> {
  const cipherBytes = await sealBytes(toUint8Array(bytes), dek);
  const formData = new FormData();
  formData.append('file', new Blob([cipherBytes.buffer as ArrayBuffer], { type: 'application/octet-stream' }), 'blob');
  if (extras.name) formData.append('metadata', JSON.stringify({ title: extras.name }));
  if (extras.mimeType) formData.append('mime_type', extras.mimeType);
  if (extras.thumbnailB64) formData.append('thumbnail_b64', extras.thumbnailB64);
  return request<FileItem>(
    `/api/v1/drive/files/${fileId}/autosave${contentVersionQuery(versionCheck)}`,
    { method: 'PUT', body: formData },
  );
}

/** One version's stored bytes, as stored — ciphertext for an encrypted file. */
export async function driveDownloadVersionBytes(fileId: string, versionId: string): Promise<Uint8Array> {
  const blob = await request<Blob>(
    `/api/v1/drive/files/${fileId}/versions/${versionId}/download`,
    {},
    { responseType: 'blob' },
  );
  return new Uint8Array(await blob.arrayBuffer());
}

/**
 * Encrypt raw `bytes` with `dek` and save it as a named version snapshot.
 * See `driveAutosaveEncryptedBytes` for why this avoids `TextEncoder`.
 */
export async function driveCreateEncryptedVersionBytes(
  fileId: string,
  bytes: Uint8Array | ArrayBuffer,
  filename: string,
  dek: Uint8Array,
  label?: string,
  versionCheck?: ContentVersionCheck,
): Promise<FileVersionItem> {
  const plainBytes = toUint8Array(bytes);
  const cipherBytes = await sealBytes(plainBytes, dek);
  const blob = new Blob([cipherBytes.buffer as ArrayBuffer], { type: 'application/octet-stream' });
  const formData = new FormData();
  formData.append('file', blob, filename);
  if (label) formData.append('label', label);
  return request<FileVersionItem>(`/api/v1/drive/files/${fileId}/versions${contentVersionQuery(versionCheck)}`, { method: 'POST', body: formData });
}

/**
 * Replace a file's cover thumbnail with `image` (JPEG, PNG or WebP).
 *
 * The preview an editor draws of its document's first page. Unlike the content
 * it is not encrypted — the server stores and serves it as-is, exactly like the
 * thumbnail an upload carries — so it is the one picture of a document the
 * server can read. Answers the new `coverThumbnailUrl`.
 */
export async function driveSetThumbnail(
  fileId: string,
  image: Blob,
): Promise<{ coverThumbnailUrl: string }> {
  return request<{ coverThumbnailUrl: string }>(`/api/v1/drive/files/${fileId}/thumbnail`, {
    method: 'PUT',
    headers: { 'Content-Type': image.type || 'image/jpeg' },
    body: image,
  });
}

/**
 * Encrypt `content` with `dek` and write it via the versions endpoint.
 * Alias for driveCreateEncryptedVersion used by slide editor's contentWriteUrl pattern.
 */
export async function driveWriteEncryptedContent(
  fileId: string,
  content: string,
  filename: string,
  dek: Uint8Array,
): Promise<void> {
  await driveCreateEncryptedVersion(fileId, content, filename, dek);
}

// ---------------------------------------------------------------------------
// E2EE Key Management API
// ---------------------------------------------------------------------------

export const encryptionApi = {
  /** Fetch the caller's encrypted DEK for a file. */
  async getFileKey(fileId: string): Promise<FileKeyResponse | null> {
    try {
      return await request<FileKeyResponse>(`/api/v1/drive/files/${fileId}/key`);
    } catch (e) {
      if (e instanceof ApiClientError && e.statusCode === 404) return null;
      throw e;
    }
  },

  /** Store or update the caller's encrypted DEK for a file. */
  async setFileKey(fileId: string, body: SetFileKeyRequest): Promise<FileKeyResponse> {
    return request<FileKeyResponse>(`/api/v1/drive/files/${fileId}/key`, {
      method: 'PUT',
      body: JSON.stringify(body),
    });
  },

  /**
   * Share a file's DEK with a recipient.
   * The caller must have already re-sealed the DEK with the recipient's public key.
   */
  async shareFileKey(fileId: string, body: ShareFileKeyRequest): Promise<FileKeyResponse> {
    return request<FileKeyResponse>(`/api/v1/drive/files/${fileId}/key/share`, {
      method: 'POST',
      body: JSON.stringify(body),
    });
  },

  /** Remove the caller's own key ref (e.g. on leaving a shared file). */
  async deleteFileKey(fileId: string): Promise<void> {
    return request<void>(`/api/v1/drive/files/${fileId}/key`, { method: 'DELETE' });
  },
};

/** Files whose misfiled key ref this page has already sent a correction for. */
const refiledKeys = new Set<string>();

/**
 * Open the caller's DEK for `fileId` from the key ref `getFileKey` returned.
 *
 * The one place a key ref is opened, because opening is also where a wrong
 * `keyVersion` is discovered: the iOS apps that unlocked from the key vault
 * recorded every upload as v1 whatever it was sealed to (see
 * `openSealedFileKey`). When the ref's version turns out not to be the one that
 * opens it, the ref is re-filed under the right one — same sealed bytes, new
 * number — so the next reader, on any client, goes straight to the right key.
 *
 * The correction is sent in the background and at most once per file per page:
 * the DEK is already in hand, and failing to tidy the ref must not fail the
 * read that found it. It only ever rewrites the caller's own row, which is all
 * `PUT /files/{id}/key` can touch.
 */
export async function openFileKey(
  userId: string,
  fileId: string,
  keyRef: FileKeyResponse,
): Promise<Uint8Array> {
  const { initSodium, openSealedFileKey } = await import('@neutrino/e2e-crypto');
  await initSodium();
  return openSealedFileKey(userId, keyRef.encryptedFileKey, keyRef.keyVersion, (actual) => {
    if (refiledKeys.has(fileId)) return;
    refiledKeys.add(fileId);
    encryptionApi
      .setFileKey(fileId, { encryptedFileKey: keyRef.encryptedFileKey, keyVersion: actual })
      .catch((e) => {
        refiledKeys.delete(fileId);
        console.warn(`Could not re-file the key for ${fileId} under version ${actual}`, e);
      });
  });
}

// ---------------------------------------------------------------------------
// Key file API — the caller's retired identity keys
// ---------------------------------------------------------------------------

export const keyFileApi = {
  /** The caller's stored key file, or null if they have never written one. */
  async getKeyFile(): Promise<KeyFileResponse | null> {
    try {
      return await request<KeyFileResponse>('/api/v1/drive/key-file');
    } catch (e) {
      // A user who has never rotated has no key file, which is a state and not
      // a failure — the same shape `getFileKey` uses for an unencrypted file.
      if (e instanceof ApiClientError && e.statusCode === 404) return null;
      throw e;
    }
  },

  /** Store the caller's key file, replacing any existing one. */
  async putKeyFile(body: PutKeyFileRequest): Promise<KeyFileResponse> {
    return request<KeyFileResponse>('/api/v1/drive/key-file', {
      method: 'PUT',
      body: JSON.stringify(body),
    });
  },
};

// ---------------------------------------------------------------------------
// Comments API
// ---------------------------------------------------------------------------

export const commentsApi = {
  async listComments(fileId: string, status?: 'open' | 'resolved'): Promise<CommentListResponse> {
    const qs = status ? `?status=${status}` : '';
    return request<CommentListResponse>(`/api/v1/drive/files/${fileId}/comments${qs}`);
  },

  async createComment(
    fileId: string,
    body: string,
    anchorJson?: string,
    assigneeId?: string,
  ): Promise<Comment> {
    return request<Comment>(`/api/v1/drive/files/${fileId}/comments`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ body, anchorJson, assigneeId }),
    });
  },

  async updateComment(
    fileId: string,
    commentId: string,
    patch: { body?: string; status?: string },
  ): Promise<Comment> {
    return request<Comment>(`/api/v1/drive/files/${fileId}/comments/${commentId}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(patch),
    });
  },

  async deleteComment(fileId: string, commentId: string): Promise<void> {
    return request<void>(`/api/v1/drive/files/${fileId}/comments/${commentId}`, {
      method: 'DELETE',
    });
  },

  async addReply(fileId: string, commentId: string, body: string): Promise<CommentReply> {
    return request<CommentReply>(`/api/v1/drive/files/${fileId}/comments/${commentId}/replies`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ body }),
    });
  },

  async deleteReply(fileId: string, commentId: string, replyId: string): Promise<void> {
    return request<void>(
      `/api/v1/drive/files/${fileId}/comments/${commentId}/replies/${replyId}`,
      { method: 'DELETE' },
    );
  },
};

// ---------------------------------------------------------------------------
// Notifications API
// ---------------------------------------------------------------------------

export const notificationsApi = {
  async list(page?: number, pageSize?: number): Promise<NotificationListResponse> {
    const qs = new URLSearchParams();
    if (page !== undefined) qs.set('page', String(page));
    if (pageSize !== undefined) qs.set('pageSize', String(pageSize));
    const query = qs.toString() ? `?${qs}` : '';
    return request<NotificationListResponse>(`/api/v1/drive/notifications${query}`);
  },

  async markRead(id: string): Promise<void> {
    return request<void>(`/api/v1/drive/notifications/${id}/read`, { method: 'POST' });
  },

  async markAllRead(): Promise<void> {
    return request<void>('/api/v1/drive/notifications/read-all', { method: 'POST' });
  },
};

export function getNotificationsWsUrl(): string {
  const token = typeof window !== 'undefined' ? localStorage.getItem('access_token') : '';
  const apiUrl = process.env.NEXT_PUBLIC_API_URL ?? '';
  const base = apiUrl
    ? apiUrl.replace(/^http/, 'ws')
    : `${typeof window !== 'undefined' && window.location.protocol === 'https:' ? 'wss' : 'ws'}://${typeof window !== 'undefined' ? window.location.host : ''}`;
  return `${base}/api/v1/drive/notifications/ws?token=${token ?? ''}`;
}

// ---------------------------------------------------------------------------
// Tags API
// ---------------------------------------------------------------------------

export const tagsApi = {
  /** All of the user's tags, alphabetical. `q` is a partial-name filter. */
  async list(q?: string): Promise<ListTagsResponse> {
    const qs = buildQuery({ q });
    return request<ListTagsResponse>(`/api/v1/drive/tags${qs}`);
  },

  async get(tagId: string): Promise<Tag> {
    return request<Tag>(`/api/v1/drive/tags/${tagId}`);
  },

  async create(name: string): Promise<Tag> {
    return request<Tag>('/api/v1/drive/tags', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name } satisfies CreateTagRequest),
    });
  },

  async rename(tagId: string, name: string): Promise<Tag> {
    return request<Tag>(`/api/v1/drive/tags/${tagId}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name } satisfies UpdateTagRequest),
    });
  },

  async remove(tagId: string): Promise<void> {
    return request<void>(`/api/v1/drive/tags/${tagId}`, { method: 'DELETE' });
  },

  async filesForTag(
    tagId: string,
    opts: { limit?: number; offset?: number } = {},
  ): Promise<ListTaggedFilesResponse> {
    const qs = buildQuery({ limit: opts.limit, offset: opts.offset });
    return request<ListTaggedFilesResponse>(`/api/v1/drive/tags/${tagId}/files${qs}`);
  },

  /** The calling user's tags on one file. */
  async forFile(fileId: string): Promise<Tag[]> {
    return request<Tag[]>(`/api/v1/drive/files/${fileId}/tags`);
  },

  /** Replaces the user's whole tag set on a file. */
  async setForFile(fileId: string, tagIds: string[]): Promise<Tag[]> {
    return request<Tag[]>(`/api/v1/drive/files/${fileId}/tags`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ tagIds } satisfies SetFileTagsRequest),
    });
  },

  async addToFile(fileId: string, tagId: string): Promise<void> {
    return request<void>(`/api/v1/drive/files/${fileId}/tags/${tagId}`, { method: 'POST' });
  },

  async removeFromFile(fileId: string, tagId: string): Promise<void> {
    return request<void>(`/api/v1/drive/files/${fileId}/tags/${tagId}`, { method: 'DELETE' });
  },
};
