'use client';

import { useEffect, useRef, useState, useCallback } from 'react';
import type { MutableRefObject } from 'react';
import {
  readVarint,
  encodeMessage,
  colorFromName,
  HEARTBEAT_INTERVAL_MS,
  STALE_TIMEOUT_MS,
  STALE_CHECK_INTERVAL_MS,
  MESSAGE_SAVED,
  readSaved,
} from '@neutrino/collab-core';
import type { ContentVersionGuard } from './useContentVersionGuard';
import { useLiveSaves } from './useLiveSaves';

export interface SlideRemoteUser {
  clientId: string;
  name: string;
  color: string;
  slideIndex: number | null;
}

interface AwarenessPayload {
  clientId: string;
  user: { name: string; color: string };
  cursor: { slideIndex: number } | null;
  disconnecting?: boolean;
  joinedAt?: number;
}

interface PresentationUpdatePayload {
  clientId: string;
  presentation: unknown;
}

export function useSlidePresence({
  slideId,
  userName,
  authToken,
  enabled,
  selectedSlideIndex,
  onRemotePresentationRef,
  versionGuard,
}: {
  slideId: string;
  userName: string;
  authToken: string | null;
  enabled: boolean;
  selectedSlideIndex?: number;
  onRemotePresentationRef?: MutableRefObject<((presentation: unknown) => void) | null>;
  /** Learns which newer versions of the file are the others' saves. */
  versionGuard?: ContentVersionGuard;
}): { remoteUsers: SlideRemoteUser[]; broadcastPresentation: (presentation: unknown) => void } {
  const [remoteUsers, setRemoteUsers] = useState<SlideRemoteUser[]>([]);
  const wsRef = useRef<WebSocket | null>(null);
  const clientIdRef = useRef<string>(
    Math.random().toString(36).slice(2) + Date.now().toString(36)
  );
  const localJoinedAtRef = useRef<number>(Date.now());
  const lastSeenRef = useRef<Map<string, number>>(new Map());
  const myColor = colorFromName(userName);
  const selectedSlideIndexRef = useRef<number | null>(selectedSlideIndex ?? null);
  useEffect(() => { selectedSlideIndexRef.current = selectedSlideIndex ?? null; }, [selectedSlideIndex]);

  const sendAwareness = useCallback(
    (disconnecting = false) => {
      const ws = wsRef.current;
      if (!ws || ws.readyState !== WebSocket.OPEN) return;
      const payload: AwarenessPayload = {
        clientId: clientIdRef.current,
        user: { name: userName, color: myColor },
        cursor: selectedSlideIndexRef.current != null ? { slideIndex: selectedSlideIndexRef.current } : null,
        joinedAt: localJoinedAtRef.current,
        ...(disconnecting ? { disconnecting: true } : {}),
      };
      const payloadBytes = new TextEncoder().encode(JSON.stringify(payload));
      ws.send(encodeMessage(1, payloadBytes));
    },
    [userName, myColor]
  );

  // Content sync is suppressed while nobody else is in the room. The socket
  // carries no persistence — the server relays presentation updates and stores
  // nothing — so an edit made alone only has to reach a peer that turns up
  // later, and the whole presentation is sent each time anyway. Holding the
  // latest one back and sending it on arrival is therefore lossless.
  // Awareness keeps running: it is how we learn a peer arrived.
  const hasPeersRef = useRef(false);
  useLiveSaves(versionGuard, wsRef, hasPeersRef);
  const pendingPresentationRef = useRef<unknown>(null);

  const sendPresentation = useCallback((presentation: unknown) => {
    const ws = wsRef.current;
    if (!ws || ws.readyState !== WebSocket.OPEN) return;
    const payload: PresentationUpdatePayload = {
      clientId: clientIdRef.current,
      presentation,
    };
    const payloadBytes = new TextEncoder().encode(JSON.stringify(payload));
    ws.send(encodeMessage(2, payloadBytes));
  }, []);

  const broadcastPresentation = useCallback((presentation: unknown) => {
    if (!hasPeersRef.current) {
      pendingPresentationRef.current = presentation;
      return;
    }
    sendPresentation(presentation);
  }, [sendPresentation]);

  const sendAwarenessRef = useRef(sendAwareness);
  useEffect(() => { sendAwarenessRef.current = sendAwareness; }, [sendAwareness]);

  useEffect(() => {
    if (!enabled || !slideId || !authToken) return;

    const wsUrl = `${window.location.protocol === 'https:' ? 'wss' : 'ws'}://${window.location.host}/api/v1/slides/${slideId}/ws?token=${encodeURIComponent(authToken)}`;
    const ws = new WebSocket(wsUrl);
    ws.binaryType = 'arraybuffer';
    wsRef.current = ws;

    ws.onopen = () => {
      sendAwareness();
    };

    ws.onclose = () => {
      setRemoteUsers([]);
      lastSeenRef.current.clear();
    };

    ws.onerror = () => {
      // connection will also fire onclose; clearing state there is sufficient
    };

    ws.onmessage = (event: MessageEvent) => {
      if (!(event.data instanceof ArrayBuffer)) return;
      const data = new Uint8Array(event.data);
      if (data.length === 0) return;

      const [msgType, offset] = readVarint(data, 0);
      const payload = data.slice(offset);

      if (msgType === 1) {
        try {
          const parsed = JSON.parse(new TextDecoder().decode(payload)) as AwarenessPayload;
          if (parsed.clientId === clientIdRef.current) return;

          if (parsed.disconnecting) {
            lastSeenRef.current.delete(parsed.clientId);
            setRemoteUsers(prev => prev.filter(u => u.clientId !== parsed.clientId));
            return;
          }

          const isNewPeer = !lastSeenRef.current.has(parsed.clientId);
          lastSeenRef.current.set(parsed.clientId, Date.now());
          setRemoteUsers(prev => {
            const filtered = prev.filter(u => u.clientId !== parsed.clientId);
            return [...filtered, {
              clientId: parsed.clientId,
              name: parsed.user.name,
              color: parsed.user.color || colorFromName(parsed.user.name),
              slideIndex: parsed.cursor?.slideIndex ?? null,
            }];
          });

          if (isNewPeer) {
            sendAwarenessRef.current();
          }
        } catch {
          // ignore malformed awareness messages
        }
        return;
      }

      if (msgType === 2) {
        try {
          const parsed = JSON.parse(new TextDecoder().decode(payload)) as PresentationUpdatePayload;
          if (parsed.clientId === clientIdRef.current) return;
          onRemotePresentationRef?.current?.(parsed.presentation);
        } catch {
          // ignore malformed presentation update messages
        }
        return;
      }

      if (msgType === MESSAGE_SAVED) {
        const { from, to } = readSaved(data, offset);
        versionGuard?.peerSaved(to, from);
      }
    };

    return () => {
      if (ws.readyState === WebSocket.OPEN) {
        const leavePayload: AwarenessPayload = {
          clientId: clientIdRef.current,
          user: { name: userName, color: colorFromName(userName) },
          cursor: selectedSlideIndexRef.current != null ? { slideIndex: selectedSlideIndexRef.current } : null,
          disconnecting: true,
        };
        const bytes = new TextEncoder().encode(JSON.stringify(leavePayload));
        ws.send(encodeMessage(1, bytes));
      }
      ws.close();
      wsRef.current = null;
      setRemoteUsers([]);
      lastSeenRef.current.clear();
    };
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [enabled, slideId, authToken]);

  // Heartbeat: re-announce presence every 10s so late joiners see us
  useEffect(() => {
    if (!enabled || !authToken) return;
    const id = setInterval(() => sendAwarenessRef.current(), HEARTBEAT_INTERVAL_MS);
    return () => clearInterval(id);
  }, [enabled, authToken]);

  // Broadcast when selected slide changes so peers see cursor movement immediately
  useEffect(() => {
    if (!enabled || !authToken) return;
    sendAwarenessRef.current();
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedSlideIndex]);

  // Track whether anyone else is here, and hand over the presentation as it
  // stands the moment someone joins.
  useEffect(() => {
    const hadPeers = hasPeersRef.current;
    hasPeersRef.current = remoteUsers.length > 0;
    if (!hadPeers && hasPeersRef.current && pendingPresentationRef.current !== null) {
      sendPresentation(pendingPresentationRef.current);
      pendingPresentationRef.current = null;
    }
  }, [remoteUsers, sendPresentation]);

  // Stale cleanup: remove peers not heard from in 30s
  useEffect(() => {
    if (!enabled) return;
    const id = setInterval(() => {
      const now = Date.now();
      setRemoteUsers(prev => {
        const next = prev.filter(u => {
          const seen = lastSeenRef.current.get(u.clientId) ?? 0;
          if (now - seen >= STALE_TIMEOUT_MS) {
            lastSeenRef.current.delete(u.clientId);
            return false;
          }
          return true;
        });
        return next.length === prev.length ? prev : next;
      });
    }, STALE_CHECK_INTERVAL_MS);
    return () => clearInterval(id);
  }, [enabled]);

  // Announce departure on tab close
  useEffect(() => {
    const handleBeforeUnload = () => sendAwarenessRef.current(true);
    window.addEventListener('beforeunload', handleBeforeUnload);
    return () => window.removeEventListener('beforeunload', handleBeforeUnload);
  }, []);

  return { remoteUsers, broadcastPresentation };
}
