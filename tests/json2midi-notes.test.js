// tools/json2midi.js note by note against playback: retriggers (Qxy) checked tick by tick against a
// libopenmpt render of the same song, and the pitch a SID wavetable sounds.
import test from 'node:test';
import assert from 'node:assert/strict';
import { songToMidi } from '../tools/json2midi.js';
import { resolveSample } from '../tools/resolve-sample.js';
import itwriter from '../vendor/itwriter/index.js';
import factory from '../player/vendor/chiptune3/libopenmpt.worklet.js';

const lib = await factory();
const RATE = 48000;
const itBytes = (s) => new Uint8Array(itwriter({ ...s, samples: s.samples.map(resolveSample) }));

/** Mono PCM of a song as libopenmpt plays it once. */
function pcm(song) {
  const bytes = itBytes(song);
  const p = lib._malloc(bytes.length);
  lib.HEAPU8.set(bytes, p);
  const m = lib._openmpt_module_create_from_memory(p, bytes.length, 0, 0, 0);
  lib._free(p);
  const N = 1024, l = lib._malloc(N * 4), r = lib._malloc(N * 4), out = [];
  for (let n; (n = lib._openmpt_module_read_float_stereo(m, RATE, N, l, r));)
    for (let i = 0; i < n; i++) out.push(lib.HEAPF32[l / 4 + i] + lib.HEAPF32[r / 4 + i]);
  lib._free(l); lib._free(r);
  lib._openmpt_module_destroy(m);
  return out;
}

/** The notes of a MIDI file, every track: [{ key, on, off }] in MIDI ticks (offs paired first in, first out). */
function midiNotes(bytes) {
  const b = Buffer.from(bytes), notes = [];
  let at = 14;
  while (at < b.length) {
    const end = at + 8 + b.readUInt32BE(at + 4), open = new Map();
    at += 8;
    const vlq = () => { let v = 0, x; do { x = b[at++]; v = v * 128 + (x & 127); } while (x & 128); return v; };
    for (let tick = 0; at < end;) {
      tick += vlq();
      const status = b[at++];
      if (status === 0xff) { at++; const len = vlq(); at += len; continue; }
      if ((status & 0xf0) === 0xc0) { at++; continue; }
      const key = b[at++], vel = b[at++];
      if ((status & 0xf0) === 0x90 && vel) { const n = { key, on: tick, off: null }; notes.push(n); (open.get(key) ?? open.set(key, []).get(key)).push(n); }
      else open.get(key).shift().off = tick;
    }
  }
  return notes.sort((x, y) => x.on - y.on);
}

// ---------------------------------------------------------------------------------------------- retriggers

// bpm 125, speed 6: a tracker tick is 0.02 s (960 frames), a row 6 ticks; the MIDI file has 4 rows a beat at
// 480 ppq, so 20 MIDI ticks a tracker tick.
const TICK = 960, MIDI_TICK = 20;
const noise = (seconds) => ({ name: 'noise', synth: { wave: 'noise', seconds, samplerate: 10000, decay: 0 } });
const one = (seconds, cells, rows) => ({ bpm: 125, ticks: 6, samples: [noise(seconds)], patterns: [{ rows, channels: [cells] }], order: [0] });

/**
 * What libopenmpt plays, tick by tick over the song's `ticks`: the ticks a note starts on (where the render
 * repeats the sample's own first frames) and the ticks it sounds on.
 */
function played(song, ticks) {
  const a = pcm(song), peak = Math.max(...a.slice(0, TICK).map(Math.abs));
  const starts = [], sounding = [];
  for (let t = 0; t < ticks; t++) {
    let xy = 0, xx = 0, yy = 0, top = 0;
    for (let i = 0; i < 300; i++) { const x = a[i], y = a[t * TICK + i] ?? 0; xy += x * y; xx += x * x; yy += y * y; }
    for (let i = t * TICK; i < (t + 1) * TICK; i++) top = Math.max(top, Math.abs(a[i] ?? 0));
    if (xy / Math.sqrt(xx * yy || 1) > 0.9) starts.push(t);
    if (top > 0.1 * peak) sounding.push(t);
  }
  return { starts, sounding };
}
/** The same from the MIDI export: note-on ticks and the ticks some note covers, in tracker ticks. */
function written(song) {
  const notes = midiNotes(songToMidi(song).bytes);
  const sounding = new Set();
  for (const n of notes) for (let t = n.on / MIDI_TICK; t < n.off / MIDI_TICK; t++) sounding.add(t);
  return { starts: notes.map((n) => n.on / MIDI_TICK), sounding: [...sounding].sort((x, y) => x - y) };
}
const sameAsPlayback = (song, rows, what) => {
  const want = played(song, rows * 6), got = written(song);
  assert.deepEqual(got.starts, want.starts, `${what}: note-ons on the ticks libopenmpt starts the sample`);
  assert.deepEqual(got.sounding, want.sounding, `${what}: notes sound on the ticks libopenmpt plays`);
  return got;
};

test('a retrigger restarts the whole sample: a one-shot sounds on from its last retrigger, as libopenmpt plays it', () => {
  // A 0.05 s one-shot lasts 2.5 ticks. Q02 starts it on ticks 0, 2 and 4: it sounds through tick 6.
  const s = one(0.05, { 0: { instrument: 0, note: 'C-5', fx: 'Q02' } }, 2);
  assert.deepEqual(sameAsPlayback(s, 2, 'Q02'), { starts: [0, 2, 4], sounding: [0, 1, 2, 3, 4, 5, 6] });
  // Q00 on the next row goes on retriggering every 2 ticks, so the note never runs out.
  assert.deepEqual(sameAsPlayback(one(0.05, { 0: { instrument: 0, note: 'C-5', fx: 'Q02' }, 1: { fx: 'Q00' } }, 3), 3, 'Q02 then Q00').starts,
    [0, 2, 4, 6, 8, 10]);
  // A sample that has run out is not started again.
  assert.deepEqual(sameAsPlayback(one(0.05, { 0: { instrument: 0, note: 'C-5', fx: 'Q04' } }, 2), 2, 'Q04 after the sample ends').starts, [0]);
});

test('the retrigger count carries over from one Q row to the next, as libopenmpt plays it', () => {
  const cases = [
    // Q02 fires on 2 and 4; the count left from Q02 fires on 6, then Q05's on 11
    [{ 0: { instrument: 0, note: 'C-5', fx: 'Q02' }, 1: { fx: 'Q05' } }, 3, [0, 2, 4, 6, 11]],
    // a note on a row without Q leaves the count at 0: the next Q row fires on its first tick
    [{ 0: { instrument: 0, note: 'C-5' }, 1: { fx: 'Q04' } }, 3, [0, 6, 10]],
    // rows without Q do not count, and a note on one does not start the count again
    [{ 0: { instrument: 0, note: 'C-5', fx: 'Q04' }, 1: { note: 'C-5' }, 2: { fx: 'Q04' } }, 4, [0, 4, 6, 14]],
    // a note column entry on a Q row starts the count again, a key off included
    [{ 0: { instrument: 0, note: 'C-5', fx: 'Q04' }, 1: { note: 'C-5', fx: 'Q00' }, 2: { fx: 'Q00' } }, 4, [0, 4, 6, 10, 14]],
    [{ 0: { instrument: 0, note: 'C-5', fx: 'Q03' }, 1: { note: '==', fx: 'Q00' } }, 3, [0, 3, 9]],
  ];
  for (const [cells, rows, starts] of cases)
    assert.deepEqual(sameAsPlayback(one(0.5, cells, rows), rows, JSON.stringify(cells)).starts, starts);
});

// ---------------------------------------------------------------------------------------------- SID wavetables

/** The keys a SID song's notes are written on, and the report. */
function sidKeys(sample, notes = ['C-5']) {
  const s = { sid: { speed: 5 }, samples: [{ name: 'lead', ...sample }], order: [0],
    patterns: [{ rows: notes.length, channels: [Object.fromEntries(notes.map((note, i) => [i, { note, instrument: 0 }]))] }] };
  const { bytes, report } = songToMidi(s);
  return { keys: midiNotes(bytes).map((n) => n.key), report, approximated: report.approximated.map((d) => d.code) };
}
const adsr = [0, 9, 9, 4];

test('a SID wavetable step a number of semitones from the note moves the MIDI key by them', () => {
  // the repro: one saw step twelve semitones up sounds C-6 for C-5
  assert.deepEqual(sidKeys({ sid: { adsr, wave: [['saw', 12]] } }).keys, [72]);
  const bytes = Buffer.from(songToMidi({ sid: { speed: 5 }, samples: [{ sid: { adsr, wave: [['saw', 12]] } }], patterns: [{ rows: 2, channels: [{ 0: { note: 'C-5', instrument: 0 } }] }], order: [0] }).bytes);
  assert.ok(bytes.includes(Buffer.from([0x90, 0x48, 0x7f])), 'note-on key 72');
  // with the instrument's transpose, on every note
  const t = sidKeys({ sid: { adsr, wave: [['saw', 12]], transpose: -2 } }, ['C-5', 'E-5']);
  assert.deepEqual(t.keys, [70, 74]);
  assert.equal(t.report.tracks[0].transpose, 10);
  // a table that does not loop holds its last step: the steps before it are an attack (a scoop up to the note)
  assert.deepEqual(sidKeys({ sid: { adsr, wave: [['pulse', -4], ['pulse', -1], ['pulse', 7]] } }).keys, [67]);
  assert.deepEqual(sidKeys({ sid: { adsr, wave: [['pulse', -4], ['pulse', 0]] } }).approximated.filter((c) => c.startsWith('sid')), []);
  // a looping table whose noise step comes first sounds its first tonal step
  const n = sidKeys({ sid: { adsr, wave: [['pulse', 0], ['noise', 30], ['pulse', 5]], loop: 1 } });
  assert.deepEqual([n.keys, n.approximated.filter((c) => c.startsWith('sid'))], [[65], []]);
});

test('a SID arpeggio table is written at the pitch its cycle starts on, and reported', () => {
  const a = sidKeys({ sid: { adsr, wave: [['pulse', 4], ['pulse', 7], ['pulse', 12]], loop: 0 } }, ['C-5', 'A-4']);
  assert.deepEqual(a.keys, [64, 61]);
  const e = a.report.approximated.find((d) => d.code === 'sid-wavetable');
  assert.deepEqual([e.count, e.first], [1, { order: null, row: null, channel: null, instrument: 0 }]);
  assert.ok(!a.report.dropped.some((d) => d.code === 'sid-wavetable'));
  // a looping table of one pitch is no arpeggio (only the waveform changes)
  assert.ok(!sidKeys({ sid: { adsr, wave: [['pulse', 3], ['saw', 3]], loop: 0 } }).approximated.includes('sid-wavetable'));
});

test('a pitched SID instrument whose sounding step is a fixed note is written on that note, whatever the row\'s note', () => {
  // the driver plays the fixed note plus the instrument's transpose
  const f = sidKeys({ role: 'pitched', sid: { adsr, wave: [['pulse', 12], ['pulse', 'A-4']], transpose: 12 } }, ['C-5', 'E-3']);
  assert.deepEqual(f.keys, [69, 69]);
  // a drum (every step a fixed note) keeps its General MIDI key
  const d = sidKeys({ name: 'snare', sid: { adsr, wave: [['noise', 'C-6'], ['noise', 'C-5']] } });
  assert.deepEqual(d.keys, [38]);
});

// ---------------------------------------------------------------------------------------------- row delay with pattern loop

/** The rows libopenmpt plays, looping the song for ever, as [row, first tick] (bpm 125: 960 frames a tick), until `ticks`. */
function rowStarts(song, ticks) {
  const bytes = itBytes(song), CHUNK = 16;
  const p = lib._malloc(bytes.length);
  lib.HEAPU8.set(bytes, p);
  const m = lib._openmpt_module_create_from_memory(p, bytes.length, 0, 0, 0);
  lib._free(p);
  // (repeat for ever: with a single pass libopenmpt may take a pattern loop's jump back for the song's end and stop there)
  lib._openmpt_module_set_repeat_count(m, -1);
  const l = lib._malloc(CHUNK * 4), r = lib._malloc(CHUNK * 4), rows = [];
  for (let frame = 0, last = null; frame < ticks * TICK; frame += lib._openmpt_module_read_float_stereo(m, RATE, CHUNK, l, r)) {
    const at = `${lib._openmpt_module_get_current_order(m)}:${lib._openmpt_module_get_current_row(m)}`;
    if (at !== last) rows.push([lib._openmpt_module_get_current_row(m), Math.round(frame / TICK)]);
    last = at;
  }
  lib._free(l); lib._free(r);
  lib._openmpt_module_destroy(m);
  return rows;
}

test('a row delay (SEx) and a pattern loop (SBx) on one row play as libopenmpt plays them', () => {
  // Every row has a note on channel 2 whose key is 48 + its row, so the MIDI notes say which row played when.
  const marks = { 0: { note: 'C-4', instrument: 0 }, 1: { note: 'C#4' }, 2: { note: 'D-4' }, 3: { note: 'D#4' } };
  const fx = (row, f) => (f ? { [row]: { fx: f } } : {});
  const cases = [];
  for (const [se, sb] of [['SE1', 'SB1'], ['SE2', 'SB1'], ['SE1', 'SB3'], ['SE2', 'SB2'], ['SE3', 'SB5'], ['SE1', null], [null, 'SB2']])
    cases.push([fx(2, se), fx(2, sb)], [fx(2, sb), fx(2, se)]);
  // a loop start (SB0) of its own
  cases.push([{ ...fx(1, 'SB0'), ...fx(2, 'SE1') }, fx(2, 'SB3')]);
  for (const [a, b] of cases) {
    // the pattern twice in the order list: a loop's count and target carry over to its second play
    const s = { bpm: 125, ticks: 6, samples: [{ name: 'sine', synth: { wave: 'sine' } }], order: [0, 0],
      patterns: [{ rows: 4, channels: [a, b, marks] }] };
    const what = JSON.stringify([a, b]);
    const { bytes, report } = songToMidi(s);
    const got = midiNotes(bytes).map((n) => [n.key - 48, n.on / MIDI_TICK]);
    const ticks = Math.round(report.seconds / 0.02);
    const want = rowStarts(s, ticks + 1);
    assert.deepEqual(got, want.slice(0, got.length), `${what}: rows and the ticks they start on`);
    // the walk ends where libopenmpt, looping the song, starts the order list again
    assert.deepEqual(want[got.length], [0, ticks], `${what}: ${ticks} ticks`);
  }
});
