// Song flow and note restarts in tools/json2mod.js (the 2026-11-10 audit,
// T1-T3, T5, T6, T9, T10): each case exports one song to IT and MOD and
// compares what libopenmpt plays, or checks the cells and warnings when
// ProTracker cannot play what IT does.
import test from 'node:test';
import assert from 'node:assert/strict';
import { songToMod } from '../tools/json2mod.js';
import { resolveSample } from '../tools/resolve-sample.js';
import { parseMod, modPath } from '../tools/mod-check.js';
import { analyzeSong } from '../tools/song-analysis.js';
import { analyzeSongCore } from '../tools/analysis-core.js';
import { admitSong } from '../tools/hosted/admit.js';
import itwriter from '../vendor/itwriter/index.js';
import factory from '../player/vendor/chiptune3/libopenmpt.worklet.js';

const lib = await factory();
const RATE = 48000, ROW = 0.12, TICK = 0.02;   // speed 6, tempo 125
const sine = { name: 'sine', synth: { wave: 'sine' } };
const square = { name: 'square', synth: { wave: 'square' } };
const pat = (channels, rows = 64) => ({ rows, channels });
const song = (patterns, extra = {}) => ({ bpm: 125, ticks: 6, samples: [sine], patterns, order: patterns.map((_, i) => i), ...extra });
const itBytes = (s) => new Uint8Array(itwriter({ ...s, samples: s.samples.map(resolveSample) }));
const warned = (m, re) => [...m.warnings.keys()].some((w) => re.test(w));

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
const cents = (a, b) => Math.abs(1200 * Math.log2(a / b));
// RMS of the middle of each row, against the row's own first listed row (the formats mix at different gains)
function sameLevels(s, rows, msg) {
  const level = (bytes) => { const a = pcm(bytes); return rows.map((r) => rms(a, r * ROW + 0.04, r * ROW + 0.1)); };
  const rel = (x) => x.map((v) => v / (x[0] || 1));
  const [it, mod] = [rel(level(itBytes(s))), rel(level(songToMod(s).buffer))];
  rows.forEach((row, i) => assert.ok(Math.abs(it[i] - mod[i]) < 0.06, `${msg}: row ${row} IT ${it[i].toFixed(3)} MOD ${mod[i].toFixed(3)}`));
}
function sameDuration(s, msg) {
  const it = duration(itBytes(s)), mod = duration(songToMod(s).buffer);
  assert.ok(Math.abs(it - mod) < 0.05, `${msg}: IT ${it.toFixed(2)} s, MOD ${mod.toFixed(2)} s`);
}
// The rows libopenmpt plays, through `repeats` repeats of the song: "order:row" (xN for a
// row lasting N rows' time), MOD orders and rows mapped back to the IT's (json2mod's orderMap, starts)
function rowTrace(bytes, repeats, map = (o, r) => [o, r]) {
  return withModule(bytes, (m) => {
    lib._openmpt_module_set_repeat_count(m, repeats);
    const N = 240, l = lib._malloc(N * 4), r = lib._malloc(N * 4), out = [];
    for (let frames = 0, n; frames < 120 * RATE && (n = lib._openmpt_module_read_float_stereo(m, RATE, N, l, r)); frames += n) {
      const at = map(lib._openmpt_module_get_current_order(m), lib._openmpt_module_get_current_row(m)).join(':'), last = out.at(-1);
      if (last?.[0] === at) last[1] += n; else out.push([at, n]);
    }
    lib._free(l); lib._free(r);
    return out.map(([at, n]) => (Math.round(n / (ROW * RATE)) > 1 ? `${at}x${Math.round(n / (ROW * RATE))}` : at)).join(' ');
  });
}
function modRows(m, s, repeats) {
  const back = [];
  s.order.forEach((p, i) => m.starts[p].forEach((b, k) => { back[m.orderMap[i] + k] = [i, b]; }));
  return rowTrace(m.buffer, repeats, (o, r) => [back[o][0], back[o][1] + r]);
}
// IT's rows and the MOD's, through two repeats; `ref` is the song the MOD should match (IT without what it dropped)
function sameRows(s, msg, ref = s) {
  const m = songToMod(s), it = rowTrace(itBytes(ref), 2), mod = modRows(m, s, 2);
  assert.ok(it === mod, `${msg}\nIT  ${it}\nMOD ${mod}`);
  return m;
}
function cells(m, modOrder, row) {
  const b = m.buffer, base = 1084 + m.order[modOrder] * 1024 + row * 16;
  return [0, 1, 2, 3].map((c) => {
    const o = base + c * 4;
    return { period: ((b[o] & 15) << 8) | b[o + 1], sample: (b[o] & 0xf0) | (b[o + 2] >> 4), cmd: b[o + 2] & 15, param: b[o + 3] };
  });
}
const fx = (c) => [c.cmd, c.param];
const note = { 0: { note: 'C-5', instrument: 0 } };

test('T1: a pattern loop with no SB0 starts where IT starts it, after a finished loop', () => {
  // the audit's trigger: loops end on rows 7 and 15 with no SB0; IT plays 0-7 twice, then 8-15 twice
  const s = song([pat([note, { 7: { fx: 'SB1' }, 15: { fx: 'SB1' } }])]);
  // (on the song's repeat IT's row 7 jumps on to row 16, where the loop on row 15 left the start: so does the MOD)
  const m = sameRows(s, 'SB1 on rows 7 and 15');
  assert.deepEqual([fx(cells(m, 0, 8)[1]), fx(cells(m, 0, 16)[1])], [[0xe, 0x60], [0xe, 0x60]], 'E60 where IT starts the second loop, and the repeat\'s');
  assert.equal(fx(cells(m, 0, 0)[1])[0], 0, 'none on row 0, which would undo row 16\'s on the repeat');
  assert.ok(!warned(m, /loop/), [...m.warnings.keys()].join('\n'));
  // ptplayer's replay of the cells agrees: rows 0-7 twice, 8-15 twice, 16-63, then the repeat
  const { rows } = modPath(parseMod(m.buffer));
  assert.deepEqual(rows.slice(0, 33).map(([, r]) => r).join(), [...[0, 1, 2, 3, 4, 5, 6, 7], ...[0, 1, 2, 3, 4, 5, 6, 7],
    ...[8, 9, 10, 11, 12, 13, 14, 15], ...[8, 9, 10, 11, 12, 13, 14, 15], 16].join());
  // with an SB0 between them, and with S00 recalling SB1
  sameRows(song([pat([note, { 4: { fx: 'SB0' }, 7: { fx: 'SB1' }, 12: { fx: 'SB2' } }], 16)]), 'SB0, SB1, then SB2');
  sameRows(song([pat([note, { 3: { fx: 'SB1' }, 9: { fx: 'S00' } }], 16)]), 'S00 recalling SB1');
  // a loop on the very row after a finished one can't hold its own E60: dropped, and said
  const one = song([pat([note, { 7: { fx: 'SB1' }, 8: { fx: 'SB2' } }], 16)]);
  const own = sameRows(one, 'one-row loop dropped', song([pat([note, { 7: { fx: 'SB1' } }], 16)]));
  assert.ok(own.warnings.has('pattern loop (SBx) starting on its own row or on another loop\'s row: dropped (ProTracker needs its E60 in that cell; pattern 0 row 8 channel 2)'),
    [...own.warnings.keys()].join('\n'));
  assert.deepEqual(fx(cells(own, 0, 8)[1]), [0xe, 0x60], 'its cell holds the E60 the repeat jumps back to');
  // the E60 wins over an effect in its cell, and says so
  const busy = songToMod(song([pat([note, { 7: { fx: 'SB1' }, 8: { fx: 'D01' }, 15: { fx: 'SB1' } }], 24)]));
  assert.deepEqual(fx(cells(busy, 0, 8)[1]), [0xe, 0x60]);
  assert.ok(warned(busy, /pattern loop start after a finished loop \(IT's implicit SB0\): E60 replaces a axx/));
});

test('T2: a row delay never shares a row with a jump or break', () => {
  // the audit's trigger: SE4 on the last row of a 2-row pattern, whose D00 the converter adds
  const s = song([pat([{ 1: { fx: 'SE4' } }], 2), pat([note], 8)]);
  const m = songToMod(s);
  const last = cells(m, 0, 1);
  assert.ok(last.some((c) => c.cmd === 0xd), 'the short pattern ends in a D00');
  assert.ok(!last.some((c) => c.cmd === 0xe && c.param >> 4 === 0xe), 'no EEx beside it');
  assert.ok(warned(m, /pattern delay \(SEx\) on a row with a jump or break .*dropped/));
  // the note on the row after it plays (ProTracker spent the delay there and skipped it)
  const a = pcm(m.buffer);
  assert.ok(rms(a, 2 * ROW + 0.04, 2 * ROW + 0.1) > 0.05, 'the next pattern\'s first row plays its note');
  // the same with the song's own break and jump
  for (const f of ['C00', 'B01']) {
    const j = songToMod(song([pat([{ ...note, 3: { fx: 'SE2' } }, { 3: { fx: f } }], 64), pat([note], 8)]));
    assert.ok(!cells(j, 0, 3).some((c) => c.cmd === 0xe && c.param >> 4 === 0xe), `no EEx beside ${f}`);
    assert.ok(warned(j, /pattern delay \(SEx\) on a row with a jump or break/));
  }
  // elsewhere the delay stays
  const kept = songToMod(song([pat([{ ...note, 3: { fx: 'SE2' } }], 8)]));
  assert.ok(cells(kept, 0, 3).some((c) => c.cmd === 0xe && c.param === 0xe2));
});

test('T3: a delayed note never lets its sample number act on tick 0', () => {
  // the audit's trigger: a looped square cut by ^^, then E-5 delayed three ticks with its instrument
  const s = song([pat([{ 0: { note: 'C-5', instrument: 0 }, 2: { note: '^^' }, 4: { note: 'E-5', instrument: 0, fx: 'SD3' } }], 8)], { samples: [square] });
  const m = songToMod(s);
  const c = cells(m, 0, 4)[0];
  assert.deepEqual(fx(c), [0, 0], 'EDx dropped: the note plays on tick 0');
  assert.ok(c.period && c.sample);
  assert.ok(warned(m, /note delay \(SDx\) after a cut: dropped/));
  // the cut C-5 never comes back: what sounds on row 4's first ticks is E-5
  const a = pcm(m.buffer);
  assert.ok(cents(hz(a, 4 * ROW + 0.005, 4 * ROW + 3 * TICK), 329.63) < 30, 'E-5, not the cut C-5');
  // a note of the sounding sample at the volume it already has: EDx kept, the sample number left out
  const same = songToMod(song([pat([{ 0: { note: 'C-5', instrument: 0 }, 4: { note: 'E-5', instrument: 0, fx: 'SD3' } }], 8)]));
  const d = cells(same, 0, 4)[0];
  assert.deepEqual([fx(d), d.sample], [[0xe, 0xd3], 0]);
  assert.ok(!warned(same, /SDx/), [...same.warnings.keys()].join('\n'));
  // the sample's volume would change the note before it early: kept, and said
  const louder = songToMod(song([pat([{ 0: { note: 'C-5', instrument: 0, vol: 'v20' }, 4: { note: 'E-5', instrument: 0, fx: 'SD3' } }], 8)]));
  assert.ok(warned(louder, /note delay \(SDx\) with a sample number: ProTracker sets its volume on tick 0/));
});

test('T5: an instrument with no note that changes the sample plays it at the channel\'s note', () => {
  // the audit's trigger: pluck's MOD sample sits 5 semitones off the sine's, so the old period was 5 semitones off
  const s = song([pat([{ 0: { note: 'C-5', instrument: 0 }, 3: { instrument: 2 } }], 8)],
    { samples: [sine, square, { name: 'pluck', synth: { wave: 'pluck' } }] });
  const m = songToMod(s);
  const c = cells(m, 0, 3)[0];
  assert.ok(c.period && c.sample === 3, 'the cell gives the note with the sample');
  const [it, mod] = [pcm(itBytes(s)), pcm(m.buffer)];
  for (const row of [4, 5]) {
    const [fi, fm] = [hz(it, row * ROW + 0.04, row * ROW + 0.1), hz(mod, row * ROW + 0.04, row * ROW + 0.1)];
    assert.ok(cents(fi, fm) < 30, `row ${row}: IT ${fi.toFixed(1)} Hz, MOD ${fm.toFixed(1)} Hz`);
  }
  // the same sample again changes only the volume: no note
  const same = songToMod(song([pat([{ 0: { note: 'C-5', instrument: 0, vol: 'v30' }, 3: { instrument: 0 } }], 8)]));
  assert.equal(cells(same, 0, 3)[0].period, 0);
});

test('T6: SCx stops the voice but keeps its note, so an instrument alone brings it back', () => {
  // the audit's trigger, on a looped sine: IT plays again from row 5
  sameLevels(song([pat([{ 0: { note: 'C-5', instrument: 0 }, 2: { fx: 'SC2' }, 5: { instrument: 0 } }], 8)]), [0, 3, 4, 5, 6], 'instrument after SC2');
  // at the instrument's own volume, and onto another sample at the note
  sameLevels(song([pat([{ 0: { note: 'C-5', instrument: 0, vol: 'v64' }, 2: { fx: 'SC2' }, 5: { instrument: 0 } }], 8)], { samples: [{ ...sine, volume: 32 }] }),
    [0, 3, 5, 6], 'instrument after SC2 at its volume');
  // a volume alone does not, as in IT
  sameLevels(song([pat([{ 0: { note: 'C-5', instrument: 0 }, 2: { fx: 'SC2' }, 4: { vol: 'v30' } }], 8)]), [0, 3, 4, 5], 'volume after SC2');
  // lint: the voice an instrument brings back rings on, and is reported
  const ring = (cut) => analyzeSong({ bpm: 120, ticks: 6, samples: [{ name: 'pad', synth: { wave: 'triangle' } }],
    patterns: [{ rows: 48, channels: [{ 0: { note: 'C-5', instrument: 0 }, 2: cut, 5: { instrument: 0 }, 47: { note: '^^' } }] }], order: [0] })
    .warnings.filter((w) => w.code === 'sustain').length;
  assert.equal(ring({ fx: 'SC2' }), 1, 'SC2, then an instrument: the loop rings unattended');
  assert.equal(ring({ note: '^^' }), 0, 'after ^^ an instrument alone stays silent');
});

test('T9: with two SEx on one row the leftmost counts, as in IT', () => {
  sameDuration(song([pat([{ ...note, 1: { fx: 'SE2' } }, { 1: { fx: 'SE6' } }], 8)]), 'SE2 left of SE6');
  sameDuration(song([pat([{ ...note, 1: { fx: 'SE6' } }, { 1: { fx: 'SE2' } }], 8)]), 'SE6 left of SE2');
  sameDuration(song([pat([{ ...note, 1: { fx: 'SE0' } }, { 1: { fx: 'SE4' } }], 8)]), 'SE0 left of SE4');
});

test('T10: a jump past the order list ends the song there, as in IT', () => {
  const s = song([pat([{ ...note, 8: { fx: 'B05' } }]), pat([{}])]);
  const m = songToMod(s);
  sameDuration(s, 'B05 with two orders');
  assert.ok(!warned(m, /past the order list/), [...m.warnings.keys()].join('\n'));
  assert.ok(cells(m, 0, 8).some((c) => c.cmd === 0xb && c.param === 0), 'B00: the song starts again');
  // the rightmost jump on a row wins, past the end or not
  sameDuration(song([pat([{ ...note, 8: { fx: 'B01' } }, { 8: { fx: 'B05' } }]), pat([{}])]), 'B01 then B05');
  sameDuration(song([pat([{ ...note, 8: { fx: 'B05' } }, { 8: { fx: 'B01' } }]), pat([{}])]), 'B05 then B01');
});

// Review of these fixes: loops placed from IT's playback and checked against
// ProTracker's (json2mod: loopPlan, compareFlow), rows compared as libopenmpt plays them.
const SB = (x) => ({ fx: `SB${x}` });
test('review 1: loops on two channels that overlap follow IT through the repeats, and never trap the MOD', () => {
  // IT updates ch1's target to row 13 when its loop finishes; jumping from row 15 back to 8 replays row 12,
  // where ch1 counts again and goes on to 13 (the MOD used to go back to row 0 for ever)
  const s = song([pat([{ ...note, 4: SB(0), 7: SB(1), 15: SB(1) }, { 0: SB(0), 12: SB(1) }])]);
  const m = sameRows(s, 'overlapping loops');
  assert.ok(!warned(m, /loop/), [...m.warnings.keys()].join('\n'));
  assert.deepEqual(fx(cells(m, 0, 13)[1]), [0xe, 0x60]);
  sameDuration(s, 'overlapping loops');
});

test('review 2: a loop target set in one pattern carries into the next, and over the song\'s repeat', () => {
  // the loop finished on P0 row 7 leaves the target at 8, where P1's SB1 on row 15 goes back to
  const s = song([pat([{ ...note, 7: SB(1) }]), pat([{ 15: SB(1) }])]);
  const m = sameRows(s, 'target across patterns');
  assert.ok(!warned(m, /loop/), [...m.warnings.keys()].join('\n'));
  sameDuration(s, 'target across patterns');
});

test('review 1-2: random loops, breaks, jumps and delays play IT\'s rows, or name what they drop and play the rest exactly', () => {
  let seed = 7;
  const rnd = () => ((seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648), pick = (n) => Math.floor(rnd() * n);
  let dropped = 0;
  for (let i = 0; i < 40; i++) {
    const np = 1 + pick(2), rows = [16, 40, 96][pick(3)], patterns = [];
    for (let p = 0; p < np; p++) {
      const chs = [p ? {} : { ...note }, {}, {}, {}];
      for (let k = 0; k < 2 + pick(6); k++) {
        const w = rnd();
        chs[1 + pick(3)][pick(rows)] = { fx: w < 0.3 ? 'SB0' : w < 0.8 ? `SB${1 + pick(2)}` : w < 0.87 ? `SE${1 + pick(2)}`
          : w < 0.94 ? `C${pick(rows).toString(16).padStart(2, '0')}` : `B0${pick(np + 1)}` };
      }
      patterns.push(pat(chs, rows));
    }
    const s = song(patterns), m = songToMod(s), ref = structuredClone(s);
    for (const w of m.warnings.keys()) {
      for (const [, p, r, c] of w.matchAll(/pattern (\d+) row (\d+) channel (\d+)/g)) { delete ref.patterns[p].channels[c - 1][r]; dropped++; }
      for (const [, o, r] of w.matchAll(/pattern delay.*order (\d+) row (\d+)/g))
        for (const ch of ref.patterns[s.order[o]].channels) if (/^SE/.test(ch[r]?.fx ?? '')) delete ch[r];
    }
    assert.ok(![...m.warnings.keys()].some((w) => /in another order than IT/.test(w)), [...m.warnings.keys()].join('\n'));
    const it = rowTrace(itBytes(ref), 2), mod = modRows(m, s, 2);
    assert.ok(it === mod, `song ${i} ${JSON.stringify(s.patterns.map((p) => p.channels.slice(1)))}\n${[...m.warnings.keys()].join('\n')}\nIT  ${it}\nMOD ${mod}`);
  }
  assert.ok(dropped > 0, 'some loops are dropped');
});

test('review 3: an instrument that starts a stopped note again keeps the delayed-note rule', () => {
  // after SC2, instrument 0 with SD3 restarts C-5 three ticks in: ProTracker's sample number would act on
  // tick 0, so the delay is dropped, and said (the note starts three ticks early)
  const s = song([pat([{ 0: { note: 'C-5', instrument: 0 }, 2: { fx: 'SC2' }, 4: { instrument: 0, fx: 'SD3' } }], 8)]);
  const m = songToMod(s), c = cells(m, 0, 4)[0];
  assert.ok(warned(m, /note delay \(SDx\) after a cut: dropped/), [...m.warnings.keys()].join('\n'));
  assert.ok(c.period && c.sample && !(c.cmd === 0xe && c.param >> 4 === 0xd), 'the note, on tick 0');
  sameLevels(s, [0, 3, 5, 6, 7], 'levels around the restart');
});

test('review 4: a channel cut by ^^ on one visit and by SCx on another is unknown, not uncut', () => {
  // P1 is reached after P0's ^^ (an instrument alone stays silent) and after P2's SC2 (it starts C-5 again)
  const s = song([pat([{ 0: { note: 'C-5', instrument: 0 }, 2: { note: '^^' } }], 4), pat([{ 0: { instrument: 0 } }], 4),
    pat([{ 0: { note: 'C-5', instrument: 0 }, 2: { fx: 'SC2' }, 3: { fx: 'B01' } }], 4)]);
  const m = songToMod(s);
  assert.equal(cells(m, 1, 0)[0].sample, 0, 'no sample number: it would bring the cut C-5 back on the first visit');
  assert.ok(warned(m, /instrument with no note on a channel cut on one visit reaching it and not \(or otherwise\) on another/));
  // the first visit of P1 (rows 4-7) is silent in both; the next pattern's C-5 sounds in both
  sameLevels(s, [0, 5, 6, 8, 9], 'P1 after the ^^');
});

test('review 5: lint follows a note SCx stopped across a seam', () => {
  const pad = { name: 'pad', synth: { wave: 'triangle' } };
  const p1 = { rows: 48, channels: [{ 0: { note: 'C-5', instrument: 0 }, 1: { fx: 'SC2' }, 5: { instrument: 0 }, 47: { note: '^^' } }] };
  const alone = analyzeSong({ bpm: 120, ticks: 6, samples: [pad], patterns: [p1], order: [0] }).warnings;
  assert.deepEqual(alone.map((w) => [w.code, w.row]), [['sustain', 22]]);
  // the walk enters P1 at row 4 (C04); its side section starts at row 0, rings from row 5 and meets the walk at row 4
  const both = analyzeSong({ bpm: 120, ticks: 6, samples: [pad], adaptive: { sections: { side: [1, 1] } },
    patterns: [{ rows: 64, channels: [{ 0: { instrument: 0, fx: 'C04' } }] }, p1], order: [0, 1] }).warnings;
  assert.ok(both.some((w) => w.order === 1 && w.row === 22 && /unattended for more than 16 rows/.test(w.message)), JSON.stringify(both));
});

// Final review pass.
test('final 1: a note delay at or past the speed in force never plays, so the MOD writes nothing for it', () => {
  const c5 = { note: 'C-5', instrument: 0 };
  // a looped sine: IT stays silent after SC2 / ^^, and an SD6 or SD9 at speed 6 never fires
  const cases = {
    'instrument SD6 after SC2': { 0: c5, 2: { fx: 'SC2' }, 4: { instrument: 0, fx: 'SD6' } },
    'instrument SD9 after SC2': { 0: c5, 2: { fx: 'SC2' }, 4: { instrument: 0, fx: 'SD9' } },
    'note SD6 after ^^': { 0: c5, 2: { note: '^^' }, 4: { note: 'E-5', instrument: 0, fx: 'SD6' } },
    'note SD6 over a sounding note': { 0: { ...c5, vol: 'v30' }, 4: { note: 'E-5', instrument: 0, vol: 'v60', fx: 'SD6' } },
  };
  for (const [name, ch] of Object.entries(cases)) {
    const s = song([pat([ch], 8)]), m = songToMod(s), c = cells(m, 0, 4)[0];
    assert.deepEqual([c.period, c.sample, c.cmd, c.param], [0, 0, 0, 0], `${name}: an empty cell`);
    sameLevels(s, [0, 3, 4, 5, 6, 7], name);
  }
  // the speed in force: A04 earlier in the pattern, or on the same row on either side
  const quiet = (s, msg) => {
    const [it, mod] = [pcm(itBytes(s)), pcm(songToMod(s).buffer)];
    for (const [f, a] of [['IT', it], ['MOD', mod]]) assert.ok(rms(a, 0.34, 0.64) < 0.01, `${msg}: ${f} ${rms(a, 0.34, 0.64).toFixed(3)} after row 4`);
  };
  quiet(song([pat([{ 0: { ...c5, fx: 'A04' }, 2: { note: '^^' }, 4: { note: 'E-5', instrument: 0, fx: 'SD5' } }], 8)]), 'A04 on row 0, SD5 on row 4');
  quiet(song([pat([{ 0: c5, 2: { note: '^^' }, 4: { note: 'E-5', instrument: 0, fx: 'SD5' } }, { 4: { fx: 'A04' } }], 8)]), 'A04 right of SD5');
  quiet(song([pat([{ 4: { fx: 'A04' } }, { 0: c5, 2: { note: '^^' }, 4: { note: 'E-5', instrument: 0, fx: 'SD5' } }], 8)]), 'A04 left of SD5');
  // S00 recalls the delay; a delay within the speed still plays
  const recall = songToMod(song([pat([{ 0: c5, 1: { fx: 'SD6' }, 2: { note: '^^' }, 4: { note: 'E-5', instrument: 0, fx: 'S00' } }], 8)]));
  assert.deepEqual(fx(cells(recall, 0, 4)[0]).concat(cells(recall, 0, 4)[0].sample), [0, 0, 0]);
  const within = songToMod(song([pat([{ 0: c5, 4: { note: 'E-5', instrument: 0, fx: 'SD5' } }], 8)]));
  assert.deepEqual(fx(cells(within, 0, 4)[0]), [0xe, 0xd5]);
});

test('final 2: SCx keeps a cut it can\'t know (^^ on one visit, not on another) unknown', () => {
  // P1 is reached after P0's ^^ and after P2's SC2; its own SC2 must not make that a ^^ cut, or the
  // instrument on its row 1 (silent after ^^, C-5 again after SC2) drops without a word
  const s = song([pat([{ 0: { note: 'C-5', instrument: 0 }, 2: { note: '^^' } }], 4), pat([{ 0: { fx: 'SC2' }, 1: { instrument: 0 } }], 4),
    pat([{ 0: { note: 'C-5', instrument: 0 }, 2: { fx: 'SC2' }, 3: { fx: 'B01' } }], 4)]);
  const m = songToMod(s);
  assert.equal(cells(m, 1, 1)[0].sample, 0, 'no sample number: it would bring the cut C-5 back on the first visit');
  assert.ok(warned(m, /instrument with no note on a channel cut on one visit reaching it and not \(or otherwise\) on another/),
    [...m.warnings.keys()].join('\n'));
  // P1's first visit (rows 4-7) is silent in both, and P2's C-5 sounds in both; on P1's second visit
  // (rows 13-15) IT plays C-5 again and the MOD can't: that is what the warning says
  sameLevels(s, [0, 4, 5, 6, 7, 8, 9], 'P1 after the ^^, then P2');
});

test('final 3: the analysed length follows a break past its pattern to row 0, where playback goes', () => {
  // CFF goes on at order 1 row 0 (8 rows), whose A40 sets speed 64: libopenmpt plays 6 + 8 x 64 ticks, 10.36 s
  const s = song([pat([{ 0: { note: 'C-5', instrument: 0, fx: 'CFF' } }], 8), pat([{ 0: { fx: 'A40' } }], 8)]);
  const played = duration(itBytes(s)), { seconds } = analyzeSongCore(s).metrics;
  assert.ok(Math.abs(played - 10.36) < 0.01, `libopenmpt ${played}`);
  // the duration pass counts every row of the order list (order 0's rows 1-7 at speed 6 too): never less
  assert.ok(seconds >= played, `analysed ${seconds} s, played ${played.toFixed(2)} s`);
  assert.equal(seconds, 11.2);
  assert.equal(admitSong(s).seconds, 11.2, 'hosted admission counts the same');
});

test('final 4: a note delay that never plays keeps its instrument pending for the next note, as libopenmpt does', () => {
  // two looped samples: A, and B a fifth up (its rate 1.5 x) with default volume 32
  const A = { name: 'A', samplerate: 22050, channels: [Array.from({ length: 100 }, (_, i) => 0.5 * Math.sin(2 * Math.PI * i / 50))], loop: { start: 0, end: 100 } };
  const B = { ...A, name: 'B', samplerate: 22050 * 1.5, volume: 32 };
  const C5 = 441, G5 = 661.5, E5 = 441 * 2 ** (4 / 12);
  // levels against the first sounding row and pitches, IT against MOD, row by row (0: silent, null: not judged)
  const same = (pats, want, msg, samples = [A, B]) => {
    const s = song(pats, { samples }), m = songToMod(s), [it, mod] = [pcm(itBytes(s)), pcm(m.buffer)];
    const lv = (a) => want.map((_, r) => rms(a, r * ROW + 0.04, r * ROW + 0.1)), [li, lm] = [lv(it), lv(mod)];
    const ref = want.findIndex((f) => f), rel = (x) => x.map((v) => v / x[ref]);
    rel(li).forEach((v, r) => want[r] === null || assert.ok(Math.abs(v - rel(lm)[r]) < 0.06, `${msg}: row ${r} level IT ${v.toFixed(3)} MOD ${rel(lm)[r].toFixed(3)}`));
    want.forEach((f, r) => {
      if (f === null) return;
      if (!f) return assert.ok(li[r] < 0.01 && lm[r] < 0.01, `${msg}: row ${r} silent (IT ${li[r].toFixed(3)}, MOD ${lm[r].toFixed(3)})`);
      for (const [name, a] of [['IT', it], ['MOD', mod]]) {
        const got = hz(a, r * ROW + 0.02, r * ROW + 0.11);
        assert.ok(cents(got, f) < 30, `${msg}: row ${r} ${name} ${got.toFixed(1)} Hz, want ${f.toFixed(1)}`);
      }
    });
    return m;
  };
  const P = (ch, rows = 8) => pat([ch], rows);
  const skipB = { note: 'D-5', instrument: 1, fx: 'SD6' };
  // the audit's trigger: row 0 never plays, but its instrument does, on row 2's E-5 (it used to be dropped)
  const t = same([P({ 0: { note: 'C-5', instrument: 0, fx: 'SD6' }, 2: { note: 'E-5' } })], [0, 0, E5, E5, E5, E5, E5, E5], 'trigger');
  assert.ok(!warned(t, /without any sample/), [...t.warnings.keys()].join('\n'));
  assert.equal(cells(t, 0, 2)[0].sample, 1, 'the E-5 cell carries the sample');
  // another sample: the next note switches to it, at the channel's volume (64, not B's 32)
  same([P({ 0: { note: 'C-5', instrument: 0 }, 2: skipB, 4: { note: 'C-5' } })], [C5, C5, C5, C5, G5, G5, G5, G5], 'pending B');
  // an instrument that plays before the note wins
  same([P({ 0: { note: 'C-5', instrument: 0 }, 2: skipB, 3: { instrument: 0 }, 4: { note: 'C-5' } })], [C5, C5, C5, C5, C5, C5, C5, C5], 'A after it');
  // an instrument alone with the delay is kept pending too
  same([P({ 0: { note: 'C-5', instrument: 0 }, 2: { instrument: 1, fx: 'SD6' }, 4: { note: 'C-5' } })], [C5, C5, C5, C5, G5, G5, G5, G5], 'instrument alone');
  // through ^^ and SCx, and into the next pattern
  same([P({ 0: { note: 'C-5', instrument: 0 }, 2: skipB, 3: { note: '^^' }, 4: { note: 'C-5' } })], [C5, C5, C5, 0, G5, G5, G5, G5], 'through ^^');
  same([P({ 0: { note: 'C-5', instrument: 0 }, 2: skipB, 3: { fx: 'SC1' }, 4: { note: 'C-5' } })], [C5, C5, C5, 0, G5, G5, G5, G5], 'through SC1');
  same([P({ 0: { note: 'C-5', instrument: 0 }, 2: skipB, 3: { fx: 'SC1' }, 4: { instrument: 0 }, 5: { note: 'C-5' } })],
    [C5, C5, C5, 0, C5, C5, C5, C5], 'SC1, then A restarts the stopped note and wins');
  same([P({ 0: { note: 'C-5', instrument: 0 }, 2: skipB }, 4), P({ 0: { note: 'C-5' } }, 4)], [C5, C5, C5, C5, G5, G5, G5, G5], 'into the next pattern');
  // its volume column is dropped with the note; the channel volume is kept (v16 on row 0)
  same([P({ 0: { note: 'C-5', instrument: 0 }, 2: { note: 'D-5', instrument: 0, vol: 'v16', fx: 'SD6' }, 4: { note: 'C-5' } })], Array(8).fill(C5), 'v16 dropped');
  same([P({ 0: { note: 'C-5', instrument: 0, vol: 'v16' }, 2: { note: 'D-5', instrument: 0, fx: 'SD6' }, 4: { note: 'C-5' } })], Array(8).fill(C5), 'v16 kept');
  // ranged copies: the pending square plays C-7 on the copy noteUsage planned for it
  const sq = { name: 'sq', synth: { wave: 'square' } };
  const r = same([pat([{ 0: { note: 'C-5', instrument: 0 }, 2: { note: 'D-5', instrument: 1, fx: 'SD6' }, 4: { note: 'C-7' } },
    { 0: { note: 'C-3', instrument: 1 }, 2: { note: '^^' }, 6: { note: 'C-7', instrument: 1 } }], 8)],
  [null, null, null, null, 1046.5, 1046.5, null, null], 'ranged copies', [{ name: 'sine', synth: { wave: 'sine' } }, sq]);
  assert.ok(r.splits.length, 'the square has copies');
  // visits that disagree (P1 after P0's skipped B, and after P2 with none): unknown, and said
  const m = songToMod(song([P({ 0: { note: 'C-5', instrument: 0 }, 1: { note: 'D-5', instrument: 1, fx: 'SD6' } }, 4), P({ 0: { note: 'C-5' } }, 4),
    P({ 0: { note: 'C-5', instrument: 0 }, 3: { fx: 'B01' } }, 4)], { samples: [A, B] }));
  assert.ok(warned(m, /note after an instrument whose note delay never plays, on one visit reaching it and not on another/), [...m.warnings.keys()].join('\n'));
});

test('final 5: a note taking a pending instrument starts at IT\'s volume, whatever its volume column or effect; a never-playing delay is always said', () => {
  // A (default 64) and B a fifth up (default 32); volumes read per tick (20 ms) against a v64 calibration note
  const A = { name: 'A', samplerate: 22050, channels: [Array.from({ length: 100 }, (_, i) => 0.5 * Math.sin(2 * Math.PI * i / 50))], loop: { start: 0, end: 100 } };
  const B = { ...A, name: 'B', samplerate: 22050 * 1.5, volume: 32 };
  const at = (a, t) => rms(a, t * TICK + 0.004, t * TICK + 0.018);
  const one = song([pat([{ 0: { note: 'C-5', instrument: 0, vol: 'v64' } }], 2)], { samples: [A] });
  const [ci, cm] = [at(pcm(itBytes(one)), 2), at(pcm(songToMod(one).buffer), 2)];
  const vols = (bytes, cal, from) => { const a = pcm(bytes); return Array.from({ length: 12 }, (_, t) => Math.round(64 * at(a, from + t) / cal)); };
  // every tick of the note's row and the next within 2, or (a slide) its last tick and the next row
  const check = (name, s, row, wholeRow, samples = [A, B]) => {
    const t = song(s, { samples }), m = songToMod(t), [vi, vm] = [vols(itBytes(t), ci, row * 6), vols(m.buffer, cm, row * 6)];
    vi.forEach((v, k) => (wholeRow || k >= 5) && assert.ok(Math.abs(v - vm[k]) <= 2, `${name}: tick ${k} of row ${row}: IT ${vi.join(' ')} | MOD ${vm.join(' ')}`));
    return m;
  };
  const kinds = { none: {}, v20: { vol: 'v20' }, a4: { vol: 'a4' }, b4: { vol: 'b4' }, c4: { vol: 'c4' }, d4: { vol: 'd4' }, p32: { vol: 'p32' },
    D04: { fx: 'D04' }, D40: { fx: 'D40' }, DF4: { fx: 'DF4' }, D4F: { fx: 'D4F' } };
  const slide = new Set(['c4', 'd4', 'D04', 'D40']);
  for (const [k, x] of Object.entries(kinds)) {
    // (a) A sounding at v40 (not its default), B pending: IT keeps 40 and applies the column or effect from there
    const a = check(`sounding ${k}`, [pat([{ 0: { note: 'C-5', instrument: 0, vol: 'v40' }, 2: { note: 'D-5', instrument: 1, fx: 'SD6' }, 4: { note: 'C-5', ...x } }], 8)], 4, !slide.has(k));
    assert.ok(a.warnings.has('note delay SD6 at or past the speed (6) on order 0 row 2 channel 1: IT never plays its event; the next note with no instrument takes its instrument'));
    assert.equal(warned(a, /written as the volume it reaches/), slide.has(k), `sounding ${k}: ${[...a.warnings.keys()].join(' / ')}`);
    // (b) no note played yet: B pending from row 0, IT starts at B's default (32); a slide's ramp is IT's own, its end the same
    check(`first ${k}`, [pat([{ 0: { note: 'D-5', instrument: 1, fx: 'SD6' }, 2: { note: 'C-5', ...x } }], 8)], 2, !slide.has(k));
  }
  // the two triggers: b4 from the channel's 64 (60, not B's 32 - 4), and a first pending note at A's default 32 (not the MOD default 16)
  check('b4 from 64', [pat([{ 0: { note: 'C-5', instrument: 0 }, 2: { note: 'D-5', instrument: 1, fx: 'SD6' }, 4: { note: 'C-5', vol: 'b4' } }], 8)], 4, true);
  check('first at its default', [pat([{ 0: { note: 'C-5', instrument: 0, fx: 'SD6' }, 2: { note: 'C-5' }, 6: { note: 'C-5', instrument: 0, vol: 'v16' } }], 8)], 2, true,
    [{ ...A, volume: 32 }]);
  // two skipped delays: the last one's sample default
  check('two skipped', [pat([{ 0: { note: 'D-5', instrument: 0, fx: 'SD6' }, 1: { note: 'D-5', instrument: 1, fx: 'SD6' }, 2: { note: 'C-5' } }], 8)], 2, true);
  // a skipped delay with no instrument is said too
  const plain = songToMod(song([pat([{ 0: { note: 'C-5', instrument: 0 }, 2: { note: 'D-5', fx: 'SD9' } }], 8)]));
  assert.ok(plain.warnings.has('note delay SD9 at or past the speed (6) on order 0 row 2 channel 1: IT never plays its event'), [...plain.warnings.keys()].join('\n'));
});
