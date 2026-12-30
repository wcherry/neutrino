'use client';

import { useEffect, useRef } from 'react';
import 'leaflet/dist/leaflet.css';
import { bundleMarkers } from '@/lib/leafletIcons';
import styles from './PhotoInfoPanel.module.css';

interface Props {
  lat: number;
  lng: number;
}

export function   LocationMap({ lat, lng }: Props) {
  const containerRef = useRef<HTMLDivElement>(null);
  const mapRef = useRef<import('leaflet').Map | null>(null);

  useEffect(() => {
    if (!containerRef.current || mapRef.current) return;

    import('leaflet').then((L) => {
      if (!containerRef.current || mapRef.current) return;

      bundleMarkers(L);

      const map = L.map(containerRef.current, { zoomControl: true, attributionControl: false }).setView([lat, lng], 13);

      L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', {
        attribution: '&copy; OpenStreetMap contributors',
      }).addTo(map);

      L.marker([lat, lng]).addTo(map);

      mapRef.current = map;
    });

    return () => {
      mapRef.current?.remove();
      mapRef.current = null;
    };
  }, [lat, lng]);

  return <div ref={containerRef} className={styles.map} />;
}
