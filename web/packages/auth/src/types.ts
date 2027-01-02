// ---------------------------------------------------------------------------
// Auth types
// ---------------------------------------------------------------------------

export interface RegisterRequest {
  email: string;
  name: string;
  password: string;
  /** A validated invite token from `/register?invite=…`; needed when public sign-up is closed. */
  inviteToken?: string;
  /** A Cloudflare Turnstile token, when the server publishes a site key. */
  turnstileToken?: string;
}

/** `GET /api/v1/auth/signup-policy`: whether anyone may sign up without an invite. */
export interface SignupPolicy {
  publicSignup: boolean;
  /** Cloudflare Turnstile site key; present when the server checks a CAPTCHA at sign-up. */
  turnstileSiteKey?: string;
}

export interface LoginRequest {
  email: string;
  password: string;
  /** The code from the authenticator app, once the server has asked for it. */
  totpCode?: string;
}

/**
 * Set a new password by proving knowledge of the current one.
 *
 * Deliberately not an authenticated call: sign-in refuses an expired password
 * with `PASSWORD_EXPIRED` and issues no tokens, so this is the only way out of
 * that state. The proof is the same one sign-in takes.
 */
export interface ChangePasswordRequest {
  email: string;
  currentPassword: string;
  newPassword: string;
  /** Required when the account has two-factor enabled, exactly as at sign-in. */
  totpCode?: string;
}

/** A password reset link the reset page is about to use. */
export interface PasswordResetCheck {
  /** The account's address, for the password manager. */
  email: string;
  /** The account has two-factor on, so the reset needs a code. */
  requiresTwoFactor: boolean;
}

/** Where the signed-in account's email address stands. */
export interface EmailVerificationStatus {
  email: string;
  verified: boolean;
  verifiedAt: string | null;
  /**
   * How strictly this server verifies: `off` asks nothing, `soft` only nags,
   * `enforce` also holds back sharing and password reset and, after a grace
   * period, sign-in.
   */
  mode: 'off' | 'soft' | 'enforce';
  /** When sign-in will be refused if the address is still unverified. */
  blockAt: string | null;
}

export interface ResetPasswordRequest {
  /** The token from the emailed link. */
  token: string;
  newPassword: string;
  /** Required when the account has two-factor enabled. */
  totpCode?: string;
}

export interface AuthTokens {
  accessToken: string;
  /** Absent when the server put it in a cookie, which it does for the web app. */
  refreshToken?: string;
  tokenType: string;
  expiresIn: number;
}

export interface RefreshRequest {
  refreshToken: string;
}

export interface UserProfile {
  id: string;
  email: string;
  name: string;
  createdAt: string;
  role?: string;
  /** Derived from the `role` field returned by /me. */
  isAdmin?: boolean;
}

export interface SocialLinks {
  [platform: string]: string;
}

export interface EmailPreferences {
  marketing: boolean;
  general: boolean;
  updates: boolean;
  critical: boolean;
}

/** Full profile details returned for the authenticated user's own profile. */
export interface UserProfileDetails {
  userId: string;
  theme: string | null;
  bio: string | null;
  avatar: string | null;
  profileImage: string | null;
  website: string | null;
  socialLinks: SocialLinks;
  language: string | null;
  timezone: string | null;
  country: string | null;
  emailPreferences: EmailPreferences;
}

/** Subset of profile data visible to any authenticated user. */
export interface PublicProfile {
  userId: string;
  name: string;
  bio: string | null;
  avatar: string | null;
  profileImage: string | null;
  website: string | null;
  socialLinks: SocialLinks;
  language: string | null;
  country: string | null;
}

export interface UpdateProfileRequest {
  /**
   * Display name. Stored on the user record rather than the profile record, so
   * it is not echoed back in `UserProfileDetails` — re-read it with
   * `useAuth().refresh()` after a save.
   */
  name?: string;
  theme?: string | null;
  bio?: string | null;
  avatar?: string | null;
  profileImage?: string | null;
  website?: string | null;
  socialLinks?: SocialLinks;
  language?: string | null;
  timezone?: string | null;
  country?: string | null;
  emailPreferences?: EmailPreferences;
}

// ---------------------------------------------------------------------------
// E2EE key types
// ---------------------------------------------------------------------------

export interface PublicKeyResponse {
  userId: string;
  /** Base64url-encoded Curve25519 public key. */
  publicKey: string;
  /** Which entry of the user's keyring this is. */
  version: number;
}

export interface SetPublicKeyRequest {
  /** Base64url-encoded Curve25519 public key. */
  publicKey: string;
}

/** One published version of a user's identity key. */
export interface PublicKeyVersion {
  version: number;
  publicKey: string;
  createdAt: string;
  /** Null for the active version. */
  retiredAt: string | null;
}

/**
 * A user's whole published keyring.
 *
 * Public halves only. Needed to seal to someone's *current* key while still
 * being able to recognise the ones they have rotated away from.
 */
export interface PublicKeyRingResponse {
  userId: string;
  /** Oldest first. */
  keys: PublicKeyVersion[];
  /** The version new work should be sealed to. */
  activeVersion: number | null;
}

/** A password a calendar or reminders app signs in to CalDAV with (`/dav`). */
export interface AppPassword {
  id: string;
  name: string;
  createdAt: string;
  /** When a device last used it, to the minute; `null` until first use. */
  lastUsedAt: string | null;
}

export interface CreatedAppPassword {
  appPassword: AppPassword;
  /** In the clear. Returned once, by the create call; it can't be read again. */
  password: string;
}

// ── Personal access tokens (#361) ─────────────────────────────────────────────

/** What a token may do. `notes:*` are accepted by the server as aliases of `drive:*`. */
/** The two that delete are only for connected apps: an access token's `write` deletes too. */
export type AccessTokenPermission =
  | 'calendar:read'
  | 'calendar:write'
  | 'calendar:delete'
  | 'tasks:read'
  | 'tasks:write'
  | 'tasks:delete'
  | 'drive:list'
  | 'drive:read'
  | 'drive:write';

/** One grant: a permission over everything (`'*'`, not allowed for Drive) or the listed ids. */
export interface AccessTokenScope {
  permission: AccessTokenPermission;
  /** Calendar, task list or folder ids, or `'*'` for all of the owner's calendars or lists. */
  resources: '*' | string[];
}

/** A personal access token an agent or script calls the API with (`Authorization: Bearer ntp_…`). */
export interface AccessToken {
  id: string;
  name: string;
  /** The token's first characters, to tell tokens apart. */
  tokenPrefix: string;
  scopes: AccessTokenScope[];
  /** The agent's X25519 public key (base64url) its Drive files are sealed to, if it has one. */
  agentPublicKey: string | null;
  /** `pat:{id}`: the recipient id file keys for the agent are filed under. */
  keySubject: string;
  createdAt: string;
  expiresAt: string | null;
  expired: boolean;
  lastUsedAt: string | null;
  lastUsedIp: string | null;
}

export interface CreateAccessTokenRequest {
  name: string;
  scopes: AccessTokenScope[];
  /** 1–3650, or null for a token that never expires. */
  expiresInDays: number | null;
  /** Required when any scope is `drive:read` or `drive:write`. */
  agentPublicKey?: string | null;
}

export interface CreatedAccessToken {
  accessToken: AccessToken;
  /** In the clear. Returned once, by the create call; it can't be read again. */
  token: string;
}

/** One request a token made. */
export interface AccessTokenEvent {
  id: string;
  /** `GET /api/v1/calendar/events`, or `DAV PROPFIND` for CalDAV. */
  action: string;
  resourceType: string | null;
  resourceId: string | null;
  status: number;
  ip: string | null;
  createdAt: string;
}

export interface AccessTokenActivity {
  events: AccessTokenEvent[];
  /** Pass as `before` for the next, older page; null at the end. */
  nextBefore: string | null;
}

// ── Connected apps ───────────────────────────────────────────────────────────

/** Who an app that sent the browser to `/connect` is, worked out from where it will be sent back. */
export interface ConnectionRequest {
  appName: string;
  /** What to send back as `iss` with a refusal. */
  issuer: string;
}

/** What the app put in the address, and what the account holder ticked. */
export interface ApproveConnectionRequest {
  clientId: string;
  redirectUri: string;
  codeChallenge: string;
  codeChallengeMethod: string;
  state?: string;
  resource?: string;
  scopes: AccessTokenScope[];
}

/** An app such as Claude, connected at `/mcp`. */
export interface Connection {
  id: string;
  appName: string;
  scopes: AccessTokenScope[];
  createdAt: string;
  lastUsedAt: string | null;
  lastUsedIp: string | null;
}
