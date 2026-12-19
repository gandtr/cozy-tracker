// tools/song-diff.js and its core: a musical diff that reports only what changed, through
// pattern and sample renumbering.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { builtinModules } from 'node:module';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { diffSongs, formatDiff, canonical, ORDER_MATTERS } from '../tools/song-diff-core.js';
import { validateSong } from '../tools/validate-song.js';
import { convertSong } from '../tools/sid-tracks.js';
import { instrumentTables } from '../tools/sid-data.js';
import { manifestOf } from '../tools/hosted/adaptive.js';
import itwriter from '../vendor/itwriter/index.js';
import { resolveSample } from '../tools/resolve-sample.js';
import { compileSid } from '../tools/sid-compile.js';
import { readDriver } from '../tools/json2sid.js';
import { describeAllocation } from '../tools/synth.js';
import { applySampleDef } from '../tools/sample-overrides.js';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const CLI = path.join(ROOT, 'tools', 'song-diff.js');
const load = (rel) => JSON.parse(fs.readFileSync(path.join(ROOT, rel), 'utf8'));
const clone = (x) => structuredClone(x);
const run = (...args) => spawnSync(process.execPath, [CLI, ...args], { encoding: 'utf8' });

// ------------------------------------------------------------------ helpers

const NOTES = ['C-', 'C#', 'D-', 'D#', 'E-', 'F-', 'F#', 'G-', 'G#', 'A-', 'A#', 'B-'];
const semi = (n) => NOTES.indexOf(n.slice(0, 2)) + 12 * Number(n[2]);
const name = (s) => `${NOTES[s % 12]}${Math.floor(s / 12)}`;
const up = (n, k) => name(semi(n) + k);

function pattern(k) {
  const drums = {}, bass = {}, lead = {};
  for (let r = 0; r < 32; r += 8) drums[r] = { note: 'C-5', instrument: 0, vol: 'v48' };
  for (let r = 0; r < 32; r += 4) bass[r] = { note: up('C-3', k + (r % 8 ? 7 : 0)), instrument: 1 };
  [0, 6, 12, 20, 26].forEach((r, i) => { lead[r] = { note: up('E-5', k * 2 + i), instrument: 2, vol: 'v40' }; });
  lead[30] = { note: '^^' };
  return { rows: 32, channels: [drums, bass, lead] };
}

function small() {
  return {
    title: 'small', bpm: 120, ticks: 6,
    samples: [
      { name: 'kick', synth: { wave: 'kick' } },
      { name: 'bass', synth: { wave: 'square', pulse: 0.25, volume: 40 } },
      { name: 'lead', synth: { wave: 'saw' }, volume: 48 },
    ],
    channelnames: { 0: 'drums', 1: 'bass', 2: 'lead' },
    patterns: [pattern(0), pattern(1), pattern(2), pattern(3)],
    order: [0, 1, 2, 1, 3],
  };
}

function adaptiveSong() {
  const s = small();
  s.adaptive = {
    layers: [{ name: 'core', channels: [0, 1], above: 0 }, { name: 'lead', channels: [2], above: 0.6 }],
    sections: { intro: [0, 0], explore: [1, 3], outro: [4, 4] },
    loop: 'explore',
  };
  return s;
}

// Every key of every object in reverse order: the same song, written differently.
const reversed = (v) => (Array.isArray(v) ? v.map(reversed) : v && typeof v === 'object'
  ? Object.fromEntries(Object.entries(v).reverse().map(([k, x]) => [k, reversed(x)])) : v);

const cells = (song, fn) => song.patterns.forEach((p) => p.channels.forEach((ch) => Object.values(ch).forEach(fn)));

/** A new pattern at the front of the pattern list and of the order; sections and SID positions follow. */
function insertPatternFront(song, pat) {
  const s = clone(song);
  s.patterns.unshift(pat);
  s.order = [0, ...s.order.map((p) => p + 1)];
  if (s.adaptive) for (const k of Object.keys(s.adaptive.sections)) s.adaptive.sections[k] = s.adaptive.sections[k].map((x) => x + 1);
  if (s.sid?.sections) for (const k of Object.keys(s.sid.sections)) s.sid.sections[k] += 1;
  if (Number.isInteger(s.sid?.loop)) s.sid.loop += 1;
  return s;
}

/** A new sample at the front: every cell's instrument number moves up by one. */
function insertSampleFront(song, sample) {
  const s = clone(song);
  s.samples.unshift(sample);
  cells(s, (ev) => { if (Number.isInteger(ev.instrument)) ev.instrument += 1; });
  if (Array.isArray(s.sid?.sfx)) for (const e of s.sid.sfx) if (Number.isInteger(e.instrument)) e.instrument += 1;
  return s;
}

const marker = (rows) => ({ rows, channels: [{ 0: { note: 'B-7', instrument: 0, vol: 'v01', fx: 'Z7F' } }] });

/** Which groups report something. */
function touched(r) {
  const out = [];
  if (r.settings.changed.length) out.push('settings');
  const s = r.samples;
  if (s.added.length + s.removed.length + s.moved.length + s.renamed.length + s.changed.length) out.push('samples');
  const p = r.patterns;
  if (p.added.length + p.removed.length + p.moved.length + p.changed.length) out.push('patterns');
  if (r.order.inserted.length + r.order.removed.length + r.order.moved.length) out.push('order');
  const a = r.adaptive;
  if (a.present[0] !== a.present[1] || (a.present[0] && (a.loop || a.other.length ||
    ['added', 'removed', 'renamed', 'changed'].some((k) => a.layers[k].length || a.sections[k].length) ||
    a.layers.reordered.length || a.sections.shifted.length))) out.push('adaptive');
  if (r.sid.present[0] !== r.sid.present[1] || r.sid.changed.length || r.sid.shifted.length || r.sid.reordered.length) out.push('sid');
  return out;
}

// What the compilers build from a song: the IT module and its adaptive manifest, or the PSID.
const DRIVER = readDriver();
function built(song) {
  if (song.sid !== undefined) {
    const r = compileSid(clone(song), { driver: DRIVER });
    return `${Buffer.from(r.psid).toString('base64')}|${JSON.stringify(r.sections)}`;
  }
  const s = clone(song);
  // WAV samples are compared by path; the fixtures' files are not in the repository, so each
  // path stands in for its audio with a few frames of its own.
  const pcm = (file) => ({ name: path.basename(file), samplerate: 22050, channels: [Array.from(file, (ch, i) => Math.sin(ch.charCodeAt(0) * (i + 1)) * 0.5)] });
  s.samples = s.samples.map((def) => (def.file ? applySampleDef(pcm(def.file), def) : resolveSample(def)));
  return `${Buffer.from(itwriter(s)).toString('base64')}|${JSON.stringify(manifestOf(song))}`;
}

/** The diff calls the songs identical, and the compilers agree: a false "identical" fails here. */
function assertIdentical(a, b) {
  const r = diffSongs(a, b);
  assert.equal(r.identical, true, r.summary);
  assert.ok(built(a) === built(b), 'the diff says identical, so the compiled bytes must be equal');
  return r;
}

// ------------------------------------------------------------------ identity

test('the same song with its keys in another order is identical, and the CLI exits 0', () => {
  const a = adaptiveSong();
  const r = assertIdentical(a, reversed(a));
  assert.deepEqual(touched(r), []);
  assert.match(r.summary, /musically identical/);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cozy-diff-'));
  try {
    fs.writeFileSync(path.join(dir, 'a.json'), JSON.stringify(a, null, 2));
    fs.writeFileSync(path.join(dir, 'b.json'), JSON.stringify(reversed(a)));
    const res = run(path.join(dir, 'a.json'), path.join(dir, 'b.json'));
    assert.equal(res.status, 0, res.stderr);
    assert.match(res.stdout, /musically identical/);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('a default written out and channel names as an array are no change; an empty event is a cell', () => {
  const a = small();
  const b = clone(a);
  delete b.bpm; // 120 is the default
  b.mixvol = 48;
  b.channelpan = [32, null, 32];
  b.channelnames = ['drums', 'bass', 'lead'];
  assertIdentical(a, b);
  b.patterns[0].channels[0][3] = {}; // packed into the IT pattern
  assert.notEqual(built(a), built(b));
  const r = diffSongs(a, b);
  assert.deepEqual(r.patterns.changed[0].channels[0].added, [{ row: 3, event: {} }]);
  assert.match(formatDiff(r), /\+ row 3: \(empty cell\)/);
  // A gap in the names below the last one is written as an empty name, as the module does.
  const c = clone(a), d = clone(a);
  c.channelnames = { 0: 'drums', 2: 'lead' };
  d.channelnames = { 0: 'drums', 1: null, 2: 'lead' };
  assertIdentical(c, d);
});

test('a channel name listed past the last one grows the module\'s name table: a change', () => {
  const a = small(), b = clone(a);
  b.channelnames[5] = '';
  assert.notEqual(built(a), built(b));
  const r = diffSongs(a, b);
  assert.deepEqual(r.settings.changed, [3, 4, 5].map((c) => ({ key: `channelnames[${c}]`, from: null, to: '' })));
});

// ------------------------------------------------------------------ settings

test('song settings: title, bpm, ticks, mixvol, channel names, pan and volume', () => {
  const a = small(), b = clone(a);
  Object.assign(b, { title: 'renamed', bpm: 132, ticks: 5, mixvol: 64, channelpan: [16, 32, 48], channelvol: [64, 40] });
  b.channelnames[2] = 'melody';
  b.message = 'note';
  const r = diffSongs(a, b);
  assert.deepEqual(touched(r), ['settings']);
  assert.deepEqual(r.settings.changed.map((c) => [c.key, c.from, c.to]), [
    ['title', 'small', 'renamed'], ['message', '', 'note'], ['bpm', 120, 132], ['ticks', 6, 5], ['mixvol', 48, 64],
    ['channelnames[2]', 'lead', 'melody'], ['channelpan[0]', 32, 16], ['channelpan[2]', 32, 48], ['channelvol[1]', 64, 40],
  ]);
  assert.deepEqual(r.untouched, ['samples', 'patterns', 'order']);
  assert.match(r.summary, /settings changed \(title, message, bpm, ticks, mixvol, channelnames, channelpan, channelvol\)/);
  assert.match(r.summary, /Untouched: samples, patterns, order\./);
});

// ------------------------------------------------------------------ samples

test('samples: changed fields by key, renamed, added and removed', () => {
  const a = small(), b = clone(a);
  b.samples[1].synth.pulse = 0.5;
  b.samples[1].loop = { start: 0, end: 32 };
  b.samples[1].instrument = { volenv: { points: [[0, 64], [10, 0]] } };
  b.samples[2].name = 'saw lead';
  let r = diffSongs(a, b);
  assert.deepEqual(touched(r), ['samples']);
  assert.deepEqual(r.samples.changed, [{ from: 1, to: 1, name: 'bass', fields: [
    { path: 'instrument', from: null, to: { volenv: { points: [[0, 64], [10, 0]] } } },
    { path: 'loop', from: null, to: { start: 0, end: 32 } },
    { path: 'synth.pulse', from: 0.25, to: 0.5 },
  ] }]);
  assert.deepEqual(r.samples.renamed, [{ from: 2, to: 2, oldName: 'lead', name: 'saw lead' }]);

  const c = clone(a);
  c.samples[0] = { name: 'kick', synth: { preset: 'kick.punch' } };
  r = diffSongs(a, c);
  const paths = r.samples.changed[0].fields.map((f) => f.path);
  assert.ok(paths.includes('synth.preset') && paths.includes('synth.wave') && paths.every((x) => x.startsWith('synth.')), paths.join());

  const d = clone(a);
  d.samples.push({ name: 'pad', synth: { wave: 'triangle' } });
  r = diffSongs(a, d);
  assert.deepEqual(r.samples.added, [{ index: 3, name: 'pad', source: 'synth triangle' }]);
  assert.deepEqual(touched(r), ['samples']);
  r = diffSongs(d, a);
  assert.deepEqual(r.samples.removed, [{ index: 3, name: 'pad', source: 'synth triangle' }]);
});

test('a sample inserted at the front: one added, the rest renumbered, no pattern cell reported', () => {
  const a = small();
  const b = insertSampleFront(a, { name: 'shaker', synth: { wave: 'noise' } });
  const r = diffSongs(a, b);
  assert.deepEqual(touched(r), ['samples']);
  assert.deepEqual(r.samples.added, [{ index: 0, name: 'shaker', source: 'synth noise' }]);
  assert.deepEqual(r.samples.moved, [{ from: 0, to: 1, name: 'kick' }, { from: 1, to: 2, name: 'bass' }, { from: 2, to: 3, name: 'lead' }]);
  assert.match(formatDiff(r), /renumbered: 0-2 → 1-3/);
});

test('a sample whose name and content both changed still pairs by its place', () => {
  const a = small(), b = clone(a);
  b.samples[2] = { name: 'flute', synth: { wave: 'sine' }, volume: 30 };
  const r = diffSongs(a, b);
  assert.deepEqual(r.samples.added, []);
  assert.equal(r.samples.changed.length, 1);
  assert.equal(r.samples.changed[0].oldName, 'lead');
  assert.deepEqual(r.patterns.changed, [], 'cells using sample 2 still name the same slot');
});

test('a synth override of null is not an absent one: the preset\'s value is dropped', () => {
  const a = load('tests/fixtures/siege_engine.json');
  const at = a.samples.findIndex((x) => x.synth?.preset === 'snare.tight');
  const b = clone(a);
  b.samples[at].synth.seconds = null;
  assert.deepEqual(validateSong(b), []);
  assert.notEqual(describeAllocation(a.samples[at].synth).frames, describeAllocation(b.samples[at].synth).frames);
  const r = diffSongs(a, b);
  assert.equal(r.identical, false);
  assert.deepEqual(r.samples.changed, [{ from: at, to: at, name: a.samples[at].name, fields: [{ path: 'synth.seconds', from: 0.18, to: null }] }]);
  assert.match(formatDiff(r), /synth\.seconds: 0\.18 → \(none\)/);
  // The preset written out, or an override equal to the preset's value, is the same sound.
  const c = clone(a);
  c.samples[at].synth.seconds = 0.18;
  assertIdentical(a, c);
  // Absent against an explicit null, anywhere else, is a change too.
  const d = adaptiveSong(), e = clone(d);
  e.adaptive.stinger = null;
  const x = diffSongs(d, e);
  assert.deepEqual(x.adaptive.other, [{ key: 'stinger', from: null, to: null, absent: 'from' }]);
  assert.match(formatDiff(x), /~ stinger: \(none\) → null/);
});

// ------------------------------------------------------------------ patterns

test('pattern cells: added, removed, moved, repitched, volume and effect changes, with rows', () => {
  const a = small(), b = clone(a);
  const lead = b.patterns[1].channels[2];
  lead[8] = { note: 'G-5', instrument: 2 };                   // added
  delete lead[26];                                            // removed
  lead[14] = lead[12]; delete lead[12];                       // moved 12 → 14
  lead[0] = { ...lead[0], note: up(lead[0].note, 1) };       // repitched
  lead[20] = { ...lead[20], vol: 'v20' };                     // volume
  b.patterns[1].channels[0][16] = { ...b.patterns[1].channels[0][16], fx: 'D04' }; // effect
  const r = diffSongs(a, b);
  assert.deepEqual(touched(r), ['patterns']);
  assert.equal(r.patterns.changed.length, 1);
  const p = r.patterns.changed[0];
  assert.equal(p.from, 1); assert.equal(p.to, 1);
  const [drums, l] = p.channels;
  assert.equal(drums.name, 'drums');
  assert.deepEqual(drums.changed, [{ row: 16, fields: { fx: [null, 'D04'] } }]);
  assert.equal(l.name, 'lead');
  assert.deepEqual(l.added, [{ row: 8, event: { note: 'G-5', instrument: 2 } }]);
  assert.deepEqual(l.removed.map((x) => x.row), [26]);
  assert.deepEqual(l.moved, [{ from: 12, to: 14, note: a.patterns[1].channels[2][12].note, instrument: 2 }]);
  assert.deepEqual(l.repitched, [{ row: 0, from: 'F#5', to: 'G-5' }]);
  assert.deepEqual(l.changed, [{ row: 20, fields: { vol: ['v40', 'v20'] } }]);
  assert.match(r.summary, /^1 pattern changed \(channels drums, lead\)/);
  const text = formatDiff(r);
  for (const line of ['+ row 8: G-5 i2', '- row 26:', '> row 12 → 14:', '~ row 0: F#5 → G-5', '~ row 20: vol v40 → v20', '~ row 16: fx (none) → D04'])
    assert.ok(text.includes(line), `${line}\n${text}`);
});

test('pattern rows, name and channels added or removed', () => {
  const a = small(), b = clone(a);
  b.patterns[2].rows = 48;
  b.patterns[3].channels.push({ 0: { note: 'C-4', instrument: 1 } });
  b.patterns[0].name = 'intro';
  let r = diffSongs(a, b);
  assert.deepEqual(r.patterns.changed.map((p) => [p.to, p.rows, p.name, p.channels.map((c) => c.status)]), [
    [0, undefined, ['', 'intro'], []], [2, [32, 48], undefined, []], [3, undefined, undefined, ['added']],
  ]);
  assert.deepEqual(r.order.before, { slots: 5, rows: 160 });
  assert.deepEqual(r.order.after, { slots: 5, rows: 176 });
  r = diffSongs(b, a);
  assert.equal(r.patterns.changed[2].channels[0].status, 'removed');
});

test('a pattern inserted at the front: one added, the rest renumbered, one order slot inserted', () => {
  const a = small();
  const b = insertPatternFront(a, marker(16));
  const r = diffSongs(a, b);
  assert.deepEqual(touched(r), ['patterns', 'order']);
  assert.deepEqual(r.patterns.added, [{ index: 0, rows: 16 }]);
  assert.deepEqual(r.patterns.changed, []);
  assert.deepEqual(r.patterns.moved, [0, 1, 2, 3].map((i) => ({ from: i, to: i + 1 })));
  assert.deepEqual(r.order.inserted, [{ at: 0, pattern: 0 }]);
  assert.deepEqual(r.order.removed, []);
  assert.deepEqual(r.order.moved, []);
  assert.deepEqual([r.order.before.rows, r.order.after.rows], [160, 176]);
  assert.match(r.summary, /^1 pattern added; 4 patterns renumbered; order \+1 slot \(5 → 6 slots, 160 → 176 rows\); no sample changed/);
  assert.match(formatDiff(r), /renumbered: 0-3 → 1-4/);
});

test('a pattern and a sample inserted at the front, and one real edit: only the edit is a change', () => {
  const a = small();
  let b = insertPatternFront(a, marker(32));
  b = insertSampleFront(b, { name: 'shaker', synth: { wave: 'noise' } });
  b.patterns[3].channels[1][4].note = 'A-2'; // old pattern 2, bass row 4
  const r = diffSongs(a, b);
  assert.deepEqual(r.samples.added.map((s) => s.index), [0]);
  assert.equal(r.samples.moved.length, 3);
  assert.deepEqual(r.samples.changed, []);
  assert.deepEqual(r.patterns.added.map((p) => p.index), [0]);
  assert.equal(r.patterns.changed.length, 1);
  const p = r.patterns.changed[0];
  assert.deepEqual([p.from, p.to], [2, 3]);
  assert.deepEqual(p.channels.map((c) => c.name), ['bass']);
  assert.deepEqual(p.channels[0].repitched, [{ row: 4, from: a.patterns[2].channels[1][4].note, to: 'A-2' }]);
  assert.deepEqual(p.channels[0].added.concat(p.channels[0].removed, p.channels[0].moved, p.channels[0].changed), []);
  assert.deepEqual(r.patterns.moved.map((m) => [m.from, m.to]), [[0, 1], [1, 2], [3, 4]]);
  assert.deepEqual(r.order.inserted, [{ at: 0, pattern: 0 }]);
  assert.deepEqual(r.untouched, ['settings']);
});

test('a cell whose instrument really changed is reported with the new numbers', () => {
  const a = small();
  const b = insertSampleFront(a, { name: 'shaker', synth: { wave: 'noise' } });
  b.patterns[0].channels[2][6].instrument = 2; // was lead (old 2, now 3); now bass
  const r = diffSongs(a, b);
  assert.deepEqual(r.patterns.changed[0].channels[0].changed, [{ row: 6, fields: { instrument: [3, 2] } }]);
});

test('a removed sample leaves its old cells marked old', () => {
  const a = small(), b = clone(a);
  b.samples.splice(0, 1);
  cells(b, (ev) => { if (Number.isInteger(ev.instrument)) ev.instrument = Math.max(0, ev.instrument - 1); });
  const r = diffSongs(a, b);
  assert.deepEqual(r.samples.removed.map((s) => s.name), ['kick']);
  const drums = r.patterns.changed[0].channels.find((c) => c.name === 'drums');
  assert.deepEqual(drums.changed[0].fields, { instrument: ['old:0', 0] });
  assert.match(formatDiff(r), /instrument i\(old 0\) → i0/);
});

// ------------------------------------------------------------------ order

test('order: slots inserted, removed and moved', () => {
  const a = small();
  let b = clone(a); b.order = [0, 1, 2, 2, 1, 3];
  assert.deepEqual(diffSongs(a, b).order.inserted, [{ at: 3, pattern: 2 }]);
  b = clone(a); b.order = [0, 2, 1, 3];
  let r = diffSongs(a, b);
  assert.deepEqual(r.order.removed, [{ at: 1, pattern: 1 }]);
  assert.deepEqual(touched(r), ['order']);
  b = clone(a); b.order = [3, 0, 1, 2, 1];
  r = diffSongs(a, b);
  assert.deepEqual(r.order.moved, [{ from: 4, to: 0, pattern: 3 }]);
  assert.deepEqual(r.order.inserted.concat(r.order.removed), []);
  assert.match(r.summary, /order 1 slot moved \(5 → 5 slots\)/);
});

// ------------------------------------------------------------------ adaptive

test('adaptive: layers added, removed, changed and renamed; loop and other keys', () => {
  const a = adaptiveSong(), b = clone(a);
  b.adaptive.layers[0].channels = [1, 0];             // the manifest keeps this order
  b.adaptive.layers[1].above = 0.7;
  b.adaptive.layers.push({ name: 'drums', channels: [0], above: 0.3 });
  b.adaptive.loop = 'intro';
  b.adaptive.stinger = { at: 2 };
  let r = diffSongs(a, b);
  assert.deepEqual(touched(r), ['adaptive']);
  assert.deepEqual(r.adaptive.layers.changed, [
    { name: 'core', fields: [{ key: 'channels', from: [0, 1], to: [1, 0] }] },
    { name: 'lead', fields: [{ key: 'above', from: 0.6, to: 0.7 }] },
  ]);
  assert.deepEqual(r.adaptive.layers.reordered, []);
  assert.deepEqual(r.adaptive.layers.added, [{ name: 'drums', channels: [0], above: 0.3 }]);
  assert.deepEqual(r.adaptive.loop, ['explore', 'intro']);
  assert.deepEqual(r.adaptive.other, [{ key: 'stinger', from: null, to: { at: 2 } }]);
  const c = clone(a);
  c.adaptive.layers[1].name = 'melody';
  c.adaptive.layers.shift();
  r = diffSongs(a, c);
  assert.deepEqual(r.adaptive.layers.renamed, [{ from: 'lead', to: 'melody' }]);
  assert.deepEqual(r.adaptive.layers.removed.map((l) => l.name), ['core']);
});

test('adaptive: sections added, removed, renamed and re-ranged', () => {
  const a = adaptiveSong(), b = clone(a);
  b.adaptive.sections = { start: [0, 0], explore: [1, 2], tail: [3, 3], outro: [4, 4] };
  const r = diffSongs(a, b);
  assert.deepEqual(r.adaptive.sections.renamed, [{ from: 'intro', to: 'start', range: [[0, 0], [0, 0]] }]);
  assert.deepEqual(r.adaptive.sections.changed, [{ name: 'explore', from: [1, 3], to: [1, 2] }]);
  assert.deepEqual(r.adaptive.sections.added, [{ name: 'tail', range: [3, 3] }]);
  assert.deepEqual(r.adaptive.sections.shifted, []);
  assert.match(formatDiff(r), /~ section explore \[1, 3\] → \[1, 2\]: covers other music/);
  const gone = clone(a);
  delete gone.adaptive.sections.outro;
  assert.deepEqual(diffSongs(a, gone).adaptive.sections.removed, [{ name: 'outro', range: [4, 4] }]);
});

test('a section whose numbers moved with the order but whose music did not is not a change', () => {
  const a = adaptiveSong();
  const b = insertPatternFront(a, marker(32));
  b.adaptive.sections = { pre: [0, 0], intro: [1, 1], explore: [2, 4], outro: [5, 5] };
  const r = diffSongs(a, b);
  const S = r.adaptive.sections;
  assert.deepEqual(S.changed, []);
  assert.deepEqual(S.removed, []);
  assert.deepEqual(S.added, [{ name: 'pre', range: [0, 0] }]);
  assert.deepEqual(S.shifted.map((s) => s.name), ['intro', 'explore', 'outro']);
  assert.match(formatDiff(r), /= section explore \[1, 3\] → \[2, 4\]: same music, renumbered with the order/);
  // A pattern edited inside a section is a pattern change, not a section change.
  const c = clone(a);
  c.patterns[1].channels[2][0].note = 'C-7';
  assert.deepEqual(diffSongs(a, c).adaptive.sections.changed, []);
  // Numbers that did not follow the order point at other music.
  const d = insertPatternFront(a, marker(32));
  d.adaptive.sections = { intro: [0, 0], explore: [1, 3], outro: [4, 4] };
  assert.deepEqual(diffSongs(a, d).adaptive.sections.changed.map((s) => s.name), ['intro', 'explore', 'outro']);
});

test('an adaptive block added or removed', () => {
  const a = small(), b = adaptiveSong();
  let r = diffSongs(a, b);
  assert.deepEqual(touched(r), ['adaptive']);
  assert.match(r.summary, /adaptive block added/);
  r = diffSongs(b, a);
  assert.match(r.summary, /adaptive block removed/);
  assert.deepEqual(r.adaptive.sections.removed.map((s) => s.name), ['intro', 'explore', 'outro']);
});

// ------------------------------------------------------------------ sid

test('sid: changed keys, positions that follow the order, effects through the sample matching', () => {
  const a = load('tests/fixtures/sid_hedgerow_reel.json');
  a.sid.sections = { cleared: 30 };
  a.sid.loop = 4;
  a.sid.sfx = [{ name: 'chime', instrument: 3, note: 'C-6', frames: 8 }];
  const b = clone(a);
  b.sid.model = '8580';
  b.sid.hardRestart = 2;
  let r = diffSongs(a, b);
  assert.deepEqual(touched(r), ['sid']);
  assert.deepEqual(r.sid.changed.map((c) => [c.key, c.from, c.to]), [['hardRestart', 1, 2], ['model', '6581', '8580']]);
  // A pattern and an instrument at the front: positions and the effect's instrument follow.
  let c = insertPatternFront(a, { rows: 32, channels: [{ 0: { note: 'C-4', instrument: 0 } }, {}, {}] });
  c = insertSampleFront(c, { name: 'click', sid: { adsr: [0, 4, 0, 0], wave: ['noise'] } });
  r = diffSongs(a, c);
  assert.deepEqual(r.sid.changed, []);
  assert.deepEqual(r.sid.shifted, [{ key: 'loop', from: 4, to: 5 }, { key: 'sections.cleared', from: 30, to: 31 }]);
  assert.deepEqual(r.patterns.changed, []);
  c.sid.sfx[0].instrument = 1;
  assert.deepEqual(diffSongs(a, c).sid.changed.map((x) => x.key), ['sfx[0]']);
});

// ------------------------------------------------------------------ order that matters

test('layer order is a change, with why; section key order is not (manifestOf sorts sections)', () => {
  const a = adaptiveSong(), b = clone(a);
  b.adaptive.layers.reverse();
  let r = diffSongs(a, b);
  assert.deepEqual(touched(r), ['adaptive']);
  assert.deepEqual(r.adaptive.layers.reordered, [{ from: ['core', 'lead'], to: ['lead', 'core'], why: ORDER_MATTERS.layers }]);
  assert.match(r.summary, /adaptive: layers reordered/);
  assert.match(formatDiff(r), /~ layer order: core, lead → lead, core\n {6}\(order matters: runtimes apply layers in list order/);
  const c = clone(a);
  c.adaptive.sections = { outro: [4, 4], explore: [1, 3], intro: [0, 0] };
  assert.deepEqual(manifestOf(c), manifestOf(a), 'the manifest does not depend on section key order');
  assertIdentical(a, c);
});

// The order 3 pattern is reached from order 1 (bass) and order 2 (lead, transposed): which
// section the compiler walks first decides the bytes it is compiled with.
function sidSections(sections) {
  return {
    title: 'order', sid: { sections },
    samples: [
      { name: 'bass', sid: { adsr: [0, 8, 8, 4], wave: ['pulse'], pulse: { width: 2048 } } },
      { name: 'lead', sid: { adsr: [0, 8, 8, 4], wave: ['saw'], transpose: 12 } },
    ],
    patterns: [{ 0: { fx: 'B00' } }, { 0: { note: 'C-4', instrument: 0, fx: 'B03' } }, { 0: { note: 'C-4', instrument: 1, fx: 'B03' } }, { 0: { note: 'E-4', fx: 'B00' } }]
      .map((c) => ({ rows: 4, channels: [c] })),
    order: [0, 1, 2, 3],
  };
}

test('sid.sections key order changes what the SID compiler builds, and the diff says so', () => {
  const a = sidSections({ verse: 1, bridge: 2 }), b = sidSections({ bridge: 2, verse: 1 });
  assert.deepEqual(validateSong(a, { sid: true }), []);
  const tracks = (s) => convertSong(s, { transpose: instrumentTables(s.samples).transpose, warn: () => {} }).tracks;
  assert.notDeepEqual(tracks(a), tracks(b), 'the compiler builds other bytes');
  const r = diffSongs(a, b);
  assert.equal(r.identical, false);
  assert.deepEqual(touched(r), ['sid']);
  assert.deepEqual(r.sid.reordered, [{ key: 'sections', from: ['verse', 'bridge'], to: ['bridge', 'verse'], why: ORDER_MATTERS.sidSections }]);
  assert.match(r.summary, /sid: sections reordered/);
  assert.match(formatDiff(r), /~ sections order: verse, bridge → bridge, verse\n {6}\(order matters: the SID compiler walks sections in key order/);
  // A section added or dropped is not a reorder of the others.
  const c = sidSections({ intro: 0, verse: 1, bridge: 2 });
  assert.deepEqual(diffSongs(a, c).sid.reordered, []);
  assertIdentical(a, sidSections({ verse: 1, bridge: 2 }));
  assert.notEqual(built(a), built(b), 'the PSIDs differ too');
});

// A SID song whose first bass note names no instrument: the compiler plays it with instrument 0.
function sidImplicit() {
  return {
    title: 'implicit', sid: {},
    samples: [
      { name: 'bass', sid: { adsr: [0, 8, 8, 4], wave: ['pulse'], pulse: { width: 2048 } } },
      { name: 'arp', sid: { adsr: [0, 8, 8, 4], wave: ['tri'] } },
    ],
    patterns: [
      { rows: 8, channels: [{ 0: { note: 'C-3' }, 4: { note: 'G-3', instrument: 0 } }, { 0: { note: 'C-5', instrument: 1 }, 4: { note: 'E-5' } }] },
      { rows: 8, channels: [{ 0: { note: 'F-3' } }, { 0: { note: 'A-4' } }] },
    ],
    order: [0, 1],
  };
}

test('a SID note with no instrument plays another one when sample 0 changes identity', () => {
  const a = sidImplicit();
  const b = insertSampleFront(a, { name: 'lead', sid: { adsr: [0, 8, 8, 4], wave: ['saw'], transpose: 12 } });
  assert.deepEqual(validateSong(b, { sid: true }), []);
  assert.notEqual(built(a), built(b));
  const r = diffSongs(a, b);
  assert.deepEqual(r.patterns.moved, []);
  assert.deepEqual(r.patterns.changed.map((p) => [p.from, p.to, p.channels.map((c) => [c.channel, c.implicit])]), [
    [0, 0, [[0, [{ row: 0, note: 'C-3', from: 1, to: 0 }]]]],
  ], 'only the note before any instrument; F-3 follows the G-3 that names one');
  assert.match(r.summary, /^1 pattern changed \(channels ch0\)/);
  assert.match(formatDiff(r), /~ row 0: C-3 plays another instrument \(implicit\): i1 → i0/);
  // A sample added at the end leaves instrument 0 alone.
  const c = clone(a);
  c.samples.push({ name: 'lead', sid: { adsr: [0, 8, 8, 4], wave: ['saw'] } });
  assert.deepEqual(diffSongs(a, c).patterns.changed, []);
  // A section start and a jump target begin without an instrument too.
  const d = clone(a);
  d.sid.sections = { second: 1 };
  const e = insertSampleFront(d, { name: 'lead', sid: { adsr: [0, 8, 8, 4], wave: ['saw'] } });
  assert.deepEqual(diffSongs(d, e).patterns.changed.map((p) => [p.to, p.channels.map((ch) => ch.implicit.map((x) => x.row))]),
    [[0, [[0]]], [1, [[0], [0]]]]);
});

test('an IT note before any instrument is silent, so a sample inserted at 0 changes nothing there', () => {
  const a = { title: 'it', samples: [{ name: 'sq', synth: { wave: 'square' } }],
    patterns: [{ rows: 8, channels: [{ 0: { note: 'C-5' }, 4: { note: 'D-5', instrument: 0 } }] }], order: [0] };
  const b = insertSampleFront(a, { name: 'sine', synth: { wave: 'sine' } });
  const r = diffSongs(a, b);
  assert.deepEqual(r.patterns.changed, []);
  assert.deepEqual(touched(r), ['samples']);
});

test('sfx are compared by index: their numbers are what a game calls', () => {
  const a = sidSections({ verse: 1 });
  a.sid.sfx = [{ name: 'a', instrument: 0, note: 'C-5', frames: 4 }, { name: 'b', instrument: 1, note: 'C-5', frames: 4 }];
  const b = clone(a);
  b.sid.sfx.reverse();
  assert.deepEqual(diffSongs(a, b).sid.changed.map((x) => x.key), ['sfx[0]', 'sfx[1]']);
});

// ------------------------------------------------------------------ the songs and fixtures

const SONGS = ['songs/demo.json', 'songs/lantern_walk.json', ...fs.readdirSync(path.join(ROOT, 'tests/fixtures'))
  .filter((f) => f.endsWith('.json')).map((f) => `tests/fixtures/${f}`)];

for (const rel of SONGS) {
  test(`${rel}: against itself, one repitched note, and a pattern and a sample at the front`, () => {
    const a = load(rel);
    assertIdentical(a, reversed(a));

    // The first pitched note of the last pattern that has one, a semitone up.
    const b = clone(a);
    let edited = null;
    for (let p = b.patterns.length - 1; p >= 0 && !edited; p--) b.patterns[p].channels.forEach((ch, c) => {
      if (edited) return;
      const row = Object.keys(ch).find((r) => /^[A-G][-#]\d$/.test(ch[r].note ?? '') && semi(ch[r].note) < 119);
      if (row === undefined) return;
      edited = { p, c, row: Number(row), from: ch[row].note, to: up(ch[row].note, 1) };
      ch[row].note = edited.to;
    });
    let r = diffSongs(a, b);
    assert.deepEqual(touched(r), ['patterns']);
    assert.equal(r.patterns.changed.length, 1);
    const pc = r.patterns.changed[0];
    assert.deepEqual([pc.from, pc.to, pc.channels.length, pc.channels[0].channel], [edited.p, edited.p, 1, edited.c]);
    assert.deepEqual(pc.channels[0].repitched, [{ row: edited.row, from: edited.from, to: edited.to }]);

    const sample = a.sid ? { name: 'new', sid: { adsr: [0, 4, 0, 0], wave: ['noise'] } } : { name: 'new', synth: { wave: 'noise', seed: 99 } };
    const rows = a.patterns[0].rows;
    const channels = a.patterns[0].channels.map((_, k) => (k === 0 ? { 0: { note: 'C-4', instrument: 0, fx: 'Z7F' } } : {}));
    let c = insertPatternFront(a, { rows, channels });
    c = insertSampleFront(c, sample);
    assert.deepEqual(validateSong(c, { sid: c.sid !== undefined }), [], 'the edited copy is a valid song');
    r = diffSongs(a, c);
    assert.deepEqual(r.patterns.added.map((p) => p.index), [0]);
    assert.deepEqual(r.patterns.changed, []);
    assert.equal(r.patterns.moved.length, a.patterns.length);
    assert.deepEqual(r.samples.added.map((s) => s.index), [0]);
    assert.deepEqual(r.samples.changed.concat(r.samples.renamed, r.samples.removed), []);
    assert.equal(r.samples.moved.length, a.samples.length);
    assert.deepEqual(r.order.inserted, [{ at: 0, pattern: 0 }]);
    assert.deepEqual(r.order.removed.concat(r.order.moved), []);
    if (a.adaptive) {
      assert.deepEqual(r.adaptive.sections.changed, []);
      assert.equal(r.adaptive.sections.shifted.length, Object.keys(a.adaptive.sections).length);
    }
    assert.deepEqual(r.settings.changed, []);
    assert.deepEqual(r.sid.changed, []);
  });
}

// ------------------------------------------------------------------ cost

function bigSong(seed = 1) {
  let x = seed;
  const rand = (n) => { x = (Math.imul(x, 1103515245) + 12345) >>> 0; return (x >>> 8) % n; };
  const samples = Array.from({ length: 32 }, (_, i) => ({ name: `s${i}`, synth: { wave: 'square', pulse: 0.1 + i / 40 } }));
  const patterns = Array.from({ length: 128 }, () => ({
    rows: 256,
    channels: Array.from({ length: 32 }, () => {
      const ch = {};
      for (let r = 0; r < 256; r++) ch[r] = { note: name(36 + rand(48)), instrument: rand(32), vol: `v${10 + rand(54)}`, fx: rand(4) ? undefined : 'J37' };
      return ch;
    }),
  }));
  return { title: 'big', samples, patterns, order: patterns.map((_, i) => i) };
}

// The CPU time this process spends on fn, in ms (user and system). Unlike the wall clock it does
// not count the time a loaded machine keeps the test waiting for a core, so the bound below
// measures the diff's own work: it takes about 130 ms; a quadratic walk of its million cells
// would take many seconds of CPU on any machine.
function cpuMs(fn) {
  const start = process.cpuUsage();
  const value = fn();
  const { user, system } = process.cpuUsage(start);
  return { value, ms: (user + system) / 1000 };
}

test('a 128-pattern, 32-channel, 256-row song diffs well under a second of CPU time', () => {
  const a = bigSong();
  let b = insertPatternFront(a, marker(64));
  b.patterns.pop(); // stays within 254 patterns either way; the last pattern goes
  b.order = b.order.filter((p) => p < b.patterns.length);
  b = insertSampleFront(b, { name: 'new', synth: { wave: 'noise' } });
  b.patterns[10].channels[5][100].note = 'C-2';
  b.patterns[60].channels[31][0].vol = 'v01';
  const { value: r, ms } = cpuMs(() => diffSongs(a, b));
  assert.ok(ms < 1000, `took ${ms.toFixed(0)} ms of CPU time`);
  assert.deepEqual(r.patterns.added.map((p) => p.index), [0]);
  assert.deepEqual(r.patterns.removed.map((p) => p.index), [127]);
  assert.deepEqual(r.patterns.changed.map((p) => [p.from, p.to]), [[9, 10], [59, 60]]);
  assert.equal(r.patterns.moved.length, 125);
  assert.deepEqual(r.samples.added.map((s) => s.index), [0]);
  assert.deepEqual([r.order.inserted.length, r.order.removed.length], [1, 1]);
  // Everything changed at once (no pattern matches by content) is bounded too.
  const c = bigSong(2);
  const full = cpuMs(() => diffSongs(a, c)).ms;
  // About 1 s on a desktop and 3.4 s on a shared CI runner: the bound only has to catch a walk that
  // no longer ends in seconds, so it leaves slow machines room.
  assert.ok(full < 15000, `a full rewrite stays bounded: ${full.toFixed(0)} ms of CPU time`);
});

// ------------------------------------------------------------------ the CLI

test('CLI: exit codes, --json, --stat, and invalid input', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cozy-diff-'));
  try {
    const a = small(), b = clone(a);
    b.bpm = 140;
    const fa = path.join(dir, 'a.json'), fb = path.join(dir, 'b.json'), bad = path.join(dir, 'bad.json'), broken = path.join(dir, 'broken.json');
    fs.writeFileSync(fa, JSON.stringify(a));
    fs.writeFileSync(fb, JSON.stringify(b));
    const invalid = clone(a); invalid.patterns[0].channels[0][0].note = 'H-9';
    fs.writeFileSync(bad, JSON.stringify(invalid));
    fs.writeFileSync(broken, '{ not json');

    let r = run(fa, fb);
    assert.equal(r.status, 1);
    assert.match(r.stdout, /^summary: no pattern changed; order unchanged; no sample changed; settings changed \(bpm\)/);
    assert.match(r.stdout, /~ bpm: 120 → 140/);

    r = run('--json', fa, fb);
    assert.equal(r.status, 1);
    const json = JSON.parse(r.stdout);
    assert.equal(json.identical, false);
    assert.deepEqual(json.settings.changed, [{ key: 'bpm', from: 120, to: 140 }]);
    assert.deepEqual(Object.keys(json), ['identical', 'summary', 'untouched', 'settings', 'samples', 'patterns', 'order', 'adaptive', 'sid']);

    r = run('--stat', fa, fb);
    assert.equal(r.status, 1);
    assert.equal(r.stdout.trim().split('\n').length, 1);
    assert.match(r.stdout, /Untouched: samples, patterns, order\./);

    r = run(fa, fa);
    assert.equal(r.status, 0);

    r = run(fa, bad);
    assert.equal(r.status, 2);
    assert.match(r.stderr, /bad\.json: not a valid song\n {2}patterns\[0\] ch0 row 0: invalid note/);
    r = run(broken, fa);
    assert.equal(r.status, 2);
    assert.match(r.stderr, /broken\.json: /);
    r = run(fa, path.join(dir, 'missing.json'));
    assert.equal(r.status, 2);
    assert.match(r.stderr, /missing\.json: no such file/);

    r = run(bad, broken);
    assert.equal(r.status, 2);
    assert.match(r.stderr, /bad\.json: not a valid song/);
    assert.match(r.stderr, /broken\.json: /, 'both files are named');
    r = run(dir, fa);
    assert.equal(r.status, 2);

    // A SID song against an IT song: each is validated as what it is.
    r = run('--stat', fa, path.join(ROOT, 'tests/fixtures/sid_hedgerow_reel.json'));
    assert.equal(r.status, 1, r.stderr);
    assert.match(r.stdout, /sid block added/);

    for (const args of [[], [fa], [fa, fb, fa], ['--bogus', fa, fb], ['--json', '--stat', fa, fb]]) {
      r = run(...args);
      assert.equal(r.status, 2, `${args.join(' ')}: ${r.stderr}`);
      assert.match(r.stderr, /Usage: node tools\/song-diff\.js/);
    }
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('the result is deterministic and JSON-serializable', () => {
  const a = load('tests/fixtures/siege_engine.json');
  const b = insertSampleFront(insertPatternFront(a, marker(64)), { name: 'x', synth: { wave: 'noise' } });
  b.patterns[5].channels[3][0] = { note: 'C-4', instrument: 1 };
  const r1 = JSON.stringify(diffSongs(a, b)), r2 = JSON.stringify(diffSongs(clone(a), reversed(b)));
  assert.equal(r1, r2);
  assert.equal(canonical(JSON.parse(r1)), canonical(diffSongs(a, b)));
});

test('CLI: --json larger than 64 KiB arrives whole through a pipe', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cozy-diff-'));
  try {
    const a = load('tests/fixtures/siege_engine.json'), b = clone(a);
    cells(b, (ev) => { if (/^[A-G][-#]\d$/.test(ev.note ?? '') && semi(ev.note) < 119) ev.note = up(ev.note, 1); });
    const fa = path.join(dir, 'a.json'), fb = path.join(dir, 'b.json');
    fs.writeFileSync(fa, JSON.stringify(a));
    fs.writeFileSync(fb, JSON.stringify(b));
    const direct = spawnSync(process.execPath, [CLI, '--json', fa, fb], { encoding: 'utf8', maxBuffer: 1 << 26 });
    assert.equal(direct.status, 1);
    assert.ok(direct.stdout.length > 65536, `${direct.stdout.length} bytes`);
    const reader = 'let s = ""; process.stdin.on("data", (d) => s += d).on("end", () => console.log(s.length, JSON.parse(s).patterns.changed.length))';
    const piped = spawnSync('/bin/sh', ['-c', '"$0" "$1" --json "$2" "$3" | "$0" -e "$4"', process.execPath, CLI, fa, fb, reader], { encoding: 'utf8' });
    assert.equal(piped.status, 0, piped.stderr);
    assert.equal(piped.stdout.trim(), `${direct.stdout.length} ${JSON.parse(direct.stdout).patterns.changed.length}`);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

// ------------------------------------------------------------------ browser safety

test('the core is browser-safe: no Node built-ins, process or Buffer, in it or what it imports', () => {
  const NODE = new RegExp(`^(?:node:|(?:${builtinModules.map((m) => m.replace(/^node:/, '').replace(/[.*+?^${}()|[\]\\/]/g, '\\$&')).join('|')})(?:/|$))`);
  const IMPORT = /\b(?:(?:import|export)\s+(?:[\w*{}\s,$]+?\s+from\s+)?|import\s*\(\s*)['"]([^'"]+)['"]/g;
  const seen = new Set(), problems = [];
  const visit = (rel) => {
    if (seen.has(rel)) return;
    seen.add(rel);
    const source = fs.readFileSync(path.join(ROOT, rel), 'utf8');
    if (/\bBuffer\./.test(source)) problems.push(`${rel}: uses Buffer`);
    if (/\bprocess\./.test(source)) problems.push(`${rel}: uses process`);
    for (const [, spec] of source.matchAll(IMPORT)) {
      if (NODE.test(spec)) problems.push(`${rel}: imports ${spec}`);
      else if (spec.startsWith('.')) visit(path.posix.normalize(path.posix.join(path.posix.dirname(rel), spec)));
    }
  };
  visit('tools/song-diff-core.js');
  assert.deepEqual(problems, []);
});
