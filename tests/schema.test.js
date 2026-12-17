// The published JSON Schemas (schema/*.schema.json) against the code:
//  - they are what tools/schema.js generates from the code now (adding a wave, a preset or a synth
//    parameter without regenerating fails here);
//  - every song, fixture and synthetic test shape validates, and every demo manifest;
//  - the schema is never stricter than validateSong: over a corpus of malformed songs, whatever the
//    schema rejects the validator rejects too; what the validator alone rejects is accounted for,
//    rule by rule, by VALIDATOR_ONLY, the list docs/schema.md publishes;
//  - the evaluator these checks run on (tests/json-schema-lite.js) is tested directly first.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { validate, valid, jsonEqual, checkSubset } from './json-schema-lite.js';
import { validateSong, isNote } from '../tools/validate-song.js';
import { validateAdaptive, manifestOf } from '../tools/hosted/adaptive.js';
import { PRESETS } from '../tools/synth-presets.js';
import { WAVES_ALL } from '../tools/synth.js';
import { AUDITION_MODULES, auditionModule } from '../tools/sound-library.js';
import { songSchema, manifestSchema, deriveSynth, staleSchemas, schemaTexts, SCHEMA_FILES, SONG_SCHEMA_ID, MANIFEST_SCHEMA_ID } from '../tools/schema.js';
import { sidSfxSong } from './fixtures/sid-sfx.js';

const ROOT = fileURLToPath(new URL('../', import.meta.url));
const read = (rel) => JSON.parse(fs.readFileSync(path.join(ROOT, rel), 'utf8'));
const SONG = read(SCHEMA_FILES.song);
const MANIFEST = read(SCHEMA_FILES.manifest);
const json = (v) => JSON.parse(JSON.stringify(v));
// The validator as every tool calls it: SID instruments allowed in a song with the `sid` object
// (lint, hosted admission, the browser compiler, json2midi; json2sid also refuses a song without it).
const sidMode = (song) => ({ sid: song !== null && typeof song === 'object' && song.sid !== undefined });
const errorsOf = (song) => validateSong(song, sidMode(song));
const rejects = (song) => errorsOf(song).length > 0;
const def = (name, root = SONG) => ({ $defs: root.$defs, $ref: `#/$defs/${name}` });

// ---------------------------------------------------------------- the evaluator

test('json-schema-lite: types, numbers, strings', () => {
  assert.ok(valid({ type: 'integer' }, 3));
  assert.ok(!valid({ type: 'integer' }, 3.5));
  assert.ok(valid({ type: 'number' }, 3.5));
  assert.ok(!valid({ type: 'number' }, '3'));
  assert.ok(!valid({ type: 'object' }, []));
  assert.ok(!valid({ type: 'object' }, null));
  assert.ok(valid({ type: ['string', 'null'] }, null));
  assert.ok(!valid({ type: 'array' }, {}));
  assert.ok(valid({ minimum: 2, maximum: 4 }, 'not a number: numeric keywords ignore it'));
  assert.ok(!valid({ minimum: 2 }, 1));
  assert.ok(!valid({ exclusiveMinimum: 0 }, 0));
  assert.ok(valid({ exclusiveMinimum: 0 }, 1e-9));
  assert.ok(!valid({ exclusiveMaximum: 1 }, 1));
  assert.ok(valid({ pattern: '^a+$' }, 'aaa'));
  assert.ok(!valid({ pattern: '^a+$' }, 'aab'));
  assert.ok(!valid({ pattern: '^a' }, 'ba'), 'patterns are not anchored for you, but ^ anchors');
  assert.ok(valid({ maxLength: 2 }, '\u{1F600}\u{1F600}'), 'lengths count code points');
  assert.ok(!valid({ maxLength: 1 }, '\u{1F600}\u{1F600}'));
  assert.ok(!valid({ minLength: 1 }, ''));
  assert.ok(!valid(false, 0));
  assert.ok(valid(true, 0));
});

test('json-schema-lite: enum, const and equality are deep and type-exact', () => {
  assert.ok(valid({ enum: [[1, { a: 2 }]] }, [1, { a: 2 }]));
  assert.ok(!valid({ enum: [[1, { a: 2 }]] }, [1, { a: 3 }]));
  assert.ok(!valid({ enum: [1] }, '1'));
  assert.ok(!valid({ const: null }, 0));
  assert.ok(valid({ const: { a: 1, b: 2 } }, { b: 2, a: 1 }));
  assert.ok(!jsonEqual({ a: 1 }, { a: 1, b: undefined }));
  assert.ok(!valid({ uniqueItems: true }, [{ a: 1 }, { a: 1 }]));
  assert.ok(valid({ uniqueItems: true }, [{ a: 1 }, { a: 2 }]));
});

test('json-schema-lite: arrays', () => {
  const s = { prefixItems: [{ const: 0 }], items: { type: 'integer', minimum: 1 }, minItems: 2, maxItems: 3 };
  assert.ok(valid(s, [0, 5]));
  assert.ok(!valid(s, [1, 5]), 'prefixItems');
  assert.ok(!valid(s, [0, 0]), 'items after the prefix');
  assert.ok(!valid(s, [0]), 'minItems');
  assert.ok(!valid(s, [0, 1, 2, 3]), 'maxItems');
  assert.ok(valid({ prefixItems: [{ const: 1 }] }, []), 'a short array is not refused by prefixItems');
});

test('json-schema-lite: objects', () => {
  const s = { properties: { a: { type: 'integer' } }, patternProperties: { '^x': { type: 'string' } }, additionalProperties: false, required: ['a'] };
  assert.ok(valid(s, { a: 1, x1: 's' }));
  assert.ok(!valid(s, { a: 1, x1: 2 }), 'patternProperties');
  assert.ok(!valid(s, { a: 1, b: 2 }), 'additionalProperties');
  assert.ok(!valid(s, { x1: 's' }), 'required');
  assert.ok(valid({ properties: { a: { type: 'integer' } } }, { a: 1, b: 'free' }));
  // An own __proto__ or constructor key (JSON.parse makes them) is a property like any other,
  // never a lookup into Object.prototype.
  const proto = JSON.parse('{"__proto__": 1, "constructor": 2}');
  assert.ok(!valid({ properties: {}, additionalProperties: false }, proto));
  assert.ok(!valid({ propertyNames: { not: { enum: ['__proto__'] } } }, proto));
  assert.ok(valid({ propertyNames: { not: { enum: ['__proto__'] } } }, { a: 1 }));
  assert.ok(!valid({ minProperties: 1 }, {}));
  assert.ok(!valid({ maxProperties: 1 }, { a: 1, b: 2 }));
  assert.ok(valid({ required: ['a'] }, 'required applies to objects only'));
});

test('json-schema-lite: combinators, conditionals and $ref', () => {
  const one = { oneOf: [{ required: ['a'] }, { required: ['b'] }] };
  assert.ok(valid(one, { a: 1 }));
  assert.ok(!valid(one, { a: 1, b: 1 }), 'oneOf: two match');
  assert.ok(!valid(one, {}), 'oneOf: none match');
  assert.ok(valid({ anyOf: [{ type: 'string' }, { type: 'null' }] }, null));
  assert.ok(!valid({ anyOf: [{ type: 'string' }, { type: 'null' }] }, 1));
  assert.ok(!valid({ allOf: [{ minimum: 1 }, { maximum: 0 }] }, 0));
  assert.ok(!valid({ not: { type: 'string' } }, 's'));
  const cond = { if: { required: ['a'] }, then: { required: ['b'] }, else: { required: ['c'] } };
  assert.ok(valid(cond, { a: 1, b: 1 }));
  assert.ok(!valid(cond, { a: 1 }));
  assert.ok(valid(cond, { c: 1 }));
  assert.ok(!valid(cond, {}));
  const tree = { $defs: { node: { type: 'object', properties: { kids: { type: 'array', items: { $ref: '#/$defs/node' } } }, additionalProperties: false } }, $ref: '#/$defs/node' };
  assert.ok(valid(tree, { kids: [{ kids: [] }, {}] }));
  assert.ok(!valid(tree, { kids: [{ kids: [{ x: 1 }] }] }), 'a failure deep in a recursive $ref');
});

test('json-schema-lite: refuses keywords outside the subset and dangling references', () => {
  assert.throws(() => validate({ contains: {} }, []), /contains is outside the subset/);
  assert.throws(() => validate({ properties: { a: { format: 'uri' } } }, {}), /format is outside the subset/);
  assert.throws(() => validate({ $ref: '#/$defs/missing' }, 1), /missing \$ref/);
  assert.throws(() => validate({ $ref: 'other.json' }, 1), /unsupported or missing \$ref/);
  checkSubset(SONG);
  checkSubset(MANIFEST);
});

test('json-schema-lite: errors name the path and the keyword', () => {
  const e = validate(SONG, { samples: [{ synth: { wave: 'sine' } }], patterns: [{ rows: 4, channels: [{ 2: { note: 'H-5' } }] }], order: [0] });
  assert.deepEqual(e.map((x) => [x.path, x.keyword]), [['/patterns/0/channels/0', 'anyOf']]);
  const e2 = validate(def('event'), { note: 'H-5' });
  assert.deepEqual(e2.map((x) => [x.path, x.keyword]), [['/note', 'pattern']]);
});

// ---------------------------------------------------------------- generated, not hand-edited

test('the checked-in schemas are what tools/schema.js makes from the code', () => {
  assert.deepEqual(staleSchemas(), []);
  assert.equal(SONG.$id, SONG_SCHEMA_ID);
  assert.equal(MANIFEST.$id, MANIFEST_SCHEMA_ID);
  for (const s of [SONG, MANIFEST]) {
    assert.equal(s.$schema, 'https://json-schema.org/draft/2020-12/schema');
    assert.match(s.$comment, /Keywords used \(the subset tests\/json-schema-lite\.js evaluates\)/);
  }
  const r = spawnSync(process.execPath, [path.join(ROOT, 'tools/schema.js'), '--check'], { cwd: ROOT, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  const bad = spawnSync(process.execPath, [path.join(ROOT, 'tools/schema.js'), '--bogus'], { cwd: ROOT, encoding: 'utf8' });
  assert.notEqual(bad.status, 0);
  assert.match(bad.stderr, /Unknown option '--bogus'/);
  const extra = spawnSync(process.execPath, [path.join(ROOT, 'tools/schema.js'), 'out.json'], { cwd: ROOT, encoding: 'utf8' });
  assert.notEqual(extra.status, 0);
});

test('a stale schema file is reported', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cozy-schema-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  for (const [file, text] of Object.entries(schemaTexts())) {
    fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
    fs.writeFileSync(path.join(dir, file), text);
  }
  assert.deepEqual(staleSchemas(dir), []);
  fs.writeFileSync(path.join(dir, SCHEMA_FILES.manifest), fs.readFileSync(path.join(dir, SCHEMA_FILES.manifest), 'utf8').replace('16', '17'));
  assert.deepEqual(staleSchemas(dir), [SCHEMA_FILES.manifest]);
  fs.rmSync(path.join(dir, SCHEMA_FILES.song));
  assert.deepEqual(staleSchemas(dir), [SCHEMA_FILES.song, SCHEMA_FILES.manifest]);
});

test('a new preset, wave or synth parameter changes the generated schema', () => {
  const before = JSON.stringify(songSchema());
  PRESETS['zz.schema-probe'] = { synth: { wave: 'membrane', seconds: 0.1 }, role: 'percussion', range: ['C-5', 'C-5'], about: '', play: '' };
  try {
    const after = songSchema();
    assert.notEqual(JSON.stringify(after), before);
    assert.ok(after.$defs.synth.properties.preset.enum.includes('zz.schema-probe'));
  } finally { delete PRESETS['zz.schema-probe']; }
  assert.equal(JSON.stringify(songSchema()), before);
  WAVES_ALL.push('zzprobe');
  try { assert.ok(songSchema().$defs.synth.properties.wave.enum.includes('zzprobe')); } finally { WAVES_ALL.pop(); }
});

test('the derived synth tables agree with the presets and the wave list', () => {
  const d = deriveSynth();
  assert.deepEqual(d.legacy, ['sine', 'square', 'triangle', 'saw', 'noise', 'kick', 'pluck']);
  assert.deepEqual([...d.legacy, ...Object.keys(d.voices)], WAVES_ALL);
  assert.equal(d.presets.length, Object.keys(PRESETS).length);
  assert.equal(SONG.$defs.synth.properties.preset.enum.length, Object.keys(PRESETS).length);
  // Every key a preset sets is a parameter of its wave, inside the derived range.
  for (const [name, p] of Object.entries(PRESETS)) {
    const v = d.voices[p.synth.wave];
    for (const [k, x] of Object.entries(p.synth)) {
      if (k === 'wave') continue;
      assert.ok(Object.hasOwn(v.params, k) || Object.hasOwn(v.lists, k), `${name}: ${k}`);
      if (Object.hasOwn(v.params, k)) assert.ok(x >= v.params[k].min && x <= v.params[k].max, `${name}: ${k} = ${x}`);
    }
  }
  assert.equal(d.voices.membrane.params.seed.integer, true);
  assert.equal(d.voices.membrane.params.decay.integer, false);
  assert.deepEqual(d.voices.ensemble.lists.formant.choices.slice(0, 3), ['a', 'o', 'u']);
  assert.equal(d.voices.additive.lists.harmonics.required, true);
});

// ---------------------------------------------------------------- the songs validate

// The three synthetic shapes the hosted fuzz builds on (tests/hosted-malformed.test.js), and one
// that reaches the sound library's voices, list parameters and the free-form keys.
const itSong = () => ({
  title: 'fuzz', bpm: 125, ticks: 6, mixvol: 48, message: 'm',
  channelnames: { 0: 'lead', 1: 'bass' }, channelpan: [16, 48], channelvol: [64, 64],
  samples: [
    { name: 'tone', synth: { wave: 'square', pulse: 0.25, volume: 40 }, volume: 48,
      instrument: { volenv: { points: [[0, 64], [8, 0]], sustain: [0, 0] }, nna: 'cut', fadeout: 32 } },
    { name: 'kick', synth: { wave: 'kick', seconds: 0.2 } },
  ],
  patterns: [
    { rows: 8, channels: [{ 0: { note: 'C-5', instrument: 0, vol: 'v48', fx: 'A06' }, 4: { note: '^^' } }, { 0: { note: 'C-4', instrument: 1 } }] },
    { rows: 8, channels: [{ 0: { note: 'E-5', instrument: 0 }, 4: { note: '==' } }, {}] },
  ],
  order: [0, 1],
  adaptive: { layers: [{ name: 'lead', channels: [0], above: 0.5 }], sections: { intro: [0, 0], main: [1, 1] }, loop: 'main' },
});
const sidSong = () => ({
  title: 'fuzz sid', bpm: 125, ticks: 6,
  samples: [
    { name: 'lead', sid: { adsr: [0, 9, 8, 4], wave: [['pulse', 0], ['saw', 'C-5']], loop: 0, transpose: 0,
      pulse: { width: 2048, speed: 8, min: 1024, max: 3072 }, filter: { mode: 'low', cutoff: 800, resonance: 4 } } },
  ],
  patterns: [{ rows: 8, channels: [{ 0: { note: 'C-4', instrument: 0 }, 4: { note: '==' } }] }],
  order: [0],
  sid: { model: '8580', speed: 6, volume: 15, loop: 0, hardRestart: 2, hardRestartAdsr: [0x0f, 0x00],
    sections: { a: 0 }, sfx: [{ name: 'zap', instrument: 0, note: 'C-6', frames: 3, tail: 2 }] },
});
const pcmSong = () => ({
  title: 'fuzz pcm', bpm: 125, ticks: 6,
  samples: [
    { name: 'raw', channels: [[0, 0.5, -0.5, 0.25, 0, -0.25, 0.1, 0]], samplerate: 8000, volume: 40, c5speed: 8363, detune: 5,
      loop: { start: 1, end: 6 }, susloop: { start: 0, end: 4 },
      instrument: { panenv: { points: [[0, 0], [4, 16]], loop: [0, 1], sustain: [1, 1] }, pitchenv: { points: [[0, 0], [2, 4]], filter: false }, dct: 'note', dca: 'off' } },
    { name: 'wav', file: 'samples/x.wav', loop: 'cycle', susloop: { start: 0, end: 10 } },
    { name: 'stored', asset: 'take', loop: { start: 0 }, detune: -3 },
  ],
  patterns: [{ rows: 4, channels: [{ 0: { note: 'C-5', instrument: 0 } }, { 0: { note: 'C-5', instrument: 1 }, 2: { note: 'C-5', instrument: 2 } }] }],
  order: [0],
});
const voiceSong = () => ({
  $schema: SONG_SCHEMA_ID,
  title: 'voices', bpm: 120, ticks: 6, mixvol: 64,
  channelnames: ['a', null, 'c'], channelpan: [0, null, 64], channelvol: [64, 32, null],
  samples: [
    { name: 'kick', synth: { preset: 'kick.punch', seed: 9, decay: null, volume: 50 } },
    { name: 'ens', synth: { wave: 'ensemble', cycle: 64, periods: 120, voices: [[0, 1], [-1, 0.8, 7]], formant: 'a', attack: 0.01, accent: 1 } },
    { name: 'modal', synth: { wave: 'modal', partials: [[1, 1, 3], [2.7, 0.5, 6]], octave: -1 } },
    { name: 'add', synth: { wave: 'additive', harmonics: [1, 0.5, 0, 0.25], cycle: 64 } },
    { name: 'chip', synth: { wave: 'chip', shape: 'pulse', duty: 0.25 } },
    { name: 'swell', synth: { wave: 'swell', shape: 'fall' } },
    { name: 'pluck', synth: { wave: 'filterpluck', source: 'square' }, role: 'keys' },
    { name: 'noise', synth: { wave: 'noise', seed: 5, seconds: 0.1, decay: 30, samplerate: 22050 } },
    { name: 'cyc', synth: { wave: 'saw', cycle: 64 } },
  ],
  patterns: [{ rows: 16, name: 'p', channels: [
    [{ note: 'C-5', instrument: 0 }, {}, { note: '==' }],
    { 0: { note: 'C-4', instrument: 1, vol: 'p32' }, 15: { fx: 'SB2' } },
    { 0: { note: 'G-5', instrument: 2, vol: 'a5' }, 4: { note: '^^', fx: 'C00' } },
  ] }],
  order: [0, 0],
  adaptive: { layers: [{ name: 'lead', channels: [1, 2], above: 0.25, gain: { db: -3, list: [1, 'x', null] } }],
    sections: { intro: [0, 0], r1: [1, 1] }, loop: 'r1', game: { cue: 'boss', tags: ['a'] } },
});
const BASES = [['itSong', itSong], ['sidSong', sidSong], ['pcmSong', pcmSong], ['voiceSong', voiceSong]];

const songFiles = () => [
  ...fs.readdirSync(path.join(ROOT, 'songs')).filter((f) => f.endsWith('.json')).map((f) => `songs/${f}`),
  ...fs.readdirSync(path.join(ROOT, 'tests/fixtures')).filter((f) => f.endsWith('.json')).map((f) => `tests/fixtures/${f}`),
];

test('every song in songs/ and tests/fixtures/, and the synthetic shapes, validate against the song schema', () => {
  const files = songFiles();
  assert.ok(files.length >= 6, `${files.length} songs`);
  const songs = [...files.map((f) => [f, read(f)]), ...BASES.map(([n, make]) => [n, make()]), ['sidSfxSong', sidSfxSong()],
    ...AUDITION_MODULES.map((m) => [`audition ${m.song}`, auditionModule(m.song)])];
  for (const [name, song] of songs) {
    assert.deepEqual(errorsOf(song), [], `${name}: validateSong`);
    assert.deepEqual(validate(SONG, json(song)), [], name);
  }
});

test('every preset, alone and as the wave spec it stands for, validates', () => {
  for (const [name, p] of Object.entries(PRESETS)) {
    for (const synth of [{ preset: name }, { ...p.synth }]) {
      const song = { samples: [{ synth }], patterns: [{ rows: 1, channels: [{}] }], order: [0] };
      assert.deepEqual(errorsOf(song), [], name);
      assert.deepEqual(validate(SONG, json(song)), [], `${name}: ${JSON.stringify(synth).slice(0, 80)}`);
    }
  }
});

test('every manifest in demos/, and the manifest of every adaptive song, validates against the manifest schema', () => {
  const demos = fs.readdirSync(path.join(ROOT, 'demos')).filter((f) => f.endsWith('.cozy.json'));
  assert.ok(demos.length >= 4);
  for (const f of demos) assert.deepEqual(validate(MANIFEST, read(`demos/${f}`)), [], f);
  let n = 0;
  for (const song of [...songFiles().map(read), itSong(), voiceSong(), { ...itSong(), adaptive: { sections: {} } }]) {
    const m = manifestOf(song);
    if (m === null) continue;
    n++;
    assert.deepEqual(validate(MANIFEST, json(m)), [], song.title);
  }
  assert.ok(n >= 5);
  // And it refuses what is not a manifest.
  for (const bad of [{}, { layers: [], sections: {} }, { layers: [], sections: { '0': [0, 0] } }, { layers: [{ name: 'x', channels: [0] }], sections: { a: [0, 0] } },
    { layers: [], sections: { a: [0, 0] }, loop: 3 }, JSON.parse('{"layers": [], "sections": {"a": [0, 0]}, "x": {"__proto__": 1}}')]) {
    assert.ok(!valid(MANIFEST, bad), JSON.stringify(bad));
  }
});

// ---------------------------------------------------------------- string patterns, exhaustively

// A one-pattern song with this event (or this channel map), checked by the validator.
const eventSong = (ev, rows = 4) => ({ samples: [{ synth: { wave: 'sine' } }], patterns: [{ rows, channels: [{ 0: ev }] }], order: [0] });
function* strings(alphabet, maxLength) {
  yield '';
  let level = [''];
  for (let n = 1; n <= maxLength; n++) {
    const next = [];
    for (const s of level) for (const c of alphabet) { next.push(s + c); yield s + c; }
    level = next;
  }
}
function agreeOn(name, cases, bySchema, byValidator) {
  const differ = [];
  let n = 0;
  for (const c of cases) {
    n++;
    if (bySchema(c) !== byValidator(c)) differ.push(JSON.stringify(c));
    if (differ.length > 10) break;
  }
  assert.deepEqual(differ, [], `${name}: schema and validator differ`);
  return n;
}

test('note, volume column and effect patterns accept exactly what the validator does', () => {
  const event = def('event');
  agreeOn('note', strings(['A', 'B', 'C', 'E', 'H', 'c', '-', '#', '=', '^', '0', '9', ' '], 3),
    (s) => valid(event, { note: s }), (s) => isNote(s) || s === '==' || s === '^^');
  agreeOn('note via validateSong', ['C-5', 'C#5', 'E#5', 'B#3', 'G#9', 'C-10', 'c-5', '==', '^^', '=', '', 'C5'],
    (s) => valid(event, { note: s }), (s) => !rejects(eventSong({ note: s })));
  const vol = (s) => !rejects(eventSong({ vol: s }));
  agreeOn('vol', strings(['v', 'p', 'a', 'h', 'i', 'V', '0', '4', '6', '9', '-'], 4), (s) => valid(event, { vol: s }), vol);
  agreeOn('fx', strings(['A', 'S', 'Z', 'a', 'G', '0', 'F', 'f', 'g', '9'], 4), (s) => valid(event, { fx: s }), (s) => !rejects(eventSong({ fx: s })));
});

test('row keys and channel name keys accept exactly what the validator does', () => {
  const keys = ['', '-0', '-1', '00', '01', '1.0', '1e3', ' 1', '0x1', ...Array.from({ length: 1100 }, (_, i) => String(i))];
  agreeOn('row key', keys, (k) => valid(SONG, { samples: [{ synth: {} }], patterns: [{ rows: 1024, channels: [{ [k]: {} }] }], order: [0] }),
    (k) => !rejects({ samples: [{ synth: {} }], patterns: [{ rows: 1024, channels: [{ [k]: {} }] }], order: [0] }));
  const base = (names) => ({ samples: [{ synth: {} }], patterns: [{ rows: 1, channels: [{}] }], order: [0], channelnames: names });
  agreeOn('channelnames key', keys.slice(0, 80), (k) => valid(SONG, base({ [k]: 'x' })), (k) => !rejects(base({ [k]: 'x' })));
});

test('section names and SID waveform and filter names accept exactly what the validator does', () => {
  const song = (name) => ({ ...itSong(), adaptive: { sections: { [name]: [0, 0] } } });
  const names = ['a', 'r0', '0', '00', '01', '-1', '1.5', '9', '10', '999999999', '1000000000', '4294967294', '4294967295', '4294967296',
    '3999999999', '4294967289', '4294967290', 'x'.repeat(64), 'x'.repeat(65), '__proto__', 'constructor', 'prototype', 'toString', ''];
  agreeOn('section name', names, (n) => valid(SONG, song(n)), (n) => !rejects(song(n)));
  const sid = (wave, mode) => { const s = sidSong(); s.samples[0].sid.wave = [wave]; s.samples[0].sid.filter.mode = mode; return s; };
  const parts = ['noise', 'pulse', 'saw', 'tri', 'test', 'ring', 'sync', 'sine', '', 'PULSE'];
  const waves = [...parts, ...parts.flatMap((a) => parts.map((b) => `${a}+${b}`)), 'saw+', '+saw', 0, 1, 65, 254, 255, -1, 1.5];
  agreeOn('sid waveform', waves, (w) => valid(SONG, sid(w, 'low')), (w) => !rejects(sid(w, 'low')));
  const fparts = ['low', 'band', 'high', 'notch', ''];
  agreeOn('sid filter mode', [...fparts, ...fparts.flatMap((a) => fparts.map((b) => `${a}+${b}`)), 1],
    (m) => valid(SONG, sid('saw', m)), (m) => !rejects(sid('saw', m)));
});

// ---------------------------------------------------------------- the validator's error cases

// What only the validator checks: cross-references and sums a JSON Schema cannot express. Each
// rule matches the validator's messages; docs/schema.md lists every rule by its text.
const VALIDATOR_ONLY = [
  { rule: 'an `order` entry must name an existing pattern', re: /^order\[\d+\]: invalid pattern index$/ },
  { rule: 'an event\'s `instrument` must name an existing sample', re: /row \S+: invalid sample index$/ },
  { rule: 'a row number must be below its pattern\'s `rows`', re: /row \S+: row outside pattern$/ },
  { rule: 'a pattern must pack into 65535 bytes', re: /packed pattern exceeds the 65535-byte IT limit/ },
  { rule: 'a loop or sustain loop must end after it starts', re: /: invalid (loop|susloop)$/ },
  { rule: 'raw PCM channels must be equal in length, and loops must lie inside them', re: /channels must contain equal|(loop|susloop) exceeds sample length/ },
  { rule: 'envelope ticks must rise', re: /\.points\[\d+\]: ticks must rise$/ },
  { rule: 'an envelope\'s `loop` and `sustain` must be point indexes inside its points, first <= last', re: /\.(loop|sustain): expected \[first, last\] point indexes/ },
  { rule: 'a synth\'s parameters must work together (for example `additive`: cycle at least twice the harmonic count plus two; `ensemble`: voice offsets under periods/4, cutoffHigh needs cutoff, accent and breath need attack; `chip`: duty leaves a flat top at this cycle; `noiseloop`: size a power of two; `modal`, `fm`, `filterpluck`, `ensemble`: something audible below 0.45 x samplerate)',
    re: /synth: give either harmonics or source|synth\.cycle must be at least twice|synth\.voices must be 1\.\.8|synth\.cutoffHigh needs a cutoff|synth\.accent and synth\.breath|synth\.duty leaves no flat|synth\.size must be a power of two|synth\.partials must be 1\.\.32|exceed 0\.45 x samplerate|synth\.octave puts the root|no ensemble harmonic/ },
  { rule: 'a SID instrument\'s `loop` must be a step of its wavetable', re: /sid\.loop must be a step index$/ },
  { rule: 'a SID song\'s `loop` and `sections` must be positions in `order`, and each sound effect\'s `instrument` an existing sample', re: /^sid: (loop must be an order index|sections must map names to order indices|sfx\[\d+\] needs)/ },
  { rule: 'layer names must be unique', re: /\.name: duplicate layer name/ },
  { rule: 'a layer\'s channels must exist in the song', re: /\.channels: (channel \S+ is not an integer inside the song|\d+ channels listed, the song has)/ },
  { rule: 'section ranges must lie inside `order`, first <= last, without overlapping', re: /^adaptive\.sections(\.[^:]+: expected \[first, last\] integers inside the order list|\.[^:]+: first order \d+ is after|: ".*" \[\d+, \d+\] overlaps)/ },
  { rule: '`loop` must name one of the sections', re: /^adaptive\.loop: .* is not a section$/ },
  { rule: 'the game\'s own keys must serialize to 16384 bytes or less together, nested at most 16 levels', re: /^adaptive: extra keys on the manifest and its layers are \d+ bytes|nested deeper than 16 levels/ },
  { rule: 'names are limited in UTF-16 code units, the schema counts characters (code points)', re: /expected a string of 1\.\.64 characters|is \d+ characters \(expected 1\.\.64 characters\)|expected at most 8000 characters/ },
];
const NEUTRAL = /^\d+ more errors not listed$/;
const ruleOf = (message) => VALIDATOR_ONLY.find((r) => r.re.test(message));

// One validator check each: `schema` says whether the schema must catch it too.
const set = (obj, p, value) => { let o = obj; for (const k of p.slice(0, -1)) o = o[k]; o[p.at(-1)] = value; return obj; };
const drop = (obj, p) => { let o = obj; for (const k of p.slice(0, -1)) o = o[k]; delete o[p.at(-1)]; return obj; };
const CASES = [
  ['song not an object', () => [], true],
  ['bpm below 32', () => set(itSong(), ['bpm'], 31), true],
  ['bpm not an integer', () => set(itSong(), ['bpm'], 120.5), true],
  ['ticks 0', () => set(itSong(), ['ticks'], 0), true],
  ['mixvol 129', () => set(itSong(), ['mixvol'], 129), true],
  ['title not a string', () => set(itSong(), ['title'], 3), true],
  ['message over 8000', () => set(itSong(), ['message'], 'x'.repeat(8001)), true],
  ['channelnames empty', () => set(itSong(), ['channelnames'], {}), true],
  ['channelnames channel 64', () => set(itSong(), ['channelnames'], { 64: 'x' }), true],
  ['channelnames value a number', () => set(itSong(), ['channelnames'], { 0: 1 }), true],
  ['channelpan 65', () => set(itSong(), ['channelpan'], [65]), true],
  ['channelvol empty', () => set(itSong(), ['channelvol'], []), true],
  ['channelpan 65 entries', () => set(itSong(), ['channelpan'], Array(65).fill(0)), true],
  ['samples missing', () => drop(itSong(), ['samples']), true],
  ['no samples', () => set(itSong(), ['samples'], []), true],
  ['256 samples', () => set(itSong(), ['samples'], Array(256).fill({ synth: {} })), true],
  ['255 patterns', () => set(itSong(), ['patterns'], Array(255).fill({ rows: 1, channels: [{}] })), true],
  ['order empty', () => set(itSong(), ['order'], []), true],
  ['order entry not an integer', () => set(itSong(), ['order', 0], 'x'), true],
  ['order entry beyond the patterns', () => set(itSong(), ['order', 0], 2), false],
  ['sample not an object', () => set(itSong(), ['samples', 1], 'kick'), true],
  ['sample with two sources', () => set(itSong(), ['samples', 1, 'file'], 'a.wav'), true],
  ['sample with no source', () => set(itSong(), ['samples', 1], { name: 'x' }), true],
  ['file empty', () => set(pcmSong(), ['samples', 1, 'file'], ''), true],
  ['asset empty', () => set(pcmSong(), ['samples', 2, 'asset'], ''), true],
  ['sample name a number', () => set(itSong(), ['samples', 0, 'name'], 1), true],
  ['synth not an object', () => set(itSong(), ['samples', 0, 'synth'], 'square'), true],
  ['unknown wave', () => set(itSong(), ['samples', 0, 'synth', 'wave'], 'organ'), true],
  ['unknown preset', () => set(itSong(), ['samples', 0, 'synth'], { preset: 'kick.huge' }), true],
  ['preset and wave', () => set(itSong(), ['samples', 0, 'synth'], { preset: 'kick.punch', wave: 'membrane' }), true],
  ['preset override not its parameter', () => set(itSong(), ['samples', 0, 'synth'], { preset: 'kick.punch', tone: 200 }), true],
  ['preset override out of range', () => set(itSong(), ['samples', 0, 'synth'], { preset: 'kick.punch', drive: 9 }), true],
  ['voice parameter unknown', () => set(itSong(), ['samples', 0, 'synth'], { wave: 'hat', pulse: 0.5 }), true],
  ['voice parameter out of range', () => set(itSong(), ['samples', 0, 'synth'], { wave: 'hat', tune: 5 }), true],
  ['voice parameter not an integer', () => set(itSong(), ['samples', 0, 'synth'], { wave: 'clap', bursts: 2.5 }), true],
  ['additive without harmonics', () => set(itSong(), ['samples', 0, 'synth'], { wave: 'additive' }), true],
  ['additive harmonics all zero', () => set(itSong(), ['samples', 0, 'synth'], { wave: 'additive', harmonics: [0, 0] }), true],
  ['additive cycle too short for its harmonics', () => set(itSong(), ['samples', 0, 'synth'], { wave: 'additive', harmonics: Array(8).fill(1), cycle: 16 }), false],
  ['ensemble voice level all zero', () => set(itSong(), ['samples', 0, 'synth'], { wave: 'ensemble', voices: [[0, 0]] }), true],
  ['ensemble voice offset over periods/4', () => set(itSong(), ['samples', 0, 'synth'], { wave: 'ensemble', periods: 8, voices: [[3, 1]] }), false],
  ['ensemble unknown formant', () => set(itSong(), ['samples', 0, 'synth'], { wave: 'ensemble', formant: 'y' }), true],
  ['ensemble harmonics and source', () => set(itSong(), ['samples', 0, 'synth'], { wave: 'ensemble', harmonics: [1], source: 'saw' }), true],
  ['ensemble cutoffHigh without cutoff', () => set(itSong(), ['samples', 0, 'synth'], { wave: 'ensemble', cutoffHigh: 900 }), false],
  ['chip shape unknown', () => set(itSong(), ['samples', 0, 'synth'], { wave: 'chip', shape: 'saw' }), true],
  ['noiseloop size not a power of two', () => set(itSong(), ['samples', 0, 'synth'], { wave: 'noiseloop', size: 5000 }), false],
  ['modal partial ratio 0', () => set(itSong(), ['samples', 0, 'synth'], { wave: 'modal', partials: [[0, 1, 1]] }), true],
  ['legacy seconds 0', () => set(itSong(), ['samples', 1, 'synth', 'seconds'], 0), true],
  ['legacy decay negative', () => set(itSong(), ['samples', 1, 'synth', 'decay'], -1), true],
  ['legacy cycle 3', () => set(itSong(), ['samples', 0, 'synth', 'cycle'], 3), true],
  ['legacy samplerate 0', () => set(itSong(), ['samples', 1, 'synth', 'samplerate'], 0), true],
  ['legacy seed 2^32', () => set(itSong(), ['samples', 1, 'synth', 'seed'], 2 ** 32), true],
  ['synth volume 65', () => set(itSong(), ['samples', 0, 'synth', 'volume'], 65), true],
  ['pulse 1', () => set(itSong(), ['samples', 0, 'synth', 'pulse'], 1), true],
  ['sample volume 65', () => set(itSong(), ['samples', 0, 'volume'], 65), true],
  ['c5speed 0', () => set(pcmSong(), ['samples', 0, 'c5speed'], 0), true],
  ['detune a string', () => set(pcmSong(), ['samples', 0, 'detune'], '5'), true],
  ['loop cycle on raw PCM', () => set(pcmSong(), ['samples', 0, 'loop'], 'cycle'), true],
  ['susloop cycle', () => set(pcmSong(), ['samples', 1, 'susloop'], 'cycle'), true],
  ['loop end before start', () => set(pcmSong(), ['samples', 2, 'loop'], { start: 5, end: 5 }), false],
  ['loop start negative', () => set(pcmSong(), ['samples', 2, 'loop'], { start: -1 }), true],
  ['raw PCM channels of different lengths', () => set(pcmSong(), ['samples', 0, 'channels'], [[0, 1, 0, -1, 0, 1, 0, 0], [0, 1]]), false],
  ['raw PCM loop past the end', () => set(pcmSong(), ['samples', 0, 'loop'], { start: 1, end: 20 }), false],
  ['raw PCM three channels', () => set(pcmSong(), ['samples', 0, 'channels'], [[0], [0], [0]]), true],
  ['raw PCM without samplerate', () => drop(pcmSong(), ['samples', 0, 'samplerate']), true],
  ['instrument unknown key', () => set(itSong(), ['samples', 0, 'instrument', 'vibrato'], 1), true],
  ['envelope one point', () => set(itSong(), ['samples', 0, 'instrument', 'volenv', 'points'], [[0, 64]]), true],
  ['envelope first tick not 0', () => set(itSong(), ['samples', 0, 'instrument', 'volenv', 'points'], [[1, 64], [8, 0]]), true],
  ['envelope value out of range', () => set(itSong(), ['samples', 0, 'instrument', 'volenv', 'points'], [[0, 65], [8, 0]]), true],
  ['envelope ticks falling', () => set(itSong(), ['samples', 0, 'instrument', 'volenv', 'points'], [[0, 64], [8, 0], [4, 0]]), false],
  ['envelope sustain beyond its points', () => set(itSong(), ['samples', 0, 'instrument', 'volenv', 'sustain'], [0, 5]), false],
  ['envelope loop first after last', () => set(itSong(), ['samples', 0, 'instrument', 'volenv', 'loop'], [1, 0]), false],
  ['envelope sustain negative', () => set(itSong(), ['samples', 0, 'instrument', 'volenv', 'sustain'], [-1, 0]), true],
  ['filter on a volume envelope', () => set(itSong(), ['samples', 0, 'instrument', 'volenv', 'filter'], true), true],
  ['nna unknown', () => set(itSong(), ['samples', 0, 'instrument', 'nna'], 'stop'), true],
  ['fadeout 257', () => set(itSong(), ['samples', 0, 'instrument', 'fadeout'], 257), true],
  ['pattern not an object', () => set(itSong(), ['patterns', 0], []), true],
  ['pattern rows 0', () => set(itSong(), ['patterns', 0, 'rows'], 0), true],
  ['pattern rows missing', () => drop(itSong(), ['patterns', 0, 'rows']), true],
  ['pattern with no channels', () => set(itSong(), ['patterns', 0, 'channels'], []), true],
  ['pattern with 65 channels', () => set(itSong(), ['patterns', 0, 'channels'], Array(65).fill({})), true],
  ['channel not a row map', () => set(itSong(), ['patterns', 0, 'channels', 1], 'x'), true],
  ['row key not a number', () => set(itSong(), ['patterns', 0, 'channels', 1], { a: {} }), true],
  ['row beyond the pattern', () => set(itSong(), ['patterns', 0, 'channels', 1], { 8: {} }), false],
  ['event not an object', () => set(itSong(), ['patterns', 0, 'channels', 1, 0], 'C-5'), true],
  ['note invalid', () => set(itSong(), ['patterns', 0, 'channels', 1, 0, 'note'], 'H-5'), true],
  ['instrument negative', () => set(itSong(), ['patterns', 0, 'channels', 1, 0, 'instrument'], -1), true],
  ['instrument beyond the samples', () => set(itSong(), ['patterns', 0, 'channels', 1, 0, 'instrument'], 2), false],
  ['vol invalid', () => set(itSong(), ['patterns', 0, 'channels', 1, 0, 'vol'], 'v65'), true],
  ['fx invalid', () => set(itSong(), ['patterns', 0, 'channels', 1, 0, 'fx'], 'a06'), true],
  ['pattern over 65535 bytes', () => set(itSong(), ['patterns', 0], { rows: 1024, channels: Array.from({ length: 64 }, () =>
    Object.fromEntries(Array.from({ length: 1024 }, (_, r) => [r, { note: 'C-5', instrument: 0, vol: 'v1', fx: 'A01' }]))) }), false],
  ['sid sample with an IT instrument', () => set(sidSong(), ['samples', 0, 'instrument'], { nna: 'cut' }), true],
  ['sid adsr 16', () => set(sidSong(), ['samples', 0, 'sid', 'adsr'], [16, 0, 0, 0]), true],
  ['sid wave empty', () => set(sidSong(), ['samples', 0, 'sid', 'wave'], []), true],
  ['sid wave step note 64', () => set(sidSong(), ['samples', 0, 'sid', 'wave'], [['saw', 64]]), true],
  ['sid loop beyond the wavetable', () => set(sidSong(), ['samples', 0, 'sid', 'loop'], 2), false],
  ['sid pulse without width', () => set(sidSong(), ['samples', 0, 'sid', 'pulse'], { speed: 1 }), true],
  ['sid pulse speed -128', () => set(sidSong(), ['samples', 0, 'sid', 'pulse', 'speed'], -128), true],
  ['sid filter cutoff 2048', () => set(sidSong(), ['samples', 0, 'sid', 'filter', 'cutoff'], 2048), true],
  ['sid transpose 49', () => set(sidSong(), ['samples', 0, 'sid', 'transpose'], 49), true],
  ['sid model 6582', () => set(sidSong(), ['sid', 'model'], '6582'), true],
  ['sid speed 1', () => set(sidSong(), ['sid', 'speed'], 1), true],
  ['sid hardRestartAdsr one byte', () => set(sidSong(), ['sid', 'hardRestartAdsr'], [0]), true],
  ['sid funktempo 1', () => set(sidSong(), ['sid', 'funktempo'], 1), true],
  ['sid loop beyond the order', () => set(sidSong(), ['sid', 'loop'], 1), false],
  ['sid section name not an identifier', () => set(sidSong(), ['sid', 'sections'], { '1a': 0 }), true],
  ['sid section beyond the order', () => set(sidSong(), ['sid', 'sections'], { a: 3 }), false],
  ['sid sfx without frames', () => drop(sidSong(), ['sid', 'sfx', 0, 'frames']), true],
  ['sid sfx instrument beyond the samples', () => set(sidSong(), ['sid', 'sfx', 0, 'instrument'], 1), false],
  ['sid song with a synth sample', () => set(sidSong(), ['samples', 1], { synth: {} }), true],
  ['sid instrument without the sid object', () => drop(sidSong(), ['sid']), true],
  ['sid instrument beside synth samples, no sid object', () => set(itSong(), ['samples', 2], sidSong().samples[0]), true],
  ['buffer in JSON', () => set(itSong(), ['samples', 1], { buffer: {} }), true],
  ['buffer object without getChannelData', () => set(itSong(), ['samples', 1], { buffer: { numberOfChannels: 1, length: 4, sampleRate: 8000 } }), true],
  ['buffer beside a synth', () => set(itSong(), ['samples', 1, 'buffer'], {}), true],
  ['sid song with 4 channels', () => set(sidSong(), ['patterns', 0, 'channels'], [{}, {}, {}, {}]), true],
  ['sid song with 33 samples', () => set(sidSong(), ['samples'], Array(33).fill(sidSong().samples[0])), true],
  ['adaptive not an object', () => set(itSong(), ['adaptive'], []), true],
  ['adaptive without sections', () => drop(itSong(), ['adaptive', 'sections']), true],
  ['17 layers', () => set(itSong(), ['adaptive', 'layers'], Array.from({ length: 17 }, (_, i) => ({ name: `l${i}`, channels: [], above: 0 }))), true],
  ['layer without above', () => drop(itSong(), ['adaptive', 'layers', 0, 'above']), true],
  ['layer above 1.5', () => set(itSong(), ['adaptive', 'layers', 0, 'above'], 1.5), true],
  ['layer name empty', () => set(itSong(), ['adaptive', 'layers', 0, 'name'], ''), true],
  ['layer names duplicate', () => set(itSong(), ['adaptive', 'layers', 1], { name: 'lead', channels: [1], above: 0 }), false],
  ['layer channel listed twice', () => set(itSong(), ['adaptive', 'layers', 0, 'channels'], [0, 0]), true],
  ['layer channel beyond the song', () => set(itSong(), ['adaptive', 'layers', 0, 'channels'], [5]), false],
  ['layer with a banned key', () => set(itSong(), ['adaptive', 'layers', 0], JSON.parse('{"name": "lead", "channels": [0], "above": 0, "constructor": 1}')), true],
  ['33 sections', () => set(itSong(), ['adaptive', 'sections'], Object.fromEntries(Array.from({ length: 33 }, (_, i) => [`s${i}`, [0, 0]]))), true],
  ['section named by an index', () => set(itSong(), ['adaptive', 'sections'], { 0: [0, 0] }), true],
  ['section range not a pair', () => set(itSong(), ['adaptive', 'sections', 'intro'], [0]), true],
  ['section beyond the order', () => set(itSong(), ['adaptive', 'sections', 'intro'], [0, 2]), false],
  ['section first after last', () => set(itSong(), ['adaptive', 'sections', 'main'], [1, 0]), false],
  ['sections overlapping', () => set(itSong(), ['adaptive', 'sections', 'intro'], [0, 1]), false],
  ['loop not a section', () => set(itSong(), ['adaptive', 'loop'], 'outro'), false],
  ['loop not a string', () => set(itSong(), ['adaptive', 'loop'], 1), true],
  ['game key with a banned key inside', () => set(itSong(), ['adaptive', 'x'], JSON.parse('{"a": [{"__proto__": 1}]}')), true],
  ['game keys over 16384 bytes', () => set(itSong(), ['adaptive', 'x'], 'x'.repeat(16384)), false],
  ['game key nested 17 deep', () => set(itSong(), ['adaptive', 'x'], JSON.parse('['.repeat(17) + ']'.repeat(17))), false],
  ['layer name of 33 astral characters', () => set(itSong(), ['adaptive', 'layers', 0, 'name'], '\u{1F600}'.repeat(33)), false],
];

test('the validator\'s error cases: each is refused, and by the schema unless only the validator can check it', () => {
  const wrong = [];
  for (const [name, make, bySchema] of CASES) {
    const song = json(make());
    const errors = errorsOf(song);
    if (!errors.length) { wrong.push(`${name}: the validator accepts it`); continue; }
    if (valid(SONG, song) === bySchema) wrong.push(`${name}: the schema ${bySchema ? 'accepts' : 'refuses'} it`);
    if (!bySchema && !errors.every((e) => ruleOf(e) || NEUTRAL.test(e))) wrong.push(`${name}: not a listed validator-only rule: ${errors.join('; ')}`);
  }
  assert.deepEqual(wrong, []);
  // Every listed rule has a case.
  const covered = new Set(CASES.filter(([, , s]) => !s).flatMap(([, make]) => errorsOf(json(make())).map(ruleOf)));
  assert.deepEqual(VALIDATOR_ONLY.filter((r) => !covered.has(r)).map((r) => r.rule), []);
});

test('docs/schema.md lists every validator-only rule', () => {
  const doc = fs.readFileSync(path.join(ROOT, 'docs/schema.md'), 'utf8');
  assert.deepEqual(VALIDATOR_ONLY.filter((r) => !doc.includes(r.rule)).map((r) => r.rule), []);
});

// ---------------------------------------------------------------- the malformed corpus

// Every path to a value in a song.
function paths(v, at = [], out = []) {
  if (at.length) out.push(at);
  if (v !== null && typeof v === 'object') for (const k of Object.keys(v)) paths(v[k], [...at, k], out);
  return out;
}
const get = (obj, p) => p.reduce((o, k) => o[k], obj);
const BOUNDS = [-129, -128, -127, -65, -64, -63, -49, -48, -37, -36, -33, -32, -1, -0.5, 0, 0.004, 0.005, 0.25, 0.5, 0.95, 0.96, 1, 1.5, 2, 3, 4,
  7, 8, 9, 15, 16, 24, 25, 31, 32, 33, 36, 37, 48, 49, 63, 64, 65, 127, 128, 129, 253, 254, 255, 256, 1023, 1024, 1025, 2047, 2048,
  4095, 4096, 9999, 10000, 65533, 65534, 65535, 96001, 1e6, 1e6 + 1, 9999999, 10000000, 2 ** 32 - 1, 2 ** 32];
const STRINGS = ['', 'x', 'C-5', 'C#5', 'H-5', '==', '^^', 'v64', 'v65', 'p00', 'h9', 'i0', 'A06', 'a06', 'cycle', 'carry', 'keep', '6581',
  'pulse', 'saw+tri', 'pulse+', 'low+band', 'sine', 'membrane', 'kick.punch', 'cut', 'fade', 'r0', '0', '__proto__', 'x'.repeat(65)];
const SHAPES = [null, true, false, [], [0], [0, 0], [1, 0], [0, 64], ['x'], [null], [[0, 0]], {}, { x: 1 }, { start: 0 }, { points: [[0, 0], [1, 0]] }];
const parsed = (text) => () => JSON.parse(text);
const HOSTILE = [parsed('{"__proto__": {"polluted": 1}, "constructor": 0}'), parsed('{"toString": 0, "valueOf": 0}'), () => Array(1000).fill(0),
  () => JSON.parse('['.repeat(40) + ']'.repeat(40)), () => JSON.parse('{"a":'.repeat(40) + '{}' + '}'.repeat(40))];

// The mutants of one base song: each value replaced by boundaries (numbers), other strings and
// other shapes, each key removed, and an unknown or a banned key added to each object.
function* mutants(make) {
  for (const p of paths(make())) {
    const v = get(make(), p);
    const values = [...SHAPES, ...(typeof v === 'number' ? [...BOUNDS, v - 1, v + 1, v + 0.5, -v] : [0, 1, -1, 64, 65, 255, 256]),
      ...(typeof v === 'string' ? STRINGS : ['x', '']), ...HOSTILE.map((h) => h())];
    for (const value of values) yield [`${p.join('.')} = ${JSON.stringify(value)?.slice(0, 40)}`, set(make(), p, value)];
    if (!Array.isArray(get(make(), p.slice(0, -1)))) yield [`${p.join('.')} removed`, drop(make(), p)];
    if (v !== null && typeof v === 'object' && !Array.isArray(v)) {
      yield [`${p.join('.')}.zz added`, set(make(), [...p, 'zz'], 1)];
      yield [`${p.join('.')}.constructor added`, set(make(), [...p, 'constructor'], {})];
    }
    if (Array.isArray(v) && v.length) {
      yield [`${p.join('.')} doubled`, set(make(), p, [...v, ...json(v)])];
      yield [`${p.join('.')} emptied`, set(make(), p, [])];
    }
  }
  for (const value of [null, 0, 'song', [], {}, ...HOSTILE.map((h) => h())]) yield [`whole song = ${JSON.stringify(value).slice(0, 40)}`, value];
}

// Synth specs at every edge the code draws: each voice parameter at its derived limits and just
// past them, as a wave spec and as a preset override; each list parameter in good and bad shapes.
function* synthMutants() {
  const d = deriveSynth();
  const song = (synth) => ({ samples: [{ synth }], patterns: [{ rows: 1, channels: [{}] }], order: [0] });
  const LISTS = [null, [], [0], [1], [0, 0], [1, 0.5], Array(64).fill(1), Array(65).fill(1), [[0, 1]], [[0, 0]], [[0, 1, 7]], [[0, 1, 37]],
    [[0.5, 1]], [[-1, 1], [1, 0.5, -12]], Array(8).fill([0, 1]), Array(9).fill([0, 1]), [[1, 1, 1]], [[0, 1, 1]], [[1, 0, 1]], [[1, 1]],
    Array(32).fill([1, 1, 1]), Array(33).fill([1, 1, 1]), 'saw', 'square', 'a', 'violin', 'pulse', 'rise', 'fall', 'x', 1, {}];
  for (const [wave, { params, lists }] of Object.entries(d.voices)) {
    const preset = Object.keys(PRESETS).find((n) => PRESETS[n].synth.wave === wave);
    const base = { ...PRESETS[preset].synth };
    for (const [k, { min, max, integer }] of Object.entries(params)) {
      const eps = Math.max(1e-9, (max - min) * 1e-6);
      for (const v of [min, max, min - eps, max + eps, integer ? min + 0.5 : (min + max) / 2, null, '1', true]) {
        yield [`${wave}.${k} = ${v}`, song({ ...base, [k]: v })];
        yield [`${preset} + ${k} = ${v}`, song({ preset, [k]: v })];
      }
    }
    for (const k of Object.keys(lists)) for (const v of LISTS) {
      yield [`${wave}.${k} = ${JSON.stringify(v).slice(0, 30)}`, song({ ...base, [k]: v })];
      yield [`${preset} + ${k} = ${JSON.stringify(v).slice(0, 30)}`, song({ preset, [k]: v })];
    }
    yield [`${wave} without lists`, song(Object.fromEntries(Object.entries(base).filter(([k]) => !Object.hasOwn(lists, k))))];
    yield [`${preset} + wave`, song({ preset, wave })];
    yield [`${preset} + unknown key`, song({ preset, zz: 1 })];
  }
  for (const wave of d.legacy) for (const [k, v] of [['seconds', 0], ['seconds', 1e-9], ['decay', 0], ['decay', -1e-9], ['cycle', 4], ['cycle', 2 ** 20],
    ['cycle', 2 ** 20 + 1], ['samplerate', 1e6], ['samplerate', 1e6 + 1], ['seed', 2 ** 32 - 1], ['pulse', 1e-9], ['pulse', 0.999], ['pulse', null],
    ['volume', null], ['volume', 64.5], ['freqStart', null], ['zz', 1], ['wave', null], ['preset', null]]) yield [`${wave}.${k} = ${v}`, song({ wave, [k]: v })];
}

test('the malformed corpus: whatever the schema rejects the validator rejects, and every miss is a listed validator-only rule', (t) => {
  let total = 0, rejected = 0, caught = 0;
  const falseAlarms = [], unexplained = [], byRule = new Map();
  const started = performance.now();
  for (const [baseName, list] of [...BASES.map(([n, make]) => [n, mutants(make)]), ['synth', synthMutants()]]) {
    for (const [what, mutant] of list) {
      const song = json(mutant);
      total++;
      const errors = errorsOf(song);
      const schemaRejects = !valid(SONG, song);
      if (schemaRejects && !errors.length) { falseAlarms.push(`${baseName} ${what}: ${JSON.stringify(validate(SONG, song)[0])}`); continue; }
      if (!errors.length) continue;
      rejected++;
      if (schemaRejects) { caught++; continue; }
      const rules = new Set();
      for (const e of errors) {
        if (NEUTRAL.test(e)) continue;
        const r = ruleOf(e);
        if (r) rules.add(r.rule); else unexplained.push(`${baseName} ${what}: ${e}`);
      }
      for (const r of rules) byRule.set(r, (byRule.get(r) ?? 0) + 1);
    }
  }
  t.diagnostic(`${total} mutants in ${Math.round(performance.now() - started)} ms; the validator rejects ${rejected}, the schema catches ${caught} of them ` +
    `(${(100 * caught / rejected).toFixed(1)}%)`);
  for (const [rule, n] of byRule) t.diagnostic(`validator only (${n}): ${rule.slice(0, 100)}`);
  assert.deepEqual(falseAlarms.slice(0, 20), [], 'the schema rejects songs the validator accepts');
  assert.deepEqual(unexplained.slice(0, 20), [], 'the schema misses checks it could express');
  assert.ok(total > 10000, `${total} mutants`);
  assert.ok(caught / rejected > 0.9, `the schema catches ${caught} of ${rejected}`);
});

test('the malformed corpus: every adaptive block the validator accepts gives a manifest the manifest schema accepts', () => {
  let n = 0;
  const wrong = [];
  for (const [baseName, make] of BASES) {
    for (const [what, mutant] of mutants(make)) {
      const song = json(mutant);
      if (song === null || typeof song !== 'object' || song.adaptive === undefined || validateAdaptive(song).length || !Array.isArray(song.order)) continue;
      n++;
      const e = validate(MANIFEST, json(manifestOf(song)));
      if (e.length) wrong.push(`${baseName} ${what}: ${JSON.stringify(e[0])}`);
    }
  }
  assert.ok(n > 1000, `${n} manifests`);
  assert.deepEqual(wrong.slice(0, 20), []);
});

// ---------------------------------------------------------------- "$schema" in a song

test('a song may carry "$schema": the validator, the lint and the compilers ignore it', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cozy-schema-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const run = (tool, args) => spawnSync(process.execPath, [path.join(ROOT, 'tools', tool), ...args], { cwd: ROOT, encoding: 'utf8' });
  // (The adaptive fixtures read WAVs that are not in the repository: the adaptive song is voiceSong.)
  const { $schema, ...voices } = voiceSong();
  const songs = { it: read('songs/lantern_walk.json'), adaptive: voices, sid: read('tests/fixtures/sid_hedgerow_reel.json') };
  for (const [name, song] of Object.entries(songs)) {
    const withSchema = { $schema: SONG_SCHEMA_ID, ...song };
    assert.deepEqual(errorsOf(withSchema), [], name);
    assert.deepEqual(validate(SONG, withSchema), [], name);
    fs.writeFileSync(path.join(dir, `${name}.json`), JSON.stringify(song));
    fs.writeFileSync(path.join(dir, `${name}-s.json`), JSON.stringify(withSchema));
    const lint = (f) => { const r = run('lint.js', [path.join(dir, f), '--json']); return JSON.parse(r.stdout); };
    const [a, b] = [lint(`${name}.json`), lint(`${name}-s.json`)];
    assert.deepEqual([b.errors, b.warnings], [a.errors, a.warnings], `${name}: lint`);
    const outputs = name === 'sid'
      ? [['json2sid.js', 'sid'], ['json2midi.js', 'mid']]
      : [['json2it.js', 'it'], ['json2mod.js', 'mod'], ['json2midi.js', 'mid']];
    for (const [tool, ext] of outputs) {
      for (const f of [name, `${name}-s`]) {
        const r = run(tool, [path.join(dir, `${f}.json`), path.join(dir, `${f}.${ext}`)]);
        assert.equal(r.status, 0, `${tool} ${f}: ${r.stderr}`);
      }
      assert.ok(fs.readFileSync(path.join(dir, `${name}.${ext}`)).equals(fs.readFileSync(path.join(dir, `${name}-s.${ext}`))), `${name}: ${tool} output is byte-identical`);
    }
    if (name === 'adaptive') assert.equal(fs.readFileSync(path.join(dir, 'adaptive.cozy.json'), 'utf8'), fs.readFileSync(path.join(dir, 'adaptive-s.cozy.json'), 'utf8'));
  }
});

// ---------------------------------------------------------------- review findings

test('a buffer sample in JSON is refused with a message by the validator, json2it and the lint, and the schema does not offer it', (t) => {
  assert.ok(!Object.hasOwn(SONG.$defs.sample.properties, 'buffer'), 'the schema does not offer buffer');
  const song = set(itSong(), ['samples', 1], { buffer: {} });
  assert.ok(!valid(SONG, song));
  assert.deepEqual(errorsOf(song).filter((e) => /buffer/.test(e)),
    ['samples[1]: buffer must be an AudioBuffer passed from code (an object with getChannelData); song JSON cannot carry one']);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cozy-schema-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'buffer.json');
  fs.writeFileSync(file, JSON.stringify(song));
  for (const [tool, args] of [['json2it.js', [file, path.join(dir, 'b.it')]], ['lint.js', [file]]]) {
    const r = spawnSync(process.execPath, [path.join(ROOT, 'tools', tool), ...args], { cwd: ROOT, encoding: 'utf8' });
    assert.notEqual(r.status, 0, tool);
    assert.match(r.stdout + r.stderr, /samples\[1\]: buffer must be an AudioBuffer/, tool);
    assert.doesNotMatch(r.stderr, /TypeError/, tool);
  }
  assert.ok(!fs.existsSync(path.join(dir, 'b.it')));
  // From code, an AudioBuffer-like object still passes (player/compile.js turns it into PCM).
  const code = set(itSong(), ['samples', 1], { buffer: { numberOfChannels: 1, length: 4, sampleRate: 8000, getChannelData: () => new Float32Array(4) } });
  assert.deepEqual(errorsOf(code), []);
});

test('SID instruments need the sid object, and the sid object needs SID instruments, in the schema as in the tools', (t) => {
  const noObject = drop(sidSong(), ['sid']);
  assert.ok(!valid(SONG, noObject));
  assert.match(errorsOf(noObject).join('\n'), /^samples\[0\]: sid instruments play only through tools\/json2sid\.js$/m);
  const mixed = set(sidSong(), ['samples', 1], { synth: {} });
  assert.ok(!valid(SONG, mixed));
  assert.match(errorsOf(mixed).join('\n'), /^samples\[1\]: a SID song needs sid instruments only$/m);
  assert.ok(valid(SONG, sidSong()));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cozy-schema-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'nosid.json');
  fs.writeFileSync(file, JSON.stringify(noObject));
  for (const [tool, args] of [['lint.js', [file]], ['json2it.js', [file, path.join(dir, 'x.it')]], ['json2sid.js', [file, path.join(dir, 'x.sid')]]]) {
    const r = spawnSync(process.execPath, [path.join(ROOT, 'tools', tool), ...args], { cwd: ROOT, encoding: 'utf8' });
    assert.notEqual(r.status, 0, tool);
  }
});

test('tools/schema.js --check reports through a pipe and sets the exit code without cutting its output', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cozy-schema-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const ok = spawnSync('/bin/sh', ['-c', `"${process.execPath}" tools/schema.js --check | cat`], { cwd: ROOT, encoding: 'utf8' });
  assert.equal(ok.status, 0);
  assert.equal(ok.stdout, `${SCHEMA_FILES.song} and ${SCHEMA_FILES.manifest} match the code\n`);
  const source = fs.readFileSync(path.join(ROOT, 'tools/schema.js'), 'utf8');
  assert.doesNotMatch(source, /process\.exit\(/, 'sets process.exitCode instead of exiting');
});
