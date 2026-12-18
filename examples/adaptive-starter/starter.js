// SPDX-License-Identifier: MIT-0
// The adaptive starter: a lantern in a field, shapes drifting past it, and music that follows.
// No dependencies, no build. index.html calls mount(document); the tests import the rest.
import { CozyAdaptive } from '../../player/cozy-adaptive.js';

// ---------------------------------------------------------------------------------------------
// The core of the example: game state in, music out, and the rule that keeps the music from
// changing its mind. Everything else on this page is the game, drawing, input and the readout.
// ---------------------------------------------------------------------------------------------

export const TUNING = Object.freeze({
  far: 0.5,          // a shape this far away (in field heights) or further adds nothing
  near: 0.05,        // a shape this close gives full intensity
  step: 0.05,        // intensity is rounded to this step, so small movements make no calls
  calmSeconds: 4,    // combat ends once the lantern has been calm this long
  combatFloor: 0.5,  // while combat winds down the intensity stays at least this (bass and drums)
  holdSeconds: 6,    // a section plays at least this long before another change is requested
});

/**
 * What the music should do for one moment of the game.
 * @param {{ nearest: number, fleeing?: number, calm?: number }} state
 *   nearest: distance from the lantern's edge to the nearest drifting shape's edge, in field
 *            heights (Infinity when none is on the field);
 *   fleeing: how many shapes that touched the lantern are still being driven off;
 *   calm:    the calm that counts toward ending combat, from calmFor: 0 until combat has been
 *            heard after the last touch, then seconds since the latest of combat starting, the
 *            last touch and the driven-off shape leaving (Infinity if nothing has touched yet).
 * @returns {{ intensity: number, section: 'explore' | 'combat' }}
 */
export function musicFor({ nearest, fleeing = 0, calm = Infinity }, tuning = TUNING) {
  const closeness = (tuning.far - nearest) / (tuning.far - tuning.near); // 0 far .. 1 near
  const clamped = Math.min(1, Math.max(0, Number.isFinite(closeness) ? closeness : 0));
  const near = Number((Math.round(clamped / tuning.step) * tuning.step).toFixed(2));
  if (fleeing > 0) return { intensity: 1, section: 'combat' };
  if (calm < tuning.calmSeconds) return { intensity: Math.max(tuning.combatFloor, near), section: 'combat' };
  return { intensity: near, section: 'explore' };
}

/**
 * The rule against flapping: may a transition to `section` be requested at `now` (seconds)?
 * `track` is what the music is doing: { playing, pending, arrivedAt }, where `pending` is the
 * section requested and not yet started (or null) and `arrivedAt` is when `playing` started.
 * One change at a time: nothing while one is pending (that also covers asking for the pending
 * section again), nothing for the section already playing, and nothing until the section
 * playing has had `holdSeconds`. A change waits for the playing order to end (up to 2 s in this
 * cue), and combat comes through the one-bar bridge, so a request can take up to 4 s to arrive.
 */
export function mayRequest(section, track, now, tuning = TUNING) {
  if (track.pending != null) return false;
  if (section === track.playing) return false;
  return now - track.arrivedAt >= tuning.holdSeconds;
}

/** The runtime reported that `section` started at `now`: the new track. A section looping is no change. */
export function arrive(track, section, now) {
  if (section === track.playing) return track;
  return { playing: section, arrivedAt: now, pending: section === track.pending ? null : track.pending };
}

/**
 * The calm that counts toward ending combat, the `calm` musicFor reads. A touch is an event,
 * not a state: until combat has been heard after the last touch there is no calm at all, so the
 * touch keeps asking for combat however long mayRequest holds it. Once combat plays, the 4 s
 * countdown runs from the latest of: combat starting, the last touch, the driven-off shape
 * leaving (`calm`, the game's own count from the last two).
 * @param {{ now: number, calm: number, touchedAt: number, heardAt: number, playing: string, arrivedAt: number }} s
 *   heardAt: the last time combat was the section playing (-Infinity if never).
 */
export function calmFor({ now, calm, touchedAt, heardAt, playing, arrivedAt }) {
  if (touchedAt > heardAt) return 0;
  if (playing === 'combat') return Math.min(calm, now - arrivedAt);
  return calm;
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
// The game. Positions are in field heights: the field is 1.5 wide and 1 high. Shapes enter and
// leave a little outside it. Randomness comes from a seeded generator so a run can be replayed.
// ---------------------------------------------------------------------------------------------

export const FIELD = Object.freeze({ w: 1.5, h: 1, margin: 0.1 });
export const SCENE = Object.freeze({
  lanternRadius: 0.03, lanternSpeed: 0.45,
  shapeRadius: 0.04, shapes: 3,
  driftSpeed: 0.1,
  pass: [0.15, 0.6],      // a drifting shape passes the lantern's centre this far away
  enterWait: [0, 3],      // seconds a new drifting shape waits outside before it comes in
  firstSeek: 20,          // seconds before a shape first turns toward the lantern
  seekEvery: [15, 25],    // and the gap after each such shape gives up or has been driven off
  seekSpeed: 0.1,
  seekGiveUp: 12,         // seconds a turned shape follows the lantern before it drifts on
  fleeSpeed: 0.08,
});

/** A small seeded generator (mulberry32): the same seed gives the same game. */
export function rng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), a | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const lerp = (a, b, t) => a + (b - a) * t;
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const outside = (p, slack = 0) => p.x < -FIELD.margin - slack || p.x > FIELD.w + FIELD.margin + slack
  || p.y < -FIELD.margin - slack || p.y > FIELD.h + FIELD.margin + slack;
const onField = (p) => p.x >= 0 && p.x <= FIELD.w && p.y >= 0 && p.y <= FIELD.h;
const gap = (a, b) => Math.hypot(a.x - b.x, a.y - b.y) - SCENE.lanternRadius - SCENE.shapeRadius;

export function newGame(seed) {
  const game = {
    random: rng(seed),
    lantern: { x: FIELD.w / 2, y: FIELD.h / 2 },
    shapes: [],
    time: 0,
    calm: Infinity,
    touchedAt: -Infinity,
    nextSeek: SCENE.firstSeek,
  };
  for (let i = 0; i < SCENE.shapes; i++) game.shapes.push(drifter(game, i * 2.5));
  return game;
}

// A shape that crosses the field in a straight line, passing the lantern (where it is now) at a
// random distance from SCENE.pass. It starts on the box around the field, `wait` seconds early.
function drifter(game, wait = lerp(...SCENE.enterWait, game.random())) {
  const { random, lantern } = game;
  const angle = random() * Math.PI * 2;
  const dir = { x: Math.cos(angle), y: Math.sin(angle) };
  const pass = lerp(...SCENE.pass, random());
  let side = random() < 0.5 ? 1 : -1;
  const closest = () => ({ x: lantern.x - dir.y * pass * side, y: lantern.y + dir.x * pass * side });
  let c = closest();
  if (outside(c)) { side = -side; c = closest(); }
  // walk back from the closest point to the box's edge
  const back = (p, d, lo, hi) => (d > 0 ? (p - lo) / d : d < 0 ? (p - hi) / d : Infinity);
  const t = Math.min(back(c.x, dir.x, -FIELD.margin, FIELD.w + FIELD.margin), back(c.y, dir.y, -FIELD.margin, FIELD.h + FIELD.margin));
  return { kind: 'drift', x: c.x - dir.x * t, y: c.y - dir.y * t, dir, wait, life: 0, seeker: false };
}

/**
 * Advance the game by dt seconds. `move` is the player's direction, {x, y} with length <= 1.
 * Shapes drift past; now and then one turns toward the lantern; a shape that touches the
 * lantern is driven off and leaves the field.
 */
export function update(game, dt, move) {
  const { lantern } = game;
  game.time += dt;
  lantern.x = clamp(lantern.x + move.x * SCENE.lanternSpeed * dt, SCENE.lanternRadius, FIELD.w - SCENE.lanternRadius);
  lantern.y = clamp(lantern.y + move.y * SCENE.lanternSpeed * dt, SCENE.lanternRadius, FIELD.h - SCENE.lanternRadius);
  const scheduleSeek = () => { game.nextSeek = game.time + lerp(...SCENE.seekEvery, game.random()); };
  game.shapes.forEach((s, i) => {
    if (s.wait > 0) { s.wait -= dt; return; }
    s.life += dt;
    if (s.kind === 'seek') {
      const d = Math.hypot(lantern.x - s.x, lantern.y - s.y) || 1;
      const ux = (lantern.x - s.x) / d, uy = (lantern.y - s.y) / d;
      const wobble = Math.sin(game.time * 1.3 + i * 2.1) * 0.4; // a curve, not a straight chase
      const len = Math.hypot(ux - uy * wobble, uy + ux * wobble);
      s.dir = { x: (ux - uy * wobble) / len, y: (uy + ux * wobble) / len };
      if (s.life >= SCENE.seekGiveUp) { s.kind = 'drift'; s.seeker = false; scheduleSeek(); } // gives up: drifts on
    } else if (s.kind === 'flee') {
      const d = Math.hypot(s.x - lantern.x, s.y - lantern.y) || 1;
      s.dir = { x: (s.x - lantern.x) / d, y: (s.y - lantern.y) / d };
    }
    const speed = s.kind === 'seek' ? SCENE.seekSpeed : s.kind === 'flee' ? SCENE.fleeSpeed : SCENE.driftSpeed;
    s.x += s.dir.x * speed * dt;
    s.y += s.dir.y * speed * dt;
    if (s.kind !== 'flee' && gap(lantern, s) <= 0) { s.kind = 'flee'; game.calm = 0; game.touchedAt = game.time; } // a touch
    if (outside(s, 0.01)) { // gone: a new drifting shape takes its place
      if (s.seeker) scheduleSeek();
      game.shapes[i] = drifter(game);
    }
  });
  // One shape at a time turns toward the lantern: the one on the field furthest from it.
  if (game.time >= game.nextSeek && game.shapes.every((s) => s.kind === 'drift')) {
    const candidates = game.shapes.filter((s) => s.wait <= 0 && onField(s));
    if (candidates.length) {
      const far = candidates.reduce((a, b) => (Math.hypot(b.x - lantern.x, b.y - lantern.y) > Math.hypot(a.x - lantern.x, a.y - lantern.y) ? b : a));
      Object.assign(far, { kind: 'seek', seeker: true, life: 0 });
      game.nextSeek = Infinity; // the next is scheduled when this one gives up or leaves
    }
  }
  game.calm = fleeingCount(game) > 0 ? 0 : game.calm + dt;
}

export function nearestGap(game) {
  return game.shapes.reduce((n, s) => (s.wait > 0 || s.kind === 'flee' ? n : Math.min(n, Math.max(0, gap(game.lantern, s)))), Infinity);
}
export const fleeingCount = (game) => game.shapes.filter((s) => s.kind === 'flee' && s.wait <= 0).length;

// ---------------------------------------------------------------------------------------------
// One run: everything that belongs to one Start..Stop. A new run is a fresh object, so nothing
// from the previous one can leak into the readout.
// ---------------------------------------------------------------------------------------------

export function newRun(seed) {
  return {
    game: newGame(seed),
    asked: { intensity: 0, section: 'explore' },  // what was last requested: create() starts explore at 0
    wanted: { intensity: 0, section: 'explore' }, // what musicFor asks for now
    track: { playing: 'explore', pending: null, arrivedAt: 0 },
    heardAt: -Infinity,                           // the last time combat was playing
    lastLayers: null,                             // the layer names last announced
  };
}

/** One frame: move the game, ask musicFor, apply the anti-flap rule, make the calls. */
export function advance(run, dt, move, music, log = () => {}) {
  const { game, track } = run;
  update(game, dt, move);
  if (track.playing === 'combat') run.heardAt = game.time;
  const calm = calmFor({ now: game.time, calm: game.calm, touchedAt: game.touchedAt, heardAt: run.heardAt, playing: track.playing, arrivedAt: track.arrivedAt });
  run.wanted = musicFor({ nearest: nearestGap(game), fleeing: fleeingCount(game), calm });
  const section = mayRequest(run.wanted.section, run.track, run.game.time) ? run.wanted.section : run.asked.section;
  const before = run.asked;
  run.asked = steer(music, { intensity: run.wanted.intensity, section }, before, log);
  const requested = run.asked.section !== before.section ? run.asked.section : null;
  if (requested) run.track = { ...run.track, pending: requested };
  return { requested };
}

/** The runtime started `section` (its onSection callback). */
export function sectionStarted(run, section) {
  run.track = arrive(run.track, section, run.game.time);
  if (section === 'combat') run.heardAt = run.game.time;
}

/** The field's text alternative. `game` is null while nothing is playing. */
export function describe(game) {
  if (!game) return 'The lantern waits in the middle of the field. Press Start to play.';
  const { x, y } = game.lantern;
  const col = x < FIELD.w / 3 ? 'west' : x > FIELD.w * 2 / 3 ? 'east' : 'centre';
  const row = y < FIELD.h / 3 ? 'north' : y > FIELD.h * 2 / 3 ? 'south' : 'middle';
  const nearest = nearestGap({ ...game, shapes: game.shapes.filter(onField) });
  const parts = [`The lantern is in the ${row} ${col} of the field.`];
  parts.push(Number.isFinite(nearest) ? `The nearest drifting shape is ${nearest.toFixed(1)} field heights away.` : 'No shape is on the field.');
  if (game.shapes.some((s) => s.kind === 'seek')) parts.push('One shape is coming for the lantern.');
  if (fleeingCount(game)) parts.push('A shape that touched the lantern is being driven off.');
  return parts.join(' ');
}

/**
 * Everything the panel shows, for a run or for no run (null: before Start and after Stop).
 * The page writes exactly this into the DOM; nothing else decides what the readout says.
 */
export function readout(run, manifest, tuning = TUNING) {
  const layers = manifest?.layers ?? [];
  if (!run) {
    return {
      section: 'not playing', next: '', intensity: '0.00', meter: 0,
      layers: layers.map((l) => ({ text: `${l.name} (above ${l.above}): not playing`, on: false })),
      sounding: '', where: describe(null),
    };
  }
  const x = run.asked.intensity;
  const { playing, pending, arrivedAt } = run.track;
  let next = '';
  if (pending === 'combat') next = playing === 'bridge' ? 'combat, after this bridge bar' : 'combat requested: the bridge, then combat, from the next bar line';
  else if (pending) next = `${pending} requested, from the next bar line`;
  else if (run.wanted.section !== playing) {
    const left = Math.max(0, tuning.holdSeconds - (run.game.time - arrivedAt));
    next = `${run.wanted.section} wanted: held until ${playing} has played ${tuning.holdSeconds} s (${left.toFixed(0)} s more)`;
  }
  return {
    section: playing, next, intensity: x.toFixed(2), meter: x,
    layers: layers.map((l) => ({ text: `${l.name} (above ${l.above}): ${x >= l.above ? 'sounding' : 'muted'}`, on: x >= l.above })),
    sounding: layers.filter((l) => x >= l.above).map((l) => l.name).join(', '),
    where: describe(run.game),
  };
}

// ---------------------------------------------------------------------------------------------
// The page: buttons, input, drawing and writing the readout.
// ---------------------------------------------------------------------------------------------

const KEYS = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1],
  a: [-1, 0], d: [1, 0], w: [0, -1], s: [0, 1], A: [-1, 0], D: [1, 0], W: [0, -1], S: [0, 1] };
const IDLE_GAME = newGame(0); // what the field shows while nothing plays
const MAX_CALLS = 8;

export function mount(doc) {
  const $ = (id) => doc.getElementById(id);
  const ui = {
    controls: $('controls'), start: $('start'), stop: $('stop'), canvas: $('field'), error: $('error'), live: $('live'),
    section: $('section'), queued: $('queued'), intensity: $('intensity'), meter: $('meter'),
    layers: $('layers'), calls: $('calls'), where: $('where'),
  };
  const ctx = ui.canvas.getContext('2d');
  const win = doc.defaultView;
  const reduceMotion = win.matchMedia('(prefers-reduced-motion: reduce)');

  // Page state. `run` holds everything of one Start..Stop; begin() and end() are the only places
  // that set or clear it and the other per-run values (music, frame, clocks, input, timers).
  let music = null, run = null, manifest = null, starting = false;
  let frame = 0, lastTime = 0, announceTimer = 0, pointer = null;
  const held = new Set();

  // The layer table, from the manifest the module was built with.
  fetch('song.cozy.json').then((r) => (r.ok ? r.json() : null)).then((m) => { manifest = manifest ?? m; render(); }).catch(() => {});

  // ---- the two buttons ----
  ui.start.addEventListener('click', async () => {
    if (music || starting) return;
    starting = true;
    ui.start.disabled = true;
    ui.error.textContent = '';
    try {
      // create() must run inside the click: browsers only start audio after a user gesture.
      const created = await CozyAdaptive.create('song.it', 'song.cozy.json', { intensity: 0 });
      begin(created);
    } catch (e) {
      ui.start.disabled = false;
      ui.error.textContent = `The music could not start: ${e.message}.` +
        (win.location.protocol === 'file:' ? ' Serve the repository over http (python3 tools/serve.py 8123) and open /examples/adaptive-starter/.' : '');
    } finally {
      starting = false;
    }
  });
  ui.stop.addEventListener('click', () => { if (music) end(); });

  function begin(created) {
    music = created;
    manifest = music.manifest;
    run = newRun((Math.random() * 2 ** 32) >>> 0);
    frame = 0; lastTime = 0; pointer = null; held.clear(); win.clearTimeout(announceTimer);
    ui.calls.replaceChildren();
    log("CozyAdaptive.create('song.it', 'song.cozy.json', { intensity: 0 })");
    music.onSection((name) => {
      if (!run) return;
      const before = run.track.playing;
      sectionStarted(run, name);
      if (name !== before && name !== 'bridge') announce(`${name[0].toUpperCase()}${name.slice(1)} is playing.`);
      render();
    });
    render();
    announce('Music started: explore, intensity 0.');
    ui.stop.disabled = false;
    // On a phone, bring the buttons to the top: the field, the readout and the newest calls then
    // share the screen. No smooth scrolling, so nothing moves on its own under reduced motion.
    if (win.matchMedia('(max-width: 760px)').matches) ui.controls?.scrollIntoView({ block: 'start' });
    ui.canvas.focus({ preventScroll: true });
    frame = win.requestAnimationFrame(tick);
  }

  function end() {
    win.cancelAnimationFrame(frame);
    music.dispose();
    log('music.dispose()');
    music = null; run = null;
    frame = 0; lastTime = 0; pointer = null; held.clear(); win.clearTimeout(announceTimer);
    ui.stop.disabled = true;
    ui.start.disabled = false;
    ui.start.focus();
    render();
    draw();
    announce('Music stopped.');
  }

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
  // Pointer events cover mouse, pen and touch; the canvas's touch-action: none keeps a drag on it
  // from scrolling the page, and capture keeps the drag going when the finger leaves the field.
  ui.canvas.addEventListener('pointerdown', (e) => {
    if (!e.isPrimary) return;
    e.preventDefault();
    ui.canvas.focus({ preventScroll: true });
    try { ui.canvas.setPointerCapture(e.pointerId); } catch { /* a synthetic or already-ended pointer */ }
    aim(e);
  });
  ui.canvas.addEventListener('pointermove', (e) => { if (pointer && e.isPrimary) aim(e); });
  for (const type of ['pointerup', 'pointercancel', 'lostpointercapture']) ui.canvas.addEventListener(type, () => { pointer = null; });

  function direction() {
    let x = 0, y = 0;
    for (const k of held) { x += KEYS[k][0]; y += KEYS[k][1]; }
    if (pointer && run) {
      const dx = pointer.x - run.game.lantern.x, dy = pointer.y - run.game.lantern.y, d = Math.hypot(dx, dy);
      if (d > 0.01) { x = dx / d; y = dy / d; }
    }
    const len = Math.hypot(x, y);
    return len > 1 ? { x: x / len, y: y / len } : { x, y };
  }

  // ---- the loop: advance the run, write the readout, draw ----
  function tick(now) {
    if (!run) return;
    const dt = lastTime ? Math.min(0.05, (now - lastTime) / 1000) : 0;
    lastTime = now;
    const { requested } = advance(run, dt, direction(), music, log);
    if (requested === 'combat') announce('Touched. Combat requested.');
    if (requested === 'explore') announce('Calm. Explore requested.');
    render();
    draw();
    frame = win.requestAnimationFrame(tick);
  }

  // ---- the readout: readout() decides, this only writes what changed ----
  const setText = (el, text) => { if (el.textContent !== text) el.textContent = text; };
  let layersShown = null;
  function render() {
    const r = readout(run, manifest);
    setText(ui.section, r.section);
    setText(ui.queued, r.next);
    setText(ui.intensity, r.intensity);
    ui.meter.value = r.meter;
    const key = r.layers.map((l) => l.text).join('|');
    if (key !== layersShown) {
      layersShown = key;
      ui.layers.replaceChildren(...r.layers.map((l) => {
        const li = doc.createElement('li');
        li.className = l.on ? 'on' : 'off';
        li.textContent = l.text;
        return li;
      }));
    }
    setText(ui.where, r.where);
    if (run && r.sounding !== run.lastLayers) {
      if (run.lastLayers !== null) announceLater(`Layers sounding: ${r.sounding}.`);
      run.lastLayers = r.sounding;
    }
  }

  function log(call) {
    const li = doc.createElement('li');
    li.textContent = `${(run ? run.game.time : 0).toFixed(1).padStart(5)} s  ${call}`;
    ui.calls.prepend(li);
    while (ui.calls.children.length > MAX_CALLS) ui.calls.lastChild.remove();
  }

  // The live region speaks section changes at once and layer changes only once they have been
  // stable for a moment, so sweeping the intensity does not flood a screen reader.
  function announce(text) { win.clearTimeout(announceTimer); ui.live.textContent = text; }
  function announceLater(text) { win.clearTimeout(announceTimer); announceTimer = win.setTimeout(() => { ui.live.textContent = text; }, 1500); }

  // ---- drawing ----
  function draw() {
    const game = run?.game ?? IDLE_GAME;
    const { width: W, height: H } = ui.canvas;
    const k = H / FIELD.h;
    const still = reduceMotion.matches;
    const combat = run?.track.playing === 'combat';
    ctx.fillStyle = combat ? '#22121a' : '#0f1a17';
    ctx.fillRect(0, 0, W, H);
    // the lantern's light: its radius is the distance at which shapes start to count
    const { x, y } = game.lantern;
    const flicker = still ? 0 : Math.sin(game.time * 7) * 0.01;
    const glow = ctx.createRadialGradient(x * k, y * k, 0, x * k, y * k, (TUNING.far + SCENE.lanternRadius + flicker) * k);
    glow.addColorStop(0, 'rgba(242, 181, 74, 0.28)');
    glow.addColorStop(1, 'rgba(242, 181, 74, 0)');
    ctx.fillStyle = glow;
    ctx.fillRect(0, 0, W, H);
    const r = SCENE.shapeRadius * k;
    for (const s of game.shapes) {
      if (s.wait > 0) continue;
      ctx.beginPath();
      ctx.moveTo(s.x * k, s.y * k - r); ctx.lineTo(s.x * k + r, s.y * k);
      ctx.lineTo(s.x * k, s.y * k + r); ctx.lineTo(s.x * k - r, s.y * k);
      ctx.closePath();
      if (s.kind === 'flee') { // driven off: a hollow diamond
        ctx.strokeStyle = '#ff8f7a'; ctx.lineWidth = 3; ctx.stroke();
      } else {
        ctx.fillStyle = s.kind === 'seek' ? '#ff8f7a' : '#8f7fd6';
        ctx.fill();
        if (s.kind === 'seek') { // coming for the lantern: a ring around the diamond
          ctx.beginPath();
          ctx.arc(s.x * k, s.y * k, r * 1.7, 0, Math.PI * 2);
          ctx.strokeStyle = '#ff8f7a'; ctx.lineWidth = 2; ctx.stroke();
        }
      }
    }
    const flash = run && game.time - game.touchedAt < 0.6 && !still && Math.floor(game.time * 8) % 2;
    ctx.fillStyle = flash ? '#ffffff' : '#f2b54a';
    ctx.beginPath();
    ctx.arc(x * k, y * k, SCENE.lanternRadius * k, 0, Math.PI * 2);
    ctx.fill();
    if (!run) {
      ctx.fillStyle = '#eef0f6';
      ctx.font = '600 22px system-ui, sans-serif';
      ctx.textAlign = 'center';
      ctx.fillText('Press Start', W / 2, H / 2 + SCENE.lanternRadius * k + 36);
    }
  }

  render();
  draw();
}
