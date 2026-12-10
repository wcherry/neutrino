/**
 * An access token's **connection string** (#361 follow-up): everything an agent needs to start, as
 * one line to paste, instead of the token, the API address and the agent key file separately.
 *
 * ```
 * ntpc1_<base64url, no padding, of the UTF-8 JSON below>
 *
 * { "v": 1,
 *   "api": "https://neutrino.example.com/api/v1",
 *   "token": "ntp_…",
 *   "keySubject": "pat:…",                       // only with an agent key made in this browser
 *   "publicKey": "<base64url>", "secretKey": "<base64url>",
 *   "folders": [{ "id": "…", "permissions": ["drive:write"] }] }   // the token's Drive scopes
 * ```
 *
 * It carries the agent's secret key, so it is shown once, with the token, and never stored. An
 * agent that understands it reads the prefix, decodes the JSON and ignores fields it doesn't know.
 * `folders` lists every folder a Drive scope names, with the permissions granted on it, so an
 * agent writing reports knows where it may write without asking for a folder id.
 */
import type { AccessTokenScope, CreatedAccessToken } from '@neutrino/auth';
import type { AgentKeyPair } from '@neutrino/e2e-crypto';

export const CONNECTION_PREFIX = 'ntpc1_';

export interface AgentConnection {
  v: 1;
  api: string;
  token: string;
  keySubject?: string;
  publicKey?: string;
  secretKey?: string;
  folders: { id: string; permissions: string[] }[];
}

/** The Drive folders the scopes name, each with the permissions granted on it. */
export function connectionFolders(scopes: AccessTokenScope[]): AgentConnection['folders'] {
  const byId = new Map<string, string[]>();
  for (const scope of scopes) {
    if (!scope.permission.startsWith('drive:') || scope.resources === '*') continue;
    for (const id of scope.resources) {
      const permissions = byId.get(id) ?? [];
      if (!permissions.includes(scope.permission)) permissions.push(scope.permission);
      byId.set(id, permissions);
    }
  }
  return [...byId].map(([id, permissions]) => ({ id, permissions }));
}

function base64url(text: string): string {
  let binary = '';
  for (const byte of new TextEncoder().encode(text)) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/** The connection string for a token just made; `key` when this browser made the agent key. */
export function agentConnectionString(
  made: CreatedAccessToken,
  apiBase: string,
  key: AgentKeyPair | null,
): string {
  const connection: AgentConnection = {
    v: 1,
    api: apiBase,
    token: made.token,
    ...(key
      ? { keySubject: made.accessToken.keySubject, publicKey: key.publicKey, secretKey: key.secretKey }
      : {}),
    folders: connectionFolders(made.accessToken.scopes),
  };
  return CONNECTION_PREFIX + base64url(JSON.stringify(connection));
}

/** Reads a connection string back (for tests and agents written in TypeScript). */
export function parseAgentConnection(text: string): AgentConnection | null {
  const trimmed = text.trim();
  if (!trimmed.startsWith(CONNECTION_PREFIX)) return null;
  try {
    const b64 = trimmed.slice(CONNECTION_PREFIX.length).replace(/-/g, '+').replace(/_/g, '/');
    const binary = atob(b64);
    const bytes = Uint8Array.from(binary, (c) => c.charCodeAt(0));
    const parsed = JSON.parse(new TextDecoder().decode(bytes)) as AgentConnection;
    return parsed.v === 1 && typeof parsed.token === 'string' ? parsed : null;
  } catch {
    return null;
  }
}
