// From merged timeline data to a drawable track, plus home and trip detection.

import { haversine, mercX, mercY, greatCircle, offsetBy } from './geo.js';
import { RANK, offsetAt } from './parser.js';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;

const HOME_ZONE_KM = 1; // radius hidden around each home
const HOME_SHIFT_KM = 0.6; // how far the hidden zone's centre is moved away from the real home
const TRIP_KM = 60; // this far from every home counts as being away
const TRIP_MIN_MS = 5 * HOUR;
const ARC_KM = 100; // longer jumps follow the great circle
const MAX_SPEED_KMH = 1200;
const GAP_KM = 2; // a place's centre can be this far from where its visit really ended
const PATH_ROUNDING_MS = 60_000; // path points are often timed to the minute

function clusterVisits(visits) {
  const clusters = [];
  for (const v of visits) {
    // Comparing latitudes first (0.4 km is 0.0036 degrees) keeps years of visits fast.
    let c = clusters.find((k) => Math.abs(k.lat - v.lat) < 0.004 && haversine(k.lat, k.lng, v.lat, v.lng) < 0.4);
    if (!c) clusters.push((c = { lat: v.lat, lng: v.lng, ms: 0, visits: [] }));
    c.ms += v.end - v.start;
    c.visits.push(v);
  }
  // The first visit can be a poor fix, so move each centre to where the time was spent.
  for (const c of clusters) {
    const mean = (key) => c.visits.reduce((sum, v) => sum + v[key] * (v.end - v.start), 0) / c.ms;
    [c.lat, c.lng] = [mean('lat'), mean('lng')];
  }
  return clusters;
}

/** Where the most time was spent: a starting view for choosing a home, not a guess at one. */
export function mainPlace(data) {
  const clusters = clusterVisits(data.visits);
  if (!clusters.length) return data.points[0] ?? null;
  return clusters.reduce((a, b) => (b.ms > a.ms ? b : a));
}

/** On how many local nights (00:00-06:00) at least 3 hours were spent at each cluster. */
function countNights(clusters, offsets) {
  const all = new Set();
  const counts = clusters.map((c) => {
    const spent = new Map();
    for (const v of c.visits) {
      const shift = offsetAt(offsets, v.start) * 60_000;
      for (let night = Math.floor((v.start + shift) / DAY); night * DAY - shift < v.end; night++) {
        const midnight = night * DAY - shift;
        const ms = Math.min(v.end, midnight + 6 * HOUR) - Math.max(v.start, midnight);
        if (ms > 0) spent.set(night, (spent.get(night) ?? 0) + ms);
      }
    }
    const nights = [...spent].filter(([, ms]) => ms >= 3 * HOUR);
    for (const [night] of nights) all.add(night);
    return nights.length;
  });
  return { counts, total: all.size };
}

/**
 * Homes marked by Google, or else a guess: the places slept at on 30+ nights, or on 5+
 * nights that are a third of all nights. Without night records, the places where 25%+
 * of two or more weeks was spent.
 */
export function findHomes(visits, offsets = []) {
  const marked = visits.filter((v) => v.place === 'home');
  if (marked.length) return clusterVisits(marked);
  const clusters = clusterVisits(visits);
  const nights = countNights(clusters, offsets);
  const slept = clusters.filter((c, i) => nights.counts[i] >= 30 || (nights.counts[i] >= 5 && nights.counts[i] * 3 >= nights.total));
  if (slept.length) return slept;
  const total = clusters.reduce((sum, c) => sum + c.ms, 0);
  return clusters.filter((c) => c.ms >= 14 * DAY && c.ms >= total * 0.25);
}

/** Continuous stretches spent far from home, newest first. */
export function findTrips(data, homes, cities) {
  if (!homes.length) return [];
  const isAway = (v) => homes.every((h) => haversine(h.lat, h.lng, v.lat, v.lng) > TRIP_KM);
  const trips = [];
  let run = [];
  let lastHome = null;
  const flush = (next) => {
    if (run.length) {
      const first = run[0];
      const last = run[run.length - 1];
      if (last.end - first.start >= TRIP_MIN_MS) {
        // Include the way there and back, but not a gap of missing data.
        const start = lastHome && first.start - lastHome.end < 2 * DAY ? lastHome.end : first.start;
        const end = next && next.start - last.end < 2 * DAY ? next.start : last.end;
        const dwell = new Map();
        for (const v of run) {
          const name = cities?.find(v.lat, v.lng)?.name;
          if (name) dwell.set(name, (dwell.get(name) ?? 0) + v.end - v.start);
        }
        const names = [...dwell].sort((a, b) => b[1] - a[1]).map(([name]) => name);
        trips.push({ start, end, names: names.slice(0, 2) });
      }
    }
    run = [];
  };
  for (const v of data.visits) {
    if (isAway(v)) {
      run.push(v);
    } else {
      flush(v);
      lastHome = v;
    }
  }
  flush(null);
  return trips.reverse();
}

/** Drop single GPS fixes that would need an impossible speed both to reach and to leave. */
function dropSpikes(nodes) {
  const speed = (a, b) => haversine(a.lat, a.lng, b.lat, b.lng) / (Math.max(b.t - a.t, 30_000) / HOUR);
  const out = [];
  for (let i = 0; i < nodes.length; i++) {
    const prev = out[out.length - 1];
    const next = nodes[i + 1];
    const n = nodes[i];
    const spike =
      n.rank === RANK.path &&
      prev &&
      next &&
      speed(prev, n) > MAX_SPEED_KMH &&
      speed(n, next) > MAX_SPEED_KMH &&
      speed(prev, next) <= MAX_SPEED_KMH;
    if (!spike) out.push(n);
  }
  return out;
}

/** Whether b is farther from a than anyone could have travelled: the move wasn't recorded. */
function isGap(a, b) {
  const rounding = a.rank === RANK.path || b.rank === RANK.path ? PATH_ROUNDING_MS : 0;
  const reach = (MAX_SPEED_KMH * (b.t - a.t + rounding)) / HOUR;
  return haversine(a.lat, a.lng, b.lat, b.lng) > GAP_KM + reach;
}

function modeFinder(activities) {
  let i = 0;
  return (t) => {
    while (i < activities.length && activities[i].end < t) i++;
    const a = activities[i];
    return a && a.start <= t ? a.mode : null;
  };
}

/**
 * Build the track for [from, to].
 * Returns null when there is no movement in the range.
 *   t, x, y       per-point time and world position (x is unwrapped across the date line)
 *   km            cumulative recorded distance, without gaps
 *   drawn         cumulative length of the drawn line, with gaps
 *   mode[i]       transport mode of the leg i -> i+1 (null = unknown, 'stay' = standing still,
 *                 'gap' = the move between two records is missing)
 *   stays         [{ i, start, end, lat, lng, name, place }] where leg i is the stay
 *   latlng        [lat, lng] per point
 *
 * homeShift: null to show homes, or an angle in radians used to hide them. Everything
 * within the zone collapses to its centre. The zone is deliberately not centred on the
 * home, otherwise the points where lines enter it would give the home away. The angle
 * must stay the same between videos, otherwise several videos could be averaged.
 */
export function buildTrack(data, { from, to, homes = [], homeShift = null }) {
  const visits = data.visits
    .filter((v) => v.end > from && v.start < to)
    .map((v) => ({ ...v, start: Math.max(v.start, from), end: Math.min(v.end, to) }));

  let nodes = [];
  for (const v of visits) {
    nodes.push({ t: v.start, lat: v.lat, lng: v.lng, rank: RANK.visitStart, visit: v });
    nodes.push({ t: v.end, lat: v.lat, lng: v.lng, rank: RANK.visitEnd });
  }
  let vi = 0;
  for (const p of data.points) {
    if (p.t < from || p.t > to) continue;
    while (vi < visits.length && visits[vi].end <= p.t) vi++;
    if (vi < visits.length && p.t > visits[vi].start) continue; // GPS jitter during a visit
    nodes.push(p);
  }
  nodes.sort((a, b) => a.t - b.t || a.rank - b.rank);
  nodes = dropSpikes(nodes);
  // Find gaps before hiding homes, because that moves points.
  nodes = nodes.map((n, i) => (i && isGap(nodes[i - 1], n) ? { ...n, gap: true } : n));

  if (homeShift !== null) {
    const zones = homes.map((h) => offsetBy(h.lat, h.lng, HOME_SHIFT_KM, homeShift));
    nodes = nodes.map((n) => {
      const z = zones.find((c) => haversine(c[0], c[1], n.lat, n.lng) < HOME_ZONE_KM);
      return z ? { ...n, lat: z[0], lng: z[1] } : n;
    });
  }

  const track = { t: [], x: [], y: [], km: [], drawn: [], latlng: [], mode: [], stays: [] };
  const modeAt = modeFinder(data.activities);
  const push = (t, lat, lng, km, drawn) => {
    let x = mercX(lng);
    if (track.x.length) x += Math.round(track.x[track.x.length - 1] - x);
    track.t.push(t);
    track.x.push(x);
    track.y.push(mercY(lat));
    track.latlng.push([lat, lng]);
    track.km.push(km);
    track.drawn.push(drawn);
  };

  let km = 0;
  let drawn = 0;
  nodes.forEach((n, i) => {
    const prev = nodes[i - 1];
    if (!prev) {
      push(n.t, n.lat, n.lng, 0, 0);
      return;
    }
    const d = haversine(prev.lat, prev.lng, n.lat, n.lng);
    if (prev.visit && d < 1e-6) {
      const { start, end, lat, lng, name, place } = { ...prev.visit, lat: n.lat, lng: n.lng };
      track.stays.push({ i: track.t.length - 1, start, end, lat, lng, name, place });
      track.mode.push('stay');
      push(n.t, n.lat, n.lng, km, drawn);
      return;
    }
    if (d < 0.003) return; // same spot; nothing to draw
    let mode = n.gap ? 'gap' : modeAt((prev.t + n.t) / 2);
    const hours = Math.max(n.t - prev.t, 1) / HOUR;
    if (!mode && d > 150 && d / hours > 250) mode = 'flight';
    const counted = n.gap ? 0 : d;
    const steps = d > ARC_KM ? Math.min(96, Math.ceil(d / 40)) : 1;
    for (let s = 1; s <= steps; s++) {
      const f = s / steps;
      const [lat, lng] = s === steps ? [n.lat, n.lng] : greatCircle([prev.lat, prev.lng], [n.lat, n.lng], f);
      track.mode.push(mode);
      push(prev.t + (n.t - prev.t) * f, lat, lng, km + counted * f, drawn + d * f);
    }
    km += counted;
    drawn += d;
  });

  track.totalKm = km;
  track.minX = track.x.reduce((a, b) => Math.min(a, b), Infinity);
  track.maxX = track.x.reduce((a, b) => Math.max(a, b), -Infinity);
  return drawn > 0.05 ? track : null;
}

/** Epoch ms of local midnight (in the place's own time zone) for a 'YYYY-MM-DD' string. */
export function dayStart(dateString, offsets) {
  const utc = Date.parse(`${dateString}T00:00:00Z`);
  const guess = utc - offsetAt(offsets, utc) * 60_000;
  return utc - offsetAt(offsets, guess) * 60_000;
}

/** Local calendar date string for an epoch time. */
export function localDate(t, offsets) {
  return new Date(t + offsetAt(offsets, t) * 60_000).toISOString().slice(0, 10);
}
