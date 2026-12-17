#!/usr/bin/env node
/**
 * Lantern Field: the adaptive starter's cue. An original piece written for this example.
 *
 * Run it from the repository root:  node examples/adaptive-starter/song.gen.js
 * It writes song.json beside it; then build the module and manifest with
 *   node tools/json2it.js examples/adaptive-starter/song.json examples/adaptive-starter/song.it
 *
 * PLAN
 * - Tonic D. Explore is D dorian (D E F G A B C: the B natural gives the G major chord).
 *   Combat is D minor (B flat) with A major as its dominant (C sharp, the leading tone).
 * - 120 BPM, speed 6: a row is 0.125 s, 4 rows a beat, 16 rows a 4/4 bar (2 s).
 *   Every pattern is ONE bar, so a transition waits at most one bar (2 s) for the bar line.
 * - Sections (positions in `order`):
 *     explore  orders 0-7   8 bars  Dm  G7  Dm  Am | Dm  G7  C   Dm   (question | answer)
 *     bridge   order  8     1 bar   Bb (2 beats) -> A (2 beats): brings in the B flat of D minor
 *                                   and stops on the dominant, so combat's first Dm is an arrival
 *     combat   orders 9-16  8 bars  Dm  Bb  C   A  | Dm  Bb  Gm7 A    (ends on A, loops to Dm)
 *   The runtime loops a section until the game asks for another; it starts in explore.
 * - Layers (a layer sounds when the game's intensity is at or above `above`):
 *     bed    channels 0, 1  above 0     two pad voices, voice-led chord tones, always on
 *     bass   channel  2     above 0.25 held roots in explore, plucked eighths in combat
 *     drums  channels 3, 4  above 0.5  kick/snare lane and hats: half-time in explore, driving in combat
 *     lead   channel  5     above 0.75 the tune: a kalimba in explore, a brass lead in combat
 * - The motif: a pickup a fourth below, a rise, a held target (A5 D6 F6). Combat plays it in
 *   tighter rhythm over the minor chords; the bridge's brass climbs C#6 E6 A6 into it.
 * - Every bar starts each channel with a note or a cut on row 0 and lowers its pad before
 *   the bar line, so any bar line is a clean place to leave a section or enter one.
 *
 * Nobody has auditioned this cue yet: lint and renders check it, they do not judge it.
 */
import { writeSong, up } from '../../songs/lib.js'; // up(note, semitones) transposes a note name

const ROWS = 16; // one bar a pattern
// Sample slots (the order of `samples` below).
const S = { pad: 0, bassHeld: 1, bassPluck: 2, kickSoft: 3, kick: 4, rim: 5, snare: 6, shaker: 7, hat: 8, kalimba: 9, brass: 10 };

// Bass notes per chord: the root, and the fifth the explore bass leans on (kept within D-3..C-4).
const BASS = {
  Dm: ['D-3', 'A-3'], G7: ['G-3', 'D-3'], Am: ['A-3', 'E-3'], C: ['C-3', 'G-3'],
  Bb: ['A#2', 'F-3'], A: ['A-2', 'E-3'], Gm7: ['G-2', 'D-3'],
};

// ---- the tune: [row, note, rows] per bar ---------------------------------------------------
// Strong beats (rows 0, 4, 8, 12) are chord tones; passing notes sit on off-rows and are short.
const EXPLORE = [
  // chord, pad voices (low, high), lead
  ['Dm', ['F-4', 'A-4'], [[0, 'A-5', 2], [2, 'D-6', 2], [4, 'F-6', 6], [10, 'E-6', 2], [12, 'D-6', 4]]], // the motif
  ['G7', ['F-4', 'B-4'], [[0, 'D-6', 4], [4, 'B-5', 4], [8, 'G-5', 8]]],
  ['Dm', ['F-4', 'A-4'], [[0, 'A-5', 2], [2, 'D-6', 2], [4, 'A-6', 6], [10, 'G-6', 2], [12, 'F-6', 4]]], // reaches higher
  ['Am', ['E-4', 'A-4'], [[0, 'E-6', 4], [4, 'C-6', 4], [8, 'E-6', 8]]], // the question ends on E
  ['Dm', ['F-4', 'A-4'], [[0, 'A-5', 2], [2, 'D-6', 2], [4, 'F-6', 6], [10, 'E-6', 2], [12, 'D-6', 4]]],
  ['G7', ['F-4', 'B-4'], [[0, 'D-6', 4], [4, 'B-5', 4], [8, 'D-6', 4], [12, 'F-6', 4]]],
  ['C', ['E-4', 'C-5'], [[0, 'E-6', 4], [4, 'G-6', 4], [8, 'E-6', 2], [10, 'D-6', 2], [12, 'C-6', 4]]],
  ['Dm', ['F-4', 'A-4'], [[0, 'D-6', 8], [8, 'A-5', 4]]], // the answer lands on D, then breathes
];
const BRIDGE = [
  // two chords in one bar: [row, chord, pad voices]; the brass climbs into combat
  [[0, 'Bb', ['F-4', 'D-5']], [8, 'A', ['E-4', 'C#5']]],
  [[0, 'F-6', 4], [4, 'D-6', 4], [8, 'C#6', 2], [10, 'E-6', 2], [12, 'A-6', 3]],
];
const COMBAT = [
  ['Dm', ['F-4', 'D-5'], [[0, 'A-5', 2], [2, 'D-6', 2], [4, 'F-6', 6], [10, 'E-6', 2], [12, 'D-6', 4]]], // the motif, tighter
  ['Bb', ['F-4', 'D-5'], [[0, 'D-6', 3], [4, 'A#5', 3], [8, 'F-6', 6]]],
  ['C', ['E-4', 'C-5'], [[0, 'E-6', 3], [4, 'G-6', 3], [8, 'G-6', 4], [12, 'E-6', 3]]],
  ['A', ['E-4', 'C#5'], [[0, 'E-6', 6], [8, 'C#6', 4], [12, 'E-6', 3]]], // C# leans into D
  ['Dm', ['F-4', 'D-5'], [[0, 'A-5', 2], [2, 'D-6', 2], [4, 'A-6', 6], [10, 'G-6', 2], [12, 'F-6', 4]]], // the high point
  ['Bb', ['F-4', 'D-5'], [[0, 'F-6', 3], [4, 'D-6', 3], [8, 'A#5', 6]]],
  ['Gm7', ['F-4', 'A#4'], [[0, 'A#5', 3], [4, 'D-6', 3], [8, 'G-6', 4], [12, 'F-6', 3]]],
  ['A', ['E-4', 'C#5'], [[0, 'E-6', 6], [8, 'C#6', 3], [12, 'A-5', 3]]],
];

// ---- voices --------------------------------------------------------------------------------
const ev = (note, instrument, vol) => ({ note, instrument, vol: `v${vol}` });

// A looped sample (pad, held bass, brass) holds at full level until cut, so a sustained note is
// written with its volume shape and a cut: swell or accent, hold, ease off, then ^^.
function held(ch, row, note, rows, instrument, [attack, hold]) {
  ch[row] = ev(note, instrument, attack);
  if (rows > 2) ch[row + 1] = { vol: `v${hold}` };
  if (rows > 3) ch[row + rows - 1] = { vol: `v${Math.round(hold * 0.6)}` };
  if (row + rows < ROWS) ch[row + rows] = { note: '^^' };
}

// Two pad voices for each chord span: fade in, hold low, dip before the change (the next
// chord's note replaces the loop, so the dip keeps the change from clicking).
function pads(spans) {
  const low = {}, high = {};
  spans.forEach(([row, , voices], i) => {
    const end = spans[i + 1]?.[0] ?? ROWS;
    voices.forEach((note, v) => {
      const ch = v ? high : low;
      ch[row] = ev(note, S.pad, 12);
      ch[row + 1] = { vol: 'v17' };
      ch[row + 2] = { vol: 'v20' };
      ch[end - 1] = { vol: 'v12' };
    });
  });
  return [low, high];
}

function bass(spans, combat) {
  const ch = {};
  spans.forEach(([row, chord], i) => {
    const end = spans[i + 1]?.[0] ?? ROWS;
    const [root, fifth] = BASS[chord];
    if (combat) {
      // Plucked eighths: root, root, octave, root ... with accents on the beats. The pluck decays
      // by itself, so it needs no cut.
      const line = ['root', 'root', 'oct', 'root', 'root', 'root', 'fifth', 'oct'];
      for (let r = row; r < end; r += 2) {
        const step = line[(r / 2) % 8];
        const note = step === 'oct' ? up(root, 12) : step === 'fifth' ? up(root, 7) : root;
        ch[r] = ev(note, S.bassPluck, r % 4 === 0 ? 46 : 32);
      }
    } else {
      // Half time: a long root, a short repeat of it, then the fifth into the next bar.
      held(ch, row, root, 7, S.bassHeld, [36, 30]);
      held(ch, row + 10, root, 2, S.bassHeld, [26, 22]);
      held(ch, row + 12, fifth, 4, S.bassHeld, [30, 26]);
    }
  });
  return ch;
}

function lead(notes, combat) {
  const ch = {};
  for (const [row, note, rows] of notes) {
    const strong = row % 4 === 0;
    if (combat) held(ch, row, note, rows, S.brass, strong ? [34, 38] : [30, 33]);
    else ch[row] = ev(note, S.kalimba, strong ? 42 : 34); // the kalimba rings and fades by itself
  }
  if (!ch[0]) ch[0] = { note: '^^' }; // a rest on row 0 still silences what came before
  return ch;
}

// Drums on two channels: kick and snare share one lane, hats or shaker the other.
function drums(style) {
  const kit = {}, hats = {};
  const hit = (ch, row, inst, vol) => { ch[row] = ev('C-5', inst, vol); };
  if (style === 'explore') {
    hit(kit, 0, S.kickSoft, 48); hit(kit, 8, S.rim, 34); hit(kit, 11, S.kickSoft, 26);
    for (let r = 0; r < ROWS; r += 2) hit(hats, r, S.shaker, [24, 14, 18, 14][(r / 2) % 4]);
  } else if (style === 'bridge') {
    hit(kit, 0, S.kick, 54); hit(kit, 4, S.kick, 40);
    for (let r = 8; r < ROWS; r++) hit(kit, r, S.snare, 18 + 4 * (r - 8)); // a roll that grows into combat
    for (let r = 0; r < 8; r += 2) hit(hats, r, S.hat, r % 4 ? 16 : 26);
    hats[8] = { note: '^^' };
  } else {
    hit(kit, 0, S.kick, 56); hit(kit, 4, S.snare, 46); hit(kit, 6, S.kick, 36);
    hit(kit, 8, S.kick, 50); hit(kit, 10, S.kick, 30); hit(kit, 12, S.snare, 46);
    if (style === 'fill') { hit(kit, 13, S.snare, 24); hit(kit, 14, S.snare, 34); hit(kit, 15, S.snare, 44); }
    for (let r = 0; r < ROWS; r++) hit(hats, r, S.hat, r % 4 === 0 ? 28 : r % 2 ? 12 : 18);
  }
  return [kit, hats];
}

// One bar: `spans` are [row, chord, pad voices]; channel order is the layer plan above.
function bar(name, spans, melody, style) {
  const combat = style !== 'explore';
  return { name, rows: ROWS, channels: [...pads(spans), bass(spans, combat), ...drums(style), lead(melody, combat)] };
}

const patterns = [
  ...EXPLORE.map(([chord, voices, melody], i) => bar(`explore ${i + 1} ${chord}`, [[0, chord, voices]], melody, 'explore')),
  bar('bridge Bb-A', BRIDGE[0], BRIDGE[1], 'bridge'),
  ...COMBAT.map(([chord, voices, melody], i) => bar(`combat ${i + 1} ${chord}`, [[0, chord, voices]], melody, i % 4 === 3 ? 'fill' : 'combat')),
];
// The song's last row: cut the pads, so a player that plays the module straight through (no
// adaptive runtime) does not hold them forever. In the game the combat loop restarts them.
for (const ch of patterns.at(-1).channels.slice(0, 2)) ch[ROWS - 1] = { note: '^^' };

writeSong(import.meta.url, {
  title: 'Lantern Field',
  message: 'Adaptive starter cue: D dorian explore, a bridge, D minor combat.\nSource: examples/adaptive-starter/song.gen.js. All sounds synthesized.\nNot yet auditioned by a person.',
  bpm: 120, ticks: 6, mixvol: 76,
  samples: [
    { name: 'pad', synth: { preset: 'pad.warm' } },
    { name: 'bass held', synth: { preset: 'bass.round' } },
    { name: 'bass pluck', synth: { preset: 'bass.pluck' } },
    { name: 'kick soft', synth: { preset: 'kick.soft' } },
    { name: 'kick', synth: { preset: 'kick.punch' } },
    { name: 'rim', synth: { preset: 'rim' } },
    { name: 'snare', synth: { preset: 'snare.tight' } },
    { name: 'shaker', synth: { preset: 'shaker' } },
    { name: 'hat', synth: { preset: 'hat.closed' } },
    { name: 'kalimba', synth: { preset: 'keys.kalimba' } },
    { name: 'brass', synth: { preset: 'lead.brass' } },
  ],
  channelnames: { 0: 'pad low', 1: 'pad high', 2: 'bass', 3: 'kick snare', 4: 'hats', 5: 'lead' },
  channelpan: [22, 42, 32, 32, 40, 28],
  patterns,
  order: patterns.map((_, i) => i),
  adaptive: {
    layers: [
      { name: 'bed', channels: [0, 1], above: 0 },
      { name: 'bass', channels: [2], above: 0.25 },
      { name: 'drums', channels: [3, 4], above: 0.5 },
      { name: 'lead', channels: [5], above: 0.75 },
    ],
    sections: { explore: [0, 7], bridge: [8, 8], combat: [9, 16] },
    loop: 'explore',
  },
});
