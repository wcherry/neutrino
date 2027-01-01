export {
  initSodium,
  generateKeyPair,
  keyPairMatches,
  generateFileKey,
  encryptFile,
  decryptFile,
  decryptFileInPieces,
  encryptFileNeb1,
  decryptNeb1,
  decryptNeb1Chunk,
  parseNeb1Header,
  neb1ChunkRange,
  neb1AlgForMimeType,
  NEB1_ALG_SEQUENTIAL,
  NEB1_ALG_SEEKABLE,
  type Neb1Alg,
  type Neb1Layout,
  decryptPhotosChunked,
  chunkSizeFromMetadata,
  ChunkedHeaderError,
  ChunkedAuthError,
  NEB1_MAGIC,
  NEB1_DEFAULT_CHUNK_SIZE,
  NEB1_MIN_CHUNK_SIZE,
  NEB1_MAX_CHUNK_SIZE,
  PHOTOS_CHUNK_SIZE,
  encryptFileKey,
  decryptFileKey,
  encryptMetadata,
  decryptMetadata,
  toBase64url,
  toBase64,
  type KeyPair,
} from './crypto';
export { isSealedThumbnail, openThumbnail, sealThumbnail } from './sealedThumbnail';

export {
  sealPlace,
  openPlace,
  placeKeyVersion,
  PlaceEnvelopeError,
  PLACE_ENVELOPE_VERSION,
  type PlacePayload,
  type PlaceEnvelopeErrorCode,
} from './place';

export {
  sealPreferenceVault,
  openPreferenceVault,
  preferenceVaultKeyVersion,
  PreferenceVaultError,
  PREFERENCE_VAULT_VERSION,
} from './preferenceVault';

export {
  loadKeyPair,
  loadKeyPairForVersion,
  activeKeyVersion,
  clearKeyPair,
  hasKeyPair,
  openSealedFileKey,
  fromBase64url,
  fromBase64,
} from './keystore';

export {
  subscribeToLockState,
  isUnlocked,
  clearSession,
  setSessionKeyring,
  getSessionKeyring,
  getSessionKeyPair,
  getSessionKeyPairForVersion,
  getActiveKeyVersion,
  getSessionWrappingKey,
  setSessionWrappingKey,
  type SessionKeyPair,
} from './session';

export {
  createKeyring,
  keyringFromKeyPair,
  activeEntry,
  entryForVersion,
  rotateKeyring,
  serializeKeyring,
  deserializeKeyring,
  wipeKeyring,
  type Keyring,
  type KeyringEntry,
  type SerializedKeyring,
} from './keyring';

export {
  getLocalKeystoreInfo,
  hasLocalKeyring,
  storeUnderPasskey,
  storeUnderPassphrase,
  storeOnDevice,
  rewrapExisting,
  unlockWithPasskey,
  unlockWithPassphrase,
  unlockOnDevice,
  clearLocalKeyring,
  ARGON2_DEFAULTS,
  type WrapMethod,
  type LocalKeystoreInfo,
} from './keystoreLocal';

export {
  buildKeyFile,
  openKeyFile,
  type ArchivedKey,
  type RecoveredKey,
} from './keyFile';

export {
  exportRecoveryKit,
  importRecoveryKit,
  normalizeRecoveryKit,
  looksLikeRecoveryKit,
} from './recoveryKit';

export {
  createPairingSession,
  acceptPairingResponse,
  closePairingSession,
  parsePairingOffer,
  respondToPairingOffer,
  parsePairingResponse,
  encodePairingPayload,
  confirmationCode,
  type PairingOffer,
  type PairingResponse,
  type PairingSession,
} from './pairing';

export {
  exportKeyQr,
  openKeyQr,
  generateQrPin,
  expireQrPayload,
  MOBILE_QR_ITERATIONS,
  type MobileKeyQr,
  type MobileKeyQrEnvelope,
} from './mobileKeyQr';

export {
  isPasskeySupported,
  registerPasskey,
  getPasskeyPrf,
  type PasskeyParams,
} from './prf';

export {
  fingerprintFor,
  checkKey,
  pinKey,
  listPins,
  forgetPin,
  clearPins,
  type PinnedKey,
  type PinCheck,
} from './pinning';
export {
  generateLinkSeed,
  linkKeyPairFromSeed,
  linkPublicKey,
  openLinkFileKey,
  linkFragment,
  seedFromFragment,
  LINK_SEED_BYTES,
  LINK_FRAGMENT_PARAM,
} from './linkKey';

export {
  AGENT_KEY_FILE_TYPE,
  generateAgentKeyPair,
  agentKeyFileJson,
  isAgentPublicKey,
  type AgentKeyPair,
  type AgentKeyFile,
} from './agentKey';

export {
  createTvPairing,
  openTvPairingReply,
  closeTvPairing,
  TvPairingError,
  type TvOffer,
  type TvPairingAttempt,
  type TvPairingPackage,
} from './tvPairing';

export { randomSecretKey, sealSecretBox, openSecretBox } from './secretBox';
