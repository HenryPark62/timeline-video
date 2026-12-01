// Turns any Google Timeline / Location History export into one common shape:
//   points:     [{ t, lat, lng, rank }]            time-stamped positions
//   visits:     [{ start, end, lat, lng, name, place }]   place: 'home' | 'work' | null
//   activities: [{ start, end, mode }]
//   offsets:    [[t, minutes]]                     local UTC offset, when the file has it
// Times are epoch milliseconds.

import { haversine } from './geo.js';

const MIN = 60_000;
const HOUR = 60 * MIN;

// Order of records that share a timestamp: a move ends, then its visit starts, and so on.
export const RANK = { moveEnd: 0, visitEnd: 1, path: 2, moveStart: 3, visitStart: 4 };

const MODES = [
  ['flight', /FLY|FLIGHT|AIRPLANE/],
  ['train', /TRAIN|SUBWAY|TRAM|RAIL|FUNICULAR|GONDOLA|CABLE/],
  ['bus', /BUS/],
  ['ferry', /FERRY|BOAT|SAIL|KAYAK|ROWING/],
  ['bike', /^CYCLING|BICYCL/],
  ['walk', /WALK|RUNNING|ON_FOOT|HIKING/],
  ['car', /VEHICLE|MOTORCYCL|TAXI|DRIVING|^CAR$/],
];

export function normalizeMode(type) {
  const key = String(type ?? '').toUpperCase().replace(/[\s-]+/g, '_');
  for (const [mode, re] of MODES) if (re.test(key)) return mode;
  return null;
}

function placeKind(semanticType) {
  const key = String(semanticType ?? '').toUpperCase();
  if (key.includes('HOME')) return 'home';
  if (key.includes('WORK')) return 'work';
  return null;
}

/** Accepts "37.5°, 127.0°", "geo:37.5,127.0", {latLng: ...} and the E7 integer variants. */
export function parseLatLng(v) {
  if (!v) return null;
  let lat;
  let lng;
  if (typeof v === 'string') {
    const m = v.match(/(-?\d+(?:\.\d+)?)[^\d,-]*,\s*(-?\d+(?:\.\d+)?)/);
    if (!m) return null;
    lat = Number(m[1]);
    lng = Number(m[2]);
  } else if (typeof v === 'object') {
    const nested = v.latLng ?? v.LatLng;
    if (nested) return parseLatLng(nested);
    const latE7 = v.latitudeE7 ?? v.latE7;
    const lngE7 = v.longitudeE7 ?? v.lngE7;
    if (latE7 == null || lngE7 == null) return null;
    // Some old exports overflowed a 32-bit integer.
    lat = (latE7 > 900000000 ? latE7 - 4294967296 : latE7) / 1e7;
    lng = (lngE7 > 1800000000 ? lngE7 - 4294967296 : lngE7) / 1e7;
  } else {
    return null;
  }
  if (!Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180) return null;
  if (lat === 0 && lng === 0) return null;
  return { lat, lng };
}

export function parseTime(v) {
  if (v == null) return NaN;
  if (typeof v === 'number' || /^\d{10,}$/.test(v)) return Number(v);
  return Date.parse(v);
}

// `slow` only exists until mergeData() has dealt with it.
const emptyData = () => ({ points: [], visits: [], activities: [], offsets: [], slow: [] });

function addOffset(out, t, raw, explicitMinutes) {
  if (!Number.isFinite(t)) return;
  if (Number.isFinite(explicitMinutes)) {
    out.offsets.push([t, explicitMinutes]);
    return;
  }
  const m = typeof raw === 'string' && raw.match(/([+-])(\d{2}):?(\d{2})$/);
  if (m) out.offsets.push([t, (m[1] === '-' ? -1 : 1) * (Number(m[2]) * 60 + Number(m[3]))]);
}

function addPoint(out, t, pos, rank = RANK.path) {
  if (pos && Number.isFinite(t)) out.points.push({ t, lat: pos.lat, lng: pos.lng, rank });
}

function addVisit(out, start, end, pos, name, semanticType) {
  if (!pos || !Number.isFinite(start) || !(end > start)) return;
  out.visits.push({ start, end, lat: pos.lat, lng: pos.lng, name: name || null, place: placeKind(semanticType) });
}

/**
 * Phones sometimes log a long stay as one activity, such as a day-long walk of a few blocks. Only
 * judged by the distance in the file: a long hike can end right where it began.
 */
function isMostlyStay(start, end, meters) {
  const hours = (end - start) / HOUR;
  return hours > 3 && meters != null && Number(meters) / 1000 / hours < 0.5;
}

function addActivity(out, start, end, from, to, type, meters) {
  if (!Number.isFinite(start) || !(end >= start)) return;
  addPoint(out, start, from, RANK.moveStart);
  addPoint(out, end, to, RANK.moveEnd);
  const mode = normalizeMode(type);
  if (isMostlyStay(start, end, meters)) {
    if (from && to) out.slow.push({ start, end, from, to, mode, km: Number(meters) / 1000 });
  } else if (mode) {
    out.activities.push({ start, end, mode });
  }
}

/** Phone exports: Android `{semanticSegments: [...]}` and iOS `[...]`. */
function parseSegments(segments, out) {
  for (const s of segments) {
    if (!s || typeof s !== 'object') continue;
    const start = parseTime(s.startTime);
    const end = parseTime(s.endTime);
    addOffset(out, start, s.startTime, s.startTimeTimezoneUtcOffsetMinutes);
    addOffset(out, end, s.endTime, s.endTimeTimezoneUtcOffsetMinutes);

    for (const p of Array.isArray(s.timelinePath) ? s.timelinePath : []) {
      const t = p.time != null ? parseTime(p.time) : start + Number(p.durationMinutesOffsetFromStartTime) * MIN;
      addPoint(out, t, parseLatLng(p.point));
    }
    if (s.visit && !(Number(s.visit.hierarchyLevel) > 0)) {
      const top = s.visit.topCandidate ?? {};
      addVisit(out, start, end, parseLatLng(top.placeLocation), null, top.semanticType);
    }
    if (s.activity) {
      const a = s.activity;
      addActivity(out, start, end, parseLatLng(a.start), parseLatLng(a.end), a.topCandidate?.type, a.distanceMeters);
    }
  }
}

/** Phone exports also carry about a month of raw GPS; only used when nothing else exists. */
function parseRawSignals(signals, out) {
  for (const s of signals) {
    const p = s?.position;
    if (!p || Number(p.accuracyMeters) > 500) continue;
    const t = parseTime(p.timestamp);
    addOffset(out, t, p.timestamp);
    addPoint(out, t, parseLatLng(p));
  }
}

/** Old Takeout "Semantic Location History" (one file per month). */
function parseTimelineObjects(objects, out) {
  const startOf = (d) => parseTime(d?.startTimestamp ?? d?.startTimestampMs);
  const endOf = (d) => parseTime(d?.endTimestamp ?? d?.endTimestampMs);
  for (const o of objects) {
    if (o?.placeVisit) {
      const { location = {}, duration, centerLatE7, centerLngE7 } = o.placeVisit;
      const pos = parseLatLng(location) ?? parseLatLng({ latE7: centerLatE7, lngE7: centerLngE7 });
      addVisit(out, startOf(duration), endOf(duration), pos, location.name, location.semanticType);
    }
    if (o?.activitySegment) {
      const a = o.activitySegment;
      const start = startOf(a.duration);
      const end = endOf(a.duration);
      addActivity(out, start, end, parseLatLng(a.startLocation), parseLatLng(a.endLocation), a.activityType, a.distance);

      const raw = a.simplifiedRawPath?.points ?? [];
      const way = a.waypointPath?.waypoints ?? a.transitPath?.transitStops ?? [];
      if (raw.length) {
        for (const p of raw) addPoint(out, parseTime(p.timestamp ?? p.timestampMs), parseLatLng(p));
      } else if (end > start) {
        // Waypoints have no times, so spread them evenly over the segment.
        way.forEach((p, i) => addPoint(out, start + ((end - start) * (i + 1)) / (way.length + 1), parseLatLng(p)));
      }
    }
  }
}

/** Old Takeout "Records.json" / "Location History.json": bare GPS fixes. */
function parseRecords(locations, out) {
  for (const l of locations) {
    if (Number(l?.accuracy) > 500) continue;
    addPoint(out, parseTime(l?.timestamp ?? l?.timestampMs), parseLatLng(l));
  }
}

/**
 * Where the last complete record ends in JSON that stops halfway, and the brackets that
 * would close it there. Null when the text is broken in some other way.
 */
function findCut(text) {
  const open = []; // the closing brackets still needed, innermost last
  let end = 0;
  let closers = '';
  let inString = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (inString) {
      if (c === '\\') i++;
      else if (c === '"') inString = false;
    } else if (c === '"') {
      inString = true;
    } else if (c === '{') {
      open.push('}');
    } else if (c === '[') {
      open.push(']');
    } else if (c === '}' || c === ']') {
      if (open.pop() !== c || !open.length) return null;
      // Records are the items of a top-level list, or of a list directly inside an object.
      if (c === '}' && open.length <= 2 && open[open.length - 1] === ']') {
        end = i + 1;
        closers = [...open].reverse().join('');
      }
    }
  }
  return open.length ? { end, closers } : null;
}

/**
 * Parse JSON, keeping the complete records of a file that was cut off. Throws when the
 * text is broken in another way. json is undefined when no record is complete.
 */
export function readJson(text) {
  try {
    return { json: JSON.parse(text), cutOff: false };
  } catch (err) {
    const cut = findCut(text);
    if (!cut) throw err;
    return { json: cut.end ? JSON.parse(text.slice(0, cut.end) + cut.closers) : undefined, cutOff: true };
  }
}

export function parseTimeline(json) {
  const out = emptyData();
  if (Array.isArray(json)) {
    parseSegments(json, out);
  } else if (json && typeof json === 'object') {
    if (Array.isArray(json.semanticSegments)) parseSegments(json.semanticSegments, out);
    if (Array.isArray(json.timelineObjects)) parseTimelineObjects(json.timelineObjects, out);
    if (Array.isArray(json.locations)) parseRecords(json.locations, out);
    if (!out.points.length && !out.visits.length && Array.isArray(json.rawSignals)) {
      parseRawSignals(json.rawSignals, out);
    }
  }
  if (!out.points.length && !out.visits.length) {
    throw new Error('위치 기록을 찾지 못했어요. 구글 타임라인에서 내보낸 JSON인지 확인해 주세요.');
  }
  return out;
}

/** Find stays in bare GPS fixes: 20+ minutes within 150 m of the first fix. */
export function detectStays(points, radiusKm = 0.15, minMs = 20 * MIN) {
  const visits = [];
  let i = 0;
  while (i < points.length) {
    const a = points[i];
    let j = i + 1;
    while (j < points.length && haversine(a.lat, a.lng, points[j].lat, points[j].lng) <= radiusKm) j++;
    const last = points[j - 1];
    if (last.t - a.t >= minMs) {
      let lat = 0;
      let lng = 0;
      for (let k = i; k < j; k++) {
        lat += points[k].lat;
        lng += points[k].lng;
      }
      visits.push({ start: a.t, end: last.t, lat: lat / (j - i), lng: lng / (j - i), name: null, place: null });
      i = j;
    } else {
      i++;
    }
  }
  return visits;
}

/**
 * Turn each slow activity into a stay where it starts and a short move at the end: phones
 * that miss a visit add its time to the next move. Left alone, without a transport mode,
 * when the path shows a trip somewhere else in between.
 */
function splitSlow(data) {
  const { points, slow } = data;
  const known = data.visits.slice();
  for (const s of slow) {
    let lo = 0;
    let hi = points.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (points[mid].t <= s.start) lo = mid + 1;
      else hi = mid;
    }
    const far = (p, q) => haversine(p.lat, p.lng, q.lat, q.lng) > 1;
    let wentElsewhere = false;
    for (let i = lo; i < points.length && points[i].t < s.end && !wentElsewhere; i++) {
      wentElsewhere = far(points[i], s.from) && far(points[i], s.to);
    }
    if (wentElsewhere) continue;

    // Use the known place it started at, so one place doesn't get several pins.
    let place = { ...s.from, name: null, place: null };
    let nearest = 0.3;
    for (const v of known) {
      if (Math.abs(v.lat - s.from.lat) > 0.003) continue; // more than 0.3 km; skips the slow check
      const d = haversine(v.lat, v.lng, s.from.lat, s.from.lng);
      if (d < nearest) {
        nearest = d;
        place = v;
      }
    }
    // Move its first point there too, so the detour between them isn't counted as travel.
    for (let i = lo - 1; i >= 0 && points[i].t === s.start; i--) {
      if (points[i].rank === RANK.moveStart) Object.assign(points[i], { lat: place.lat, lng: place.lng });
    }
    const speed = s.mode && s.mode !== 'walk' ? 20 : 4.5; // km/h
    const leave = s.end - Math.max(MIN, (s.km / speed) * HOUR);
    data.visits.push({ start: s.start, end: leave, lat: place.lat, lng: place.lng, name: place.name, place: place.place });
    if (s.mode) data.activities.push({ start: leave, end: s.end, mode: s.mode });
  }
}

/** Merge several parsed files, drop duplicates and overlaps, and sort everything by time. */
export function mergeData(list) {
  const all = emptyData();
  for (const d of list) {
    for (const key of Object.keys(all)) for (const item of d[key]) all[key].push(item);
  }

  all.points.sort((a, b) => a.t - b.t || a.rank - b.rank);
  all.points = all.points.filter((p, i, arr) => {
    const q = arr[i - 1];
    return !q || p.t !== q.t || p.lat !== q.lat || p.lng !== q.lng;
  });

  if (!all.visits.length) all.visits = detectStays(all.points);
  splitSlow(all);
  delete all.slow;
  all.visits.sort((a, b) => a.start - b.start || b.end - a.end);
  const visits = [];
  for (const v of all.visits) {
    const prev = visits[visits.length - 1];
    if (prev && v.start < prev.end) {
      if (v.end <= prev.end) continue;
      visits.push({ ...v, start: prev.end });
    } else {
      visits.push(v);
    }
  }
  all.visits = visits;

  all.activities.sort((a, b) => a.start - b.start);
  all.offsets.sort((a, b) => a[0] - b[0]);
  all.offsets = all.offsets.filter((o, i, arr) => i === 0 || o[1] !== arr[i - 1][1]);
  return all;
}

/** Local UTC offset (minutes) at time t; falls back to this computer's time zone. */
export function offsetAt(offsets, t) {
  if (!offsets.length) return -new Date(t).getTimezoneOffset();
  let lo = 0;
  let hi = offsets.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (offsets[mid][0] <= t) lo = mid;
    else hi = mid - 1;
  }
  return offsets[lo][1];
}
