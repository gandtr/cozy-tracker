// The lint's voice simulation in IT instrument mode (tools/instrument-voices.js, docs/lint-instruments.md):
// what the analysis says sounds, row by row, against what libopenmpt renders of the same module
// (silent renders, measured; nobody listens); the bound on background voices; and the proof that a
// song without instrument settings analyzes, lints and passes admission byte for byte as before
// (tests/fixtures/lint-baseline/, written from main before instruments were simulated).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import itwriter from '../vendor/itwriter/index.js';
import { resolveSample } from '../tools/resolve-sample.js';
import { renderModule } from '../tools/render-core.js';
import { analyzeSongCore } from '../tools/analysis-core.js';
import { analyzeSong } from '../tools/song-analysis.js';
import { admitSong } from '../tools/hosted/admit.js';
import { buildHosted } from '../tools/hosted/build.js';
import { POLICY } from '../tools/hosted/policy.js';
import { MAX_BACKGROUND_VOICES } from '../tools/instrument-voices.js';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const FIXTURES = path.join(ROOT, 'tests/fixtures/lint-baseline');

// ---- The unchanged-output proof -------------------------------------------------------------

const unroot = (text) => text.split(JSON.stringify(ROOT).slice(1, -1)).join('<ROOT>');
const canonical = (value) => JSON.parse(unroot(JSON.stringify(value)));

test('songs without instruments: analyzeSong, lint (text, --json, --strict) and admission print what main printed', async () => {
  const baseline = JSON.parse(fs.readFileSync(path.join(FIXTURES, 'songs.json'), 'utf8'));
  assert.ok(Object.keys(baseline).length >= 7);
  for (const [rel, want] of Object.entries(baseline)) {
    const song = JSON.parse(fs.readFileSync(path.join(ROOT, rel), 'utf8'));
    assert.ok(!song.samples?.some?.((s) => s?.instrument), `${rel} has no instruments`);
    const lint = (...args) => {
      const r = spawnSync(process.execPath, [path.join(ROOT, 'tools/lint.js'), rel, ...args], { cwd: ROOT, encoding: 'utf8' });
      return { status: r.status, stdout: unroot(r.stdout), stderr: unroot(r.stderr) };
    };
    assert.deepEqual(canonical(analyzeSong(song)), want.analyzeSong, `${rel}: analyzeSong`);
    assert.deepEqual(lint(), want.lint, `${rel}: lint`);
    assert.deepEqual(lint('--json'), want.lintJson, `${rel}: lint --json`);
    assert.deepEqual(lint('--strict'), want.lintStrict, `${rel}: lint --strict`);
    assert.deepEqual(canonical(admitSong(song)), want.admit, `${rel}: admitSong`);
    assert.deepEqual(canonical((await buildHosted(song, { render: false })).lint), want.hostedLint, `${rel}: buildHosted lint`);
  }
});

test('every song without instruments the test suite analyzed on main analyzes to the same report', () => {
  const lines = zlib.brotliDecompressSync(fs.readFileSync(path.join(FIXTURES, 'captured.jsonl.br'))).toString('utf8').split('\n').filter(Boolean);
  assert.ok(lines.length > 300, `${lines.length} captured calls`);
  const differ = [];
  for (const line of lines) {
    const { song, opts, meta, out } = JSON.parse(line);
    const o = Object.fromEntries(Object.entries(opts).map(([k, v]) => [k, v === 'Infinity' ? Infinity : v === '-Infinity' ? -Infinity : v]));
    const sampleMeta = (s, i) => { const m = meta?.[i]; if (m?.throws) throw new Error(m.throws); return m ?? null; };
    const got = crypto.createHash('sha256').update(JSON.stringify(analyzeSongCore(song, { ...o, sampleMeta }))).digest('hex');
    if (got !== out) differ.push(song?.title);
  }
  assert.deepEqual(differ, []);
});

// ---- The reference: what libopenmpt renders ------------------------------------------------------

const RATE = 48000, ROW = 5760; // tempo 125, speed 6: a tick is 20 ms, a row 0.12 s
const sine = (instrument) => ({ name: 'sine', synth: { wave: 'sine' }, ...(instrument ? { instrument } : {}) });
const quiet = { name: 'other', synth: { wave: 'sine' } }; // channel 1 plays it throughout: the render solos channel 0
// A 32-row song: channel 0 is the case, channel 1 a held E-6 the solo render leaves out.
const song = (samples, ch0, rows = 32) => ({ title: 'reference', bpm: 125, ticks: 6, samples: [...samples, quiet],
  patterns: [{ rows, channels: [ch0, { 0: { note: 'E-6', instrument: samples.length, vol: 'v40' } }] }], order: [0] });
const build = (s) => new Uint8Array(itwriter({ ...s, samples: s.samples.map(resolveSample) }));
const rowRms = (buf, frames) => Array.from({ length: Math.floor(frames / ROW) }, (_, r) => {
  let q = 0;
  for (let i = r * ROW; i < (r + 1) * ROW; i++) q += buf[i] ** 2;
  return Math.sqrt(q / ROW);
});
// The level a full sine at v64 renders at: signal is present in a row whose RMS is over 1% of it (-40 dB).
const FULL = await (async () => { const r = await renderModule(build(song([sine()], { 0: { note: 'C-5', instrument: 0 } })), { rate: RATE, maxFrames: RATE * 10, solo: [0] }); return rowRms(r.left, r.frames)[2]; })();
const THRESHOLD = 0.01 * FULL;

const ranges = (flags) => {
  const out = [];
  flags.forEach((on, r) => { if (on && (r === 0 || !flags[r - 1])) out.push([r, r]); else if (on) out.at(-1)[1] = r; });
  return out;
};
// Channel 0 row by row: sounding in the simulation (traced) and in the solo render.
async function compare(s) {
  const report = analyzeSongCore(s, { trace: true });
  assert.deepEqual(report.errors, []);
  const sim = report.timeline.map((t) => t.sounding[0] > 0);
  const r = await renderModule(build(s), { rate: RATE, maxFrames: RATE * 20, solo: [0] });
  const rendered = rowRms(r.left, r.frames).slice(0, sim.length).map((v) => v > THRESHOLD);
  // A row may disagree only beside a row where the simulation changes: within a row of it.
  const off = sim.map((on, i) => on !== rendered[i] && sim[i - 1] === on && (i + 1 >= sim.length || sim[i + 1] === on) ? i : -1).filter((i) => i >= 0);
  return { report, sim: ranges(sim), rendered: ranges(rendered), off };
}

// Each case: the song (channel 0) and the rows the IT arithmetic says sound (docs/lint-instruments.md).
const fall = { points: [[0, 64], [6, 32], [18, 0]], sustain: [1, 1] };
const held = { points: [[0, 64], [6, 64], [30, 0]], sustain: [1, 1] };
const pair = (extra = {}) => ({ 0: { note: 'C-5', instrument: 0 }, 4: { note: 'G-5', instrument: 0 }, 5: { note: '^^' }, ...extra });
const CASES = [
  // == at tick 48 releases the sustain at 32 (tick 6); the envelope runs 6 -> 18 to 0 by tick 60
  ['sustain, then == releases into a fading envelope', [sine({ volenv: fall })], { 0: { note: 'C-5', instrument: 0 }, 8: { note: '==' } }, [[0, 9]]],
  // 64 -> 0 over ticks 0..30, no note off
  ['a volume envelope ending at 0 without a note off', [sine({ volenv: { points: [[0, 64], [30, 0]] } })], { 0: { note: 'C-5', instrument: 0 } }, [[0, 4]]],
  // ends at 48 on tick 12; a tick later the fade starts: 32 a tick from tick 14, gone on tick 45
  ['a volume envelope ending above 0, then fadeout', [sine({ volenv: { points: [[0, 64], [12, 48]] }, fadeout: 32 })], { 0: { note: 'C-5', instrument: 0 } }, [[0, 7]]],
  // the C-5 stops at the G-5 (tick 24), the G-5 at ^^ (tick 30)
  ['NNA cut', [sine({ nna: 'cut' })], pair(), [[0, 4]]],
  // the C-5 goes on in the background: a looped sine with no envelope rings to the end
  ['NNA continue', [sine({ nna: 'continue' })], pair(), [[0, 31]]],
  // in the background the C-5's envelope still ends: 0 at tick 60
  ['NNA continue, the envelope ends the background voice', [sine({ nna: 'continue', volenv: { points: [[0, 64], [48, 64], [60, 0]] } })], pair(), [[0, 9]]],
  // the C-5 gets a note off at tick 24: its envelope leaves the sustain at tick 6 and reaches 0 at tick 48
  ['NNA off', [sine({ nna: 'off', volenv: held })], pair(), [[0, 7]]],
  // the C-5 fades from tick 24, 32 a tick: gone on tick 55
  ['NNA fade', [sine({ nna: 'fade', fadeout: 32 })], pair(), [[0, 9]]],
  // a fade of 0 never ends the C-5
  ['NNA fade with fadeout 0', [sine({ nna: 'fade' })], pair(), [[0, 31]]],
  // the repeated C-5 is a duplicate note: DCA cut stops the first
  ['DCT note, DCA cut on a repeated note', [sine({ nna: 'continue', dct: 'note', dca: 'cut' })], { 0: { note: 'C-5', instrument: 0 }, 4: { note: 'C-5', instrument: 0 }, 5: { note: '^^' } }, [[0, 4]]],
  // a G-5 is not a duplicate note: the C-5 continues
  ['DCT note on another note', [sine({ nna: 'continue', dct: 'note', dca: 'cut' })], pair(), [[0, 31]]],
  // the same instrument is a duplicate: DCA off releases the C-5 at tick 24 (0 at tick 48)
  ['DCT instrument, DCA off', [sine({ nna: 'continue', dct: 'instrument', dca: 'off', volenv: held })], pair(), [[0, 7]]],
  // DCA fade: the C-5 fades from tick 24, gone on tick 55
  ['DCT sample, DCA fade', [sine({ nna: 'continue', dct: 'sample', dca: 'fade', fadeout: 32 })], pair(), [[0, 9]]],
  // the duplicate cut silences the channel and a note without an instrument number keeps that volume
  ['DCT note, DCA cut, the repeat without an instrument number', [sine({ nna: 'continue', dct: 'note', dca: 'cut' })], { 0: { note: 'C-5', instrument: 0 }, 4: { note: 'C-5' } }, [[0, 3]]],
  // == starts no fade on a looping envelope with fadeout 0: it never ends
  ['a looping volume envelope never ends', [sine({ volenv: { points: [[0, 64], [6, 32], [12, 64]], loop: [0, 2] } })], { 0: { note: 'C-5', instrument: 0 }, 4: { note: '==' } }, [[0, 31]]],
  // == at tick 36 fades the G-5 out (256 a tick); the C-5 in the background is not released
  ['== leaves background voices alone', [sine({ nna: 'continue', fadeout: 256 })], { 0: { note: 'C-5', instrument: 0 }, 4: { note: 'G-5', instrument: 0 }, 6: { note: '==' } }, [[0, 31]]],
  ['== with NNA cut: nothing in the background', [sine({ nna: 'cut', fadeout: 256 })], { 0: { note: 'C-5', instrument: 0 }, 4: { note: 'G-5', instrument: 0 }, 6: { note: '==' } }, [[0, 6]]],
  // the envelope silences the note on tick 12; an instrument number alone starts it again on tick 48
  ['an instrument number alone starts a silenced voice again', [sine({ volenv: { points: [[0, 64], [12, 0]] } })], { 0: { note: 'C-5', instrument: 0 }, 8: { instrument: 0 } }, [[0, 1], [8, 9]]],
  // SCx (tick 13) stops the note; an instrument number alone (tick 24) starts it again from the envelope's top: 0 at tick 72
  ['an instrument number alone after SCx restarts the envelope', [sine({ volenv: { points: [[0, 64], [48, 0]] } })], { 0: { note: 'C-5', instrument: 0 }, 2: { fx: 'SC1' }, 4: { instrument: 0 } }, [[0, 2], [4, 11]]],
  // a flat 0.5 s one-shot has ended (row 4): an instrument number alone plays the note again from the start
  ['an instrument number alone restarts a one-shot whose sample ended', [{ name: 'tone', synth: { wave: 'pluck', seconds: 0.5, decay: 0 }, instrument: {} }], { 0: { note: 'C-5', instrument: 0 }, 8: { instrument: 0 } }, [[0, 4], [8, 12]]],
  // ... but not one a note off released
  ['an instrument number alone after == starts nothing', [sine({ fadeout: 256 })], { 0: { note: 'C-5', instrument: 0 }, 1: { note: '==' }, 4: { instrument: 0 } }, [[0, 1]]],
  // README's pad: the envelope rises from 0 and holds 40 at its sustain (tick 30); == on tick 48 runs
  // it 30 -> 54 to 0 by tick 72. The G-5 (tick 96) is released on tick 120, at envelope tick 24 before
  // its sustain, and reaches 0 thirty ticks later (tick 150): ticks 1..71 and 97..149
  ['the README pad (pad.warm, NNA off, fadeout 16)', [{ name: 'pad', synth: { preset: 'pad.warm' }, instrument: {
    volenv: { points: [[0, 0], [24, 44], [30, 40], [54, 0]], sustain: [2, 2] }, panenv: { points: [[0, -16], [96, 16], [192, -16]], loop: [0, 2] },
    pitchenv: { points: [[0, 32], [6, 0]] }, nna: 'off', dct: 'off', dca: 'cut', fadeout: 16 } }],
  { 0: { note: 'C-5', instrument: 0 }, 8: { note: '==' }, 16: { note: 'G-5', instrument: 0 }, 20: { note: '==' } }, [[0, 11], [16, 24]]],
];

for (const [name, samples, ch0, expected] of CASES) {
  test(`reference: ${name}`, async (t) => {
    const { sim, rendered, off } = await compare(song(samples, ch0));
    t.diagnostic(`sounding rows: simulated ${JSON.stringify(sim)}, rendered ${JSON.stringify(rendered)}`);
    assert.deepEqual(sim, expected, `simulated rows ${JSON.stringify(sim)}`);
    assert.deepEqual(off, [], `simulated ${JSON.stringify(sim)}, rendered ${JSON.stringify(rendered)}: rows ${off} disagree away from a change`);
    assert.equal(rendered.length, sim.length, `simulated ${JSON.stringify(sim)}, rendered ${JSON.stringify(rendered)}`);
  });
}

// ---- What the lint warns ----------------------------------------------------------------------

// (one channel: the lint of channel 0 alone)
const mono = (samples, ch0, rows = 32) => ({ title: 'lint', bpm: 125, ticks: 6, samples, patterns: [{ rows, channels: [ch0] }], order: [0] });
const lintOf = (samples, ch0, rows = 32) => analyzeSongCore(mono(samples, ch0, rows));
const codes = (r) => r.warnings.map((w) => `r${w.row} ${w.code}`);

test('an envelope or a fadeout that ends the note: no keyoff, unattended or past-the-end warning', () => {
  assert.deepEqual(codes(lintOf([sine({ volenv: { points: [[0, 64], [30, 0]] } })], { 0: { note: 'C-5', instrument: 0 } })), []);
  assert.deepEqual(codes(lintOf([sine({ volenv: fall })], { 0: { note: 'C-5', instrument: 0 }, 8: { note: '==' } })), []);
  assert.deepEqual(codes(lintOf([sine({ fadeout: 64 })], { 0: { note: 'C-5', instrument: 0 }, 8: { note: '==' } })), []);
  assert.deepEqual(codes(lintOf([sine({ volenv: { points: [[0, 64], [12, 48]] }, fadeout: 32 })], { 0: { note: 'C-5', instrument: 0 } })), []);
});

test('a note that rings on still warns: == with fadeout 0, a sustain left held, a looping envelope', () => {
  // the default instrument plays like the sample: the sample-mode message
  const plain = lintOf([sine({}), sine({ fadeout: 8 })], { 0: { note: 'C-5', instrument: 0 }, 4: { note: '==' } });
  assert.deepEqual(codes(plain), ['r4 keyoff', 'r21 sustain', 'r31 end']);
  assert.match(plain.warnings[0].message, /== does not stop this ordinary sample loop/);
  const sustained = lintOf([sine({ volenv: fall })], { 0: { note: 'C-5', instrument: 0 } });
  assert.deepEqual(codes(sustained), ['r17 sustain', 'r31 end']);
  const looping = lintOf([sine({ volenv: { points: [[0, 64], [6, 32], [12, 64]], loop: [0, 2] } })], { 0: { note: 'C-5', instrument: 0 }, 4: { note: '==' } });
  assert.deepEqual(codes(looping), ['r4 keyoff', 'r21 sustain', 'r31 end']);
  assert.match(looping.warnings[0].message, /releases this instrument's note but it keeps sounding: its volume envelope loops and fadeout is 0/);
  const above = lintOf([sine({ volenv: { points: [[0, 64], [6, 40]] } })], { 0: { note: 'C-5', instrument: 0 }, 4: { note: '==' } });
  assert.match(above.warnings[0].message, /its volume envelope ends above 0 and fadeout is 0/);
});

test('the looping envelope rings past the end in the render too', async () => {
  const s = song([sine({ volenv: { points: [[0, 64], [6, 32], [12, 64]], loop: [0, 2] } })], { 0: { note: 'C-5', instrument: 0 }, 4: { note: '==' } });
  assert.ok(analyzeSongCore(s).warnings.some((w) => w.code === 'end' && w.message.startsWith('ch0:')));
  const ring = await renderModule(build(s), { rate: RATE, maxFrames: RATE * 10, solo: [0], end: 'ring-out', tailSeconds: 1 });
  const tail = rowRms(ring.left.subarray(ring.stats.endFrame), ring.stats.tailFrames);
  assert.ok(tail.length >= 8 && tail.every((v) => v > 0.3 * FULL), `tail rows ${tail.map((v) => (v / FULL).toFixed(2))}`);
  // the envelope that ends at 0 does not ring past the end, and the lint says nothing
  const ends = song([sine({ volenv: { points: [[0, 64], [30, 0]] } })], { 0: { note: 'C-5', instrument: 0 } });
  const quietTail = await renderModule(build(ends), { rate: RATE, maxFrames: RATE * 10, solo: [0], end: 'ring-out', tailSeconds: 1 });
  assert.ok(rowRms(quietTail.left.subarray(quietTail.stats.endFrame), quietTail.stats.tailFrames).every((v) => v < THRESHOLD));
  assert.ok(!analyzeSongCore(ends).warnings.some((w) => w.message.startsWith('ch0:')));
});

test('background voices warn when they ring on, clash, and count toward the voice budget', () => {
  const cont = lintOf([sine({ nna: 'continue' })], pair());
  assert.deepEqual(codes(cont), ['r17 sustain', 'r31 end']);
  assert.match(cont.warnings[0].message, /^ch0: background voice \(new note action continue\) of a looped sample unattended for more than 16 rows$/);
  assert.match(cont.warnings[1].message, /^ch0: background voice \(new note action continue\) of a looped sample rings past song end/);
  // the envelope ends it in the background: nothing to warn
  assert.deepEqual(codes(lintOf([sine({ nna: 'continue', volenv: { points: [[0, 64], [48, 64], [60, 0]] } })], pair())), []);
  const clash = lintOf([sine({ nna: 'continue', volenv: { points: [[0, 64], [30, 0]] } })], { 0: { note: 'C-5', instrument: 0 }, 2: { note: 'C#5', instrument: 0 } });
  assert.deepEqual(clash.warnings.map((w) => w.message), ['clash: ch0 and ch0 (background), 1 semitones at tick 0; check duration and harmonic intent']);
  // a C major chord written as three notes on one channel: three voices sound
  const chord = analyzeSongCore(mono([sine({ nna: 'continue', volenv: { points: [[0, 64], [60, 0]] } })],
    { 0: { note: 'C-5', instrument: 0 }, 1: { note: 'E-5', instrument: 0 }, 2: { note: 'G-5', instrument: 0 }, 3: { note: 'C-6', instrument: 0 }, 4: { note: 'E-6', instrument: 0 } }), { maxVoices: 4 });
  assert.equal(chord.metrics.maxPitchedVoices, 5);
  assert.equal(chord.metrics.backgroundVoices, 4);
  assert.deepEqual(codes(chord), ['r4 density']);
});

test('background voices ring across a loop seam, one more each time round', () => {
  // each pass leaves its C-5 ringing in the background, as IT plays it; the rows after the seam
  // replay until the voice that crossed it has warned (17 rows after its note, on the third pass)
  const s = mono([sine({ nna: 'continue' })], { 0: { note: 'C-5', instrument: 0 }, 1: { note: 'G-5', instrument: 0 }, 2: { note: '^^' }, 7: { fx: 'B00' } }, 8);
  const r = analyzeSongCore(s, { trace: true });
  assert.deepEqual(r.warnings.map((w) => `O${w.order} r${w.row} ${w.code} ${w.message}`), [
    'O0 r0 pileup ch0: voices pile up: 1 ring on as this loop starts, 2 after one more pass; each pass leaves another that never ends (new note action continue) (across the seam from O0 r7)',
    'O0 r1 seam ch0: background voice (new note action continue) of a looped sample rings across the seam from O0 r7 unattended for more than 16 rows']);
  assert.deepEqual(r.timeline.filter((t) => t.row === 7).map((t) => t.background[0].length), [1, 2]);
});

test('pitch and filter envelopes are reported as not simulated; --allow-partial accepts them by name', () => {
  const pitched = { points: [[0, 24], [6, 0]] };
  assert.deepEqual(lintOf([sine({ pitchenv: pitched })], { 0: { note: 'C-5', instrument: 0 }, 2: { note: '^^' } }).limitations,
    ['Pitch envelope (samples[0]) is not simulated: clash checks use the written note.']);
  assert.deepEqual(lintOf([sine({ pitchenv: { ...pitched, filter: true } })], { 0: { note: 'C-5', instrument: 0 }, 2: { note: '^^' } }).limitations,
    ['Filter envelope (samples[0]) is not simulated: the filter may quieten what the lint counts as sounding.']);
  assert.deepEqual(lintOf([sine({ pitchenv: { points: [[0, 0], [6, 0]] }, panenv: { points: [[0, -32], [6, 32]] } })], { 0: { note: 'C-5', instrument: 0 }, 2: { note: '^^' } }).limitations, []);
  const dir = fs.mkdtempSync(path.join(fs.realpathSync(process.env.TMPDIR ?? '/tmp'), 'cozy-lint-ins-'));
  try {
    const file = path.join(dir, 'pitch.json');
    fs.writeFileSync(file, JSON.stringify(mono([sine({ pitchenv: pitched })], { 0: { note: 'C-5', instrument: 0 }, 2: { note: '^^' } })));
    const lint = (...args) => spawnSync(process.execPath, [path.join(ROOT, 'tools/lint.js'), file, '--strict', ...args], { encoding: 'utf8' });
    assert.equal(lint().status, 1);
    const allowed = lint('--allow-partial', 'pitchenv');
    assert.equal(allowed.status, 0, allowed.stdout + allowed.stderr);
    assert.match(allowed.stdout, /PARTIAL: Pitch envelope \(samples\[0\]\) is not simulated: clash checks use the written note\. \(allowed: checked by render\)/);
    assert.equal(lint('--allow-partial', 'filterenv').status, 1);
    assert.equal(lint('--allow-partial', 'pitch').status, 2);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

// ---- The bound on background voices ----------------------------------------------------------

// Every row a new note on all 32 channels, NNA continue, a looping envelope that never lets one go:
// as long as admission allows (16384 rows at speed 2 and tempo 255, 321 s).
const NAMES = ['C-', 'C#', 'D-', 'D#', 'E-', 'F-', 'F#', 'G-', 'G#', 'A-', 'A#', 'B-'];
const hostile = (extra = {}) => ({ title: 'hostile', bpm: 255, ticks: 2, ...extra,
  samples: [{ name: 'pad', synth: { wave: 'saw' }, instrument: { nna: 'continue', volenv: { points: [[0, 64], [3, 20], [6, 64]], loop: [0, 2] } } }],
  patterns: [{ rows: 256, channels: Array.from({ length: 32 }, (_, c) => Object.fromEntries(Array.from({ length: 256 }, (_, r) => [r, { note: `${NAMES[(r + c) % 12]}${4 + (c % 3)}`, instrument: 0 }]))) }],
  order: Array(64).fill(0) });
// The clash-heavy song tests/hosted.test.js admits (no instruments), for the wall clock.
const clashing = () => ({ title: 'clashing', bpm: 255, ticks: 1, samples: [sine()], order: Array(64).fill(0),
  patterns: [{ rows: 256, channels: Array.from({ length: 32 }, (_, c) => Object.fromEntries(Array.from({ length: 256 }, (_, r) => [r, { note: ['C-5', 'C#5', 'D-5'][(c % 2) * (1 + (r % 2))], instrument: 0 }]))) }] });
const timed = (fn) => { const t = performance.now(); const r = fn(); return [r, performance.now() - t]; };

test('background voices stay bounded: a hostile song is admitted inside the work bound and the wall clock', () => {
  const [ref, refMs] = timed(() => admitSong(clashing()));
  assert.equal(ref.ok, true);
  const [r, ms] = timed(() => admitSong(hostile()));
  assert.deepEqual(r.errors, []);
  assert.equal(r.ok, true);
  const m = r.report.metrics;
  assert.equal(m.backgroundVoices, MAX_BACKGROUND_VOICES);
  assert.equal(m.maxPitchedVoices, 32 + MAX_BACKGROUND_VOICES);
  // every tick simulates at most the channels and the background voices
  const ticks = 16384 * 2;
  assert.ok(m.voiceTicks <= ticks * (32 + MAX_BACKGROUND_VOICES), `${m.voiceTicks} voice ticks`);
  assert.ok(ticks * 32 <= POLICY.maxAnalysisWork, 'inside the admission work bound');
  assert.ok(r.report.limitations.includes(`More than ${MAX_BACKGROUND_VOICES} background voices sounded at once: the quietest were left out of the simulation (IT keeps up to 256 voices).`));
  assert.ok(r.report.warnings.length <= POLICY.maxAnalysisWarnings);
  assert.ok(ms < Math.max(2.5 * refMs, 2000), `${Math.round(ms)} ms; the clash-heavy song without instruments took ${Math.round(refMs)} ms`);
});

// (the same song looping back with B00 at its very end: the rows after the seam replay a whole pass)
const looping = () => { const s = hostile(); const p = s.patterns[0]; s.patterns.push({ rows: 256, channels: p.channels.map((ch, c) => (c ? ch : { ...ch, 255: { ...ch[255], fx: 'B00' } })) }); s.order[63] = 1; return s; };
for (const [name, make] of [['an adaptive hostile song', () => hostile({ adaptive: { layers: [{ name: 'all', channels: [0], above: 0 }], sections: { a: [0, 31], b: [32, 63] }, loop: 'a' } })],
  ['a hostile song that loops', looping]]) test(`background voices do not multiply what the analysis keeps per row: ${name} in a 64 MB heap`, () => {
  const s = make();
  const admit = new URL('../tools/hosted/admit.js', import.meta.url).href;
  const code = `import fs from 'node:fs'; import { admitSong } from ${JSON.stringify(admit)};
    const r = admitSong(JSON.parse(fs.readFileSync(0, 'utf8')));
    process.stdout.write(JSON.stringify({ ok: r.ok, errors: r.errors, bg: r.report?.metrics.backgroundVoices }));`;
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('NODE_')));
  const child = spawnSync(process.execPath, ['--max-old-space-size=64', '--input-type=module', '-e', code], { input: JSON.stringify(s), encoding: 'utf8', timeout: 120_000, env });
  assert.equal(child.status, 0, child.stderr.slice(-2000));
  assert.deepEqual(JSON.parse(child.stdout), { ok: true, errors: [], bg: MAX_BACKGROUND_VOICES });
});

// ---- Review round: loops that pile voices up, long tails past the end, restarts --------------

// libopenmpt's count of voices playing on row 4 of each pass, playing `passes` times.
async function voicesPerPass(s, passes) {
  const lib = await (await import('../player/vendor/chiptune3/libopenmpt.worklet.js')).default();
  const bytes = build(s), p = lib._malloc(bytes.length);
  lib.HEAPU8.set(bytes, p);
  const m = lib._openmpt_module_create_from_memory(p, bytes.length, 0, 0, 0);
  lib._free(p);
  lib._openmpt_module_set_repeat_count(m, passes - 1);
  const l = lib._malloc(64), r = lib._malloc(64), out = [];
  let last = -1;
  for (let n; (n = lib._openmpt_module_read_float_stereo(m, RATE, 16, l, r));) {
    const row = lib._openmpt_module_get_current_row(m);
    if (row === 4 && last !== 4) out.push(lib._openmpt_module_get_current_playing_channels(m));
    last = row;
  }
  lib._free(l); lib._free(r);
  lib._openmpt_module_destroy(m);
  return out;
}

test('a loop whose voices pile up every pass warns, and lint --strict fails it', async () => {
  // one looped C-5 at row 0, B00 at row 7: libopenmpt plays one more voice every pass
  const loop = (instrument) => mono([sine(instrument)], { 0: { note: 'C-5', instrument: 0 }, 7: { fx: 'B00' } }, 8);
  const sim = (s) => { const r = analyzeSongCore(s, { trace: true }); return { r, counts: r.timeline.filter((t) => t.row === 4).map((t) => (t.voices[0] ? 1 : 0) + t.background[0].length) }; };
  const cont = loop({ nna: 'continue' });
  assert.deepEqual(await voicesPerPass(cont, 6), [1, 2, 3, 4, 5, 6]);
  const { r, counts } = sim(cont);
  assert.ok(counts.length >= 2, 'the walk and at least one replayed pass');
  assert.deepEqual(counts, [1, 2, 3, 4, 5, 6].slice(0, counts.length));
  assert.deepEqual(r.warnings.filter((w) => w.code === 'pileup').map((w) => w.message),
    ['ch0: voices pile up: 1 ring on as this loop starts, 2 after one more pass; each pass leaves another that never ends (new note action continue) (across the seam from O0 r7)']);
  const dir = fs.mkdtempSync(path.join(fs.realpathSync(process.env.TMPDIR ?? '/tmp'), 'cozy-lint-loop-'));
  try {
    fs.writeFileSync(path.join(dir, 'loop.json'), JSON.stringify(cont));
    assert.equal(spawnSync(process.execPath, [path.join(ROOT, 'tools/lint.js'), path.join(dir, 'loop.json'), '--strict'], { encoding: 'utf8' }).status, 1);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  // NNA cut, or an envelope that ends the old voice (in the pass or a pass later): the count holds, nothing piles up
  for (const [instrument, want] of [[{ nna: 'cut' }, [1, 1, 1, 1]], [{ nna: 'continue', volenv: { points: [[0, 64], [30, 0]] } }, [1, 1, 1, 1]],
    [{ nna: 'continue', volenv: { points: [[0, 64], [100, 0]] } }, [1, 2, 2, 2]]]) {
    const s = loop(instrument);
    assert.deepEqual(await voicesPerPass(s, 4), want, JSON.stringify(instrument));
    const got = sim(s);
    assert.deepEqual(got.counts, want.slice(0, got.counts.length), JSON.stringify(instrument));
    assert.ok(!got.r.warnings.some((w) => w.code === 'pileup'), JSON.stringify(instrument));
  }
});

test('a note whose envelope ends long after the song ends warns with how long it rings', async () => {
  // a 32-row pad released on row 1, its volume envelope reaching 0 on tick 9999: still loud seven seconds after the end
  const pad = mono([sine({ volenv: { points: [[0, 64], [9999, 0]] } })], { 0: { note: 'C-5', instrument: 0 }, 1: { note: '==' } });
  assert.deepEqual(analyzeSongCore(pad).warnings.map((w) => `r${w.row} ${w.code} ${w.message}`),
    ['r31 end ch0: looped sample rings 1635 rows (196.1 s) past song end before it falls silent; end it sooner or write a cut']);
  const long = await renderModule(build(pad), { rate: RATE, maxFrames: RATE * 10, end: 'ring-out', tailSeconds: 7 });
  const tail = rowRms(long.left.subarray(long.stats.endFrame), long.stats.tailFrames);
  assert.ok(tail.at(-2) > 0.5 * FULL, `7 s after the end: ${(tail.at(-2) / FULL).toFixed(2)} of full`);
  // envelopes reaching 0 on tick 300 and 260: 108 ticks (18 rows) and 68 ticks (12 rows) after the
  // song's 192; the lint warns past 16 rows, and the render's tail lasts as long, within a row
  for (const [end, rows, warns] of [[300, 18, true], [260, 12, false]]) {
    const s = mono([sine({ volenv: { points: [[0, 64], [end, 0]] } })], { 0: { note: 'C-5', instrument: 0 } });
    const w = analyzeSongCore(s).warnings;
    if (warns) assert.deepEqual(w.map((x) => x.message), [`ch0: looped sample rings ${rows} rows (2.2 s) past song end before it falls silent; end it sooner or write a cut`]);
    else assert.deepEqual(w, []);
    const r = await renderModule(build(s), { rate: RATE, maxFrames: RATE * 10, end: 'ring-out', tailSeconds: 3 });
    const sounding = rowRms(r.left.subarray(r.stats.endFrame), r.stats.tailFrames).filter((v) => v > THRESHOLD).length;
    assert.ok(Math.abs(sounding - rows) <= 1, `envelope to tick ${end}: the render rings ${sounding} rows past the end, the lint counts ${rows}`);
  }
  // a background voice with such a tail warns the same way
  const bg = mono([sine({ nna: 'continue', volenv: { points: [[0, 64], [300, 0]] } })], { 0: { note: 'C-5', instrument: 0 }, 1: { note: 'G-5', instrument: 0 }, 2: { note: '^^' } });
  assert.deepEqual(analyzeSongCore(bg).warnings.map((w) => w.message),
    ['ch0: background voice (new note action continue) of a looped sample rings 18 rows (2.2 s) past song end before it falls silent; end it sooner']);
});

test('an instrument number alone restarts the note after its voice ended, and the restart clashes', async () => {
  // a C-5 pluck silenced by its envelope (tick 12); its instrument number alone on row 8 plays it
  // again under a C#5 on channel 1
  const s = { title: 'restart', bpm: 125, ticks: 6, order: [0],
    samples: [{ name: 'pluck', synth: { wave: 'pluck' }, instrument: { volenv: { points: [[0, 64], [12, 0]] } } }, sine()],
    patterns: [{ rows: 16, channels: [{ 0: { note: 'C-5', instrument: 0 }, 8: { instrument: 0 } }, { 8: { note: 'C#5', instrument: 1 }, 10: { note: '^^' } }] }] };
  const { sim, rendered, off, report } = await compare(s);
  assert.deepEqual(sim, [[0, 1], [8, 9]]);
  assert.deepEqual(rendered, [[0, 1], [8, 9]]);
  assert.deepEqual(off, []);
  assert.deepEqual(report.warnings.map((w) => `r${w.row} ${w.message}`), ['r8 clash: ch0 and ch1, 1 semitones at tick 0; check duration and harmonic intent']);
  // after == or ^^ nothing restarts (and in sample mode the lint plays as before)
  for (const [stop, rows] of [[{ note: '==' }, [[0, 1]]], [{ note: '^^' }, [[0, 0]]]]) {
    const quiet = { ...s, patterns: [{ ...s.patterns[0], channels: [{ ...s.patterns[0].channels[0], 1: stop }, s.patterns[0].channels[1]] }] };
    const got = await compare(quiet);
    assert.deepEqual([got.sim, got.rendered], [rows, rows], JSON.stringify(stop));
  }
});
