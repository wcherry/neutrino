'use client';
// Intentionally a full client component: tab switching, person-filter dropdowns,
// upload/drag-drop, and mutations are tightly coupled across the entire page.
// No meaningful static server shell exists.

import React, { useEffect, useRef, useState, useCallback } from 'react';
import { useRouter } from 'next/navigation';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Button, Heading, Spinner, Modal, ModalHeader, ModalBody, PanelRail, type RailPanel, type RailSide, type RailSpec, StoredImage } from '@neutrino/ui';
import { useRailState } from '@/lib/panelLayouts';
import {
  Image as ImageIcon,
  Upload,
  Star,
  Archive,
  Trash2,
  FolderOpen,
  Plus,
  X,
  Info,
  Users,
  ChevronDown,
  Sparkles,
  Wand2,
} from 'lucide-react';
import {
  photosApi,
  albumsApi,
  personsApi,
  facesApi,
  storageApi,
  uploadEncryptedFile,
  type PhotoResponse,
  type AlbumResponse,
  type PersonResponse,
  type MemoryYear,
} from '@/lib/api';
import { readAutoFaceDetect } from '@/hooks/usePhotoSettings';
import {
  generateThumbnail,
  generateVideoThumbnail,
  readMotionPhotoInfo,
  stillFrameSeconds,
  pairMotionPhotos,
  type LibraryItem,
  type PhotoMetadata,
} from '@neutrino/api-photos';
import { useUser } from '@neutrino/auth';
import { initSodium, generateFileKey, encryptFileKey, encryptMetadata, loadKeyPair, activeKeyVersion } from '@neutrino/e2e-crypto';
import { MotionPhotoMedia } from './MotionPhotoMedia';
import { useMotionLinkBackfill } from './useMotionLinkBackfill';
import { PhotoInfoPanel } from './PhotoInfoPanel';
import { PersonPhotosPanel } from './PersonPhotosPanel';
import { SuggestionsPanel, SuggestionsBadge } from './SuggestionsPanel';
import styles from './page.module.css';

type FilterTab = 'all' | 'favorites' | 'archive' | 'albums' | 'people' | 'memories';

function formatDate(iso: string): string {
  return new Date(iso).toLocaleDateString(undefined, {
    year: 'numeric',
    month: 'short',
    day: 'numeric',
  });
}

function isImageMime(mime: string): boolean {
  return mime.startsWith('image/');
}


function useAuthBlobUrl(path: string | null): string | null {
  const [blobUrl, setBlobUrl] = useState<string | null>(null);
  const blobRef = useRef<string | null>(null);

  useEffect(() => {
    if (!path) return;
    let cancelled = false;
    const token = typeof window !== 'undefined' ? localStorage.getItem('access_token') : null;
    fetch(path, { headers: token ? { Authorization: `Bearer ${token}` } : {} })
      .then(r => r.ok ? r.blob() : Promise.reject())
      .then(blob => {
        if (!cancelled) {
          const url = URL.createObjectURL(blob);
          blobRef.current = url;
          setBlobUrl(url);
        }
      })
      .catch(() => {});
    return () => {
      cancelled = true;
      if (blobRef.current) {
        URL.revokeObjectURL(blobRef.current);
        blobRef.current = null;
      }
    };
  }, [path]);

  return blobUrl;
}

function PhotoCard({
  item,
  onStar,
  onArchive,
  onTrash,
  onInfo,
  onPreview,
  tour,
}: {
  item: LibraryItem;
  onStar: (photo: PhotoResponse) => void;
  onArchive: (photo: PhotoResponse) => void;
  onTrash: (photo: PhotoResponse) => void;
  onInfo: (item: LibraryItem) => void;
  onPreview: (photo: PhotoResponse) => void;
  /** The guided tour's name for this card (the first one in the grid). */
  tour?: string;
}) {
  const photo = item.photo;
  const [active, setActive] = useState(false);
  const thumbUrl = storageApi.getThumbnailUrl(photo.thumbnailUrl);
  const blobUrl = useAuthBlobUrl(thumbUrl ? null : (isImageMime(photo.mimeType) ? photo.contentUrl : null));
  const imgSrc = thumbUrl ?? blobUrl;

  return (
    <div
      className={styles.photoCard}
      data-tour={tour}
      onClick={() => onPreview(photo)}
      style={{ cursor: 'pointer' }}
      onPointerEnter={() => setActive(true)}
      onPointerLeave={() => setActive(false)}
      onFocus={() => setActive(true)}
      onBlur={() => setActive(false)}
    >
      <MotionPhotoMedia item={item} imgSrc={imgSrc} active={active} />

      <div className={styles.photoOverlay}>
        <div className={styles.photoOverlayTop}>
          <button
            className={styles.iconBtn}
            onClick={(e) => { e.stopPropagation(); onStar(photo); }}
            title={photo.isStarred ? 'Unstar' : 'Star'}
          >
            <Star size={14} className={photo.isStarred ? styles.starredIcon : undefined} fill={photo.isStarred ? 'currentColor' : 'none'} />
          </button>
          <button
            className={styles.iconBtn}
            onClick={(e) => { e.stopPropagation(); onArchive(photo); }}
            title={photo.isArchived ? 'Unarchive' : 'Archive'}
          >
            <Archive size={14} />
          </button>
          <button
            className={styles.iconBtn}
            onClick={(e) => { e.stopPropagation(); onTrash(photo); }}
            title="Move to trash"
          >
            <Trash2 size={14} />
          </button>
          <button
            className={styles.iconBtn}
            onClick={(e) => { e.stopPropagation(); onInfo(item); }}
            title="Photo info"
          >
            <Info size={14} />
          </button>
        </div>
        <div className={styles.photoOverlayBottom}>
          <span className={styles.photoName}>{photo.fileName}</span>
          <span className={styles.photoDate}>{formatDate(photo.createdAt)}</span>
        </div>
      </div>
    </div>
  );
}

function AlbumCard({ album }: { album: AlbumResponse }) {
  return (
    <div className={styles.albumCard}>
      <div className={styles.albumCover}>
        {album.isAuto ? <Wand2 size={40} /> : <FolderOpen size={40} />}
      </div>
      <div className={styles.albumInfo}>
        <p className={styles.albumTitle}>
          {album.title}
          {album.isAuto && (
            <span style={{ marginLeft: 6, fontSize: 'var(--font-size-xs)', fontWeight: 400, color: 'var(--color-text-secondary)', background: 'var(--color-surface-raised, var(--color-neutral-100))', borderRadius: 'calc(4px * var(--radius-scale))', padding: '1px 5px' }}>
              Smart
            </span>
          )}
        </p>
        <p className={styles.albumCount}>{album.photoCount} {album.photoCount === 1 ? 'photo' : 'photos'}</p>
      </div>
    </div>
  );
}

function PersonCard({ person, onClick }: { person: PersonResponse; onClick: () => void }) {
  const faces = person.faces ?? [];
  return (
    <div className={styles.personCard} onClick={onClick}>
      <div className={styles.personFaceStrip}>
        {faces.length === 0 ? (
          <div className={styles.personAvatarPlaceholder}>
            <Users size={28} />
          </div>
        ) : (
          faces.slice(0, 6).map((face) => {
            const src = face.thumbnail && face.thumbnailMimeType
              ? `data:${face.thumbnailMimeType};base64,${face.thumbnail}`
              : null;
            return src ? (
              <img key={face.id} src={src} alt="" className={styles.personFaceThumb} />
            ) : (
              <div key={face.id} className={styles.personFaceThumbPlaceholder}>
                <Users size={14} />
              </div>
            );
          })
        )}
      </div>
      <p className={styles.personName}>{person.name ?? 'Unknown person'}</p>
      <p className={styles.personCount}>{person.faceCount} {person.faceCount === 1 ? 'photo' : 'photos'}</p>
    </div>
  );
}

/** The library's panels, in a right rail: photo info, a person's photos, face suggestions. */
const PHOTO_SIDES: RailSide[] = ['right'];
const PHOTO_PANEL_SPEC: RailSpec = {
  sides: PHOTO_SIDES,
  panels: [
    { id: 'info', side: 'right' },
    { id: 'person', side: 'right' },
    { id: 'suggestions', side: 'right' },
  ],
};

export default function PhotosPage() {
  const queryClient = useQueryClient();
  const currentUser = useUser();
  const [activeTab, setActiveTab] = useState<FilterTab>('all');
  const [uploadError, setUploadError] = useState<string | null>(null);
  const [uploadProgress, setUploadProgress] = useState<number | null>(null);
  const [newAlbumTitle, setNewAlbumTitle] = useState('');
  const [showNewAlbum, setShowNewAlbum] = useState(false);
  const [selectedItem, setSelectedItem] = useState<LibraryItem | null>(null);
  const [selectedPerson, setSelectedPerson] = useState<PersonResponse | null>(null);
  const [showUploadModal, setShowUploadModal] = useState(false);
  const [isDraggingOver, setIsDraggingOver] = useState(false);
  // Photo info, a person's photos and face suggestions are tabs in a right rail
  // (lib/panelLayouts.ts). Info and person follow their selection, as the panels used to.
  const panels = useRailState('photos-library', PHOTO_PANEL_SPEC);
  useEffect(() => {
    if (selectedItem) panels.open('info');
    else panels.close('info');
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedItem?.photo.id]);
  useEffect(() => {
    if (selectedPerson) panels.open('person');
    else panels.close('person');
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedPerson?.id]);
  const [includePersonIds, setIncludePersonIds] = useState<string[]>([]);
  const [excludePersonIds, setExcludePersonIds] = useState<string[]>([]);
  const [personFilterOpen, setPersonFilterOpen] = useState(false);
  const [personFilterSearch, setPersonFilterSearch] = useState('');
  const personFilterRef = useRef<HTMLDivElement>(null);
  const uploadInputRef = useRef<HTMLInputElement>(null);
  const router = useRouter();

  function openPreview(photo: PhotoResponse) {
    router.push(`/photos/editor?fileId=${photo.fileId}`);
  }

  const photosQuery = useQuery({
    queryKey: ['photos', activeTab, includePersonIds, excludePersonIds],
    queryFn: () => {
      if (activeTab === 'favorites') return photosApi.listPhotos({ starredOnly: true });
      if (activeTab === 'archive') return photosApi.listPhotos({ archivedOnly: true });
      if (includePersonIds.length > 0 || excludePersonIds.length > 0)
        return photosApi.listPhotos({ personIds: includePersonIds, excludePersonIds });
      return photosApi.listPhotos();
    },
    enabled: activeTab !== 'albums' && activeTab !== 'people',
  });

  // The movies that may be the motion half of a motion photo. They are never
  // listed on their own — `pairMotionPhotos` folds them into their stills and
  // drops the rest — so this is fetched alongside every photo listing.
  const motionQuery = useQuery({
    queryKey: ['photo-motion'],
    queryFn: () => photosApi.listMotionCandidates(),
    enabled: activeTab !== 'albums' && activeTab !== 'people' && activeTab !== 'memories',
  });

  const albumsQuery = useQuery({
    queryKey: ['albums'],
    queryFn: () => albumsApi.listAlbums(),
    enabled: activeTab === 'albums',
  });

  // Always fetch persons so they're available for the filter bar.
  const personsQuery = useQuery({
    queryKey: ['persons'],
    queryFn: () => personsApi.listPersons(),
  });

  const memoriesQuery = useQuery({
    queryKey: ['memories'],
    queryFn: () => photosApi.getMemories(),
    enabled: activeTab === 'memories',
  });

  // Close dropdown when clicking outside.
  useEffect(() => {
    function handleClickOutside(e: MouseEvent) {
      if (personFilterRef.current && !personFilterRef.current.contains(e.target as Node)) {
        setPersonFilterOpen(false);
      }
    }
    document.addEventListener('mousedown', handleClickOutside);
    return () => document.removeEventListener('mousedown', handleClickOutside);
  }, []);

  const uploadMutation = useMutation({
    mutationFn: async (file: File) => {
      const userId = currentUser?.id;
      if (!userId) throw new Error('You must be signed in to upload photos.');

      await initSodium();
      const kp = loadKeyPair(userId);
      if (!kp) {
        throw new Error(
          'Your encryption keys could not be found. Sign out and sign back in to restore them, then try again.',
        );
      }

      const dek = generateFileKey();
      const encryptedFileKey = encryptFileKey(dek, kp.publicKey);
      const encryptedMetadata = encryptMetadata(
        { name: file.name, mimeType: file.type || 'application/octet-stream' },
        dek,
      );
      // Classify here, while the bytes are still plaintext — the server only
      // ever sees ciphertext and cannot look for itself. Every file is checked,
      // not just the ones whose extension suggests it: a Google Motion Photo is
      // a `.jpg` with an MP4 inside as often as it is a `.mp4`.
      const motionPhoto = await readMotionPhotoInfo(file, {
        fileName: file.name,
        mimeType: file.type,
      });
      if (motionPhoto) {
        console.log('[photos:upload] classified as a motion photo', {
          file: file.name,
          subtype: motionPhoto.subtype,
          signal: motionPhoto.signal,
        });
      }
      const metadata: PhotoMetadata | null = motionPhoto ? { motionPhoto } : null;

      const thumbnailB64 = file.type.startsWith('image/')
        ? await generateThumbnail(file)
        // A motion photo with no still beside it would otherwise be a black
        // tile, so take a frame from the clip and use that as the picture.
        : motionPhoto
        ? await generateVideoThumbnail(file, { atSeconds: stillFrameSeconds(motionPhoto) })
        : null;
      console.log('[photos:upload] thumbnailB64 present:', thumbnailB64 !== null, 'length:', thumbnailB64?.length ?? 0);
      const fileItem = await uploadEncryptedFile(
        file, dek, encryptedFileKey, encryptedMetadata,
        (pct) => setUploadProgress(pct),
        undefined,
        thumbnailB64,
        activeKeyVersion(userId) ?? undefined,
      );
      return photosApi.registerPhoto({ fileId: fileItem.id, metadata });
    },
    onSuccess: (photo) => {
      queryClient.invalidateQueries({ queryKey: ['photos'] });
      queryClient.invalidateQueries({ queryKey: ['photo-motion'] });
      setUploadProgress(null);
      setUploadError(null);
      // If the user opted in, kick off background face detection for the new photo.
      if (photo?.id && readAutoFaceDetect()) {
        facesApi
          .detectFaces(photo.id)
          .catch((err) => console.warn('[photos] auto face-detect failed', err));
      }
    },
    onError: (err) => {
      setUploadError(err instanceof Error ? err.message : 'Upload failed');
      setUploadProgress(null);
    },
  });

  // A picture that reached Drive without a photo record has no photo id yet —
  // see `PhotoResponse.isDriveOnly`. Registering it first is what lets a star,
  // an archive or a trash reach it at all.
  const starMutation = useMutation({
    mutationFn: async (photo: PhotoResponse) => {
      const target = await photosApi.ensureRegistered(photo);
      return photosApi.updatePhoto(target.id, { isStarred: !photo.isStarred });
    },
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ['photos'] }),
  });

  const archiveMutation = useMutation({
    mutationFn: async (photo: PhotoResponse) => {
      const target = await photosApi.ensureRegistered(photo);
      return photosApi.updatePhoto(target.id, { isArchived: !photo.isArchived });
    },
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ['photos'] }),
  });

  const trashMutation = useMutation({
    mutationFn: async (photo: PhotoResponse) =>
      photosApi.trashPhoto((await photosApi.ensureRegistered(photo)).id),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ['photos'] }),
  });

  const createAlbumMutation = useMutation({
    mutationFn: () => albumsApi.createAlbum({ title: newAlbumTitle.trim() }),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['albums'] });
      setNewAlbumTitle('');
      setShowNewAlbum(false);
    },
  });

  const handleFileInput = useCallback((e: React.ChangeEvent<HTMLInputElement>) => {
    const files = Array.from(e.target.files ?? []);
    files.forEach((file) => uploadMutation.mutate(file));
    e.target.value = '';
    setShowUploadModal(false);
  }, [uploadMutation]);

  const handleDrop = useCallback((e: React.DragEvent) => {
    e.preventDefault();
    setIsDraggingOver(false);
    const files = Array.from(e.dataTransfer.files);
    files.forEach((file) => uploadMutation.mutate(file));
    setShowUploadModal(false);
  }, [uploadMutation]);

  const photoList = photosQuery.data?.photos;
  const motionFiles = motionQuery.data;
  // Memoised on the query results themselves, empty fallbacks included, because
  // a tile holds its motion clip against this object's identity: rebuilding the
  // list on every hover would drop each download the moment the pointer arrived.
  const items = React.useMemo(
    () => pairMotionPhotos(photoList ?? [], motionFiles ?? []),
    [photoList, motionFiles],
  );
  // Write `device.liveVideoFileID` for pairs found by identifier or stem, so the iOS apps can play
  // and save back what the web pairs on its own (agent_docs/live-photos.md).
  useMotionLinkBackfill(items);
  const albums = albumsQuery.data?.albums ?? [];
  const persons = personsQuery.data?.persons ?? [];
  const memories = memoriesQuery.data?.memories ?? [];
  const isLoading =
    (activeTab === 'people' ? personsQuery.isLoading : false) ||
    (activeTab === 'albums' ? albumsQuery.isLoading : false) ||
    (activeTab === 'memories' ? memoriesQuery.isLoading : false) ||
    (['all', 'favorites', 'archive'].includes(activeTab) ? photosQuery.isLoading : false);

  const activeFilterPersonIds = [...includePersonIds, ...excludePersonIds];
  const filteredPersonSuggestions = persons.filter((p) => {
    const name = p.name ?? 'Unknown person';
    return (
      !activeFilterPersonIds.includes(p.id) &&
      name.toLowerCase().includes(personFilterSearch.toLowerCase())
    );
  });


  const railPanels: RailPanel[] = [
    {
      id: 'info',
      title: 'Photo info',
      icon: <Info size={14} />,
      side: 'right',
      tour: 'photos-info',
      content: selectedItem ? (
        <PhotoInfoPanel
          photo={selectedItem.photo}
          motion={selectedItem.motion}
          isMotionPhoto={selectedItem.isMotionPhoto}
          subtype={selectedItem.subtype}
        />
      ) : (
        <p className={styles.panelEmpty}>Choose Info on a photo to see its details here.</p>
      ),
    },
    {
      id: 'person',
      title: selectedPerson?.name || 'Person',
      icon: <Users size={14} />,
      side: 'right',
      content: selectedPerson ? (
        <PersonPhotosPanel
          person={selectedPerson}
          allPersons={persons}
          onPersonUpdated={(updated) => {
            setSelectedPerson(updated);
            queryClient.invalidateQueries({ queryKey: ['persons'] });
          }}
          onPersonDeleted={() => {
            setSelectedPerson(null);
            queryClient.invalidateQueries({ queryKey: ['persons'] });
          }}
        />
      ) : (
        <p className={styles.panelEmpty}>Pick a person under People to see their photos here.</p>
      ),
    },
    { id: 'suggestions', title: 'Suggestions', icon: <Sparkles size={14} />, side: 'right', content: <SuggestionsPanel /> },
  ];
  return (
    <PanelRail
      panels={railPanels}
      sides={PHOTO_SIDES}
      layout={panels.layout}
      onLayoutChange={(next) => {
        panels.setLayout(next);
        // Collapsing info or a person clears that selection, as closing the panel did.
        const open = (id: string) => !!next.floating[id] || next.rails.right?.expanded === id;
        if (selectedItem && !open('info')) setSelectedItem(null);
        if (selectedPerson && !open('person')) setSelectedPerson(null);
      }}
      className={styles.panelHost}
    >
    <div className={styles.scroller}>
    <div className={styles.page}>
      <input
        ref={uploadInputRef}
        type="file"
        accept="image/*,video/*,.heic,.heif,.raw,.cr2,.nef,.arw,.dng"
        multiple
        style={{ display: 'none' }}
        onChange={handleFileInput}
      />

      <div className={styles.header}>
        <Heading level={1} size="xl">Photos</Heading>
        <div className={styles.headerActions}>
          {uploadProgress !== null && (
            <span style={{ fontSize: 'var(--font-size-sm)', color: 'var(--color-text-secondary)' }}>
              Uploading {uploadProgress}%
            </span>
          )}
          <div style={{ position: 'relative', display: 'inline-flex' }}>
            <Button
              variant="secondary"
              onClick={() => panels.toggle('suggestions')}
              icon={<Sparkles size={16} />}
            >
              Suggestions
            </Button>
            <SuggestionsBadge />
          </div>
          <Button
            variant="secondary"
            data-tour="photos-upload"
            onClick={() => setShowUploadModal(true)}
            disabled={uploadMutation.isPending}
            icon={<Upload size={16} />}
          >
            Upload
          </Button>
        </div>
      </div>

      {uploadError && (
        <div className={styles.errorBanner}>
          {uploadError}
          <button onClick={() => setUploadError(null)} style={{ background: 'none', border: 'none', cursor: 'pointer', color: 'inherit' }}>
            <X size={16} />
          </button>
        </div>
      )}

      <div className={styles.filterTabs}>
        {/* Grouped only so the guided tour can point at Favorites and Archive, and at Albums,
            People and Memories, as one each; the groups are `display: contents`. */}
        {([['all'], ['favorites', 'archive'], ['albums', 'people', 'memories']] as FilterTab[][]).map((group) => {
          const tabs = group.map((tab) => (
            <button
              key={tab}
              className={`${styles.filterTab} ${activeTab === tab ? styles.filterTabActive : ''}`}
              onClick={() => {
                setActiveTab(tab);
                if (tab !== 'all') {
                  setIncludePersonIds([]);
                  setExcludePersonIds([]);
                  setPersonFilterOpen(false);
                }
              }}
            >
              {tab === 'all' && 'All Photos'}
              {tab === 'favorites' && 'Favorites'}
              {tab === 'archive' && 'Archive'}
              {tab === 'albums' && 'Albums'}
              {tab === 'people' && 'People'}
              {tab === 'memories' && 'Memories'}
            </button>
          ));
          if (group[0] === 'all') return tabs;
          return (
            <span key={group[0]} className={styles.tourGroup} data-tour={group[0] === 'favorites' ? 'photos-keep' : 'photos-collections'}>
              {tabs}
            </span>
          );
        })}
      </div>

      {activeTab === 'all' && persons.length > 0 && (
        <div className={styles.filterBar}>
          <div className={styles.filterBarLeft}>
            {includePersonIds.map((pid) => {
              const p = persons.find((p) => p.id === pid);
              return (
                <span key={pid} className={styles.filterChip}>
                  <Users size={12} />
                  {p?.name ?? 'Unknown person'}
                  <button
                    className={styles.filterChipRemove}
                    onClick={() => setIncludePersonIds((ids) => ids.filter((id) => id !== pid))}
                    aria-label="Remove filter"
                    title="Remove"
                  >
                    <X size={11} />
                  </button>
                </span>
              );
            })}
            {excludePersonIds.map((pid) => {
              const p = persons.find((p) => p.id === pid);
              return (
                <span key={pid} className={styles.filterChip} style={{ opacity: 0.65, textDecoration: 'line-through' }} title="Excluding this person">
                  <Users size={12} />
                  {p?.name ?? 'Unknown person'}
                  <button
                    className={styles.filterChipRemove}
                    onClick={() => setExcludePersonIds((ids) => ids.filter((id) => id !== pid))}
                    aria-label="Remove exclusion filter"
                  >
                    <X size={11} />
                  </button>
                </span>
              );
            })}
            {(includePersonIds.length > 0 || excludePersonIds.length > 0) && (
              <button
                className={styles.clearFiltersBtn}
                onClick={() => { setIncludePersonIds([]); setExcludePersonIds([]); }}
              >
                Clear
              </button>
            )}
          </div>

          <div className={styles.personFilterDropdown} ref={personFilterRef}>
            <button
              className={styles.filterDropdownTrigger}
              onClick={() => {
                setPersonFilterOpen((v) => !v);
                setPersonFilterSearch('');
              }}
            >
              <Users size={14} />
              People
              <ChevronDown size={13} />
            </button>

            {personFilterOpen && (
              <div className={styles.filterDropdownMenu}>
                <input
                  autoFocus
                  className={styles.filterDropdownSearch}
                  placeholder="Search people..."
                  value={personFilterSearch}
                  onChange={(e) => setPersonFilterSearch(e.target.value)}
                />
                <div className={styles.filterDropdownList}>
                  {filteredPersonSuggestions.length === 0 ? (
                    <div className={styles.filterDropdownEmpty}>No matches</div>
                  ) : (
                    filteredPersonSuggestions.map((p) => {
                      const src =
                        p.coverThumbnail && p.coverThumbnailMimeType
                          ? `data:${p.coverThumbnailMimeType};base64,${p.coverThumbnail}`
                          : null;
                      return (
                        <div key={p.id} style={{ display: 'flex', gap: 0 }}>
                          <button
                            className={styles.filterDropdownItem}
                            style={{ flex: 1 }}
                            onClick={() => {
                              setIncludePersonIds((ids) => [...ids, p.id]);
                              setPersonFilterOpen(false);
                              setPersonFilterSearch('');
                            }}
                          >
                            {src ? (
                              <img src={src} alt="" className={styles.filterDropdownAvatar} />
                            ) : (
                              <div className={styles.filterDropdownAvatarPlaceholder}>
                                <Users size={12} />
                              </div>
                            )}
                            <span>{p.name ?? 'Unknown person'}</span>
                          </button>
                          <button
                            title="Exclude this person"
                            style={{ padding: '0 var(--space-2)', border: 'none', background: 'none', cursor: 'pointer', color: 'var(--color-text-secondary)', fontSize: 'var(--font-size-xs)' }}
                            onClick={() => {
                              setExcludePersonIds((ids) => [...ids, p.id]);
                              setPersonFilterOpen(false);
                              setPersonFilterSearch('');
                            }}
                          >
                            not
                          </button>
                        </div>
                      );
                    })
                  )}
                </div>
              </div>
            )}
          </div>
        </div>
      )}

      {isLoading ? (
        <div style={{ display: 'flex', justifyContent: 'center', padding: 'var(--space-16)' }}>
          <Spinner size="lg" />
        </div>
      ) : activeTab === 'memories' ? (
        <div className={styles.memoriesSection}>
          {memories.length === 0 ? (
            <div className={styles.emptyState}>
              <Sparkles size={48} className={styles.emptyIcon} />
              <p>No memories yet. Photos with dates from past years will appear here.</p>
            </div>
          ) : (
            memories.map((memory: MemoryYear) => (
              <div key={memory.year} className={styles.memoriesYear}>
                <p className={styles.memoriesYearTitle}>{memory.year}</p>
                <div className={styles.memoriesPhotoRow}>
                  {memory.photos.map((p) => {
                    const thumbSrc = `/api/v1/photos/${p.id}/thumbnail`;
                    return (
                      <div key={p.id} className={styles.memoriesThumb}>
                        <StoredImage src={thumbSrc} alt="" loading="lazy" />
                      </div>
                    );
                  })}
                </div>
              </div>
            ))
          )}
        </div>
      ) : activeTab === 'people' ? (
        <div className={styles.peopleSection}>
          {persons.length === 0 ? (
            <div className={styles.emptyState}>
              <Users size={48} className={styles.emptyIcon} />
              <p>No people detected yet. Upload photos and face detection will group them here.</p>
            </div>
          ) : (
            <div className={styles.personGrid}>
              {persons.map((person) => (
                <PersonCard
                  key={person.id}
                  person={person}
                  onClick={() => setSelectedPerson((prev) => prev?.id === person.id ? null : person)}
                />
              ))}
            </div>
          )}
        </div>
      ) : activeTab === 'albums' ? (
        <div className={styles.albumsSection}>
          <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 'var(--space-2)' }}>
            {showNewAlbum ? (
              <>
                <input
                  autoFocus
                  value={newAlbumTitle}
                  onChange={(e) => setNewAlbumTitle(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' && newAlbumTitle.trim()) createAlbumMutation.mutate();
                    if (e.key === 'Escape') setShowNewAlbum(false);
                  }}
                  placeholder="Album title"
                  style={{ padding: 'var(--space-1) var(--space-2)', borderRadius: 'var(--radius-md)', border: '1px solid var(--color-border)', fontSize: 'var(--font-size-sm)' }}
                />
                <Button
                  onClick={() => createAlbumMutation.mutate()}
                  disabled={!newAlbumTitle.trim() || createAlbumMutation.isPending}
                >
                  Create
                </Button>
                <Button variant="ghost" onClick={() => setShowNewAlbum(false)}>
                  Cancel
                </Button>
              </>
            ) : (
              <Button icon={<Plus size={16} />} onClick={() => setShowNewAlbum(true)}>
                New Album
              </Button>
            )}
          </div>

          {albums.length === 0 ? (
            <div className={styles.emptyState}>
              <FolderOpen size={48} className={styles.emptyIcon} />
              <p>No albums yet. Create one to organize your photos.</p>
            </div>
          ) : (
            <div className={styles.albumGrid}>
              {albums.map((album) => (
                <AlbumCard key={album.id} album={album} />
              ))}
            </div>
          )}
        </div>
      ) : items.length === 0 ? (
        <div
          className={styles.uploadZone}
          onClick={() => uploadInputRef.current?.click()}
          role="button"
          tabIndex={0}
          onKeyDown={(e) => e.key === 'Enter' && uploadInputRef.current?.click()}
        >
          <ImageIcon size={48} className={styles.emptyIcon} />
          <p className={styles.uploadZoneText}>
            {activeTab === 'favorites'
              ? 'No starred photos yet. Star photos to see them here.'
              : activeTab === 'archive'
              ? 'No archived photos.'
              : 'Drop photos here or click to upload'}
          </p>
          {activeTab === 'all' && (
            <Button icon={<Upload size={16} />}>Upload Photos</Button>
          )}
        </div>
      ) : (
        <div className={styles.photoGrid}>
          {items.map((item, i) => (
            <PhotoCard
              key={item.photo.id}
              item={item}
              tour={i === 0 ? 'photos-photo' : undefined}
              onStar={(p) => starMutation.mutate(p)}
              onArchive={(p) => archiveMutation.mutate(p)}
              onTrash={(p) => trashMutation.mutate(p)}
              onInfo={(next) =>
                setSelectedItem((prev) => (prev?.photo.id === next.photo.id ? null : next))
              }
              onPreview={(p) => openPreview(p)}
            />
          ))}
        </div>
      )}


      <Modal open={showUploadModal} onClose={() => setShowUploadModal(false)} size="md">
        <ModalHeader title="Upload files" onClose={() => setShowUploadModal(false)} />
        <ModalBody>
          <div
            className={`${styles.modalDropZone} ${isDraggingOver ? styles.modalDropZoneActive : ''}`}
            onClick={() => uploadInputRef.current?.click()}
            onDragOver={(e) => { e.preventDefault(); setIsDraggingOver(true); }}
            onDragLeave={() => setIsDraggingOver(false)}
            onDrop={handleDrop}
            role="button"
            tabIndex={0}
            onKeyDown={(e) => e.key === 'Enter' && uploadInputRef.current?.click()}
          >
            <Upload size={36} className={styles.modalDropIcon} />
            <p className={styles.modalDropText}>Drag &amp; drop files here</p>
            <p className={styles.modalDropHint}>or click to browse &middot; up to 10 GB per file</p>
          </div>
        </ModalBody>
      </Modal>
    </div>
    </div>
    </PanelRail>
  );
}
