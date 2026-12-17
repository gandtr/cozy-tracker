// SPDX-License-Identifier: MIT-0
// The adaptive starter: a lantern in a field, shapes drifting toward it, and music that follows.
// No dependencies, no build. index.html calls mount(document); tests import musicFor alone.
import { CozyAdaptive } from '../../player/cozy-adaptive.js';

// ---------------------------------------------------------------------------------------------
// The core of the example: game state in, music out. Everything else on this page is drawing,
// input and bookkeeping around these few lines.
// ---------------------------------------------------------------------------------------------

export const TUNING = Object.freeze({
  far: 0.5,         // a shape this far away (in field heights) or further adds nothing
  near: 0.05,       // a shape this close gives full intensity
  calmSeconds: 4,   // combat lasts until the lantern has been untouched this long
  step: 0.05,       // intensity is rounded to this step, so small movements make no calls
});

/**
 * What the music should do for one moment of the game.
 * @param {{ nearest: number, sinceTouch: number }} state
 *   nearest: distance from the lantern's edge to the nearest shape's edge, in field heights
 *            (Infinity when there are no shapes);
 *   sinceTouch: seconds since a shape last touched the lantern (Infinity if never).
 * @returns {{ intensity: number, section: 'explore' | 'combat' }}
 */
export function musicFor({ nearest, sinceTouch }, tuning = TUNING) {
  if (sinceTouch < tuning.calmSeconds) return { intensity: 1, section: 'combat' };
  const closeness = (tuning.far - nearest) / (tuning.far - tuning.near); // 0 far .. 1 near
  const clamped = Math.min(1, Math.max(0, Number.isFinite(closeness) ? closeness : 0));
  const intensity = Math.round(clamped / tuning.step) * tuning.step;
  return { intensity: Number(intensity.toFixed(2)), section: 'explore' };
}

/**
 * Make the two runtime calls the wanted music needs, and only those: setIntensity when the
 * intensity changed, transitionTo when the section changed (combat through the bridge, explore
 * directly). `last` is what was asked for before; returns what is asked for now.
 */
export function steer(music, wanted, last, log = () => {}) {
  if (wanted.intensity !== last.intensity) {
    music.setIntensity(wanted.intensity);
    log(`music.setIntensity(${wanted.intensity})`);
  }
  if (wanted.section !== last.section) {
    if (wanted.section === 'combat') {
      music.transitionTo('combat', { via: 'bridge' });
      log("music.transitionTo('combat', { via: 'bridge' })");
    } else {
      music.transitionTo('explore');
      log("music.transitionTo('explore')");
    }
  }
  return { ...wanted };
}

// ---------------------------------------------------------------------------------------------
// The game: positions are in field heights (the field is 1.5 wide, 1 high).
// ---------------------------------------------------------------------------------------------

const FIELD = { w: 1.5, h: 1 };
const LANTERN = { r: 0.03, speed: 0.45 };
const SHAPE = { r: 0.04, speed: 0.11, count: 3 };

function newGame() {
  return {
    lantern: { x: FIELD.w / 2, y: FIELD.h / 2 },
    shapes: Array.from({ length: SHAPE.count }, (_, i) => edgePoint(i)),
    sinceTouch: Infinity,
    time: 0,
  };
}

// A spawn point on the field's edge; `i` spreads the first shapes around it.
function edgePoint(i = Math.floor(Math.random() * 4)) {
  const t = Math.random();
  const side = i % 4;
  if (side === 0) return { x: t * FIELD.w, y: 0 };
  if (side === 1) return { x: FIELD.w, y: t * FIELD.h };
  if (side === 2) return { x: t * FIELD.w, y: FIELD.h };
  return { x: 0, y: t * FIELD.h };
}

const gap = (a, b) => Math.hypot(a.x - b.x, a.y - b.y) - LANTERN.r - SHAPE.r;

// Advance the game by dt seconds. `move` is the player's direction, {x, y} with length <= 1.
function update(game, dt, move) {
  const { lantern } = game;
  game.time += dt;
  game.sinceTouch += dt;
  lantern.x = clamp(lantern.x + move.x * LANTERN.speed * dt, LANTERN.r, FIELD.w - LANTERN.r);
  lantern.y = clamp(lantern.y + move.y * LANTERN.speed * dt, LANTERN.r, FIELD.h - LANTERN.r);
  game.shapes.forEach((s, i) => {
    const d = Math.hypot(lantern.x - s.x, lantern.y - s.y) || 1;
    const wobble = Math.sin(game.time * 1.3 + i * 2.1) * 0.4; // drift, not a straight chase
    const dx = (lantern.x - s.x) / d, dy = (lantern.y - s.y) / d;
    s.x += (dx - dy * wobble) * SHAPE.speed * dt;
    s.y += (dy + dx * wobble) * SHAPE.speed * dt;
    if (gap(lantern, s) <= 0) { // a touch: combat, and the shape starts again from an edge
      game.sinceTouch = 0;
      Object.assign(s, edgePoint());
    }
  });
}

function nearestGap(game) {
  return game.shapes.reduce((n, s) => Math.min(n, Math.max(0, gap(game.lantern, s))), Infinity);
}

const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

// ---------------------------------------------------------------------------------------------
// The page: buttons, input, drawing and the readout.
// ---------------------------------------------------------------------------------------------

const KEYS = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1],
  a: [-1, 0], d: [1, 0], w: [0, -1], s: [0, 1], A: [-1, 0], D: [1, 0], W: [0, -1], S: [0, 1] };

export function mount(doc) {
  const $ = (id) => doc.getElementById(id);
  const ui = {
    start: $('start'), stop: $('stop'), canvas: $('field'), error: $('error'), live: $('live'),
    section: $('section'), queued: $('queued'), intensity: $('intensity'), meter: $('meter'),
    layers: $('layers'), calls: $('calls'), where: $('where'),
  };
  const ctx = ui.canvas.getContext('2d');
  const win = doc.defaultView;
  const reduceMotion = win.matchMedia('(prefers-reduced-motion: reduce)');

  let music = null, game = newGame(), asked = { intensity: null, section: null }, frame = 0, lastTime = 0;
  let manifest = null, pointer = null, starting = false;
  const held = new Set();

  // The layer table, from the manifest the module was built with.
  fetch('song.cozy.json').then((r) => (r.ok ? r.json() : null)).then((m) => { manifest = m; showLayers(0); }).catch(() => {});

  // ---- the two buttons ----
  ui.start.addEventListener('click', async () => {
    if (music || starting) return;
    starting = true;
    ui.start.disabled = true;
    ui.error.textContent = '';
    try {
      // create() must run inside the click: browsers only start audio after a user gesture.
      music = await CozyAdaptive.create('song.it', 'song.cozy.json', { intensity: 0 });
      game = newGame();
      log("CozyAdaptive.create('song.it', 'song.cozy.json', { intensity: 0 })");
      manifest = music.manifest;
      music.onSection((name) => { showSection(name); });
      asked = { intensity: 0, section: 'explore' };
      showSection(music.section);
      announce('Music started: explore.');
      ui.stop.disabled = false;
      ui.canvas.focus();
      lastTime = 0;
      frame = win.requestAnimationFrame(tick);
    } catch (e) {
      music = null;
      ui.start.disabled = false;
      ui.error.textContent = `The music could not start: ${e.message}.` +
        (win.location.protocol === 'file:' ? ' Serve the repository over http (python3 tools/serve.py 8123) and open /examples/adaptive-starter/.' : '');
    } finally {
      starting = false;
    }
  });

  ui.stop.addEventListener('click', () => {
    if (!music) return;
    win.cancelAnimationFrame(frame);
    music.dispose();
    music = null;
    log('music.dispose()');
    ui.stop.disabled = true;
    ui.start.disabled = false;
    ui.start.focus();
    ui.section.textContent = 'stopped';
    ui.queued.textContent = '';
    draw();
    announce('Music stopped.');
  });

  // ---- input: arrow keys or WASD while the field has focus, or press and drag on it ----
  ui.canvas.addEventListener('keydown', (e) => {
    if (!KEYS[e.key]) return;
    e.preventDefault(); // keep the arrows from scrolling the page while the field has focus
    held.add(e.key);
  });
  ui.canvas.addEventListener('keyup', (e) => held.delete(e.key));
  ui.canvas.addEventListener('blur', () => held.clear());
  const aim = (e) => {
    const box = ui.canvas.getBoundingClientRect();
    pointer = { x: (e.clientX - box.left) / box.width * FIELD.w, y: (e.clientY - box.top) / box.height * FIELD.h };
  };
  ui.canvas.addEventListener('pointerdown', (e) => { ui.canvas.setPointerCapture(e.pointerId); aim(e); });
  ui.canvas.addEventListener('pointermove', (e) => { if (pointer) aim(e); });
  for (const end of ['pointerup', 'pointercancel']) ui.canvas.addEventListener(end, () => { pointer = null; });

  function direction() {
    let x = 0, y = 0;
    for (const k of held) { x += KEYS[k][0]; y += KEYS[k][1]; }
    if (pointer) {
      const dx = pointer.x - game.lantern.x, dy = pointer.y - game.lantern.y, d = Math.hypot(dx, dy);
      if (d > 0.01) { x = dx / d; y = dy / d; }
    }
    const len = Math.hypot(x, y);
    return len > 1 ? { x: x / len, y: y / len } : { x, y };
  }

  // ---- the loop: update, ask musicFor, steer the music, draw ----
  let described = 0;
  function tick(now) {
    if (!music) return;
    const dt = lastTime ? Math.min(0.05, (now - lastTime) / 1000) : 0;
    lastTime = now;
    update(game, dt, direction());
    const nearest = nearestGap(game);
    const wanted = musicFor({ nearest, sinceTouch: game.sinceTouch });
    const before = asked;
    asked = steer(music, wanted, asked, log);
    if (asked.intensity !== before.intensity) showLayers(asked.intensity);
    if (asked.section !== before.section) {
      ui.queued.textContent = asked.section === 'combat' ? 'combat requested, through the bridge, at the next bar line' : 'explore requested at the next bar line';
      announce(asked.section === 'combat' ? 'Touched. Combat music requested.' : 'Clear. Explore music requested.');
    }
    draw();
    if (game.time - described > 0.5) { described = game.time; describe(nearest); }
    frame = win.requestAnimationFrame(tick);
  }

  // ---- the readout ----
  function showSection(name) {
    ui.section.textContent = name ?? '-';
    if (name === asked.section) ui.queued.textContent = '';
  }

  let lastLayers = '';
  function showLayers(intensity) {
    ui.intensity.textContent = intensity.toFixed(2);
    ui.meter.value = intensity;
    const layers = manifest?.layers ?? [];
    ui.layers.replaceChildren(...layers.map((l) => {
      const li = doc.createElement('li');
      const on = intensity >= l.above;
      li.className = on ? 'on' : 'off';
      li.textContent = `${l.name} (above ${l.above}): ${on ? 'sounding' : 'muted'}`;
      return li;
    }));
    const names = layers.filter((l) => intensity >= l.above).map((l) => l.name).join(', ');
    if (music && names !== lastLayers) announceLater(`Layers sounding: ${names}.`);
    lastLayers = names;
  }

  const MAX_CALLS = 8;
  function log(call) {
    const li = doc.createElement('li');
    li.textContent = `${game.time.toFixed(1).padStart(5)} s  ${call}`;
    ui.calls.prepend(li);
    while (ui.calls.children.length > MAX_CALLS) ui.calls.lastChild.remove();
  }

  // The live region speaks section changes at once and layer changes only once they have been
  // stable for a moment, so sweeping the intensity does not flood a screen reader.
  let pending = 0;
  function announce(text) { win.clearTimeout(pending); ui.live.textContent = text; }
  function announceLater(text) { win.clearTimeout(pending); pending = win.setTimeout(() => { ui.live.textContent = text; }, 1500); }

  // The field's text alternative, refreshed twice a second (not a live region).
  function describe(nearest) {
    const { x, y } = game.lantern;
    const col = x < FIELD.w / 3 ? 'west' : x > FIELD.w * 2 / 3 ? 'east' : 'centre';
    const row = y < 1 / 3 ? 'north' : y > 2 / 3 ? 'south' : 'middle';
    ui.where.textContent = `The lantern is in the ${row} ${col} of the field. ` +
      (Number.isFinite(nearest) ? `The nearest shape is ${nearest.toFixed(2)} field heights away.` : '');
  }

  // ---- drawing ----
  function draw() {
    const { width: W, height: H } = ui.canvas;
    const k = H / FIELD.h;
    const still = reduceMotion.matches;
    const combat = game.sinceTouch < TUNING.calmSeconds;
    ctx.fillStyle = combat ? '#1d1016' : '#0f1a17';
    ctx.fillRect(0, 0, W, H);
    // the lantern's light: its radius is the distance at which shapes start to count
    const { x, y } = game.lantern;
    const flicker = still ? 0 : Math.sin(game.time * 7) * 0.01;
    const glow = ctx.createRadialGradient(x * k, y * k, 0, x * k, y * k, (TUNING.far + LANTERN.r + flicker) * k);
    glow.addColorStop(0, 'rgba(242, 181, 74, 0.28)');
    glow.addColorStop(1, 'rgba(242, 181, 74, 0)');
    ctx.fillStyle = glow;
    ctx.fillRect(0, 0, W, H);
    for (const s of game.shapes) {
      ctx.fillStyle = '#8f7fd6';
      ctx.beginPath();
      const r = SHAPE.r * k;
      ctx.moveTo(s.x * k, s.y * k - r); ctx.lineTo(s.x * k + r, s.y * k);
      ctx.lineTo(s.x * k, s.y * k + r); ctx.lineTo(s.x * k - r, s.y * k);
      ctx.fill();
    }
    ctx.fillStyle = combat && !still && Math.floor(game.time * 6) % 2 ? '#ffffff' : '#f2b54a';
    ctx.beginPath();
    ctx.arc(x * k, y * k, LANTERN.r * k, 0, Math.PI * 2);
    ctx.fill();
    if (!music) {
      ctx.fillStyle = '#eef0f6';
      ctx.font = '16px system-ui, sans-serif';
      ctx.textAlign = 'center';
      ctx.fillText('Press Start', W / 2, H / 2 + LANTERN.r * k + 28);
    }
  }

  draw();
  describe(nearestGap(game));
}
