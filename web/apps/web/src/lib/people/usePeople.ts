'use client';

import { useCallback, useEffect, useMemo, useState, useSyncExternalStore } from 'react';
import { useQuery } from '@tanstack/react-query';
import { photosApi, type PhotoResponse } from '@neutrino/api-photos';
import { loadKeyPair, subscribeToLockState } from '@neutrino/e2e-crypto';
import type { PeopleDocument } from './document';
import { FaceFinder } from './faceFinder';
import { pictureReader, scanLibrary, type ScanProgress } from './scan';
import { peopleStore, type PeopleState } from './store';
import { viewPeople, type PersonView } from './view';

/** What the whole-library listing is cached under. Invalidate it when a photo comes or goes. */
export const LIBRARY_KEY = ['photo-library'];

const NO_PHOTOS: PhotoResponse[] = [];
const LOADING: PeopleState = { status: 'loading' };
const never = () => () => {};

export interface Scan {
  state: 'off' | 'looking' | 'paused' | 'done' | 'elsewhere' | 'failed';
  progress?: ScanProgress;
  /** Photos that could not be opened to look at. They are tried again next time. */
  unopened?: number;
  pause(paused: boolean): void;
}

export interface People {
  status: PeopleState['status'];
  message?: string;
  doc?: PeopleDocument;
  /** Every picture there is, once they have been listed. */
  library: PhotoResponse[];
  /** Everybody, passers-by too. */
  everybody: PersonView[];
  scan: Scan;
  edit(change: (doc: PeopleDocument, now: number) => PeopleDocument): void;
}

/** The people in the user's photos, and the search for more of them while `find` is on. */
export function usePeople(userId: string | undefined, find: boolean): People {
  const store = userId ? peopleStore(userId) : undefined;
  const state = useSyncExternalStore(store?.subscribe ?? never, store?.get ?? (() => LOADING), () => LOADING);

  useEffect(() => {
    if (!store) return;
    const load = () => { if (loadKeyPair(store.userId)) void store.load(); };
    load();
    const off = subscribeToLockState(load);
    const onHidden = () => { if (document.visibilityState === 'hidden') void store.save(); };
    document.addEventListener('visibilitychange', onHidden);
    return () => {
      off();
      document.removeEventListener('visibilitychange', onHidden);
      void store.save();
    };
  }, [store]);

  const doc = state.status === 'ready' ? state.doc : undefined;
  const looking = find && !!doc && FaceFinder.supported();
  const libraryQuery = useQuery({
    queryKey: LIBRARY_KEY,
    queryFn: () => photosApi.listWholeLibrary(),
    enabled: looking || (!!doc && Object.keys(doc.photos).length > 0),
    staleTime: 5 * 60_000,
  });
  const library = libraryQuery.data ?? NO_PHOTOS;
  const everybody = useMemo(() => (doc ? viewPeople(doc, library) : []), [doc, library]);

  const [paused, pause] = useState(false);
  const [scan, setScan] = useState<Omit<Scan, 'pause'>>({ state: 'off' });
  const listed = libraryQuery.isSuccess;
  useEffect(() => {
    if (!store || !looking || !listed) return setScan({ state: 'off' });
    if (paused) return setScan((s) => ({ ...s, state: 'paused' }));
    const stop = new AbortController();
    const finder = new FaceFinder();
    const say = (s: Omit<Scan, 'pause'>) => { if (!stop.signal.aborted) setScan(s); };
    // One tab at a time, or both would do the same work.
    void navigator.locks.request('neutrino-faces', { ifAvailable: true }, async (lock) => {
      if (stop.signal.aborted) return;
      if (!lock) return say({ state: 'elsewhere' });
      try {
        const unopened = await scanLibrary(store, library, finder, pictureReader(store.userId), stop.signal, (progress) =>
          say({ state: 'looking', progress }));
        say({ state: 'done', unopened });
      } catch {
        say({ state: 'failed' });
      } finally {
        finder.close();
      }
    });
    return () => {
      stop.abort();
      finder.close();
    };
  }, [store, looking, listed, library, paused]);

  const edit = useCallback<People['edit']>((change) => store?.update((d) => change(d, Date.now())), [store]);
  return {
    status: state.status,
    message: state.status === 'failed' ? state.message : undefined,
    doc,
    library,
    everybody,
    scan: { ...scan, pause },
    edit,
  };
}
