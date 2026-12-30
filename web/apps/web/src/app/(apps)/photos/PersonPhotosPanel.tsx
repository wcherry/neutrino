'use client';

import React, { useState, useRef, useEffect } from 'react';
import { StoredImage } from '@neutrino/ui';
import { Image as ImageIcon, Pencil, Check, GitMerge, Trash2, Clock, FolderPlus, Link } from 'lucide-react';
import { storageApi } from '@/lib/api';
import { oftenSeenWith, type PersonView } from '@/lib/people/view';
import { FaceCrop } from './FaceCrop';
import { PersonTimelinePanel } from './PersonTimelinePanel';
import styles from './PersonPhotosPanel.module.css';

interface Props {
  person: PersonView;
  /** Everybody shown, for merging and for who is often in the same photos. */
  everybody: PersonView[];
  onRename: (name: string) => void;
  onMerge: (from: PersonView) => void;
  onRemoveFace: (faceId: string) => void;
  onAlbum: (album: boolean) => void;
}

/** A page of a big family's favourite would otherwise be a thousand previews. */
const MOST_FACES = 60;

type ActiveTab = 'photos' | 'timeline';

export function PersonPhotosPanel({ person, everybody, onRename, onMerge, onRemoveFace, onAlbum }: Props) {
  const [activeTab, setActiveTab] = useState<ActiveTab>('photos');

  // ── Rename state ──────────────────────────────────────────────────────────
  const [isRenaming, setIsRenaming] = useState(false);
  const [nameInput, setNameInput] = useState(person.name ?? '');
  const nameInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (isRenaming) nameInputRef.current?.focus();
  }, [isRenaming]);

  useEffect(() => {
    setNameInput(person.name ?? '');
  }, [person.name]);

  function commitRename() {
    const trimmed = nameInput.trim();
    if (trimmed && trimmed !== (person.name ?? '')) {
      onRename(trimmed);
    }
    setIsRenaming(false);
  }

  // ── Merge state ───────────────────────────────────────────────────────────
  const [showMerge, setShowMerge] = useState(false);
  const mergeTargets = everybody.filter((p) => p.id !== person.id);

  const photos = person.photos;
  const relationships = oftenSeenWith(person, everybody);

  return (
    <div className={styles.panel}>
      {/* Header */}
      <div className={styles.header}>
        <div className={styles.headerInfo}>
          <div className={styles.avatar}>
            <FaceCrop face={person.faces[0]} className={styles.avatarImg} />
          </div>
          <div className={styles.headerText}>
            {isRenaming ? (
              <div className={styles.renameRow}>
                <input
                  ref={nameInputRef}
                  className={styles.renameInput}
                  value={nameInput}
                  onChange={(e) => setNameInput(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') commitRename();
                    if (e.key === 'Escape') setIsRenaming(false);
                  }}
                  placeholder="Enter a name"
                  maxLength={80}
                />
                <button
                  className={styles.iconAction}
                  onClick={commitRename}
                  title="Save name"
                >
                  <Check size={13} />
                </button>
              </div>
            ) : (
              <div className={styles.renameRow}>
                <span className={styles.headerTitle}>
                  {person.name ?? 'Unknown person'}
                </span>
                <button
                  className={styles.iconAction}
                  onClick={() => setIsRenaming(true)}
                  title="Rename"
                >
                  <Pencil size={12} />
                </button>
              </div>
            )}
            <span className={styles.headerCount}>
              {photos.length} photo{photos.length !== 1 ? 's' : ''}
            </span>
          </div>
        </div>
        <div className={styles.headerActions}>
          {person.name && (
            <button
              className={styles.iconAction}
              onClick={() => onAlbum(!person.album)}
              aria-pressed={person.album}
              title={person.album ? 'Remove from Albums' : 'Show under Albums'}
            >
              <FolderPlus size={14} />
            </button>
          )}
          {mergeTargets.length > 0 && (
            <div className={styles.mergeWrapper}>
              <button
                className={styles.iconAction}
                onClick={() => setShowMerge((v) => !v)}
                title="Merge with another person"
              >
                <GitMerge size={14} />
              </button>
              {showMerge && (
                <div className={styles.mergeDropdown}>
                  <p className={styles.mergeLabel}>Merge with:</p>
                  {mergeTargets.map((target) => (
                    <button
                      key={target.id}
                      className={styles.mergeOption}
                      onClick={() => { setShowMerge(false); onMerge(target); }}
                    >
                      {target.name ?? 'Unknown person'}
                      <span className={styles.mergeOptionCount}>({target.photos.length})</span>
                    </button>
                  ))}
                </div>
              )}
            </div>
          )}
        </div>
      </div>

      {/* Faces strip */}
      {person.faces.length > 0 && (
        <div className={styles.facesSection}>
          <p className={styles.sectionLabel}>Faces</p>
          <div className={styles.facesStrip}>
            {person.faces.slice(0, MOST_FACES).map((face) => (
                <div key={face.id} className={styles.faceItem}>
                  <FaceCrop face={face} className={styles.faceThumb} />
                  <button
                    className={styles.faceRemoveBtn}
                    onClick={() => onRemoveFace(face.id)}
                    title="This is somebody else"
                  >
                    <Trash2 size={10} />
                  </button>
                </div>
            ))}
          </div>
        </div>
      )}

      {/* Relationships */}
      {relationships.length > 0 && (
        <div className={styles.facesSection}>
          <p className={styles.sectionLabel}><Link size={10} style={{ display: 'inline', verticalAlign: 'middle', marginRight: 4 }} />Often seen with</p>
          <div className={styles.relationshipsRow}>
            {relationships.map(({ person: other, photos: count }) => (
              <div key={other.id} className={styles.relationshipChip} title={`${count} shared photos`}>
                <FaceCrop face={other.faces[0]} className={styles.relationshipAvatar} />
                <span className={styles.relationshipName}>{other.name ?? 'Unknown'}</span>
                <span className={styles.relationshipCount}>{count}</span>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* Tab bar */}
      <div className={styles.tabBar}>
        <button
          className={`${styles.tab} ${activeTab === 'photos' ? styles.tabActive : ''}`}
          onClick={() => setActiveTab('photos')}
        >
          <ImageIcon size={13} />
          Photos
        </button>
        <button
          className={`${styles.tab} ${activeTab === 'timeline' ? styles.tabActive : ''}`}
          onClick={() => setActiveTab('timeline')}
        >
          <Clock size={13} />
          Timeline
        </button>
      </div>

      {/* Body */}
      <div className={styles.body}>
        {activeTab === 'timeline' ? (
          <PersonTimelinePanel person={person} />
        ) : photos.length === 0 ? (
          <p className={styles.hint}>No photos found</p>
        ) : (
          <div className={styles.grid}>
            {photos.map((photo) => {
              const src = storageApi.getThumbnailUrl(photo.thumbnailUrl);
              return (
                <div key={photo.id} className={styles.thumb}>
                  {src ? (
                    <StoredImage src={src} alt={photo.fileName} className={styles.thumbImg} />
                  ) : (
                    <div className={styles.thumbPlaceholder}>
                      <ImageIcon size={18} />
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
}
