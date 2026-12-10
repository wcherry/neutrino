/** The connection string an agent pastes instead of a token, an API address and a key file. */
import { describe, it, expect } from 'vitest';
import {
  CONNECTION_PREFIX,
  agentConnectionString,
  connectionFolders,
  parseAgentConnection,
} from '@/app/(apps)/settings/agentConnection';

const made = {
  token: 'ntp_abc_def',
  accessToken: {
    id: 't1',
    name: 'Jeeves',
    tokenPrefix: 'ntp_abc',
    keySubject: 'pat:t1',
    agentPublicKey: 'P'.repeat(43),
    scopes: [
      { permission: 'calendar:read', resources: '*' },
      { permission: 'drive:read', resources: ['f1'] },
      { permission: 'drive:write', resources: ['f1', 'f2'] },
    ],
    createdAt: '2026-12-01T00:00:00Z',
    expiresAt: null,
    expired: false,
    lastUsedAt: null,
    lastUsedIp: null,
  },
} as const;

describe('agent connection string', () => {
  it('round-trips, with the key only when this browser made it', () => {
    const withKey = agentConnectionString(
      made as never,
      'https://n.example/api/v1',
      { publicKey: 'P'.repeat(43), secretKey: 'S'.repeat(43) },
    );
    expect(withKey.startsWith(CONNECTION_PREFIX)).toBe(true);
    expect(withKey).toMatch(/^ntpc1_[A-Za-z0-9_-]+$/);
    expect(parseAgentConnection(withKey)).toEqual({
      v: 1,
      api: 'https://n.example/api/v1',
      token: 'ntp_abc_def',
      keySubject: 'pat:t1',
      publicKey: 'P'.repeat(43),
      secretKey: 'S'.repeat(43),
      folders: [
        { id: 'f1', permissions: ['drive:read', 'drive:write'] },
        { id: 'f2', permissions: ['drive:write'] },
      ],
    });
    const noKey = parseAgentConnection(agentConnectionString(made as never, 'https://n.example/api/v1', null));
    expect(noKey?.secretKey).toBeUndefined();
    expect(noKey?.token).toBe('ntp_abc_def');
  });

  it('keeps non-ASCII API addresses intact and rejects anything else', () => {
    const s = agentConnectionString(made as never, 'https://nöutrino.example/api/v1', null);
    expect(parseAgentConnection(s)?.api).toBe('https://nöutrino.example/api/v1');
    expect(parseAgentConnection('ntp_abc_def')).toBeNull();
    expect(parseAgentConnection('ntpc1_!!!')).toBeNull();
  });

  it('lists only folders a Drive scope names', () => {
    expect(connectionFolders([{ permission: 'tasks:write', resources: ['l1'] }])).toEqual([]);
  });
});
