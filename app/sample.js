// Made-up timeline in the Android export format, for trying the app without your own data:
// three weeks in Seoul, with a Jeju trip and an Osaka trip.

const MIN = 60_000;
const PLACES = {
  home: [37.5663, 126.9779],
  work: [37.4979, 127.0276],
  cafe: [37.5446, 127.0559],
  gimpo: [37.5587, 126.7945],
  incheon: [37.4602, 126.4407],
  jejuAirport: [33.5071, 126.493],
  aewol: [33.4629, 126.3095],
  hyeopjae: [33.394, 126.2396],
  seogwipo: [33.2475, 126.5623],
  seongsan: [33.4581, 126.9425],
  kansai: [34.432, 135.2304],
  namba: [34.6661, 135.5014],
  osakaCastle: [34.6873, 135.5259],
  kyoto: [34.9949, 135.785],
  nara: [34.685, 135.843],
};

export function makeSample() {
  let seed = 7;
  const random = () => {
    seed = (seed * 16807) % 2147483647;
    return seed / 2147483647;
  };
  const segments = [];
  let now = Date.parse('2026-04-06T00:00:00+09:00');
  let here = 'home';

  const iso = (t) => `${new Date(t + 540 * MIN).toISOString().slice(0, 23)}+09:00`;
  const point = ([lat, lng]) => `${lat.toFixed(7)}°, ${lng.toFixed(7)}°`;

  const stayUntil = (time) => {
    const end = Date.parse(`${time}:00+09:00`);
    segments.push({
      startTime: iso(now),
      endTime: iso(end),
      startTimeTimezoneUtcOffsetMinutes: 540,
      endTimeTimezoneUtcOffsetMinutes: 540,
      visit: {
        hierarchyLevel: 0,
        probability: 0.9,
        topCandidate: {
          placeId: `sample-${here}`,
          semanticType: here === 'home' ? 'HOME' : here === 'work' ? 'WORK' : 'UNKNOWN',
          placeLocation: { latLng: point(PLACES[here]) },
        },
      },
    });
    now = end;
  };

  const go = (place, minutes, type) => {
    const [a, b] = [PLACES[here], PLACES[place]];
    const end = now + minutes * MIN;
    const base = { startTime: iso(now), endTime: iso(end) };
    if (type !== 'FLYING') {
      // A wobbly line between the two places; the sample knows nothing about real roads.
      const bend = (random() - 0.5) * 0.3;
      const path = [];
      for (let i = 1; i < 14; i++) {
        const f = i / 14;
        const side = Math.sin(f * Math.PI) * bend + Math.sin(f * 11) * 0.025;
        path.push({
          point: point([a[0] + (b[0] - a[0]) * f + (b[1] - a[1]) * side, a[1] + (b[1] - a[1]) * f - (b[0] - a[0]) * side]),
          time: iso(now + minutes * MIN * f),
        });
      }
      segments.push({ ...base, timelinePath: path });
    }
    segments.push({
      ...base,
      activity: { start: { latLng: point(a) }, end: { latLng: point(b) }, topCandidate: { type, probability: 0.9 } },
    });
    here = place;
    now = end;
  };

  const workdays = (from, to) => {
    for (let day = from; day <= to; day++) {
      const d = `2026-04-${String(day).padStart(2, '0')}`;
      stayUntil(`${d}T08:20`);
      go('work', 45, 'IN_SUBWAY');
      stayUntil(`${d}T18:30`);
      if (day % 2) {
        go('cafe', 25, 'IN_BUS');
        stayUntil(`${d}T21:00`);
      }
      go('home', 40, 'IN_SUBWAY');
    }
  };

  workdays(6, 9);
  stayUntil('2026-04-10T07:30');
  go('gimpo', 50, 'IN_SUBWAY');
  stayUntil('2026-04-10T09:40');
  go('jejuAirport', 70, 'FLYING');
  stayUntil('2026-04-10T11:30');
  go('aewol', 40, 'IN_PASSENGER_VEHICLE');
  stayUntil('2026-04-10T14:30');
  go('hyeopjae', 25, 'CYCLING');
  stayUntil('2026-04-11T10:00');
  go('seogwipo', 60, 'IN_PASSENGER_VEHICLE');
  stayUntil('2026-04-12T09:00');
  go('seongsan', 70, 'IN_PASSENGER_VEHICLE');
  stayUntil('2026-04-12T15:00');
  go('jejuAirport', 65, 'IN_BUS');
  stayUntil('2026-04-12T18:00');
  go('gimpo', 70, 'FLYING');
  go('home', 55, 'IN_SUBWAY');
  workdays(13, 16);
  stayUntil('2026-04-17T06:00');
  go('incheon', 70, 'IN_TRAIN');
  stayUntil('2026-04-17T09:30');
  go('kansai', 105, 'FLYING');
  stayUntil('2026-04-17T12:20');
  go('namba', 50, 'IN_TRAIN');
  stayUntil('2026-04-17T16:00');
  go('osakaCastle', 45, 'WALKING');
  stayUntil('2026-04-17T18:30');
  go('namba', 25, 'IN_SUBWAY');
  stayUntil('2026-04-18T09:00');
  go('kyoto', 60, 'IN_TRAIN');
  stayUntil('2026-04-18T18:00');
  go('namba', 60, 'IN_TRAIN');
  stayUntil('2026-04-19T09:30');
  go('nara', 50, 'IN_TRAIN');
  stayUntil('2026-04-19T14:30');
  go('kansai', 90, 'IN_TRAIN');
  stayUntil('2026-04-19T19:00');
  go('incheon', 110, 'FLYING');
  go('home', 70, 'IN_TRAIN');
  workdays(20, 24);
  stayUntil('2026-04-25T09:00');

  return { semanticSegments: segments };
}
