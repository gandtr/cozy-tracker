// The X68000 exporter's output played on the X68000 page's engine in Node (tools/opm-run.js: the committed
// player/vendor/ymfm/hbo-ym2151.wasm, the player core on an emulated YM2151 at 4 MHz). No compiler is needed.
// Numbers here are measurements of a render; nobody listened.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { compileOpm } from '../tools/opm-compile.js';
import { loadOpm, loadSong, renderOpmPcm, renderWav, CHIP_RATE } from '../tools/opm-run.js';
import { noteHz } from '../tools/opm.js';

const ROOT = fileURLToPath(new URL('../', import.meta.url));
const FIXTURE = path.join(ROOT, 'tests/fixtures/x68k_paper_kite.json');
const op = (tl, mul = 1) => ({ ar: 31, rr: 15, tl, mul });
const sine = { con: 7, ops: [op(0), op(127), op(127), op(127)] };     // M1 alone: a sine
const sineSong = (rows, channel, extra = {}) => ({ bpm: 125, ticks: 6, order: [0], ...extra,
  samples: [{ name: 'sine', synth: { wave: 'sine' }, x68k: { opm: sine } }], patterns: [{ rows, channels: [channel] }] });
const rmsDb = (x, from = 0, to = x.length) => {
  let sum = 0;
  for (let i = from; i < to; i++) sum += x[i] * x[i];
  return 10 * Math.log10(sum / Math.max(1, to - from) + 1e-14);
};

/**
 * The pitch of a steady tone by autocorrelation: the lag near `periods` periods of `near` Hz (within 3%) where the
 * signal best matches itself, refined by a parabola through its neighbours. Many periods make the lag long, so a
 * fraction of a sample is a fraction of a cent.
 */
function pitchByAutocorrelation(x, rate, near, periods = 20) {
  const mid = periods * rate / near, lo = Math.floor(mid * 0.97), hi = Math.ceil(mid * 1.03), n = x.length - hi - 1;
  assert.ok(n > 4 * rate / near, 'enough signal');
  const r = (lag) => { let s = 0; for (let i = 0; i < n; i++) s += x[i] * x[i + lag]; return s; };
  let best = lo, top = -Infinity;
  for (let lag = lo; lag <= hi; lag++) { const v = r(lag); if (v > top) { top = v; best = lag; } }
  const a = r(best - 1), c = r(best + 1), shift = 0.5 * (a - c) / (a - 2 * top + c);
  return periods * rate / (best + shift);
}

test('an A-5 sounds at 440 Hz within 2 cents on the emulated YM2151 at 4 MHz', async () => {
  const w = await loadOpm();
  const { left, right, peak, ended } = renderOpmPcm(w, compileOpm(sineSong(16, { 0: { note: 'A-5', instrument: 0 } })).hbo, { seconds: 1 });
  assert.equal(left.length, CHIP_RATE);
  assert.ok(peak > 0.1 && peak < 1, `peak ${peak}`);
  assert.equal(ended, false, 'the song loops');
  assert.deepEqual(left.subarray(1000, 1100), right.subarray(1000, 1100), 'centre: both sides alike');
  const hz = pitchByAutocorrelation(left.subarray(CHIP_RATE / 2), CHIP_RATE, 440);   // the second half: the note has settled
  const cents = 1200 * Math.log2(hz / 440);
  assert.ok(Math.abs(cents) < 2, `${hz.toFixed(3)} Hz, ${cents.toFixed(2)} cents`);
  // the measurement itself: a sine of 441 Hz reads 441 Hz
  const ref = Float32Array.from({ length: CHIP_RATE / 2 }, (_, i) => Math.sin(2 * Math.PI * 441 * i / CHIP_RATE));
  assert.ok(Math.abs(pitchByAutocorrelation(ref, CHIP_RATE, 440) - 441) < 0.01);
  // and other notes land where the tuning for the 4 MHz clock puts them
  for (const note of ['C-4', 'F#6']) {
    const x = renderOpmPcm(w, compileOpm(sineSong(16, { 0: { note, instrument: 0 } })).hbo, { seconds: 1 }).left;
    const got = pitchByAutocorrelation(x.subarray(CHIP_RATE / 2), CHIP_RATE, noteHz(note));
    assert.ok(Math.abs(1200 * Math.log2(got / noteHz(note))) < 2, `${note}: ${got.toFixed(2)} Hz for ${noteHz(note).toFixed(2)}`);
  }
});

// J, H, F/E (normal, fine, extra fine) at 125 bpm, speed 6, as libopenmpt plays the same rows in an Impulse Tracker
// module (48 kHz render), in cents above each row's note, one value a tick.
const ARP = [0, 400, 700, 0, 400, 700];
const IT_TICKS = [...ARP, ...ARP,
  62, 94, 62, 0, -63, -94, -63, 0, 62, 94, 62, 0, -63, -94, -63, 0, 62, 94, 62, 0, -63, -94, -63, 0,
  0, 50, 100, 150, 200, 250, 275, 275, 275, 275, 275, 275, 287, 287, 287, 287, 287, 287, 287, 187, 87, -13, -113, -213];

test('effects sound on the engine as libopenmpt plays them in a module, tick by tick', async () => {
  const r = compileOpm(sineSong(12, { 0: { note: 'C-7', instrument: 0, fx: 'J47' }, 1: { fx: 'J47' },
    2: { fx: 'H8F' }, 3: { fx: 'H8F' }, 4: { fx: 'H8F' }, 5: { fx: 'H8F' }, 6: { note: 'C-6', instrument: 0, fx: 'F08' },
    7: { fx: 'FF4' }, 8: { fx: 'FE8' }, 9: { fx: 'E10' }, 10: { note: '^^' } }));
  const x = renderOpmPcm(await loadOpm(), r.hbo, { seconds: 1.3 }).left;
  const T = 16 * (256 - r.nb), got = [];
  for (let t = 0; t < IT_TICKS.length; t++) {
    // rising zero crossings inside the tick, interpolated
    const at = [];
    for (let i = t * T + 41; i < (t + 1) * T - 40; i++) if (x[i - 1] < 0 && x[i] >= 0) at.push(i - 1 + -x[i - 1] / (x[i] - x[i - 1]));
    const hz = (at.length - 1) * CHIP_RATE / (at.at(-1) - at[0]);
    got.push(Math.round(1200 * Math.log2(hz / noteHz(t < 36 ? 'C-7' : 'C-6'))));
  }
  const off = got.map((c, t) => Math.abs(c - IT_TICKS[t]));
  assert.ok(Math.max(...off) <= 6, `cents per tick, the engine against libopenmpt:\n${got.join(' ')}\n${IT_TICKS.join(' ')}`);
});

test('a decaying note keyed again sounds again: the key off and key on of one tick both reach the chip', async () => {
  // a 0.2 s decay, hit every 8 rows: each hit's key off and key on are written in one tick
  const drum = { con: 7, ops: [{ ar: 31, d1r: 14, d1l: 15, rr: 15, tl: 0 }, op(127), op(127), op(127)] };
  const hits = Object.fromEntries(Array.from({ length: 8 }, (_, i) => [i * 8, { note: 'C-4', instrument: 0 }]));
  const song = { bpm: 125, ticks: 6, order: [0], samples: [{ name: 'drum', synth: { wave: 'sine' }, x68k: { opm: drum } }],
    patterns: [{ rows: 64, channels: [hits] }] };
  const x = renderOpmPcm(await loadOpm(), compileOpm(song).hbo, { seconds: 7 }).left;
  const T = 16 * (256 - 178);
  const peak = (k) => { let m = 0; for (let i = k * 48 * T; i < k * 48 * T + 4 * T; i++) m = Math.max(m, Math.abs(x[i])); return m; };
  for (let k = 0; k < 8; k++) assert.ok(peak(k) > 0.5 * peak(0), `hit ${k}: ${peak(k)} against ${peak(0)}`);
  assert.ok(rmsDb(x, 40 * T, 47 * T) < rmsDb(x, 0, 4 * T) - 20, 'and it has decayed before the next');
});

test('the fixture song exports, renders non-silent on every channel and goes round its loop', async () => {
  const song = JSON.parse(fs.readFileSync(FIXTURE, 'utf8'));
  const r = compileOpm(song), w = await loadOpm();
  const { left, right, peak, ended } = renderOpmPcm(w, r.hbo, { seconds: 10 });
  assert.equal(w.hbo_wasm_channels(), 4);
  assert.equal(w.hbo_wasm_is_looping(), 1);
  assert.equal(ended, false);
  assert.ok(w.hbo_wasm_loops() >= 1, `10 s of a ${r.seconds.toFixed(1)} s song: it has looped`);
  assert.ok(peak > 0.2 && peak < 1, `peak ${peak.toFixed(3)}: audible and not clipped`);
  for (let s = 0; s < 10; s++) {
    const db = Math.max(rmsDb(left, s * CHIP_RATE, (s + 1) * CHIP_RATE), rmsDb(right, s * CHIP_RATE, (s + 1) * CHIP_RATE));
    assert.ok(db > -30, `second ${s}: ${db.toFixed(1)} dB`);
  }
  // each channel alone sounds: its notes reached the chip with a patch that makes sound
  for (let c = 0; c < 4; c++) {
    loadSong(w, r.hbo);
    w.hbo_wasm_set_mute(0xff & ~(1 << c));
    let top = 0;
    for (let k = 0; k < 150; k++) {
      w.hbo_wasm_render(2048, CHIP_RATE);
      for (const v of new Float32Array(w.memory.buffer, w.hbo_wasm_out_l(), 2048)) top = Math.max(top, Math.abs(v));
    }
    assert.ok(top > 0.02, `${song.channelnames[c]} alone: peak ${top.toFixed(3)}`);
  }
  w.hbo_wasm_set_mute(0);
});

test('a song that ends plays once and is silent after its release; one that loops goes on', async () => {
  const note = { 0: { note: 'A-5', instrument: 0 }, 6: { note: '==' } };
  const once = compileOpm(sineSong(8, { ...note, 7: { fx: 'B01' } })), w = await loadOpm();
  assert.equal(once.loopTick, null);
  const a = renderOpmPcm(w, once.hbo, { seconds: 4 });
  assert.equal(a.ended, true);
  assert.equal(w.hbo_wasm_playing(), 0);
  assert.ok(rmsDb(a.left, 0, CHIP_RATE / 2) > -30, 'the note sounds');
  assert.ok(rmsDb(a.left, 3 * CHIP_RATE) < -90, 'and nothing after it');
  const b = renderOpmPcm(w, compileOpm(sineSong(8, note)).hbo, { seconds: 4 });
  assert.equal(b.ended, false);
  assert.ok(w.hbo_wasm_loops() >= 3 && rmsDb(b.left, 3 * CHIP_RATE) > -30, 'the looping song still plays in its fourth second');
});

test('an eight-channel song plays on the engine; a hard pan reaches one side only', async () => {
  const channels = Array.from({ length: 8 }, (_, c) => ({ 0: { note: ['C-5', 'E-5', 'G-5', 'B-5', 'D-6', 'F-6', 'A-6', 'C-7'][c], instrument: 0, vol: 'v24' } }));
  const r = compileOpm({ bpm: 125, ticks: 6, order: [0], samples: [{ name: 'sine', synth: { wave: 'sine' }, x68k: { opm: sine } }],
    patterns: [{ rows: 16, channels }] }), w = await loadOpm();
  assert.equal(r.fm, 8);
  const all = renderOpmPcm(w, r.hbo, { seconds: 1 });
  assert.equal(w.hbo_wasm_channels(), 8);
  for (let c = 0; c < 8; c++) assert.ok(w.hbo_wasm_ch_note(c) >= 0, `channel ${c} has a note`);
  assert.ok(all.peak < 1, `eight voices at v24 do not clip: ${all.peak.toFixed(3)}`);
  const one = renderOpmPcm(w, compileOpm(sineSong(16, { 0: { note: 'A-5', instrument: 0 } })).hbo, { seconds: 1 });
  assert.ok(rmsDb(all.left, CHIP_RATE / 2) > rmsDb(one.left, CHIP_RATE / 2) - 9, 'eight quieter voices are about as loud as one');
  const leftOnly = renderOpmPcm(w, compileOpm(sineSong(16, { 0: { note: 'A-5', instrument: 0, fx: 'X00' } })).hbo, { seconds: 1 });
  assert.ok(rmsDb(leftOnly.left, CHIP_RATE / 2) > -30 && rmsDb(leftOnly.right, CHIP_RATE / 2) < -90, 'X00: the left side');
});

test('ADPCM (experimental): a drum sample reaches the engine\'s MSM6258 and sounds', async () => {
  const tone = { name: 'blip', samplerate: 15625, channels: [Array.from({ length: 4000 }, (_, i) => Math.sin(2 * Math.PI * 500 * i / 15625) * (1 - i / 4000))],
    x68k: { adpcm: { rate: 15625 } } };
  const r = compileOpm({ bpm: 125, ticks: 6, order: [0], samples: [tone], patterns: [{ rows: 32, channels: [{ 0: { note: 'C-5', instrument: 0 } }] }] });
  assert.deepEqual([r.fm, r.pcm, r.samples], [0, true, 1]);
  const x = renderOpmPcm(await loadOpm(), r.hbo, { seconds: 1 }).left;
  assert.ok(rmsDb(x, 0, 8000) > -40, `the sample sounds: ${rmsDb(x, 0, 8000).toFixed(1)} dB`);
  const hz = pitchByAutocorrelation(x.subarray(1000, 9000), CHIP_RATE, 500, 5);
  assert.ok(Math.abs(hz - 500) < 5, `its 500 Hz plays at ${hz.toFixed(1)} Hz: the rate is the one asked for`);
  assert.ok(rmsDb(x, 40000) < rmsDb(x, 0, 8000) - 10, 'and it ends');
});

test('a version 2 song (x68kLfo) loads, and its vibrato moves the pitch', async () => {
  const s = (pm, lfo) => ({ ...sineSong(16, { 0: { note: 'A-5', instrument: 0 } }, lfo ? { x68kLfo: lfo } : {}),
    samples: [{ name: 'sine', synth: { wave: 'sine' }, x68k: { opm: sine, ...(pm ? { pm } : {}) } }] });
  const w = await loadOpm();
  const wobble = (hbo) => {
    const x = renderOpmPcm(w, hbo, { seconds: 1 }).left, hz = [];
    for (let k = 4; k < 16; k++) hz.push(pitchByAutocorrelation(x.subarray(k * 3000, k * 3000 + 3000), CHIP_RATE, 440, 4));
    return 1200 * Math.log2(Math.max(...hz) / Math.min(...hz));
  };
  const still = wobble(compileOpm(s(0, null)).hbo), moving = compileOpm(s(7, { lfrq: 200, amd: 0, pmd: 127, wave: 2 }));
  assert.equal(moving.hbo[5], 2);
  assert.ok(still < 3, `no LFO: ${still.toFixed(1)} cents of movement`);
  assert.ok(wobble(moving.hbo) > 50, `PMS 7 at full depth: ${wobble(moving.hbo).toFixed(0)} cents`);
});

test('the engine refuses a file that is not a song, or too large, with a message', async () => {
  const w = await loadOpm();
  assert.throws(() => renderOpmPcm(w, new Uint8Array(64), { seconds: 1 }), /the engine rejected the file/);
  assert.throws(() => loadSong(w, new Uint8Array(w.hbo_wasm_file_max() + 2)), /the song is \d+ bytes; the engine holds 262144/);
  const hbo = compileOpm(sineSong(4, { 0: { note: 'A-5', instrument: 0 } })).hbo;
  assert.throws(() => renderOpmPcm(w, hbo, { seconds: -1 }), /cannot render -1 seconds/);
  assert.throws(() => renderOpmPcm(w, hbo, { seconds: 1, rate: 10 }), /cannot render at 10 Hz/);
  const half = renderOpmPcm(w, hbo, { seconds: 0.5, rate: 48000 });
  assert.equal(half.frames, 24000, 'another rate: the engine resamples');
  assert.ok(Math.abs(pitchByAutocorrelation(half.left.subarray(8000), 48000, 440) - 440) < 1);
});

test('json2opm --wav writes the song once as a stereo WAV at the chip\'s rate, or --seconds of it', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cozy-opm-wav-'));
  const run = (args) => spawnSync(process.execPath, [path.join(ROOT, 'tools/json2opm.js'), ...args], { encoding: 'utf8', cwd: dir });
  try {
    const hbo = path.join(dir, 'x.hbo'), wav = path.join(dir, 'out', 'x.wav');
    const r = run([FIXTURE, hbo, '--wav', wav, '--seconds', '2']);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /x\.wav \(2\.0 s, stereo at 62500 Hz, peak 0\.\d{3}; rendered on the emulated YM2151, not played\)/);
    const b = fs.readFileSync(wav);
    assert.equal(b.toString('latin1', 0, 4) + b.toString('latin1', 8, 16) + b.toString('latin1', 36, 40), 'RIFFWAVEfmt data');
    assert.deepEqual([b.readUInt16LE(20), b.readUInt16LE(22), b.readUInt32LE(24), b.readUInt16LE(34)], [1, 2, 62500, 16], 'PCM, stereo, 62,500 Hz, 16 bits');
    assert.equal(b.length, 44 + 4 * 2 * 62500);
    assert.equal(b.readUInt32LE(40), b.length - 44);
    let peak = 0;
    for (let i = 44; i < b.length; i += 2) peak = Math.max(peak, Math.abs(b.readInt16LE(i)));
    assert.ok(peak > 3000, `not silent: peak ${peak}`);
    // the same bytes as the render helper gives
    const song = compileOpm(JSON.parse(fs.readFileSync(FIXTURE, 'utf8')));
    assert.deepEqual(new Uint8Array(fs.readFileSync(hbo)), song.hbo);
    assert.ok(renderWav(await loadOpm(), song.hbo, { seconds: 2 }).wav.equals(b));
    // without --seconds: the song once
    const whole = run([FIXTURE, hbo, '--wav', wav]);
    assert.equal(whole.status, 0, whole.stderr);
    assert.equal(fs.statSync(wav).size, 44 + 4 * Math.round(song.seconds * 62500));
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
