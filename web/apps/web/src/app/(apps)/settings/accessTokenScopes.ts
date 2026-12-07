/**
 * What Settings → Access tokens offers, as the scopes the server takes (#361).
 *
 * The form asks one question per area: how much access, and to which calendars, lists or folders.
 * Write never implies read on the server, so "read & write" sends both. Drive can't be granted
 * over everything: a token reaches only the folders picked, and everything below them.
 */
import type { AccessTokenPermission, AccessTokenScope } from '@neutrino/auth';

export type CalendarAccess = 'none' | 'read' | 'write';
export type DriveAccess = 'none' | 'list' | 'read' | 'write';

/** `'*'` for every calendar or list, or the picked ids. */
export type Reach = '*' | string[];

export interface TokenChoices {
  calendar: CalendarAccess;
  calendars: Reach;
  tasks: CalendarAccess;
  lists: Reach;
  drive: DriveAccess;
  folders: string[];
}

export const NO_ACCESS: TokenChoices = {
  calendar: 'none',
  calendars: '*',
  tasks: 'none',
  lists: '*',
  drive: 'none',
  folders: [],
};

const grant = (permission: AccessTokenPermission, resources: Reach): AccessTokenScope => ({
  permission,
  resources,
});

export function scopesFor(c: TokenChoices): AccessTokenScope[] {
  const scopes: AccessTokenScope[] = [];
  if (c.calendar !== 'none') {
    scopes.push(grant('calendar:read', c.calendars));
    if (c.calendar === 'write') scopes.push(grant('calendar:write', c.calendars));
  }
  if (c.tasks !== 'none') {
    scopes.push(grant('tasks:read', c.lists));
    if (c.tasks === 'write') scopes.push(grant('tasks:write', c.lists));
  }
  if (c.drive === 'list') scopes.push(grant('drive:list', c.folders));
  if (c.drive === 'read' || c.drive === 'write') scopes.push(grant('drive:read', c.folders));
  if (c.drive === 'write') scopes.push(grant('drive:write', c.folders));
  return scopes;
}

/** Why the choices can't be made into a token yet, or null when they can. */
export function choicesProblem(c: TokenChoices): string | null {
  if (c.calendar === 'none' && c.tasks === 'none' && c.drive === 'none') {
    return 'Give the token access to something.';
  }
  if (c.calendar !== 'none' && c.calendars !== '*' && c.calendars.length === 0) {
    return 'Pick at least one calendar.';
  }
  if (c.tasks !== 'none' && c.lists !== '*' && c.lists.length === 0) {
    return 'Pick at least one list.';
  }
  if (c.drive !== 'none' && c.folders.length === 0) return 'Pick at least one folder.';
  return null;
}

/** Whether the token needs an agent key: it opens or writes end-to-end encrypted files. */
export const needsAgentKey = (c: TokenChoices) => c.drive === 'read' || c.drive === 'write';

const count = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

/** One line per token in the list: "Calendar: read & write (2 calendars) · Drive: read (1 folder)". */
export function describeScopes(scopes: AccessTokenScope[]): string {
  const has = (p: AccessTokenPermission) => scopes.find((s) => s.permission === p);
  const reach = (s: AccessTokenScope | undefined, all: string, one: string, many: string) =>
    !s ? '' : s.resources === '*' ? all : count(s.resources.length, one, many);

  const parts: string[] = [];
  const area = (
    label: string,
    read: AccessTokenScope | undefined,
    write: AccessTokenScope | undefined,
    all: string,
    one: string,
    many: string,
  ) => {
    if (!read && !write) return;
    const level = read && write ? 'read & write' : read ? 'read' : 'write';
    parts.push(`${label}: ${level} (${reach(read ?? write, all, one, many)})`);
  };
  area('Calendar', has('calendar:read'), has('calendar:write'), 'all calendars', 'calendar', 'calendars');
  area('Tasks', has('tasks:read'), has('tasks:write'), 'all lists', 'list', 'lists');

  const driveRead = has('drive:read');
  const driveWrite = has('drive:write');
  const driveList = has('drive:list');
  if (driveRead || driveWrite) {
    area('Drive', driveRead, driveWrite, 'all folders', 'folder', 'folders');
  } else if (driveList) {
    parts.push(`Drive: names only (${reach(driveList, 'all folders', 'folder', 'folders')})`);
  }
  return parts.join(' · ');
}
