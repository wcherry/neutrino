'use client';

import React, { useEffect, useRef } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Heading, Spinner } from '@neutrino/ui';
import { MapPin } from 'lucide-react';
import { photosApi, type MapPhotoItem } from '@/lib/api';
import 'leaflet/dist/leaflet.css';
import { loadStoredImage } from '@neutrino/api-drive';
import { bundleMarkers } from '@/lib/leafletIcons';
import styles from './page.module.css';

function formatDate(iso: string | null): string {
  if (!iso) return '';
  return new Date(iso).toLocaleDateString(undefined, {
    year: 'numeric',
    month: 'short',
    day: 'numeric',
  });
}

function PhotoMap({ items }: { items: MapPhotoItem[] }) {
  const mapRef = useRef<HTMLDivElement>(null);
  const leafletMapRef = useRef<any>(null);

  useEffect(() => {
    if (!mapRef.current || items.length === 0) return;

    // Dynamically import leaflet to avoid SSR issues
    import('leaflet').then((L) => {
      if (!mapRef.current) return;

      bundleMarkers(L);

      if (leafletMapRef.current) {
        leafletMapRef.current.remove();
        leafletMapRef.current = null;
      }

      const map = L.map(mapRef.current).setView([0, 0], 2);
      leafletMapRef.current = map;

      L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', {
        attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors',
      }).addTo(map);

      const bounds: [number, number][] = [];

      items.forEach((item) => {
        const popup = document.createElement('div');
        popup.className = styles.popup;
        const thumb = document.createElement('img');
        thumb.className = styles.popupThumb;
        thumb.alt = '';
        thumb.style.display = 'none';
        const date = document.createElement('div');
        date.className = styles.popupDate;
        date.textContent = formatDate(item.captureDate);
        popup.append(thumb, date);
        L.marker([item.latitude, item.longitude])
          .addTo(map)
          .bindPopup(popup)
          .on('popupopen', async () => {
            if (!item.thumbnailUrl || thumb.src) return;
            const src = await Promise.resolve(loadStoredImage(item.thumbnailUrl)).catch(() => null);
            if (!src) return;
            thumb.src = src;
            thumb.style.display = '';
          });
        bounds.push([item.latitude, item.longitude]);
      });

      if (bounds.length > 0) {
        map.fitBounds(bounds, { padding: [40, 40] });
      }
    });

    return () => {
      if (leafletMapRef.current) {
        leafletMapRef.current.remove();
        leafletMapRef.current = null;
      }
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [items]);

  return <div ref={mapRef} className={styles.mapEl} />;
}

export default function PhotoMapPage() {
  const { data, isLoading } = useQuery({
    queryKey: ['photos-map'],
    queryFn: () => photosApi.getMap(),
  });

  const items = data?.items ?? [];

  return (
    <div className={styles.page}>
      <div className={styles.header}>
        <MapPin size={20} />
        <Heading level={1} size="xl">Photo Map</Heading>
        {!isLoading && (
          <span style={{ fontSize: 'var(--font-size-sm)', color: 'var(--color-text-secondary)' }}>
            {items.length} photo{items.length !== 1 ? 's' : ''} with location
          </span>
        )}
      </div>

      <div className={styles.mapContainer}>
        {isLoading ? (
          <div className={styles.empty}>
            <Spinner size="lg" />
          </div>
        ) : items.length === 0 ? (
          <div className={styles.empty}>
            <MapPin size={48} />
            <p>No photos with GPS data found.</p>
            <p style={{ fontSize: 'var(--font-size-sm)' }}>
              Photos with location metadata will appear here.
            </p>
          </div>
        ) : (
          <PhotoMap items={items} />
        )}
      </div>
    </div>
  );
}
