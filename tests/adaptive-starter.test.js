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
import { musicFor, steer, TUNING } from '../examples/adaptive-starter/starter.js';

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
  const far = TUNING.far, near = TUNING.near;
  const table = [
    // [nearest, sinceTouch] -> [intensity, section]
    [[Infinity, Infinity], [0, 'explore']], // no shapes, never touched
    [[2, Infinity], [0, 'explore']],
    [[far, Infinity], [0, 'explore']],
    [[(far + near) / 2, Infinity], [0.5, 'explore']],
    [[near, Infinity], [1, 'explore']],
    [[0, Infinity], [1, 'explore']],
    [[0.3, 10], [0.45, 'explore']], // rounded to the 0.05 step
    [[0.301, 10], [0.45, 'explore']], // a small move makes no new value
    [[0.4, 0], [1, 'combat']], // just touched
    [[0.4, TUNING.calmSeconds - 0.01], [1, 'combat']],
    [[0.4, TUNING.calmSeconds], [0.2, 'explore']], // clear for calmSeconds: back to explore
    [[NaN, Infinity], [0, 'explore']],
  ];
  for (const [[nearest, sinceTouch], [intensity, section]] of table)
    assert.deepEqual(musicFor({ nearest, sinceTouch }), { intensity, section }, `nearest ${nearest}, sinceTouch ${sinceTouch}`);
  for (let d = 0; d <= 1; d += 0.01) {
    const { intensity } = musicFor({ nearest: d, sinceTouch: Infinity });
    assert.ok(intensity >= 0 && intensity <= 1 && Number.isInteger(Math.round(intensity * 100)), `intensity ${intensity}`);
  }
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

// Relative paths a file loads: HTML src/href attributes, module specifiers, and quoted file names
// (fetch and CozyAdaptive.create arguments). Returns [from, spec] pairs.
function references(file) {
  const text = fs.readFileSync(path.join(ROOT, file), 'utf8');
  const specs = new Set();
  if (file.endsWith('.html')) for (const m of text.matchAll(/\b(?:src|href)="([^"]+)"/g)) specs.add(m[1]);
  for (const m of text.matchAll(/\bfrom\s+['"]([^'"]+)['"]/g)) specs.add(m[1]);
  for (const m of text.matchAll(/\bimport\(\s*['"]([^'"]+)['"]/g)) specs.add(m[1]);
  for (const m of text.matchAll(/['"]((?:\.{1,2}\/)*[\w-]+(?:[./][\w-]+)*\.(?:js|it|json|css|png|svg|woff2))['"]/g)) specs.add(m[1]);
  return [...specs];
}

test('every relative import and asset of the page resolves to a tracked file, and nothing loads from the network', () => {
  const missing = [], network = [];
  for (const file of [`${DIR}/index.html`, `${DIR}/starter.js`]) {
    const text = fs.readFileSync(path.join(ROOT, file), 'utf8');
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
