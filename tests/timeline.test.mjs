// Run with: node --test tests/timeline.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { CityIndex, haversine, latFromY, lngFromX, mercX, mercY } from '../app/geo.js';
import { mergeData, normalizeMode, offsetAt, parseLatLng, parseTimeline, readJson } from '../app/parser.js';
import { buildTrack, dayStart, findHomes, findTrips, localDate, mainPlace } from '../app/track.js';
import { buildScene, calm, durationText, scheduleTrack, steady } from '../app/scene.js';
import { makeSample } from '../app/sample.js';
import { Renderer } from '../app/renderer.js';

const cities = new CityIndex(JSON.parse(readFileSync(new URL('../app/data/cities.json', import.meta.url), 'utf8')));
const near = (a, b, eps = 1e-6) => assert.ok(Math.abs(a - b) <= eps, `${a} is not close to ${b}`);
const ALL = { from: -Infinity, to: Infinity };
const load = (...jsons) => mergeData(jsons.map(parseTimeline));

const VIEW = { fps: 30, width: 960, height: 540, camera: 'follow', maxZoom: 13.5, title: '' };

// --- Formats -------------------------------------------------------------------------

test('coordinates in every notation', () => {
  for (const v of [
    '37.5665°, 126.978°',
    '37.5665Â°, 126.978Â°',
    'geo:37.5665,126.978',
    { latLng: '37.5665°, 126.978°' },
    { LatLng: '37.5665°, 126.978°' },
    { latitudeE7: 375665000, longitudeE7: 1269780000 },
    { latE7: 375665000, lngE7: 1269780000 },
  ]) {
    const p = parseLatLng(v);
    near(p.lat, 37.5665);
    near(p.lng, 126.978);
  }
  const south = parseLatLng('-33.8688°, -151.2093°');
  near(south.lat, -33.8688);
  near(south.lng, -151.2093);
  for (const bad of [null, '', 'nowhere', {}, '0.0°, 0.0°', '95.0°, 10.0°']) assert.equal(parseLatLng(bad), null);
});

test('transport modes from phone and Takeout names', () => {
  const expected = {
    IN_PASSENGER_VEHICLE: 'car',
    'in passenger vehicle': 'car',
    MOTORCYCLING: 'car',
    IN_SUBWAY: 'train',
    'in train': 'train',
    IN_BUS: 'bus',
    FLYING: 'flight',
    CYCLING: 'bike',
    walking: 'walk',
    RUNNING: 'walk',
    IN_FERRY: 'ferry',
    UNKNOWN_ACTIVITY_TYPE: null,
    STILL: null,
  };
  for (const [type, mode] of Object.entries(expected)) assert.equal(normalizeMode(type), mode, type);
  assert.equal(normalizeMode(undefined), null);
});

test('Android export', () => {
  const d = load({
    semanticSegments: [
      {
        startTime: '2024-05-03T09:00:00.000+09:00',
        endTime: '2024-05-03T10:00:00.000+09:00',
        startTimeTimezoneUtcOffsetMinutes: 540,
        visit: {
          hierarchyLevel: 0,
          topCandidate: { semanticType: 'INFERRED_HOME', placeLocation: { latLng: '37.5°, 127.0°' } },
        },
      },
      {
        startTime: '2024-05-03T09:10:00.000+09:00',
        endTime: '2024-05-03T09:20:00.000+09:00',
        visit: { hierarchyLevel: 1, topCandidate: { placeLocation: { latLng: '37.6°, 127.0°' } } },
      },
      {
        startTime: '2024-05-03T10:00:00.000+09:00',
        endTime: '2024-05-03T12:00:00.000+09:00',
        timelinePath: [{ point: '37.52°, 127.02°', time: '2024-05-03T10:15:00.000+09:00' }],
      },
      {
        startTime: '2024-05-03T10:00:00.000+09:00',
        endTime: '2024-05-03T10:30:00.000+09:00',
        activity: {
          start: { latLng: '37.5°, 127.0°' },
          end: { latLng: '37.55°, 127.05°' },
          topCandidate: { type: 'IN_BUS' },
        },
      },
      { startTime: 'x', timelineMemory: { trip: {} } },
    ],
    rawSignals: [{ wifiScan: {} }],
  });
  assert.equal(d.visits.length, 1);
  assert.equal(d.visits[0].place, 'home');
  assert.equal(d.points.length, 3);
  assert.deepEqual(d.offsets.map((o) => o[1]), [540]);
  const track = buildTrack(d, ALL);
  assert.deepEqual(track.mode, ['stay', 'bus', 'bus']);
});

test('iPhone export', () => {
  const d = load([
    {
      startTime: '2024-05-03T09:00:00.000+09:00',
      endTime: '2024-05-03T10:00:00.000+09:00',
      visit: { hierarchyLevel: '0', topCandidate: { semanticType: 'Home', placeLocation: 'geo:37.5,127.0' } },
    },
    {
      startTime: '2024-05-03T10:00:00.000+09:00',
      endTime: '2024-05-03T12:00:00.000+09:00',
      timelinePath: [{ point: 'geo:37.52,127.02', durationMinutesOffsetFromStartTime: '15' }],
    },
    {
      startTime: '2024-05-03T10:00:00.000+09:00',
      endTime: '2024-05-03T10:30:00.000+09:00',
      activity: { start: 'geo:37.5,127.0', end: 'geo:37.55,127.05', topCandidate: { type: 'in subway' } },
    },
  ]);
  assert.equal(d.visits[0].place, 'home');
  assert.ok(d.points.some((p) => p.t === Date.parse('2024-05-03T10:15:00+09:00')));
  assert.equal(d.activities[0].mode, 'train');
});

test('old Takeout: semantic history', () => {
  const d = load({
    timelineObjects: [
      {
        placeVisit: {
          location: { latitudeE7: 375000000, longitudeE7: 1270000000, name: '카페', semanticType: 'TYPE_SEARCHED_ADDRESS' },
          duration: { startTimestamp: '2021-05-03T00:00:00Z', endTimestamp: '2021-05-03T01:00:00Z' },
        },
      },
      {
        activitySegment: {
          startLocation: { latitudeE7: 375000000, longitudeE7: 1270000000 },
          endLocation: { latitudeE7: 376000000, longitudeE7: 1271000000 },
          duration: { startTimestampMs: '1620003600000', endTimestampMs: '1620007200000' },
          activityType: 'IN_PASSENGER_VEHICLE',
          waypointPath: { waypoints: [{ latE7: 375500000, lngE7: 1270500000 }] },
        },
      },
    ],
  });
  assert.equal(d.visits[0].name, '카페');
  assert.equal(d.points.length, 3);
  assert.equal(d.points[1].t, 1620005400000);
  assert.equal(d.offsets.length, 0);
});

test('old Takeout: Records.json gets its stays detected', () => {
  const start = Date.parse('2020-01-01T00:00:00Z');
  const locations = [];
  for (let i = 0; i < 10; i++) {
    locations.push({ latitudeE7: 375000000 + i * 100, longitudeE7: 1270000000, timestamp: new Date(start + i * 300e3).toISOString() });
  }
  for (let i = 1; i <= 5; i++) {
    locations.push({ latitudeE7: 375000000 + i * 100000, longitudeE7: 1270000000, timestampMs: String(start + (9 + i) * 300e3) });
  }
  locations.push({ latitudeE7: 100000000, longitudeE7: 100000000, accuracy: 5000, timestampMs: String(start) });
  const d = load({ locations });
  assert.equal(d.points.length, 15);
  assert.equal(d.visits.length, 1);
  assert.equal(d.visits[0].end - d.visits[0].start, 45 * 60e3);
});

test('files that are not a timeline are rejected', () => {
  for (const bad of [{}, [], null, 5, { semanticSegments: [] }, [{ foo: 1 }]]) {
    assert.throws(() => parseTimeline(bad), /위치 기록을 찾지 못했어요/);
  }
});

test('a file cut off anywhere keeps its complete records', () => {
  const tricky = 'a "quote", a \\\\ and ]}[{';
  const records = [1, 2, 3].map((n) => ({ n, visit: { top: { text: tricky } }, path: [{ p: 1 }, { p: 2 }] }));
  const layouts = [
    [records, (json) => json],
    [{ semanticSegments: records, rawSignals: [{ a: {} }] }, (json) => json.semanticSegments],
  ];
  for (const [whole, list] of layouts) {
    for (const indent of [0, 2]) {
      const text = JSON.stringify(whole, null, indent);
      assert.deepEqual(readJson(`\r\n${text}\r\n`), { json: whole, cutOff: false });
      let most = 0;
      for (let n = 1; n < text.length; n++) {
        const { json, cutOff } = readJson(text.slice(0, n));
        assert.ok(cutOff, `cut at ${n}`);
        const kept = json ? list(json) : [];
        assert.deepEqual(kept, records.slice(0, kept.length), `cut at ${n}`);
        assert.ok(kept.length >= most, `cut at ${n} lost a record`);
        most = kept.length;
      }
      assert.equal(most, 3);
    }
  }
  for (const broken of ['', 'hello', '{"a": oops}', '[{]', '[1] x']) assert.throws(() => readJson(broken), SyntaxError);
});

test('a long stay logged as an activity becomes a stay and a short move', () => {
  const start = Date.parse('2024-05-03T00:00:00Z');
  const at = (hours) => new Date(start + hours * 3600e3).toISOString();
  const walk = (hours, distanceMeters, ...extra) =>
    load([
      {
        startTime: at(0),
        endTime: at(hours),
        activity: { start: 'geo:37.5,127.0', end: 'geo:37.504,127.0', topCandidate: { type: 'walking' }, distanceMeters },
      },
      ...extra,
    ]);

  const d = walk(24, '450.0');
  const moved = start + 23.9 * 3600e3;
  near(d.visits[0].end, moved, 1);
  assert.deepEqual([d.visits.length, d.visits[0].start, d.visits[0].lat], [1, start, 37.5]);
  assert.deepEqual([d.activities.length, d.activities[0].end, d.activities[0].mode], [1, start + 24 * 3600e3, 'walk']);
  assert.equal(d.slow, undefined);
  assert.deepEqual(buildTrack(d, ALL).mode, ['stay', 'walk']);

  // It uses the known place nearby, with its label
  const known = { startTime: at(30), endTime: at(31), visit: { topCandidate: { semanticType: 'Home', placeLocation: 'geo:37.501,127.0' } } };
  const snapped = walk(24, '450.0', known);
  assert.deepEqual([snapped.visits[0].lat, snapped.visits[0].place], [37.501, 'home']);
  near(buildTrack(snapped, { from: start, to: start + 24 * 3600e3 }).totalKm, 0.334, 0.01); // no detour

  // Real trips stay trips
  for (const real of [walk(5, '15000.0'), walk(5, undefined), walk(1, '200.0')]) {
    assert.deepEqual([real.visits.length, real.activities[0].mode, real.activities[0].start], [0, 'walk', start]);
  }
  const elsewhere = { startTime: at(0), endTime: at(24), timelinePath: [{ point: 'geo:37.6,127.0', durationMinutesOffsetFromStartTime: '600' }] };
  const trip = walk(24, '450.0', elsewhere);
  assert.deepEqual([trip.visits.length, trip.activities.length], [0, 0]);
  assert.ok(buildTrack(trip, ALL).totalKm > 20);
});

test('homes are guessed from local nights', () => {
  const H = 3600e3;
  const from = Date.parse('2024-05-03T00:00:00+09:00');
  const visit = (day, a, b, lat) => ({ start: from + (day * 24 + a) * H, end: from + (day * 24 + b) * H, lat, lng: 127, name: null, place: null });
  const offsets = [[from, 540]];
  const guess = (visits) => findHomes(visits, offsets).map((h) => Math.round(h.lat * 1000) / 1000);
  const days = (n, first = 0) => Array.from({ length: n }, (_, i) => i + first);

  // Short nights at home, long days at work
  const week = days(8).flatMap((day) => [visit(day, 0, 5, 37.5), visit(day, 8, 23, 37.6)]);
  assert.deepEqual(guess(week), [37.5]);
  // One night can be split into two short stays
  assert.deepEqual(guess(days(6).flatMap((day) => [visit(day, 0, 2, 37.5), visit(day, 3, 5, 37.5)])), [37.5]);
  // A poor first fix, 300 m off, hardly moves the home
  const poor = findHomes([visit(0, 0, 1, 37.5027), ...days(9, 1).map((day) => visit(day, 0, 8, 37.5))], offsets);
  assert.ok(haversine(poor[0].lat, poor[0].lng, 37.5, 127) < 0.01);
  // Not a four-night trip, and not a one-week hotel in a longer file
  assert.deepEqual(guess(days(4).map((day) => visit(day, 0, 8, 35))), []);
  assert.deepEqual(guess([...days(20).map((day) => visit(day, 0, 7, 37.5)), ...days(7, 20).map((day) => visit(day, 0, 8, 35))]), [37.5]);
  // Everyone who moved house in a long file has two homes
  assert.deepEqual(guess([...days(200).map((day) => visit(day, 0, 7, 37.5)), ...days(40, 200).map((day) => visit(day, 0, 7, 36))]), [37.5, 36]);
  // Google's own label wins
  assert.deepEqual(guess([...week, { ...visit(9, 10, 11, 33), place: 'home' }]), [33]);
});

test('unmarked sample data: the home is guessed and hidden', () => {
  const d = load(makeSample());
  const real = findHomes(d.visits, d.offsets)[0];
  d.visits = d.visits.map((v) => ({ ...v, place: null }));
  const homes = findHomes(d.visits, d.offsets);
  assert.equal(homes.length, 1);
  assert.ok(haversine(homes[0].lat, homes[0].lng, real.lat, real.lng) < 0.05);
  const track = buildTrack(d, { ...ALL, homes, homeShift: 2 });
  assert.ok(Math.min(...track.latlng.map(([a, b]) => haversine(a, b, real.lat, real.lng))) > 0.35);
});

test('loading the same file twice changes nothing', () => {
  assert.deepEqual(load(makeSample(), makeSample()).visits, load(makeSample()).visits);
  assert.equal(load(makeSample(), makeSample()).points.length, load(makeSample()).points.length);
});

// --- Dates and places ----------------------------------------------------------------

test('days follow the local time zone of the place', () => {
  const offsets = [
    [Date.parse('2024-05-01T00:00:00Z'), 540],
    [Date.parse('2024-05-10T00:00:00Z'), -420],
  ];
  assert.equal(offsetAt(offsets, 0), 540);
  assert.equal(dayStart('2024-05-03', offsets), Date.parse('2024-05-03T00:00:00+09:00'));
  assert.equal(dayStart('2024-05-20', offsets), Date.parse('2024-05-20T00:00:00-07:00'));
  assert.equal(localDate(Date.parse('2024-05-03T00:30:00+09:00'), offsets), '2024-05-03');
});

test('city names', () => {
  const expected = [
    [37.5665, 126.978, '서울'],
    [37.5133, 127.1001, '서울'],
    [37.2636, 127.0286, '수원'],
    [33.4996, 126.5312, '제주'],
    [33.2541, 126.5601, '서귀포'],
    [35.1796, 129.0756, '부산'],
    [21.0285, 105.8542, '하노이'],
    [41.8986, 12.4769, '로마'],
    [34.6937, 135.5023, '오사카'],
  ];
  for (const [lat, lng, name] of expected) assert.equal(cities.find(lat, lng)?.name, name);
  assert.equal(cities.find(30, -40), null); // mid-Atlantic
});

test('airports are named after the city they serve', () => {
  const expected = [
    [37.5587, 126.7945, '서울'], // Gimpo
    [37.4602, 126.4407, '서울'], // Incheon
    [34.432, 135.2304, '오사카'], // Kansai
    [35.772, 140.3929, '도쿄'], // Narita
    [33.5071, 126.493, '제주'],
    [35.1795, 128.9382, '부산'], // Gimhae
    [36.7166, 127.499, '청주'],
    [33.5859, 130.4507, '후쿠오카'],
    [13.69, 100.7501, '방콕'],
    [49.0097, 2.5479, '파리'],
  ];
  for (const [lat, lng, name] of expected) assert.equal(cities.findHub(lat, lng)?.name, name);
});

test('the place text never names a city the traveller has left', () => {
  const d = load(makeSample());
  const track = buildTrack(d, ALL);
  for (const seconds of [15, 30, 60]) {
    const scene = buildScene(track, d, cities, { ...VIEW, seconds });
    for (let n = 0; n < scene.totalFrames; n++) {
      const s = scene.frame(n);
      if (!s.place.includes(',')) continue; // a flight or only a country
      const city = cities.find(latFromY(s.y), lngFromX(s.x)).name;
      assert.ok(s.place.startsWith(`${city},`), `${seconds}s frame ${n}: "${s.place}" while in ${city}`);
    }
  }
});

test('sample trips are found, newest first', () => {
  const d = load(makeSample());
  const homes = findHomes(d.visits);
  assert.equal(homes.length, 1);
  const trips = findTrips(d, homes, cities);
  assert.equal(trips.length, 2);
  assert.equal(localDate(trips[0].start, d.offsets), '2026-04-17');
  assert.equal(localDate(trips[0].end, d.offsets), '2026-04-19');
  assert.equal(trips[0].names[0], '오사카');
  assert.equal(localDate(trips[1].start, d.offsets), '2026-04-10');
});

test('a short unmarked file is not mistaken for a home', () => {
  const d = load(makeSample());
  const unmarked = d.visits.map((v) => ({ ...v, place: null }));
  assert.equal(findHomes(unmarked.slice(0, 8)).length, 0);
});

// --- Track ---------------------------------------------------------------------------

test('hidden homes: nothing is drawn near the real home', () => {
  const d = load(makeSample());
  const homes = findHomes(d.visits);
  const closest = (track) => Math.min(...track.latlng.map(([a, b]) => haversine(a, b, homes[0].lat, homes[0].lng)));
  near(closest(buildTrack(d, { ...ALL, homes })), 0, 0.01);
  for (let angle = 0; angle < 6.28; angle += 0.3) {
    const track = buildTrack(d, { ...ALL, homes, homeShift: angle });
    assert.ok(closest(track) > 0.35, `angle ${angle}: ${closest(track)}`);
    for (const s of track.stays.filter((k) => k.place === 'home')) {
      assert.ok(haversine(s.lat, s.lng, homes[0].lat, homes[0].lng) > 0.5);
    }
  }
});

test('GPS spikes are removed, flights are kept and curved', () => {
  const at = (min) => Date.parse('2024-05-03T00:00:00Z') + min * 60e3;
  const pt = (min, lat, lng) => ({ t: at(min), lat, lng, rank: 2 });
  const base = { visits: [], activities: [], offsets: [] };

  const spiky = buildTrack({ ...base, points: [pt(0, 37.5, 127), pt(1, 35, 129), pt(2, 37.51, 127.01)] }, ALL);
  assert.ok(spiky.totalKm < 5);

  const flight = buildTrack({ ...base, points: [pt(0, 37.46, 126.44), pt(660, 33.94, -118.4)] }, ALL);
  assert.ok(flight.mode.every((m) => m === 'flight'));
  near(flight.totalKm, 9640, 60);
  assert.ok(flight.maxX - flight.minX < 0.5, 'takes the short way over the Pacific');
  assert.ok(Math.min(...flight.y) < mercY(45), 'bends north');
});

// A visit, then an activity that starts `km` north of it `seconds` later.
const jump = (km, seconds = 0, type = 'walking') => {
  const t = (s) => new Date(Date.parse('2024-05-03T00:00:00Z') + s * 1000).toISOString();
  const lat = 36 + km / 111.195;
  return load([
    { startTime: t(0), endTime: t(3600), visit: { topCandidate: { placeLocation: 'geo:36,127' } } },
    {
      startTime: t(3600 + seconds),
      endTime: t(5400 + seconds),
      activity: { start: `geo:${lat},127`, end: `geo:${lat + 0.01},127`, topCandidate: { type } },
    },
  ]);
};

test('a jump between two records is a gap, not travel', () => {
  for (const km of [5, 120, 300]) {
    const track = buildTrack(jump(km), ALL);
    assert.deepEqual([...new Set(track.mode)], ['stay', 'gap', 'walk'], `${km} km`);
    near(track.totalKm, 1.11, 0.01);
    near(track.drawn.at(-1), km + 1.11, 0.5);
    assert.equal(track.drawn.length, track.km.length);
  }
  for (const d of [jump(1.5), jump(50, 3600)]) assert.ok(!buildTrack(d, ALL).mode.includes('gap'));
});

test('a gap takes time on screen, names no city and stays in view', () => {
  const d = jump(300);
  const scene = buildScene(buildTrack(d, ALL), d, cities, { ...VIEW, seconds: 15 });
  let shown = 0;
  for (let n = 0; n < scene.totalFrames; n++) {
    const s = scene.frame(n);
    if (!s.started || s.outroSeconds > 0) continue;
    const scale = 512 * 2 ** s.view.z;
    assert.ok(Math.abs((s.x - s.view.x) * scale) < 960 * 0.45 && Math.abs((s.y - s.view.y) * scale) < 540 * 0.45, `frame ${n}`);
    if (scene.track.mode[s.leg] !== 'gap') continue;
    shown++;
    assert.equal(s.place, '기록 없음');
  }
  assert.ok(shown > 30, `only ${shown} frames`);
  assert.equal(scene.frame(scene.totalFrames - 1).km, scene.track.totalKm);
});

test('minute-rounded path points on a fast train are not a gap', () => {
  const t = Date.parse('2024-05-03T00:00:00Z');
  const points = [0, 1, 1.02, 3].map((min, i) => ({ t: t + min * 60e3, lat: 36 + (i * 5) / 111.2, lng: 127, rank: 2 }));
  const track = buildTrack({ points, visits: [], activities: [{ start: t, end: t + 3 * 60e3, mode: 'train' }], offsets: [] }, ALL);
  assert.deepEqual([...new Set(track.mode)], ['train']);
});

test('a home marked by hand is hidden like a detected one', () => {
  const d = load(makeSample());
  const real = findHomes(d.visits)[0];
  assert.ok(haversine(mainPlace(d).lat, mainPlace(d).lng, real.lat, real.lng) < 0.4);
  d.visits = d.visits.map((v) => ({ ...v, place: null }));
  for (let way = 0; way < 6.28; way += 0.8) {
    // Marked 350 m away from the real home, in every direction
    const marked = { lat: real.lat + (0.35 * Math.cos(way)) / 111.2, lng: real.lng + (0.35 * Math.sin(way)) / 88.2 };
    assert.ok(findTrips(d, [marked], cities).length === 2);
    for (let angle = 0; angle < 6.28; angle += 0.8) {
      const track = buildTrack(d, { ...ALL, homes: [marked], homeShift: angle });
      const closest = Math.min(...track.latlng.map(([a, b]) => haversine(a, b, real.lat, real.lng)));
      assert.ok(closest > 0.04, `${way}/${angle}: ${closest}`);
    }
  }
});

test('no movement in the range gives null', () => {
  const d = load(makeSample());
  assert.equal(buildTrack(d, { from: 0, to: 1000 }), null);
  const night = Date.parse('2026-04-07T01:00:00+09:00');
  assert.equal(buildTrack(d, { from: night, to: night + 3600e3 }), null);
});

// --- Scene ---------------------------------------------------------------------------

test('schedule fills the given time and never goes backwards', () => {
  const track = buildTrack(load(makeSample()), ALL);
  const { at } = scheduleTrack(track, 30);
  near(at[at.length - 1], 30, 1e-6);
  for (let i = 1; i < at.length; i++) assert.ok(at[i] >= at[i - 1]);
});

test('the traveller stays on screen in every frame of every layout', () => {
  const d = load(makeSample());
  const homes = findHomes(d.visits);
  const trip = findTrips(d, homes, cities)[0];
  const layouts = [
    [960, 540],
    [540, 960],
    [540, 540],
  ];
  for (const range of [ALL, { from: trip.start, to: trip.end }]) {
    const track = buildTrack(d, range);
    for (const [width, height] of layouts) {
      for (const camera of ['follow', 'fixed']) {
        for (const seconds of [15, 60]) {
          const scene = buildScene(track, d, cities, { ...VIEW, width, height, camera, seconds });
          for (let n = 0; n < scene.totalFrames; n++) {
            const s = scene.frame(n);
            if (!s.started || s.outroSeconds > 0) continue;
            const scale = 512 * 2 ** s.view.z;
            const dx = Math.abs((s.x - s.view.x) * scale);
            const dy = Math.abs((s.y - s.view.y) * scale);
            const where = `${width}x${height} ${camera} ${seconds}s frame ${n}`;
            assert.ok(dx < width * 0.45 && dy < height * 0.45, `${where}: ${dx}, ${dy}`);
          }
        }
      }
    }
  }
});

test('the camera moves smoothly', () => {
  const d = load(makeSample());
  const scene = buildScene(buildTrack(d, ALL), d, cities, { ...VIEW, seconds: 60 });
  let prev = scene.frame(0).view;
  for (let n = 1; n < scene.totalFrames; n++) {
    const { view } = scene.frame(n);
    const jump = Math.hypot(view.x - prev.x, view.y - prev.y) * 512 * 2 ** Math.min(view.z, prev.z);
    assert.ok(Math.abs(view.z - prev.z) < 0.35, `zoom jump ${view.z - prev.z} at ${n}`);
    assert.ok(jump < 60, `camera jump ${jump}px at ${n}`);
    prev = view;
  }
});

test('the final frame shows the whole distance', () => {
  const d = load(makeSample());
  const track = buildTrack(d, ALL);
  const scene = buildScene(track, d, cities, { ...VIEW, seconds: 20 });
  const last = scene.frame(scene.totalFrames - 1);
  near(last.km, track.totalKm, 1e-6);
  assert.equal(last.progress, 1);
  assert.equal(scene.stats.countries, 2);
});

test('separate stretches without a transport mode are not joined by a line', () => {
  const lines = [];
  globalThis.Path2D = class {
    moveTo(x, y) {
      this.at = [x, y];
    }
    lineTo(x, y) {
      if (this.at) lines.push([this.at[0], x]);
      this.at = [x, y];
    }
  };
  try {
    // Unknown, a stay, walking far away, a stay, unknown again
    const track = { x: [0.1, 0.101, 0.101, 0.5, 0.5, 0.501], y: [0, 0, 0, 0, 0, 0], mode: [null, 'stay', 'walk', 'stay', null] };
    const g = { zoom: 12, u: 1, W: 1000, H: 1000, px: (x) => x * 1000, py: () => 500 };
    const renderer = Object.create(Renderer.prototype);
    renderer.trailPaths({ track }, { leg: 4, x: 0.501, y: 0 }, g, 0);
    const long = lines.filter(([a, b]) => Math.abs(a - b) > 50);
    assert.equal(lines.length, 3);
    assert.deepEqual(long, [[101, 500]]); // only the walk itself
  } finally {
    delete globalThis.Path2D;
  }
});

test('helpers', () => {
  near(lngFromX(mercX(127.1)), 127.1);
  near(latFromY(mercY(-37.4)), -37.4);
  assert.equal(durationText(95 * 60e3), '1시간 35분');
  assert.equal(durationText(26 * 3600e3), '1일 2시간');
  assert.equal(durationText(40 * 60e3), '40분');
  assert.deepEqual(calm(['a', 'b', 'c', 'c'], ['K', 'K', 'J', 'J'], 2), ['K', 'K', 'c', 'c']);
  assert.deepEqual(steady(['a', 'a', 'a', 'b', 'a', 'a', 'a'], 2), ['a', 'a', 'a', 'a', 'a', 'a', 'a']);
});
