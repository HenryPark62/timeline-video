// Draws one video frame: a MapLibre map (off screen) with the route and texts on top.

import * as maplibregl from './vendor/maplibre-gl.mjs';
import { THEMES, loadStyle } from './themes.js';
import { latFromY, lngFromX } from './geo.js';
import { ease } from './scene.js';

const TILE = 512;
const FONT = 'Pretendard, "Malgun Gothic", system-ui, sans-serif';
const EMOJI = '"Segoe UI Emoji", "Apple Color Emoji", "Noto Color Emoji", sans-serif';
const WEEKDAYS = '일월화수목금토';
const SETTLE_LIMIT = 20_000; // longest wait for the map tiles of a single frame, in ms

export const ACCENT = '#ff5a36';
const MODE_COLORS = {
  walk: '#f0487f',
  bike: '#00a9b7',
  car: '#2f6bff',
  bus: '#f59e0b',
  train: '#12a150',
  ferry: '#0ea5e9',
  flight: '#8b5cf6',
  gap: '#858b98',
};
const MODE_ICONS = { walk: '🚶', bike: '🚲', car: '🚗', bus: '🚌', train: '🚆', ferry: '⛴️', flight: '✈️' };

maplibregl.setWorkerUrl(new URL('./vendor/maplibre-gl-worker.mjs', import.meta.url).href);

const clamp01 = (v) => Math.min(1, Math.max(0, v));
const popIn = (p) => {
  const q = clamp01(p) - 1;
  return 1 + 2.7 * q * q * q + 1.7 * q * q; // ease-out-back
};

export class Renderer {
  /** canvas: the visible output canvas. host: an element that can hold the hidden map. */
  constructor(canvas, host) {
    this.canvas = canvas;
    this.ctx = canvas.getContext('2d', { alpha: false });
    this.box = document.createElement('div');
    this.box.style.cssText = 'position:fixed;left:-10000px;top:0;width:960px;height:540px;';
    host.append(this.box);
    // MapLibre reads its clock through setNow(), so label fades follow video time
    // rather than however long a frame takes to render.
    this.clock = performance.now();
    this.mapErrors = 0;
    this.levels = null;
    this.map = new maplibregl.Map({
      container: this.box,
      style: { version: 8, sources: {}, layers: [] },
      interactive: false,
      attributionControl: false, // drawn into the video instead
      pixelRatio: 2,
      fadeDuration: 250,
      maxZoom: 20,
      localIdeographFontFamily: FONT,
      canvasContextAttributes: { antialias: true, preserveDrawingBuffer: true },
    });
    this.map.on('error', (e) => {
      this.mapErrors++;
      console.warn('Map error:', e.error?.message ?? e);
    });
  }

  /** The CSS size of the map view: the short side is always 540 px, so texts scale with the video. */
  static viewSize(width, height) {
    const ratio = Math.min(width, height) / 540;
    return { width: width / ratio, height: height / ratio, ratio };
  }

  setSize(width, height) {
    if (this.canvas.width === width && this.canvas.height === height && this.sized) return;
    this.sized = true;
    this.canvas.width = width;
    this.canvas.height = height;
    const view = Renderer.viewSize(width, height);
    this.box.style.width = `${view.width}px`;
    this.box.style.height = `${view.height}px`;
    this.map.setPixelRatio(view.ratio);
    this.map.resize();
  }

  /** Returns false when the map could not be loaded (the video still works, without a map). */
  async setTheme(id) {
    if (this.themeId === id) return true;
    const { style, ok } = await loadStyle(id);
    this.theme = THEMES[id];
    const loaded = new Promise((resolve) => this.map.once('style.load', resolve));
    this.map.setStyle(style, { diff: false });
    await loaded;
    this.themeId = ok ? id : null;
    return ok;
  }

  /** Catch up after another map has used the real clock, so time never runs backwards. */
  resumeClock() {
    this.clock = Math.max(this.clock, performance.now());
    maplibregl.setNow(this.clock);
  }

  mapReady() {
    return this.map.isStyleLoaded() && this.map.areTilesLoaded();
  }

  async settle(signal) {
    const deadline = performance.now() + SETTLE_LIMIT;
    while (!this.mapReady()) {
      signal?.throwIfAborted();
      if (performance.now() > deadline) {
        this.mapErrors++;
        return;
      }
      await new Promise((resolve) => {
        const done = () => {
          clearTimeout(timer);
          this.map.off('data', done);
          this.map.off('error', done);
          resolve();
        };
        const timer = setTimeout(done, 250);
        this.map.on('data', done);
        this.map.on('error', done);
      });
      this.map.redraw();
    }
  }

  /**
   * Draw frame n. elapsed: milliseconds of video time since the previous draw.
   * wait: hold until every map tile is loaded (used when exporting).
   */
  async draw(scene, n, { elapsed = 0, wait = false, signal } = {}) {
    const s = scene.frame(n);
    this.clock += elapsed;
    maplibregl.setNow(this.clock);
    const lng = lngFromX(s.view.x - Math.floor(s.view.x));
    this.map.jumpTo({ center: [lng, latFromY(s.view.y)], zoom: s.view.z });
    this.map.redraw();
    if (wait) await this.settle(signal);
    this.compose(scene, s);
  }

  compose(scene, s) {
    const { ctx, canvas } = this;
    const W = canvas.width;
    const H = canvas.height;
    ctx.fillStyle = this.theme.background;
    ctx.fillRect(0, 0, W, H);
    ctx.drawImage(this.map.getCanvas(), 0, 0, W, H);

    // World units -> video pixels, using the zoom the map really ended up with.
    const zoom = this.map.getZoom();
    const { ratio } = Renderer.viewSize(W, H);
    const scale = TILE * 2 ** zoom * ratio;
    const u = Math.min(W, H) / 1080;
    const g = { W, H, u, scale, zoom };
    const halfW = W / 2 / scale;
    const first = Math.ceil(s.view.x - halfW - scene.track.maxX);
    const last = Math.floor(s.view.x + halfW - scene.track.minX);
    // At low zoom the world repeats; a track can also cross the date line.
    for (let copy = first; copy <= last; copy++) {
      g.px = (x) => (x + copy - s.view.x) * scale + W / 2;
      g.py = (y) => (y - s.view.y) * scale + H / 2;
      this.drawTrail(scene, s, g);
      this.drawPins(scene, s, g);
      if (s.started) this.drawHead(scene, s, g);
    }
    this.drawTexts(scene, s, g);
  }

  // --- Route -------------------------------------------------------------------------

  /** Track point indices thinned for one zoom level, in chunks with bounds for culling. */
  level(scene, zoom) {
    if (this.levels?.scene !== scene) this.levels = { scene, byZoom: new Map() };
    const z = Math.ceil(zoom);
    if (!this.levels.byZoom.has(z)) {
      const { x, y, mode } = scene.track;
      const min = 0.6 / (TILE * 2 ** z);
      const idx = [0];
      for (let i = 1; i < x.length; i++) {
        const k = idx[idx.length - 1];
        const far = Math.hypot(x[i] - x[k], y[i] - y[k]) >= min;
        if (far || mode[i] !== mode[i - 1] || i === x.length - 1) idx.push(i);
      }
      const chunks = [];
      for (let a = 0; a < idx.length - 1; a += 48) {
        const b = Math.min(a + 48, idx.length - 1);
        const c = { a, b, x0: Infinity, x1: -Infinity, y0: Infinity, y1: -Infinity };
        for (let k = a; k <= b; k++) {
          c.x0 = Math.min(c.x0, x[idx[k]]);
          c.x1 = Math.max(c.x1, x[idx[k]]);
          c.y0 = Math.min(c.y0, y[idx[k]]);
          c.y1 = Math.max(c.y1, y[idx[k]]);
        }
        chunks.push(c);
      }
      this.levels.byZoom.set(z, { idx, chunks });
    }
    return this.levels.byZoom.get(z);
  }

  /** One Path2D per transport mode, from track index `from` up to the traveller. */
  trailPaths(scene, s, g, from) {
    const { x, y, mode } = scene.track;
    const { idx, chunks } = this.level(scene, g.zoom);
    const pad = 40 * g.u;
    const paths = new Map();
    let pen; // mode of the line being extended; undefined when there is none, as null is a mode
    for (const c of chunks) {
      if (idx[c.a] > s.leg) break;
      if (idx[c.b] < from) continue;
      const hidden =
        g.px(c.x1) < -pad || g.px(c.x0) > g.W + pad || g.py(c.y1) < -pad || g.py(c.y0) > g.H + pad;
      if (hidden) {
        pen = undefined;
        continue;
      }
      for (let k = c.a; k < c.b; k++) {
        const i = idx[k];
        if (i > s.leg) break;
        if (idx[k + 1] <= from) continue;
        const m = mode[i];
        if (m === 'stay') {
          pen = undefined;
          continue;
        }
        if (!paths.has(m)) paths.set(m, new Path2D());
        const path = paths.get(m);
        if (pen !== m) path.moveTo(g.px(x[i]), g.py(y[i]));
        const atHead = idx[k + 1] > s.leg;
        path.lineTo(g.px(atHead ? s.x : x[idx[k + 1]]), g.py(atHead ? s.y : y[idx[k + 1]]));
        pen = m;
      }
    }
    return paths;
  }

  color(mode) {
    return this.lineColor === 'mode' ? MODE_COLORS[mode] ?? ACCENT : this.lineColor;
  }

  drawTrail(scene, s, g) {
    if (!s.started) return;
    const { ctx } = this;
    ctx.save();
    ctx.lineJoin = 'round';
    ctx.lineCap = 'round';
    const past = this.trailPaths(scene, s, g, 0);
    const dash = (mode) => ctx.setLineDash(mode === 'gap' ? [14 * g.u, 24 * g.u] : []);
    ctx.strokeStyle = this.theme.dark ? 'rgba(0,0,0,0.5)' : 'rgba(255,255,255,0.9)';
    ctx.lineWidth = 13 * g.u;
    for (const [mode, path] of past) {
      dash(mode);
      ctx.stroke(path);
    }
    ctx.lineWidth = 7 * g.u;
    for (const [mode, path] of past) {
      dash(mode);
      ctx.strokeStyle = this.color(mode);
      ctx.stroke(path);
    }

    ctx.setLineDash([]);

    // A glow over the last moments of travel, fading out once the trip is over.
    const glow = 1 - clamp01(s.outroSeconds / 0.8);
    if (glow > 0) {
      let lo = 0;
      let hi = s.leg;
      while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if (scene.at[mid] < s.v - 1) lo = mid + 1;
        else hi = mid;
      }
      ctx.globalAlpha = 0.3 * glow;
      ctx.lineWidth = 24 * g.u;
      for (const [mode, path] of this.trailPaths(scene, s, g, lo)) {
        if (mode === 'gap') continue;
        ctx.strokeStyle = this.color(mode);
        ctx.stroke(path);
      }
    }
    ctx.restore();
  }

  drawPins(scene, s, g) {
    if (!s.started) return;
    const { ctx } = this;
    for (const pin of scene.pins) {
      if (pin.v > s.v) continue;
      const x = g.px(pin.x);
      const y = g.py(pin.y);
      if (x < -50 || x > g.W + 50 || y < -50 || y > g.H + 50) continue;
      const size = popIn((s.v - pin.v) / 0.4);
      if (size <= 0) continue;
      ctx.beginPath();
      ctx.arc(x, y, (pin.place === 'home' ? 20 : 11) * g.u * size, 0, Math.PI * 2);
      ctx.fillStyle = '#fff';
      ctx.fill();
      ctx.lineWidth = 5 * g.u;
      ctx.strokeStyle = this.lineColor === 'mode' ? ACCENT : this.lineColor;
      ctx.stroke();
      if (pin.place === 'home') this.emoji('🏠', x, y, 20 * g.u * size);
    }
  }

  emoji(char, x, y, size) {
    const { ctx } = this;
    ctx.font = `${size}px ${EMOJI}`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'alphabetic';
    ctx.fillStyle = '#000';
    const m = ctx.measureText(char);
    ctx.fillText(char, x, y + (m.actualBoundingBoxAscent - m.actualBoundingBoxDescent) / 2);
  }

  drawHead(scene, s, g) {
    const alpha = 1 - clamp01(s.outroSeconds / 0.6);
    if (alpha <= 0) return;
    const { ctx } = this;
    const x = g.px(s.x);
    const y = g.py(s.y);
    if (x < -200 || x > g.W + 200 || y < -200 || y > g.H + 200) return;
    const icon = MODE_ICONS[s.mode];
    const color = this.color(s.mode);
    ctx.save();
    ctx.globalAlpha = alpha;

    const pulse = (s.v % 1.2) / 1.2;
    ctx.beginPath();
    ctx.arc(x, y, (26 + 40 * pulse) * g.u, 0, Math.PI * 2);
    ctx.fillStyle = color;
    ctx.globalAlpha = alpha * 0.28 * (1 - pulse);
    ctx.fill();
    ctx.globalAlpha = alpha;

    ctx.shadowColor = 'rgba(0,0,0,0.35)';
    ctx.shadowBlur = 14 * g.u;
    ctx.shadowOffsetY = 4 * g.u;
    ctx.beginPath();
    ctx.arc(x, y, (icon ? 32 : 17) * g.u, 0, Math.PI * 2);
    ctx.fillStyle = '#fff';
    ctx.fill();
    ctx.shadowColor = 'transparent';
    ctx.lineWidth = 6 * g.u;
    ctx.strokeStyle = color;
    ctx.stroke();
    if (icon) {
      this.emoji(icon, x, y, 34 * g.u);
    } else {
      ctx.beginPath();
      ctx.arc(x, y, 8 * g.u, 0, Math.PI * 2);
      ctx.fillStyle = color;
      ctx.fill();
    }
    ctx.restore();
    this.drawBubble(scene, s, g, alpha);
  }

  drawBubble(scene, s, g, headAlpha) {
    const linger = 0.35;
    const b = scene.bubbles.findLast((k) => k.from <= s.v);
    if (!b || s.v > b.to + linger) return;
    const alpha = headAlpha * Math.min(clamp01((s.v - b.from) / 0.15), clamp01((b.to + linger - s.v) / 0.2));
    if (alpha <= 0) return;

    const { ctx } = this;
    const { u } = g;
    ctx.save();
    ctx.globalAlpha = alpha;
    ctx.textBaseline = 'middle';
    ctx.textAlign = 'left';
    const title = `700 ${32 * u}px ${FONT}`;
    const sub = `500 ${28 * u}px ${FONT}`;
    const note = b.label ? b.stayed : `${b.stayed} 머무름`;
    let label = b.label ?? '';
    ctx.font = title;
    const maxLabel = g.W * 0.45;
    while (label.length > 1 && ctx.measureText(label).width > maxLabel) label = `${label.slice(0, -2)}…`;
    const labelW = label ? ctx.measureText(label).width + 14 * u : 0;
    ctx.font = sub;
    const w = labelW + ctx.measureText(note).width + 48 * u;
    const h = 64 * u;
    const cx = g.px(b.x);
    const x = Math.min(Math.max(cx - w / 2, 20 * u), g.W - w - 20 * u);
    const y = g.py(b.y) - 60 * u - h;

    ctx.shadowColor = 'rgba(0,0,0,0.3)';
    ctx.shadowBlur = 18 * u;
    ctx.shadowOffsetY = 5 * u;
    ctx.fillStyle = '#16181d';
    ctx.beginPath();
    ctx.roundRect(x, y, w, h, h / 2);
    ctx.fill();
    ctx.shadowColor = 'transparent';
    ctx.font = title;
    ctx.fillStyle = '#fff';
    ctx.fillText(label, x + 24 * u, y + h / 2 + u);
    ctx.font = sub;
    ctx.fillStyle = 'rgba(255,255,255,0.75)';
    ctx.fillText(note, x + 24 * u + labelW, y + h / 2 + u);
    ctx.restore();
  }

  // --- Texts -------------------------------------------------------------------------

  /** Set the largest font size up to `size` at which the text fits in maxWidth. */
  fitFont(text, weight, size, maxWidth) {
    this.ctx.font = `${weight} ${size}px ${FONT}`;
    const width = this.ctx.measureText(text).width;
    if (width > maxWidth) this.ctx.font = `${weight} ${(size * maxWidth) / width}px ${FONT}`;
  }

  scrim(g, y0, y1, strength) {
    const rgb = this.theme.dark ? '0,0,0' : '255,255,255';
    const fill = this.ctx.createLinearGradient(0, y0, 0, y1);
    fill.addColorStop(0, `rgba(${rgb},${strength})`);
    fill.addColorStop(0.6, `rgba(${rgb},${strength * 0.85})`);
    fill.addColorStop(1, `rgba(${rgb},0)`);
    this.ctx.fillStyle = fill;
    this.ctx.fillRect(0, Math.min(y0, y1), g.W, Math.abs(y1 - y0));
  }

  drawTexts(scene, s, g) {
    const { ctx } = this;
    const { W, H, u } = g;
    const tall = H > W;
    // Vertical video players cover the edges with their own buttons.
    const left = 56 * u;
    const top = tall ? H * 0.08 : 52 * u;
    const bottom = H - (tall ? H * 0.1 : 60 * u);
    const ink = this.theme.dark ? '#fff' : '#14161a';
    const soft = this.theme.dark ? 'rgba(255,255,255,0.8)' : 'rgba(20,22,26,0.72)';
    const textWidth = W - left * 2;
    ctx.save();
    ctx.textBaseline = 'alphabetic';

    // Date, place, distance
    const hud = Math.min(ease((s.intro - 0.75) / 0.25), 1 - clamp01(s.outroSeconds / 0.5));
    if (hud > 0) {
      ctx.globalAlpha = hud;
      this.scrim(g, 0, top + 220 * u, 0.92);
      this.scrim(g, H, bottom - 170 * u, 0.92);
      const d = s.date;
      const date = `${d.getUTCFullYear()}. ${d.getUTCMonth() + 1}. ${d.getUTCDate()} (${WEEKDAYS[d.getUTCDay()]})`;
      ctx.textAlign = 'left';
      ctx.fillStyle = ink;
      ctx.font = `800 ${60 * u}px ${FONT}`;
      ctx.fillText(date, left, top + 52 * u);
      const minutes = Math.floor(d.getUTCMinutes() / 10) * 10; // a clock that runs this fast is unreadable to the minute
      const clock = `${String(d.getUTCHours()).padStart(2, '0')}:${String(minutes).padStart(2, '0')}`;
      const line = [scene.showClock && clock, s.place].filter(Boolean).join('  ·  ');
      ctx.fillStyle = soft;
      this.fitFont(line, 600, 38 * u, textWidth);
      ctx.fillText(line, left, top + 112 * u);

      ctx.fillStyle = ink;
      ctx.font = `800 ${64 * u}px ${FONT}`;
      const km = s.km < 100 ? s.km.toFixed(1) : Math.round(s.km).toLocaleString('ko-KR');
      ctx.fillText(km, left, bottom - 20 * u);
      const kmWidth = ctx.measureText(km).width;
      ctx.fillStyle = soft;
      ctx.font = `600 ${34 * u}px ${FONT}`;
      ctx.fillText('km', left + kmWidth + 10 * u, bottom - 20 * u);
      if (scene.stats.days > 1) {
        ctx.textAlign = 'right';
        ctx.fillText(`${s.day}일차 / ${scene.stats.days}일`, W - left, bottom - 20 * u);
      }
      ctx.globalAlpha = hud * 0.25;
      ctx.fillStyle = ink;
      ctx.fillRect(0, H - 8 * u, W, 8 * u);
      ctx.globalAlpha = hud;
      ctx.fillStyle = this.lineColor === 'mode' ? ACCENT : this.lineColor;
      ctx.fillRect(0, H - 8 * u, W * s.progress, 8 * u);
    }

    // Opening title
    const opening = 1 - ease((s.intro - 0.5) / 0.3);
    if (opening > 0) {
      ctx.globalAlpha = opening;
      ctx.fillStyle = this.theme.dark ? 'rgba(0,0,0,0.6)' : 'rgba(255,255,255,0.72)';
      ctx.fillRect(0, 0, W, H);
      ctx.textAlign = 'center';
      ctx.fillStyle = ink;
      if (scene.title) {
        this.fitFont(scene.title, 800, 112 * u, textWidth);
        ctx.fillText(scene.title, W / 2, H / 2 + 10 * u);
        ctx.fillStyle = soft;
        this.fitFont(scene.dateRange, 600, 44 * u, textWidth);
        ctx.fillText(scene.dateRange, W / 2, H / 2 + 92 * u);
      } else {
        this.fitFont(scene.dateRange, 800, 84 * u, textWidth);
        ctx.fillText(scene.dateRange, W / 2, H / 2 + 28 * u);
      }
    }

    // Closing summary
    const closing = ease((s.outroSeconds - 1.5) / 0.7);
    if (closing > 0) {
      const { stats } = scene;
      const items = [
        [Math.round(stats.km).toLocaleString('ko-KR'), 'km 이동'],
        [stats.days.toLocaleString('ko-KR'), '일'],
      ];
      if (stats.places) items.push([stats.places.toLocaleString('ko-KR'), '곳 방문']);
      if (stats.countries > 1) items.push([String(stats.countries), '개국']);
      else if (stats.cities > 1) items.push([String(stats.cities), '개 도시']);

      ctx.globalAlpha = closing;
      this.scrim(g, H, bottom - 290 * u, 0.95);
      this.scrim(g, 0, top + 230 * u, 0.92);
      ctx.textAlign = 'center';
      ctx.fillStyle = ink;
      const heading = scene.title || scene.dateRange;
      this.fitFont(heading, 800, 64 * u, textWidth);
      ctx.fillText(heading, W / 2, top + 60 * u);
      if (scene.title) {
        ctx.fillStyle = soft;
        this.fitFont(scene.dateRange, 600, 36 * u, textWidth);
        ctx.fillText(scene.dateRange, W / 2, top + 118 * u);
      }
      const span = Math.min(textWidth, items.length * 330 * u);
      const rise = (1 - closing) * 30 * u;
      items.forEach(([value, unit], i) => {
        const x = W / 2 - span / 2 + (span * (i + 0.5)) / items.length;
        ctx.fillStyle = ink;
        this.fitFont(value, 800, 92 * u, span / items.length - 20 * u);
        ctx.fillText(value, x, bottom - 74 * u + rise);
        ctx.fillStyle = soft;
        ctx.font = `600 ${34 * u}px ${FONT}`;
        ctx.fillText(unit, x, bottom - 22 * u + rise);
      });
    }

    // Map credit (required by the map providers)
    ctx.globalAlpha = 0.75;
    ctx.textAlign = 'right';
    ctx.fillStyle = ink;
    this.fitFont(this.theme.credit, 500, 18 * u, textWidth);
    ctx.fillText(this.theme.credit, W - 20 * u, H - 20 * u);
    ctx.restore();
  }
}
