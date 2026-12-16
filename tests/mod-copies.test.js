// Ranged copies (tools/mod-copies.js) and the ptplayer gate (tools/mod-check.js).
// Most cases are counterexamples from reviews of a game score's Amiga port
// (2026-10-21/22, leadsplit rounds 1-5), kept so they stay fixed here.
import test from 'node:test';
import assert from 'node:assert/strict';
import { songToMod } from '../tools/json2mod.js';
import { parseMod, checkMod, soundingPeriods, modPath, cycles, imageDb, cellAt, waveCycles, LIMIT_DB } from '../tools/mod-check.js';
import { PAL_CLOCK } from '../tools/mod-samples.js';
import { groupNotes, groupWave } from '../tools/mod-copies.js';

// A single-cycle lead: 128 samples, 11 harmonics (as that port's tests')
const CYCLE = Array.from({ length: 128 }, (_, i) => {
  let v = 0;
  for (let k = 1; k < 12; k++) v += Math.sin(2 * Math.PI * k * i / 128) / k;
  return v * 0.5;
});
const LEAD = { name: 'lead', samplerate: 44100, c5speed: 33488, loop: { start: 0, end: 128 }, channels: [CYCLE] };
const song = (patterns, order) => ({
  title: 't', bpm: 125, ticks: 6, samples: [LEAD],
  patterns: patterns.map((p) => ({ rows: 64, channels: [...p, ...Array(Math.max(0, 3 - p.length)).fill({})] })),
  order: order ?? patterns.map((_, i) => i),
});
const convert = (s) => { const m = songToMod(s); return { ...m, mod: parseMod(m.buffer) }; };
const at = (mod, order, row, ch = 0) => cellAt(mod.patterns[mod.orders[order]], row, ch);
// the pitch a sample plays at a period: rate x cycles / loop length
const pitch = (mod, smp, period) => {
  const s = mod.samples[smp - 1], y = Float64Array.from(s.data, (v) => v / 128);
  return PAL_CLOCK / period * cycles(y) / y.length;
};
const cents = (f, ref) => 1200 * Math.log2(f / ref);
const D5 = 293.66;                      // the lead's D-5 (c5speed 33488 at 128 samples a cycle: C-5 is 261.6 Hz)
const fails = (mod) => checkMod(mod).fails;

test('a glide with an instrument keeps the copy it glides from', () => {
  const { mod } = convert(song([[{ 0: { note: 'C-5', instrument: 0 }, 8: { note: 'D-5', instrument: 0, fx: 'G10' },
    16: { note: 'A-6', instrument: 0 } }]]));
  assert.equal(at(mod, 0, 0).smp, at(mod, 0, 8).smp, 'the glide selects another copy: nothing would glide');
  assert.deepEqual(fails(mod), []);
});

test('an instrument alone retriggers the copy the channel holds', () => {
  const { mod } = convert(song([[{ 0: { note: 'C-5', instrument: 0 }, 8: { note: 'A-6', instrument: 0 },
    16: { note: 'C-5', instrument: 0 }, 20: { instrument: 0 } }]]));
  assert.equal(at(mod, 0, 20).smp, at(mod, 0, 16).smp);
});

test('a note-less arpeggio is tuned with the note it plays over', () => {
  const { mod } = convert(song([[{ 0: { note: 'C-5', instrument: 0 }, 4: { fx: 'J47' }, 5: { fx: 'J00' },
    20: { note: 'G-5', instrument: 0 } }]]));
  assert.deepEqual(fails(mod), []);
});

test('one copy keeps the top its notes are tuned for', () => {
  // C-5 and a note-less J01 (C#5) need no second copy, but their top moves under A-3
  const { mod } = convert(song([[{ 0: { note: 'C-5', instrument: 0 }, 4: { fx: 'J01' } }]]));
  assert.deepEqual(fails(mod), []);
});

test('notes are planned in playback order', () => {
  // order [1, 0]: pattern 1 selects the copies, pattern 0's D-5 has no instrument
  const { mod } = convert(song([[{ 0: { note: 'D-5' } }],
    [{ 0: { note: 'C-5', instrument: 0 }, 8: { note: 'A-5', instrument: 0 } }]], [1, 0]));
  assert.deepEqual(fails(mod), []);
});

test('a note with no instrument plays its own copy: the MOD cell gives the sample', () => {
  // A-6's copy is held when D-5 comes with no instrument; IT plays it on the same sample
  const { mod } = convert(song([[{ 0: { note: 'A-6', instrument: 0 }, 8: { note: 'D-5' } }]]));
  const d = at(mod, 0, 8);
  assert.notEqual(d.smp, 0, 'D-5 needs its copy\'s sample number');
  assert.ok(Math.abs(cents(pitch(mod, d.smp, d.per), D5)) < 3);
  assert.deepEqual(fails(mod), []);
});

test('a jump carries the copy of the order it comes from', () => {
  // order 0 holds C-5's copy and jumps (B02) past order 1 (A-5's); order 2's D-5 has no instrument
  const { mod } = convert(song([[{ 0: { note: 'C-5', instrument: 0 } }, { 63: { fx: 'B02' } }],
    [{ 0: { note: 'A-5', instrument: 0 } }], [{ 0: { note: 'D-5' } }]]));
  const held = at(mod, 0, 0).smp, d = at(mod, 2, 0);
  assert.ok(Math.abs(cents(pitch(mod, d.smp || held, d.per), D5)) < 3);
  assert.deepEqual(fails(mod), []);
});

test('a row the loop reaches from two copies plays one copy', () => {
  // order 1's D-5 has no instrument: reached from G-5's copy (order 0) and from C-5's (order 2, B01)
  const { mod } = convert(song([[{ 0: { note: 'G-5', instrument: 0 } }], [{ 0: { note: 'D-5' } }],
    [{ 0: { note: 'C-5', instrument: 0 } }, { 63: { fx: 'B01' } }]]));
  const d = at(mod, 1, 0);
  assert.ok(Math.abs(cents(pitch(mod, d.smp || at(mod, 0, 0).smp, d.per), D5)) < 3);
  assert.deepEqual(fails(mod), []);
});

test('a note with no instrument gives its sample when any visit holds another copy', () => {
  // Review: order 1's D-5 first plays after C-5 (its own copy, no sample needed), then,
  // after the loop's B01, after A-6: one MOD cell for both, so it must give its sample
  const { mod } = convert(song([[{ 0: { note: 'C-5', instrument: 0 } }], [{ 0: { note: 'D-5' } }],
    [{ 0: { note: 'A-6', instrument: 0 } }, { 63: { fx: 'B01' } }]]));
  const d = at(mod, 1, 0);
  assert.notEqual(d.smp, 0);
  assert.ok(Math.abs(cents(pitch(mod, d.smp, d.per), D5)) < 3);
});

test('an instrument alone reached holding two different copies is refused', () => {
  // order 1 retriggers (instrument only) whatever the channel holds: C-5's copy first, A-6's after the loop
  assert.throws(() => songToMod(song([[{ 0: { note: 'C-5', instrument: 0 } }], [{ 0: { instrument: 0 } }],
    [{ 0: { note: 'A-6', instrument: 0 } }, { 63: { fx: 'B01' } }]])), /reached again/);
});

test('pattern loops are refused once a sample has copies', () => {
  assert.throws(() => songToMod(song([[{ 0: { note: 'C-5', instrument: 0 }, 4: { fx: 'SB0' }, 8: { note: 'A-6', instrument: 0 },
    12: { fx: 'SB1' } }]])), /pattern loop/);
});

test('jumps and breaks on one row keep the copy the MOD really plays', () => {
  // two Bxx and a Cxx on one row: the MOD keeps one Bxx left of the Dxx, so it plays order 2 row 16
  const { mod } = convert(song([[{ 0: { note: 'C-5', instrument: 0 }, 63: { fx: 'C10' } }, { 63: { fx: 'B01' } }, { 63: { fx: 'B02' } }],
    [{ 0: { note: 'A-6', instrument: 0 } }],
    [{ 0: { note: 'A-5', instrument: 0 }, 16: { note: 'D-5' }, 32: { note: 'C-5', instrument: 0 } }]]));
  const row = [0, 1, 2, 3].map((c) => at(mod, 0, 63, c));
  assert.equal(row.filter((c) => c.cmd === 0xb).length, 1);
  assert.ok(row.findIndex((c) => c.cmd === 0xb) < row.findIndex((c) => c.cmd === 0xd), 'Bxx left of Dxx');
  assert.deepEqual(fails(mod), []);
});

test('a break inside a long pattern goes to the next order, and the copies follow it', () => {
  const s = song([[{ 0: { note: 'C-5', instrument: 0 }, 80: { note: 'A-5', instrument: 0 } }, { 1: { fx: 'C10' } }],
    [{ 16: { note: 'D-5' } }], [{ 0: { note: 'A-5', instrument: 0 }, 8: { note: 'C-5', instrument: 0 } }]]);
  s.patterns[0].rows = 128;
  const { mod } = convert(s);
  assert.deepEqual(fails(mod), []);
});

test('copies stay within 31 samples, and a wide lead is split by note range', () => {
  const ch = {};
  ['C-4', 'E-4', 'G-4', 'C-5', 'E-5', 'G-5', 'C-6', 'E-6', 'G-6', 'C-7'].forEach((n, i) => { ch[i * 4] = { note: n, instrument: 0 }; });
  const { mod, splits } = convert(song([[ch]]));
  assert.equal(splits.length, 1);
  assert.ok(splits[0].copies.length >= 4, `${splits[0].copies.length} copies for 36 semitones`);
  assert.ok(mod.samples.filter((s) => s.len).length <= 31);
  assert.deepEqual(fails(mod), []);
});

test('groupNotes keeps each event on one copy, and copies may share notes', () => {
  // two chords sharing E-5: chaining them through E-5 would make one copy of 11 semitones
  const { groups, of } = groupNotes([[60, 64, 67], [64, 68, 71]]);
  assert.equal(groups.length, 2);
  for (const [u, k] of [[[60, 64, 67], of[0]], [[64, 68, 71], of[1]]]) assert.ok(u.every((n) => groups[k].notes.includes(n)));
});

test('a unit wider than a narrowed span keeps its bottom within SPAN under A-3', () => {
  // A boss theme's siren glides C-6 to G#6 (72 to 80): once json2mod narrowed the saw lead to 6
  // semitones for its images, the glide was placed for its tuning alone at C-3..G#3 and imaged more
  for (const span of [8, 6, 4]) assert.equal(groupNotes([[80, 72]], span).groups[0].t, 0, `span ${span}`);
  // a unit wider than SPAN is still placed for its tuning alone
  assert.equal(groupNotes([[84, 72]], 6).groups.length, 1);
});

test('a unit wider than a narrowed span that SPAN can\'t tune is placed for its tuning alone, as before', () => {
  // C-5 J17 (a review's counterexample): within SPAN its notes are 6.4 cents apart at best (t 0), 2.1 at t 2
  assert.equal(groupNotes([[67, 61, 60]], 6).groups[0].t, 2);
  // [63, 55] is 3.43 cents apart at t 0: within SPAN with the default loops; a song whose loops may be
  // 1.7 cents off (modLoopTol 0.001) leaves only 2.54, and the unit is placed for its tuning alone (t 1)
  assert.equal(groupNotes([[63, 55]], 6, 3).groups[0].t, 0);
  assert.equal(groupNotes([[63, 55]], 6, 3, 2 * (3 - 1200 * Math.log2(1.001))).groups[0].t, 1);
});

test('after a vibrato a volume is reached by a volume slide, so ptplayer sets the period back', () => {
  // ptplayer keeps a vibrato's last period through a Cxx row (mt_volchange, then mt_nop)
  const { mod } = convert(song([[{ 0: { note: 'C-5', instrument: 0 }, 1: { fx: 'H48' }, 2: { fx: 'H48' }, 3: { vol: 'v34' },
    4: { fx: 'H48' }, 5: { vol: 'v24' } }]]));
  assert.equal(at(mod, 0, 2).cmd, 0x4);
  assert.equal(at(mod, 0, 3).cmd, 0xa, '64 to 34 is a volume slide (Cxx would hold the vibrato period)');
  assert.deepEqual([at(mod, 0, 5).cmd, at(mod, 0, 5).par], [0xe, 0xba], '34 to 24 is exact: EBA on tick 0');
  assert.deepEqual(fails(mod), []);
});

test('a volume after a vibrato at the loop entry, with the volume unknown there, is reported', () => {
  // Review: the loop arrives from row 63's vibrato; the merged entry state has no volume
  const { warnings } = convert(song([[{ 0: { vol: 'v32' }, 1: { note: 'C-5', instrument: 0 }, 63: { fx: 'H48' } }]]));
  assert.ok([...warnings.keys()].some((m) => /after a vibrato keeps its last period/.test(m)));
});

test('a break into a later row reached holding another copy gives the sample', () => {
  // Review: B00 with C10 returns to order 0 row 16 holding A-6's copy; C-5 there has no instrument
  const { mod } = convert(song([[{ 0: { note: 'C-5', instrument: 0 }, 16: { note: 'C-5' } }, { 63: { fx: 'B01' } }],
    [{ 0: { note: 'A-6', instrument: 0 }, 63: { fx: 'B00' } }, { 63: { fx: 'C10' } }]]));
  const c5 = at(mod, 0, 16);
  assert.notEqual(c5.smp, 0);
  assert.ok(Math.abs(cents(pitch(mod, c5.smp, c5.per), 261.63)) < 3);
});

test('a glide that changes instruments starts the new sample\'s own event, and plays its note outright', () => {
  // Review: the targets were added to sample 0's event and sample 1 had none (TypeError);
  // then the glide ran in sample 0's periods towards sample 1's
  const s = song([[{ 0: { note: 'C-5', instrument: 0 }, 4: { note: 'D-5', instrument: 1, fx: 'G10' },
    8: { note: 'E-5', instrument: 1, fx: 'G10' } }]]);
  s.samples = [LEAD, { ...LEAD, name: 'lead b' }];
  const { mod, warnings } = convert(s);
  assert.notEqual(at(mod, 0, 4).cmd, 0x3, 'no 3xx across samples');
  assert.ok(Math.abs(cents(pitch(mod, at(mod, 0, 4).smp, at(mod, 0, 4).per), D5)) < 3);
  assert.ok([...warnings.keys()].some((m) => /glide onto another sample/.test(m)));
});

test('a copy given for a note with no instrument keeps IT\'s volume under a relative volume step', () => {
  // Review: the sample number reset the MOD volume to 64, and b1 (EB1) gave 63 instead of 31
  const { mod } = convert(song([[{ 0: { note: 'C-5', instrument: 0 }, 1: { vol: 'v32' }, 16: { note: 'C-5', vol: 'b1' },
    32: { note: 'A-6', instrument: 0 }, 33: { vol: 'v32' }, 63: { fx: 'B00' } }, { 63: { fx: 'C10' } }]]));
  const c = at(mod, 0, 16);
  assert.notEqual(c.smp, 0);
  assert.deepEqual([c.cmd, c.par], [0xc, 31]);
});

test('song-wide effects go to a cell whose note sets its period, not one a vibrato left', () => {
  // Review: all four channels after H48; channel 1 has a new note, channel 3 a T96
  const ch = (k) => ({ 0: { note: 'C-5', instrument: 0 }, 1: { fx: 'H48' }, ...(k === 1 ? { 2: { note: 'C-5', instrument: 0 } } : {}),
    ...(k === 3 ? { 2: { fx: 'T96' } } : {}) });
  const { mod } = convert(song([[ch(0), ch(1), ch(2), ch(3)]]));
  const row = [0, 1, 2, 3].map((c) => at(mod, 0, 2, c));
  assert.equal(row.findIndex((c) => c.cmd === 0xf), 1);
});

test('a speed command takes a volume slide\'s cell before the only free cell a vibrato left', () => {
  // A shop theme: the swing's speed command on the lead's free cell held
  // its last vibrato period for a row (-27 cents); the others had slides
  const ch = (k) => k === 0 ? { 0: { note: 'C-5', instrument: 0 }, 1: { fx: 'H48' }, 2: { fx: 'A03' } }
    : { 0: { note: 'C-5', instrument: 0 }, 2: { fx: 'D02' } };
  const { mod } = convert(song([[ch(0), ch(1), ch(2), ch(3)]]));
  const row = [0, 1, 2, 3].map((c) => at(mod, 0, 2, c));
  assert.deepEqual([row[0].cmd, row[0].par], [0, 0], 'the vibrato channel keeps its free cell');
  assert.equal(row.filter((c) => c.cmd === 0xf).length, 1);
});

test('a volume slide after a vibrato counts every tick of a pattern delay', () => {
  // Review: SE1 at speed 6 runs the slide 11 times (5, then 6), not 10
  const { mod, warnings } = convert(song([[{ 0: { note: 'C-5', instrument: 0 }, 1: { fx: 'H48' }, 2: { vol: 'v34' } }, { 2: { fx: 'SE1' } }]]));
  const c = at(mod, 0, 2);
  assert.equal(c.cmd, 0xa);
  assert.ok((c.par & 15) * 11 === 30 || [...warnings.keys()].some((m) => /not exactly/.test(m)), `A${c.par.toString(16)}`);
});

// ---- the gate on hand-made modules ----

const saw = (L, c, harmonics) => Array.from({ length: L }, (_, i) => {
  let v = 0;
  for (let k = 1; k <= harmonics; k++) v += Math.sin(2 * Math.PI * k * c * i / L) / k;
  return v / 2;
});
const bytes = (y) => Int8Array.from(y, (v) => Math.max(-128, Math.min(127, Math.round(v * 127))));
// a module with sample 1 a whole loop of `y`; cells { row | [row, ch]: [smp, per, cmd, par] }
function modWith(cells, y = saw(254, 8, 15), more = {}) {
  const data = bytes(y), pat = new Uint8Array(1024);
  for (const [k, [smp, per, cmd, par]] of Object.entries(cells)) {
    const [row, ch] = k.split(',').map(Number), o = 16 * row + 4 * (ch || 0);
    pat.set([(smp & 0xf0) | (per >> 8), per & 255, ((smp & 15) << 4) | cmd, par], o);
  }
  const samples = Array.from({ length: 31 }, (_, i) => ({ name: '', len: 0, fine: 0, vol: 64, rep: 0, replen: 2, data: new Int8Array() }));
  samples[0] = { name: 'lead', len: data.length, fine: 0, vol: 64, rep: 0, replen: data.length, data };
  samples[1] = { name: 'pluck', len: 64, fine: 0, vol: 64, rep: 0, replen: 2, data: new Int8Array(64) };
  Object.assign(samples[0], more);
  return { samples, songlen: 1, orders: [0], patterns: [pat] };
}
const tuning = (mod) => fails(mod).filter((m) => m.includes('cents'));
const images = (mod) => fails(mod).filter((m) => m.includes('images'));
const glideLead = (cells) => tuning(modWith(cells, saw(508, 16, 3)));

test('imageDb: a whole number of samples a cycle has no images; a low rate images more than a high one', () => {
  assert.ok(imageDb(saw(32, 1, 15), 1, PAL_CLOCK / 360) < -150);
  const y = saw(254, 8, 7);
  assert.ok(imageDb(y, 8, PAL_CLOCK / 360) > -30);
  assert.ok(imageDb(y, 8, PAL_CLOCK / 127) < -100);
});

test('cycles is the gcd of the lines that sound, and a stray line cannot switch the image check off', () => {
  assert.equal(cycles(saw(254, 8, 15)), 8);
  assert.equal(cycles(saw(126, 5, 10)), 5);
  const y = saw(254, 8, 15).map((v, i) => v + 0.01 * Math.sin(2 * Math.PI * i / 254));
  assert.equal(cycles(Float64Array.from(bytes(y), (v) => v / 128)), 8);
  assert.ok(images(modWith({ 0: [1, 254, 0, 0] }, y)).length);
});

test('a wide lead played low fails on its images', () => {
  assert.equal(images(modWith({ 0: [1, 360, 0, 0] })).filter((m) => m.includes('period 360')).length, 1);
});

test('a loop tuned to its note passes, and one six cents off fails', () => {
  // A-3 (127) with 16 cycles: 508 bytes is 0.7 cents flat, 510 is 7.5 flat
  assert.deepEqual(tuning(modWith({ 0: [1, 127, 0, 0] }, saw(508, 16, 3))), []);
  assert.equal(tuning(modWith({ 0: [1, 127, 0, 0] }, saw(510, 16, 3))).length, 1);
});

test('a slide down is judged where it goes', () => {
  const cells = { 0: [1, 127, 0, 0] };
  for (let r = 1; r < 20; r++) cells[r] = [0, 0, 2, 0x08];
  assert.ok(images(modWith(cells)).length);
});

test('finetune and the effects the replay does not model are refused', () => {
  assert.ok(fails(modWith({ 0: [1, 127, 0, 0] }, saw(508, 16, 3), { fine: 1 })).some((m) => m.includes('finetune')));
  assert.ok(fails(modWith({ 0: [1, 127, 0xe, 0x31] })).some((m) => m.includes('E3x')));
});

test('a pattern loop is followed: a slide inside it is judged where its passes take it', () => {
  // 202 on rows 1-2 (10 periods a row at speed 6) inside E60 (row 1) .. E63 (row 2) on channel 2: four passes, 127 to 207
  const { all } = soundingPeriods(modWith({ 0: [1, 127, 0, 0], 1: [0, 0, 0x2, 0x02], 2: [0, 0, 0x2, 0x02],
    '1,1': [0, 0, 0xe, 0x60], '2,1': [0, 0, 0xe, 0x63] }));
  assert.equal(Math.max(...all.get(1)), 127 + 4 * 2 * 10);
});

test('a sample given alone is judged at the period it inherits', () => {
  // a one-shot at period 254, then the eight-cycle loop selected with a note-less E91 retrigger
  const out = images(modWith({ 0: [2, 254, 0, 0], 1: [1, 0, 0xe, 0x91] }));
  assert.ok(out.some((m) => m.includes('sample 1') && m.includes('period 254')));
});

test('a glide is tuned where it holds, not where it passes', () => {
  const cells = { 0: [1, 151, 0, 0], 1: [0, 127, 3, 1] };
  for (let r = 2; r < 12; r++) cells[r] = [0, 0, 3, 0];
  assert.deepEqual(glideLead(cells), []);
});

test('a glide that stops short, and a fine slide, hold where they stop', () => {
  assert.ok(glideLead({ 0: [1, 151, 0, 0], 1: [0, 127, 3, 1], 2: [0, 0, 3, 0] }).some((m) => m.includes('period 141')));
  assert.ok(glideLead({ 0: [1, 151, 0, 0], 1: [0, 0, 0xe, 0x18] }).some((m) => m.includes('period 143')));
});

test('a sample given during a glide, and a slow glide, hold nothing on the way', () => {
  const during = { 0: [1, 151, 0, 0], 1: [0, 127, 3, 1], 2: [1, 0, 3, 0] };
  for (let r = 3; r < 12; r++) during[r] = [0, 0, 3, 0];
  assert.deepEqual(glideLead(during), []);
  const slow = { 0: [1, 151, 0, 0], '0,1': [0, 0, 0xf, 2], 1: [0, 127, 3, 1] };
  for (let r = 2; r < 40; r++) slow[r] = [0, 0, 3, 0];
  assert.deepEqual(glideLead(slow), []);
});

test('a note overwritten on its own tick is not judged; the period that sounds is', () => {
  // 151 struck again with E18 on every row: only 143 sounds (review round 5's case, fixed here)
  const cells = {};
  for (let r = 0; r < 64; r++) cells[r] = [r ? 0 : 1, 151, 0xe, 0x18];
  const out = tuning(modWith(cells, saw(506, 16, 3)));
  assert.ok(out.some((m) => m.includes('period 143')) || !out.length);
  assert.ok(!out.some((m) => m.includes('period 151')), out.join('\n'));
  const { held } = soundingPeriods(modWith(cells, saw(506, 16, 3)));
  assert.ok(!held.get(1).has(151));
});

test('a sample given after a vibrato plays at the period mt_pernop restores', () => {
  const out = images(modWith({ 0: [2, 143, 0, 0], 1: [0, 0, 4, 0x1f], 2: [1, 0, 0, 0] }, saw(506, 16, 11)));
  assert.deepEqual(out, []);
});

test('a vibrato followed by Cxx holds its last period, and a channel at volume 0 is not judged', () => {
  const vib = { 0: [1, 127, 0, 0], 1: [0, 0, 4, 0x48] };
  assert.ok(glideLead({ ...vib, 2: [0, 0, 0xc, 0x20] }).length, 'Cxx keeps the vibrato period: ptplayer plays it off key');
  assert.deepEqual(glideLead({ ...vib, 2: [0, 0, 0xc, 0x00] }), []);
  assert.deepEqual(glideLead({ ...vib, 2: [0, 0, 0xa, 0x01] }), [], 'Axy sets the period back on tick 0');
});

test('volume slides write the period back (set_pervol), as fine volume slides do', () => {
  // Review: EAx/EBx and 6xy end in set_pervol, so the vibrato's last period does not hold
  const vib = { 0: [1, 127, 0, 0], 1: [0, 0, 4, 0x48] };
  assert.deepEqual(glideLead({ ...vib, 2: [0, 0, 0xe, 0xa1] }), []);
  assert.deepEqual(glideLead({ ...vib, 2: [0, 0, 0xe, 0xb1] }), []);
  assert.deepEqual(glideLead({ 0: [1, 127, 0, 0], 1: [0, 0, 4, 0x48], 2: [0, 0, 6, 0x01], 3: [0, 0, 0xc, 0x20] }), []);
});

test('the gate limit is the one the exporter splits on', () => assert.equal(LIMIT_DB, -37));

test('modLoopTol and modLoopMax: the defaults change nothing; a song may take shorter loops; bad values are refused', () => {
  const s = song([[{ 0: { note: 'C-5', instrument: 0 }, 8: { note: 'E-5', instrument: 0 } }]]);
  const base = convert(s);
  assert.ok(Buffer.from(convert({ ...s, modLoopTol: 0.0003, modLoopMax: 4096 }).buffer).equals(Buffer.from(base.buffer)));
  assert.ok(base.mod.samples[0].replen > 256, `the default loop is ${base.mod.samples[0].replen} bytes`);
  const short = convert({ ...s, modLoopMax: 256 });
  assert.ok(short.mod.samples[0].replen <= 256);
  assert.ok([...short.warnings.keys()].some((w) => /at 256 bytes \(one period, where that is longer\)/.test(w)));
  const loose = convert({ ...s, modLoopTol: 0.002 });
  assert.ok(loose.mod.samples[0].replen < base.mod.samples[0].replen);
  for (const bad of [{ modLoopTol: 0 }, { modLoopTol: 0.02 }, { modLoopTol: '0.002' }, { modLoopTol: [0.002] },
    { modLoopMax: 32 }, { modLoopMax: 100.5 }, { modLoopMax: 8192 }, { modLoopMax: '256' }])
    assert.throws(() => songToMod({ ...s, ...bad }), /modLoop/);
});

// Multi-cycle waves. A pwm
// lead: `cycles` pulses of 32 frames whose width sweeps
// 0.5 -> 0.13 -> 0.5 over the loop; C-5 is middle C.
const pwm = (cycles = 64, name = 'pwm lead') => {
  const d = [];
  for (let c = 0; c < cycles; c++) {
    const duty = 0.5 - 0.37 * (0.5 - 0.5 * Math.cos(2 * Math.PI * c / cycles)), high = Math.round(duty * 32);
    for (let j = 0; j < 32; j++) d.push((j < high ? 1 : -1) - (2 * high - 32) / 32);
  }
  return { name, samplerate: 44100, c5speed: Math.round(32 * 261.6256), loop: { start: 0, end: d.length }, channels: [d.map((v) => v * 0.5)] };
};
// a detuned stack: k cycles of a saw at weight 1, k - 1 and k + 1 at `side`
const stack = (k, side) => Array.from({ length: 32 * k }, (_, i) => [[k, 1], [k - 1, side], [k + 1, side]]
  .reduce((v, [m, w]) => { for (let h = 1; h <= 8; h++) v += w * Math.sin(2 * Math.PI * m * h * i / (32 * k)) / h; return v; }, 0));
const lead = (notes, instrument = 0) => { const ch = {}; notes.forEach((n, i) => { ch[i * 4] = { note: n, instrument }; }); return ch; };
// C-7 plays at A-3, so F-6, G-6, A#6 and B-6 land on D-3, E-3, G-3 and G#3: +2.6 to -5.8 cents
const WIDE = ['C-5', 'E-5', 'G-5', 'C-6', 'E-6', 'F-6', 'G-6', 'A#6', 'B-6', 'C-7'];

test('waveCycles reads a pwm sweep and a detuned stack, and nothing from an even stack or noise', () => {
  assert.equal(waveCycles(pwm(64).channels[0]), 64);
  assert.equal(waveCycles(stack(128, 0.8)), 128, 'a fat lead (a stacked loop): its centre voice');
  assert.equal(waveCycles(stack(80, 1)), 0, 'three equal voices have no one pitch');
  let x = 1;
  assert.equal(waveCycles(Array.from({ length: 4410 }, () => ((x = (x * 16807) % 2147483647) / 2147483647) - 0.5)), 0);
  assert.equal(waveCycles(CYCLE), 1, 'a single cycle reads as before');
});

test('a multi-cycle wave is left as it is unless the song opts in (modWaves)', () => {
  const s = song([[lead(WIDE)]]);
  s.samples = [pwm(64)];
  const plain = convert(s);
  assert.deepEqual(plain.splits, []);
  assert.equal(plain.samples[0].plan.shift, undefined, 'not retuned');
  assert.ok(Buffer.from(convert({ ...s, modWaves: false }).buffer).equals(Buffer.from(plain.buffer)));
  // the gate still reads it, and finds what ProTracker's periods do to it
  assert.ok(checkMod(plain.mod).worst.get(1).tune);
  for (const bad of ['no', true, 0, 'whole']) assert.throws(() => songToMod({ ...s, modWaves: bad }), /modWaves/);
});

test('a multi-cycle lead is copied and retuned, so the gate reads and passes every held note', () => {
  const s = { ...song([[lead(WIDE)]]), modWaves: 'copies' };
  s.samples = [pwm(64)];
  const { mod, splits, warnings } = convert(s);
  assert.equal(splits.length, 1, 'copies by tuning');
  assert.ok(splits[0].copies.length >= 2 && splits[0].copies.length <= 3, `${splits[0].copies.length} copies`);
  const { worst } = checkMod(mod);
  assert.ok(worst.get(1).tune, 'the gate reads its pitch');
  assert.deepEqual(fails(mod), []);
  assert.ok(![...warnings.keys()].some((w) => /cents apart/.test(w)));
  // every copy keeps the source's rate at most (never upsampled): the top copy plays C-7 at A-3
  assert.ok(Math.max(...mod.samples.filter((x) => x.len).map((x) => x.len)) <= 2 * 64 * 32);
});

test('modWaves \'one\' keeps a wave in one retuned copy: the gate then finds its notes ProTracker can\'t tune', () => {
  const s = { ...song([[lead(WIDE)]]), modWaves: 'one' };
  s.samples = [pwm(64)];
  const { mod, splits, warnings } = convert(s);
  assert.equal(splits.length, 0);
  assert.equal(mod.samples.filter((x) => x.len).length, 1);
  assert.ok([...warnings.keys()].some((w) => /pwm lead: notes sharing one copy are [\d.]+ cents apart/.test(w)));
  assert.ok(tuning(mod).length, 'one copy can\'t hold D-3, G-3 and G#3 within 3 cents');
  assert.ok(!tuning(mod).some((m) => !/sample 1 \(pwm lead\)/.test(m)));
});

test('waves give way first within 31 samples: a single cycle keeps its copies', () => {
  const hits = Array.from({ length: 28 }, (_, i) => ({ name: `hit ${i}`, samplerate: 8000, channels: [Array.from({ length: 64 }, (_, j) => Math.sin(j / 3))] }));
  const lane = { 0: { note: 'C-5', instrument: 0 }, 8: { note: 'A-6', instrument: 0 } };
  const alone = convert({ ...song([[lane]]), samples: [LEAD, ...hits] });
  const s = { ...song([[lane, lead(WIDE, 1)]]), modWaves: 'copies' };
  s.samples = [LEAD, pwm(64), ...hits];
  const { mod, splits, warnings } = convert(s);
  assert.ok(mod.samples.filter((x) => x.len).length <= 31);
  assert.deepEqual(splits.map((x) => [x.sample, x.copies.length]), [[0, alone.splits[0].copies.length]]);
  assert.ok([...warnings.keys()].some((w) => /multi-cycle waves kept in one retuned copy to stay within 31 samples: pwm lead/.test(w)));
});

test('groupWave puts every copy at one offset and covers the error windows', () => {
  // C-7 at A-3: F-6, G-6, A#6, B-6 on D-3 (+2.6), E-3 (-4.8), G-3 (-5.4), G#3 (-5.8); C-5 on A-1 (0.0)
  const units = [[84], [77], [79], [82], [83], [60]];
  const { groups, of } = groupWave(units);
  assert.equal(groups.length, 2);
  assert.deepEqual([of[1], of[5], of[3], of[4]], [of[0], of[0], of[2], of[2]]);
  assert.notEqual(of[0], of[2]);
  // one offset for all: IT note minus MOD note is the same in each copy
  assert.equal(new Set(groups.map((g) => g.top - (33 - g.t))).size, 1);
  const one = groupWave(units, 3, () => 33, true);
  assert.equal(one.groups.length, 1);
  assert.equal(one.groups[0].t, 0, 'one copy stays at the source\'s rate');
});

// Open 4: a downward slide (or a glide from a slid pitch) is in the harmonic cap's lowest rate.
test('a slide under the copy\'s lowest note caps its harmonics there, so its periods don\'t image', () => {
  const fall = { 0: { note: 'C-6', instrument: 0 } };
  for (let r = 1; r < 6; r++) fall[r] = { fx: 'E04' };   // 6.25 semitones: a fall Paula can play image-free
  const held = convert(song([[{ 0: { note: 'C-6', instrument: 0 } }]]));
  const slid = convert(song([[fall]]));
  assert.ok(slid.samples[0].plan.lowRate < held.samples[0].plan.lowRate);
  assert.ok(slid.samples[0].plan.harmonics < held.samples[0].plan.harmonics);
  assert.deepEqual(images(slid.mod), []);
  // the narrowing step judges the notes (a narrower copy can't help a slide), so no more copies
  assert.equal(slid.mod.samples.filter((x) => x.len).length, 1);
});

// Review of the branch: the cap follows the MOD as written.
test('a slide the converter drops for a note\'s volume does not cap the copy', () => {
  const notes = (fx) => ({ 0: { note: 'C-6', instrument: 0 }, 8: { note: 'C-6', instrument: 0 }, 16: { note: 'C-6', instrument: 0, vol: 'v32', fx } });
  const vol = convert(song([[notes()]]));
  const both = convert(song([[notes('E40')]]));
  assert.equal(at(both.mod, 0, 16).cmd, 0xc, 'the volume took the cell: no slide survives');
  assert.ok(both.warnings.has('effect E dropped for the note volume'));
  assert.equal(both.samples[0].plan.harmonics, vol.samples[0].plan.harmonics);
  assert.ok(Buffer.from(both.buffer).equals(Buffer.from(vol.buffer)));
});

test('a kept slide caps the copy at the period ptplayer reaches, in whole period steps', () => {
  // C-6 plays at A-3 (period 127); E01 for a row is 5/16 semitone in IT (period 130), but 1 period a tick in the MOD (132)
  const saw = { ...LEAD, name: 'saw', channels: [Array.from({ length: 128 }, (_, i) => 0.9 * (i / 64 - 1))] };
  const { mod } = convert({ ...song([[{ 0: { note: 'C-6', instrument: 0 }, 1: { fx: 'E01' } }]]), samples: [saw] });
  assert.equal(Math.max(...soundingPeriods(mod).all.get(1)), 132);
  assert.deepEqual(images(mod), []);
});

test('the cap follows a slide through a kept pattern loop', () => {
  // E01 on rows 1-4 inside SB0 (row 1) .. SB3 (row 5): four passes take C-6 from period 127 to 207
  const saw = { ...LEAD, name: 'saw', channels: [Array.from({ length: 128 }, (_, i) => 0.9 * (i / 64 - 1))] };
  const lane = { 0: { note: 'C-6', instrument: 0 } };
  for (let r = 1; r <= 4; r++) lane[r] = { fx: 'E01' };
  const m = convert({ ...song([[lane, { 1: { fx: 'SB0' }, 5: { fx: 'SB3' } }]]), samples: [saw] });
  assert.ok(![...m.warnings.keys()].some((w) => /pattern loop|harmonic cap/.test(w)), [...m.warnings.keys()].join('\n'));
  assert.equal(Math.max(...soundingPeriods(m.mod).all.get(1)), 207);
  assert.deepEqual(images(m.mod), []);
  assert.equal(m.samples[0].plan.harmonics, 3);
});

// Review round 3: a pattern delay and a break on a loop's row change the path ptplayer plays.
// Since a later audit the exporter drops such a loop (IT plays it otherwise, json2mod
// compareFlow); the replay is still checked on the cell written back by hand (withE63).
const SAW = { ...LEAD, name: 'saw', channels: [Array.from({ length: 128 }, (_, i) => 0.9 * (i / 64 - 1))] };
const withE63 = (m, row) => {
  const b = Buffer.from(m.buffer), o = 1084 + m.mod.orders[0] * 1024 + row * 16 + 4;   // order 0, channel 2
  b[o + 2] = (b[o + 2] & 0xf0) | 0xe;
  b[o + 3] = 0x63;
  return parseMod(b);
};
test('a pattern delay on a loop\'s row runs its E6x again: the cap follows the path that never leaves', () => {
  const lane = { 0: { note: 'C-6', instrument: 0 } };
  for (let r = 1; r <= 4; r++) lane[r] = { fx: 'E01' };
  const m = convert({ ...song([[lane, { 1: { fx: 'SB0' }, 5: { fx: 'SB3' } }, { 5: { fx: 'SE1' } }]]), samples: [SAW] });
  assert.ok(m.warnings.has('pattern loop (SBx) with a pattern delay (SEx) on its row: dropped (libopenmpt and ProTracker repeat it differently; pattern 0 row 5 channel 2)'),
    [...m.warnings.keys()].join('\n'));
  assert.equal(Math.max(...soundingPeriods(m.mod).all.get(1)), 147, 'rows 1-4 once: 20 E01 ticks');
  assert.deepEqual(images(m.mod), []);
  // ptplayer with E63 and EE1 on row 5: E63 counts down twice a pass and jumps back on every pass
  assert.equal(Math.max(...soundingPeriods(withE63(m, 5)).all.get(1)), 856);
});

test('a break on a loop\'s row enters the next order at row 0 while the loop jumps back', () => {
  const next = {};
  for (let r = 0; r < 16; r++) next[r] = { fx: 'E01' };
  const m = convert({ ...song([[{ 0: { note: 'C-6', instrument: 0 } }, { 1: { fx: 'SB0' }, 5: { fx: 'SB3' } }, { 5: { fx: 'C10' } }], [next]]), samples: [SAW] });
  assert.ok([0, 1, 2, 3].some((c) => at(m.mod, 0, 5, c).cmd === 0xd && at(m.mod, 0, 5, c).par === 0x16), 'the exporter writes D16');
  assert.ok(m.warnings.has('pattern loop (SBx) with a jump or break on its row: dropped (ProTracker players disagree on which wins; pattern 0 row 5 channel 2)'),
    [...m.warnings.keys()].join('\n'));
  // ptplayer with E63 beside the D16: rows 0-15 of the next order play, 16 x 5 E01 ticks
  assert.equal(Math.max(...soundingPeriods(withE63(m, 5)).all.get(1)), 207);
});

// Review round 4: each repeat of a delayed row steps the pattern on its own.
test('a loop that runs out on a pattern delay\'s repeat goes on at its first row + 1: the cap follows it', () => {
  // the note on row 1 starts each pass; E04 (202) adds 30 a pass. The second time row 5 plays, E63 jumps back
  // on its first pass and runs out on the repeat, which ptplayer steps from row 1: row 2 slides on from 157 to 187.
  const lane = { 1: { note: 'C-6', instrument: 0 } };
  for (let r = 2; r <= 4; r++) lane[r] = { fx: 'E04' };
  const m = convert({ ...song([[lane, { 1: { fx: 'SB0' }, 5: { fx: 'SB3' } }, { 5: { fx: 'SE1' } }]]), samples: [SAW] });
  assert.ok([...m.warnings.keys()].some((w) => /pattern loop \(SBx\) with a pattern delay \(SEx\) on its row: dropped/.test(w)));
  const mod = withE63(m, 5), { rows, loop } = modPath(mod);
  assert.deepEqual(rows.slice(5).map(([, r, n]) => n > 1 ? `${r}x${n}` : r), ['5x2', 1, 2, 3, 4, '5x2']);
  assert.equal(rows[loop][1], 2, 'then row 2, and round again');
  assert.equal(Math.max(...soundingPeriods(mod).all.get(1)), 187);
});

// The arpeggio-energy warning.
test('an arpeggio too wide for its copy is named, with what its copy keeps', () => {
  const stabs = { 0: { note: 'B-4', instrument: 0, fx: 'J38' }, 8: { note: 'D-5', instrument: 0 }, 16: { note: 'G-5', instrument: 0 },
    24: { note: 'B-4', instrument: 0, fx: 'J38' } };
  const { warnings } = convert(song([[stabs]]));
  const w = [...warnings.keys()].filter((m) => /arpeggio/.test(m));
  assert.equal(w.length, 1, w.join('\n'));
  assert.match(w[0], /^lead( \d+)?: arpeggio B-4 J38 spans 8 semitones on one copy, which keeps \d+ harmonics \([\d.]+% of the energy\) for the \d+ note events it plays: voice it within \d semitones$/);
  assert.equal(warnings.get(w[0]), 2, 'once per arpeggio event');
  const plain = convert(song([[{ 0: { note: 'B-4', instrument: 0 }, 8: { note: 'D-5', instrument: 0 }, 16: { note: 'G-5', instrument: 0 } }]]));
  assert.ok(![...plain.warnings.keys()].some((m) => /arpeggio/.test(m)));
});
