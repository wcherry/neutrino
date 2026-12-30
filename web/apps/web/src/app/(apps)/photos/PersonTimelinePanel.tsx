'use client';

import React from 'react';
import { StoredImage } from '@neutrino/ui';
import { Image as ImageIcon } from 'lucide-react';
import { storageApi, type PhotoResponse } from '@/lib/api';
import { timeline, type PersonView } from '@/lib/people/view';
import styles from './PersonTimelinePanel.module.css';

function isImageMime(mime: string) {
  return mime.startsWith('image/');
}

function TimelinePhoto({ photo }: { photo: PhotoResponse }) {
  const src = storageApi.getThumbnailUrl(photo.thumbnailUrl);

  return (
    <div className={styles.timelinePhoto} title={photo.fileName}>
      {src || isImageMime(photo.mimeType) ? (
        <StoredImage
          src={src ?? photo.contentUrl}
          alt={photo.fileName}
          className={styles.timelinePhotoImg}
          loading="lazy"
        />
      ) : (
        <div className={styles.timelinePhotoPlaceholder}>
          <ImageIcon size={18} />
        </div>
      )}
    </div>
  );
}

export function PersonTimelinePanel({ person }: { person: PersonView }) {
  const groups = timeline(person);

  return (
    <div className={styles.timeline}>
      {groups.map((group) => (
        <div key={group.month} className={styles.timelineGroup}>
          <h4 className={styles.timelineGroupLabel}>{group.label}</h4>
          <div className={styles.timelinePhotoGrid}>
            {group.photos.map((photo) => (
              <TimelinePhoto key={photo.id} photo={photo} />
            ))}
          </div>
        </div>
      ))}
    </div>
  );
}
