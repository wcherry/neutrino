export {
  BASE_URL,
  ApiClientError,
  getAuthHeader,
  getClientId,
  getCurrentUserId,
  shouldSkipRefresh,
  clearAuthAndRedirect,
  refreshTokens,
  refreshTokensOnce,
  sessionCookieHeader,
  storeTokens,
  request,
  buildQuery,
  listEveryDriveFile,
  contentVersionQuery,
  isContentVersionConflict,
  CONTENT_VERSION_CONFLICT,
} from './client';

export type {
  ApiError,
  PaginatedResponse,
  ListQuery,
  RequestConfig,
  ContentVersionCheck,
} from './client';

export { openSocket, createImageLoader, loadStoredImage, readStoredImage } from './signedIn';

export {
  AI_SETTINGS_STORAGE_KEY,
  DEFAULT_AI_SETTINGS,
  readAiSettings,
  readLegacyAiSettings,
  writeAiSettings,
  setAiSettingsStore,
  aiCredentials,
  aiApi,
} from './ai';

export type { AiProvider, AiSettings, AiSettingsStore, AiCompleteOptions } from './ai';

export {
  OOXML_MIME,
  OOXML_EXTENSION,
  OOXML_TEMPLATE_MIME,
  OOXML_TEMPLATE_EXTENSION,
  ooxmlMimeFor,
  ooxmlTemplateMimeFor,
  ooxmlAppForMime,
  isOoxmlMime,
  isOoxmlTemplateMime,
  hasOoxmlTemplateExtension,
  withOoxmlExtension,
  stripOoxmlExtension,
} from './ooxml';

export type { OoxmlApp } from './ooxml';
