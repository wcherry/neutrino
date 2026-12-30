'use client';

import { useCallback, useEffect } from 'react';
import type { MutableRefObject, RefObject } from 'react';
import { encodeSaved } from '@neutrino/collab-core';
import type { ContentVersionGuard } from './useContentVersionGuard';

/**
 * Connects an editor's version guard to its live session, so people editing the same file
 * recognise each other's saves. Returns a way to announce a save by hand.
 */
export function useLiveSaves(
  guard: Pick<ContentVersionGuard, 'live'> | undefined,
  wsRef: RefObject<WebSocket | null>,
  hasPeersRef: MutableRefObject<boolean>,
): (from: number, to: number) => void {
  const announce = useCallback((from: number, to: number) => {
    const ws = wsRef.current;
    // On the socket the edits went out on, so it reaches everyone after them.
    if (hasPeersRef.current && ws?.readyState === WebSocket.OPEN) ws.send(encodeSaved(from, to));
  }, [wsRef, hasPeersRef]);

  const live = guard?.live;
  useEffect(() => {
    if (!live) return;
    live.current = { hasPeers: () => hasPeersRef.current, announce };
    return () => { live.current = null; };
  }, [live, hasPeersRef, announce]);

  return announce;
}
