// examples/adaptive-starter: the cue's generator and built files stay in step, the cue builds,
// lints and renders, the page's game-to-music mapping does what its README says, and the page
// loads only files that are in the repository.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { validateSong } from '../tools/validate-song.js';
import { renderRoute } from '../tools/hosted/route.js';
import {
  musicFor, mayRequest, arrive, calmFor, steer, TUNING, SCENE, newRun, advance, sectionStarted, readout, describe,
} from '../examples/adaptive-starter/starter.js';

const ROOT = fileURLToPath(new URL('../', import.meta.url));
const DIR = 'examples/adaptive-starter';
const at = (...p) => path.join(ROOT, DIR, ...p);
const read = (name) => fs.readFileSync(at(name));
const song = JSON.parse(read('song.json'));
const manifest = JSON.parse(read('song.cozy.json'));

function scratch(t) {
  // a directory whose name needs URL-encoding: a generator that turns its own URL into a path
  // through `.pathname` instead of fileURLToPath fails here
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cozy-starter-')));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const dir = path.join(base, 'a b%20ç#');
  fs.mkdirSync(dir);
  return dir;
}

test('the generator reproduces song.json byte for byte', (t) => {
  const dir = scratch(t);
  fs.mkdirSync(path.join(dir, DIR), { recursive: true });
  fs.mkdirSync(path.join(dir, 'songs'));
  fs.writeFileSync(path.join(dir, 'package.json'), '{"type":"module"}');
  fs.copyFileSync(path.join(ROOT, 'songs/lib.js'), path.join(dir, 'songs/lib.js'));
  fs.copyFileSync(at('song.gen.js'), path.join(dir, DIR, 'song.gen.js'));
  const r = spawnSync(process.execPath, [path.join(dir, DIR, 'song.gen.js')], { cwd: dir, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  assert.ok(fs.readFileSync(path.join(dir, DIR, 'song.json')).equals(read('song.json')),
    'song.json is stale: run node examples/adaptive-starter/song.gen.js and commit the result');
});

test('json2it reproduces song.it and song.cozy.json byte for byte', (t) => {
  const dir = scratch(t);
  const out = path.join(dir, 'song.it');
  const r = spawnSync(process.execPath, [path.join(ROOT, 'tools/json2it.js'), at('song.json'), out], { cwd: ROOT, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  assert.doesNotMatch(r.stderr, /manifest note/, 'every section starts with a note or cut on the channels that sound');
  const rebuild = 'rebuild: node tools/json2it.js examples/adaptive-starter/song.json examples/adaptive-starter/song.it';
  assert.ok(fs.readFileSync(out).equals(read('song.it')), `song.it is stale; ${rebuild}`);
  assert.ok(fs.readFileSync(path.join(dir, 'song.cozy.json')).equals(read('song.cozy.json')), `song.cozy.json is stale; ${rebuild}`);
});

test('the cue validates and lints with no errors and no warnings', () => {
  assert.deepEqual(validateSong(song), []);
  const r = spawnSync(process.execPath, [path.join(ROOT, 'tools/lint.js'), at('song.json'), '--json'], { cwd: ROOT, encoding: 'utf8' });
  const report = JSON.parse(r.stdout);
  assert.deepEqual(report.errors, []);
  assert.deepEqual(report.warnings, []);
  assert.deepEqual(report.notes, []);
  assert.ok(report.metrics.maxPitchedVoices <= 4, `${report.metrics.maxPitchedVoices} pitched voices at once`);
});

test('the manifest has the layers and sections the page and README rely on', () => {
  assert.deepEqual(Object.keys(manifest.sections), ['explore', 'bridge', 'combat']);
  assert.equal(manifest.loop, 'explore');
  assert.deepEqual(manifest.layers.map((l) => [l.name, l.above]), [['bed', 0], ['bass', 0.25], ['drums', 0.5], ['lead', 0.75]]);
  // Each layer on its own channels; every channel belongs to one layer.
  const channels = manifest.layers.flatMap((l) => l.channels).sort((a, b) => a - b);
  assert.deepEqual(channels, [0, 1, 2, 3, 4, 5]);
  // Short orders: a transition waits at most one pattern. The README states 2 s.
  const rowSeconds = song.ticks * 2.5 / song.bpm;
  const longest = Math.max(...song.patterns.map((p) => p.rows)) * rowSeconds;
  assert.equal(longest, 2);
  assert.equal(manifest.sections.bridge[1] - manifest.sections.bridge[0], 0, 'the bridge is one pattern');
});

// Each section on its own, at the lowest and the highest intensity, through the runtime's own
// section code (tools/hosted/route.js renderRoute): audible, not clipped, switched exactly.
const RATE = 48000;
for (const section of ['explore', 'bridge', 'combat']) {
  for (const intensity of [0, 1]) {
    test(`${section} at intensity ${intensity} renders audibly without clipping`, async () => {
      const r = await renderRoute(new Uint8Array(read('song.it')), manifest,
        { steps: [{ section, repeats: 1, intensity }], ending: 'fade' }, { rate: RATE, maxFrames: RATE * 40 });
      const [first, last] = manifest.sections[section];
      assert.equal(r.stats.clipped, 0);
      assert.ok(r.stats.peak < 1, `peak ${r.stats.peak}`);
      assert.ok(r.stats.rms > 0.01, `rms ${r.stats.rms} is near silence`);
      assert.ok(Math.abs(r.stats.endFrame / RATE - 2 * (last - first + 1)) < 0.01, `${section} lasts ${r.stats.endFrame / RATE} s`);
      assert.equal(r.stats.exact, true);
    });
  }
}

test('a game route (explore, bridge, combat, explore) switches on bar lines without clipping', async () => {
  const steps = [['explore', 0.3], ['bridge', 1], ['combat', 1], ['explore', 0]].map(([section, intensity]) => ({ section, repeats: 1, intensity }));
  const r = await renderRoute(new Uint8Array(read('song.it')), manifest, { steps, ending: 'fade' }, { rate: RATE, maxFrames: RATE * 60 });
  assert.deepEqual(r.stats.switches.map((s) => [s.section, s.frame / RATE]), [['explore', 0], ['bridge', 16], ['combat', 18], ['explore', 34]]);
  assert.equal(r.stats.clipped, 0);
  assert.equal(r.stats.exact, true);
});

test('musicFor maps game state to intensity and section', () => {
  const far = TUNING.far, near = TUNING.near, calm = TUNING.calmSeconds;
  const table = [
    // [nearest, fleeing, calm] -> [intensity, section]
    [[Infinity, 0, Infinity], [0, 'explore']], // no shapes, never touched
    [[2, 0, Infinity], [0, 'explore']],
    [[far, 0, Infinity], [0, 'explore']],
    [[(far + near) / 2, 0, Infinity], [0.5, 'explore']],
    [[near, 0, Infinity], [1, 'explore']],
    [[0, 0, Infinity], [1, 'explore']],
    [[0.3, 0, 10], [0.45, 'explore']], // rounded to the 0.05 step
    [[0.301, 0, 10], [0.45, 'explore']], // a small move makes no new value
    [[0.4, 1, 0], [1, 'combat']], // a touched shape is being driven off
    [[Infinity, 2, 0], [1, 'combat']],
    [[0.4, 0, 0], [TUNING.combatFloor, 'combat']], // it has left: combat winds down at the floor
    [[0.1, 0, calm - 0.01], [0.9, 'combat']], // ...or higher when a shape is near
    [[0.4, 0, calm], [0.2, 'explore']], // calm for calmSeconds: back to explore
    [[NaN, 0, Infinity], [0, 'explore']],
  ];
  for (const [[nearest, fleeing, c], [intensity, section]] of table)
    assert.deepEqual(musicFor({ nearest, fleeing, calm: c }), { intensity, section }, `nearest ${nearest}, fleeing ${fleeing}, calm ${c}`);
  assert.deepEqual(musicFor({ nearest: Infinity }), { intensity: 0, section: 'explore' }, 'fleeing and calm default to none and never');
  for (let d = 0; d <= 1; d += 0.01) {
    const { intensity } = musicFor({ nearest: d });
    assert.ok(intensity >= 0 && intensity <= 1 && Number.isInteger(Math.round(intensity * 100)), `intensity ${intensity}`);
  }
});

// ---------- the anti-flap rule ----------

const HOLD = TUNING.holdSeconds;

test('mayRequest: one change at a time, never the section playing or pending, and only after the hold', () => {
  const combat = { playing: 'combat', pending: null, arrivedAt: 50 };
  assert.equal(mayRequest('combat', combat, 80), false, 'combat is already playing');
  assert.equal(mayRequest('explore', combat, 50 + HOLD - 0.01), false, 'combat has not had its hold');
  assert.equal(mayRequest('explore', combat, 50 + HOLD), true);
  const pending = { ...combat, pending: 'explore' };
  assert.equal(mayRequest('explore', pending, 90), false, 'explore is already pending');
  assert.equal(mayRequest('combat', pending, 90), false, 'a contrary request waits for the pending one to arrive');
  assert.equal(mayRequest('combat', { playing: 'bridge', pending: 'combat', arrivedAt: 60 }, 90), false, 'combat is on its way through the bridge');
  assert.equal(mayRequest('explore', { playing: 'bridge', pending: 'combat', arrivedAt: 60 }, 90), false);
  assert.equal(mayRequest('combat', { playing: 'explore', pending: null, arrivedAt: 0 }, HOLD), true, 'from the start, after the hold');
});

test('arrive: a new section starts the hold and settles the pending request; a loop or the bridge does not', () => {
  let track = { playing: 'explore', pending: 'combat', arrivedAt: 10 };
  track = arrive(track, 'explore', 12); // explore looping
  assert.deepEqual(track, { playing: 'explore', pending: 'combat', arrivedAt: 10 });
  track = arrive(track, 'bridge', 14);
  assert.deepEqual(track, { playing: 'bridge', pending: 'combat', arrivedAt: 14 });
  track = arrive(track, 'combat', 16);
  assert.deepEqual(track, { playing: 'combat', pending: null, arrivedAt: 16 });
  assert.equal(arrive(track, 'combat', 18), track);
});

// The sequences a browser check of the old page logged: explore requested, then combat again
// 0.1 to 1.1 s later, before explore could arrive; and a route of combat, bridge, combat.
test('the logged flaps cannot happen: the contrary request is held until the first has arrived and held', () => {
  for (const [explore, combat] of [[59.8, 59.9], [73.5, 73.8], [78.4, 78.9], [90.2, 91.3]]) {
    let track = { playing: 'combat', pending: null, arrivedAt: explore - HOLD - 1 };
    assert.equal(mayRequest('explore', track, explore), true, `explore at ${explore}`);
    track = { ...track, pending: 'explore' };
    assert.equal(mayRequest('combat', track, combat), false, `combat at ${combat}, explore pending since ${explore}`);
    // explore arrives at the next bar line (2 s bars); combat stays held for the hold after that
    const bar = Math.ceil(explore / 2) * 2;
    track = arrive(track, 'explore', bar);
    assert.equal(track.pending, null);
    assert.equal(mayRequest('combat', track, bar + HOLD - 0.01), false, `combat held until ${bar + HOLD}`);
    assert.equal(mayRequest('combat', track, bar + HOLD), true);
  }
  // combat -> bridge -> combat: a combat request while combat plays (or while explore is pending) is never sent
  assert.equal(mayRequest('combat', { playing: 'combat', pending: null, arrivedAt: 0 }, 100), false);
  assert.equal(mayRequest('combat', { playing: 'combat', pending: 'explore', arrivedAt: 0 }, 100), false);
});

// ---------- the scene, simulated ----------

// The runtime as the page sees it: transitionTo replaces the plan, which starts at the next
// 2-second bar line, the bridge for one bar on the way. Each call is checked against the rule.
function simMusic(run, check = true) {
  let queue = [], playing = 'explore';
  const calls = [];
  return {
    calls,
    setIntensity(x) { calls.push({ t: run.game.time, call: 'setIntensity', x }); },
    transitionTo(name, opts = {}) {
      assert.ok(Object.hasOwn(manifest.sections, name) && (!opts.via || Object.hasOwn(manifest.sections, opts.via)));
      if (check) {
        assert.notEqual(name, playing, `${run.game.time.toFixed(2)} s: requested ${name}, which is playing`);
        assert.ok(!queue.includes(name), `${run.game.time.toFixed(2)} s: requested ${name}, which is pending`);
      }
      calls.push({ t: run.game.time, call: 'transitionTo', name });
      queue = opts.via ? [opts.via, name] : [name];
    },
    bar() { if (queue.length) { playing = queue.shift(); sectionStarted(run, playing); } },
    get playing() { return playing; },
  };
}

// Play a run for `seconds` at 60 frames a second; `steer(game)` gives the player's direction.
function simulate(seed, seconds, steerFn = () => ({ x: 0, y: 0 })) {
  const run = newRun(seed);
  const music = simMusic(run);
  const dt = 1 / 60, spans = [], intensities = [], exploring = [];
  let nextBar = 2, current = 'explore', since = 0;
  for (let f = 0; f < seconds * 60; f++) {
    advance(run, dt, steerFn(run.game), music);
    if (run.game.time >= nextBar - 1e-9) {
      nextBar += 2;
      music.bar();
      if (run.track.playing !== current) { spans.push({ section: current, seconds: run.game.time - since }); current = run.track.playing; since = run.game.time; }
    }
    intensities.push(run.asked.intensity);
    if (run.track.playing === 'explore') exploring.push(run.asked.intensity);
  }
  return { run, music, spans, intensities, exploring };
}

test('a visitor who does nothing hears explore first, then combat that comes and goes, without flapping', () => {
  for (const seed of [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]) {
    const { music, spans, intensities, exploring } = simulate(seed, 300);
    const where = `seed ${seed}`;
    const transitions = music.calls.filter((c) => c.call === 'transitionTo');
    // explore for a while before anything turns toward the lantern
    assert.ok(transitions[0].t >= SCENE.firstSeek, `${where}: first combat request at ${transitions[0].t}`);
    assert.equal(spans[0].section, 'explore');
    assert.ok(spans[0].seconds >= SCENE.firstSeek, `${where}: first explore ${spans[0].seconds} s`);
    // sections alternate explore, bridge, combat, explore ...
    const order = ['explore', 'bridge', 'combat'];
    spans.forEach((s, i) => assert.equal(s.section, order[i % 3], `${where}: span ${i}`));
    for (const s of spans) {
      const bounds = { explore: [14, 40], bridge: [2, 2], combat: [HOLD, 20] }[s.section];
      assert.ok(s.seconds >= bounds[0] - 1e-6 && s.seconds <= bounds[1] + 1e-6, `${where}: ${s.section} lasted ${s.seconds.toFixed(1)} s`);
    }
    const combats = spans.filter((s) => s.section === 'combat').length;
    assert.ok(combats >= 5, `${where}: ${combats} combats in 5 minutes`);
    // the intensity moves: it is not pinned at 1 and it covers the range
    const atOne = intensities.filter((x) => x === 1).length / intensities.length;
    assert.ok(atOne < 0.4, `${where}: intensity 1 for ${(atOne * 100).toFixed(0)}% of the time`);
    assert.ok(new Set(intensities).size >= 12, `${where}: ${new Set(intensities).size} intensity values`);
    assert.ok(intensities.includes(0));
    // explore's own intensity rises and falls as shapes drift past, through the middle layers
    const middle = new Set(exploring.filter((x) => x >= 0.25 && x < 0.75));
    assert.ok(middle.size >= 6, `${where}: explore reached ${[...middle]}`);
    let swings = 0;
    for (let i = 1; i < exploring.length; i++) if ((exploring[i] >= 0.5) !== (exploring[i - 1] >= 0.5)) swings++;
    assert.ok(swings >= 10, `${where}: explore crossed 0.5 only ${swings} times`);
    // no two contrary requests closer than the hold (and simMusic refused any for the section playing or pending)
    for (let i = 1; i < transitions.length; i++)
      assert.ok(transitions[i].t - transitions[i - 1].t >= HOLD, `${where}: requests at ${transitions[i - 1].t.toFixed(2)} and ${transitions[i].t.toFixed(2)}`);
  }
});

test('a visitor who keeps clear of the shapes stays in explore: the turned shape gives up', () => {
  // step away from the nearest shape, and from the walls
  const dodge = (game) => {
    let x = 0, y = 0;
    for (const s of game.shapes) {
      if (s.wait > 0) continue;
      const dx = game.lantern.x - s.x, dy = game.lantern.y - s.y, d = Math.hypot(dx, dy);
      if (d < 0.4) { x += dx / d / d; y += dy / d / d; }
    }
    x += (0.75 - game.lantern.x) * 4; y += (0.5 - game.lantern.y) * 4;
    const len = Math.hypot(x, y);
    return len > 1 ? { x: x / len, y: y / len } : { x, y };
  };
  for (const seed of [1, 2, 3]) {
    const { music } = simulate(seed, 120, dodge);
    assert.deepEqual(music.calls.filter((c) => c.call === 'transitionTo'), [], `seed ${seed}: a dodging visitor was touched`);
  }
});

// Frames at 60 a second with the 2-second bar clock of simMusic; `each(run, music)` runs before
// each frame and may steer or inject; returns the frame's move.
function drive(run, music, seconds, each = () => ({ x: 0, y: 0 })) {
  const frames = Math.round(seconds * 60);
  for (let f = 0; f < frames; f++) {
    if (run.quiet) quiet(run);
    advance(run, 1 / 60, each(run, music) ?? { x: 0, y: 0 }, music);
    if (run.game.time >= run.nextBar - 1e-9) { run.nextBar += 2; music.bar(); }
  }
}
function startRun(seed) {
  const run = newRun(seed);
  run.nextBar = 2;
  const music = simMusic(run);
  const arrivals = [];
  const bar = music.bar;
  music.bar = () => { const before = run.track.playing; bar(); if (run.track.playing !== before) arrivals.push([run.track.playing, run.game.time]); };
  return { run, music, arrivals };
}
const combatCalls = (music) => music.calls.filter((c) => c.call === 'transitionTo' && c.name === 'combat');

test('calmFor: no calm until combat has been heard after the touch, then from the latest of arrival, touch and leaving', () => {
  const base = { now: 20, calm: 10, touchedAt: 5, heardAt: -Infinity, playing: 'explore', arrivedAt: 0 };
  assert.equal(calmFor(base), 0, 'touched, combat never heard: no calm, however long the shape has been gone');
  assert.equal(calmFor({ ...base, playing: 'bridge', arrivedAt: 18 }), 0);
  assert.equal(calmFor({ ...base, playing: 'combat', arrivedAt: 18, heardAt: 20 }), 2, 'counts from combat starting');
  assert.equal(calmFor({ ...base, calm: 1, playing: 'combat', arrivedAt: 10, heardAt: 20 }), 1, 'or from the shape leaving, if later');
  assert.equal(calmFor({ ...base, playing: 'explore', heardAt: 12 }), 10, 'combat was heard: the game calm');
  assert.equal(calmFor({ ...base, touchedAt: 13, playing: 'explore', heardAt: 12 }), 0, 'a touch after combat ended owes combat again');
  assert.equal(calmFor({ ...base, touchedAt: -Infinity, calm: Infinity }), Infinity, 'never touched');
});

// A review found a touch that never became combat: the shape left within the six-second hold,
// the calm timer ran out before the hold did, and the held request was dropped.
test('the reviewed sequence: seed 1598, Up for 1.15 s then Down; the touch at 1.05 s brings combat', () => {
  const { run, music, arrivals } = startRun(1598);
  let touched = null;
  drive(run, music, 20, (r) => {
    if (touched === null && r.game.touchedAt > -Infinity) touched = r.game.touchedAt;
    return { x: 0, y: r.game.time < 1.15 ? -1 : 1 };
  });
  assert.ok(Math.abs(touched - 1.05) < 0.02, `touched at ${touched}`);
  const calls = combatCalls(music);
  assert.equal(calls.length, 1, `combat requests: ${JSON.stringify(calls)}`);
  assert.ok(Math.abs(calls[0].t - HOLD) < 0.05, `sent when the hold ended, at ${calls[0].t.toFixed(2)} s`);
  assert.deepEqual(arrivals.slice(0, 2).map((a) => a[0]), ['bridge', 'combat']);
  const combatAt = arrivals[1][1], back = arrivals.find((a) => a[0] === 'explore');
  assert.ok(back && back[1] - combatAt >= HOLD && back[1] - combatAt >= TUNING.calmSeconds, 'combat plays its minimum before explore returns');
});

// Put a shape on the lantern: the touch happens in the next frame. With `quick`, the touched
// shape is then taken off the field at once, the case the review found (it left early).
function touchNow(run, quick) {
  const s = run.game.shapes.find((x) => x.kind === 'drift' && x.wait <= 0) ?? run.game.shapes[0];
  Object.assign(s, { x: run.game.lantern.x, y: run.game.lantern.y, kind: 'drift', wait: 0, dir: { x: 1, y: 0 } });
  run.injected = { shape: s, quick };
}
function afterTouch(run) {
  const inj = run.injected;
  if (inj?.quick && inj.shape.kind === 'flee') { Object.assign(inj.shape, { x: -1, y: -1 }); run.injected = null; }
}
// No shape turns toward the lantern, and one that has is taken off the field: only injected
// touches. Drifting shapes pass the lantern at 0.15 or more while it stands still.
function quiet(run) {
  run.game.nextSeek = Infinity;
  for (const s of run.game.shapes) if (s.kind === 'seek') Object.assign(s, { kind: 'drift', seeker: false, x: -1, y: -1 });
}
const calm = (run) => { run.quiet = true; quiet(run); };

test('the same after a completed combat: a touch while explore is held still brings combat', () => {
  const { run, music, arrivals } = startRun(1598);
  drive(run, music, 20, (r) => ({ x: 0, y: r.game.time < 1.15 ? -1 : 1 }));
  calm(run);
  drive(run, music, 30, () => ({ x: 0, y: 0 }));
  const back = arrivals.find((a) => a[0] === 'explore');
  assert.ok(back, 'explore resumed');
  // touch 1 s into explore's hold, with the shape gone at once
  const first = arrivals.length;
  drive(run, music, run.nextBar - run.game.time, () => ({ x: 0, y: 0 })); // to a bar line
  const explored = run.track.arrivedAt;
  assert.equal(run.track.playing, 'explore');
  drive(run, music, 1, () => ({ x: 0, y: 0 }));
  touchNow(run, true);
  drive(run, music, 30, (r) => { afterTouch(r); });
  assert.deepEqual(arrivals.slice(first).map((a) => a[0]), ['bridge', 'combat', 'explore']);
  assert.ok(combatCalls(music).at(-1).t >= explored + HOLD - 1e-6);
});

test('a touch at any point of a hold always yields exactly one combat, and explore after it', () => {
  for (const seed of [1, 2, 3, 4]) {
    for (const quick of [true, false]) {
      for (let at = 0; at <= 8; at += 0.25) {
        const where = `seed ${seed}, touch ${at} s into explore${quick ? ', shape gone at once' : ''}`;
        // from the start (explore since 0 s) ...
        const { run, music, arrivals } = startRun(seed);
        calm(run);
        drive(run, music, at);
        touchNow(run, quick);
        drive(run, music, 40, (r) => { afterTouch(r); });
        const combats = arrivals.filter((a) => a[0] === 'combat');
        assert.equal(combats.length, 1, `${where}: ${JSON.stringify(arrivals)}`);
        assert.equal(arrivals.at(-1)[0], 'explore', `${where}: explore returns`);
        assert.equal(combatCalls(music).length, 1, where);
      }
    }
  }
  // ... and during the hold after a combat, and during a pending request or the bridge
  for (const seed of [1, 2]) {
    for (let at = 0; at <= 10; at += 0.5) {
      const { run, music, arrivals } = startRun(seed);
      calm(run);
      touchNow(run, true);
      drive(run, music, 1 / 60);
      afterTouch(run);
      drive(run, music, 30, (r) => { afterTouch(r); });
      const back = arrivals.find((a) => a[0] === 'explore');
      assert.ok(back, `seed ${seed}: first combat ends`);
      const before = arrivals.length;
      drive(run, music, at);
      touchNow(run, true);
      drive(run, music, 40, (r) => { afterTouch(r); });
      const later = arrivals.slice(before).map((a) => a[0]);
      assert.deepEqual(later, ['bridge', 'combat', 'explore'], `seed ${seed}, touch ${at} s after explore returned: ${later}`);
    }
    // a second touch while the first is pending or on the bridge: still one combat
    for (let at = 0; at <= 10; at += 0.5) {
      const { run, music, arrivals } = startRun(seed);
      calm(run);
      drive(run, music, 7);
      touchNow(run, true);
      drive(run, music, at, (r) => { afterTouch(r); });
      if (!arrivals.some((a) => a[0] === 'combat')) touchNow(run, true); // combat still pending or on the bridge
      drive(run, music, 40, (r) => { afterTouch(r); });
      assert.equal(arrivals.filter((a) => a[0] === 'combat').length, 1, `seed ${seed}, second touch ${at} s later: ${JSON.stringify(arrivals)}`);
    }
  }
});

test('a return to explore that falls due during a hold is sent when the hold ends, unless the lantern was touched again', () => {
  // explore since 0 s; touched at 7 s with the shape gone at once; combat arrives at 10 s
  const setup = () => {
    const ctx = startRun(5);
    calm(ctx.run);
    drive(ctx.run, ctx.music, 7);
    touchNow(ctx.run, true);
    for (let n = 0; n < 600 && ctx.run.track.playing !== 'combat'; n++) drive(ctx.run, ctx.music, 1 / 60, (r) => { afterTouch(r); });
    assert.equal(ctx.run.track.playing, 'combat');
    return ctx;
  };
  const exploreCalls = (music) => music.calls.filter((c) => c.call === 'transitionTo' && c.name === 'explore');
  {
    // calm reaches 4 s from combat's start at +4 s, two seconds before the hold ends at +6 s
    const { run, music } = setup();
    const combatAt = run.track.arrivedAt;
    drive(run, music, 4.5);
    assert.equal(run.wanted.section, 'explore', 'explore is due');
    assert.equal(exploreCalls(music).length, 0, 'and held');
    drive(run, music, 6);
    assert.equal(exploreCalls(music).length, 1);
    assert.ok(Math.abs(exploreCalls(music)[0].t - (combatAt + HOLD)) < 0.05, `explore sent at ${exploreCalls(music)[0].t.toFixed(2)}, combat began ${combatAt.toFixed(2)}`);
  }
  {
    const { run, music } = setup();
    drive(run, music, 4.5); // explore due, held
    assert.equal(run.wanted.section, 'explore');
    const second = run.game.time;
    touchNow(run, true); // touched again before the hold ends
    drive(run, music, 3, (r) => { afterTouch(r); });
    assert.equal(exploreCalls(music).length, 0, 'not sent: touched again');
    drive(run, music, 12, (r) => { afterTouch(r); });
    assert.equal(exploreCalls(music).length, 1);
    assert.ok(exploreCalls(music)[0].t >= second + TUNING.calmSeconds, `sent at ${exploreCalls(music)[0].t.toFixed(2)}, 4 calm seconds after the touch at ${second.toFixed(2)}`);
  }
});

// ---------- the readout ----------

const IDLE = readout(null, manifest);

test('the idle readout: nothing playing, every layer silent, no intensity', () => {
  assert.deepEqual(IDLE, {
    section: 'not playing', next: '', intensity: '0.00', meter: 0,
    layers: [
      { text: 'bed (above 0): not playing', on: false }, { text: 'bass (above 0.25): not playing', on: false },
      { text: 'drums (above 0.5): not playing', on: false }, { text: 'lead (above 0.75): not playing', on: false },
    ],
    sounding: '', where: 'The lantern waits in the middle of the field. Press Start to play.',
  });
});

test('Start, play, Stop, Start: Stop returns every readout to idle and a new Start shows what was requested from its first frame', () => {
  const START_WHERE = 'The lantern is in the middle centre of the field. No shape is on the field.';
  const fresh = {
    section: 'explore', next: '', intensity: '0.00', meter: 0,
    layers: [
      { text: 'bed (above 0): sounding', on: true }, { text: 'bass (above 0.25): muted', on: false },
      { text: 'drums (above 0.5): muted', on: false }, { text: 'lead (above 0.75): muted', on: false },
    ],
    sounding: 'bed', where: START_WHERE,
  };
  // first run: into combat, so every value is far from its starting point
  let run = newRun(1);
  assert.deepEqual(readout(run, manifest), fresh);
  let music = simMusic(run);
  for (let f = 0; f < 60 * 32; f++) { advance(run, 1 / 60, { x: 0, y: 0 }, music); if (f % 120 === 119) music.bar(); }
  const busy = readout(run, manifest);
  assert.notEqual(busy.section, 'explore');
  assert.notEqual(busy.intensity, '0.00');
  assert.ok(busy.layers.some((l) => l.on && l.text.startsWith('drums')));
  assert.notEqual(busy.where, START_WHERE);
  assert.equal(busy.where, describe(run.game));
  // Stop: the page drops the run and writes readout(null)
  run = null;
  assert.deepEqual(readout(run, manifest), IDLE);
  // Start again: create(..., { intensity: 0 }) and no setIntensity yet
  run = newRun(2);
  assert.deepEqual(readout(run, manifest), fresh);
  music = simMusic(run);
  advance(run, 0, { x: 0, y: 0 }, music); // the first frame (dt 0)
  assert.deepEqual(music.calls, [], 'the first frame makes no call: shapes start outside the field');
  assert.deepEqual(readout(run, manifest), fresh);
});

test('the readout says what a held change waits for', () => {
  const run = newRun(1);
  run.wanted = { intensity: 1, section: 'combat' };
  run.game.time = 2;
  assert.equal(readout(run, manifest).next, `combat wanted: held until explore has played ${HOLD} s (4 s more)`);
  run.track = { playing: 'explore', pending: 'combat', arrivedAt: 0 };
  assert.match(readout(run, manifest).next, /^combat requested: the bridge, then combat/);
  run.track = { playing: 'bridge', pending: 'combat', arrivedAt: 4 };
  assert.equal(readout(run, manifest).next, 'combat, after this bridge bar');
  run.track = { playing: 'combat', pending: 'explore', arrivedAt: 6 };
  assert.equal(readout(run, manifest).next, 'explore requested, from the next bar line');
  assert.equal(readout(run, manifest).section, 'combat');
});

test('steer makes only the calls that changed, with the sections of the manifest', () => {
  const calls = [];
  const music = {
    setIntensity: (x) => calls.push(['setIntensity', x]),
    transitionTo: (name, opts) => {
      assert.ok(Object.hasOwn(manifest.sections, name) && (!opts?.via || Object.hasOwn(manifest.sections, opts.via)));
      calls.push(['transitionTo', name, opts]);
    },
  };
  const logged = [];
  let asked = { intensity: 0, section: 'explore' };
  asked = steer(music, { intensity: 0, section: 'explore' }, asked, (s) => logged.push(s));
  assert.deepEqual(calls, []);
  asked = steer(music, { intensity: 0.6, section: 'explore' }, asked, (s) => logged.push(s));
  asked = steer(music, { intensity: 1, section: 'combat' }, asked, (s) => logged.push(s));
  asked = steer(music, { intensity: 1, section: 'combat' }, asked, (s) => logged.push(s));
  asked = steer(music, { intensity: 0.2, section: 'explore' }, asked, (s) => logged.push(s));
  assert.deepEqual(calls, [
    ['setIntensity', 0.6],
    ['setIntensity', 1], ['transitionTo', 'combat', { via: 'bridge' }],
    ['setIntensity', 0.2], ['transitionTo', 'explore', undefined],
  ]);
  assert.deepEqual(logged, ['music.setIntensity(0.6)', 'music.setIntensity(1)', "music.transitionTo('combat', { via: 'bridge' })",
    'music.setIntensity(0.2)', "music.transitionTo('explore')"]);
  assert.deepEqual(asked, { intensity: 0.2, section: 'explore' });
});

// ---------- the page's files ----------

let tracked = null;
try {
  tracked = new Set(execFileSync('git', ['ls-files', '-z'], { cwd: ROOT, encoding: 'utf8' }).split('\0').filter(Boolean));
} catch { /* not a git checkout: fall back to the filesystem */ }
const present = (rel) => (tracked ? tracked.has(rel) : fs.existsSync(path.join(ROOT, rel)));

// Paths a file loads: HTML src attributes and <link href>, module specifiers, and quoted file
// names (fetch and CozyAdaptive.create arguments). Links (<a href>) are not loads: they are
// checked on their own below.
const withoutAnchors = (html) => html.replace(/<a\b[^>]*>/g, '');
function references(file) {
  let text = fs.readFileSync(path.join(ROOT, file), 'utf8');
  const specs = new Set();
  if (file.endsWith('.html')) {
    text = withoutAnchors(text);
    for (const m of text.matchAll(/\bsrc="([^"]+)"/g)) specs.add(m[1]);
    for (const m of text.matchAll(/<link\b[^>]*\bhref="([^"]+)"/g)) specs.add(m[1]);
  }
  for (const m of text.matchAll(/\bfrom\s+['"]([^'"]+)['"]/g)) specs.add(m[1]);
  for (const m of text.matchAll(/\bimport\(\s*['"]([^'"]+)['"]/g)) specs.add(m[1]);
  for (const m of text.matchAll(/['"]((?:\.{1,2}\/)*[\w-]+(?:[./][\w-]+)*\.(?:js|it|json|css|png|svg|woff2))['"]/g)) specs.add(m[1]);
  return [...specs];
}

test('every relative import and asset of the page resolves to a tracked file, and nothing loads from the network', () => {
  const missing = [], network = [];
  for (const file of [`${DIR}/index.html`, `${DIR}/starter.js`]) {
    let text = fs.readFileSync(path.join(ROOT, file), 'utf8');
    if (file.endsWith('.html')) text = withoutAnchors(text);
    if (/\b(?:src|href)="(?:https?:)?\/\//.test(text) || /\bfrom\s+['"](?:https?:)?\/\//.test(text) || /fetch\(\s*['"](?:https?:)?\/\//.test(text)) network.push(file);
    for (const spec of references(file)) {
      if (/^[a-z][a-z0-9+.-]*:/i.test(spec) || spec.startsWith('/') || spec.startsWith('#')) { network.push(`${file}: ${spec}`); continue; }
      const rel = path.posix.normalize(path.posix.join(path.posix.dirname(file), spec));
      if (!present(rel)) missing.push(`${file}: ${spec} -> ${rel}`);
    }
  }
  assert.deepEqual(missing, []);
  assert.deepEqual(network, []);
  const found = references(`${DIR}/starter.js`);
  for (const spec of ['../../player/cozy-adaptive.js', 'song.it', 'song.cozy.json']) assert.ok(found.includes(spec), `starter.js loads ${spec}`);
  assert.ok(references(`${DIR}/index.html`).includes('./starter.js'));
});

// The page links to the generator, its own source, the README, the adaptive-check docs and the
// site. A relative link must reach a tracked file (a folder: its index.html), because the site
// serves the repository as it is; an absolute one must be a well-formed https URL, and a link
// into this repository on GitHub must name a tracked path on main.
test('every link on the page resolves to a tracked file or is a well-formed absolute URL', () => {
  const file = `${DIR}/index.html`;
  const html = fs.readFileSync(path.join(ROOT, file), 'utf8');
  const hrefs = [...html.matchAll(/<a\b[^>]*\bhref="([^"]*)"/g)].map((m) => m[1]);
  const bad = [];
  for (const href of hrefs) {
    if (/^[a-z][a-z0-9+.-]*:/i.test(href)) {
      let url;
      try { url = new URL(href); } catch { bad.push(`${href}: not a URL`); continue; }
      if (url.protocol !== 'https:') { bad.push(`${href}: not https`); continue; }
      const repo = url.host === 'github.com' && url.pathname.match(/^\/gandtr\/cozy-tracker(?:\/(?:blob|tree)\/main\/(.+))?$/);
      if (url.host === 'github.com' && !repo) bad.push(`${href}: not this repository's main branch`);
      if (repo?.[1] && !present(repo[1]) && ![...(tracked ?? [])].some((f) => f.startsWith(`${repo[1]}/`))) bad.push(`${href}: ${repo[1]} is not tracked`);
      continue;
    }
    if (href.startsWith('/') || href.startsWith('#') || href === '') { bad.push(`${href}: use a relative path`); continue; }
    let rel = path.posix.normalize(path.posix.join(path.posix.dirname(file), href));
    if (href.endsWith('/')) rel = path.posix.join(rel, 'index.html');
    if (!present(rel)) bad.push(`${href} -> ${rel} is not tracked`);
  }
  assert.deepEqual(bad, []);
  const has = (re, what) => assert.ok(hrefs.some((h) => re.test(h)), `the page links to ${what}`);
  has(/^song\.gen\.js$/, 'the generator');
  has(/^https:\/\/github\.com\/gandtr\/cozy-tracker\/blob\/main\/examples\/adaptive-starter\/README\.md$/, "the example's README on GitHub");
  has(/^\.\.\/\.\.\/$/, "the site's home page");
  has(/docs\/adaptive-check\.md$/, 'the adaptive-check documentation');
});
