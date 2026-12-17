#!/usr/bin/env node
/**
 * json2midi — export a song JSON to a Standard MIDI File (format 1), to take an arrangement
 * into a DAW.
 *
 * Usage: node tools/json2midi.js songs/<song>.json [build/<song>.mid]
 *                                [--ppq 480] [--rows-per-beat N] [--meter 4/4] [--report <file.json>]
 *
 * - Track 0 is the conductor: the song title, the meter, the tempo map and a marker at the
 *   start of every adaptive section (`adaptive.sections`; `sid.sections` for a SID song).
 * - Then one track per instrument (song sample) that plays a note, named after it, whatever
 *   tracker channels it plays on. Pitched instruments get a MIDI channel each (1-9, 11-16,
 *   shared past 15 instruments) and a General MIDI program guessed from the preset or name;
 *   percussion goes to channel 10 on the GM drum key its preset or name suggests (kick 36,
 *   snare 38, closed hat 42, open hat 46, clap 39, toms by pitch, crash 49, shaker 70, ...).
 * - Tempo map: a row is 1/rowsPerBeat of a quarter note (default 24 / the song's `ticks`: 4 at
 *   speed 6, 8 at speed 3; 4 when that is not whole), so rows stay on the DAW's grid, and the
 *   tempo is whatever makes that row last what the tracker plays: 2.5 / bpm seconds per tick,
 *   times the speed. Every Axx (speed), Txx (tempo, and T0x/T1x slides row by row), SEx (row
 *   delay) and S6x (extra ticks) writes a tempo change or a longer row. SID rows last whole PAL
 *   frames (sid.speed, funktempo), as the SID driver plays them.
 * - The order list is exported once, in order: a jump back (a section's own loop, the song's
 *   loop) or out of its section is not followed, so every section appears once, at its marker.
 *   Speed, tempo and each channel's instrument and volume carry from one section into the next,
 *   as they do when the order list plays through (the length is the analysis' `metrics.seconds`).
 *   Pattern loops (SBx) are played out.
 * - Notes: a note lasts until the channel's next note, a cut (^^, SCx), a key off the sample
 *   answers to, the volume reaching 0, or the end of a one-shot sample. Velocity is the volume
 *   the note starts at. Note delays (SDx) and retriggers (Qxy) land on their ticks.
 *
 * What MIDI notes cannot carry is listed in the report, never silently lost: `dropped` (pitch
 * slides, vibrato, arpeggios, sample offsets, panning, volume moves inside a note, IT envelopes,
 * SID instruments, jumps not followed) and `approximated` (retriggers as repeated notes,
 * portamento as a new note, tempo slides per row, guessed drum keys and programs).
 *
 * songToMidi() takes sample lengths from opts.sampleMeta, as tools/analysis-core.js does. It is safe
 * on untrusted songs: a walk past its budgets (MIDI_LIMITS: seconds walked, channel ticks, events,
 * bytes; tighter ones through its options) is refused with an error before the file is built.
 */
import fs from 'fs';
import path from 'path';
import { validateSong, isNote } from './validate-song.js';
import { describeSynth } from './synth.js';
import { PRESETS } from './synth-presets.js';
import { DRIVER_NOTE_OFFSET, PAL_CLOCK, frequencyTable } from './sid-data.js';
import { describeSample, playSeconds, itVolumeSlide, itVolumeColumnSlide, sidRowSeconds, sidSeconds } from './analysis-core.js';
import { fileSampleMeta } from './song-analysis.js';
import { ROOT } from './resolve-sample.js';
import { isMain, parseCli, usageError } from './cli.js';

const NAMES = ['C-', 'C#', 'D-', 'D#', 'E-', 'F-', 'F#', 'G-', 'G#', 'A-', 'A#', 'B-'];
const pitch = (n) => NAMES.indexOf(n.slice(0, 2)) + 12 * Number(n[2]);   // C-5 = 60 = MIDI middle C
const MIDDLE_C = 261.6256;
const DRUM_CHANNEL = 9;            // MIDI channel 10
const MAX_TEMPO = 0xffffff;        // microseconds per quarter note fit three bytes
export const MAX_ROWS = 400000;    // rows played before the export gives up
const MAX_TICKS = 0x0fffffff;      // the largest delta time a MIDI file can hold (four 7-bit bytes)
/**
 * What one export may cost unless the caller says otherwise (songToMidi's options of the same names):
 * the seconds of music the walk plays (pattern loops and row delays included), the channel ticks it
 * steps (ticks x channels), the MIDI events it makes (note-ons, note-offs, tempo changes, markers)
 * and the bytes of the file. The walk is refused as soon as it passes one, before the file is built.
 */
export const MIDI_LIMITS = Object.freeze({ maxSeconds: 3600, maxWork: 50_000_000, maxEvents: 500_000, maxBytes: 8 << 20 });
const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));

// --------------------------------------------------------------------------- instruments

// What names a sample, most telling first: its name, its preset, its file, its wave, each as lower-case words
// (a "clock tick" built from the kick wave is a tick). The first of them a rule matches decides.
const lower = (v) => String(v ?? '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
const namings = (s) => [s.name, s.synth?.preset, (s.file ?? s.asset ?? '').split(/[/\\]/).pop().replace(/\.[a-z0-9]+$/i, ''), s.synth?.wave].map(lower).filter(Boolean);
const firstRule = (rules, texts) => { for (const text of texts) for (const rule of rules) if (rule[0].test(text)) return rule; return null; };

// Percussion the analysis' name rule does not know (it reads kick, snare, hat, clap, crash, ride, tom, drum, perc, noise).
const MORE_DRUMS = /\b(?:cymbals?|shakers?|maracas?|tambourines?|cowbells?|congas?|bongos?|rim|rimshot|claves?|cabasa|timbales?|agogo|guiro)\b/;
// Percussion that plays a tune: a pitched track, not a drum key.
const TUNED_DRUMS = /\btimpani\b/;

// General MIDI percussion keys by name; the first rule that matches wins. `tom` takes its key from the note.
const TOMS = [[55, 41], [58, 43], [61, 45], [64, 47], [67, 48], [Infinity, 50]];   // below C-5's G-4: low floor tom ... high tom
const DRUM_KEYS = [
  [/\b(?:kick|bass ?drum|bd)\b/, 36, 'Bass Drum 1'],
  [/\b(?:rim|rimshot|side ?stick)\b/, 37, 'Side Stick'],
  [/\b(?:snare|sd)\b/, 38, 'Acoustic Snare'],
  [/\bclaps?\b/, 39, 'Hand Clap'],
  [/\b(?:open (?:hi ?)?hat|(?:hi ?)?hat open|oh)\b/, 46, 'Open Hi-Hat'],
  [/\bpedal\b/, 44, 'Pedal Hi-Hat'],
  [/\b(?:hi ?hats?|hats?|hh)\b/, 42, 'Closed Hi-Hat'],
  [/\bcrash\b/, 49, 'Crash Cymbal 1'],
  [/\bride\b/, 51, 'Ride Cymbal 1'],
  [/\bsplash\b/, 55, 'Splash Cymbal'],
  [/\b(?:china|gong)\b/, 52, 'Chinese Cymbal'],
  [/\bcymbals?\b/, 49, 'Crash Cymbal 1'],
  [/\btoms?\b/, null, 'Tom'],
  [/\b(?:shakers?|maracas?)\b/, 70, 'Maracas'],
  [/\bcabasa\b/, 69, 'Cabasa'],
  [/\btambourines?\b/, 54, 'Tambourine'],
  [/\bcowbells?\b/, 56, 'Cowbell'],
  [/\bclaves?\b/, 75, 'Claves'],
  [/\b(?:wood ?)?blocks?\b/, 76, 'Hi Wood Block'],
  [/\bbongos?\b/, 60, 'Hi Bongo'],
  [/\b(?:dum|frame)\b/, 64, 'Low Conga'],
  [/\btek\b/, 62, 'Mute Hi Conga'],
  [/\b(?:congas?|tabla|darbuka)\b/, 63, 'Open Hi Conga'],
  [/\btimbales?\b/, 65, 'High Timbale'],
  [/\bagogo\b/, 67, 'High Agogo'],
  [/\bguiro\b/, 73, 'Short Guiro'],
  [/\b(?:triangle|clank)\b/, 81, 'Open Triangle'],
  // Sounds General MIDI has no key for, on the nearest one (reported as guessed).
  [/\b(?:heart|heartbeat|thud|boom|thunder|rumble)\b/, 35, 'Acoustic Bass Drum', true],
  [/\broll\b/, 38, 'Acoustic Snare', true],
  [/\bdrums?\b/, 47, 'Low-Mid Tom', true],
  [/\b(?:anvil|hammer|chain|zills?)\b/, 81, 'Open Triangle', true],
  [/\brattle\b/, 69, 'Cabasa', true],
  [/\b(?:tick|click|knock|crack)\b/, 76, 'Hi Wood Block', true],
  [/\bnoise\b/, 42, 'Closed Hi-Hat', true],
];
// A percussion sample no rule names is written as a wood block.
const drumKeyOf = (texts) => {
  const [, key, name, guessed = false] = firstRule(DRUM_KEYS, texts) ?? [null, 76, 'Hi Wood Block', true];
  return { key, name, guessed };
};

// General MIDI programs (0-based) by name, then by the preset's role. The first rule that matches wins.
const PROGRAMS = [
  [/\btimpani\b/, 47], [/\b(?:e ?piano|epiano|tine|rhodes)\b/, 4], [/\bpiano\b/, 0], [/\b(?:organ|drawbar|eorgan)\b/, 16],
  [/\bmusic ?box\b/, 10], [/\borchestra\w* hit\b/, 55], [/\bharmonica\b/, 22], [/\bharpsi\w*\b/, 6], [/\bclav\w*\b/, 7],
  [/\baccordion\b/, 21], [/\bharp\b/, 46], [/\bpizz\b/, 45], [/\bdulcimer\b/, 15], [/\bkalimba\b/, 108],
  [/\b(?:mallet|marimba)\b/, 12], [/\bvibra\w*\b/, 11], [/\btubular\b/, 14], [/\b(?:bell|glock\w*)\b/, 9],
  [/\bkoto\b/, 107], [/\bsitar\b/, 104], [/\blute\b/, 24], [/\b(?:chug|power)\b/, 30], [/\bguitar\b/, 29],
  [/\bupright\b/, 32], [/\bacid\b/, 38], [/\bsub\b/, 39], [/\bbass\b/, 38],
  [/\b(?:violin|cello|viola)\b/, 40], [/\b(?:strings?|ensemble)\b/, 48], [/\b(?:vowel|choir)\b/, 52], [/\bsupersaw\b/, 81],
  [/\b(?:brass|horns?|trumpet)\b/, 61], [/\b\w*sax\b/, 65], [/\boboe\b/, 68], [/\bflute\b/, 73], [/\b(?:reed|drone)\b/, 20],
  [/\bpad\b/, 89], [/\bsaw\b/, 81], [/\b(?:pwm|pulse|square|triangle|sine|chip)\b/, 80], [/\bkeys\b/, 4],
];
const ROLE_PROGRAMS = { bass: 38, keys: 4, lead: 80, pad: 89, fx: 96 };

// What `fx` letters and volume-column letters lose, by report code.
const DROPPED_FX = {
  E: ['pitch-slide', 'pitch slides (Exx, Fxx): the note keeps the pitch it starts at'],
  F: ['pitch-slide', 'pitch slides (Exx, Fxx): the note keeps the pitch it starts at'],
  H: ['vibrato', 'vibrato (Hxy, Uxy, Kxy): not written'],
  U: ['vibrato', 'vibrato (Hxy, Uxy, Kxy): not written'],
  K: ['vibrato', 'vibrato (Hxy, Uxy, Kxy): not written'],
  I: ['tremor', 'tremor (Ixy): the note sounds through'],
  J: ['arpeggio', 'arpeggios (Jxy): the base note is held'],
  M: ['channel-volume', 'channel volume (Mxx, Nxy): not written'],
  N: ['channel-volume', 'channel volume (Mxx, Nxy): not written'],
  O: ['sample-offset', 'sample offsets (Oxx): the note starts from the top of its sample'],
  P: ['pan', 'panning (Xxx, Pxy, Yxy, pNN, S8x): not written'],
  X: ['pan', 'panning (Xxx, Pxy, Yxy, pNN, S8x): not written'],
  Y: ['pan', 'panning (Xxx, Pxy, Yxy, pNN, S8x): not written'],
  R: ['tremolo', 'tremolo (Rxy): not written'],
  V: ['global-volume', 'global volume (Vxx, Wxy): not written'],
  W: ['global-volume', 'global volume (Vxx, Wxy): not written'],
  Z: ['macro', 'MIDI macros (Zxx): not written'],
};
const DROPPED_S = {
  1: ['glissando', 'glissando control (S1x): not written'], 2: ['finetune', 'finetune (S2x): not written'],
  3: ['waveform', 'vibrato, tremolo and panbrello waveforms (S3x-S5x): not written'], 4: ['waveform', 'vibrato, tremolo and panbrello waveforms (S3x-S5x): not written'],
  5: ['waveform', 'vibrato, tremolo and panbrello waveforms (S3x-S5x): not written'],
  7: ['instrument-control', 'instrument control (S7x: past notes, NNA, envelopes): not written'],
  8: ['pan', 'panning (Xxx, Pxy, Yxy, pNN, S8x): not written'], 9: ['sound-control', 'sound control (S9x): not written'],
  0xa: ['sample-offset', 'sample offsets (Oxx): the note starts from the top of its sample'], 0xf: ['macro', 'MIDI macros (Zxx): not written'],
};

/** The song's instruments as MIDI tracks will carry them: one entry per sample, drums and tuning decided. */
function describeInstruments(song, sampleMeta, say) {
  let melodic = 0;
  return song.samples.map((s, i) => {
    const info = describeSample(s, i, sampleMeta), texts = namings(s), text = texts.join(' ');
    const name = s.name ?? (s.file ? path.basename(s.file) : s.asset ?? `sample ${i + 1}`);
    const tuned = TUNED_DRUMS.test(text);
    const drums = !tuned && s.role !== 'pitched' && (!info.pitched || MORE_DRUMS.test(text));
    const at = { order: null, row: null, channel: null, instrument: i };
    const out = { index: i, name, info, drums, events: [], notes: 0, keys: new Map() };
    if (drums) {
      out.channel = DRUM_CHANNEL;
      out.drum = drumKeyOf(texts);
      return out;
    }
    // Sounding pitch against the written note: an explicit c5speed against the rate that tunes C-5 to middle C, and detune.
    // The SID driver reads neither from a SID instrument (only sid.transpose), so neither does the export.
    let cents = info.sid ? 0 : s.detune ?? 0;
    if (info.sid && (s.detune || s.c5speed !== undefined))
      say('dropped', 'sid-tuning', 'sample tuning (detune, c5speed) on SID instruments: the SID driver does not read it, so neither does the export', at);
    if (!info.sid && s.c5speed !== undefined) {
      const synth = s.synth ? describeSynth(s.synth) : null, meta = synth ? null : sampleMeta(s, i);
      const natural = synth ? synth.c5speed ?? synth.samplerate : s.loop === 'cycle' && meta ? Math.round(meta.frames * MIDDLE_C) : null;
      if (natural) cents += 1200 * Math.log2(s.c5speed / natural);
    }
    out.transpose = (info.transpose ?? 0) + Math.round(cents / 100);
    // A SID wavetable sounds its steps' pitches, not the row's note: each note's key is decided when it ends (sidKey).
    if (info.sid) out.steps = s.sid.wave.map((step) => {
      const [w, note = 0] = Array.isArray(step) ? step : [step];
      return { noise: typeof w === 'string' ? w.includes('noise') : (w & 0x80) !== 0, fixed: typeof note === 'string' ? pitch(note) : null, rel: typeof note === 'number' ? note : 0 };
    });
    // A tuning that moves notes by more than MIDI's whole key range has no key to land on (and octave folding would be meaningless).
    if (!(Math.abs(out.transpose) <= 127))
      throw new Error(`samples[${i}] (${name}): its tuning (detune, c5speed) moves notes by ${out.transpose} semitones, more than MIDI's whole 0..127 key range`);
    const rest = cents - 100 * Math.round(cents / 100);
    if (Math.abs(rest) > 0.5) say('dropped', 'detune', 'sample tuning between semitones (detune, c5speed): notes are written on the nearest key', at);
    out.channelSlot = melodic++;
    out.program = (firstRule(PROGRAMS, texts) ?? [])[1] ?? ROLE_PROGRAMS[PRESETS[s.synth?.preset]?.role] ?? 80;
    if (s.instrument != null) say('dropped', 'it-instrument', 'IT instrument settings (envelopes, NNA, fadeout): notes last as the plain sample does', at);
    if (info.sid) {
      say('dropped', 'sid-instrument', 'SID instruments (ADSR, pulse width, filter, wavetable): only the notes are written', at);
      if (new Set(info.cycle).size > 1) say('approximated', 'sid-wavetable', 'SID wavetable arpeggios (a looping table of several pitches): each note is written at the pitch it sounds longest', at);
    }
    return out;
  });
}

// The driver's notes (sid/voice.s): its frequency table, C-1..B-8. The SID compiler clamps a row's note (transpose
// added) into it, and voice.s clamps the pitch after a wavetable step (the note plus the step's semitones) again.
const SID_LOW = DRIVER_NOTE_OFFSET, SID_HIGH = DRIVER_NOTE_OFFSET + frequencyTable().lo.length - 1;
const PAL_FRAME_SECONDS = 19656 / PAL_CLOCK;   // 312 lines x 63 cycles (vic-ii.txt, 6569)

/**
 * The key of a SID note `semi` that lasts `seconds`: the pitch its wavetable sounds on the most of its frames, ties to
 * the earliest (sid/FORMAT.md, Wavetable: one step a frame from the note's start, then back to `loop`, or the last step
 * held). A step a number of semitones from the note moves it; a step at a fixed note sounds that note, without the
 * instrument's transpose. Noise steps count only in a note that sounds no other step.
 */
function sidKey(t, semi, seconds, loop) {
  const note = clamp(semi + t.transpose, SID_LOW, SID_HIGH), steps = t.steps, n = steps.length;
  const frames = Math.max(1, Math.round(seconds / PAL_FRAME_SECONDS)), rest = frames - n;
  const count = steps.map((_, i) => (i < frames ? 1 : 0));
  if (rest > 0 && loop === undefined) count[n - 1] += rest;
  else if (rest > 0) for (let i = loop, p = n - loop; i < n; i++) count[i] += Math.floor(rest / p) + (i - loop < rest % p ? 1 : 0);
  const tonal = steps.some((x, i) => count[i] && !x.noise), byKey = new Map();
  steps.forEach((x, i) => {
    if (!count[i] || (tonal && x.noise)) return;
    const key = x.fixed ?? clamp(note + x.rel, SID_LOW, SID_HIGH);
    byKey.set(key, (byKey.get(key) ?? 0) + count[i]);
  });
  return [...byKey].reduce((best, kv) => (kv[1] > best[1] ? kv : best))[0];
}

// --------------------------------------------------------------------------- the walk

/**
 * Convert a song (samples as JSON definitions) to a format 1 Standard MIDI File.
 * opts: sampleMeta(def, index) -> { frames, samplerate } | null (lengths of file, asset and raw
 * samples, as analyzeSongCore takes them), ppq (pulses per quarter note, default 480),
 * rowsPerBeat (default 24 / ticks, or 4), meter ([numerator, denominator], default [4, 4]), and
 * the budgets maxSeconds, maxWork, maxEvents and maxBytes (positive numbers, default MIDI_LIMITS):
 * a song that passes one is refused with an error that names it.
 * Returns { bytes: Uint8Array, report }. `report` is JSON: { format, ppq, rowsPerBeat, meter, rows,
 * ticks, beats, seconds, bytes, tempo: { initial, changes, slowest, fastest } (quarter notes a
 * minute), markers: [{ name, order, tick, beat, seconds, loop? }], tracks: [{ track, name,
 * instrument (the sample's index), channel (1..16), drums, notes, and program (0..127, as written)
 * and transpose, or for drums keys: { key: count }, key (its General MIDI name) and guessed }],
 * unused (instruments with no note), dropped and approximated: [{ code, message, count, first:
 * { order, row, channel, instrument? } }] }.
 */
export function songToMidi(song, { sampleMeta = () => null, ppq = 480, rowsPerBeat, meter = [4, 4], maxSeconds = MIDI_LIMITS.maxSeconds,
  maxWork = MIDI_LIMITS.maxWork, maxEvents = MIDI_LIMITS.maxEvents, maxBytes = MIDI_LIMITS.maxBytes } = {}) {
  for (const [name, v] of Object.entries({ maxSeconds, maxWork, maxEvents, maxBytes }))
    if (!(typeof v === 'number' && v > 0)) throw new Error(`${name} ${v}: a positive number`);
  const sid = song !== null && typeof song === 'object' && song.sid !== undefined;
  const errors = validateSong(song, { sid });
  if (errors.length) throw new Error(`Invalid song:\n${errors.join('\n')}`);
  const speed0 = song.sid?.speed ?? song.ticks ?? 6;
  // (sid.speed counts PAL frames, not ticks of a beat: such a song gets 4 rows a beat)
  rowsPerBeat ??= !song.sid?.speed && 24 % speed0 === 0 ? 24 / speed0 : 4;
  if (!(Number.isInteger(ppq) && ppq >= 24 && ppq <= 32767)) throw new Error(`ppq ${ppq}: an integer from 24 to 32767`);
  if (!(Number.isInteger(rowsPerBeat) && rowsPerBeat >= 1 && rowsPerBeat <= 96 && ppq % rowsPerBeat === 0))
    throw new Error(`rowsPerBeat ${rowsPerBeat}: a whole number from 1 to 96 that divides ppq ${ppq}`);
  if (!(Array.isArray(meter) && Number.isInteger(meter[0]) && meter[0] >= 1 && meter[0] <= 255 && [1, 2, 4, 8, 16, 32].includes(meter[1])))
    throw new Error(`meter ${JSON.stringify(meter)}: [numerator 1..255, denominator 1, 2, 4, 8, 16 or 32]`);
  const unit = ppq / rowsPerBeat;                       // MIDI ticks in a row

  // The report's two lists: one entry per code, counted, with the first place it happened.
  const lists = { dropped: new Map(), approximated: new Map() };
  const say = (kind, code, message, at, n = 1) => {
    const e = lists[kind].get(code);
    if (e) e.count += n; else lists[kind].set(code, { code, message, count: n, first: at });
  };

  const tracks = describeInstruments(song, sampleMeta, say);
  const len = song.order.length, nCh = Math.max(...song.patterns.map((p) => p.channels.length));
  // Sections: where each starts (a marker), and the region every order belongs to (a section, or the orders between two).
  const starts = sid ? Object.entries(song.sid.sections ?? {}).map(([name, o]) => [name, o, o])
    : Object.entries(song.adaptive?.sections ?? {}).map(([name, [a, b]]) => [name, a, b]);
  const region = [];
  for (let o = 0, gap = 0; o < len; o++) {
    const k = sid ? -1 : starts.findIndex(([, a, b]) => o >= a && o <= b);
    if (k >= 0) { region[o] = k; gap = o + 1; } else region[o] = `gap${gap}`;
  }
  const tempo = [], markers = [], marked = new Set();
  // Every event the file will hold is counted as it is made, so a walk past the budget stops before memory grows with it.
  let events = 0, work = 0;
  const counted = () => {
    if (++events > maxEvents) throw new Error(`the MIDI export makes more than ${maxEvents} events (maxEvents; at order ${order} row ${row})`);
  };
  const chs = Array.from({ length: nCh }, () => ({ sample: null, volume: 64, active: null, target: 0, count: 0, smem: 0, slide: 0, volSlide: 0, tslide: 0, retrig: 0, retrigCount: 0 }));
  let speed = speed0, bpm = song.bpm ?? 120, tick = 0, seconds = 0, rows = 0, order = 0, row = 0;
  if (song.channelvol || song.channelpan)
    say('dropped', 'mix', 'initial channel volumes and panning (channelvol, channelpan): not written', { order: null, row: null, channel: null });

  // A note ends at `mt` (at least one tick after it started).
  const end = (c, mt) => {
    const a = chs[c].active;
    if (!a) return;
    const t = tracks[a.sample];
    if (t.steps) {
      // A SID note's key, now that its length is known.
      const key = sidKey(t, a.semi, a.age, song.samples[a.sample].sid.loop);
      t.keys.set(a.key, t.keys.get(a.key) - 1);
      if (!t.keys.get(a.key)) t.keys.delete(a.key);
      t.keys.set(key, (t.keys.get(key) ?? 0) + 1);
      a.key = a.event.key = key;
    }
    counted();
    t.events.push({ tick: Math.max(mt, a.on + 1), on: false, key: a.key, seq: a.seq });
    chs[c].active = null;
  };
  let seq = 0;
  const start = (c, semi, mt, at, sidVol) => {
    const s = chs[c], t = tracks[s.sample];
    end(c, mt);
    const volume = sidVol ?? s.volume;
    if (volume <= 0) { say('dropped', 'silent-note', 'notes that start at volume 0: not written', at); return; }
    let key = t.drums ? t.drum.key ?? TOMS.find(([below]) => semi < below)[1] : t.steps ? sidKey(t, semi, 0, song.samples[s.sample].sid.loop) : semi + t.transpose;
    if (key < 0 || key > 127) { say('approximated', 'range', 'notes outside MIDI\'s 0..127: moved by octaves into range', at); key = key < 0 ? ((key % 12) + 12) % 12 : 116 + ((key - 116) % 12); }
    const info = t.info;
    const remaining = info.sid ? (sidVol !== undefined ? sidSeconds(info, Math.round(sidVol * 15 / 64)) : info.seconds)
      : info.looped ? Infinity : playSeconds(info.seconds, info.rateRatio, semi);
    s.active = { sample: s.sample, semi, key, on: mt, age: 0, remaining, life: remaining, velocity: clamp(Math.round(volume * 127 / 64), 1, 127), seq: seq++ };
    counted();
    s.active.event = { tick: mt, on: true, key, velocity: s.active.velocity, seq: s.active.seq };
    t.events.push(s.active.event);
    t.notes++;
    t.keys.set(key, (t.keys.get(key) ?? 0) + 1);
  };

  while (order < len) {
    if (++rows > MAX_ROWS) throw new Error(`the song plays more than ${MAX_ROWS} rows`);
    const pattern = song.order[order], pat = song.patterns[pattern];
    for (const [name, first] of starts) if (first === order && !marked.has(name)) { marked.add(name); counted(); markers.push({ name, order, tick, seconds }); }
    const cells = chs.map((_, c) => pat.channels[c]?.[row] ?? {});
    const at = (c) => ({ order, row, channel: c });
    // (a volume move inside a note is counted once per cell, not once per tick)
    const moved = new Set();
    const volumeMoved = (c) => {
      if (moved.has(c)) return;
      moved.add(c);
      say('dropped', 'volume', 'volume changes inside a note (vNN, Dxy, volume-column slides): the note keeps its starting velocity', at(c));
    };

    // Speed, tempo and flow from the row's cells (a SID song under sid.speed takes neither A nor T, and no S effect at all).
    let passes = 1, fine = 0, delayed = false, loopTo = null, b = null, brk = null, slide = 0;
    const loops = [];
    const fxs = cells.map((ev, c) => {
      const fx = typeof ev.fx === 'string' ? ev.fx.toUpperCase() : '', L = fx[0], P = parseInt(fx.slice(1), 16) || 0;
      if (!fx) return null;
      if ((L === 'A' || L === 'T') && !song.sid?.speed) {
        if (L === 'A') { if (P) speed = P; }
        else if (P >= 0x20) bpm = P;
        else if (!sid) {                                   // T0x down, T1x up, T00 the channel's last; the SID compiler drops them
          const s = chs[c], v = P || s.tslide;
          s.tslide = v;
          slide += v >> 4 ? v & 15 : -(v & 15);
        }
      } else if (L === 'B') { if (!sid || P < len) b = Math.min(P, len); }
      else if (L === 'C') brk = sid ? 0 : P;
      else if (L === 'S' && !sid) {
        const s = chs[c], a = P || s.smem, x = a & 15;
        s.smem = a;
        if (a >> 4 === 0xe && !delayed) { passes = 1 + x; delayed = true; }
        else if (a >> 4 === 6) fine += x;
        else if (a >> 4 === 0xb) loops.push([s, x]);
        return { L, P: a };
      }
      return { L, P };
    });
    // Pattern loops (SBx), channel by channel, once for each time a row delay (SEx) plays the row, as libopenmpt plays
    // them: a loop that runs out sends the next one to the row after it, and the count a later repetition sets stays.
    // The row goes on where the last jump in the row's repetitions sends it.
    for (let p = 0; p < passes; p++) for (const [s, x] of loops) {
      if (!x) s.target = row;
      else if (s.count && --s.count === 0) s.target = row + 1;
      else { if (!s.count) s.count = x; loopTo = s.target; }
    }
    const ticks = (speed + fine) * passes;
    if (slide) say('approximated', 'tempo-slide', 'tempo slides (T0x, T1x): one tempo per row, the row\'s length kept', at(null));
    // The row's ticks in seconds (a tempo slide moves the tempo on every tick but the row's first).
    const dts = [];
    let rowSeconds = 0;
    for (let t = 0; t < ticks; t++) {
      if (t && slide) bpm = clamp(bpm + slide, 32, 255);
      const dt = sid ? sidRowSeconds(song.sid, speed, bpm, row) / speed : 2.5 / bpm;
      dts.push(dt);
      rowSeconds += dt;
    }
    // (a fixed slack of a microsecond and a part in a billion, so a song summed to exactly the budget is not refused for float rounding)
    if (seconds + rowSeconds > maxSeconds * (1 + 1e-9) + 1e-6)
      throw new Error(`the MIDI export walks more than ${maxSeconds} seconds of music (maxSeconds; pattern loops and row delays played out, at order ${order} row ${row})`);
    if ((work += ticks * nCh) > maxWork)
      throw new Error(`the MIDI export walks more than ${maxWork} channel ticks (maxWork; ticks x ${nCh} channels, at order ${order} row ${row})`);
    // The row on the grid, and the tempo that makes it last rowSeconds; a tempo too slow for MIDI stretches the row instead.
    let rowLen = unit * passes, us = rowSeconds * 1e6 * ppq / rowLen;
    if (us > MAX_TEMPO) {
      const k = Math.ceil(us / MAX_TEMPO);
      rowLen *= k; us /= k;
      say('approximated', 'slow-row', `rows slower than MIDI's slowest tempo: written longer than a 1/${rowsPerBeat} beat row`, at(null));
    }
    us = Math.max(1, Math.round(us));
    if (tempo.at(-1)?.us !== us) { counted(); tempo.push({ tick, us, order, row, bpm, speed }); }
    const mtAt = (t) => tick + Math.round(t * rowLen / ticks);

    for (let t = 0; t < ticks; t++) {
      const mt = mtAt(t);
      cells.forEach((ev, c) => {
        const s = chs[c], f = fxs[c], L = f?.L, P = f?.P ?? 0;
        const sub = L === 'S' && !sid ? P >> 4 : null, x = P & 15;   // (the SID compiler drops every S effect: no delay, no cut)
        const delayedNote = sub === 0xd, eventTick = delayedNote ? x || 1 : 0;
        const never = delayedNote && eventTick >= speed;
        const vol = typeof ev.vol === 'string' ? ev.vol : '', vt = vol[0], vn = Number(vol.slice(1));
        if (t === 0) {
          if (never && isNote(ev.note)) say('dropped', 'late-delay', 'notes delayed (SDx) to or past the end of their row: IT never plays them', at(c));
          if (L && DROPPED_FX[L] && !(sid && !'JEFGH'.includes(L))) say('dropped', ...DROPPED_FX[L], at(c));
          if (sub !== null && DROPPED_S[sub]) say('dropped', ...DROPPED_S[sub], at(c));
          if (vt === 'p' && !sid) say('dropped', ...DROPPED_FX.X, at(c));
          if ((vt === 'e' || vt === 'f') && !sid) say('dropped', ...DROPPED_FX.E, at(c));
          if (vt === 'h' && !sid) say('dropped', ...DROPPED_FX.H, at(c));
          if ((L === 'D' || L === 'K' || L === 'L') && P) s.slide = P;
          if (L === 'Q' && x) s.retrig = x;
        }
        if (t === eventTick && !never) {
          const was = s.volume;
          if (ev.instrument !== undefined) { s.sample = ev.instrument; s.volume = tracks[s.sample].info.volume; }
          if (vt === 'v' && !sid) s.volume = vn;
          if (ev.note === '^^') end(c, mt);
          else if (ev.note === '==') {
            // A key off ends a SID note, and an IT note that has a sustain loop or an envelope to release; a plain sample plays on.
            const d = s.active && song.samples[s.active.sample];
            if (d && (d.sid || d.susloop || d.instrument != null)) end(c, mt);
            else if (d) say('dropped', 'keyoff', 'key offs (==) on a plain sample: IT plays on, and so does the note', at(c));
          } else if (isNote(ev.note)) {
            if (s.sample === null) say('dropped', 'no-sample', 'notes on a channel with no instrument yet: not written', at(c));
            else {
              if (L === 'G' || L === 'L' || vt === 'g') {
                if (s.active) say('approximated', 'portamento', 'portamento (Gxx, Lxy, gNN): the target note starts at once, at its own pitch', at(c));
              }
              start(c, pitch(ev.note), mt, at(c), sid && vt === 'v' ? vn : undefined);
            }
          } else if (s.active && s.volume !== was) {
            if (s.volume <= 0) end(c, mt);
            else volumeMoved(c);
          }
        }
        if (sid) return;
        if (sub === 0xc && t === (x || 1)) end(c, mt);
        // Retrigger: the note starts again every y ticks (the volume change in x is not written). As in IT (and
        // libopenmpt), the count runs on every tick of a Q row and carries over from one Q row to the next: it fires
        // when it is down to 0 and starts again from y; a note column entry on a Q row starts it again (the note is the
        // trigger). A sample that has run out is not started again; a retriggered one restarts its whole length.
        let retrigger = false;
        if (L === 'Q') {
          if (t === 0 && ev.note !== undefined) s.retrigCount = s.retrig - 1;
          else if (s.retrig) {
            if (s.retrigCount <= 0) { retrigger = true; s.retrigCount = s.retrig; }
            s.retrigCount--;
          }
        }
        if (retrigger && s.active) {
          const a = s.active, tr = tracks[a.sample];
          say('approximated', 'retrigger', 'retriggers (Qxy): written as repeated notes at one velocity', at(c));
          end(c, mt);
          s.active = { ...a, on: mt, remaining: a.life, seq: seq++ };
          counted();
          tr.events.push({ tick: mt, on: true, key: a.key, velocity: a.velocity, seq: s.active.seq });
          tr.notes++;
          tr.keys.set(a.key, tr.keys.get(a.key) + 1);
        }
        // Volume slides: followed only to end a note where its volume reaches 0.
        const before = s.volume;
        if (L === 'D' || L === 'K' || L === 'L') s.volume = itVolumeSlide(s.volume, P || s.slide, t);
        if ('abcd'.includes(vt) && vt && !never) {
          if (vn) s.volSlide = vn;
          s.volume = itVolumeColumnSlide(s.volume, vt, vn || s.volSlide, t);
        }
        if (s.volume !== before && s.active) {
          if (s.volume <= 0) end(c, mt);
          else volumeMoved(c);
        }
      });
      // Notes age (a SID note's key hangs on its length), and one-shot samples run out.
      const next = mtAt(t + 1);
      chs.forEach((s, c) => {
        if (s.active) s.active.age += dts[t];
        if (!s.active || s.active.remaining === Infinity) return;
        s.active.remaining -= dts[t];
        if (s.active.remaining <= 1e-9) end(c, next);
      });
    }
    tick += rowLen;
    seconds += rowSeconds;
    if (tick > MAX_TICKS) throw new Error(`the song is longer than a MIDI file's ${MAX_TICKS} ticks at ${ppq} ppq: use a smaller --ppq`);

    // Where playback goes on. The order list plays once, in order: a jump is followed only forward inside its section.
    const follow = b !== null && b > order && b < len && region[b] === region[order];
    if (b !== null && !follow)
      say('dropped', 'jump', 'order jumps back or out of their section (Bxx): not followed, the order list is written once in order', at(null));
    if (b !== null || (brk !== null && loopTo === null)) {
      order = follow ? b : order + 1;
      row = order < len && (brk ?? 0) < song.patterns[song.order[order]].rows ? brk ?? 0 : 0;
    } else if (loopTo !== null && loopTo < pat.rows) row = loopTo;
    else if (loopTo === null && row + 1 < pat.rows) row++;
    else { order++; row = 0; }
  }
  // Notes still sounding at the end last to the end.
  let held = 0;
  chs.forEach((s, c) => { if (s.active) { held++; end(c, tick); } });
  if (held) say('approximated', 'held', 'notes still sounding when the order list ends: ended there', { order: len - 1, row: null, channel: null }, held);
  for (const [name] of starts) if (!marked.has(name)) say('dropped', 'section', `sections whose first order never plays: no marker (${name})`, { order: null, row: null, channel: null });

  // ------------------------------------------------------------------------- the file
  const playing = tracks.filter((t) => t.notes > 0);
  const melodic = playing.filter((t) => !t.drums);
  const free = [0, 1, 2, 3, 4, 5, 6, 7, 8, 10, 11, 12, 13, 14, 15];
  melodic.forEach((t, i) => { t.channel = free[i % free.length]; });
  if (melodic.length > free.length)
    say('approximated', 'channels', `${melodic.length} pitched instruments on MIDI's 15 pitched channels: channels are shared between tracks`, { order: null, row: null, channel: null });
  const nowhere = { order: null, row: null, channel: null };
  for (const t of playing) if (t.drums && t.drum.guessed)
    say('approximated', 'drum-key', 'percussion General MIDI has no key for: written on the nearest drum key (tracks[].key, guessed)', { ...nowhere, instrument: t.index });
  if (melodic.length) say('approximated', 'program', 'General MIDI programs: guessed from the instrument names and presets (tracks[].program)', { ...nowhere, instrument: melodic[0].index }, melodic.length);

  const chunks = [conductor(song, { tempo, markers, meter, end: tick })];
  let size = 14 + chunks[0].length;
  const fits = () => {
    if (size > maxBytes) throw new Error(`the MIDI export writes more than ${maxBytes} bytes (maxBytes)`);
  };
  fits();
  for (const t of playing) {
    // At one tick: note-offs before note-ons, each in the order it was made.
    t.events.sort((a, b) => a.tick - b.tick || Number(a.on) - Number(b.on) || a.seq - b.seq);
    const ev = [[0, meta(0x03, utf8(t.name))]];
    if (!t.drums) ev.push([0, [0xc0 | t.channel, t.program]]);
    for (const e of t.events) ev.push([e.tick, [(e.on ? 0x90 : 0x80) | t.channel, e.key, e.on ? e.velocity : 0]]);
    chunks.push(chunk(ev, tick));
    size += chunks.at(-1).length;
    fits();
  }
  const head = [0x4d, 0x54, 0x68, 0x64, 0, 0, 0, 6, 0, 1, chunks.length >> 8, chunks.length & 255, ppq >> 8, ppq & 255];
  const bytes = new Uint8Array(head.length + chunks.reduce((n, c) => n + c.length, 0));
  bytes.set(head);
  let off = head.length;
  for (const c of chunks) { bytes.set(c, off); off += c.length; }

  const qbpm = (us) => +(60e6 / us).toFixed(3);
  const report = {
    format: 1, ppq, rowsPerBeat, meter, rows, ticks: tick, beats: +(tick / ppq).toFixed(4), seconds: +seconds.toFixed(4), bytes: bytes.length,
    tempo: { initial: qbpm(tempo[0].us), changes: tempo.length - 1,
      slowest: qbpm(tempo.reduce((m, t) => Math.max(m, t.us), 1)), fastest: qbpm(tempo.reduce((m, t) => Math.min(m, t.us), MAX_TEMPO)) },
    markers: markers.map((m) => ({ name: m.name, order: m.order, tick: m.tick, beat: +(m.tick / ppq).toFixed(4), seconds: +m.seconds.toFixed(4),
      ...(song.adaptive?.loop === m.name ? { loop: true } : {}) })),
    tracks: playing.map((t, i) => ({
      track: i + 1, name: t.name, instrument: t.index, channel: t.channel + 1, drums: t.drums, notes: t.notes,
      ...(t.drums ? { keys: Object.fromEntries([...t.keys].sort((a, b) => a[0] - b[0])), key: t.drum.name, guessed: t.drum.guessed }
        : { program: t.program, transpose: t.transpose }),
    })),
    unused: tracks.filter((t) => t.notes === 0).map((t) => t.name),
    dropped: [...lists.dropped.values()],
    approximated: [...lists.approximated.values()],
  };
  return { bytes, report };
}

// --------------------------------------------------------------------------- SMF bytes

const utf8 = (s) => [...new TextEncoder().encode(String(s))];
const vlq = (n) => {
  const out = [n & 0x7f];
  for (n = Math.floor(n / 128); n > 0; n = Math.floor(n / 128)) out.unshift((n & 0x7f) | 0x80);
  return out;
};
const meta = (type, data) => [0xff, type, ...vlq(data.length), ...data];
/** One MTrk chunk from [tick, bytes] events (already in order), ending at `end`. */
function chunk(events, end) {
  const body = [];
  let last = 0;
  for (const [tick, bytes] of events) { body.push(...vlq(tick - last), ...bytes); last = tick; }
  body.push(...vlq(Math.max(end, last) - last), 0xff, 0x2f, 0x00);
  const n = body.length;
  return Uint8Array.from([0x4d, 0x54, 0x72, 0x6b, (n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255, ...body]);
}
function conductor(song, { tempo, markers, meter, end }) {
  const ev = [];
  if (song.title) ev.push([0, 0, meta(0x03, utf8(song.title))]);
  ev.push([0, 1, meta(0x58, [meter[0], Math.log2(meter[1]), 24, 8])]);
  for (const t of tempo) ev.push([t.tick, 2, meta(0x51, [(t.us >> 16) & 255, (t.us >> 8) & 255, t.us & 255])]);
  for (const m of markers) ev.push([m.tick, 3, meta(0x06, utf8(m.name))]);
  ev.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  return chunk(ev.map(([tick, , bytes]) => [tick, bytes]), end);
}

/** The report as text, for the command line. */
export function reportText({ report }) {
  const where = (f) => (f?.order == null ? '' : ` (first: order ${f.order}${f.row == null ? '' : ` row ${f.row}`}${f.channel == null ? '' : ` channel ${f.channel + 1}`})`);
  const lines = [`${report.bytes} bytes: format 1, ${report.tracks.length + 1} tracks, ${report.ppq} ppq, ${report.rowsPerBeat} rows per beat, ` +
    `${report.beats} beats, ${report.seconds.toFixed(2)} s, tempo ${report.tempo.initial}` +
    (report.tempo.changes ? ` (${report.tempo.changes} changes, ${report.tempo.slowest}..${report.tempo.fastest})` : '')];
  for (const t of report.tracks)
    lines.push(`  ${String(t.track).padStart(2)} ${String(t.name).padEnd(24)} ch ${String(t.channel).padStart(2)}  ${String(t.notes).padStart(5)} notes  ` +
      (t.drums ? `drums: ${Object.entries(t.keys).map(([k, n]) => `key ${k} x${n}`).join(', ')} (${t.key}${t.guessed ? ', guessed' : ''})` : `program ${t.program + 1}${t.transpose ? `, ${t.transpose > 0 ? '+' : ''}${t.transpose} semitones` : ''}`));
  if (report.markers.length) lines.push(`markers: ${report.markers.map((m) => `${m.name} @ beat ${m.beat}${m.loop ? ' (loop)' : ''}`).join(', ')}`);
  if (report.unused.length) lines.push(`no notes, no track: ${report.unused.join(', ')}`);
  if (report.dropped.length) lines.push('dropped:', ...report.dropped.map((d) => `  ${d.count} x ${d.message}${where(d.first)}`));
  if (report.approximated.length) lines.push('approximated:', ...report.approximated.map((d) => `  ${d.count} x ${d.message}${where(d.first)}`));
  return lines.join('\n');
}

if (isMain(import.meta.url)) {
  const USAGE = 'Usage: node tools/json2midi.js <song.json> [out.mid] [--ppq 480] [--rows-per-beat N] [--meter 4/4] [--report <file.json>]';
  const { positionals, values } = parseCli(USAGE, { ppq: { type: 'string' }, 'rows-per-beat': { type: 'string' }, meter: { type: 'string' }, report: { type: 'string' } });
  if (positionals.length > 2) usageError(USAGE, 'expected one song and at most one output file');
  const [inFile, outArg] = positionals;
  if (!inFile) usageError(USAGE);
  const whole = (name) => {
    if (values[name] === undefined) return undefined;
    if (!/^\d+$/.test(values[name])) usageError(USAGE, `--${name} takes a whole number`);
    return Number(values[name]);
  };
  const ppq = whole('ppq'), rowsPerBeat = whole('rows-per-beat');
  if (values.meter !== undefined && !/^\d+\/\d+$/.test(values.meter)) usageError(USAGE, '--meter takes a meter such as 4/4 or 6/8');
  const meter = values.meter?.split('/').map(Number);
  const outFile = outArg || path.join(ROOT, 'build', path.basename(inFile, path.extname(inFile)) + '.mid');
  // Outputs are checked against the song and its WAV samples under any name (tools/cli.js).
  const { outputClash, songSampleFiles } = await import('./cli.js');
  try {
    const song = JSON.parse(fs.readFileSync(inFile, 'utf8'));
    const clash = outputClash([inFile, ...songSampleFiles(song, ROOT)], [outFile, values.report]);
    if (clash) throw new Error(clash);
    const midi = songToMidi(song, { sampleMeta: fileSampleMeta(ROOT), ppq, rowsPerBeat, meter });
    fs.mkdirSync(path.dirname(outFile), { recursive: true });
    fs.writeFileSync(outFile, midi.bytes);
    if (values.report) fs.writeFileSync(values.report, `${JSON.stringify(midi.report, null, 1)}\n`);
    console.log(`${outFile}\n${reportText(midi)}`);
  } catch (e) {
    console.error(e.message);
    process.exit(1);
  }
}
