'use client';

import React from 'react';
import { StoredImage } from '@neutrino/ui';
import { Users } from 'lucide-react';
import { storageApi } from '@/lib/api';
import type { FaceView } from '@/lib/people/view';
import styles from './FaceCrop.module.css';

/** How much of the picture around the face is shown, as a multiple of the face. */
const ROOM = 1.5;

/** Where the picture goes behind a square window so that the face fills it. In percent of the window. */
export function cropStyle({ box, ratio }: Pick<FaceView, 'box' | 'ratio'>): React.CSSProperties {
  // Everything is measured in picture heights. Never wider than the picture's shorter side.
  const side = Math.min(Math.max(box.w * ratio, box.h) * ROOM, ratio, 1);
  const within = (centre: number, size: number) => Math.min(Math.max(centre - side / 2, 0), size - side);
  const percent = (n: number) => `${(n / side) * 100}%`;
  return {
    width: percent(ratio),
    height: percent(1),
    left: percent(-within((box.x + box.w / 2) * ratio, ratio)),
    top: percent(-within(box.y + box.h / 2, 1)),
  };
}

/** Somebody's face, cut out of the photo's own preview: no picture of it is kept anywhere. */
export function FaceCrop({ face, className, alt = '' }: { face?: FaceView; className?: string; alt?: string }) {
  const src = face && storageApi.getThumbnailUrl(face.photo.thumbnailUrl);
  return (
    <span className={`${styles.window} ${className ?? ''}`}>
      {src ? (
        <StoredImage src={src} alt={alt} loading="lazy" className={styles.picture} style={cropStyle(face)} />
      ) : (
        <Users size={14} aria-hidden />
      )}
    </span>
  );
}
