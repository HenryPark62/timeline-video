// Decides what every video frame shows: where the traveller is, where the camera
// looks and which texts are visible. Fully deterministic, so the preview and the
// exported file are identical.

import { latFromY, lngFromX, haversine } from './geo.js';
import { offsetAt } from './parser.js';

const MIN = 60_000;
const DAY = 24 * 60 * MIN;
const TILE = 512; // MapLibre's world size at zoom 0, in CSS pixels

export const INTRO = 2.6;
export const OUTRO = 4.2;

const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
export const ease = (p) => {
  const c = clamp(p, 0, 1);
  return c * c * c * (c * (c * 6 - 15) + 10);
};

/**
 * Seconds of video at which each track point is reached.
 * Time grows with distance^0.35 per stretch, so a 9,000 km flight doesn't swallow the
 * walks around it, and each stay becomes a short pause however long it lasted. Gaps get
 * half the time, since there is little to see.
 */
export function scheduleTrack(track, seconds) {
  const { mode, drawn, t } = track;
  const legs = mode.length;
  const weight = new Float64Array(legs);
  let moveTotal = 0;
  let pauses = 0;
  for (let i = 0; i < legs; ) {
    if (mode[i] === 'stay') {
      if (t[i + 1] - t[i] >= 10 * MIN) {
        weight[i] = 1;
        pauses++;
      }
      i++;
      continue;
    }
    let j = i;
    while (j < legs && mode[j] === mode[i]) j++;
    const dist = drawn[j] - drawn[i];
    // Near-zero stretches get near-zero time.
    const w = dist ** 0.35 * Math.min(1, dist / 0.3) * (mode[i] === 'gap' ? 0.5 : 1);
    for (let k = i; k < j; k++) weight[k] = dist > 0 ? (w * (drawn[k + 1] - drawn[k])) / dist : 0;
    moveTotal += w;
    i = j;
  }
  const pauseTime = pauses ? Math.min(pauses * 0.8, seconds * 0.3) : 0;
  const pauseEach = pauses ? pauseTime / pauses : 0;
  const moveScale = (seconds - pauseTime) / moveTotal;

  const at = new Float64Array(legs + 1);
  for (let i = 0; i < legs; i++) {
    at[i + 1] = at[i] + (mode[i] === 'stay' ? weight[i] * pauseEach : weight[i] * moveScale);
  }
  return { at, pauseEach };
}

/** A length that suits the amount of movement, from the choices offered in the UI. */
export function suggestSeconds(track, choices) {
  let stretches = 0;
  for (let i = 0; i < track.mode.length; i++) {
    if (track.mode[i] !== 'stay' && (i === 0 || track.mode[i - 1] === 'stay')) stretches++;
  }
  const ideal = clamp(INTRO + OUTRO + 5 + stretches * 1.8, choices[0], 90);
  return choices.reduce((a, b) => (Math.abs(b - ideal) < Math.abs(a - ideal) ? b : a));
}

/** Smooth with a raised-cosine window; edges repeat. */
function smooth(values, radius) {
  const n = values.length;
  const r = Math.max(1, Math.round(radius));
  const kernel = [];
  let sum = 0;
  for (let k = -r; k <= r; k++) {
    const w = 1 + Math.cos((Math.PI * k) / (r + 1));
    kernel.push(w);
    sum += w;
  }
  const out = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    let acc = 0;
    for (let k = -r; k <= r; k++) acc += values[clamp(i + k, 0, n - 1)] * kernel[k + r];
    out[i] = acc / sum;
  }
  return out;
}

/** Sliding-window maximum. */
function dilate(values, radius) {
  const n = values.length;
  const r = Math.round(radius);
  const out = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    let m = -Infinity;
    for (let k = Math.max(0, i - r); k <= Math.min(n - 1, i + r); k++) if (values[k] > m) m = values[k];
    out[i] = m;
  }
  return out;
}

function boundsOf(xs, ys, from, to) {
  const b = { x0: Infinity, x1: -Infinity, y0: Infinity, y1: -Infinity };
  for (let i = from; i <= to; i++) {
    if (xs[i] < b.x0) b.x0 = xs[i];
    if (xs[i] > b.x1) b.x1 = xs[i];
    if (ys[i] < b.y0) b.y0 = ys[i];
    if (ys[i] > b.y1) b.y1 = ys[i];
  }
  return b;
}

/**
 * Where values change too fast to read, show the matching broader value instead. Unlike
 * holding on to the previous value, this never shows a place the traveller has left.
 */
export function calm(values, broader, minLen) {
  const out = values.slice();
  for (let i = 0; i < out.length; ) {
    let j = i;
    while (j < out.length && values[j] === values[i]) j++;
    if (j - i < minLen) for (let k = i; k < j; k++) out[k] = broader[k];
    i = j;
  }
  return out;
}

/** Replace runs shorter than minLen with the previous value, so icons don't flicker. */
export function steady(values, minLen) {
  const out = values.slice();
  for (let i = 0; i < out.length; ) {
    let j = i;
    while (j < out.length && values[j] === values[i]) j++;
    if (i > 0 && j - i < minLen) out.fill(out[i - 1], i, j);
    i = j;
  }
  return out;
}

/**
 * options: { seconds, fps, width, height (CSS px of the map view), camera: 'follow'|'fixed',
 *            maxZoom, title }
 */
export function buildScene(track, data, cities, options) {
  const { seconds, fps, width, height, camera, maxZoom } = options;
  const mainSeconds = seconds - INTRO - OUTRO;
  const { at, pauseEach } = scheduleTrack(track, mainSeconds);
  const totalFrames = Math.round(seconds * fps);
  const introFrames = Math.round(INTRO * fps);
  const mainFrames = Math.round(mainSeconds * fps);

  // --- Traveller position on every main frame ---
  const head = { leg: new Int32Array(mainFrames), f: new Float64Array(mainFrames) };
  const hx = new Float64Array(mainFrames);
  const hy = new Float64Array(mainFrames);
  const lastLeg = track.mode.length - 1;
  for (let i = 0, leg = 0; i < mainFrames; i++) {
    const v = (i / Math.max(1, mainFrames - 1)) * at[at.length - 1];
    while (leg < lastLeg && at[leg + 1] <= v) leg++;
    const span = at[leg + 1] - at[leg];
    const f = span > 0 ? clamp((v - at[leg]) / span, 0, 1) : 1;
    head.leg[i] = leg;
    head.f[i] = f;
    hx[i] = track.x[leg] + (track.x[leg + 1] - track.x[leg]) * f;
    hy[i] = track.y[leg] + (track.y[leg + 1] - track.y[leg]) * f;
  }

  // --- Camera ---
  const minZoom = Math.max(0, Math.log2(height / TILE)); // the map never shows beyond the poles
  const fit = (b, fillX, fillY, zMax) =>
    clamp(
      Math.min(
        Math.log2((width * fillX) / TILE / Math.max(b.x1 - b.x0, 1e-12)),
        Math.log2((height * fillY) / TILE / Math.max(b.y1 - b.y0, 1e-12)),
      ),
      minZoom,
      zMax,
    );
  const whole = boundsOf(track.x, track.y, 0, track.x.length - 1);
  const overview = {
    x: (whole.x0 + whole.x1) / 2,
    y: (whole.y0 + whole.y1) / 2,
    z: fit(whole, 0.74, 0.6, Math.min(14, maxZoom + 1)),
  };
  // The closing view leaves room for the summary at the bottom.
  const closing = { ...overview, z: fit(whole, 0.74, 0.42, overview.z) };
  closing.y += (0.08 * height) / (TILE * 2 ** closing.z);

  let cam;
  if (camera === 'fixed') {
    cam = { x: hx.map(() => overview.x), y: hx.map(() => overview.y), z: hx.map(() => overview.z) };
  } else {
    // Frame what happens within +-1.8 s, then smooth over the same span: the camera
    // pulls back before a long leg starts and settles in after it ends.
    const r = Math.round(1.8 * fps);
    const tx = new Float64Array(mainFrames);
    const ty = new Float64Array(mainFrames);
    const tz = new Float64Array(mainFrames);
    for (let i = 0; i < mainFrames; i++) {
      const b = boundsOf(hx, hy, Math.max(0, i - r), Math.min(mainFrames - 1, i + r));
      tx[i] = (b.x0 + b.x1) / 2;
      ty[i] = (b.y0 + b.y1) / 2;
      tz[i] = fit(b, 0.55, 0.45, maxZoom);
    }
    const x = smooth(tx, r);
    const y = smooth(ty, r);
    let z = smooth(tz, r);

    // Smoothing zoom and position separately can push the traveller off screen. Zoom out
    // where needed; widening before smoothing keeps the correction both smooth and sufficient.
    const lack = new Float64Array(mainFrames);
    for (let i = 0; i < mainFrames; i++) {
      const zx = Math.log2((width * 0.34) / TILE / Math.max(Math.abs(hx[i] - x[i]), 1e-12));
      const zy = Math.log2((height * 0.28) / TILE / Math.max(Math.abs(hy[i] - y[i]), 1e-12));
      lack[i] = Math.max(0, z[i] - Math.min(zx, zy));
    }
    const pull = smooth(dilate(lack, fps), fps);
    z = z.map((v, i) => Math.max(minZoom, v - pull[i]));
    cam = { x, y, z };
  }

  // Zoom between two views around a fixed point, which looks like one straight move.
  const blend = (a, b, p) => {
    const z = a.z + (b.z - a.z) * p;
    const [ha, hb, h] = [2 ** -a.z, 2 ** -b.z, 2 ** -z];
    const q = Math.abs(a.z - b.z) < 0.05 ? p : (h - ha) / (hb - ha);
    return { x: a.x + (b.x - a.x) * q, y: a.y + (b.y - a.y) * q, z };
  };
  const inWorld = (c) => {
    const half = height / 2 / (TILE * 2 ** c.z);
    return { ...c, y: half >= 0.5 ? 0.5 : clamp(c.y, half, 1 - half) };
  };

  // --- Texts ---
  const cityOf = ([lat, lng]) => cities?.find(lat, lng) ?? null;
  const countryNames = new Intl.DisplayNames(['ko'], { type: 'region' });
  const countryText = (city) => (city ? countryNames.of(city.country) : '');
  const placeText = (city) => (city ? `${city.name}, ${countryText(city)}` : '');

  // One text per flight, e.g. "서울 → 제주".
  const flightText = new Map();
  for (let i = 0; i < track.mode.length; ) {
    if (track.mode[i] !== 'flight') {
      i++;
      continue;
    }
    let j = i;
    while (j < track.mode.length && track.mode[j] === 'flight') j++;
    const a = cities?.findHub(...track.latlng[i])?.name;
    const b = cities?.findHub(...track.latlng[j])?.name;
    const text = a && b && a !== b ? `${a} → ${b}` : '';
    for (let k = i; k < j; k++) flightText.set(k, text);
    i = j;
  }

  let places = [];
  const countries = [];
  let icons = [];
  for (let i = 0; i < mainFrames; i++) {
    const leg = head.leg[i];
    const mode = track.mode[leg];
    const here = [latFromY(hy[i]), lngFromX(hx[i] - Math.floor(hx[i]))];
    const city = cityOf(here);
    // Nobody knows which way an unrecorded move went, so don't name the places along the line.
    const gap = mode === 'gap' ? '기록 없음' : '';
    places.push(gap || (mode === 'flight' && flightText.get(leg)) || placeText(city));
    countries.push(gap || countryText(city));
    icons.push(mode);
  }
  places = calm(places, countries, fps * 0.8);
  icons = steady(icons, fps * 0.35);

  // --- Pins: one per distinct place stayed at for 10+ minutes ---
  const pins = [];
  const bubbles = [];
  const seenCities = new Set();
  const seenCountries = new Set();
  for (const s of track.stays) {
    if (s.end - s.start < 10 * MIN) continue;
    let pin = pins.find((p) => haversine(p.lat, p.lng, s.lat, s.lng) < 0.1);
    if (!pin) {
      pin = { lat: s.lat, lng: s.lng, x: track.x[s.i], y: track.y[s.i], v: at[s.i], place: s.place };
      pins.push(pin);
      const city = cityOf([s.lat, s.lng]);
      if (city) {
        seenCities.add(`${city.name}/${city.country}`);
        seenCountries.add(city.country);
      }
    }
    if (pauseEach >= 0.3) {
      const label = s.place === 'home' ? '집' : s.place === 'work' ? '회사·학교' : s.name;
      bubbles.push({
        x: track.x[s.i],
        y: track.y[s.i],
        from: at[s.i],
        to: at[s.i + 1],
        label,
        stayed: durationText(s.end - s.start),
      });
    }
  }

  const t0 = track.t[0];
  const t1 = track.t[track.t.length - 1];
  const local = (t) => new Date(t + offsetAt(data.offsets, t) * MIN);
  const dayIndex = (t) => Math.floor(local(t).getTime() / DAY);
  const days = dayIndex(t1) - dayIndex(t0) + 1;

  return {
    track,
    at,
    pins,
    bubbles,
    fps,
    seconds,
    totalFrames,
    title: options.title,
    dateRange: dateRangeText(local(t0), local(t1)),
    showClock: days <= 14,
    stats: {
      km: track.totalKm,
      days,
      places: pins.length,
      cities: seenCities.size,
      countries: seenCountries.size,
    },

    /** Everything needed to draw frame n. */
    frame(n) {
      const m = clamp(n - introFrames, 0, mainFrames - 1);
      const intro = clamp(n / introFrames, 0, 1);
      const outroSeconds = Math.max(0, (n - introFrames - mainFrames) / fps);
      const main = { x: cam.x[m], y: cam.y[m], z: cam.z[m] };
      let view = main;
      if (n < introFrames) view = blend(overview, main, ease((intro * INTRO - 1.0) / (INTRO - 1.0)));
      else if (outroSeconds > 0) view = blend(main, closing, ease(outroSeconds / 2));
      const leg = head.leg[m];
      const f = head.f[m];
      const t = track.t[leg] + (track.t[leg + 1] - track.t[leg]) * f;
      return {
        view: inWorld(view),
        intro,
        outroSeconds,
        started: n >= introFrames,
        leg,
        f,
        x: hx[m],
        y: hy[m],
        v: at[leg] + (at[leg + 1] - at[leg]) * f,
        km: track.km[leg] + (track.km[leg + 1] - track.km[leg]) * f,
        mode: icons[m],
        place: places[m],
        date: local(t),
        day: dayIndex(t) - dayIndex(t0) + 1,
        progress: clamp((n - introFrames) / mainFrames, 0, 1),
      };
    },
  };
}

export function durationText(ms) {
  const total = Math.round(ms / MIN);
  const d = Math.floor(total / 1440);
  const h = Math.floor((total % 1440) / 60);
  const m = total % 60;
  if (d) return h ? `${d}일 ${h}시간` : `${d}일`;
  if (h) return m ? `${h}시간 ${m}분` : `${h}시간`;
  return `${m}분`;
}

/** Dates here are already shifted to local time, so they are read with the UTC getters. */
export function dateRangeText(a, b) {
  const full = (d) => `${d.getUTCFullYear()}년 ${d.getUTCMonth() + 1}월 ${d.getUTCDate()}일`;
  if (full(a) === full(b)) return full(a);
  if (a.getUTCFullYear() !== b.getUTCFullYear()) return `${full(a)} – ${full(b)}`;
  return `${full(a)} – ${b.getUTCMonth() + 1}월 ${b.getUTCDate()}일`;
}
