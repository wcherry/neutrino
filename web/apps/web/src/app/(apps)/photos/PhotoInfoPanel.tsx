'use client';

import React, { useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import {
  Image as ImageIcon,
  Video,
  Calendar,
  HardDrive,
  Tag,
  Aperture,
  Camera,
  MapPin,
  Sun,
  Users,
  Film,
} from 'lucide-react';
import { Text, Heading, Button, StoredImage } from '@neutrino/ui';
import { facesApi, storageApi, type PhotoResponse } from '@/lib/api';
import type { MotionPhotoSubtype } from '@neutrino/api-photos';
import { LocationMap } from './LocationMap';
import dynamic from 'next/dynamic';
import { useKeyPhotoTarget } from './useKeyPhotoTarget';
import { invalidateAfterKeyPhoto } from './invalidateKeyPhoto';

// Loaded when the action is used, not with the library (`route-budgets.json`).
const KeyPhotoDialog = dynamic(() => import('./KeyPhotoDialog').then((m) => m.KeyPhotoDialog), { ssr: false });
import styles from './PhotoInfoPanel.module.css';

function formatFileSize(bytes: number): string {
  if (bytes <= 0) return '—';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

function formatDate(iso: string): string {
  return new Date(iso).toLocaleString('en-US', {
    month: 'short',
    day: 'numeric',
    year: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
  });
}

function formatFNumber(f: number): string {
  return `f/${f % 1 === 0 ? f.toFixed(0) : f.toFixed(1)}`;
}

function formatFocalLength(mm: number): string {
  return `${mm % 1 === 0 ? mm.toFixed(0) : mm.toFixed(1)} mm`;
}

interface Props {
  photo: PhotoResponse;
  /** The motion half held in a separate file, when the library found one. */
  motion?: PhotoResponse | null;
  /** True for a motion photo, whether or not both halves are present. */
  isMotionPhoto?: boolean;
  /** Which flavour it is, so the panel can name it the way its platform does. */
  subtype?: MotionPhotoSubtype | null;
}

export function PhotoInfoPanel({
  photo,
  motion = null,
  isMotionPhoto = false,
  subtype = null,
}: Props) {
  const meta = photo.metadata;
  const exif = meta?.exif;
  const motionPhoto = meta?.motionPhoto ?? null;
  const kind = subtype === 'motion_photo_google' ? 'Motion Photo' : 'Live Photo';

  const facesQuery = useQuery({
    queryKey: ['faces', photo.id],
    queryFn: () => facesApi.listFaces(photo.id),
    staleTime: 60_000,
    // A picture with no photo record has no faces to list, and its id is a
    // Drive file id the faces route does not know.
    enabled: photo.mimeType.startsWith('image/') && !photo.isDriveOnly,
  });
  const faces = facesQuery.data?.faces ?? [];

  // Choose Key Photo (issue #317): an Apple Live Photo with its clip, that the
  // user may edit. The hook answers null for anything else.
  const queryClient = useQueryClient();
  const isAppleLive = subtype === 'live_photo_apple' && motion !== null && photo.mimeType.startsWith('image/');
  const keyPhotoTarget = useKeyPhotoTarget(isAppleLive ? photo.fileId : null).data ?? null;
  const [choosingKeyPhoto, setChoosingKeyPhoto] = useState(false);

  const thumbnailSrc = storageApi.getThumbnailUrl(photo.thumbnailUrl);
  const isVideo = photo.mimeType.startsWith('video/');
  const ext = photo.fileName.includes('.')
    ? photo.fileName.split('.').pop()!.toUpperCase()
    : 'Unknown';

  return (
    <div className={styles.panel}>

      <div className={styles.preview}>
        {thumbnailSrc ? (
          <StoredImage
            src={thumbnailSrc}
            alt={photo.fileName}
            className={styles.previewImg}
          />
        ) : (
          <div className={styles.previewPlaceholder}>
            {isVideo ? <Video size={40} strokeWidth={1} /> : <ImageIcon size={40} strokeWidth={1} />}
          </div>
        )}
      </div>

      <Text weight="medium" size="sm" truncate>
        {photo.fileName}
      </Text>

      {keyPhotoTarget && (
        <div className={styles.section}>
          <Button variant="secondary" size="sm" icon={<Film size={14} />} onClick={() => setChoosingKeyPhoto(true)}>
            Choose Key Photo
          </Button>
          {choosingKeyPhoto && (
            <KeyPhotoDialog
              open
              mode="apply"
              target={keyPhotoTarget}
              onClose={() => setChoosingKeyPhoto(false)}
              onChanged={() => invalidateAfterKeyPhoto(queryClient)}
            />
          )}
        </div>
      )}

      {/* Faces */}
      {photo.mimeType.startsWith('image/') && (
        <div className={styles.section}>
          <div className={styles.sectionHeader}>
            <Text size="xs" color="muted" weight="semibold">Faces</Text>
            {faces.length > 0 && (
              <span className={styles.badge}>{faces.length}</span>
            )}
          </div>
          {facesQuery.isLoading ? (
            <Text size="xs" color="muted">Detecting…</Text>
          ) : faces.length === 0 ? (
            <Text size="xs" color="muted">No faces detected</Text>
          ) : (
            <div className={styles.facesGrid}>
              {faces.map((face) => {
                const src = face.thumbnail && face.thumbnailMimeType
                  ? `data:${face.thumbnailMimeType};base64,${face.thumbnail}`
                  : null;
                const pct = Math.round((face.boundingBox?.confidence ?? 0) * 100);
                return (
                  <div
                    key={face.id}
                    className={styles.faceThumb}
                    title={`${pct}% confidence`}
                  >
                    {src ? (
                      <img src={src} alt="Detected face" className={styles.faceThumbImg} />
                    ) : (
                      <div className={styles.faceThumbPlaceholder}>
                        <Users size={16} />
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </div>
      )}

      {/* Details */}
      <div className={styles.section}>
        <Text size="xs" color="muted" weight="semibold">Details</Text>
        <dl className={styles.list}>
          {meta?.width && meta?.height && (
            <div className={styles.row}>
              <dt><ImageIcon size={13} />Dimensions</dt>
              <dd>{meta.width} × {meta.height}</dd>
            </div>
          )}
          <div className={styles.row}>
            <dt><HardDrive size={13} />Size</dt>
            <dd>{formatFileSize(photo.sizeBytes)}</dd>
          </div>
          <div className={styles.row}>
            <dt><Tag size={13} />Type</dt>
            <dd>{isMotionPhoto ? `${kind} (${ext})` : ext}</dd>
          </div>
          {motion && (
            <div className={styles.row}>
              <dt><Video size={13} />Motion</dt>
              <dd>{motion.fileName} · {formatFileSize(motion.sizeBytes)}</dd>
            </div>
          )}
          {!motion && motionPhoto?.embedded && (
            <div className={styles.row}>
              <dt><Video size={13} />Motion</dt>
              <dd>Embedded · {formatFileSize(motionPhoto.embedded.length)}</dd>
            </div>
          )}
          {/* Why this is a photo and not a video — the diagnostic issue #156 asked for. */}
          {motionPhoto && (
            <div className={styles.row}>
              <dt><Tag size={13} />Detected by</dt>
              <dd>{motionPhoto.signal}</dd>
            </div>
          )}
          {photo.captureDate && (
            <div className={styles.row}>
              <dt><Calendar size={13} />Captured</dt>
              <dd>{formatDate(photo.captureDate)}</dd>
            </div>
          )}
          <div className={styles.row}>
            <dt><Calendar size={13} />Added</dt>
            <dd>{formatDate(photo.createdAt)}</dd>
          </div>
        </dl>
      </div>

      {/* Camera / EXIF */}
      {exif && (exif.make || exif.model || exif.exposureTime || exif.fNumber || exif.iso || exif.focalLength) && (
        <div className={styles.section}>
          <Text size="xs" color="muted" weight="semibold">Camera</Text>
          <dl className={styles.list}>
            {(exif.make || exif.model) && (
              <div className={styles.row}>
                <dt><Camera size={13} />Camera</dt>
                <dd>{[exif.make, exif.model].filter(Boolean).join(' ')}</dd>
              </div>
            )}
            {exif.exposureTime && (
              <div className={styles.row}>
                <dt><Sun size={13} />Exposure</dt>
                <dd>{exif.exposureTime} s</dd>
              </div>
            )}
            {exif.fNumber != null && (
              <div className={styles.row}>
                <dt><Aperture size={13} />Aperture</dt>
                <dd>{formatFNumber(exif.fNumber)}</dd>
              </div>
            )}
            {exif.iso != null && (
              <div className={styles.row}>
                <dt><Sun size={13} />ISO</dt>
                <dd>{exif.iso}</dd>
              </div>
            )}
            {exif.focalLength != null && (
              <div className={styles.row}>
                <dt><Camera size={13} />Focal length</dt>
                <dd>{formatFocalLength(exif.focalLength)}</dd>
              </div>
            )}
          </dl>
        </div>
      )}

      {/* Location */}
      {exif?.gpsLatitude != null && exif?.gpsLongitude != null && (
        <div className={styles.section}>
          <Text size="xs" color="muted" weight="semibold">Location</Text>
          <LocationMap lat={exif.gpsLatitude} lng={exif.gpsLongitude} />
          <dl className={styles.list}>
            <div className={styles.row}>
              <dt><MapPin size={13} />Coordinates</dt>
              <dd>
                {exif.gpsLatitude.toFixed(5)}, {exif.gpsLongitude.toFixed(5)}
              </dd>
            </div>
          </dl>
        </div>
      )}

      {/* MIME type */}
      <div className={styles.section}>
        <Text size="xs" color="muted" weight="semibold">MIME type</Text>
        <Text size="xs" color="muted">{photo.mimeType}</Text>
      </div>
    </div>
  );
}
