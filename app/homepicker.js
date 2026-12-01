// A map for marking homes by hand, for timelines where none can be detected.
// The chosen places are handed back to the caller and never stored.

import * as maplibregl from './vendor/maplibre-gl.mjs';
import { loadStyle } from './themes.js';

// Hiding only works when the mark is within 400 m of the real home, so marking needs
// a close view. Clicking a wider one zooms in instead.
const MARK_ZOOM = 14;

export class HomePicker {
  /** el: the page's elements by id. */
  constructor(el) {
    this.el = el;
    this.markers = [];
    this.finish = null;
    el.homeSave.addEventListener('click', () => el.homeDialog.close('save'));
    el.homeCancel.addEventListener('click', () => el.homeDialog.close('cancel'));
    el.homeDialog.addEventListener('close', () => this.finish?.());
  }

  /** Resolves to the marked [{ lat, lng }], or to null when cancelled. */
  async choose(homes, start) {
    const { homeDialog, homeMap, homeHelp } = this.el;
    homeDialog.returnValue = ''; // Esc leaves the previous value in place
    homeDialog.showModal();
    const closed = new Promise((resolve) => {
      this.finish = resolve;
    });
    maplibregl.restoreNow(); // the video map stops the clock that all maps share

    const center = homes[0] ?? start;
    this.map = new maplibregl.Map({
      container: homeMap,
      style: { version: 8, sources: {}, layers: [] },
      center: [center.lng, center.lat],
      zoom: homes.length ? MARK_ZOOM + 1 : 11,
      maxZoom: 19,
      dragRotate: false,
      pitchWithRotate: false,
      touchPitch: false,
      localIdeographFontFamily: 'Pretendard, "Malgun Gothic", system-ui, sans-serif',
    });
    const { map } = this;
    map.touchZoomRotate.disableRotation();
    map.addControl(new maplibregl.NavigationControl({ showCompass: false }));
    map.on('click', (e) => {
      if (map.getZoom() >= MARK_ZOOM) this.add(e.lngLat);
      else map.easeTo({ center: e.lngLat, zoom: MARK_ZOOM + 1.5 });
    });
    const help = () => {
      homeHelp.textContent =
        map.getZoom() >= MARK_ZOOM
          ? '집을 정확히 누르세요. 여러 곳도 표시할 수 있고, 표시를 다시 누르면 지워져요.'
          : '지도를 움직여 집 근처를 누르세요. 먼저 확대한 다음 표시할 수 있어요.';
    };
    map.on('zoom', help);
    help();
    for (const h of homes) this.add(h);

    loadStyle('color').then(({ style, ok }) => {
      if (this.map !== map) return; // closed while the style was loading
      map.setStyle(style);
      if (!ok) {
        map.off('zoom', help);
        homeHelp.textContent = '지도를 불러오지 못했어요. 인터넷 연결을 확인한 뒤 다시 열어 주세요.';
      }
    });

    await closed;
    const chosen = this.markers.map((m) => m.getLngLat()).map(({ lat, lng }) => ({ lat, lng }));
    this.markers = [];
    this.map = null;
    map.remove();
    return homeDialog.returnValue === 'save' ? chosen : null;
  }

  add(lngLat) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'home-mark';
    button.textContent = '🏠';
    button.setAttribute('aria-label', '집 표시 지우기');
    const marker = new maplibregl.Marker({ element: button }).setLngLat(lngLat).addTo(this.map);
    this.markers.push(marker);
    button.addEventListener('click', (e) => {
      e.stopPropagation(); // not a click on the map below
      marker.remove();
      this.markers = this.markers.filter((m) => m !== marker);
    });
  }
}
