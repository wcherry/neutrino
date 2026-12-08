'use client';

import { useMemo } from 'react';
import { useQuery } from '@tanstack/react-query';
import { useUser } from '@neutrino/auth';
import { permissionsApi } from '@neutrino/api-drive';
import type { ListPerson } from '@neutrino/api-lists';

export interface ListPersonOption {
  userId: string;
  name: string;
  email?: string;
}

/**
 * Who an item can be assigned to from a picker: the signed-in user and everyone the
 * list is shared with. Anyone else can still be typed in by name (`{ name }`), which
 * is how a list covers people who are not on Neutrino.
 *
 * A failure to list the shares (a viewer may not be allowed to) leaves just the
 * user, which still works.
 */
export function useListPeople(listId: string | null): ListPersonOption[] {
  const me = useUser();
  const { data } = useQuery({
    queryKey: ['permissions', 'file', listId],
    queryFn: () => permissionsApi.listPermissions('file', listId!),
    enabled: !!listId,
    staleTime: 60_000,
    retry: false,
  });

  return useMemo(() => {
    const byId = new Map<string, ListPersonOption>();
    if (me) byId.set(me.id, { userId: me.id, name: me.name || me.email, email: me.email });
    for (const p of data?.permissions ?? []) {
      if (!byId.has(p.userId)) byId.set(p.userId, { userId: p.userId, name: p.userName || p.userEmail, email: p.userEmail });
    }
    return [...byId.values()].sort((a, b) => a.name.localeCompare(b.name));
  }, [me, data]);
}

/** A person as stored, with a user's current name filled in from the people we know. */
export function resolvePerson(person: ListPerson | undefined, people: ListPersonOption[]): string {
  if (!person) return '';
  if ('userId' in person) {
    return people.find((p) => p.userId === person.userId)?.name ?? person.name ?? 'Someone';
  }
  return person.name;
}
