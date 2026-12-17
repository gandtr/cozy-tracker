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
