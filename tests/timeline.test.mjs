// Run with: node --test tests/timeline.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { CityIndex, haversine, latFromY, lngFromX, mercX, mercY } from '../app/geo.js';
import { mergeData, normalizeMode, offsetAt, parseLatLng, parseTimeline } from '../app/parser.js';
import { buildTrack, dayStart, findHomes, findTrips, localDate } from '../app/track.js';
import { buildScene, calm, durationText, scheduleTrack, steady } from '../app/scene.js';
import { makeSample } from '../app/sample.js';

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

test('helpers', () => {
  near(lngFromX(mercX(127.1)), 127.1);
  near(latFromY(mercY(-37.4)), -37.4);
  assert.equal(durationText(95 * 60e3), '1시간 35분');
  assert.equal(durationText(26 * 3600e3), '1일 2시간');
  assert.equal(durationText(40 * 60e3), '40분');
  assert.deepEqual(calm(['a', 'b', 'c', 'c'], ['K', 'K', 'J', 'J'], 2), ['K', 'K', 'c', 'c']);
  assert.deepEqual(steady(['a', 'a', 'a', 'b', 'a', 'a', 'a'], 2), ['a', 'a', 'a', 'a', 'a', 'a', 'a']);
});
