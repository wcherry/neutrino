'use client';

/**
 * The team file library (issue #185, phase 4).
 *
 * An upload here is two calls, and that is the design rather than a shortcut. The bytes go through
 * `uploadDriveFile` — the same path My Drive uses, so the file is encrypted on the device, gets its
 * thumbnail, and is charged to the uploader's quota — and `teamsApi.claimFile` then moves it into
 * the team. Threading a team id through the upload endpoint instead would have meant a second
 * upload path with its own encryption and quota handling, which is the parallel copy the issue's
 * success criteria rule out.
 *
 * The listing is `FileGrid`, the same component every Drive view renders, for the same reason the
 * upload is the same call: a team file **is** a Drive file — a row in `files` scoped by `team_id` —
 * and the hand-written list it used to have was a second, poorer answer to a question Drive had
 * already answered. What that buys is not cosmetic: the Large grid / Small grid / Detailed list
 * selector, the type-filter chips, the sort bar, right-click, and one mapping (`drive/gridItems`)
 * deciding what a file's icon, size and date look like everywhere.
 *
 * The chips filter **client-side** here, unlike My Drive, which sends its chip to the server as
 * `?type=`: the library endpoint takes no type parameter and returns the folder in one response, so
 * there is nothing to page and `FileGrid`'s own pass over the items is the whole answer.
 *
 * A file the caller has no key to — they joined after it was added — opens a dialog asking for one
 * instead of an editor that cannot decrypt it. The team's Owners and Admins, and a file's owner, see
 * the pending requests above the listing and answer them here (`lib/teamKeyRequests.ts`).
 */

import React, { useCallback, useMemo, useRef, useState } from 'react';
import { usePreference } from '@neutrino/preferences';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useRouter, useSearchParams } from 'next/navigation';
import { TEAM_LIBRARY_NAME } from '@/lib/teamResources';
import { describeKeyHandover, handFileKeyToTeam } from '@/lib/teamTransfer';
import { approveKeyRequest, describeKeyApproval } from '@/lib/teamKeyRequests';
import { ChevronRight, Folder, FolderPlus, KeyRound, Trash2, Upload, X } from 'lucide-react';
import {
  AlertDialog,
  Button,
  EmptyState,
  FileGrid,
  Heading,
  Modal,
  ModalBody,
  ModalFooter,
  ModalHeader,
  Text,
  Textarea,
  TextInput,
  useToast,
  type GridItem,
  type SortDir,
  type SortField,
} from '@neutrino/ui';
import { ApiClientError } from '@neutrino/api-core';
import {
  authApi,
  isMissingEncryptionKey,
  teamsApi,
  uploadDriveFile,
  type Team,
  type TeamFile,
  type TeamFolder,
  type TeamKeyRequest,
  type TeamSharedFile,
} from '@/lib/api';
import { useUser } from '@neutrino/auth';
import {
  sortEntries,
  teamFileToGridItem,
  teamFolderToGridItem,
  teamSharedFileToGridItem,
} from '../../drive/gridItems';
import { routeForFile } from '../../drive/routeForFile';
import { readTeamFileBytes } from '../../drive/openLinkFile';
import { isLinkFile, openLinkFileInNewWindow } from '@/lib/linkFile';
import { LinkCard } from '@/components/LinkCard';
import { formatBytes } from '../../admin/bytes';
import { roleCan, teamCan } from '../permissions';
import menuStyles from '../../drive/FileContextMenu.module.css';
import { useDismiss } from '@neutrino/commands';
import styles from './space.module.css';

const LOCKED_MESSAGE =
  'Your encryption key is locked, so the file could not be encrypted. Unlock it in Settings → Security and try again.';

interface ContextMenuState {
  id: string;
  name: string;
  /** Which listing the row came from — the two offer different actions. */
  source: 'library' | 'shared';
  x: number;
  y: number;
}

/**
 * The row menu, built the way `DocumentLibrary` builds its own: a handful of actions over the
 * shared context-menu stylesheet, rather than `FileContextMenu`, which is a `FileItem`'s menu and
 * offers eight things a team row cannot do (star, tags, personal move, copy link).
 */
function RowMenu({
  x,
  y,
  label,
  onClose,
  onAction,
}: {
  x: number;
  y: number;
  label: string;
  onClose: () => void;
  onAction: () => void;
}) {
  const ref = useRef<HTMLDivElement>(null);

  React.useEffect(() => {
    function onMouseDown(e: MouseEvent) {
      if (ref.current && !ref.current.contains(e.target as Node)) onClose();
    }
    document.addEventListener('mousedown', onMouseDown);
    return () => {
      document.removeEventListener('mousedown', onMouseDown);
    };
  }, [onClose]);

  useDismiss(() => onClose());

  return (
    <div
      ref={ref}
      className={menuStyles.menu}
      style={{ left: Math.min(x, window.innerWidth - 200), top: Math.min(y, window.innerHeight - 120) }}
      role="menu"
      aria-label="File options"
    >
      <button
        type="button"
        className={[menuStyles.item, menuStyles.danger].join(' ')}
        role="menuitem"
        onClick={() => {
          onAction();
          onClose();
        }}
      >
        <span className={menuStyles.itemIcon}>
          {label === 'Stop sharing' ? <X size={14} /> : <Trash2 size={14} />}
        </span>
        {label}
      </button>
    </div>
  );
}

export function FilesView({ team }: { team: Team }) {
  const qc = useQueryClient();
  const router = useRouter();
  const currentUser = useUser();
  const { success, error: toastError } = useToast();
  const fileInput = useRef<HTMLInputElement | null>(null);

  /** The path from the team root to the folder being shown. Empty means the root. */
  // A pinned folder (T5) opens the view inside it: `?folder=&folderName=` from `pinHref`.
  const pinnedFolder = useSearchParams();
  const [trail, setTrail] = useState<TeamFolder[]>(() => {
    const id = pinnedFolder.get('folder');
    return id ? [{ id, name: pinnedFolder.get('folderName') ?? 'Folder' } as TeamFolder] : [];
  });
  const folderId = trail.length > 0 ? trail[trail.length - 1].id : undefined;

  const [creatingFolder, setCreatingFolder] = useState(false);
  const [folderName, setFolderName] = useState('');
  const [pendingDelete, setPendingDelete] = useState<TeamFile | null>(null);
  const [contextMenu, setContextMenu] = useState<ContextMenuState | null>(null);
  /** A file the caller has no key to, and the note they are writing to ask for one. */
  const [keyAsk, setKeyAsk] = useState<{ fileId: string; name: string } | null>(null);
  /** A bookmark whose new window the browser blocked: its address, offered as a link to click. */
  const [blockedLink, setBlockedLink] = useState<{ name: string; url: string } | null>(null);
  const [keyMessage, setKeyMessage] = useState('');
  const [denying, setDenying] = useState<TeamKeyRequest | null>(null);
  const [denyReason, setDenyReason] = useState('');

  // The library endpoint takes no sort parameters, so the order is decided here — as it is on
  // Recent, Starred and Shared with me, which are in the same position. The view and the order
  // start from the team's defaults (T2: `teamSpace.*`, set in the team's Settings); a member's own
  // pick is remembered as theirs and wins from then on, in every team space.
  const [preferredView, setPreferredView] = usePreference('teamSpace.view');
  const [preferredSort, setPreferredSort] = usePreference('teamSpace.sort');
  const [preferredDir, setPreferredDir] = usePreference('teamSpace.sortDirection');
  // Read straight from the preferences rather than copied into state: a copy is
  // taken on the first render, before the stored preferences have loaded, and
  // then never sees them — so a member's pick on another device never arrived.
  const sortBy: SortField = preferredSort;
  const sortDir: SortDir = preferredDir;
  const setSortBy = setPreferredSort;
  const setSortDir = setPreferredDir;

  const { data, isLoading, isError } = useQuery({
    queryKey: ['team-library', team.id, folderId ?? null],
    queryFn: () => teamsApi.listLibrary(team.id, folderId),
  });

  const invalidate = useCallback(() => {
    qc.invalidateQueries({ queryKey: ['team-library', team.id] });
    qc.invalidateQueries({ queryKey: ['team', team.id] });
  }, [qc, team.id]);

  const upload = useMutation({
    mutationFn: async (file: File) => {
      // The same fallback UploadZone uses: `useUser()` can still be empty on a fresh page, and
      // `uploadDriveFile` refuses rather than falling back to a plaintext upload if the keypair
      // cannot be resolved at all.
      const userId =
        currentUser?.id ??
        (await authApi
          .getProfile()
          .then((u) => u.id)
          .catch(() => null));
      const uploaded = await uploadDriveFile(file, userId, {});
      const claimed = await teamsApi.claimFile(team.id, uploaded.id, folderId);
      // Claiming gives the members access; only this browser can give them the key. Without this
      // step every other member saw the file and could not open it.
      const keys = await handFileKeyToTeam(team.id, uploaded.id, userId ?? undefined);
      return { claimed, keys };
    },
    onSuccess: ({ keys }) => {
      invalidate();
      const note = describeKeyHandover(keys);
      success(note ? `File added to the team. ${note}` : 'File added to the team.');
    },
    onError: (err: unknown) => {
      toastError(
        isMissingEncryptionKey(err)
          ? LOCKED_MESSAGE
          : err instanceof Error
            ? err.message
            : 'Upload failed.'
      );
    },
  });

  const createFolder = useMutation({
    mutationFn: () => teamsApi.createLibraryFolder(team.id, folderName.trim(), folderId),
    onSuccess: () => {
      setFolderName('');
      setCreatingFolder(false);
      invalidate();
    },
    onError: () => toastError('Could not create the folder.'),
  });

  const trashFile = useMutation({
    mutationFn: (fileId: string) => teamsApi.trashLibraryFile(team.id, fileId),
    onSuccess: () => {
      setPendingDelete(null);
      invalidate();
      success('Moved to trash.');
    },
    onError: () => toastError('Could not delete the file.'),
  });

  // Files members have lent to the team without giving them away (issue #185). A separate query and
  // a separate grid, deliberately: a lent file is not in the library, does not count against the
  // team's meter, and is still somebody's to take back — folding it into the list above would make
  // all three invisible.
  const { data: sharedData } = useQuery({
    queryKey: ['team-shares', team.id],
    queryFn: () => teamsApi.listSharedFiles(team.id),
  });

  const unshare = useMutation({
    mutationFn: (fileId: string) => teamsApi.unshareFileFromTeam(team.id, fileId),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['team-shares', team.id] });
      success('No longer shared with this team.');
    },
    onError: () => toastError('Could not remove that file.'),
  });

  const requestKey = useMutation({
    mutationFn: (ask: { fileId: string; message: string }) =>
      teamsApi.requestFileKey(team.id, ask.fileId, ask.message.trim() || undefined),
    onSuccess: () => {
      setKeyAsk(null);
      setKeyMessage('');
      success('Request sent. You will be notified when it is answered.');
    },
    onError: (err: unknown) => {
      if (err instanceof ApiClientError && err.statusCode === 409) {
        setKeyAsk(null);
        success(err.message || 'You have already asked for this key.');
        return;
      }
      toastError('Could not send the request.');
    },
  });

  // Requests this person can answer. Everyone may list; only an answerer's rows have `canDecide`.
  const { data: keyRequestData } = useQuery({
    queryKey: ['team-key-requests', team.id],
    queryFn: () => teamsApi.listKeyRequests(team.id),
  });
  const keyRequests = useMemo(
    () => (keyRequestData?.requests ?? []).filter((r) => r.canDecide),
    [keyRequestData]
  );
  const refreshKeyRequests = () => qc.invalidateQueries({ queryKey: ['team-key-requests', team.id] });

  const approve = useMutation({
    mutationFn: (r: TeamKeyRequest) => approveKeyRequest(r, currentUser?.id),
    onSuccess: (result, r) => {
      const message = describeKeyApproval(result, r.requesterName || r.requesterEmail);
      if (result === 'approved') {
        refreshKeyRequests();
        success(message);
      } else {
        toastError(message);
      }
    },
    onError: () => toastError('Could not share the key.'),
  });

  const deny = useMutation({
    mutationFn: (r: TeamKeyRequest) => teamsApi.denyKeyRequest(team.id, r.id, denyReason.trim() || undefined),
    onSuccess: () => {
      setDenying(null);
      setDenyReason('');
      refreshKeyRequests();
      success('Request denied.');
    },
    onError: () => toastError('Could not deny the request.'),
  });

  const canUpload = teamCan(team, 'uploadFile');
  const canDelete = teamCan(team, 'deleteFile');
  // `roleCan` rather than `teamCan`: archiving a team pauses its own content, and must not lock
  // somebody's personal file inside it. The server takes the same view.
  const canManageShares = roleCan(team.userRole, 'managePermissions');

  const folders = useMemo(() => data?.folders ?? [], [data]);
  // The team's shared library (T4) is a file here too, but not one to list beside the others.
  const files = useMemo(() => (data?.files ?? []).filter((f) => f.name !== TEAM_LIBRARY_NAME), [data]);
  const shared = useMemo(() => sharedData?.files ?? [], [sharedData]);

  // Folders first, as on My Drive; each group ordered by the current sort.
  const items: GridItem[] = useMemo(
    () => [
      ...sortEntries(folders, sortBy, sortDir).map(teamFolderToGridItem),
      ...sortEntries(files, sortBy, sortDir).map(teamFileToGridItem),
    ],
    [folders, files, sortBy, sortDir]
  );

  // A share has one date, `sharedAt`, and it stands in for both — so "newest" and "recently
  // modified" mean the same thing here rather than one of them meaning nothing.
  const sharedItems: GridItem[] = useMemo(
    () =>
      sortEntries(
        shared.map((f) => ({ ...f, createdAt: f.sharedAt, updatedAt: f.sharedAt })),
        sortBy,
        sortDir
      ).map(teamSharedFileToGridItem),
    [shared, sortBy, sortDir]
  );

  function openLibraryItem(item: GridItem) {
    if (item.kind === 'folder') {
      const folder = folders.find((f) => f.id === item.id);
      if (folder) setTrail([...trail, folder]);
      return;
    }
    const file = files.find((f) => f.id === item.id);
    if (file?.keyMissing) {
      setKeyAsk({ fileId: file.id, name: file.name });
      return;
    }
    if (file) openTeamFile({ id: file.id, name: file.name, mimeType: file.mimeType, sizeBytes: file.sizeBytes });
  }

  /**
   * A bookmark opens its address in a new window; anything else opens in its editor. No preview
   * fallback otherwise: `PreviewModal` takes a `FileItem`, which a team row is not, and a file
   * with no editor is reached from the team's Drive listing like any other.
   */
  function openTeamFile(file: { id: string; name: string; mimeType: string; sizeBytes: number }) {
    if (isLinkFile(file)) {
      openLinkFileInNewWindow(() => readTeamFileBytes(file.id, currentUser?.id), {
        onBlocked: (url) => setBlockedLink({ name: file.name, url }),
        // A read that failed (offline, signed out, no key) is not a bookmark without a link.
        onUnreadable: (err) =>
          toastError(
            err
              ? `Could not open ${file.name}${err instanceof Error && err.message ? `: ${err.message}` : '.'}`
              : `${file.name} has no link Neutrino can open.`,
          ),
      });
      return;
    }
    routeForFile(file, router, { onPreviewFallback: () => {} });
  }

  function openSharedItem(item: GridItem) {
    const file = shared.find((f) => f.fileId === item.id);
    if (file?.keyMissing) {
      setKeyAsk({ fileId: file.fileId, name: file.name });
      return;
    }
    if (file) openTeamFile({ id: file.fileId, name: file.name, mimeType: file.mimeType, sizeBytes: file.sizeBytes });
  }

  function openMenu(source: 'library' | 'shared', item: GridItem, e: React.MouseEvent) {
    e.preventDefault();
    setContextMenu({ id: item.id, name: item.name, source, x: e.clientX, y: e.clientY });
  }

  const menuFile: TeamFile | undefined =
    contextMenu?.source === 'library' ? files.find((f) => f.id === contextMenu.id) : undefined;
  const menuShare: TeamSharedFile | undefined =
    contextMenu?.source === 'shared' ? shared.find((f) => f.fileId === contextMenu.id) : undefined;
  const menuIsActionable =
    (menuFile != null && canDelete) ||
    (menuShare != null && (canManageShares || menuShare.sharedBy === currentUser?.id));

  return (
    <>
      <div className={styles.pageHeader}>
        <div className={styles.pageHeaderText}>
          <Heading level={1} size="lg">
            Files
          </Heading>
          <div className={styles.storageBar}>
            <span>
              {formatBytes(data?.storageUsedBytes ?? team.storageUsedBytes)} used
              {team.storageLimitBytes ? ` of ${formatBytes(team.storageLimitBytes)}` : ''}
            </span>
          </div>
        </div>
        {canUpload && (
          <div className={styles.actions}>
            <Button variant="ghost" onClick={() => setCreatingFolder(true)}>
              <FolderPlus size={16} /> New folder
            </Button>
            <Button onClick={() => fileInput.current?.click()} loading={upload.isPending}>
              <Upload size={16} /> Upload
            </Button>
            <input
              ref={fileInput}
              type="file"
              hidden
              onChange={(e) => {
                const file = e.target.files?.[0];
                if (file) upload.mutate(file);
                e.target.value = '';
              }}
            />
          </div>
        )}
      </div>

      {keyRequests.length > 0 && (
        <div className={styles.storageSection}>
          <Heading level={2} size="sm">
            Key requests
          </Heading>
          <Text size="sm" color="secondary">
            Members who joined after these files were added and cannot open them yet. Approving
            shares the file&rsquo;s key with them from this device.
          </Text>
          <ul className={styles.sharingList} aria-label="Key requests">
            {keyRequests.map((r) => {
              const who = r.requesterName || r.requesterEmail;
              return (
                <li key={r.id} className={styles.sharingRow}>
                  <KeyRound size={14} aria-hidden="true" />
                  <span className={styles.sharingName}>
                    {who} &middot; {r.fileName}
                    {r.message ? <Text size="sm" color="secondary">&ldquo;{r.message}&rdquo;</Text> : null}
                  </span>
                  <Button
                    size="sm"
                    variant="secondary"
                    aria-label={`Approve ${who}'s request for ${r.fileName}`}
                    loading={approve.isPending && approve.variables?.id === r.id}
                    onClick={() => approve.mutate(r)}
                  >
                    Approve
                  </Button>
                  <Button
                    size="sm"
                    variant="ghost"
                    aria-label={`Deny ${who}'s request for ${r.fileName}`}
                    onClick={() => setDenying(r)}
                  >
                    Deny
                  </Button>
                </li>
              );
            })}
          </ul>
        </div>
      )}

      {trail.length > 0 && (
        <div className={styles.breadcrumbs}>
          <button type="button" className={styles.crumb} onClick={() => setTrail([])}>
            Files
          </button>
          {trail.map((folder, i) => (
            <React.Fragment key={folder.id}>
              <ChevronRight size={12} />
              <button
                type="button"
                className={styles.crumb}
                onClick={() => setTrail(trail.slice(0, i + 1))}
              >
                {folder.name}
              </button>
            </React.Fragment>
          ))}
        </div>
      )}

      <FileGrid
        items={items}
        isLoading={isLoading}
        isError={isError}
        showFilter
        onItemClick={openLibraryItem}
        onItemMenuOpen={canDelete ? (item, e) => openMenu('library', item, e) : undefined}
        sortBy={sortBy}
        viewMode={preferredView}
        onViewModeChange={setPreferredView}
        sortDir={sortDir}
        onSortChange={(field, dir) => {
          setSortBy(field);
          setSortDir(dir);
        }}
        totalCount={isLoading ? undefined : folders.length + files.length}
        emptyState={
          isError ? (
            <EmptyState
              title="Could not load the team's files"
              description="There was an error loading this team's library."
            />
          ) : (
            <EmptyState
              icon={Folder}
              title={trail.length > 0 ? 'This folder is empty' : 'No files yet'}
              description="Files uploaded here belong to the team, not to whoever uploaded them."
            />
          )
        }
      />

      {/* Only shown when there is something in it. An empty "Shared with this team" heading on
          every team's Files page would advertise a feature rather than report a fact. */}
      {shared.length > 0 && (
        <>
          <div className={styles.sharedHeading}>
            <Heading level={2} size="sm">
              Shared with this team
            </Heading>
            <Text size="sm" color="secondary">
              These stay in their owner&apos;s Drive. The owner can stop sharing them at any time.
            </Text>
          </div>
          <FileGrid
            items={sharedItems}
            onItemClick={openSharedItem}
            onItemMenuOpen={(item, e) => openMenu('shared', item, e)}
            showSizeColumn
            sortBy={sortBy}
            viewMode={preferredView}
            onViewModeChange={setPreferredView}
            sortDir={sortDir}
            onSortChange={(field, dir) => {
              setSortBy(field);
              setSortDir(dir);
            }}
            totalCount={sharedItems.length}
          />
        </>
      )}

      {contextMenu && menuIsActionable && (
        <RowMenu
          x={contextMenu.x}
          y={contextMenu.y}
          label={menuShare ? 'Stop sharing' : 'Move to trash'}
          onClose={() => setContextMenu(null)}
          onAction={() => {
            if (menuShare) unshare.mutate(menuShare.fileId);
            else if (menuFile) setPendingDelete(menuFile);
          }}
        />
      )}

      <Modal open={blockedLink !== null} onClose={() => setBlockedLink(null)} title="Open link" size="md">
        <ModalHeader title="Open link" onClose={() => setBlockedLink(null)} />
        <ModalBody>{blockedLink && <LinkCard name={blockedLink.name} url={blockedLink.url} />}</ModalBody>
      </Modal>

      <Modal
        open={creatingFolder}
        onClose={() => setCreatingFolder(false)}
        title="New folder"
        size="sm"
      >
        <ModalHeader title="New folder" onClose={() => setCreatingFolder(false)} />
        <ModalBody>
          <div className={styles.field}>
            <label className={styles.label} htmlFor="folder-name">
              Name
            </label>
            <TextInput
              id="folder-name"
              value={folderName}
              onChange={(e) => setFolderName(e.target.value)}
              autoFocus
            />
          </div>
        </ModalBody>
        <ModalFooter>
          <Button variant="ghost" onClick={() => setCreatingFolder(false)}>
            Cancel
          </Button>
          <Button
            onClick={() => createFolder.mutate()}
            disabled={!folderName.trim() || createFolder.isPending}
            loading={createFolder.isPending}
          >
            Create
          </Button>
        </ModalFooter>
      </Modal>

      <Modal open={!!keyAsk} onClose={() => setKeyAsk(null)} title="Ask for the key" size="sm">
        <ModalHeader title="Ask for the key" onClose={() => setKeyAsk(null)} />
        <ModalBody>
          <Text size="sm">
            &ldquo;{keyAsk?.name}&rdquo; is encrypted, and it was added before you joined, so you do
            not have its key yet. The team&rsquo;s owners and admins, and the file&rsquo;s owner, can
            share it with you.
          </Text>
          <div className={styles.field}>
            <label className={styles.label} htmlFor="key-request-message">
              Message (optional)
            </label>
            <Textarea
              id="key-request-message"
              value={keyMessage}
              maxLength={500}
              onChange={(e) => setKeyMessage(e.target.value)}
            />
          </div>
        </ModalBody>
        <ModalFooter>
          <Button variant="ghost" onClick={() => setKeyAsk(null)}>
            Cancel
          </Button>
          <Button
            onClick={() => keyAsk && requestKey.mutate({ fileId: keyAsk.fileId, message: keyMessage })}
            loading={requestKey.isPending}
          >
            Request key
          </Button>
        </ModalFooter>
      </Modal>

      <Modal open={!!denying} onClose={() => setDenying(null)} title="Deny the request" size="sm">
        <ModalHeader title="Deny the request" onClose={() => setDenying(null)} />
        <ModalBody>
          <Text size="sm">
            {denying ? `${denying.requesterName || denying.requesterEmail} will be told their request for “${denying.fileName}” was denied.` : ''}
          </Text>
          <div className={styles.field}>
            <label className={styles.label} htmlFor="key-request-reason">
              Reason (optional)
            </label>
            <Textarea
              id="key-request-reason"
              value={denyReason}
              maxLength={500}
              onChange={(e) => setDenyReason(e.target.value)}
            />
          </div>
        </ModalBody>
        <ModalFooter>
          <Button variant="ghost" onClick={() => setDenying(null)}>
            Cancel
          </Button>
          <Button variant="danger" onClick={() => denying && deny.mutate(denying)} loading={deny.isPending}>
            Deny
          </Button>
        </ModalFooter>
      </Modal>

      <AlertDialog
        open={!!pendingDelete}
        onClose={() => setPendingDelete(null)}
        variant="warning"
        title={pendingDelete ? `Move "${pendingDelete.name}" to trash?` : ''}
        description={
          <Text size="sm" color="secondary">
            It goes to the same trash as any other file and can be restored from there.
          </Text>
        }
        confirmLabel="Move to trash"
        loading={trashFile.isPending}
        onConfirm={() => pendingDelete && trashFile.mutate(pendingDelete.id)}
      />
    </>
  );
}
