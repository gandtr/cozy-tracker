// Malformed song JSON at hosted admission: every hostile shape gets { ok: false, errors: [...] }
// (validateSong: a nonempty error list), never a thrown exception.
import test from 'node:test';
import assert from 'node:assert/strict';
import { buildHosted } from '../tools/hosted/build.js';
import { admitSong } from '../tools/hosted/admit.js';
import { validateSong } from '../tools/validate-song.js';
import { compileSong } from '../player/compile.js';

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

// Sample shapes admission refuses but validateSong accepts: raw PCM, a file and an asset, with
// loops, tuning and IT envelopes (the fuzz checks that no field of them throws).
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

const isResult = (r) => r !== null && typeof r === 'object' && typeof r.ok === 'boolean' && Array.isArray(r.errors);
const refused = (r, what) => {
  assert.ok(isResult(r), `${what}: result shape`);
  assert.equal(r.ok, false, `${what}: ok`);
  assert.ok(r.errors.length > 0, `${what}: errors`);
  for (const e of r.errors) assert.equal(typeof e, 'string', `${what}: error text`);
};

test('the base songs of the fuzz are admitted', async () => {
  assert.deepEqual(validateSong(itSong()), []);
  assert.deepEqual(validateSong(sidSong(), { sid: true }), []);
  assert.deepEqual(admitSong(itSong()).errors, []);
  assert.deepEqual(admitSong(sidSong()).errors, []);
  assert.deepEqual((await buildHosted(itSong(), { render: false })).errors, []);
  assert.deepEqual(validateSong(pcmSong()), []);
});

test('a raw PCM loop end whose toString is not callable is an error, not a throw', async () => {
  for (const k of ['loop', 'susloop']) for (const end of [{ toString: 0 }, { toString: 0, valueOf: 0 }]) {
    const song = pcmSong();
    song.samples[0][k] = { start: 0, end };
    assert.match(validateSong(song).join('\n'), new RegExp(`^samples\\[0\\]: invalid ${k}$`, 'm'));
    refused(admitSong(song), `${k}: admitSong`);
    refused(await buildHosted(song, { render: false }), `${k}: buildHosted`);
    song.samples[0][k] = { start: end, end: 4 };
    assert.match(validateSong(song).join('\n'), new RegExp(`^samples\\[0\\]: invalid ${k}$`, 'm'));
  }
});

test('150000 bad wavetable steps give a bounded error list, and the tracker preview reports it', async () => {
  // About 1.5 MB of JSON: inside the 2 MB input cap.
  const song = sidSong();
  song.samples[0].sid.wave = Array(150000).fill([1, 'C-0']);
  const a = admitSong(song);
  refused(a, 'admitSong');
  assert.ok(a.errors.length <= 201, `admitSong lists ${a.errors.length} errors`);
  assert.match(a.errors[0], /^samples\[0\]\.sid\.wave\[0\]: wavetable note C-0 is outside C-1\.\.B-8$/);
  assert.match(a.errors.at(-1), /^\d+ more errors not listed$/);
  const b = await buildHosted(song, { render: false });
  refused(b, 'buildHosted');
  assert.deepEqual(b.errors, a.errors);
  const c = await compileSong(song, { mode: 'hosted' });
  assert.equal(c.ok, false);
  assert.deepEqual(c.errors, a.errors);
  assert.deepEqual(c.admission.errors, a.errors);
});

test('buildHosted refuses 150000 patterns with an error, not a stack overflow', async () => {
  const song = { samples: [{ synth: { wave: 'square' } }], patterns: Array(150000).fill(null), order: [0], adaptive: { sections: {} } };
  const r = await buildHosted(song, { render: false });
  refused(r, 'patterns');
  assert.match(r.errors.join('\n'), /^patterns: expected 1\.\.254 patterns$/m);
});

test('buildHosted refuses a SID model that is not a string, naming sid.model', async () => {
  for (const model of [{ toString: 0 }, { toString: 0, valueOf: 0 }, Object.create(null), [], ['8580']]) {
    const r = await buildHosted({ sid: { model } }, { render: false });
    refused(r, `model ${typeof model}`);
    assert.match(r.errors.join('\n'), /sid\.model|SID model/);
  }
  // The options' model gets the same check.
  refused(await buildHosted(sidSong(), { render: false, model: { toString: 0 } }), 'options.model');
});

// ---- Seeded fuzz ----

function mulberry32(seed) {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = seed;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const deep = (n, leaf, wrap) => { let v = leaf; for (let i = 0; i < n; i++) v = wrap(v); return v; };
// Hostile values: wrong types, objects whose toString and valueOf are not callable, prototype keys,
// non-finite numbers, huge arrays and deep nesting.
const HOSTILE = [
  () => null,
  () => [],
  () => [null, null],
  () => ({ toString: 0 }),
  () => ({ toString: 0, valueOf: 0 }),
  () => ({ valueOf: 'x', toJSON: 1 }),
  () => Object.create(null),
  () => JSON.parse('{"__proto__": {"polluted": 1}, "constructor": 0}'),
  () => NaN,
  () => Infinity,
  () => -Infinity,
  () => -1e308,
  () => 2 ** 53 + 2,
  () => true,
  () => Array(150000).fill(null),
  () => Array(150000).fill(0),
  () => Array(70000).fill({}),
  () => deep(5000, 0, (v) => [v]),
  () => deep(5000, {}, (v) => ({ a: v })),
];

// Every path to a value in the base song.
function paths(v, at = [], out = []) {
  if (at.length) out.push(at);
  if (v !== null && typeof v === 'object') for (const k of Object.keys(v)) paths(v[k], [...at, k], out);
  return out;
}
// Keys where some hostile values are valid (an empty row map or event, an empty layer or sfx list,
// a synth spec of defaults, a null channel pan): there a hostile value must not throw, and may pass.
const TOLERANT = [/^channel(names|pan|vol)(\.\d+)?$/, /^patterns\.\d+\.channels\.\d+(\.\d+)?$/, /^samples\.\d+\.(synth|instrument)$/,
  /^samples\.\d+\.sid\.wave\.\d+$/, /^adaptive\.layers(\.\d+\.channels)?$/, /^sid(\.sections|\.sfx)?$/];
const tolerant = (p) => TOLERANT.some((re) => re.test(p.join('.')));
const set = (obj, path, value) => {
  let o = obj;
  for (const k of path.slice(0, -1)) o = o[k];
  o[path.at(-1)] = value;
  return obj;
};

// Whole-song shapes: the top level and its arrays replaced wholesale.
const WHOLE = [
  null, undefined, 0, 'song', [], [itSong()], Object.create(null), { toString: 0, valueOf: 0 },
  { sid: null }, { sid: [] }, { sid: { model: { toString: 0 } } }, { sid: { model: [] } },
  { samples: null, patterns: null, order: null },
  { samples: [{ synth: { wave: 'square' } }], patterns: Array(150000).fill(null), order: [0], adaptive: { sections: {} } },
  { samples: [{ synth: { wave: 'square' } }], patterns: Array(150000).fill({ rows: 1, channels: [{}] }), order: [0] },
  { ...itSong(), order: Array(200000).fill(0) },
  { ...itSong(), samples: Array(150000).fill({ synth: { wave: 'square' } }) },
  { ...itSong(), samples: Array(150000).fill({ file: 'x.wav' }) },
  { ...itSong(), samples: Array(150000).fill({ asset: 'x' }) },
  { ...itSong(), patterns: [{ rows: 8, channels: Array(150000).fill({}) }] },
  { ...itSong(), patterns: [{ rows: 1e9, channels: [{ 999999: { note: 'C-5' } }] }] },
  { ...itSong(), adaptive: { sections: Object.fromEntries(Array.from({ length: 50000 }, (_, i) => [`s${i}`, [0, 0]])) } },
  { ...itSong(), adaptive: { layers: Array(150000).fill({ name: 'x', channels: [0], above: 0 }), sections: { a: [0, 0] } } },
  { ...sidSong(), patterns: Array(150000).fill({ rows: 1, channels: [{}] }) },
  { ...sidSong(), sid: { ...sidSong().sid, sfx: Array(150000).fill({ name: 'z', instrument: 0, note: 'C-5', frames: 1 }) } },
  { ...sidSong(), samples: [{ sid: { ...sidSong().samples[0].sid, wave: Array(150000).fill('pulse') } }] },
  { ...sidSong(), samples: Array(150000).fill(sidSong().samples[0]) },
];

// What went wrong for one song, or null: nothing threw and admission and the build refused it.
async function failure(song, sid, mayPass = false) {
  const wrong = (r) => !isResult(r) || r.errors.some((e) => typeof e !== 'string') || (!mayPass && (r.ok !== false || !r.errors.length));
  try {
    // validateSong checks the format; a limit of the hosted policy alone (a wavetable too long
    // for the SID driver) is admission's to refuse.
    const v = validateSong(song, { sid });
    if (!Array.isArray(v) || v.some((e) => typeof e !== 'string')) return 'validateSong did not answer a list of errors';
    if (wrong(admitSong(song))) return 'admitSong did not refuse it';
    if (wrong(await buildHosted(song, { render: false }))) return 'buildHosted did not refuse it';
  } catch (e) { return `threw ${e.message}`; }
  return null;
}

test('hostile whole-song shapes are refused without a throw', async () => {
  const failures = [];
  for (const [i, song] of WHOLE.entries()) {
    const f = await failure(song, song?.sid !== undefined);
    if (f) failures.push(`whole[${i}]: ${f}`);
  }
  assert.deepEqual(failures, []);
});

test('seeded fuzz: a hostile value at any key is refused without a throw', async () => {
  const rand = mulberry32(0x5eed);
  const pick = (list) => list[Math.floor(rand() * list.length)];
  const bases = [[itSong, false], [sidSong, true], [pcmSong, false]].map(([make, sid]) => ({ make, sid, paths: paths(make()) }));
  const t = performance.now();
  const failures = [];
  for (let i = 0; i < 600; i++) {
    const base = bases[i % 3];
    const path = pick(base.paths);
    const h = Math.floor(rand() * HOSTILE.length);
    // Heavy values (huge arrays, deep nesting) on one case in four: the fuzz stays fast.
    const value = HOSTILE[h >= 14 && rand() < 0.75 ? h % 14 : h]();
    const f = await failure(set(base.make(), path, value), base.sid, tolerant(path));
    if (f) failures.push(`case ${i}: ${base.make.name} ${path.join('.')} = hostile[${h}]: ${f}`);
  }
  assert.deepEqual(failures, []);
  assert.ok(performance.now() - t < 2000, 'the fuzz runs in under 2 s');
});
