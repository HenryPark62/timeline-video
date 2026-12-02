import { CityIndex } from './geo.js';
import { buildTrack, dayStart, findHomes, findTrips, localDate, mainPlace } from './track.js';
import { buildScene, suggestSeconds } from './scene.js';
import { Renderer } from './renderer.js';
import { exportVideo } from './exporter.js';
import { HomePicker } from './homepicker.js';
import { THEMES } from './themes.js';
import { makeSample } from './sample.js';

const DAY = 86_400_000;
const LENGTHS = [15, 20, 30, 45, 60, 90, 120, 180];

const el = Object.fromEntries([...document.querySelectorAll('[id]')].map((node) => [node.id, node]));

for (const [id, theme] of Object.entries(THEMES)) el.theme.add(new Option(theme.name, id));
el.seconds.add(new Option('자동', 'auto'));
for (const s of LENGTHS) el.seconds.add(new Option(s < 60 ? `${s}초` : `${s / 60}분`.replace('1.5분', '1분 30초'), s));

let data = null;
let homes = [];
let homesFrom = 'google'; // or 'guess' or 'user'
let cities = null;
let scene = null;
let renderer = null;
let position = 0; // preview position in seconds
let playing = false;
let dirty = false; // the preview needs to be redrawn
let exporting = null; // AbortController while a video is being made
let resultUrl = null;
let picking = false; // the home map is open
let mapOk = true; // whether the chosen map style could be loaded

const citiesReady = fetch('data/cities.json')
  .then((res) => {
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return res.json();
  })
  .then((rows) => {
    cities = new CityIndex(rows);
  })
  .catch((err) => console.error('City names unavailable:', err));

function showError(node, message) {
  node.textContent = message ?? '';
  node.hidden = !message;
}

/** Whether the browser draws maps without a GPU, which makes exporting many times slower. */
const softwareGraphics = (() => {
  const gl = document.createElement('canvas').getContext('webgl');
  if (!gl) return false; // the map shows its own error
  const info = gl.getExtension('WEBGL_debug_renderer_info');
  const name = String(gl.getParameter(info ? info.UNMASKED_RENDERER_WEBGL : gl.RENDERER));
  gl.getExtension('WEBGL_lose_context')?.loseContext();
  return /swiftshader|llvmpipe|softpipe|software|basic render/i.test(name);
})();

/** A rough export time without a GPU, from measurements on a fast desktop CPU. */
function slowText(frames, width, height) {
  const minutes = Math.max(1, Math.round((frames * (0.13 + 0.045 * ((width * height) / 1e6))) / 60));
  const lower = Number(el.quality.value) > 720 || Number(el.fps.value) > 30;
  return (
    `이 브라우저는 그래픽 가속(GPU)을 쓰지 못하고 있어서 영상 만들기가 느려요. 지금 설정이면 약 ${minutes}분, PC에 따라 그보다 더 걸릴 수 있어요. ` +
    (lower ? '화질을 720p·30fps로 낮추거나 길이를 줄이면 빨라져요. ' : '길이를 줄이면 빨라져요. ') +
    '브라우저 설정에서 ‘그래픽 가속 사용’을 켜고 다시 열면 훨씬 빨라질 수 있어요.'
  );
}

// --- Loading files -------------------------------------------------------------------

let worker = null;

function parseFiles(files) {
  worker?.terminate(); // a newer selection replaces one still loading
  worker = new Worker(new URL('./worker.js', import.meta.url), { type: 'module' });
  return new Promise((resolve, reject) => {
    worker.onmessage = ({ data: msg }) => {
      if (msg.type === 'progress') el.fileNote.textContent = `${msg.name} 읽는 중…`;
      if (msg.type === 'done') resolve(msg);
      if (msg.type === 'error') reject(new Error(msg.message));
    };
    worker.onerror = () => reject(new Error('파일이 너무 커서 처리하지 못했어요.'));
    worker.postMessage(files);
  });
}

async function load(files) {
  if (!files.length || exporting || picking) return;
  showError(el.fileError);
  const before = [el.fileTitle.textContent, el.fileNote.textContent];
  el.fileTitle.textContent = '불러오는 중…';
  let parsed;
  try {
    parsed = await parseFiles(files);
    await citiesReady;
  } catch (err) {
    [el.fileTitle.textContent, el.fileNote.textContent] = before;
    showError(el.fileError, err.message);
    return;
  } finally {
    el.file.value = ''; // so the same file can be chosen again
  }

  data = parsed.data;
  homes = findHomes(data.visits, data.offsets);
  homesFrom = data.visits.some((v) => v.place === 'home') ? 'google' : 'guess';
  el.hideHome.checked = true; // hidden by default for every new file
  showError(
    el.fileWarn,
    parsed.cutOff ? '파일이 중간에 잘려 있어서 온전한 기록만 불러왔어요. 잘린 뒷부분의 이동은 영상에 나오지 않아요.' : '',
  );
  const [first, last] = dataRange();
  el.fileTitle.textContent = files.length === 1 ? files[0].name : `파일 ${files.length}개`;
  el.fileNote.textContent = `${first} – ${last} · 다른 파일로 바꾸려면 누르세요`;
  for (const input of [el.from, el.to]) {
    input.min = first;
    input.max = last;
  }
  showHomeState();

  const trips = showTrips();
  el.guide.hidden = true;
  for (const node of [el.settings, el.actions, el.stage]) node.hidden = false;
  selectBest(trips);
}

/** Start with a period that makes a good video, so nothing needs to be set by hand. */
function selectBest(trips) {
  const recorded = (from, to) => {
    const track = trackFor(from, to);
    return track ? { km: track.totalKm, share: track.totalKm / track.drawn[track.drawn.length - 1] } : { km: 0, share: 0 };
  };
  // The newest trip, unless most of it is missing
  const trip = trips.findIndex((t) => {
    const r = recorded(localDate(t.start, data.offsets), localDate(t.end, data.offsets));
    return r.km >= 5 && r.share >= 0.5;
  });
  if (trip >= 0) return selectTrip(trips[trip], el.trips.children[trip]);

  // Otherwise all of a short file, or the shortest recent period with enough movement
  const [first, last] = dataRange();
  const days = (Date.parse(last) - Date.parse(first)) / DAY + 1;
  const choices = days <= 60 ? [0] : [30, 365, 0];
  const best = choices.find((n) => !n || recorded(...lastDays(n)).km >= 5);
  selectDays(best, el.ranges.querySelector(`[data-days="${best}"]`));
}

function showHomeState() {
  const guess = homesFrom === 'guess' ? '자주 머문 곳을 보고 추정한 ' : '';
  el.homeNote.textContent = homes.length
    ? `${guess}집 ${homes.length}곳 주변 약 1km 안의 경로를 다른 지점 하나로 뭉쳐서 보여줘요.${guess && ' 맞는지 아래에서 확인해 주세요.'} 회사나 학교는 숨기지 않아요.`
    : '기록에서 집을 찾지 못해 지금은 숨길 수 없어요. 아래에서 집을 지정해 주세요.';
  el.hideHome.disabled = !homes.length;
  el.pickHome.textContent = homes.length ? '지도에서 집 확인하거나 바꾸기' : '지도에서 집 지정하기';
}

const homePicker = new HomePicker(el);

el.pickHome.addEventListener('click', async () => {
  if (picking || exporting) return;
  picking = true;
  playing = false;
  updateControls();
  let chosen;
  try {
    chosen = await homePicker.choose(homes, mainPlace(data));
  } finally {
    picking = false;
    renderer?.resumeClock();
    dirty = true;
  }
  if (!chosen) return;
  homes = chosen;
  homesFrom = 'user';
  if (homes.length) el.hideHome.checked = true;
  showHomeState();
  showTrips();
  markPressed(null);
  rebuild();
});

function dataRange() {
  let first = Infinity;
  let last = -Infinity;
  if (data.points.length) {
    first = data.points[0].t;
    last = data.points[data.points.length - 1].t;
  }
  if (data.visits.length) {
    first = Math.min(first, data.visits[0].start);
    last = Math.max(last, data.visits[data.visits.length - 1].end);
  }
  return [localDate(first, data.offsets), localDate(last, data.offsets)];
}

el.file.addEventListener('change', () => load([...el.file.files]));
el.sample.addEventListener('click', () => {
  load([new File([JSON.stringify(makeSample())], '예시 데이터', { type: 'application/json' })]);
});
for (const type of ['dragover', 'dragleave', 'drop']) {
  document.addEventListener(type, (e) => {
    e.preventDefault();
    el.drop.classList.toggle('over', type === 'dragover');
    if (type === 'drop') load([...e.dataTransfer.files]);
  });
}

// --- Period --------------------------------------------------------------------------

function markPressed(button) {
  for (const b of document.querySelectorAll('.trips button, .chips button')) {
    b.setAttribute('aria-pressed', String(b === button));
  }
}

function showTrips() {
  const trips = findTrips(data, homes, cities);
  el.tripBox.hidden = !trips.length;
  el.trips.replaceChildren(
    ...trips.map((trip) => {
      const button = document.createElement('button');
      button.type = 'button';
      const when = document.createElement('span');
      const [a, b] = [localDate(trip.start, data.offsets), localDate(trip.end, data.offsets)];
      when.textContent = a === b ? a : `${a} – ${b.slice(a.slice(0, 4) === b.slice(0, 4) ? 5 : 0)}`;
      button.append(trip.names.join(' · ') || '여행', when);
      button.addEventListener('click', () => selectTrip(trip, button));
      return button;
    }),
  );
  return trips;
}

function setDates(from, to, button, title) {
  el.from.value = from;
  el.to.value = to;
  el.title.value = title;
  markPressed(button);
  position = 0;
  rebuild();
}

function selectTrip(trip, button) {
  const title = trip.names.length ? `${trip.names[0]} 여행` : '';
  setDates(localDate(trip.start, data.offsets), localDate(trip.end, data.offsets), button, title);
}

/** First and last date of the newest `days` days; 0 means everything. */
function lastDays(days) {
  const [first, last] = dataRange();
  const start = new Date(Date.parse(last) - (days - 1) * DAY).toISOString().slice(0, 10);
  return [days && start > first ? start : first, last];
}

function selectDays(days, button) {
  setDates(...lastDays(days), button, '');
}

for (const button of el.ranges.children) {
  button.addEventListener('click', () => selectDays(Number(button.dataset.days), button));
}
for (const input of [el.from, el.to]) {
  input.addEventListener('change', () => {
    markPressed(null);
    position = 0;
    rebuild();
  });
}

// --- Scene ---------------------------------------------------------------------------

/**
 * Kept between videos: if the hidden zone moved, videos could be compared to find the home.
 * A cookie, because localStorage would start over whenever the local server uses another port.
 * No `path`, so it stays in this app's folder and other pages on the same host don't get it.
 */
function homeShift() {
  let angle = Number.parseFloat(document.cookie.match(/(?:^|; )homeShift=([\d.]+)/)?.[1]);
  if (!Number.isFinite(angle)) angle = Math.random() * Math.PI * 2;
  document.cookie = `homeShift=${angle.toFixed(6)}; max-age=34560000; SameSite=Strict`; // renewed on every use
  return angle;
}

function videoSize() {
  const short = Number(el.quality.value);
  const [a, b] = el.aspect.value.split(':').map(Number);
  const long = Math.round((short * Math.max(a, b)) / Math.min(a, b) / 2) * 2;
  return a >= b ? [long, short] : [short, long];
}

function failScene(message) {
  scene = null;
  playing = false;
  showError(el.sceneError, message);
  showError(el.slowWarn);
  el.make.disabled = true;
  el.play.disabled = true;
  el.seek.disabled = true;
  updateControls();
}

function trackFor(from, to) {
  const nextDay = new Date(Date.parse(to) + DAY).toISOString().slice(0, 10);
  return buildTrack(data, {
    from: dayStart(from, data.offsets),
    to: dayStart(nextDay, data.offsets) - 1,
    homes,
    homeShift: el.hideHome.checked && homes.length ? homeShift() : null,
  });
}

let buildId = 0;

async function rebuild() {
  if (!data || exporting) return;
  const id = ++buildId;
  showEditor();
  if (!el.from.value || !el.to.value) return failScene('시작일과 종료일을 골라 주세요.');
  if (el.from.value > el.to.value) return failScene('종료일이 시작일보다 빨라요.');

  const track = trackFor(el.from.value, el.to.value);
  if (!track) return failScene('이 기간에는 이동 기록이 없어요. 기간을 바꿔 보세요.');

  const suggested = suggestSeconds(track, LENGTHS);
  el.seconds.options[0].text = `자동 (${el.seconds.querySelector(`[value="${suggested}"]`).text})`;
  const [width, height] = videoSize();
  const view = Renderer.viewSize(width, height);
  const fixed = el.camera.value === 'fixed';
  const built = buildScene(track, data, cities, {
    seconds: el.seconds.value === 'auto' ? suggested : Number(el.seconds.value),
    fps: Number(el.fps.value),
    width: view.width,
    height: view.height,
    camera: fixed ? 'fixed' : 'follow',
    maxZoom: fixed ? 14 : Number(el.camera.value),
    title: el.title.value.trim(),
  });

  if (!renderer) {
    await document.fonts.load('700 40px Pretendard', '가A1');
    if (!renderer) renderer = new Renderer(el.canvas, document.body);
  }
  const themeOk = await renderer.setTheme(el.theme.value);
  if (id !== buildId) return; // settings changed again while the map style was loading
  mapOk = themeOk;
  showError(el.mapWarn, mapOk ? '' : '지도를 불러오지 못했어요. 인터넷 연결을 확인해 주세요. 지금 만들면 배경 없이 경로만 나와요.');
  renderer.lineColor = el.colorMode.value === 'mode' ? 'mode' : el.color.value;
  renderer.setSize(width, height);

  scene = built;
  position = Math.min(position, scene.seconds);
  el.seek.max = scene.totalFrames - 1;
  showError(el.sceneError);
  showError(el.slowWarn, softwareGraphics ? slowText(scene.totalFrames, width, height) : '');
  for (const node of [el.make, el.play, el.seek]) node.disabled = false;
  dirty = true;
  updateControls();
}

let titleTimer = 0;
el.title.addEventListener('input', () => {
  clearTimeout(titleTimer);
  titleTimer = setTimeout(rebuild, 300);
});
for (const input of [el.aspect, el.seconds, el.quality, el.fps, el.theme, el.camera, el.colorMode, el.color, el.hideHome]) {
  input.addEventListener('change', () => {
    el.color.disabled = el.colorMode.value === 'mode';
    rebuild();
  });
}

// --- Preview -------------------------------------------------------------------------

const timeText = (s) => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, '0')}`;
const currentFrame = () => Math.min(scene.totalFrames - 1, Math.floor(position * scene.fps));

function updateControls() {
  el.play.textContent = playing ? '❚❚' : '▶';
  el.play.setAttribute('aria-label', playing ? '일시정지' : '재생');
  el.seek.value = scene ? currentFrame() : 0;
  el.clock.textContent = scene ? `${timeText(position)} / ${timeText(scene.seconds)}` : '';
}

let lastTick = 0;
let redrawUntil = 0; // keep drawing a little after the last change, while labels fade in

function tick(now) {
  requestAnimationFrame(tick);
  const elapsed = Math.min(100, now - lastTick);
  lastTick = now;
  if (!scene || exporting || picking || !el.result.hidden) return;
  if (playing) {
    position += elapsed / 1000;
    if (position >= scene.seconds) {
      position = scene.seconds;
      playing = false;
    }
    dirty = true;
    updateControls();
  }
  if (dirty || !renderer.mapReady()) redrawUntil = now + 500;
  if (now > redrawUntil) return;
  dirty = false;
  renderer.draw(scene, currentFrame(), { elapsed });
}
requestAnimationFrame(tick);

el.play.addEventListener('click', () => {
  if (!playing && position >= scene.seconds) position = 0;
  playing = !playing;
  updateControls();
});
el.seek.addEventListener('input', () => {
  playing = false;
  position = Number(el.seek.value) / scene.fps;
  dirty = true;
  updateControls();
});

// --- Export --------------------------------------------------------------------------

function showEditor() {
  el.result.pause();
  el.result.hidden = true;
  el.done.hidden = true;
  el.canvas.hidden = false;
  el.controls.hidden = false;
  dirty = true;
}

function setExporting(active) {
  for (const input of document.querySelectorAll('.panel input, .panel select, .panel section button, .controls button, #seek')) {
    if (active) {
      input.dataset.wasDisabled = String(input.disabled);
      input.disabled = true;
    } else {
      input.disabled = input.dataset.wasDisabled === 'true';
    }
  }
  el.make.hidden = active;
  el.cancel.hidden = !active;
  el.progress.hidden = !active;
}

el.make.addEventListener('click', async () => {
  clearTimeout(titleTimer);
  await rebuild(); // pick up a title typed just now
  if (!scene || exporting) return;
  showError(el.sceneError);
  playing = false;
  exporting = new AbortController();
  el.bar.style.width = '0';
  el.progressText.textContent = '지도를 불러오는 중…';
  setExporting(true);
  const started = performance.now();

  try {
    const { blob, mapErrors } = await exportVideo(renderer, scene, {
      signal: exporting.signal,
      onProgress(done, total) {
        el.bar.style.width = `${(done / total) * 100}%`;
        const left = ((performance.now() - started) / done) * (total - done);
        el.progressText.textContent =
          done < 30
            ? '만드는 중…'
            : `${Math.floor((done / total) * 100)}% · 약 ${timeText(Math.ceil(left / 1000))} 남음`;
      },
    });
    if (resultUrl) URL.revokeObjectURL(resultUrl);
    resultUrl = URL.createObjectURL(blob);
    el.result.src = resultUrl;
    el.download.href = resultUrl;
    el.download.download = `타임라인_${el.from.value}_${el.to.value}.mp4`;
    el.doneText.textContent = `완성! (${(blob.size / 1e6).toFixed(1)}MB)`;
    if (!mapOk) showError(el.mapWarn, '지도를 불러오지 못해서 배경 없이 경로만 나왔어요. 인터넷에 연결한 뒤 다시 만들어 보세요.');
    else showError(el.mapWarn, mapErrors ? '지도 일부를 불러오지 못했어요. 영상에 빈 곳이 있으면 다시 만들어 보세요.' : '');
    el.canvas.hidden = true;
    el.controls.hidden = true;
    el.result.hidden = false;
    el.done.hidden = false;
  } catch (err) {
    if (err.name !== 'AbortError') {
      console.error(err);
      showError(el.sceneError, `영상을 만들지 못했어요: ${err.message}`);
    }
  } finally {
    exporting = null;
    setExporting(false);
    dirty = true;
    updateControls();
  }
});

el.cancel.addEventListener('click', () => exporting?.abort());
el.back.addEventListener('click', showEditor);
window.addEventListener('beforeunload', (e) => {
  if (exporting) e.preventDefault();
});
