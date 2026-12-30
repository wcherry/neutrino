import type * as Leaflet from 'leaflet';
import icon from 'leaflet/dist/images/marker-icon.png';
import icon2x from 'leaflet/dist/images/marker-icon-2x.png';
import shadow from 'leaflet/dist/images/marker-shadow.png';

/** Points Leaflet's default marker at our own copies; the paths it guesses don't survive bundling. */
export function bundleMarkers(L: typeof Leaflet): void {
  delete (L.Icon.Default.prototype as unknown as Record<string, unknown>)._getIconUrl;
  L.Icon.Default.mergeOptions({
    iconUrl: icon.src,
    iconRetinaUrl: icon2x.src,
    shadowUrl: shadow.src,
  });
}
