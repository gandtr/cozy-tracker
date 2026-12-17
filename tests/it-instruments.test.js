// IT writer options: per-channel initial pan and volume (channelpan, channelvol), Paula's sides
// for the IT preview of a four-channel Amiga song, and IT instruments with envelopes and new note actions
// (samples[i].instrument). Covers the bytes itwriter writes, validation, hosted admission, the
// compile paths, and what libopenmpt plays (silent renders; nobody listens).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import itwriter from '../vendor/itwriter/index.js';
import { resolveSample } from '../tools/resolve-sample.js';
import { validateSong } from '../tools/validate-song.js';
import { admitSong } from '../tools/hosted/admit.js';
import { POLICY } from '../tools/hosted/policy.js';
import { compileSong } from '../player/compile.js';
import { songToMod } from '../tools/json2mod.js';
import { mergeSongs } from '../tools/merge.js';
import factory from '../player/vendor/chiptune3/libopenmpt.worklet.js';

const lib = await factory();
const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const PAULA_PAN = [16, 48, 48, 16]; // left, right, right, left: the layout libopenmpt plays a MOD at
const RATE = 48000, TICK = 0.02; // tempo 125: 20 ms a tick, 0.12 s a row at speed 6
const sine = (extra = {}) => ({ name: 'sine', synth: { wave: 'sine' }, ...extra });
const song = ({ samples = [sine()], channels = [{ 0: { note: 'C-5', instrument: 0 }, 8: { note: '==' } }], ...rest } = {}) =>
  ({ title: 't', bpm: 125, ticks: 6, samples, patterns: [{ rows: 16, channels }], order: [0], ...rest });
const build = (s) => new Uint8Array(itwriter({ ...s, samples: s.samples.map(resolveSample) }));
const view = (b) => new DataView(b.buffer, b.byteOffset, b.byteLength);

// IT header fields (ITTECH offsets)
function header(bytes) {
  const d = view(bytes);
  const ordNum = d.getUint16(0x20, true), insNum = d.getUint16(0x22, true), smpNum = d.getUint16(0x24, true);
  const ptr = (base, n) => Array.from({ length: n }, (_, i) => d.getUint32(base + i * 4, true));
  return {
    ordNum, insNum, smpNum, flags: d.getUint16(0x2C, true),
    pan: [...bytes.slice(0x40, 0x80)], vol: [...bytes.slice(0x80, 0xC0)],
    instruments: ptr(0xC0 + ordNum, insNum), samples: ptr(0xC0 + ordNum + insNum * 4, smpNum),
  };
}
const ascii = (bytes, at, n) => String.fromCharCode(...bytes.slice(at, at + n));
function envelope(bytes, at) {
  const d = view(bytes);
  const n = bytes[at + 1];
  return { flags: bytes[at], loop: [bytes[at + 2], bytes[at + 3]], sustain: [bytes[at + 4], bytes[at + 5]],
    points: Array.from({ length: n }, (_, i) => [d.getUint16(at + 7 + i * 3, true), d.getInt8(at + 6 + i * 3)]) };
}

// libopenmpt: instrument count and the stereo PCM of one play
function play(bytes) {
  const p = lib._malloc(bytes.length);
  lib.HEAPU8.set(bytes, p);
  const m = lib._openmpt_module_create_from_memory(p, bytes.length, 0, 0, 0);
  lib._free(p);
  assert.ok(m, 'libopenmpt loads the module');
  try {
    const instruments = lib._openmpt_module_get_num_instruments(m);
    const N = 1024, l = lib._malloc(N * 4), r = lib._malloc(N * 4), L = [], R = [];
    for (let n; (n = lib._openmpt_module_read_float_stereo(m, RATE, N, l, r));) {
      for (let i = 0; i < n; i++) { L.push(lib.HEAPF32[l / 4 + i]); R.push(lib.HEAPF32[r / 4 + i]); }
    }
    lib._free(l); lib._free(r);
    return { instruments, L, R };
  } finally { lib._openmpt_module_destroy(m); }
}
// RMS and rising zero crossings a second over the middle of a row
const span = (row) => [Math.floor((row * 6 * TICK + 0.03) * RATE), Math.floor((row * 6 * TICK + 0.09) * RATE)];
const rms = (a, row) => { const [s, e] = span(row); let q = 0; for (let i = s; i < e; i++) q += (a[i] || 0) ** 2; return Math.sqrt(q / (e - s)); };
const hz = (a, row) => { const [s, e] = span(row); let z = 0; for (let i = s + 1; i < e; i++) if (a[i - 1] < 0 && a[i] >= 0) z++; return z / ((e - s) / RATE); };

test('without the new fields itwriter writes sample mode, centre pans and full channel volume', () => {
  const h = header(build(song()));
  assert.equal(h.insNum, 0);
  assert.equal(h.flags, 0x0049);
  assert.deepEqual(h.pan, Array(64).fill(32));
  assert.deepEqual(h.vol, Array(64).fill(64));
});

test('channelpan and channelvol set the header per channel; null and missing channels keep the defaults', () => {
  const h = header(build(song({ channelpan: [0, 64, null, 16], channelvol: [32, null, 0] })));
  assert.deepEqual(h.pan.slice(0, 5), [0, 64, 32, 16, 32]);
  assert.deepEqual(h.vol.slice(0, 4), [32, 64, 0, 64]);
  assert.equal(h.insNum, 0, 'pans alone stay in sample mode');
});

test('an instrument on any sample writes instrument mode with one IMPI per sample', () => {
  const s = song({
    samples: [sine({ name: 'plain' }), sine({ name: 'shaped', instrument: {
      nna: 'fade', dct: 'note', dca: 'off', fadeout: 40,
      volenv: { points: [[0, 64], [6, 32], [30, 0]], sustain: [1, 1] },
      panenv: { points: [[0, -32], [10, 32], [20, -32]], loop: [0, 2] },
      pitchenv: { points: [[0, 24], [4, 0]], filter: false },
    } })],
  });
  const bytes = build(s), h = header(bytes);
  assert.equal(h.flags, 0x004D, 'flags gain bit 2 (use instruments)');
  assert.equal(h.insNum, 2);
  assert.equal(h.instruments[1] - h.instruments[0], 554);
  assert.equal(h.samples[0], h.instruments[1] + 554, 'sample headers follow the instruments');
  for (const at of h.samples) assert.equal(ascii(bytes, at, 4), 'IMPS');
  const [plain, shaped] = h.instruments;
  for (const at of h.instruments) assert.equal(ascii(bytes, at, 4), 'IMPI');
  assert.equal(ascii(bytes, shaped + 32, 6), 'shaped');
  // the default instrument: NNA cut, no fadeout, no envelopes, its own sample on every note
  assert.deepEqual([...bytes.slice(plain + 17, plain + 22)], [0, 0, 0, 0, 0]);
  assert.equal(bytes[plain + 24], 128, 'instrument global volume');
  assert.equal(bytes[plain + 25], 0xA0, 'default pan unused: the channel pan holds');
  for (const env of [304, 386, 468]) assert.equal(bytes[plain + env], 0, 'envelope off');
  // NNA fade (3), DCT note (1), DCA off (1), fadeout 40
  assert.deepEqual([...bytes.slice(shaped + 17, shaped + 20)], [3, 1, 1]);
  assert.equal(view(bytes).getUint16(shaped + 20, true), 40);
  for (let n = 0; n < 120; n++) {
    assert.deepEqual([bytes[plain + 64 + n * 2], bytes[plain + 65 + n * 2]], [n, 1]);
    assert.deepEqual([bytes[shaped + 64 + n * 2], bytes[shaped + 65 + n * 2]], [n, 2]);
  }
  assert.deepEqual(envelope(bytes, shaped + 304), { flags: 0x05, loop: [0, 0], sustain: [1, 1], points: [[0, 64], [6, 32], [30, 0]] });
  assert.deepEqual(envelope(bytes, shaped + 386), { flags: 0x03, loop: [0, 2], sustain: [0, 0], points: [[0, -32], [10, 32], [20, -32]] });
  assert.deepEqual(envelope(bytes, shaped + 468), { flags: 0x01, loop: [0, 0], sustain: [0, 0], points: [[0, 24], [4, 0]] });
  const filter = build(song({ samples: [sine({ instrument: { pitchenv: { points: [[0, 0], [9, 32]], filter: true } } })] }));
  assert.equal(filter[header(filter).instruments[0] + 468], 0x81, 'a filter envelope sets bit 7');
});

test('validation refuses malformed pans, volumes and instrument settings', () => {
  const errors = (extra) => validateSong(song(extra)).join('\n');
  assert.equal(errors({ channelpan: [0, 64, null], channelvol: [0, 64] }), '');
  for (const bad of [[], [65], [-1], [1.5], ['32'], Array(65).fill(32), [0, , 64]])
    assert.match(errors({ channelpan: bad }), /channelpan: expected an array of up to 64 integers 0\.\.64 or null/, JSON.stringify(bad));
  assert.match(errors({ channelvol: [70] }), /channelvol/);
  const ins = (instrument) => validateSong(song({ samples: [sine({ instrument })] })).join('\n');
  assert.equal(ins({}), '');
  assert.equal(ins({ volenv: { points: [[0, 0], [9999, 64]], loop: [0, 1], sustain: [1, 1] }, panenv: { points: [[0, -32], [1, 32]] },
    pitchenv: { points: [[0, 32], [5, -32]], filter: true }, nna: 'continue', dct: 'instrument', dca: 'fade', fadeout: 256 }), '');
  assert.match(ins([]), /samples\[0\]\.instrument: expected an object/);
  assert.match(ins({ volenv: { points: [[0, 64]] } }), /volenv\.points: expected 2\.\.25 points/);
  assert.match(ins({ volenv: { points: Array.from({ length: 26 }, (_, i) => [i, 0]) } }), /expected 2\.\.25 points/);
  assert.match(ins({ volenv: { points: [[1, 64], [5, 0]] } }), /points\[0\]: expected \[tick, value\] with tick 0/);
  assert.match(ins({ volenv: { points: [[0, 65], [5, 0]] } }), /value 0\.\.64/);
  assert.match(ins({ panenv: { points: [[0, -33], [5, 0]] } }), /value -32\.\.32/);
  assert.match(ins({ pitchenv: { points: [[0, 0], [10000, 0]] } }), /tick 1\.\.9999/);
  assert.match(ins({ volenv: { points: [[0, 0], [5, 0], [5, 1]] } }), /points\[2\]: ticks must rise/);
  assert.match(ins({ volenv: { points: [[0, 0], [5, 0]], loop: [1, 2] } }), /volenv\.loop: expected \[first, last\]/);
  assert.match(ins({ volenv: { points: [[0, 0], [5, 0]], sustain: [1, 0] } }), /volenv\.sustain/);
  assert.match(ins({ volenv: { points: [[0, 0], [5, 0]], filter: true } }), /only a pitch envelope takes filter/);
  assert.match(ins({ volenv: { points: [[0, 0], [5, 0]], lop: [0, 1] } }), /volenv: unknown key lop/);
  assert.match(ins({ nna: 'stop', dct: 'pitch', dca: 'continue', fadeout: 257 }),
    /nna: expected cut, continue, off, fade[\s\S]*dct: expected off, note, sample, instrument[\s\S]*dca: expected cut, off, fade[\s\S]*fadeout: expected integer 0\.\.256/);
  assert.match(ins({ envelope: {} }), /instrument\.envelope: unknown key/);
  assert.match(validateSong({ ...song(), samples: [{ sid: { wave: 'pulse' }, instrument: {} }] }, { sid: true }).join('\n'),
    /instrument settings are for IT samples/);
});

test('admission bounds envelope points and length by policy, and names only what the lint does not simulate', () => {
  const shaped = (points) => song({ samples: [sine({ instrument: { volenv: { points } } })] });
  const ok = admitSong(shaped([[0, 64], [48, 0]]));
  assert.deepEqual(ok.errors, []);
  assert.equal(ok.policyVersion, 3);
  // Volume envelopes, fadeout and new note actions are simulated; a pitch envelope is not, and says so.
  assert.ok(!ok.report.limitations.some((l) => /envelope/i.test(l)), 'a volume envelope is simulated: no limitation');
  const pitched = admitSong(song({ samples: [sine({ instrument: { pitchenv: { points: [[0, 8], [6, 0]] } } })] }));
  assert.ok(pitched.report.limitations.some((l) => /Pitch envelope .* is not simulated/.test(l)));
  assert.ok(!admitSong(song()).report.limitations.some((l) => /envelope/i.test(l)), 'songs without instruments get no such note');
  const many = Array.from({ length: 6 }, (_, i) => [i * 10, 32]);
  const r = admitSong(shaped(many), { policy: { ...POLICY, maxEnvelopePoints: 5 } });
  assert.equal(r.ok, false);
  assert.match(r.errors.join('\n'), /samples\[0\]\.instrument\.volenv: 6 points \(limit 5\)/);
  const long = admitSong(shaped([[0, 64], [600, 0]]), { policy: { ...POLICY, maxEnvelopeTicks: 500 } });
  assert.match(long.errors.join('\n'), /volenv: ends at tick 600 \(limit 500\)/);
  // past IT's own limits, validation refuses before the policy is consulted
  assert.match(admitSong(shaped(Array.from({ length: 26 }, (_, i) => [i, 0]))).errors.join('\n'), /expected 2\.\.25 points/);
  assert.match(admitSong(song({ channelpan: [99] })).errors.join('\n'), /channelpan/);
});

test('hostile instrument values come back as errors from admission and the hosted compile, never as throws', async () => {
  const hostile = {
    'an invalid point before a valid one': { volenv: { points: [null, [1, 32]] } },
    'an invalid point mid-envelope': { panenv: { points: [[0, 0], 'x', [5, 0]] } },
    'inherited names as instrument keys': JSON.parse('{"constructor": 1, "toString": {}, "valueOf": [], "hasOwnProperty": "x", "__proto__": {"points": 1}}'),
    'inherited names as envelope keys': { volenv: JSON.parse('{"__proto__": {"points": [[0, 1], [1, 2]]}, "constructor": 1}') },
    'thousands of unknown keys': Object.fromEntries(Array.from({ length: 140_000 }, (_, i) => [`k${i}`, 1])),
  };
  for (const [name, instrument] of Object.entries(hostile)) {
    const s = song({ samples: [sine({ instrument })] });
    const v = validateSong(s);
    assert.ok(v.length > 0 && v.length <= 21, `${name}: validateSong lists ${v.length} errors`);
    const a = admitSong(s);
    assert.equal(a.ok, false, name);
    assert.deepEqual(a.errors, v, name);
    const c = await compileSong(s, { mode: 'hosted' });
    assert.equal(c.ok, false, name);
    assert.ok(c.errors.length > 0 && c.it === null, name);
  }
  const many = validateSong(song({ samples: [sine({ instrument: hostile['thousands of unknown keys'] })] }));
  assert.match(many.at(-1), /samples\[0\]\.instrument: more errors not listed/);
  assert.match(validateSong(song({ samples: [sine({ instrument: { volenv: { points: [null, [1, 32]] } } })] })).join('\n'),
    /^samples\[0\]\.instrument\.volenv\.points\[0\]: expected \[tick, value\]/);
  // a song with errors in many instruments is cut short too
  const wide = song({ samples: Array.from({ length: 255 }, () => sine({ instrument: hostile['inherited names as instrument keys'] })) });
  const w = validateSong(wide);
  assert.equal(w.length, 201);
  assert.match(w.at(-1), /^\d+ more errors not listed$/);
});

test('mergeSongs carries channel pan and volume across, B after A, with defaults for the rest', () => {
  const src = (extra) => ({ title: 's', samples: [sine()], patterns: [{ rows: 4, channels: [{ 0: { note: 'C-5', instrument: 0 } }, {}] }], order: [0], ...extra });
  const m = mergeSongs(src({ channelpan: PAULA_PAN }), src({ channelpan: [8, null, 40], channelvol: [48] }));
  assert.deepEqual(m.channelpan, [16, 48, 8, 32]);
  assert.deepEqual(m.channelvol, [64, 64, 48, 64]);
  const plain = mergeSongs(src(), src());
  assert.ok(!('channelpan' in plain) && !('channelvol' in plain), 'no pan or volume without a source');
  // the merged module plays them: A's first channel on Paula's left
  const h = header(build(m));
  assert.deepEqual(h.pan.slice(0, 7), [16, 48, 8, 32, 32, 32, 32]);
  assert.deepEqual(h.vol.slice(0, 4), [64, 64, 48, 64]);
});

test('libopenmpt plays channel pan and channel volume', () => {
  const pan = (p) => { const x = play(build(song({ channelpan: [p] }))); return rms(x.L, 2) / rms(x.R, 2); };
  assert.ok(pan(0) > 1000, 'hard left');
  assert.ok(pan(64) < 0.001, 'hard right');
  assert.ok(Math.abs(pan(16) - 3) < 0.05, `pan 16 plays left three times right (${pan(16)})`);
  assert.ok(Math.abs(pan(32) - 1) < 0.01, 'centre');
  const full = play(build(song())), half = play(build(song({ channelvol: [32] })));
  assert.ok(Math.abs(rms(half.L, 2) / rms(full.L, 2) - 0.5) < 0.02, 'channel volume 32 plays at half level');
});

test('libopenmpt plays a default instrument like the plain sample', () => {
  const plain = play(build(song())), ins = play(build(song({ samples: [sine({ instrument: {} })] })));
  assert.equal(plain.instruments, 0);
  assert.equal(ins.instruments, 1);
  for (const row of [0, 4, 9, 12]) assert.ok(Math.abs(rms(ins.L, row) - rms(plain.L, row)) < 0.002, `row ${row}`);
});

test('libopenmpt plays volume envelopes, sustain release and fadeout', () => {
  // 64 -> 0 over 48 ticks (8 rows): a linear fall
  const fall = play(build(song({ samples: [sine({ instrument: { volenv: { points: [[0, 64], [48, 0]] } } })] })));
  const full = rms(play(build(song())).L, 0);
  const levels = [0, 2, 4, 6, 8].map((r) => rms(fall.L, r) / full);
  for (let i = 1; i < levels.length; i++) assert.ok(levels[i] < levels[i - 1] - 0.15, `falls: ${levels.map((v) => v.toFixed(2))}`);
  assert.ok(levels[4] < 0.01);
  // a sustain point holds 32 until the note off on row 8, then the envelope runs out
  const held = play(build(song({ samples: [sine({ instrument: { volenv: { points: [[0, 64], [6, 32], [12, 0]], sustain: [1, 1] } } })] })));
  for (const row of [2, 5, 7]) assert.ok(Math.abs(rms(held.L, row) / full - 0.5) < 0.03, `row ${row} holds half`);
  assert.ok(rms(held.L, 10) / full < 0.01, 'released after the note off');
  // fadeout counts down from 1024 after the note off: 256 a tick is silent in four ticks
  const fade = (f) => play(build(song({ samples: [sine({ instrument: { fadeout: f } })] })));
  assert.ok(Math.abs(rms(fade(0).L, 10) / full - 1) < 0.01, 'no fadeout: the looped sine keeps ringing past ==');
  assert.ok(rms(fade(256).L, 9) / full < 0.01);
  const slow = rms(fade(32).L, 9) / full; // ticks 6.75..9.75 after the note off: about 1 - 8.25 * 32/1024
  assert.ok(slow > 0.65 && slow < 0.8, `fadeout 32 (${slow.toFixed(3)})`);
  // a volume envelope that ends without a loop starts the fadeout too, with no note off
  const ends = (ins) => play(build(song({ samples: [sine({ instrument: ins })], channels: [{ 0: { note: 'C-5', instrument: 0 } }] })));
  const flat = { points: [[0, 64], [6, 64]] };
  assert.ok(rms(ends({ volenv: flat, fadeout: 64 }).L, 4) / full < 0.01, 'faded after the envelope ends');
  assert.ok(Math.abs(rms(ends({ volenv: flat }).L, 8) / full - 1) < 0.01, 'fadeout 0 holds the last level');
  assert.ok(Math.abs(rms(ends({ volenv: { ...flat, sustain: [1, 1] }, fadeout: 64 }).L, 8) / full - 1) < 0.01, 'a sustain point waits for a note off');
});

test('libopenmpt waits for a running envelope before fading, and a continue voice outlives ==', () => {
  const full = rms(play(build(song())).L, 0);
  const off = (volenv) => play(build(song({ samples: [sine({ instrument: { volenv, fadeout: 256 } })], channels: [{ 0: { note: 'C-5', instrument: 0 }, 2: { note: '==' } }] })));
  const running = off({ points: [[0, 64], [48, 64]] });
  assert.ok(Math.abs(rms(running.L, 5) / full - 1) < 0.02, 'a note off leaves an unlooped envelope running');
  assert.ok(rms(running.L, 9) / full < 0.01, 'the fadeout starts when that envelope ends');
  assert.ok(rms(off({ points: [[0, 64], [48, 64]], loop: [0, 1] }).L, 3) / full < 0.01, 'a looped envelope fades on the note off');
  const nna = (n) => play(build(song({ samples: [sine({ instrument: { nna: n, fadeout: 256 } })],
    channels: [{ 0: { note: 'C-5', instrument: 0 }, 4: { note: 'G-5', instrument: 0 }, 8: { note: '==' } }] })));
  assert.ok(Math.abs(rms(nna('continue').L, 14) / full - 1) < 0.02, 'the continued C-5 rings on after ==');
  assert.ok(rms(nna('fade').L, 10) / full < 0.01, 'fade releases the old voice; == then fades the new one');
});

test('libopenmpt plays pan and pitch envelopes', () => {
  const swing = play(build(song({ samples: [sine({ instrument: { panenv: { points: [[0, -32], [48, 32]] } } })] })));
  const ratio = (row) => rms(swing.L, row) / rms(swing.R, row);
  assert.ok(ratio(0) > 10 && ratio(4) > 0.6 && ratio(4) < 1.4 && ratio(7) < 0.15, `left to right: ${[0, 4, 7].map(ratio)}`);
  // pitch values are half semitones: +24 is an octave up
  const plain = hz(play(build(song())).L, 5);
  const bend = play(build(song({ samples: [sine({ instrument: { pitchenv: { points: [[0, 0], [24, 24], [48, 24]] } } })] })));
  assert.ok(Math.abs(hz(bend.L, 0) / plain - 1) < 0.1, 'starts at the note');
  assert.ok(Math.abs(hz(bend.L, 6) / plain - 2) < 0.1, `an octave up after the envelope (${hz(bend.L, 6) / plain})`);
});

test('libopenmpt plays new note actions: cut stops the old note, continue keeps it under the next', () => {
  const nna = (n) => play(build(song({
    samples: [sine({ instrument: { nna: n } })],
    channels: [{ 0: { note: 'C-5', instrument: 0 }, 4: { note: 'G-5', instrument: 0 } }],
  })));
  const cut = nna('cut'), cont = nna('continue');
  assert.ok(Math.abs(rms(cut.L, 6) / rms(cut.L, 2) - 1) < 0.05, 'one voice after the second note');
  assert.ok(rms(cont.L, 6) / rms(cont.L, 2) > 1.3, 'two voices after the second note');
});

test('json2it and the public and hosted previews build instruments and pans', async (t) => {
  const s = song({ samples: [sine({ instrument: { volenv: { points: [[0, 64], [12, 0]] }, nna: 'continue' } })], channelpan: [8] });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cozy-it-instruments-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(dir, 'song.json'), JSON.stringify(s));
  const r = spawnSync(process.execPath, [path.join(ROOT, 'tools/json2it.js'), path.join(dir, 'song.json'), path.join(dir, 'song.it')], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  const cli = new Uint8Array(fs.readFileSync(path.join(dir, 'song.it')));
  assert.equal(header(cli).insNum, 1);
  assert.equal(header(cli).pan[0], 8);
  assert.deepEqual(cli, build(s));
  for (const mode of ['public', 'hosted']) {
    const c = await compileSong(s, { mode });
    assert.deepEqual(c.errors, [], mode);
    assert.deepEqual(c.it, cli, `${mode} preview matches json2it`);
  }
  const bad = await compileSong(song({ samples: [sine({ instrument: { nna: 'stop' } })] }), { mode: 'hosted' });
  assert.equal(bad.ok, false);
  assert.match(bad.errors.join('\n'), /nna: expected/);
});

test('the MOD export ignores channel pan and instrument settings', () => {
  // A four-channel song with Paula's sides as its IT pans: the MOD is the same with or without the IT-only fields.
  const s = song({ channelpan: PAULA_PAN, samples: [sine({ synth: { wave: 'sine', cycle: 64 } })],
    channels: [{ 0: { note: 'C-5', instrument: 0, vol: 'v48' }, 8: { note: '^^' } }, { 4: { note: 'E-5', instrument: 0 }, 12: { note: '^^' } }, {}, {}] });
  const { channelpan, ...bare } = s;
  const mod = Buffer.from(songToMod(bare).buffer);
  assert.ok(mod.equals(Buffer.from(songToMod(s).buffer)), 'channelpan');
  const shaped = { ...s, samples: s.samples.map((d) => ({ ...d, instrument: { volenv: { points: [[0, 64], [9, 0]] }, nna: 'continue' } })) };
  assert.ok(mod.equals(Buffer.from(songToMod(shaped).buffer)), 'instrument settings');
});
