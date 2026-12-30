'use client';

import { useEffect, useRef, useState, useCallback } from 'react';
import * as Y from 'yjs';
import type { DiagramDocument } from '../../types';
import {
  readVarint,
  readVarBytes,
  encodeSyncStep1,
  encodeUpdate,
  encodeAwarenessMessage,
  HEARTBEAT_INTERVAL_MS,
  encodeFileVersion,
  MESSAGE_READ_ONLY,
  MESSAGE_FILE_VERSION,
  CLOSE_REPLACED,
  MESSAGE_SAVED,
  readSaved,
} from '@neutrino/collab-core';
import type { ContentVersionGuard } from '@/hooks/useContentVersionGuard';
import { useLiveSaves } from '@/hooks/useLiveSaves';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface RemoteUser {
  clientId: string;
  name: string;
  color: string;
  cursor: { x: number; y: number } | null;
}

const PRESENCE_COLORS = [
  '#1a73e8', '#e53935', '#43a047', '#fb8c00',
  '#8e24aa', '#00acc1', '#6d4c41', '#546e7a',
];

function hashColor(clientId: string): string {
  let h = 0;
  for (let i = 0; i < clientId.length; i++) {
    h = (h * 31 + clientId.charCodeAt(i)) >>> 0;
  }
  return PRESENCE_COLORS[h % PRESENCE_COLORS.length];
}

// ---------------------------------------------------------------------------
// Hook
// ---------------------------------------------------------------------------

interface UseDiagramCollabOptions {
  diagramId: string;
  userName: string;
  authToken: string | null;
  enabled: boolean;
  /** Called when a remote client broadcasts a document update. */
  onRemoteDocument?: (doc: DiagramDocument) => void;
  /**
   * The newest `contentVersion` of the file that this editor's copy holds: set when the stored
   * file is loaded into it and after each save. Unset while the content came from the room.
   */
  fileVersion?: { readonly current: number | undefined };
  /** The file was changed outside the room, so the room has closed and this copy is behind. */
  onReplaced?: () => void;
  /** Learns which newer versions of the file are the others' saves. */
  versionGuard?: ContentVersionGuard;
}

export interface DiagramCollabState {
  remoteUsers: RemoteUser[];
  isConnected: boolean;
  sendCursor: (pos: { x: number; y: number } | null) => void;
  /** Broadcast the current local diagram document to all connected peers. */
  broadcastDocument: (doc: DiagramDocument) => void;
}

export function useDiagramCollab({
  diagramId,
  userName,
  authToken,
  enabled,
  onRemoteDocument,
  fileVersion,
  onReplaced,
  versionGuard,
}: UseDiagramCollabOptions): DiagramCollabState {
  const [remoteUsers, setRemoteUsers] = useState<RemoteUser[]>([]);
  const [isConnected, setIsConnected] = useState(false);
  const wsRef = useRef<WebSocket | null>(null);
  const fileVersionRef = useRef(fileVersion);
  fileVersionRef.current = fileVersion;
  const onReplacedRef = useRef(onReplaced);
  onReplacedRef.current = onReplaced;
  const clientIdRef = useRef<string>(
    Math.random().toString(36).slice(2) + Date.now().toString(36),
  );
  const myColor = hashColor(clientIdRef.current);

  // Yjs document — stores the diagram JSON in a Y.Text field named "content"
  const ydocRef = useRef<Y.Doc>(new Y.Doc());

  // Guards against echoing remote updates back to the server
  const isApplyingRemoteRef = useRef(false);

  // Stable ref to onRemoteDocument so the WS effect doesn't need it as a dep
  const onRemoteDocumentRef = useRef(onRemoteDocument);
  useEffect(() => { onRemoteDocumentRef.current = onRemoteDocument; }, [onRemoteDocument]);

  const sendCursor = useCallback(
    (pos: { x: number; y: number } | null) => {
      const ws = wsRef.current;
      if (!ws || ws.readyState !== WebSocket.OPEN) return;
      const payload = {
        clientId: clientIdRef.current,
        user: { name: userName, color: myColor },
        cursor: pos,
      };
      const payloadBytes = new TextEncoder().encode(JSON.stringify(payload));
      const msg = encodeAwarenessMessage(payloadBytes);
      ws.send(msg);
    },
    [userName, myColor],
  );

  // Document sync is suppressed while nobody else is in the room — see
  // flushPendingDocument. Cursor awareness keeps running: it is how we learn a
  // peer arrived.
  const hasPeersRef = useRef(false);
  const announceSave = useLiveSaves(versionGuard, wsRef, hasPeersRef);
  const knownPeersRef = useRef<Set<string>>(new Set());
  const pendingDocRef = useRef<DiagramDocument | null>(null);

  // The server says this person may follow the diagram but not change it. Their edits stay out of
  // the shared Y.Text, where they would tangle with what the room sends.
  const readOnlyRef = useRef(false);

  const writeToYDoc = useCallback((doc: DiagramDocument) => {
    // Write the new JSON into the Y.Text — Yjs computes an incremental update
    const ydoc = ydocRef.current;
    const ytext = ydoc.getText('content');
    const json = JSON.stringify(doc);
    ydoc.transact(() => {
      ytext.delete(0, ytext.length);
      ytext.insert(0, json);
    });
    // The ydoc 'update' observer (registered in the WS effect) sends the update
  }, []);

  /**
   * Send the newest document held back while this client was alone.
   *
   * The server keeps this room's Y.Doc and a later session is seeded from it —
   * `onRemoteDocument` applies whatever SyncStep2 carries — so held-back edits
   * must land before they can matter: when a peer arrives, and when the session
   * ends. The diagram file itself is persisted by the editor's own autosave.
   */
  const flushPendingDocument = useCallback(() => {
    const pending = pendingDocRef.current;
    if (!pending || readOnlyRef.current) return;
    const ws = wsRef.current;
    if (!ws || ws.readyState !== WebSocket.OPEN) return;
    pendingDocRef.current = null;
    writeToYDoc(pending);
  }, [writeToYDoc]);

  /**
   * Tell the server which version of the file the room holds, having sent everything it needs to
   * be true. Said when the file is put in an empty room, when asked, and before leaving. Saying
   * too little is safe: the next person starts from the saved file.
   */
  const reportedVersionRef = useRef<number | undefined>(undefined);
  const reportFileVersion = useCallback(() => {
    const ws = wsRef.current;
    if (!ws || ws.readyState !== WebSocket.OPEN || readOnlyRef.current) return;
    const version = fileVersionRef.current?.current;
    if (version !== undefined) reportedVersionRef.current = version;
    flushPendingDocument();
    if (version !== undefined) ws.send(encodeFileVersion(version));
  }, [flushPendingDocument]);

  const broadcastDocument = useCallback((doc: DiagramDocument) => {
    const ws = wsRef.current;
    if (!ws || ws.readyState !== WebSocket.OPEN || readOnlyRef.current) return;
    if (!hasPeersRef.current) {
      pendingDocRef.current = doc;
      return;
    }
    writeToYDoc(doc);
  }, [writeToYDoc]);

  useEffect(() => {
    if (!enabled || !diagramId || !authToken) return;

    const ydoc = ydocRef.current;
    readOnlyRef.current = false;
    reportedVersionRef.current = undefined;

    const protocol = window.location.protocol === 'https:' ? 'wss' : 'ws';
    const wsUrl = `${protocol}://${window.location.host}/api/v1/diagrams/${diagramId}/ws?token=${encodeURIComponent(authToken)}`;
    const ws = new WebSocket(wsUrl);
    ws.binaryType = 'arraybuffer';
    wsRef.current = ws;

    ws.onopen = () => {
      setIsConnected(true);
      // Send SyncStep1 so the server knows what state we have
      const sv = Y.encodeStateVector(ydoc);
      ws.send(encodeSyncStep1(sv));
      sendCursor(null);
    };

    ws.onclose = (e) => {
      setIsConnected(false);
      setRemoteUsers([]);
      if (e?.code === CLOSE_REPLACED) onReplacedRef.current?.();
    };

    ws.onerror = () => {
      setIsConnected(false);
    };

    ws.onmessage = (event: MessageEvent) => {
      if (!(event.data instanceof ArrayBuffer)) return;
      const data = new Uint8Array(event.data);
      if (data.length === 0) return;

      const [msgType, offset] = readVarint(data, 0);

      if (msgType === 0) {
        // Yjs sync message
        const [subType, offset2] = readVarint(data, offset);
        const parsed = readVarBytes(data, offset2);
        if (!parsed) return;
        const [updateBytes] = parsed;

        if (subType === 1 || subType === 2) {
          // SyncStep2 (full state) or Update (incremental)
          isApplyingRemoteRef.current = true;
          try {
            Y.applyUpdate(ydoc, updateBytes);
            const json = ydoc.getText('content').toString();
            if (json) {
              try {
                const doc = JSON.parse(json) as DiagramDocument;
                onRemoteDocumentRef.current?.(doc);
              } catch {
                // Ignore malformed JSON
              }
            }
          } finally {
            isApplyingRemoteRef.current = false;
          }
        }
      } else if (msgType === MESSAGE_READ_ONLY) {
        readOnlyRef.current = true;
      } else if (msgType === MESSAGE_FILE_VERSION) {
        reportFileVersion();
      } else if (msgType === MESSAGE_SAVED) {
        // Everybody's copy is the room's, so what the sender's held before makes no difference.
        versionGuard?.peerSaved(readSaved(data, offset).to);
      } else if (msgType === 1) {
        // Awareness / presence message
        const payload = data.slice(offset);
        try {
          const parsed = JSON.parse(new TextDecoder().decode(payload)) as {
            clientId: string;
            user: { name: string; color: string };
            cursor: { x: number; y: number } | null;
          };
          if (parsed.clientId === clientIdRef.current) return;

          setRemoteUsers((prev) => {
            const filtered = prev.filter((u) => u.clientId !== parsed.clientId);
            const updated: RemoteUser = {
              clientId: parsed.clientId,
              name: parsed.user.name,
              color: parsed.user.color || hashColor(parsed.clientId),
              cursor: parsed.cursor,
            };
            return [...filtered, updated];
          });
        } catch {
          // Ignore malformed awareness messages
        }
      }
    };

    // Observe local Y.Doc changes and send them to the server
    const onYDocUpdate = (update: Uint8Array) => {
      if (isApplyingRemoteRef.current) return;
      const currentWs = wsRef.current;
      if (!currentWs || currentWs.readyState !== WebSocket.OPEN) return;
      currentWs.send(encodeUpdate(update));
      if (reportedVersionRef.current === undefined) reportFileVersion();
    };
    ydoc.on('update', onYDocUpdate);

    return () => {
      reportFileVersion();
      ydoc.off('update', onYDocUpdate);
      ws.close();
      wsRef.current = null;
      setIsConnected(false);
      setRemoteUsers([]);
    };
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [enabled, diagramId, authToken]);

  // Track whether anyone else is here, and hand over the diagram as it stands
  // the moment someone joins.
  useEffect(() => {
    const hadPeers = hasPeersRef.current;
    hasPeersRef.current = remoteUsers.length > 0;
    if (!hadPeers && hasPeersRef.current) flushPendingDocument();
    // Someone new may have looked the file up before our last save and got this copy after it.
    const known = knownPeersRef.current;
    knownPeersRef.current = new Set(remoteUsers.map((u) => u.clientId));
    const held = fileVersionRef.current?.current;
    if (held !== undefined && remoteUsers.some((u) => !known.has(u.clientId))) announceSave(held, held);
  }, [remoteUsers, flushPendingDocument, announceSave]);

  // A session that is killed rather than closed still leaves the server's copy
  // of the room current. `pagehide` covers what `beforeunload` misses.
  useEffect(() => {
    const handleHide = () => reportFileVersion();
    const handleVisibility = () => {
      if (document.visibilityState === 'hidden') reportFileVersion();
    };
    window.addEventListener('beforeunload', handleHide);
    window.addEventListener('pagehide', handleHide);
    document.addEventListener('visibilitychange', handleVisibility);
    return () => {
      window.removeEventListener('beforeunload', handleHide);
      window.removeEventListener('pagehide', handleHide);
      document.removeEventListener('visibilitychange', handleVisibility);
    };
  }, [reportFileVersion]);

  // With company, keep the server up to date on saves too: whoever saved may be gone, without a
  // goodbye, by the time somebody new needs to know.
  useEffect(() => {
    if (!enabled) return;
    const id = setInterval(() => {
      if (hasPeersRef.current && fileVersionRef.current?.current !== reportedVersionRef.current) {
        reportFileVersion();
      }
    }, HEARTBEAT_INTERVAL_MS);
    return () => clearInterval(id);
  }, [enabled, reportFileVersion]);

  useEffect(() => {
    return () => {
      sendCursor(null);
    };
  }, [sendCursor]);

  return { remoteUsers, isConnected, sendCursor, broadcastDocument };
}
