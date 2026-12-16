// The lint simulation against libopenmpt for a note delay at or past the row's speed (SDx, x >= speed):
// IT never plays its note, instrument or volume column, but its instrument is pending, and the next
// note with no instrument takes that sample, at the channel's volume (or, on a channel with no sample
// yet, that sample's default). tests/mod-export-flow.test.js ("final 1", "final 4", "final 5") shows
// the MOD exporter doing the same. Silent renders only: levels and pitches are measured, not heard.
import test from 'node:test';
import assert from 'node:assert/strict';
import { analyzeSong } from '../tools/song-analysis.js';
import { resolveSample } from '../tools/resolve-sample.js';
import itwriter from '../vendor/itwriter/index.js';
import factory from '../player/vendor/chiptune3/libopenmpt.worklet.js';

const lib = await factory();
const RATE = 48000, ROW = 0.12;   // speed 6, tempo 125
const itBytes = (s) => new Uint8Array(itwriter({ ...s, samples: s.samples.map(resolveSample) }));
function pcm(bytes, repeats = 0) {
  const p = lib._malloc(bytes.length);
  lib.HEAPU8.set(bytes, p);
  const m = lib._openmpt_module_create_from_memory(p, bytes.length, 0, 0, 0);
  lib._free(p);
  try {
    lib._openmpt_module_set_repeat_count(m, repeats);
    const N = 1024, l = lib._malloc(N * 4), r = lib._malloc(N * 4), out = [];
    for (let n; (n = lib._openmpt_module_read_float_stereo(m, RATE, N, l, r));) {
      for (let i = 0; i < n; i++) out.push(lib.HEAPF32[l / 4 + i] + lib.HEAPF32[r / 4 + i]);
    }
    lib._free(l); lib._free(r);
    return out;
  } finally { lib._openmpt_module_destroy(m); }
}
const rms = (a, t0, t1) => {
  const s = Math.floor(t0 * RATE), e = Math.floor(t1 * RATE);
  let ss = 0;
  for (let i = s; i < e; i++) ss += (a[i] || 0) ** 2;
  return Math.sqrt(ss / (e - s));
};
const hz = (a, t0, t1) => {
  const z = [];
  for (let i = Math.floor(t0 * RATE) + 1; i < t1 * RATE; i++) if (a[i - 1] <= 0 && a[i] > 0) z.push(i - 1 - a[i - 1] / (a[i] - a[i - 1]));
  return RATE * (z.length - 1) / (z.at(-1) - z[0]);
};

// A: a looped sine, C-5 at 441 Hz, default volume 64. B: a fifth up (C-5 at 661.5 Hz), default
// volume 32, a 2-second one-shot, so the analysis's voice tells them apart by its finite length.
const A = { name: 'A', samplerate: 22050, channels: [Array.from({ length: 100 }, (_, i) => 0.5 * Math.sin(2 * Math.PI * i / 50))], loop: { start: 0, end: 100 } };
const B = { name: 'B', samplerate: 33075, volume: 32, channels: [Array.from({ length: 66150 }, (_, i) => 0.5 * Math.sin(2 * Math.PI * i / 50))] };
const song = (patterns, extra = {}) => ({ title: 'delay', bpm: 125, ticks: 6, samples: [A, B], patterns, order: patterns.map((_, i) => i), ...extra });
const one = (ch, rows = 8) => song([{ rows, channels: [ch] }]);
const C5 = { A: 441, B: 661.5 };
const cal = rms(pcm(itBytes(one({ 0: { note: 'C-5', instrument: 0, vol: 'v64' } }, 2))), 0.16, 0.22);

// What a row plays: [sample, volume] or 0 for silence, from libopenmpt and from the analysis trace.
function heard(a, row, semi = 0) {
  const level = rms(a, row * ROW + 0.04, row * ROW + 0.1);
  if (level < 0.005) return 0;
  const f = hz(a, row * ROW + 0.02, row * ROW + 0.11) / 2 ** (semi / 12);
  const sample = Object.keys(C5).find((k) => Math.abs(1200 * Math.log2(f / C5[k])) < 30) ?? `${f.toFixed(1)} Hz`;
  return [sample, Math.round(64 * level / cal)];
}
const simulated = (v) => (v && v.volume > 0 ? [Number.isFinite(v.remaining) ? 'B' : 'A', v.volume] : 0);

/** Checks libopenmpt and the analysis against `want`, row by row (null: a row not judged); returns the analysis report. */
function agree(name, s, want, semi = 0) {
  const a = pcm(itBytes(s)), r = analyzeSong(s, { trace: true });
  want.forEach((w, row) => {
    if (w === null) return;
    const it = heard(a, row, semi), sim = simulated(r.timeline[row].voices[0]);
    // IT's level within 2 of the volume (the formats agree to that in final 5); the analysis exactly
    const near = (x) => (w === 0 ? x === 0 : x !== 0 && x[0] === w[0] && Math.abs(x[1] - w[1]) <= 2);
    assert.ok(near(it), `${name}: row ${row}: libopenmpt plays ${JSON.stringify(it)}, want ${JSON.stringify(w)}`);
    assert.deepEqual(sim, w, `${name}: row ${row}: the analysis plays ${JSON.stringify(sim)}, want ${JSON.stringify(w)}`);
  });
  return r;
}
const skipB = { note: 'D-5', instrument: 1, fx: 'SD6' };
const a = (v) => ['A', v], b = (v) => ['B', v];

test('a note delay that never plays leaves its instrument pending for the next note, in the lint as in IT', () => {
  // the trigger: the only instrument is on a delay that never plays; the next note plays it (it used to have "no current sample")
  const t = agree('trigger', one({ 0: { note: 'C-5', instrument: 0, fx: 'SD6' }, 2: { note: 'E-5' } }), [0, 0, a(64), a(64), a(64), a(64)], 4);
  assert.deepEqual(t.warnings.map((w) => w.code), ['delay', 'end'], JSON.stringify(t.warnings));
  assert.equal(t.warnings[0].message, 'ch0: SD6 delays the note beyond this row\'s 6 ticks: IT never plays it; the next note with no instrument takes its instrument');
  // another sample: the next note switches to it at the channel's volume (40, not B's 32), SD9 too
  agree('pending B', one({ 0: { note: 'C-5', instrument: 0, vol: 'v40' }, 2: skipB, 4: { note: 'C-5' } }), [a(40), a(40), a(40), a(40), b(40), b(40)]);
  agree('SD9', one({ 0: { note: 'C-5', instrument: 0 }, 2: { ...skipB, fx: 'SD9' }, 4: { note: 'C-5' } }), [a(64), a(64), a(64), a(64), b(64), b(64)]);
  agree('instrument alone', one({ 0: { note: 'C-5', instrument: 0, vol: 'v40' }, 2: { instrument: 1, fx: 'SD6' }, 4: { note: 'C-5' } }),
    [a(40), a(40), a(40), a(40), b(40), b(40)]);
  // a channel with no sample yet: the pending sample's default, also after a volume alone or a note with no sample
  agree('first', one({ 0: skipB, 2: { note: 'C-5' } }), [0, 0, b(32), b(32), b(32)]);
  agree('two skipped: the last', one({ 0: { note: 'D-5', instrument: 0, fx: 'SD6' }, 1: skipB, 2: { note: 'C-5' } }), [0, 0, b(32), b(32)]);
  agree('a volume alone first', one({ 0: { vol: 'v20' }, 1: skipB, 2: { note: 'C-5' } }), [0, 0, b(32), b(32)]);
  agree('a note with no sample first', one({ 0: { note: 'E-5' }, 1: skipB, 2: { note: 'C-5' } }), [0, 0, b(32), b(32)]);
  // the note's own volume column still sets it
  agree('its own v20', one({ 0: { note: 'C-5', instrument: 0, vol: 'v40' }, 2: skipB, 4: { note: 'C-5', vol: 'v20' } }), [a(40), a(40), a(40), a(40), b(20), b(20)]);
  // an instrument that plays first replaces it, and a delay within the speed plays as before
  agree('A after it', one({ 0: { note: 'C-5', instrument: 0 }, 2: skipB, 3: { instrument: 0 }, 4: { note: 'C-5' } }), Array(6).fill(a(64)));
  const within = agree('SD5 plays', one({ 0: { note: 'C-5', instrument: 0 }, 2: { note: 'C-5', instrument: 1, fx: 'SD5' }, 4: { note: 'C-5' } }),
    [a(64), a(64), null, b(32), b(32), b(32)]);
  assert.ok(!within.warnings.some((w) => w.code === 'delay'));
});

test('a pending instrument lasts through ^^, SCx and the pattern end; an SCx-stopped note stays stopped', () => {
  agree('through ^^', one({ 0: { note: 'C-5', instrument: 0 }, 2: skipB, 3: { note: '^^' }, 4: { note: 'C-5' } }), [a(64), a(64), a(64), 0, b(64), b(64)]);
  agree('through SC1', one({ 0: { note: 'C-5', instrument: 0 }, 2: skipB, 3: { fx: 'SC1' }, 4: { note: 'C-5' } }), [a(64), a(64), a(64), 0, b(64), b(64)]);
  // the skipped instrument alone does not start the stopped note again (one that plays would)
  agree('SC1, then a skipped instrument', one({ 0: { note: 'C-5', instrument: 0 }, 1: { fx: 'SC1' }, 2: { instrument: 1, fx: 'SD6' }, 4: { note: 'C-5' } }),
    [a(64), 0, 0, 0, b(64), b(64)]);
  agree('SC1, then A restarts the stopped note and wins', one({ 0: { note: 'C-5', instrument: 0 }, 2: skipB, 3: { fx: 'SC1' }, 4: { instrument: 0 }, 5: { note: 'C-5' } }),
    [a(64), a(64), a(64), 0, a(64), a(64)]);
  agree('into the next pattern', song([{ rows: 4, channels: [{ 0: { note: 'C-5', instrument: 0 }, 2: skipB }] }, { rows: 4, channels: [{ 0: { note: 'C-5' } }] }]),
    [a(64), a(64), a(64), a(64), b(64), b(64)]);
});

test('a note delay that never plays changes no volume: not its v, nor a volume-column slide', () => {
  agree('v16', one({ 0: { note: 'C-5', instrument: 0 }, 2: { note: 'D-5', instrument: 0, vol: 'v16', fx: 'SD6' }, 4: { note: 'C-5' } }), Array(6).fill(a(64)));
  // the analysis used to slide these (to 60, 20 and 44)
  for (const vol of ['c4', 'd4', 'a4', 'b4'])
    agree(vol, one({ 0: { note: 'C-5', instrument: 0, vol: 'v40' }, 2: { vol, fx: 'SD6' } }), Array(6).fill(a(40)));
  agree('c4 with an instrument', one({ 0: { note: 'C-5', instrument: 0, vol: 'v40' }, 2: { ...skipB, vol: 'c4' }, 4: { note: 'C-5' } }),
    [a(40), a(40), a(40), a(40), b(40), b(40)]);
  // a slide's memory is not set either: c0 on a later row slides by the last one that played (c2: 50 to 60, not 64)
  agree('memory', one({ 0: { note: 'C-5', instrument: 0, vol: 'v40' }, 1: { vol: 'c2' }, 2: { vol: 'c8', fx: 'SD6' }, 3: { vol: 'c0' } }),
    [a(40), null, a(50), null, a(60), a(60)]);
});

test('a pending instrument crosses a loop seam: the rows after it play again with it', () => {
  // P1 cuts its note, skips B and loops to P0, whose bare C-5 has no sample the first time and B after the seam
  const s = song([{ rows: 4, channels: [{ 0: { note: 'C-5' } }] },
    { rows: 4, channels: [{ 0: { note: 'C-5', instrument: 0, vol: 'v40' }, 1: { note: '^^' }, 2: skipB, 3: { fx: 'B00' } }] }]);
  const it = pcm(itBytes(s), 1), heardRows = Array.from({ length: 12 }, (_, r) => heard(it, r));
  assert.deepEqual(heardRows.map((h) => h && h[0]), [0, 0, 0, 0, 'A', 0, 0, 0, 'B', 'B', 'B', 'B'], 'libopenmpt: the second pass plays B');
  assert.ok(Math.abs(heardRows[8][1] - 40) <= 2, `B at the channel's 40: ${heardRows[8][1]}`);
  const r = analyzeSong(s, { trace: true });
  const replay = r.timeline.filter((t) => t.seam);
  assert.ok(replay.length >= 1, 'no voice crosses the seam, but the pending instrument does');
  assert.equal(`${replay[0].order}:${replay[0].row}`, '0:0');
  assert.deepEqual(simulated(replay[0].voices[0]), b(40));
});

test('a voice started from a pending instrument after a seam is checked as one that crossed it', () => {
  // (review case 1) O0 selects a 20 ms one-shot and cuts it; O1 plays a bare C-5 on ch0 (the
  // one-shot, gone at once) and C#5 on a loop on ch1; O2 cuts ch0, leaves the loop pending with SD6
  // and jumps to O1. After the jump the bare C-5 plays the loop, under ch1's C#5.
  const sine = (n) => [Array.from({ length: n }, (_, i) => 0.5 * Math.sin(2 * Math.PI * i / 50))];
  const shot = { name: 'shot', samplerate: 22050, channels: sine(441) };
  const loop = { name: 'loop', samplerate: 33075, channels: sine(100), loop: { start: 0, end: 100 } };
  const s = { title: 'seam', bpm: 125, ticks: 6, samples: [shot, loop], order: [0, 1, 2], patterns: [
    { rows: 4, channels: [{ 0: { note: 'C-5', instrument: 0 }, 1: { note: '^^' } }, {}, {}] },
    { rows: 4, channels: [{ 0: { note: 'C-5' } }, { 1: { note: 'C#5', instrument: 1 }, 3: { note: '^^' } }, {}] },
    { rows: 4, channels: [{ 0: { note: '^^' }, 1: { instrument: 1, fx: 'SD6' } }, {}, { 3: { fx: 'B01' } }] }] };
  // libopenmpt, each channel alone (the other's notes left out), through the jump: Hz per row, 0 silent
  const alone = (keep) => ({ ...s, patterns: s.patterns.map((p) => ({ ...p, channels: p.channels.map((ch, c) => (c === keep || c === 2 ? ch : {})) })) });
  const rows = (keep) => {
    const x = pcm(itBytes(alone(keep)), 1);
    return Array.from({ length: 16 }, (_, r) => (rms(x, r * ROW + 0.04, r * ROW + 0.1) < 0.005 ? 0 : Math.round(hz(x, r * ROW + 0.02, r * ROW + 0.11))));
  };
  const [ch0, ch1] = [rows(0), rows(1)];
  assert.deepEqual(ch0.slice(12), [662, 661, 661, 662], `ch0 plays the loop's C-5 after the jump: ${ch0.join(' ')}`);
  assert.ok(ch0.slice(0, 12).every((f) => f === 0), `and nothing held before it: ${ch0.join(' ')}`);
  assert.deepEqual(ch1.slice(13, 15), [701, 701], `ch1's C#5 over it: ${ch1.join(' ')}`);
  // the analysis replays the rows after the seam until that voice is cut (O2 r0), and hears the clash
  const r = analyzeSong(s, { trace: true });
  assert.deepEqual(r.timeline.filter((t) => t.seam).map((t) => `${t.order}:${t.row}`), ['1:0', '1:1', '1:2', '1:3', '2:0']);
  assert.ok(r.warnings.some((w) => w.code === 'clash' && w.order === 1 && w.row === 1 && /ch0 and ch1, 1 semitones.*across the seam from O2 r3/.test(w.message)),
    JSON.stringify(r.warnings));
});

test('a silent loop that keeps a pending instrument or a stopped note does not spend the seam budget', () => {
  // (review case 2) sections a and b loop on themselves with nothing sounding: a one-row pattern
  // whose instrument is on a delay that never plays, or a note stopped by SC1 on row 0 and a row 1
  // that loops to itself. Section c holds a loop on row 0 and loops on row 1 (B02 and C01): its seam
  // replay must still reach the unattended-note warning.
  const lead = { name: 'lead', synth: { wave: 'sine' } };
  const held = { rows: 2, channels: [{ 0: { note: 'C-5', instrument: 0 } }, { 1: { fx: 'B02' } }, { 1: { fx: 'C01' } }] };
  const pending = (self) => ({ rows: 1, channels: [{ 0: { instrument: 0, fx: 'SD6' } }, { 0: { fx: `B0${self}` } }, {}] });
  const stopped = (self) => ({ rows: 2, channels: [{ 0: { note: 'C-5', instrument: 0, fx: 'SC1' } }, { 1: { fx: `B0${self}` } }, { 1: { fx: 'C01' } }] });
  const make = (idle) => ({ title: 'budget', bpm: 125, ticks: 6, samples: [lead], order: [0, 1, 2],
    patterns: [idle(0), idle(1), held], adaptive: { layers: [], sections: { a: [0, 0], b: [1, 1], c: [2, 2] } } });
  const heldWarning = /^ch0: looped sample rings across the seam from O2 r1 unattended for more than 16 rows/;
  for (const [name, idle] of [['pending instrument', pending], ['stopped note', stopped]]) {
    const r = analyzeSong(make(idle), { trace: true });
    assert.deepEqual(r.errors, [], name);
    assert.ok(r.warnings.some((w) => w.code === 'seam' && w.order === 2 && w.row === 1 && heldWarning.test(w.message)), `${name}: ${JSON.stringify(r.warnings)}`);
    assert.ok(!r.limitations.some((l) => /Seam checks stopped/.test(l)), `${name}: ${r.limitations.join(' / ')}`);
    // each idle loop replays its row once and stops where it comes round in the same state; c replays until it warns
    const replays = r.timeline.filter((t) => t.seam), per = (o) => replays.filter((t) => t.order === o).length;
    assert.deepEqual([per(0), per(1)], [1, 1], `${name}: idle replays`);
    assert.equal(per(2), 16, `${name}: section c's replay`);
  }
  // a crossing voice that changes keeps the replay going: c alone warns the same
  const alone = analyzeSong({ title: 'alone', bpm: 125, ticks: 6, samples: [lead], order: [0],
    patterns: [{ ...held, channels: [held.channels[0], { 1: { fx: 'B00' } }, held.channels[2]] }] });
  assert.deepEqual(alone.errors, []);
  assert.ok(alone.warnings.some((w) => w.code === 'seam' && heldWarning.test(w.message.replace('O0', 'O2'))), JSON.stringify(alone.warnings));
});

test('a SID song has no note delay: its compiler drops SDx and the note plays on the row', () => {
  // the SID driver has no S effects (sid/FORMAT.md); tests/sid-audit.test.js checks the driver agrees
  const sid = { title: 'sid', bpm: 125, ticks: 6, sid: {}, order: [0],
    samples: [{ name: 'lead', sid: { wave: ['pulse'], adsr: [0, 9, 10, 4], pulse: { width: 2048, speed: 0 } } }],
    patterns: [{ rows: 4, channels: [{ 0: { note: 'C-5', instrument: 0, fx: 'SD6' }, 2: { note: 'E-5' } }, {}, {}] }] };
  const r = analyzeSong(sid);
  assert.deepEqual(r.errors, []);
  assert.ok(!r.warnings.some((w) => w.code === 'delay' || w.code === 'sample'), JSON.stringify(r.warnings));
  assert.match(r.notes.join('\n'), /^O0 r0: ch0: SD6 and every other S effect play as if absent/);
});
