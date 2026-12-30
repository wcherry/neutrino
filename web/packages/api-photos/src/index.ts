import { aiCredentials, request, buildQuery, ApiClientError } from '@neutrino/api-core';
import { storageApi } from '@neutrino/api-drive';
import type { FileItem } from '@neutrino/api-drive';
import type { MotionPhotoInfo } from './motionPhoto';

// ---------------------------------------------------------------------------
// Photos types
// ---------------------------------------------------------------------------

export interface PhotoExifData {
  make?: string;
  model?: string;
  exposureTime?: string;
  fNumber?: number;
  iso?: number;
  focalLength?: number;
  gpsLatitude?: number;
  gpsLongitude?: number;
  datetimeOriginal?: string;
}

export interface PhotoMetadata {
  width?: number;
  height?: number;
  format?: string;
  exif?: PhotoExifData;
  /**
   * Set on an Apple Live Photo or a Google Motion Photo, read out of the file
   * by the browser at upload time — see `motionPhoto.ts`. It records the
   * subtype and the metadata field that classified it, so a support case can
   * tell why an asset is a photo rather than a video.
   */
  motionPhoto?: MotionPhotoInfo;
  /**
   * What the device that imported the item knew and the file does not say, written by the iOS
   * apps (Neutrino Photos' `MediaDeviceFacts`, Drive's photo sync). `liveVideoFileID` is how a
   * Live Photo's still names its clip — see `agent_docs/live-photos.md`.
   */
  device?: PhotoDeviceFacts;
  /**
   * Set while a Live Photo's key photo has been changed from the one it was
   * taken with (issue #317): where the originals are in version history, so
   * Revert can put them back. See `keyPhoto.ts`.
   */
  keyPhoto?: import('./keyPhoto').KeyPhotoRecord;
}

/** Neutrino Photos iOS's `MediaDeviceFacts`, key for key. Every field is optional. */
export interface PhotoDeviceFacts {
  /** The `PHAsset.localIdentifier` on the device that imported it. */
  localIdentifier?: string;
  isLivePhoto?: boolean;
  isRAW?: boolean;
  /** `PHAssetMediaSubtype` names: "live", "hdr", "panorama", "portrait", … */
  subtypes?: string[];
  /** The Drive file holding a Live Photo's paired video. */
  liveVideoFileID?: string;
}

export interface PhotoResponse {
  id: string;
  fileId: string;
  fileName: string;
  mimeType: string;
  sizeBytes: number;
  /** URL to read/stream the media via Drive API */
  contentUrl: string;
  /**
   * Relative URL of the photo's thumbnail, or null if it has none yet.
   *
   * Not the bytes: a library page carried one base64 thumbnail per photo, and
   * a screen of them is megabytes the browser could not cache (issue #175).
   * Pass it through `storageApi.getThumbnailUrl` to get an `<img src>`.
   */
  thumbnailUrl: string | null;
  isStarred: boolean;
  isArchived: boolean;
  captureDate: string | null;
  createdAt: string;
  updatedAt: string;
  /** When the photo was moved to the trash, null while it is live */
  deletedAt: string | null;
  /** Extracted image metadata; null until the worker has processed the photo */
  metadata: PhotoMetadata | null;
  /**
   * Client-side only: this picture is in Drive but has no photo record, so
   * `id` is its Drive file id and no `/api/v1/photos/{id}` route knows it.
   * Pass it through `photosApi.ensureRegistered` before starring, archiving,
   * trashing or asking for its faces. Never set by the server.
   */
  isDriveOnly?: boolean;
}

export interface ListPhotosResponse {
  photos: PhotoResponse[];
  total: number;
}

export interface RegisterPhotoRequest {
  fileId: string;
  captureDate?: string | null;
  /**
   * Metadata the browser read out of the file before encrypting it. The server
   * cannot extract anything from ciphertext, so anything it should know — a
   * Live Photo's content identifier, for one — has to be sent from here.
   */
  metadata?: PhotoMetadata | null;
}

export interface UpdatePhotoRequest {
  isStarred?: boolean;
  isArchived?: boolean;
}

export interface FaceBoundingBox {
  x: number;
  y: number;
  width: number;
  height: number;
  confidence: number;
  imageWidth: number;
  imageHeight: number;
}

export interface FaceResponse {
  id: string;
  photoId: string;
  boundingBox: FaceBoundingBox;
  thumbnail: string | null;
  thumbnailMimeType: string | null;
  personId: string | null;
  createdAt: string;
}

export interface ListFacesResponse {
  faces: FaceResponse[];
  total: number;
}

export interface DetectFacesResponse {
  jobId: string;
}

export interface PersonFaceThumbnail {
  id: string;
  thumbnail: string | null;
  thumbnailMimeType: string | null;
}

export interface PersonResponse {
  id: string;
  name: string | null;
  coverFaceId: string | null;
  coverThumbnail: string | null;
  coverThumbnailMimeType: string | null;
  faceCount: number;
  faces: PersonFaceThumbnail[];
  createdAt: string;
  updatedAt: string;
}

export interface ListPersonsResponse {
  persons: PersonResponse[];
  total: number;
}

export interface AlbumResponse {
  id: string;
  title: string;
  description: string | null;
  isAuto: boolean;
  personId: string | null;
  photoCount: number;
  /** The album's cover photo — the most recently added live one, null when the album is empty */
  coverPhotoId: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface ListAlbumsResponse {
  albums: AlbumResponse[];
}

export interface CreateAlbumRequest {
  title: string;
  description?: string | null;
}

export interface UpdateAlbumRequest {
  title?: string;
  description?: string | null;
}

// ---------------------------------------------------------------------------
// Phase 7 types: Timeline & Relationships
// ---------------------------------------------------------------------------

export interface TimelineGroup {
  label: string;
  month: string;
  photos: PhotoResponse[];
}

export interface PersonTimelineResponse {
  groups: TimelineGroup[];
}

export interface PersonRelationship {
  personAId: string;
  personAName: string | null;
  personAThumbnail: string | null;
  personAThumbnailMimeType: string | null;
  personBId: string;
  personBName: string | null;
  personBThumbnail: string | null;
  personBThumbnailMimeType: string | null;
  photoCount: number;
}

export interface PersonRelationshipsResponse {
  relationships: PersonRelationship[];
}

export interface MapPhotoItem {
  id: string;
  thumbnailUrl: string | null;
  latitude: number;
  longitude: number;
  captureDate: string | null;
}

export interface PhotoMapResponse {
  items: MapPhotoItem[];
}

export interface CropParams {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface PhotoEditParams {
  brightness?: number;
  contrast?: number;
  saturation?: number;
  warmth?: number;
  highlights?: number;
  shadows?: number;
  crop?: CropParams;
  rotate?: number;
  filter?: string;
}

export interface PhotoEditResponse {
  photoId: string;
  edits: PhotoEditParams;
  createdAt: string;
  updatedAt: string;
}

export interface MemoryPhotoItem {
  id: string;
  thumbnailUrl: string | null;
  captureDate: string | null;
}

export interface MemoryYear {
  year: number;
  photos: MemoryPhotoItem[];
}

export interface MemoriesResponse {
  memories: MemoryYear[];
}

export interface YearInReviewResponse {
  year: number;
  photos: MemoryPhotoItem[];
}

/** Carries the token from `unlockFolder`. */
const UNLOCK_HEADER = 'X-Photos-Unlock';

export interface UnlockTokenResponse {
  unlockToken: string;
  expiresAt: string;
}

export interface BackedUpPhotoItem {
  id: string;
  name: string;
  sizeBytes: number;
  captureDate: string | null;
}

export interface BackedUpPhotosResponse {
  photos: BackedUpPhotoItem[];
}

export interface SuggestionResponse {
  id: string;
  faceId: string;
  faceThumbnail: string | null;
  faceThumbnailMimeType: string | null;
  personId: string;
  personName: string | null;
  personThumbnail: string | null;
  personThumbnailMimeType: string | null;
  /** Similarity score 0–1; higher = better match */
  confidence: number;
  createdAt: string;
}

export interface ListSuggestionsResponse {
  suggestions: SuggestionResponse[];
  total: number;
}

// ---------------------------------------------------------------------------
// Thumbnail generation
// ---------------------------------------------------------------------------

/**
 * Generate a JPEG thumbnail for an image file.
 *
 * Defined in `@neutrino/utils` and re-exported here, because `@neutrino/api-drive`
 * needs it for every encrypted upload and cannot import this package — this one
 * imports it. Existing callers keep importing it from here.
 */
export { generateThumbnail } from '@neutrino/utils';

// ---------------------------------------------------------------------------
// Motion photos — Apple Live Photos and Google Motion Photos
// ---------------------------------------------------------------------------

export {
  CONTENT_IDENTIFIER_KEY,
  STILL_IMAGE_TIME_KEY,
  isLikelyLivePhotoMov,
  readMotionPhotoInfo,
  stillFrameSeconds,
  generateVideoThumbnail,
  motionPhotoOf,
  motionContentIdentifier,
  motionPhotoStem,
  motionPhotoLabel,
  pairMotionPhotos,
  missingMotionLinks,
  type MotionPhotoInfo,
  type MotionPhotoSubtype,
  type EmbeddedVideo,
  type LibraryItem,
} from './motionPhoto';
export { readQuickTimeMetadata, readQuickTimeBoxes } from './quicktime';
export { findXmpInJpeg, readJpegXmp, readGCameraMotion, xmpValue } from './xmp';
// Key photo (issue #317) lives at `@neutrino/api-photos/key-photo` — see `keyPhotoEntry.ts`.

// ---------------------------------------------------------------------------
// Photos API
// ---------------------------------------------------------------------------

/**
 * Adapt a Drive `FileItem` into a `PhotoResponse`. Fields the Drive endpoint
 * doesn't carry (photo id, archive state, capture date, extracted metadata)
 * fall back to file-derived or empty values.
 */
function fileToPhoto(file: FileItem): PhotoResponse {
  return {
    id: file.id,
    fileId: file.id,
    fileName: file.name,
    mimeType: file.mimeType,
    sizeBytes: file.sizeBytes,
    contentUrl: `/api/v1/drive/files/${file.id}`,
    thumbnailUrl: file.coverThumbnailUrl,
    isStarred: file.isStarred,
    isArchived: false,
    captureDate: null,
    // A Drive listing only returns live files, so anything adapted here is
    // by definition not in the trash.
    deletedAt: null,
    createdAt: file.createdAt,
    updatedAt: file.updatedAt,
    metadata: null,
  };
}

/**
 * How many library items one listing call fetches.
 *
 * The Photos grid is unvirtualised and loads in one go — there is no paging UI
 * to hang a smaller number off — so this is a ceiling rather than a page size,
 * and it is the same 200 the Drive grid pages by.
 */
const LIBRARY_PAGE_SIZE = 200;

/** Most file ids one `POST /api/v1/photos/by-files` takes. */
const BY_FILES_CHUNK = 500;

export const photosApi = {
  async listPhotos(opts?: {
    archivedOnly?: boolean;
    starredOnly?: boolean;
    personIds?: string[];
    excludePersonIds?: string[];
  }): Promise<ListPhotosResponse> {
    // The unfiltered listing is served by the generic Drive *file* listing
    // (`/api/v1/drive/files?type=photo`), which ignores folder structure. It
    // used to ask the root folder instead, and that made the library empty for
    // anyone whose photos were not sitting at the top of their drive — a
    // Google Takeout import files every picture under a `Google Photos`
    // folder, so a 2,500-photo library listed as nothing at all.
    //
    // The photo-specific filters (archived/starred/person) aren't expressible
    // here, so those keep hitting the dedicated photos endpoint.
    const hasFilters =
      opts?.archivedOnly ||
      opts?.starredOnly ||
      opts?.personIds?.length ||
      opts?.excludePersonIds?.length;
    if (!hasFilters) {
      const { items, total } = await storageApi.listFiles({
        type: 'photo',
        limit: LIBRARY_PAGE_SIZE,
        orderBy: 'createdAt',
        direction: 'desc',
      });
      // A Drive file id is not a photo id. Listing from Drive is what keeps
      // pictures nobody registered in the library, but every photo route
      // wants the record's own id — starring, archiving, trashing or opening
      // the faces of a file id was a 404 ("Photo not found") for every item on
      // this tab. So each file is swapped for its record where it has one, and
      // the rest are marked as Drive-only for `ensureRegistered`.
      const records = await photosApi.listPhotosByFiles(items.map((f) => f.id));
      const byFile = new Map(records.map((r) => [r.fileId, r]));
      const photos: PhotoResponse[] = [];
      let archived = 0;
      for (const file of items) {
        const record = byFile.get(file.id);
        if (!record) {
          photos.push({ ...fileToPhoto(file), isDriveOnly: true });
        } else if (record.isArchived) {
          // Archiving hides a photo from this grid — the Drive listing does
          // not know about archiving, so it is applied here.
          archived += 1;
        } else {
          photos.push(record);
        }
      }
      return { photos, total: total - archived };
    }

    const qs = buildQuery({
      archivedOnly: opts?.archivedOnly,
      starredOnly: opts?.starredOnly,
      personIds: opts?.personIds?.length ? opts.personIds.join(',') : undefined,
      excludePersonIds: opts?.excludePersonIds?.length ? opts.excludePersonIds.join(',') : undefined,
    });
    return request<ListPhotosResponse>(`/api/v1/photos${qs}`);
  },

  /**
   * The movies in the caller's drive, as pairing candidates for `pairLivePhotos`.
   *
   * The main listing above asks Drive for `type=photo`, which is `image/%` only,
   * so a Live Photo's motion half is not in it — the still would show with no
   * clip attached. These are fetched to be paired, not to be listed: anything
   * that pairs with nothing is dropped by `pairLivePhotos` rather than turning
   * the Photos library into a video library.
   *
   * Drive-wide, like the listing it pairs against: a clip filed in a folder
   * beside its still has to be found, or the pair is broken by where it sits.
   */
  async listMotionCandidates(): Promise<PhotoResponse[]> {
    const { items } = await storageApi.listFiles({
      type: 'video',
      limit: LIBRARY_PAGE_SIZE,
      orderBy: 'createdAt',
      direction: 'desc',
    });
    return items.map(fileToPhoto);
  },

  async registerPhoto(body: RegisterPhotoRequest): Promise<PhotoResponse> {
    return request<PhotoResponse>('/api/v1/photos', {
      method: 'POST',
      body: JSON.stringify(body),
    });
  },

  /**
   * The photo records behind these Drive files. Files with no record are
   * left out. Asked in chunks the server accepts (`POST /photos/by-files`
   * takes at most 500 ids).
   */
  async listPhotosByFiles(fileIds: string[]): Promise<PhotoResponse[]> {
    const found: PhotoResponse[] = [];
    for (let i = 0; i < fileIds.length; i += BY_FILES_CHUNK) {
      const { photos } = await request<ListPhotosResponse>('/api/v1/photos/by-files', {
        method: 'POST',
        body: JSON.stringify({ fileIds: fileIds.slice(i, i + BY_FILES_CHUNK) }),
      });
      found.push(...photos);
    }
    return found;
  },

  /**
   * The photo record for `photo`, registering it first if it is only in
   * Drive. Registering is idempotent on the server — a file that already has
   * a record answers with it — so a retry or a second tab cannot add the same
   * picture twice.
   */
  async ensureRegistered(photo: PhotoResponse): Promise<PhotoResponse> {
    if (!photo.isDriveOnly) return photo;
    return photosApi.registerPhoto({ fileId: photo.fileId });
  },

  /**
   * Merges `patch` into a photo's metadata document (RFC 7396 JSON Merge Patch) and returns the
   * merged document. Objects merge recursively and `null` removes a key, so
   * `{ device: { liveVideoFileID } }` adds the link and keeps every other device fact — and every
   * key another client wrote. Never write metadata with a whole-document `PUT` from here: it would
   * erase what this client doesn't know about.
   */
  async mergePhotoMetadata(photoId: string, patch: Record<string, unknown>): Promise<PhotoMetadata> {
    return request<PhotoMetadata>(`/api/v1/photos/${photoId}/metadata`, {
      method: 'PATCH',
      body: JSON.stringify(patch),
    });
  },

  async getPhoto(photoId: string): Promise<PhotoResponse> {
    return request<PhotoResponse>(`/api/v1/photos/${photoId}`);
  },

  async updatePhoto(photoId: string, body: UpdatePhotoRequest): Promise<PhotoResponse> {
    return request<PhotoResponse>(`/api/v1/photos/${photoId}`, {
      method: 'PATCH',
      body: JSON.stringify(body),
    });
  },

  async trashPhoto(photoId: string): Promise<void> {
    return request<void>(`/api/v1/photos/${photoId}`, { method: 'DELETE' });
  },

  async restorePhoto(photoId: string): Promise<PhotoResponse> {
    return request<PhotoResponse>(`/api/v1/photos/${photoId}/restore`, { method: 'POST' });
  },

  /** Permanently deletes one trashed photo, and the Drive file behind it. Trash-only. */
  async deletePhotoPermanently(photoId: string): Promise<void> {
    return request<void>(`/api/v1/photos/${photoId}/permanent`, { method: 'DELETE' });
  },

  async listTrash(): Promise<ListPhotosResponse> {
    return request<ListPhotosResponse>('/api/v1/photos/trash');
  },

  async emptyTrash(): Promise<void> {
    return request<void>('/api/v1/photos/trash', { method: 'DELETE' });
  },

  // `uploadPhoto` used to sit here and posted the picture to Drive in the clear.
  // Nothing called it — the Photos page and the Takeout import both encrypt —
  // but leaving a plaintext upload lying around is how issue #95 spreads. Upload
  // with `uploadDriveFile` from `@neutrino/api-drive`, then `registerPhoto`.

  async getMap(bbox?: string): Promise<PhotoMapResponse> {
    const qs = buildQuery({ bbox, limit: 500 });
    return request<PhotoMapResponse>(`/api/v1/photos/map${qs}`);
  },

  async getEdits(photoId: string): Promise<PhotoEditResponse | null> {
    try {
      return await request<PhotoEditResponse>(`/api/v1/photos/${photoId}/edits`);
    } catch (e) {
      if (e instanceof ApiClientError && e.statusCode === 404) return null;
      throw e;
    }
  },

  async saveEdits(photoId: string, params: PhotoEditParams): Promise<PhotoEditResponse> {
    return request<PhotoEditResponse>(`/api/v1/photos/${photoId}/edits`, {
      method: 'PUT',
      body: JSON.stringify(params),
    });
  },

  async deleteEdits(photoId: string): Promise<void> {
    return request<void>(`/api/v1/photos/${photoId}/edits`, { method: 'DELETE' });
  },

  async getMemories(): Promise<MemoriesResponse> {
    return request<MemoriesResponse>('/api/v1/photos/memories');
  },

  async getYearInReview(year?: number): Promise<YearInReviewResponse> {
    const qs = buildQuery({ year });
    return request<YearInReviewResponse>(`/api/v1/photos/year-in-review${qs}`);
  },

  /** Set the locked folder's PIN. Changing it takes the current one. */
  async setupLockedFolder(pin: string, currentPin?: string): Promise<void> {
    return request<void>('/api/v1/photos/locked-folder/setup', {
      method: 'POST',
      body: JSON.stringify({ pin, currentPin }),
    });
  },

  async unlockFolder(pin: string): Promise<UnlockTokenResponse> {
    return request<UnlockTokenResponse>('/api/v1/photos/locked-folder/unlock', {
      method: 'POST',
      body: JSON.stringify({ pin }),
    });
  },

  /** The locked folder. No other listing shows these photos. */
  async listLocked(unlockToken: string): Promise<PhotoResponse[]> {
    const { photos } = await request<{ photos: PhotoResponse[] }>('/api/v1/photos/locked', {
      headers: { [UNLOCK_HEADER]: unlockToken },
    });
    return photos;
  },

  async lockPhoto(photoId: string): Promise<void> {
    return request<void>(`/api/v1/photos/${photoId}/lock`, { method: 'PUT' });
  },

  async unlockPhoto(photoId: string, unlockToken: string): Promise<void> {
    return request<void>(`/api/v1/photos/${photoId}/unlock-photo`, {
      method: 'PUT',
      headers: { [UNLOCK_HEADER]: unlockToken },
    });
  },

  async updateShareSettings(photoId: string, stripGps: boolean): Promise<void> {
    return request<void>(`/api/v1/photos/${photoId}/share-settings`, {
      method: 'PUT',
      body: JSON.stringify({ stripGps }),
    });
  },

  async getBackedUp(): Promise<BackedUpPhotosResponse> {
    return request<BackedUpPhotosResponse>('/api/v1/photos/backed-up');
  },
};

export const facesApi = {
  async listFaces(photoId: string): Promise<ListFacesResponse> {
    return request<ListFacesResponse>(`/api/v1/photos/${photoId}/faces`);
  },

  /** Enqueue a background job to detect faces in a photo. */
  async detectFaces(photoId: string): Promise<DetectFacesResponse> {
    return request<DetectFacesResponse>(`/api/v1/photos/${photoId}/faces/detect`, {
      method: 'POST',
    });
  },
};

export const suggestionsApi = {
  async listSuggestions(): Promise<ListSuggestionsResponse> {
    return request<ListSuggestionsResponse>('/api/v1/photos/suggestions');
  },
  async acceptSuggestion(id: string): Promise<void> {
    return request<void>(`/api/v1/photos/suggestions/${id}/accept`, { method: 'POST' });
  },
  async rejectSuggestion(id: string): Promise<void> {
    return request<void>(`/api/v1/photos/suggestions/${id}/reject`, { method: 'POST' });
  },
};

export const personsApi = {
  async listPersons(): Promise<ListPersonsResponse> {
    return request<ListPersonsResponse>('/api/v1/photos/persons/list');
  },
  async listPersonPhotos(personId: string): Promise<ListPhotosResponse> {
    return request<ListPhotosResponse>(`/api/v1/photos/persons/${personId}/photos`);
  },
  async getPersonTimeline(personId: string): Promise<PersonTimelineResponse> {
    return request<PersonTimelineResponse>(`/api/v1/photos/persons/${personId}/timeline`);
  },
  async getRelationships(): Promise<PersonRelationshipsResponse> {
    return request<PersonRelationshipsResponse>('/api/v1/photos/persons/relationships');
  },
  async createSmartAlbum(personId: string): Promise<AlbumResponse> {
    return request<AlbumResponse>(`/api/v1/photos/persons/${personId}/smart-album`, {
      method: 'POST',
    });
  },
  async renamePerson(personId: string, name: string): Promise<PersonResponse> {
    return request<PersonResponse>(`/api/v1/photos/persons/${personId}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name }),
    });
  },
  async mergePersons(targetId: string, sourceId: string): Promise<PersonResponse> {
    return request<PersonResponse>(`/api/v1/photos/persons/${targetId}/merge`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sourceId }),
    });
  },
  async reassignFace(personId: string, faceId: string, targetPersonId: string): Promise<void> {
    return request<void>(`/api/v1/photos/persons/${personId}/faces/${faceId}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ targetPersonId }),
    });
  },
  async removeFace(personId: string, faceId: string): Promise<void> {
    return request<void>(`/api/v1/photos/persons/${personId}/faces/${faceId}`, {
      method: 'DELETE',
    });
  },
};

export const albumsApi = {
  async listAlbums(): Promise<ListAlbumsResponse> {
    return request<ListAlbumsResponse>('/api/v1/albums');
  },

  async createAlbum(body: CreateAlbumRequest): Promise<AlbumResponse> {
    return request<AlbumResponse>('/api/v1/albums', {
      method: 'POST',
      body: JSON.stringify(body),
    });
  },

  async getAlbum(albumId: string): Promise<AlbumResponse> {
    return request<AlbumResponse>(`/api/v1/albums/${albumId}`);
  },

  async updateAlbum(albumId: string, body: UpdateAlbumRequest): Promise<AlbumResponse> {
    return request<AlbumResponse>(`/api/v1/albums/${albumId}`, {
      method: 'PATCH',
      body: JSON.stringify(body),
    });
  },

  async deleteAlbum(albumId: string): Promise<void> {
    return request<void>(`/api/v1/albums/${albumId}`, { method: 'DELETE' });
  },

  async listAlbumPhotos(albumId: string): Promise<ListPhotosResponse> {
    return request<ListPhotosResponse>(`/api/v1/albums/${albumId}/items`);
  },

  async addPhoto(albumId: string, photoId: string): Promise<void> {
    return request<void>(`/api/v1/albums/${albumId}/items`, {
      method: 'POST',
      body: JSON.stringify({ photoId }),
    });
  },

  async removePhoto(albumId: string, photoId: string): Promise<void> {
    return request<void>(`/api/v1/albums/${albumId}/items/${photoId}`, { method: 'DELETE' });
  },
};

// ---------------------------------------------------------------------------
// Photos AI API
// ---------------------------------------------------------------------------

export type ScreenshotIntelOutputType = 'table' | 'document' | 'diagram';

export type SmartEraseTarget = 'people' | 'power_lines' | 'cars' | 'clutter';

export interface DetectedObject {
  x: number;
  y: number;
  w: number;
  h: number;
  label: string;
}

/** What kind of blur an image has. Only motion blur has an axis to correct along. */
export type BlurKind = 'motion' | 'focus' | 'none';

export interface BlurAnalysis {
  blurred: boolean;
  kind: BlurKind;
  /** 0.0 (sharp) to 1.0 (unrecognisable). */
  severity: number;
  /** The axis of the smear, in [0, 180). */
  angleDegrees: number;
  /** How far the image smeared, in pixels *of the image that was sent* — scale it by the ratio
   *  you downsampled by before using it as a kernel on the full-resolution photo. */
  lengthPx: number;
  /** Whether sharpening along that axis is worth offering. */
  recoverable: boolean;
  advice: string;
}

export const photosAiApi = {
  /** Extract all text from an image via Claude vision. */
  async ocr(imageBase64: string, mediaType = 'image/png'): Promise<string> {
    const resp = await request<{ text: string }>('/api/v1/photos/ai/ocr', {
      method: 'POST',
      body: JSON.stringify({ ...aiCredentials(), imageBase64, mediaType }),
    });
    return resp.text;
  },

  /** Convert a screenshot into a Markdown table, document, or Mermaid diagram. */
  async screenshotIntel(
    imageBase64: string,
    outputType: ScreenshotIntelOutputType,
    mediaType = 'image/png',
  ): Promise<string> {
    const resp = await request<{ result: string }>('/api/v1/photos/ai/screenshot-intel', {
      method: 'POST',
      body: JSON.stringify({ ...aiCredentials(), imageBase64, mediaType, outputType }),
    });
    return resp.result;
  },

  /** Detect objects in an image and return normalized bounding boxes (0.0–1.0). */
  async detectObjects(
    imageBase64: string,
    target: SmartEraseTarget,
    mediaType = 'image/png',
  ): Promise<DetectedObject[]> {
    const resp = await request<{ objects: DetectedObject[] }>('/api/v1/photos/ai/detect-objects', {
      method: 'POST',
      body: JSON.stringify({ ...aiCredentials(), imageBase64, mediaType, target }),
    });
    return resp.objects;
  },

  /**
   * Judge whether a photo is blurred and, for motion blur, which way it smeared.
   *
   * Send a downsampled image: a full-resolution photo is a large base64 payload, and `lengthPx`
   * comes back in pixels of whatever was sent, so the caller scales it by its own downsample ratio.
   */
  async analyzeBlur(imageBase64: string, mediaType = 'image/png'): Promise<BlurAnalysis> {
    return request<BlurAnalysis>('/api/v1/photos/ai/analyze-blur', {
      method: 'POST',
      body: JSON.stringify({ ...aiCredentials(), imageBase64, mediaType }),
    });
  },
};
