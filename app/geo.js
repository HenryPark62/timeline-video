// Geographic helpers shared by the worker, the scene builder and the tests.

const R = 6371.0088; // km
const rad = Math.PI / 180;

export function haversine(lat1, lng1, lat2, lng2) {
  const dLat = (lat2 - lat1) * rad;
  const dLng = (lng2 - lng1) * rad;
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(lat1 * rad) * Math.cos(lat2 * rad) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(a)));
}

// Web-mercator in world units (0..1 on both axes).
export const mercX = (lng) => lng / 360 + 0.5;
export function mercY(lat) {
  const c = Math.max(-85.05, Math.min(85.05, lat));
  return 0.5 - Math.log(Math.tan(Math.PI / 4 + (c * rad) / 2)) / (2 * Math.PI);
}
export const lngFromX = (x) => (x - 0.5) * 360;
export const latFromY = (y) => (2 * Math.atan(Math.exp((0.5 - y) * 2 * Math.PI)) - Math.PI / 2) / rad;

/** Intermediate point at fraction f along the great circle from a to b ([lat, lng]). */
export function greatCircle(a, b, f) {
  const d = haversine(a[0], a[1], b[0], b[1]) / R;
  if (d < 1e-9 || Math.abs(d - Math.PI) < 1e-6) {
    return [a[0] + (b[0] - a[0]) * f, a[1] + (b[1] - a[1]) * f];
  }
  const A = Math.sin((1 - f) * d) / Math.sin(d);
  const B = Math.sin(f * d) / Math.sin(d);
  const [la1, lo1, la2, lo2] = [a[0] * rad, a[1] * rad, b[0] * rad, b[1] * rad];
  const x = A * Math.cos(la1) * Math.cos(lo1) + B * Math.cos(la2) * Math.cos(lo2);
  const y = A * Math.cos(la1) * Math.sin(lo1) + B * Math.cos(la2) * Math.sin(lo2);
  const z = A * Math.sin(la1) + B * Math.sin(la2);
  return [Math.atan2(z, Math.hypot(x, y)) / rad, Math.atan2(y, x) / rad];
}

/** Move a coordinate by a distance (km) and an angle (radians). */
export function offsetBy(lat, lng, km, angle) {
  return [
    lat + (km * Math.cos(angle)) / 111.2,
    lng + (km * Math.sin(angle)) / (111.2 * Math.cos(lat * rad)),
  ];
}

/** Offline reverse geocoder over rows of [name, lat, lng, countryCode, population]. */
export class CityIndex {
  constructor(rows) {
    this.cells = new Map();
    for (const row of rows) {
      const key = CityIndex.key(Math.floor(row[1]), Math.floor(row[2]));
      if (!this.cells.has(key)) this.cells.set(key, []);
      this.cells.get(key).push(row);
    }
  }

  static key(latCell, lngCell) {
    return latCell * 1000 + ((((lngCell + 180) % 360) + 360) % 360);
  }

  /**
   * Best city for a coordinate, or null in the middle of nowhere. Population pulls
   * a little, so a spot in Seoul is "서울" even when a satellite town is nearer.
   */
  find(lat, lng, maxKm = 60, pull = 0.25) {
    const span = Math.min(8, Math.ceil(maxKm / (111 * Math.max(0.1, Math.cos(lat * rad)))));
    let best = null;
    let bestScore = Infinity;
    for (let a = -1; a <= 1; a++) {
      for (let o = -span; o <= span; o++) {
        const cell = this.cells.get(CityIndex.key(Math.floor(lat) + a, Math.floor(lng) + o));
        if (!cell) continue;
        for (const row of cell) {
          const km = haversine(lat, lng, row[1], row[2]);
          if (km > maxKm) continue;
          const score = (km + 3) / Math.max(1, row[4]) ** pull;
          if (score < bestScore) {
            bestScore = score;
            best = row;
          }
        }
      }
    }
    return best && { name: best[0], country: best[3] };
  }

  /** The city an airport serves: Incheon airport is "서울", Kansai airport is "오사카". */
  findHub(lat, lng) {
    return this.find(lat, lng, 70, 0.6);
  }
}
