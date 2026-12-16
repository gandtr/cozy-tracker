import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { songToMod } from '../tools/json2mod.js';
import { PERIODS, PAL_CLOCK, TOP_NOTE } from '../tools/mod-samples.js';
import { parseMod, checkMod, soundingPeriods } from '../tools/mod-check.js';

const root = new URL('../', import.meta.url);
const sine = { name: 'sine', synth: { wave: 'sine' } };
// eight cycles of the same sine: a whole-sample loop too long to be a single
// waveform, a multi-cycle wave; with modWaveCopies false it is one sample
// (no copies by tuning), for the mapping and effect-slot tests
const pad = { name: 'pad', samplerate: 44100, c5speed: 66976, loop: { start: 0, end: 2048 },
  channels: [Array.from({ length: 2048 }, (_, i) => Math.sin(2 * Math.PI * i / 256))] };
const hit = { name: 'hit', samplerate: 8000, channels: [Array.from({ length: 800 }, (_, i) => Math.sin(i / 3) * (1 - i / 800))] };
const song = (patterns, extra = {}) => ({ bpm: 125, ticks: 6, samples: [sine, hit], patterns, order: patterns.map((_, i) => i), ...extra });
const cell = (b, pattern, row, ch) => {
  const o = 1084 + pattern * 1024 + row * 16 + ch * 4;
  return { period: ((b[o] & 15) << 8) | b[o + 1], sample: (b[o] & 0xf0) | (b[o + 2] >> 4), cmd: b[o + 2] & 15, param: b[o + 3] };
};
const sampleHeader = (b, i) => { const o = 20 + i * 30; return { words: b.readUInt16BE(o + 22), vol: b[o + 25], repStart: b.readUInt16BE(o + 26), repLen: b.readUInt16BE(o + 28) }; };

test('MOD header: title, 31 sample slots, order list and the M.K. tag', () => {
  const { buffer: b } = songToMod(song([{ rows: 64, channels: [{ 0: { note: 'C-5', instrument: 1 } }] }], { title: 'probe' }));
  assert.equal(b.toString('latin1', 0, 5), 'probe');
  assert.equal(b.toString('latin1', 1080, 1084), 'M.K.');
  assert.equal(b[950], 1);
  assert.equal(sampleHeader(b, 5).repLen, 1, 'unused slots are not looped');
  const hdr = sampleHeader(b, 1);
  assert.equal(hdr.repLen, 1);
  const data = 1084 + 1024 + sampleHeader(b, 0).words * 2;
  assert.deepEqual([b[data], b[data + 1]], [0, 0], 'one-shots start with the zero word players idle on');
});

test('notes stay within ProTracker periods and at or above the hardware minimum', () => {
  const ch = {};
  ['D#3', 'C-5', 'A-5', 'C-6', 'B-5'].forEach((n, i) => { ch[i * 4] = { note: n, instrument: 0 }; });
  const { buffer: b, samples } = songToMod(song([{ rows: 64, channels: [ch] }], { samples: [pad, hit] }));
  const periods = [0, 4, 8, 12, 16].map((r) => cell(b, 0, r, 0).period);
  assert.ok(periods.every((p) => PERIODS.includes(p) && p >= PERIODS[TOP_NOTE]), `periods ${periods}`);
  assert.equal(periods[3], PERIODS[TOP_NOTE], 'the highest note gets the highest allowed period');
  // A-5 is 440 Hz: rate / (loop length / periods per loop) at A-5's period
  const s = samples[0], cycles = s.loopLength / (256 * s.plan.ratio);
  const hz = PAL_CLOCK / periods[2] / (s.loopLength / cycles);
  assert.ok(Math.abs(1200 * Math.log2(hz / 440)) < 5, `A-5 plays ${hz.toFixed(2)} Hz`);
  assert.equal(s.loopLength % 2, 0);
});

test('a single-cycle lead over a wide range gets ranged copies, each note in tune and above the minimum', () => {
  const ch = {};
  ['D#3', 'C-5', 'A-5', 'C-6', 'B-5'].forEach((n, i) => { ch[i * 4] = { note: n, instrument: 0 }; });
  const { buffer: b, splits } = songToMod(song([{ rows: 64, channels: [ch] }]));
  assert.equal(splits.length, 1, 'the sine is split');
  const rows = [0, 4, 8, 12, 16].map((r) => cell(b, 0, r, 0));
  assert.ok(rows.every((c) => PERIODS.includes(c.period) && c.period >= PERIODS[TOP_NOTE]), `periods ${rows.map((c) => c.period)}`);
  assert.notEqual(rows[0].sample, rows[3].sample, 'D#3 and C-6 play on different copies');
  assert.deepEqual(checkMod(parseMod(b)).fails, [], 'every note within 3 cents, no images over -37 dB');
});

test('patterns over 64 rows split, and jumps follow the new order numbers', () => {
  const long = { rows: 128, channels: [{ 0: { note: 'C-5', instrument: 0 }, 127: { fx: 'B01' } }] };
  const short = { rows: 32, channels: [{ 0: { note: 'E-5', instrument: 0 } }] };
  const { buffer: b, order } = songToMod(song([short, long]));
  assert.deepEqual(order.length, 3);
  assert.deepEqual({ ...cell(b, order[2], 63, 0), period: 0, sample: 0 }, { period: 0, sample: 0, cmd: 0xb, param: 1 });
  assert.ok([0, 1, 2, 3].some((c) => cell(b, order[0], 31, c).cmd === 0xd), 'a short pattern ends with a pattern break');
});

test('song speed and tempo are written on the first row', () => {
  const { buffer: b } = songToMod(song([{ rows: 64, channels: [{ 0: { note: 'C-5', instrument: 0, fx: 'X80' } }] }], { bpm: 168, ticks: 3 }));
  const fx = [0, 1, 2, 3].map((c) => cell(b, 0, 0, c)).filter((c) => c.cmd === 0xf).map((c) => c.param);
  assert.deepEqual(fx.sort((x, y) => x - y), [3, 168]);
});

test('one effect per cell: note volume beats an effect, effects beat later volume steps', () => {
  const ch = {
    0: { note: 'C-5', instrument: 0, vol: 'v40' }, 8: { note: 'C-5', instrument: 0, vol: 'v40' },
    16: { note: 'E-5', instrument: 0, vol: 'v20', fx: 'J37' }, 17: { vol: 'v18', fx: 'J37' },
    24: { vol: 'v10', fx: 'H42' }, 32: { note: '^^' }, 33: { note: 'G-5' },
  };
  const { buffer: b, warnings } = songToMod(song([{ rows: 64, channels: [ch] }], { samples: [pad, hit] }));
  assert.equal(sampleHeader(b, 0).vol, 40, 'default volume is the most common note volume');
  assert.deepEqual([cell(b, 0, 0, 0).cmd, cell(b, 0, 0, 0).param], [0, 0], 'no Cxx at the default volume');
  assert.deepEqual([cell(b, 0, 16, 0).cmd, cell(b, 0, 16, 0).param], [0xc, 20]);
  assert.deepEqual([cell(b, 0, 17, 0).cmd, cell(b, 0, 17, 0).param], [0x0, 0x37]);
  assert.equal(cell(b, 0, 24, 0).cmd, 0x4);
  assert.deepEqual([cell(b, 0, 32, 0).cmd, cell(b, 0, 32, 0).param], [0xc, 0], 'a cut is volume 0');
  assert.equal(cell(b, 0, 33, 0).sample, 1, 'a note after a cut brings its sample back');
  assert.ok([...warnings.keys()].some((m) => /J dropped for the note volume/.test(m)));
});

test('vibrato depth: ptplayer\'s swing closest to IT\'s at the playing period', () => {
  // Only C-5 is played, so it maps to the top period (127): IT H.8 swings 50
  // cents, 3.7 periods; 4x2 swings 3 periods ((255 x 2) >> 7), 4x3 would swing 5
  const { buffer: b } = songToMod(song([{ rows: 64, channels: [{ 0: { note: 'C-5', instrument: 0 }, 4: { fx: 'H48' } }] }]));
  assert.deepEqual([cell(b, 0, 4, 0).cmd, cell(b, 0, 4, 0).param], [0x4, 0x42]);
});

test('an exported vibrato swings as deep on ptplayer as in the IT', () => {
  // A-6 takes the top period, so A-5 plays at 254. IT H.3 swings 18.75 cents:
  // 4x2 (3 periods, 20.4 cents) rather than 4x1 (1 period, 6.8; depth x period / 520 chose it)
  for (const [fx, param] of [['H43', 0x42], ['H58', 0x54], ['H5C', 0x56]]) {
    const ch = { 0: { note: 'A-5', instrument: 0 }, 16: { note: 'A-6', instrument: 0 } };
    for (let r = 1; r < 13; r++) ch[r] = { fx };
    const { buffer: b } = songToMod(song([{ rows: 64, channels: [ch] }], { samples: [pad, hit] }));
    assert.equal(cell(b, 0, 0, 0).period, 254);
    assert.deepEqual([cell(b, 0, 1, 0).cmd, cell(b, 0, 1, 0).param], [0x4, param], fx);
    const ps = [...soundingPeriods(parseMod(b)).all.get(1)].filter((p) => p > 200);
    const swing = 600 * Math.log2(Math.max(...ps) / Math.min(...ps)), it = 6.25 * (parseInt(fx[2], 16));
    assert.ok(Math.abs(swing - it) < 3, `${fx}: ptplayer swings ${swing.toFixed(1)} cents, IT ${it}`);
  }
});

test('arrangements wider than four channels are refused', () => {
  assert.throws(() => songToMod(song([{ rows: 1, channels: [{}, {}, {}, {}, {}] }])), /4/);
});

test('libopenmpt plays the exported MOD as long as the IT it came from', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cozy-mod-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const ch = {};
  for (let r = 0; r < 96; r += 4) ch[r] = { note: ['C-5', 'E-5', 'G-5'][r % 3], instrument: r % 8 ? 0 : 1, vol: 'v40' };
  const s = song([{ rows: 96, channels: [ch, { 0: { note: 'C-4', instrument: 0 } }] }], { bpm: 150, ticks: 4 });
  const input = path.join(dir, 'song.json');
  fs.writeFileSync(input, JSON.stringify(s));
  const durations = ['it', 'mod'].map((ext) => {
    const out = path.join(dir, `song.${ext}`);
    const made = spawnSync(process.execPath, [`tools/json2${ext}.js`, input, out], { cwd: root, encoding: 'utf8' });
    assert.equal(made.status, 0, made.stderr);
    const info = spawnSync(process.execPath, ['tools/analyze.js', out], { cwd: root, encoding: 'utf8' });
    assert.equal(info.status, 0, info.stderr);
    return JSON.parse(info.stdout).duration;
  });
  assert.ok(Math.abs(durations[0] - durations[1]) < 0.05, `IT ${durations[0]} s, MOD ${durations[1]} s`);
});

test('an IT instrument on a sample (envelopes, NNA) is reported as dropped', () => {
  const ch = { 0: { note: 'C-5', instrument: 0 } };
  const plain = songToMod(song([{ rows: 64, channels: [ch] }], { samples: [sine] }));
  const inst = songToMod(song([{ rows: 64, channels: [ch] }], { samples: [{ ...sine, instrument: { nna: 'continue', volenv: { points: [[0, 64], [10, 0]] } } }] }));
  assert.ok(inst.warnings.has('sine: IT instrument (envelopes, NNA) dropped: a MOD sample has none'));
  assert.ok(![...plain.warnings.keys()].some((w) => /IT instrument/.test(w)));
  assert.ok(Buffer.from(inst.buffer).equals(Buffer.from(plain.buffer)));
});
