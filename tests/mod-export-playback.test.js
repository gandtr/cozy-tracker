// Playback regressions for tools/json2mod.js: each case exports the same song
// to IT and MOD and compares what libopenmpt plays (durations, row levels and
// pitches), or checks the MOD cells a ProTracker replayer would act on.
import test from 'node:test';
import assert from 'node:assert/strict';
import { songToMod } from '../tools/json2mod.js';
import { resolveSample } from '../tools/resolve-sample.js';
import { PAL_CLOCK, PERIODS } from '../tools/mod-samples.js';
import itwriter from '../vendor/itwriter/index.js';
import factory from '../player/vendor/chiptune3/libopenmpt.worklet.js';

const lib = await factory();
const RATE = 48000;
const sine = { name: 'sine', synth: { wave: 'sine' } };
const pat = (channels, rows = 64) => ({ rows, channels });
const song = (patterns, extra = {}) => ({ bpm: 125, ticks: 6, samples: [sine], patterns, order: patterns.map((_, i) => i), ...extra });
const itBytes = (s) => new Uint8Array(itwriter({ ...s, samples: s.samples.map(resolveSample) }));

function withModule(bytes, fn) {
  const p = lib._malloc(bytes.length);
  lib.HEAPU8.set(bytes, p);
  const m = lib._openmpt_module_create_from_memory(p, bytes.length, 0, 0, 0);
  lib._free(p);
  try { return fn(m); } finally { lib._openmpt_module_destroy(m); }
}
const duration = (bytes) => withModule(bytes, (m) => lib._openmpt_module_get_duration_seconds(m));
function pcm(bytes) {
  return withModule(bytes, (m) => {
    const N = 1024, l = lib._malloc(N * 4), r = lib._malloc(N * 4), out = [];
    for (let n; (n = lib._openmpt_module_read_float_stereo(m, RATE, N, l, r));) {
      for (let i = 0; i < n; i++) out.push(lib.HEAPF32[l / 4 + i] + lib.HEAPF32[r / 4 + i]);
    }
    lib._free(l); lib._free(r);
    return out;
  });
}
// RMS of the middle of each row (speed 6, tempo 125: 0.12 s per row)
function rowLevels(bytes, rows) {
  const a = pcm(bytes);
  return rows.map((row) => {
    const s = Math.floor((row * 0.12 + 0.04) * RATE), e = Math.floor((row * 0.12 + 0.1) * RATE);
    let ss = 0;
    for (let i = s; i < e; i++) ss += (a[i] || 0) ** 2;
    return Math.sqrt(ss / (e - s));
  });
}
const sameLevels = (s, rows, msg) => {
  // the formats mix at different gains: compare each against its own first row
  const it = rowLevels(itBytes(s), rows), mod = rowLevels(songToMod(s).buffer, rows);
  const rel = (a) => a.map((v) => v / (a[0] || 1));
  const [ri, rm] = [rel(it), rel(mod)];
  rows.forEach((row, i) => assert.ok(Math.abs(ri[i] - rm[i]) < 0.06,
    `${msg}: row ${row} IT ${ri[i].toFixed(3)} MOD ${rm[i].toFixed(3)}`));
};
const sameDuration = (s, msg) => {
  const it = duration(itBytes(s)), mod = duration(songToMod(s).buffer);
  assert.ok(Math.abs(it - mod) < 0.05, `${msg}: IT ${it.toFixed(2)} s, MOD ${mod.toFixed(2)} s`);
};
function cells(m, modOrder, row) {
  const b = m.buffer, base = 1084 + m.order[modOrder] * 1024 + row * 16;
  return [0, 1, 2, 3].map((c) => {
    const o = base + c * 4;
    return { period: ((b[o] & 15) << 8) | b[o + 1], sample: (b[o] & 0xf0) | (b[o + 2] >> 4), cmd: b[o + 2] & 15, param: b[o + 3] };
  });
}

// Paula periods a ProTracker replayer would reach, simulated row by row for
// the commands the exporter writes (notes, 0xy, 1xx/2xx/3xx, E1x/E2x, 4xy,
// EEx, Fxx), playing the order list straight through. An arpeggio past the
// period table reads garbage in ProTracker, so it counts as period 0.
function lowestPeriod(m) {
  const ch = [0, 1, 2, 3].map(() => ({ p: 0, target: 0 }));
  let speed = 6, low = Infinity;
  for (let o = 0; o < m.order.length; o++) {
    for (let row = 0; row < 64; row++) {
      const cs = cells(m, o, row);
      let repeat = 1;
      for (const c of cs) {
        if (c.cmd === 0xf && c.param && c.param < 32) speed = c.param;
        if (c.cmd === 0xe && c.param >> 4 === 0xe) repeat = 1 + (c.param & 15);
      }
      const moves = (speed - 1) * repeat;
      cs.forEach((c, i) => {
        const st = ch[i];
        if (c.period && c.cmd !== 3) st.p = c.period;
        if (c.period && c.cmd === 3) st.target = c.period;
        if (!st.p) return;
        if (c.cmd === 1) st.p -= c.param * moves;
        if (c.cmd === 2) st.p += c.param * moves;
        if (c.cmd === 0xe && c.param >> 4 === 1) st.p -= (c.param & 15) * repeat;
        if (c.cmd === 0xe && c.param >> 4 === 2) st.p += (c.param & 15) * repeat;
        if (c.cmd === 3 && st.target) st.p = st.p > st.target ? Math.max(st.target, st.p - c.param * moves) : Math.min(st.target, st.p + c.param * moves);
        const vib = c.cmd === 4 ? Math.floor(255 * (c.param & 15) / 128) : 0;
        let arp = st.p;
        if (c.cmd === 0 && c.param) {
          const at = PERIODS.findIndex((q) => q <= st.p), k = at + Math.max(c.param >> 4, c.param & 15);
          arp = at < 0 || k >= PERIODS.length ? 0 : PERIODS[k];
        }
        low = Math.min(low, st.p - vib, arp);
      });
    }
  }
  return low;
}
const freqs = (bytes, rows) => {
  const a = pcm(bytes);
  return rows.map((row) => {
    const s = Math.floor((row * 0.12 + 0.04) * RATE), e = Math.floor((row * 0.12 + 0.1) * RATE), z = [];
    for (let i = s + 1; i < e; i++) if (a[i - 1] <= 0 && a[i] > 0) z.push(i - 1 - a[i - 1] / (a[i] - a[i - 1]));
    return RATE * (z.length - 1) / (z.at(-1) - z[0]);
  });
};
const cents = (a, b) => Math.abs(1200 * Math.log2(a / b));

test('pitch slides and vibrato keep Paula at or above period 123', () => {
  const up = song([pat([{ 0: { note: 'C-5', instrument: 0 }, 1: { fx: 'F08' }, 2: { fx: 'F08' }, 3: { fx: 'F08' }, 8: { note: 'C-5', fx: 'H4F' } }])]);
  const m = songToMod(up);
  assert.ok(lowestPeriod(m) >= 123, `lowest period ${lowestPeriod(m)}`);
  // the slide's headroom is planned into the sample, so it still climbs
  const firstSlide = cells(m, 0, 1)[0];
  assert.equal(firstSlide.cmd, 0x1);
  assert.ok(firstSlide.param > 0);
  // fine slides past the top
  const fine = songToMod(song([pat([{ 0: { note: 'C-5', instrument: 0 }, 1: { fx: 'FF8' }, 2: { fx: 'FF8' } }])]));
  assert.ok(lowestPeriod(fine) >= 123);
  // a slide that loses its cell (to a note volume or a song-wide effect) does not move the pitch
  const dropped = songToMod(song([pat([{ 0: { note: 'C-5', instrument: 0, vol: 'v40' }, 1: { note: 'C-5', instrument: 0, vol: 'v20', fx: 'E40' }, 2: { fx: 'F20' } }], 8)]));
  assert.ok(lowestPeriod(dropped) >= 123, `dropped E40 then F20: lowest period ${lowestPeriod(dropped)}`);
  const evicted = songToMod(song([pat([0, 1, 2, 3].map((c) => ({ 0: { note: 'C-5', instrument: 0, fx: 'E40' }, 1: c === 3 ? { fx: 'F20' } : {} })))], { ticks: 5, bpm: 150 }));
  assert.ok(lowestPeriod(evicted) >= 123, `evicted E40 then F20: lowest period ${lowestPeriod(evicted)}`);
  // a pattern delay replays the slide, also when S00 recalls it, and a note volume cannot drop it
  const delayed = songToMod(song([pat([{ 0: { note: 'C-5', instrument: 0 }, 1: { fx: 'F08' } }, { 1: { fx: 'SE2' } }])]));
  assert.ok(lowestPeriod(delayed) >= 123, `F08 under SE2: lowest period ${lowestPeriod(delayed)}`);
  const recalled = songToMod(song([pat([{ 0: { note: 'C-5', instrument: 0 }, 1: { fx: 'F08' }, 2: { fx: 'F08' }, 3: { fx: 'F08' } }, { 1: { fx: 'SE2' }, 2: { fx: 'S00' }, 3: { fx: 'S00' } }], 8)]));
  assert.ok(lowestPeriod(recalled) >= 123, `F08 under SE2/S00: lowest period ${lowestPeriod(recalled)}`);
  const delayRows = (later) => songToMod(song([pat([{ 0: { note: 'C-5', instrument: 0 }, 1: { fx: 'F08' }, 2: { fx: 'F08' } }, { 0: { fx: 'SE2' }, 1: { fx: later }, 2: { fx: later } }], 8)])).samples[0].top;
  assert.equal(delayRows('S00'), delayRows('SE2'), 'S00 recalling a first-row SE2 gets the same slide headroom');
  const contested = songToMod(song([pat([{ 0: { note: 'C-5', instrument: 0 }, 1: { fx: 'E40' }, 2: { fx: 'F40' } }, { 0: { note: 'C-5', instrument: 0, vol: 'v40' }, 1: { note: 'C-5', vol: 'v20', fx: 'SE2' } }], 8)]));
  assert.ok(lowestPeriod(contested) >= 123, `SE2 beside a note volume: lowest period ${lowestPeriod(contested)}`);
  // a tone portamento that loses its cell plays the note outright, and later slides know it
  const glide = songToMod(song([pat([{ 0: { note: 'C-4', instrument: 0, vol: 'v40' }, 1: { note: 'C-5', vol: 'v20', fx: 'G01' }, 2: { fx: 'F08' } }], 8)]));
  assert.ok(lowestPeriod(glide) >= 123, `dropped G01 then F08: lowest period ${lowestPeriod(glide)}`);
});

test('slide headroom follows the sounding pitch through portamento and arpeggio', () => {
  const porta = song([pat([{ 0: { note: 'C-5', instrument: 0 }, 1: { note: 'C-4', fx: 'G01' }, 2: { fx: 'F08' }, 3: { fx: 'F08' } }], 8)]);
  const [it, mod] = [freqs(itBytes(porta), [3]), freqs(songToMod(porta).buffer, [3])];
  assert.ok(cents(it[0], mod[0]) < 30, `slow glide then F08: IT ${it[0].toFixed(1)} Hz, MOD ${mod[0].toFixed(1)} Hz`);
  const arp = songToMod(song([pat([{ 0: { note: 'C-5', instrument: 0 }, 1: { fx: 'F08' }, 2: { fx: 'J0C' }, 3: { fx: 'J0C' } }], 8)]));
  assert.ok(lowestPeriod(arp) >= 123, `arpeggio on a slid pitch: lowest period ${lowestPeriod(arp)}`);
});

test('a break inside a split pattern goes to the next order, not the next chunk', () => {
  sameDuration(song([pat([{ 0: { note: 'C-5', instrument: 0 }, 31: { fx: 'C00' } }], 128), pat([{}])]), 'C00 in a split pattern');
  sameDuration(song([pat([{ 0: { note: 'C-5', instrument: 0 }, 31: { fx: 'C50' } }]), pat([{}], 128)]), 'break into the second chunk');
});

test('a jump and a break on one row land on the jump order at the break row', () => {
  sameDuration(song([pat([{ 0: { note: 'C-5', instrument: 0, fx: 'C0A' } }, { 0: { fx: 'B01' } }]), pat([{}])]), 'C0A + B01');
  const s = song([pat([{ 0: { note: 'C-5', instrument: 0, fx: 'C03' } }, { 0: { fx: 'B02' } }]), pat([{}]), pat([{}])]);
  sameDuration(s, 'C03 + B02');
  const row = cells(songToMod(s), 0, 0), b = row.findIndex((c) => c.cmd === 0xb), d = row.findIndex((c) => c.cmd === 0xd);
  assert.ok(b >= 0 && d > b, `Bxx (channel ${b}) left of Dxx (channel ${d})`);
  assert.deepEqual([row[b].param, row[d].param], [2, 3]);
});

test('rows after a jump, and orders it skips, do not leak their state', () => {
  const s = song([pat([{ 0: { note: 'C-5', instrument: 0, vol: 'v40' }, 1: { fx: 'C00' }, 2: { vol: 'v20' } }]), pat([{ 0: { vol: 'v20' } }])]);
  const first = cells(songToMod(s), 1, 0)[0];
  assert.deepEqual([first.cmd, first.param], [0xc, 20]);
  // order 1 never plays: its cut must not silence order 2, nor its restart revive a cut voice
  sameLevels(song([pat([{ 0: { note: 'C-5', instrument: 0 }, 1: { fx: 'B02' } }], 8), pat([{ 0: { note: '^^' } }], 8), pat([{ 0: { vol: 'v20' } }], 8)]), [0, 2, 3], 'skipped cut');
  sameLevels(song([pat([{ 0: { note: 'C-5', instrument: 0 }, 1: { note: '^^', fx: 'B02' } }], 8), pat([{ 0: { note: 'C-5', instrument: 0 } }], 8), pat([{ 0: { vol: 'v20' } }], 8)]), [0, 2, 3], 'skipped restart');
  // jumping back into an order after a cut: its note (no sample number) still plays
  sameLevels(song([pat([{ 0: { note: 'C-5', instrument: 0, vol: 'v40' }, 1: { fx: 'B02' } }], 8), pat([{ 0: { note: 'C-5' }, 1: { fx: 'B03' } }], 8),
    pat([{ 0: { note: '^^' }, 1: { fx: 'B01' } }], 8), pat([{}], 8)]), [0, 2, 4, 5], 'backward jump after a cut');
  // the loop target keeps what both visits agree on (the sample), and an
  // unknown pitch never lets a slide run below the floor
  const keep = song([pat([{ 0: { note: 'C-5', instrument: 0 }, 1: { fx: 'B01' } }], 8), pat([{ 0: { note: 'D-5' }, 1: { fx: 'B01' } }], 8)]);
  const [ki, km] = [freqs(itBytes(keep), [2]), freqs(songToMod(keep).buffer, [2])];
  assert.ok(cents(ki[0], km[0]) < 30, `note in the loop target: IT ${ki[0].toFixed(1)} Hz, MOD ${km[0].toFixed(1)} Hz`);
  const climb = songToMod(song([pat([{ 0: { note: 'C-5', instrument: 0 }, 1: { fx: 'B01' } }], 8), pat([{ 0: { fx: 'F08' }, 1: { fx: 'B01' } }], 8)]));
  assert.ok(lowestPeriod(climb) >= 123, `slide in a loop: lowest period ${lowestPeriod(climb)}`);
  const fineClimb = songToMod(song([pat([{ 0: { note: 'C-5', instrument: 0 }, 1: { fx: 'B01' } }], 8), pat([{ 0: { fx: 'FF7' }, 1: { fx: 'B01' } }], 8)]));
  assert.deepEqual([cells(fineClimb, 1, 0)[0].cmd, cells(fineClimb, 1, 0)[0].param], [0, 0], 'a fine slide that climbs on every loop is dropped');
  // an order entered again at a later row plays that visit's cells (here: the other sample)
  const revisit = song([pat([{ 0: { note: 'C-5', instrument: 0, fx: 'C02' }, 4: { note: 'C-4', fx: 'B02' } }], 8),
    pat([{ 2: { note: 'A-5', instrument: 1, fx: 'B00' } }, { 2: { fx: 'C04' } }], 8), pat([{}], 8)], { samples: [sine, { ...sine, name: 'other', synth: { wave: 'square' } }] });
  const [ri, rm] = [freqs(itBytes(revisit), [3]), freqs(songToMod(revisit).buffer, [3])];
  assert.ok(cents(ri[0], rm[0]) < 30, `revisited order: IT ${ri[0].toFixed(1)} Hz, MOD ${rm[0].toFixed(1)} Hz`);
  // two jumps on one row: the later channel's wins, as in IT
  const twoJumps = song([pat([{ 0: { note: 'C-5', instrument: 0 }, 1: { fx: 'B01' } }, { 1: { fx: 'B02' } }], 8),
    pat([{ 0: { note: 'C-1', instrument: 0 }, 1: { fx: 'B00' } }], 8), pat([{ 0: { note: 'D-5', instrument: 0 }, 1: { fx: 'B00' } }], 8)]);
  const [ji, jm] = [freqs(itBytes(twoJumps), [2]), freqs(songToMod(twoJumps).buffer, [2])];
  assert.ok(cents(ji[0], jm[0]) < 30, `B01 then B02 on one row: IT ${ji[0].toFixed(1)} Hz, MOD ${jm[0].toFixed(1)} Hz`);
  // notes in an order that never plays do not widen a sample's range
  const unplayed = song([pat([{ 0: { note: 'C-4', instrument: 0 }, 1: { fx: 'B02' } }], 8), pat([{ 0: { note: 'C-7', instrument: 1 } }], 8), pat([{ 0: { note: 'C-2' } }], 8)],
    { samples: [sine, { ...sine, name: 'other' }] });
  assert.doesNotThrow(() => songToMod(unplayed));
  // a break to row 2 skips the cut on row 0 of the next pattern
  sameLevels(song([pat([{ 0: { note: 'C-5', instrument: 0, vol: 'v40' }, 1: { fx: 'C02' } }], 8), pat([{ 0: { note: '^^' }, 2: { vol: 'v20' } }], 8)]), [0, 2, 3], 'rows skipped by a break');
});

test('song-wide effects never evict each other', () => {
  const g = { note: 'C-5', instrument: 0, fx: 'G02' };
  sameDuration(song([pat([{ 0: g }, { 0: g }, { 0: g }, { 0: g }])], { ticks: 3, bpm: 150 }), 'speed and tempo on a full row');
});

test('the initial speed and tempo do not override the first row', () => {
  sameDuration(song([pat([{ 0: { note: 'C-5', instrument: 0, fx: 'A03' } }, { 0: { fx: 'T96' } }], 8)], { ticks: 4, bpm: 140 }), 'row-zero A03/T96');
  sameDuration(song([pat([{ 0: { note: 'C-5', instrument: 0 } }])], { bpm: undefined }), 'default tempo');
  assert.throws(() => songToMod(song([pat([{ 0: { note: 'C-5', instrument: 0 } }], 8)], { ticks: 32 })), /speed/);
});

test('cuts: a stopped voice stays silent, and a new note returns at the IT volume', () => {
  sameLevels(song([pat([{ 0: { note: 'C-5', instrument: 0, vol: 'v40' }, 1: { note: '^^' }, 2: { vol: 'v40' } }], 8)]), [0, 1, 2, 3], 'volume after a cut');
  sameLevels(song([pat([{ 0: { note: 'C-5', instrument: 0, vol: 'v40' }, 1: { fx: 'SC2' }, 2: { note: 'C-5' } }], 8)]), [0, 2, 3], 'note after SC2');
  sameLevels(song([pat([{ 0: { note: 'C-5', instrument: 0, vol: 'v40' }, 1: { vol: 'v20' }, 2: { note: '^^' }, 3: { note: 'C-5' } }], 8)]), [0, 1, 2, 3], 'note after a cut');
  sameLevels(song([pat([{ 0: { note: 'C-5', instrument: 0 }, 1: { note: '^^' }, 2: { instrument: 0 } }], 8)]), [0, 1, 2, 3], 'sample number after a cut');
  sameLevels(song([pat([{ 0: { note: 'C-5', instrument: 0, vol: 'v40' }, 1: { note: '^^', fx: 'D01' }, 2: { note: 'C-5' } }], 8)]), [0, 2, 3], 'slide on the cut row');
  const glide = song([pat([{ 0: { note: 'C-4', instrument: 0, vol: 'v40' }, 1: { note: '^^' }, 2: { note: 'C-5', fx: 'G01' } }], 8)]);
  const [it, mod] = [freqs(itBytes(glide), [3]), freqs(songToMod(glide).buffer, [3])];
  assert.ok(cents(it[0], mod[0]) < 30, `Gxx after a cut starts the note: IT ${it[0].toFixed(1)} Hz, MOD ${mod[0].toFixed(1)} Hz`);
});

test('volume steps after a slide are written again', () => {
  sameLevels(song([pat([{ 0: { note: 'C-5', instrument: 0, vol: 'v40' }, 1: { fx: 'D01' }, 2: { vol: 'v40' } }], 8)]), [0, 1, 2, 3], 'v40 after D01');
  sameLevels(song([pat([{ 0: { note: 'C-5', instrument: 0, vol: 'v40' }, 1: { vol: 'd4' }, 2: { vol: 'd0' } }], 8)]), [0, 1, 2, 3], 'volume-column slide memory');
  // SE2 replays D01 three times; the v35 after it must be written
  const m = songToMod(song([pat([{ 0: { note: 'C-5', instrument: 0, vol: 'v40' }, 1: { fx: 'D01' }, 2: { vol: 'v35' } }, { 1: { fx: 'SE2' } }], 8)]));
  assert.deepEqual([cells(m, 0, 2)[0].cmd, cells(m, 0, 2)[0].param], [0xc, 35]);
  // at speed 1 IT's D0F still slides (on tick 0): a fine slide carries it
  const d0f = songToMod(song([pat([{ 0: { note: 'C-5', instrument: 0, vol: 'v30' }, 1: { fx: 'D0F' } }], 8)], { ticks: 1 }));
  assert.deepEqual([cells(d0f, 0, 1)[0].cmd, cells(d0f, 0, 1)[0].param], [0xe, 0xbf]);
});

test('IT effect memory is resolved before conversion', () => {
  const ef = songToMod(song([pat([{ 0: { note: 'C-5', instrument: 0 }, 1: { fx: 'E02' }, 2: { fx: 'F00' } }], 8)]));
  assert.equal(cells(ef, 0, 2)[0].cmd, 0x1, 'F00 reuses the shared E/F parameter');
  const vib = songToMod(song([pat([{ 0: { note: 'C-4', instrument: 0, fx: 'H48' }, 1: { note: 'C-5', fx: 'H00' }, 2: { fx: 'H48' } }], 8)]));
  assert.equal(cells(vib, 0, 1)[0].param, cells(vib, 0, 2)[0].param, 'H00 rescales the remembered depth at the new period');
  const a = { name: 'a', samplerate: PAL_CLOCK / 127, channels: [Array(4096).fill(0.5)] };
  const b = { ...a, name: 'b', samplerate: 4 * PAL_CLOCK / 127 };
  const off = songToMod({ ...song([pat([{ 0: { note: 'C-5', instrument: 0, fx: 'O04' }, 1: { note: 'C-5', instrument: 1, fx: 'O00' } }], 8)]), samples: [a, b] });
  assert.deepEqual([cells(off, 0, 1)[0].cmd, cells(off, 0, 1)[0].param], [0x9, 1], 'O00 rescales the remembered offset for the new sample');
});

test('tone portamento measures later slides from the playing pitch', () => {
  // C-4 (254) toward C-5 (127): half a semitone per tick is 7 at 254, then 6 at 219
  const s = song([pat([{ 0: { note: 'C-4', instrument: 0 }, 1: { note: 'C-5', fx: 'G08' }, 2: { fx: 'G08' } }], 8)]);
  const m = songToMod(s);
  assert.deepEqual([cells(m, 0, 1)[0], cells(m, 0, 2)[0]].map((c) => [c.cmd, c.param]), [[3, 7], [3, 6]]);
  const [it, mod] = [freqs(itBytes(s), [2, 3]), freqs(m.buffer, [2, 3])];
  it.forEach((f, i) => assert.ok(cents(f, mod[i]) < 30, `row ${i + 2}: IT ${f.toFixed(1)} Hz, MOD ${mod[i].toFixed(1)} Hz`));
});

test('zero-amount fine slides and SC0/SD0 keep their IT meaning', () => {
  // (SD0 before the cut: a delayed note after a cut plays on tick 0, see mod-export-flow.test.js)
  const m = songToMod(song([pat([{ 0: { note: 'C-5', instrument: 0 }, 1: { fx: 'FF0' }, 2: { note: 'C-5', instrument: 0, fx: 'SD0' }, 3: { fx: 'SC0' } }], 8)]));
  assert.deepEqual([cells(m, 0, 1)[0].cmd, cells(m, 0, 1)[0].param], [0, 0]);
  assert.deepEqual([cells(m, 0, 2)[0].cmd, cells(m, 0, 2)[0].param], [0xe, 0xd1]);
  assert.deepEqual([cells(m, 0, 3)[0].cmd, cells(m, 0, 3)[0].param], [0xe, 0xc1]);
});

test('loops: odd and tiny loops stay real loops; ping-pong unfolds; oversize fails loudly', () => {
  const raw = (n, loop) => ({ name: 'raw', samplerate: PAL_CLOCK / 127, channels: [Array.from({ length: n }, (_, i) => Math.sin(i))], loop });
  const one = (s, notes = ['C-5']) => songToMod({ ...song([pat([Object.fromEntries(notes.map((n, r) => [r, { note: n, instrument: 0 }]))], 8)]), samples: [s] });
  const odd = one(raw(5, { start: 2, end: 5 })).samples[0];
  assert.equal(odd.loopLength % 2, 0);
  assert.ok(odd.loopLength >= 4, `loop length ${odd.loopLength}`);
  // a two-frame loop is played twice over, not padded with whatever follows it
  const two = one({ name: 'two', samplerate: PAL_CLOCK / 127, channels: [[0, 0, 1, -1, 0, 0, 0, 0]], loop: { start: 2, end: 4 } }).samples[0];
  assert.deepEqual([...two.data.subarray(two.loopStart, two.loopStart + two.loopLength)], [127, -127, 127, -127]);
  // a ping-pong loop keeps IT's pitch (its end frame plays twice)
  const N = 8, pp = song([pat([{ 0: { note: 'C-5', instrument: 0 } }], 8)], {
    samples: [{ name: 'pp', samplerate: PAL_CLOCK / 508, channels: [Array.from({ length: N }, (_, i) => Math.sin(2 * Math.PI * i / N))], loop: { start: 0, end: N, pingpong: true } }],
  });
  const [it, mod] = [freqs(itBytes(pp), [1]), freqs(songToMod(pp).buffer, [1])];
  assert.ok(cents(it[0], mod[0]) < 10, `ping-pong: IT ${it[0].toFixed(1)} Hz, MOD ${mod[0].toFixed(1)} Hz`);
  const sus = one({ ...raw(64), susloop: { start: 16, end: 48 } });
  assert.ok(sus.samples[0].loopLength > 0 && [...sus.warnings.keys()].some((k) => /sustain loop/.test(k)), 'a sustain loop becomes the loop, and says so');
  // a 33-semitone span pins the top note, so the planner cannot lower the rate
  const wide = ['D#2', 'C-5'];
  assert.throws(() => one(raw(140000, { start: 135000, end: 140000 }), wide), /bytes/);
  assert.throws(() => one(raw(140000), wide), /bytes/);
});

// The exporter's approximations.
test('a pattern loop that would cross a 64-row split moves the split to its start', () => {
  const ch = { 0: { note: 'C-5', instrument: 0 }, 50: { note: 'C-5', instrument: 0 }, 70: { note: 'C-5', instrument: 0 }, 100: { note: 'C-5', instrument: 0 } };
  const s = song([pat([ch, { 50: { fx: 'SB0' }, 80: { fx: 'SB2' } }], 128)]);
  const m = songToMod(s);
  assert.ok(![...m.warnings.keys()].some((w) => /pattern loop/.test(w)), [...m.warnings.keys()].join('\n'));
  assert.equal(m.order.length, 3, 'rows 0-49, 50-113, 114-127');
  assert.deepEqual([cells(m, 0, 49).some((c) => c.cmd === 0xd && c.param === 0), cells(m, 1, 0)[1], cells(m, 1, 30)[1]].map((c) => c.cmd ? [c.cmd, c.param] : c),
    [true, [0xe, 0x60], [0xe, 0x62]]);
  sameDuration(s, 'SB0 at row 50, SB2 at row 80');
  // a loop longer than 64 rows still can't be kept
  const long = songToMod(song([pat([ch, { 10: { fx: 'SB0' }, 90: { fx: 'SB1' } }], 128)]));
  assert.ok([...long.warnings.keys()].some((w) => /pattern loop \(SBx\) over 64 rows: dropped/.test(w)));
});

test('D0F and DF0 at speed over 1: exact when IT\'s first-tick step reaches 0 or 64', () => {
  const d0f = (v, fx) => songToMod(song([pat([{ 0: { note: 'C-5', instrument: 0, vol: `v${v}` }, 1: { fx }, 2: { vol: 'v30' } }], 8)]));
  const low = d0f(12, 'D0F'), high = d0f(52, 'DF0'), mid = d0f(40, 'D0F');
  assert.deepEqual([cells(low, 0, 1)[0].cmd, cells(low, 0, 1)[0].param], [0xc, 0]);
  assert.deepEqual([cells(high, 0, 1)[0].cmd, cells(high, 0, 1)[0].param], [0xc, 64]);
  for (const m of [low, high]) assert.ok(![...m.warnings.keys()].some((w) => /D0F|DF0/.test(w)));
  sameLevels(song([pat([{ 0: { note: 'C-5', instrument: 0, vol: 'v12' }, 1: { fx: 'D0F' }, 3: { vol: 'v40' } }], 8)]), [0, 1, 2, 3], 'D0F from v12');
  // otherwise Axy, a tick late, with IT's volume tracked: the v30 after it is written
  assert.deepEqual([cells(mid, 0, 1)[0].cmd, cells(mid, 0, 1)[0].param], [0xa, 0x0f]);
  assert.ok([...mid.warnings.keys()].some((w) => /D0F: IT also slides on the row's first tick; the MOD reaches each volume a tick later/.test(w)));
  assert.deepEqual([cells(mid, 0, 2)[0].cmd, cells(mid, 0, 2)[0].param], [0xc, 30]);
});

test('rows a visit never plays are converted quietly', () => {
  // order 0 breaks into order 1 at row 32: its row 10 never plays
  const at = (row) => song([pat([{ 0: { note: 'C-5', instrument: 0 }, 1: { fx: 'C20' } }]), pat([{ [row]: { fx: 'X40' } }])]);
  assert.ok(![...songToMod(at(10)).warnings.keys()].some((w) => /panning/.test(w)));
  assert.ok([...songToMod(at(40)).warnings.keys()].some((w) => /panning/.test(w)));
});

test('two visits of one order share its cells from the row where they meet, converted from both states', () => {
  // order 0 (v40) breaks into order 1 at row 16; order 2 (v50) jumps back to order 1 at row 0:
  // order 1's v40 at row 20 needs a Cxx after order 2, none after order 0
  const s = song([pat([{ 0: { note: 'C-5', instrument: 0, vol: 'v40' }, 1: { fx: 'C10' } }]),
    pat([{ 20: { vol: 'v40' }, 40: { fx: 'C00' } }]),
    pat([{ 0: { note: 'C-5', instrument: 0, vol: 'v50' }, 1: { fx: 'B01' } }])]);
  const m = songToMod(s);
  assert.ok(![...m.warnings.keys()].some((w) => /plays some rows twice/.test(w)), [...m.warnings.keys()].join('\n'));
  assert.deepEqual([cells(m, 1, 20)[0].cmd, cells(m, 1, 20)[0].param], [0xc, 40]);
  sameDuration(s, 'two entries into order 1');
});

// Review of the branch.
const loopsCut = (m) => {
  const bad = [];
  for (let p = 0; p < m.patterns; p++) for (let r = 0; r < 64; r++) {
    const cs = [0, 1, 2, 3].map((c) => m.buffer.subarray(1084 + p * 1024 + r * 16 + c * 4)).map((o) => [o[2] & 15, o[3]]);
    if (cs.some(([c, x]) => c === 0xe && x >> 4 === 6 && x & 15) && cs.some(([c]) => c === 0xd || c === 0xb)) bad.push([p, r]);
  }
  return bad;
};
test('a split\'s D00 never lands on a row whose E6x loops back', () => {
  // loops at rows 50-80 and 81-120: a split at 50 would end a 31-row pattern on row 80's E61
  const ch = { 0: { note: 'C-5', instrument: 0 }, 50: { note: 'C-5', instrument: 0 }, 81: { note: 'C-5', instrument: 0 } };
  const s = song([pat([ch, { 50: { fx: 'SB0' }, 80: { fx: 'SB1' }, 81: { fx: 'SB0' }, 120: { fx: 'SB1' } }], 128)]);
  const m = songToMod(s);
  assert.ok(![...m.warnings.keys()].some((w) => /pattern loop/.test(w)), [...m.warnings.keys()].join('\n'));
  assert.deepEqual(loopsCut(m), []);
  assert.equal(m.order.length, 3, 'rows 0-16, 17-80 (64 rows: no D00), 81-127');
  assert.deepEqual([cells(m, 1, 33)[1], cells(m, 1, 63)[1], cells(m, 2, 0)[1], cells(m, 2, 39)[1]].map((c) => [c.cmd, c.param]),
    [[0xe, 0x60], [0xe, 0x61], [0xe, 0x60], [0xe, 0x61]]);
  sameDuration(s, 'loops at 50-80 and 81-120');
  // a pattern shorter than 64 rows can't move its end: the loop on its last row is dropped, and reported
  const short = songToMod(song([pat([{ 0: { note: 'C-5', instrument: 0 } }, { 10: { fx: 'SB0' }, 39: { fx: 'SB1' } }], 40)]));
  assert.deepEqual(loopsCut(short), []);
  assert.ok([...short.warnings.keys()].some((w) => /pattern loop \(SBx\) on the last row of a MOD pattern shorter than 64 rows: dropped/.test(w)));
});

test('a recall of effect memory two meeting visits disagree on is reported, not silently dropped', () => {
  // order 0 (D01) breaks into order 1 at row 16; order 2 (D02) jumps to order 1 at row 0; order 1's D00 at row 20
  const s = song([pat([{ 0: { note: 'C-5', instrument: 0, vol: 'v40', fx: 'D01' }, 1: { fx: 'C10' } }]),
    pat([{ 20: { fx: 'D00' }, 24: { vol: 'v30' }, 40: { fx: 'C00' } }]),
    pat([{ 0: { note: 'C-5', instrument: 0, vol: 'v40', fx: 'D02' }, 1: { fx: 'B01' } }])]);
  const m = songToMod(s);
  assert.ok([...m.warnings.keys()].some((w) => /D00 dropped: it recalls a parameter that differs between the visits reaching this row/.test(w)),
    [...m.warnings.keys()].join('\n'));
  // IT's volume is unknown after it, so the next volume is written
  assert.deepEqual([cells(m, 1, 24)[0].cmd, cells(m, 1, 24)[0].param], [0xc, 30]);
  // a memory both visits agree on still recalls
  const same = songToMod({ ...s, patterns: [s.patterns[0], s.patterns[1], pat([{ 0: { note: 'C-5', instrument: 0, vol: 'v40', fx: 'D01' }, 1: { fx: 'B01' } }])] });
  assert.deepEqual([cells(same, 1, 20)[0].cmd, cells(same, 1, 20)[0].param], [0xa, 0x01]);
});
