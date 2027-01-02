/** Settings → Access tokens (#361): what the form's choices become on the wire. */
import { describe, it, expect } from 'vitest';
import {
  NO_ACCESS,
  choicesProblem,
  describeScopes,
  needsAgentKey,
  scopesFor,
} from '@/app/(apps)/settings/accessTokenScopes';

describe('scopesFor', () => {
  it('sends read with write, since write never implies read on the server', () => {
    expect(scopesFor({ ...NO_ACCESS, calendar: 'write', calendars: ['c1'] })).toEqual([
      { permission: 'calendar:read', resources: ['c1'] },
      { permission: 'calendar:write', resources: ['c1'] },
    ]);
  });

  it('grants Drive only on the picked folders', () => {
    expect(scopesFor({ ...NO_ACCESS, drive: 'read', folders: ['f1'] })).toEqual([
      { permission: 'drive:read', resources: ['f1'] },
    ]);
    expect(scopesFor({ ...NO_ACCESS, drive: 'list', folders: ['f1'] })).toEqual([
      { permission: 'drive:list', resources: ['f1'] },
    ]);
  });

  it('needs an agent key only to open or write files', () => {
    expect(needsAgentKey({ ...NO_ACCESS, drive: 'list' })).toBe(false);
    expect(needsAgentKey({ ...NO_ACCESS, drive: 'read' })).toBe(true);
    expect(needsAgentKey({ ...NO_ACCESS, drive: 'write' })).toBe(true);
  });
});

describe('choicesProblem', () => {
  it('refuses a token with no access, or with an area and nothing picked in it', () => {
    expect(choicesProblem(NO_ACCESS)).toMatch(/access to something/);
    expect(choicesProblem({ ...NO_ACCESS, tasks: 'read', lists: [] })).toMatch(/list/);
    expect(choicesProblem({ ...NO_ACCESS, drive: 'read' })).toMatch(/folder/);
    expect(choicesProblem({ ...NO_ACCESS, tasks: 'read' })).toBeNull();
  });
});

describe('describeScopes', () => {
  it('reads as one line per token', () => {
    expect(
      describeScopes([
        { permission: 'calendar:read', resources: '*' },
        { permission: 'calendar:write', resources: '*' },
        { permission: 'tasks:read', resources: ['l1'] },
        { permission: 'drive:read', resources: ['f1', 'f2'] },
      ]),
    ).toBe('Calendar: read & write (all calendars) · Tasks: read (1 list) · Drive: read (2 folders)');
    expect(
      describeScopes([
        { permission: 'tasks:read', resources: '*' },
        { permission: 'tasks:write', resources: '*' },
        { permission: 'tasks:delete', resources: '*' },
      ]),
    ).toBe('Tasks: read, write & delete (all lists)');
    expect(describeScopes([{ permission: 'drive:list', resources: ['f1'] }])).toBe(
      'Drive: names only (1 folder)',
    );
  });
});
