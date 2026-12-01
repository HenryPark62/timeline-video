// Map styles. None of these need an API key. To use another provider, add an entry with
// either `url` (a MapLibre style) or `raster` (an XYZ tile URL that allows CORS).
// Look at the actual tiles when adding one: CARTO, for example, now answers keyless
// requests with HTTP 200 and an "API KEY REQUIRED" picture.

const OSM = '© OpenStreetMap · OpenMapTiles · OpenFreeMap';

export const THEMES = {
  light: {
    name: '밝게',
    url: 'https://tiles.openfreemap.org/styles/positron',
    credit: OSM,
    dark: false,
    background: '#f2f3f0',
  },
  color: {
    name: '컬러',
    url: 'https://tiles.openfreemap.org/styles/liberty',
    credit: OSM,
    dark: false,
    background: '#f8f4f0',
  },
  dark: {
    name: '어둡게',
    url: 'https://tiles.openfreemap.org/styles/dark',
    credit: OSM,
    dark: true,
    background: '#0c0c0c',
  },
  satellite: {
    name: '위성 (비상업용)',
    raster: 'https://tiles.maps.eox.at/wmts/1.0.0/s2cloudless-2020_3857/default/g/{z}/{y}/{x}.jpg',
    maxzoom: 14,
    // CC BY-NC-SA 4.0: non-commercial use only, and this credit is required.
    credit: 'Sentinel-2 cloudless (s2maps.eu) by EOX · Contains modified Copernicus Sentinel data 2020',
    dark: true,
    background: '#0b1a2b',
  },
};

const blankStyle = (theme) => ({
  version: 8,
  sources: {},
  layers: [{ id: 'background', type: 'background', paint: { 'background-color': theme.background } }],
});

/** Korean labels where OpenStreetMap has them, and no shop / restaurant clutter. */
function localize(style) {
  for (const layer of style.layers) {
    const field = layer.layout?.['text-field'];
    if (field && JSON.stringify(field).includes('name')) {
      layer.layout['text-field'] = ['coalesce', ['get', 'name:ko'], ['get', 'name:latin'], ['get', 'name']];
    }
  }
  style.layers = style.layers.filter((l) => !l.id.startsWith('poi'));
  return style;
}

/** Returns { style, ok }. Without a connection the map is a plain background. */
export async function loadStyle(id) {
  const theme = THEMES[id];
  if (theme.raster) {
    const style = blankStyle(theme);
    style.sources.tiles = {
      type: 'raster',
      tiles: [theme.raster],
      tileSize: 128, // half of the real 256 px, to stay sharp at 2x pixel density
      maxzoom: theme.maxzoom,
    };
    style.layers.push({ id: 'tiles', type: 'raster', source: 'tiles', paint: { 'raster-fade-duration': 0 } });
    return { style, ok: true };
  }
  try {
    const res = await fetch(theme.url);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const style = localize(await res.json());
    style.transition = { duration: 0, delay: 0 };
    return { style, ok: true };
  } catch (err) {
    console.error('Map style failed to load:', err);
    return { style: blankStyle(theme), ok: false };
  }
}
