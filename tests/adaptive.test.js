import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { validateAdaptive, adaptiveWarnings, manifestOf } from '../tools/hosted/adaptive.js';
import { validateSong } from '../tools/validate-song.js';
import { admitSong } from '../tools/hosted/admit.js';
import { analyzeSongCore } from '../tools/analysis-core.js';
import { mergeSongs } from '../tools/merge.js';

const root = new URL('../', import.meta.url);
// A song by name: songs/<name>.json, or a test fixture in tests/fixtures/.
const load = (name) => JSON.parse(fs.readFileSync([`../songs/${name}.json`, `./fixtures/${name}.json`]
  .map((p) => new URL(p, import.meta.url)).find((u) => fs.existsSync(u)), 'utf8'));
const sine = { name: 'tone', synth: { wave: 'sine' } };
const n = (note) => ({ note, instrument: 0 });
// Four orders over three channels; every pattern starts every channel with a note.
const pattern = (extra = {}) => ({ rows: 4, channels: [{ 0: n('C-5'), ...(extra.a ?? {}) }, { 0: n('E-5'), ...(extra.b ?? {}) }, { 0: n('G-5'), ...(extra.c ?? {}) }] });
const song = (adaptive, { patterns = [pattern(), pattern(), pattern(), pattern()], order = [0, 1, 2, 3] } = {}) =>
  ({ title: 'adaptive', bpm: 120, ticks: 6, samples: [sine], patterns, order, adaptive });
const good = () => ({ layers: [{ name: 'bed', channels: [0, 1], above: 0 }, { name: 'lead', channels: [2], above: 0.5 }],
  sections: { intro: [0, 0], main: [1, 2], outro: [3, 3] }, loop: 'main' });
const errorsOf = (adaptive, opts) => validateAdaptive(song(adaptive, opts));
const refuses = (adaptive, pattern, opts) => {
  const errors = errorsOf(adaptive, opts);
  assert.ok(errors.some((e) => pattern.test(e)), `expected ${pattern} in ${JSON.stringify(errors)}`);
  // validateSong delegates to it: the same refusal reaches every caller.
  assert.ok(validateSong(song(adaptive, opts)).some((e) => pattern.test(e)), `validateSong: ${pattern}`);
};

test('a well-formed manifest passes, and so does a song without one', () => {
  assert.deepEqual(errorsOf(good()), []);
  assert.deepEqual(validateAdaptive({ ...song(good()), adaptive: undefined }), []);
  assert.deepEqual(manifestOf(song({ layers: [], sections: {} })), { layers: [], sections: { song: [0, 3] }, loop: 'song' },
    'empty sections are valid and emit one whole-song section, which every runtime can play');
  assert.deepEqual(errorsOf({ layers: [], sections: { a: [0, 3] } }), [], 'a section may span the order list');
});

test('layers: unique 1..64 character names, unique channels inside the song, above 0..1, at most 16', () => {
  const layer = (over) => ({ ...good(), layers: [{ name: 'bed', channels: [0], above: 0, ...over }] });
  refuses({ ...good(), layers: 'bed' }, /layers/);
  refuses({ ...good(), layers: [{ name: 'a', channels: [0], above: 0 }, { name: 'a', channels: [1], above: 0 }] }, /layers\[1\].*name/);
  refuses(layer({ name: '' }), /layers\[0\].*name/);
    assert.deepEqual(errorsOf(layer({ name: 'x'.repeat(32) })), []);
  refuses(layer({ name: 5 }), /layers\[0\].*name/);
  refuses(layer({ channels: [0, 0] }), /layers\[0\].*channel/);
  refuses(layer({ channels: [3] }), /layers\[0\].*channel/);
  refuses(layer({ channels: [-1] }), /layers\[0\].*channel/);
  refuses(layer({ channels: [0.5] }), /layers\[0\].*channel/);
  refuses(layer({ channels: '0' }), /layers\[0\].*channel/);
  refuses(layer({ channels: Array.from({ length: 5000 }, () => 0) }), /layers\[0\].*channel/);
  for (const above of [-0.01, 1.01, NaN, Infinity, '0.5', undefined]) refuses(layer({ above }), /layers\[0\].*above/);
  assert.deepEqual(errorsOf(layer({ above: 1 })), []);
  assert.deepEqual(errorsOf(layer({ weight: 1 })), [], 'a layer may carry the game\'s own keys');
  refuses(layer({ name: 'x'.repeat(65) }), /layers\[0\].*name/);
  assert.deepEqual(errorsOf(layer({ name: 'x'.repeat(64) })), []);
  refuses({ ...good(), layers: [null] }, /layers\[0\]/);
  const many = (k) => ({ ...good(), layers: Array.from({ length: k }, (_, i) => ({ name: `l${i}`, channels: [0], above: 0 })) });
  assert.deepEqual(errorsOf(many(16)), []);
  refuses(many(17), /at most 16 layers/);
  assert.ok(errorsOf(many(5000)).length < 5, 'a hostile layer list gets a short report');
});

test('sections: integer ranges inside the order list, first <= last, no overlap, at most 32', () => {
  const sections = (s, loop) => ({ layers: [], sections: s, ...(loop ? { loop } : {}) });
  refuses(sections([[0, 1]]), /sections/);
  refuses(sections({ a: [0] }), /sections\.a/);
  refuses(sections({ a: [0, 1, 2] }), /sections\.a/);
  refuses(sections({ a: [0, 4] }), /sections\.a.*order/);
  refuses(sections({ a: [-1, 1] }), /sections\.a/);
  refuses(sections({ a: [0.5, 1] }), /sections\.a/);
  refuses(sections({ a: ['0', 1] }), /sections\.a/);
  refuses(sections({ a: [2, 1] }), /sections\.a.*first.*last/);
  refuses(sections({ '': [0, 1] }), /section name/);
  refuses(sections({ a: [0, 2], b: [2, 3] }), /"a".*overlaps "b"|"b".*overlaps "a"/);
  refuses(sections({ b: [1, 1], a: [0, 3] }), /overlap/, undefined);
  refuses(sections({ a: [0, 1], b: [1, 1] }), /overlap/);
  assert.deepEqual(errorsOf(sections({ b: [2, 3], a: [0, 1] })), [], 'adjacent sections, in any key order');
  const many = (k) => sections(Object.fromEntries(Array.from({ length: k }, (_, i) => [`s${i}`, [i, i]])));
  const wide = { patterns: Array.from({ length: 1 }, () => pattern()), order: Array.from({ length: 40 }, () => 0) };
  assert.deepEqual(errorsOf(many(32), wide), []);
  refuses(many(33), /at most 32 sections/, wide);
});

test('section names: 1..64 characters, never an array index (JavaScript would put it first, out of musical order)', () => {
  const sections = (s) => ({ layers: [], sections: s });
  const long = 'x'.repeat(65);
  refuses(sections({ [long]: [0, 0] }), /section name.*1\.\.64 characters/);
  assert.deepEqual(errorsOf(sections({ ['x'.repeat(64)]: [0, 0] })), [], 'exactly 64 characters');
  for (const name of ['0', '1', '12', '4294967294']) refuses(sections({ intro: [0, 0], [name]: [1, 1] }), new RegExp(`section name "${name}".*index`));
  // Not array indices: JavaScript keeps them in insertion order, so manifestOf's order holds.
  for (const name of ['01', '-1', '1.5', '4294967295', 'r1', '1a', ' 1']) {
    assert.deepEqual(errorsOf(sections({ intro: [0, 0], [name]: [1, 1] })), [], name);
    assert.deepEqual(Object.keys(manifestOf(song(sections({ [name]: [1, 1], intro: [0, 0] }))).sections), ['intro', name], name);
  }
});

test('loop names a section', () => {
  refuses({ ...good(), loop: 'nope' }, /loop/);
  refuses({ ...good(), loop: 3 }, /loop/);
  refuses({ ...good(), loop: 'toString' }, /loop/);
  assert.deepEqual(errorsOf({ ...good(), loop: undefined }), [], 'loop is optional');
});

test('the manifest itself: an object with sections and layers', () => {
  refuses(null, /adaptive/);
  refuses([], /adaptive/);
  refuses('x', /adaptive/);
  refuses({ layers: [] }, /sections/);
  refuses({ layers: null, sections: {} }, /layers/);
  refuses({ layers: {}, sections: {} }, /layers/);
});

test('layers are optional: absent means none, present must be valid', () => {
  const { layers, ...bare } = good();
  assert.deepEqual(errorsOf(bare), []);
  assert.deepEqual(manifestOf(song(bare)).layers, []);
  assert.deepEqual(Object.keys(manifestOf(song(bare))), ['layers', 'sections', 'loop']);
  refuses({ ...bare, layers: [{ name: 'x', channels: [9], above: 0 }] }, /layers\[0\]/);
});

test('extra keys are allowed when they are JSON values, at most 16 KiB in total', () => {
  assert.deepEqual(errorsOf({ ...good(), once: true, gain_db: -3, fx: { reverb: 0.2 }, section_fx: { main: { lp: 800 } } }), []);
  assert.deepEqual(errorsOf({ ...good(), native_loop: true, rates: { 44100: { beats: [0, 0.5, 1], length: 3.2, restart: 1.1 } }, note: null }), []);
  assert.deepEqual(errorsOf({ ...good(), blob: 'x'.repeat(16000) }), []);
  refuses({ ...good(), blob: 'x'.repeat(16384) }, /extra keys.*16384/);
  refuses({ ...good(), a: 'x'.repeat(9000), b: 'x'.repeat(9000) }, /extra keys.*16384/);
  refuses({ ...good(), when: undefined }, /when/);
  refuses({ ...good(), f: () => 1 }, /f.*JSON/);
  refuses({ ...good(), x: NaN }, /x.*JSON/);
  refuses({ ...good(), x: Infinity }, /x.*JSON/);
  refuses({ ...good(), x: 1n }, /x.*JSON/);
  refuses({ ...good(), x: new Date(0) }, /x.*JSON/);
  refuses({ ...good(), x: new Map() }, /x.*JSON/);
  refuses({ ...good(), x: { y: [1, undefined] } }, /x\.y\[1\]/);
  const cyclic = { ...good(), x: {} };
  cyclic.x.self = cyclic.x;
  refuses(cyclic, /x.*(deep|JSON)/);
  let deep = {};
  for (let i = 0; i < 1000; i++) deep = { d: deep };
  refuses({ ...good(), deep }, /deep/);
});

test('beat-grid manifests pass: no layers, native_loop and about 9 KB of rates', () => {
  const beats = (k, rate) => Array.from({ length: k }, (_, i) => +(i * 0.41651 * 44100 / rate).toFixed(5));
  const rates = { 44100: { beats: beats(450, 44100), length: 63.29905, restart: 8.34395 }, 48000: { beats: beats(450, 48000), length: 63.29905, restart: 8.34395 } };
  const beatGrid = { sections: { song: [0, 3] }, loop: 'song', native_loop: true, rates };
  assert.ok(JSON.stringify({ native_loop: true, rates }).length > 8000 && JSON.stringify({ native_loop: true, rates }).length < 16384);
  assert.deepEqual(errorsOf(beatGrid), []);
  assert.deepEqual(validateSong(song(beatGrid)), []);
  const m = manifestOf(song(beatGrid));
  assert.deepEqual(m.rates, rates);
  assert.deepEqual(Object.keys(m), ['layers', 'sections', 'loop', 'native_loop', 'rates']);
  assert.equal(admitSong(song(beatGrid)).ok, true);
});

test('a layer may carry JSON extras: custom metadata lists, under the same rules and one byte budget', () => {
  const withExtras = { layers: [{ name: 'bed', channels: [0, 1], above: 0, mod: [3] }, { name: 'lead', channels: [2], above: 0.5, mod: [1, 2] }], sections: { main: [0, 3] }, loop: 'main' };
  assert.deepEqual(errorsOf(withExtras), []);
  assert.deepEqual(validateSong(song(withExtras)), []);
  const m = manifestOf(song(withExtras));
  assert.deepEqual(m.layers, withExtras.layers);
  assert.deepEqual(Object.keys(m.layers[0]), ['name', 'channels', 'above', 'mod']);
  const many = manifestOf(song({ ...withExtras, layers: [{ zeta: 1, name: 'a', channels: [0], above: 0, alpha: [1] }] }));
  assert.deepEqual(Object.keys(many.layers[0]), ['name', 'channels', 'above', 'alpha', 'zeta'], 'layer game keys alphabetical');
  const bad = (extra) => ({ ...good(), layers: [{ name: 'a', channels: [0], above: 0, ...extra }] });
  refuses(bad({ f: () => 1 }), /layers\[0\]\.f.*JSON/);
  refuses(bad({ x: NaN }), /layers\[0\]\.x/);
  for (const key of ['__proto__', 'constructor', 'prototype']) {
    refuses({ ...good(), layers: [JSON.parse(`{"name":"a","channels":[0],"above":0,"${key}":1}`)] }, new RegExp(key));
    refuses({ ...good(), layers: [JSON.parse(`{"name":"a","channels":[0],"above":0,"ok":{"${key}":1}}`)] }, new RegExp(key));
  }
  // The 16 KiB budget counts manifest-level and layer-level extras together.
  assert.deepEqual(errorsOf({ ...bad({ blob: 'x'.repeat(8000) }), more: 'x'.repeat(8000) }), []);
  refuses({ ...bad({ blob: 'x'.repeat(8200) }), more: 'x'.repeat(8200) }, /extra keys.*16384/);
  refuses({ ...good(), layers: [{ name: 'a', channels: [0], above: 0, blob: 'x'.repeat(9000) }, { name: 'b', channels: [1], above: 0, blob: 'x'.repeat(9000) }] }, /extra keys.*16384/);
});

test('__proto__, constructor and prototype are refused as keys, however deep', () => {
  const parse = (s) => JSON.parse(s);
  for (const key of ['__proto__', 'constructor', 'prototype']) {
    refuses(parse(`{"layers":[],"sections":{"a":[0,0]},"${key}":{"x":1}}`), new RegExp(`${key}`));
    refuses(parse(`{"layers":[],"sections":{"a":[0,0]},"ok":{"inner":[{"${key}":1}]}}`), new RegExp(`${key}`));
    refuses(parse(`{"layers":[],"sections":{"${key}":[0,0]}}`), new RegExp(`${key}`));
  }
  assert.equal({}.polluted, undefined);
});

test('the repo adaptive songs validate, and their sidecars are what json2it wrote', () => {
  for (const name of ['siege_engine', 'night_bus', 'siege_to_night']) {
    const s = load(name);
    assert.deepEqual(validateAdaptive(s), [], name);
    assert.deepEqual(validateSong(s), [], name);
    assert.deepEqual(manifestOf(s), s.adaptive, `${name}: the sidecar is the song's own manifest`);
  }
  for (const name of ['siege_engine', 'night_bus', 'siege_to_night']) {
    const sidecar = fs.readFileSync(new URL(`../demos/${name}.cozy.json`, import.meta.url), 'utf8');
    assert.equal(JSON.stringify(manifestOf(load(name)), null, 1), sidecar, `${name}: byte for byte what the demo ships`);
  }
});

test('manifestOf: null without a manifest, a fixed key order, a copy, and a throw for a bad one', () => {
  assert.equal(manifestOf({ ...song(good()), adaptive: undefined }), null);
  const s = song({ zeta: 1, loop: 'main', sections: { intro: [0, 0], main: [1, 2] }, once: false,
    layers: [{ above: 0.25, channels: [1, 0], name: 'bed' }] });
  const m = manifestOf(s);
  assert.deepEqual(Object.keys(m), ['layers', 'sections', 'loop', 'once', 'zeta']);
  assert.deepEqual(Object.keys(m.layers[0]), ['name', 'channels', 'above']);
  assert.deepEqual(m.layers[0].channels, [1, 0], 'channel order is kept');
  assert.notEqual(m.layers, s.adaptive.layers);
  assert.throws(() => manifestOf(song({ ...good(), loop: 'nope' })), /loop/);
});

test('manifestOf writes sections in musical order (by first order, then last, then name), whatever order the song keeps them in', () => {
  // A loop-less manifest starts at its first section in every runtime (player/cozy-adaptive.js, the
  // Godot wrapper): canonical JSON sorts the keys, which must not change it.
  const sections = { battle: [2, 3], intro: [0, 0], calm: [1, 1] }; // alphabetical: battle, calm, intro
  for (const order of [sections, Object.fromEntries(Object.entries(sections).sort(([a], [b]) => (a < b ? -1 : 1)))]) {
    const m = manifestOf(song({ layers: [], sections: order }));
    assert.deepEqual(Object.keys(m.sections), ['intro', 'calm', 'battle']);
    assert.equal(m.loop, undefined);
  }
  const looped = manifestOf(song({ ...good(), sections: { outro: [3, 3], main: [1, 2], intro: [0, 0] } }));
  assert.deepEqual(Object.keys(looped.sections), ['intro', 'main', 'outro']);
  assert.equal(JSON.stringify(manifestOf(song({ layers: [], sections: { b: [1, 1], a: [0, 0] } }))), JSON.stringify(manifestOf(song({ layers: [], sections: { a: [0, 0], b: [1, 1] } }))));
});

test('a loop section needs no B jump: the runtime loops it by seeking', () => {
  assert.deepEqual(adaptiveWarnings(song(good())).filter((w) => /loop|jump/.test(w)), []);
  const plain = { ...song(good()), adaptive: undefined };
  assert.deepEqual(analyzeSongCore(song(good())).warnings, analyzeSongCore(plain).warnings, 'the manifest adds no warning');
  assert.deepEqual(adaptiveWarnings(song({ ...good(), loop: 'nope' })), []);
  assert.deepEqual(adaptiveWarnings({ ...song(good()), adaptive: undefined }), []);
});

test('notes: a section whose first row does not cut the previous voices', () => {
  // outro starts with channel 1 empty although channel 1 sounds elsewhere in the song.
  const quiet = pattern();
  delete quiet.channels[1][0];
  const patterns = [pattern(), pattern(), pattern(), quiet];
  const w = adaptiveWarnings(song(good(), { patterns })).filter((x) => /first row/.test(x));
  assert.equal(w.length, 1);
  assert.match(w[0], /"outro".*O3.*channel 1/);
  // A cut or a note-off on the row is an answer.
  for (const cut of [{ note: '^^' }, { note: '==' }, { fx: 'SC0' }]) {
    const answered = pattern();
    answered.channels[1][0] = cut;
    assert.deepEqual(adaptiveWarnings(song(good(), { patterns: [pattern(), pattern(), pattern(), answered] })).filter((x) => /first row/.test(x)), [], JSON.stringify(cut));
  }
  // A channel that never sounds outside the section has nothing to cut there.
  const own = { rows: 4, channels: [{ 0: n('C-5') }, { 0: n('E-5') }, { 2: n('G-5') }] };
  const bare = { rows: 4, channels: [{ 0: n('C-5') }, { 0: n('E-5') }, {}] };
  const mine = adaptiveWarnings(song(good(), { patterns: [bare, own, own, bare] })).filter((x) => /first row/.test(x));
  assert.ok(mine.every((x) => !/"main"/.test(x)), JSON.stringify(mine));
  assert.ok(mine.some((x) => /"intro".*channel 2/.test(x)), 'but a section outside it can have the voice ringing');
});

test('the lint reports notes, never warnings or limitations, and admission refuses what validation refuses', () => {
  const quiet = pattern();
  delete quiet.channels[1][0];
  const noted = song(good(), { patterns: [pattern(), pattern(), pattern(), quiet] });
  const report = analyzeSongCore(noted);
  assert.deepEqual(report.errors, []);
  const plain = analyzeSongCore({ ...noted, adaptive: undefined });
  assert.deepEqual(report.warnings, plain.warnings, 'the manifest adds no warning');
  assert.deepEqual(report.limitations, plain.limitations, 'and no limitation');
  assert.equal(report.notes.length, 1);
  assert.match(report.notes[0], /^O3 r0: section "outro".*channel 1/);
  assert.deepEqual(analyzeSongCore(song(good())).notes, []);

  const overlapping = { ...good(), sections: { a: [0, 2], b: [2, 3] }, loop: undefined };
  const r = admitSong(song(overlapping));
  assert.equal(r.ok, false);
  assert.ok(r.errors.some((e) => /overlap/.test(e)), JSON.stringify(r.errors));
  const hostile = admitSong(song(JSON.parse('{"layers":[],"sections":{"a":[0,0]},"__proto__":{"x":1}}')));
  assert.equal(hostile.ok, false);
  assert.ok(hostile.errors.some((e) => /__proto__/.test(e)));
  assert.equal(admitSong(song({ ...good(), huge: 'x'.repeat(17000) })).ok, false);
  assert.equal(admitSong(song(good())).ok, true);
});

function json2it(s) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cozy-adaptive-'));
  try {
    const input = path.join(dir, 'song.json');
    fs.writeFileSync(input, JSON.stringify(s));
    const run = spawnSync(process.execPath, ['tools/json2it.js', input, path.join(dir, 'out', 'song.it')], { cwd: root, encoding: 'utf8' });
    const files = fs.existsSync(path.join(dir, 'out')) ? fs.readdirSync(path.join(dir, 'out')).sort() : [];
    const sidecar = files.includes('song.cozy.json') ? fs.readFileSync(path.join(dir, 'out', 'song.cozy.json'), 'utf8') : null;
    return { run, files, sidecar };
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

test('json2it writes the validated manifest and refuses a bad one without writing anything', () => {
  const ok = json2it(song({ ...good(), once: true }));
  assert.equal(ok.run.status, 0, ok.run.stderr);
  assert.deepEqual(ok.files, ['song.cozy.json', 'song.it']);
  assert.equal(ok.sidecar, JSON.stringify(manifestOf(song({ ...good(), once: true })), null, 1));
  assert.doesNotMatch(ok.run.stderr, /manifest note/, 'a song that answers every voice has no notes');
  const quiet = pattern();
  delete quiet.channels[1][0];
  const noted = json2it(song(good(), { patterns: [pattern(), pattern(), pattern(), quiet] }));
  assert.equal(noted.run.status, 0, noted.run.stderr);
  assert.match(noted.run.stderr, /manifest note: section "outro"/, 'notes go to stderr');

  for (const bad of [{ ...good(), sections: { a: [0, 2], b: [2, 3] } }, { ...good(), loop: 'nope' },
    { ...good(), layers: [{ name: 'x', channels: [9], above: 0 }] }, { ...good(), sections: { a: [0, 9] } }]) {
    const r = json2it(song(bad));
    assert.notEqual(r.run.status, 0, JSON.stringify(bad));
    assert.deepEqual(r.files, [], 'nothing is written for a bad manifest');
  }
  const proto = json2it(song(JSON.parse('{"layers":[],"sections":{"a":[0,0]},"__proto__":{"x":1}}')));
  assert.notEqual(proto.run.status, 0);
  assert.deepEqual(proto.files, []);
});

// merge: the merged manifest is validated like any other, so merge says early which cap it would pass.
const mergeSource = (layers, sections, extra = {}) => ({ title: 's', bpm: 120, ticks: 6, samples: [sine],
  patterns: [{ rows: 4, channels: [{ 0: n('C-5') }] }], order: Array.from({ length: Math.max(1, sections) }, () => 0),
  adaptive: { layers: Array.from({ length: layers }, (_, i) => ({ name: `l${i}`, channels: [0], above: 0 })),
    sections: Object.fromEntries(Array.from({ length: sections }, (_, i) => [`s${i}`, [i, i]])) }, ...extra });
const quiet = { onWarning: () => {} };

test('merge: two songs that fit the caps together merge, exactly at the boundary', () => {
  // 16 + 15 sections and a one-order bridge make 32; 8 + 8 layers make 16.
  const bridge = () => ({ patterns: [{ rows: 4, channels: [{}, {}, {}, {}, {}] }] });
  const m = mergeSongs(mergeSource(8, 16), mergeSource(8, 15), { ...quiet, bridge });
  assert.equal(Object.keys(m.adaptive.sections).length, 32);
  assert.equal(m.adaptive.layers.length, 16);
  assert.deepEqual(validateAdaptive(m), []);
  // A prefixed name of exactly 64 characters fits.
  const long = mergeSource(1, 1);
  long.adaptive.layers[0].name = 'x'.repeat(62);
  assert.equal(mergeSongs(long, mergeSource(1, 1), { ...quiet, nameA: 'a' }).adaptive.layers[0].name.length, 64);
  // Layer-level game keys go through the merge.
  const modded = mergeSource(1, 1);
  modded.adaptive.layers[0].mod = [2];
  assert.deepEqual(mergeSongs(modded, mergeSource(0, 1), quiet).adaptive.layers[0].mod, [2]);
});

test('merge: one over a cap fails early, naming the cap and the counts', () => {
  const bridge = () => ({ patterns: [{ rows: 4, channels: [{}, {}, {}, {}, {}] }] });
  assert.throws(() => mergeSongs(mergeSource(8, 16), mergeSource(8, 16), { ...quiet, bridge }), /merge would have 33 sections \(A 16, bridge 1, B 16\).*at most 32/);
  assert.throws(() => mergeSongs(mergeSource(9, 2), mergeSource(8, 2), quiet), /merge would have 17 layers \(A 9, B 8\).*at most 16/);
  const long = mergeSource(1, 1);
  long.adaptive.layers[0].name = 'x'.repeat(63);
  assert.throws(() => mergeSongs(long, mergeSource(1, 1), { ...quiet, nameA: 'a' }), /merged layer name "a:x+" is 65 characters.*at most 64/);
});
