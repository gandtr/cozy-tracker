// Conservative source-level analysis. libopenmpt remains the playback authority.
// Browser-safe: sample lengths that need files or decoded audio come from opts.sampleMeta
// (tools/song-analysis.js supplies WAV files and raw channels in Node).
import { validateSong, isNote } from './validate-song.js';
import { describeSynth } from './synth.js';
import { isNoteName } from './validate-sid.js';
import { adaptiveNotes } from './hosted/adaptive.js';
import { MAX_BACKGROUND_VOICES, describeInstrument, startState, instrumentOf, keyOff, tickStart, tickEnd, ringsOn, whyRingsOn,
  duplicates, applyAction, instrumentKey, digest, tailTicks } from './instrument-voices.js';

const names = ['C-', 'C#', 'D-', 'D#', 'E-', 'F-', 'F#', 'G-', 'G#', 'A-', 'A#', 'B-'];
const pitch = n => names.indexOf(n.slice(0, 2)) + 12 * Number(n[2]);
const clamp = n => Math.max(0, Math.min(64, n));

// The rules below are exported so other tools can measure compiled modules by the same
// definitions lint warns with, and the two compare on one scale.

/** Lint's clash: a semitone or whole tone, or a semitone one or two octaves away (a minor 9th or 16th). */
export const isClash = (d) => d > 0 && (d <= 2 || (d % 12 === 1 && d <= 25));

/**
 * The clashing pairs among the pitched voices sounding at one tick, `active` as
 * [{ channel, semi }]: [{ a, b, d, key }] with key `chA:chB:d`, as lint dedupes them row to row.
 */
export function clashPairs(active) {
  const out = [];
  for (let a = 0; a < active.length; a++) for (let b = a + 1; b < active.length; b++) {
    const x = active[a], y = active[b], d = Math.abs(x.semi - y.semi);
    if (isClash(d)) out.push({ a: x, b: y, d, key: `${x.channel}:${y.channel}:${d}` });
  }
  return out;
}

/** The seconds a one-shot of `seconds` at its own rate lasts at semitone `semi` (C-5 = 60) with `rateRatio` = c5speed / rate. */
export const playSeconds = (seconds, rateRatio, semi) => seconds / (rateRatio * 2 ** ((semi - 60) / 12));

/**
 * An IT volume slide Dxy (`amount`, its memory resolved) at `tick` of the row, from `volume`:
 * DxF and DFy fine on tick 0, D0F and DF0 15 on every tick, DFF up 15 on tick 0, else x up or
 * y down on every tick after the first.
 */
export function itVolumeSlide(volume, amount, tick) {
  const hi = amount >> 4, lo = amount & 15;
  if (amount === 0x0f) return clamp(volume - 15);
  if (amount === 0xf0) return clamp(volume + 15);
  if (amount === 0xff) return tick === 0 ? clamp(volume + 15) : volume;
  if (hi === 15 && lo > 0) return tick === 0 ? clamp(volume - lo) : volume;
  if (lo === 15 && hi > 0) return tick === 0 ? clamp(volume + hi) : volume;
  return tick > 0 ? clamp(volume + (lo === 0 ? hi : hi === 0 ? -lo : 0)) : volume;
}

/** An IT volume-column slide: a/b fine up/down on tick 0, c/d up/down on later ticks, by `n` (memory resolved). */
export function itVolumeColumnSlide(volume, type, n, tick) {
  if ((type === 'a' || type === 'b') ? tick !== 0 : tick === 0) return volume;
  return clamp(volume + (type === 'a' || type === 'c' ? 1 : -1) * n);
}

// SID envelope: decay and release from 15 to 0, in seconds, for 0..15 (attack is a third of
// this; c64prg.txt, "Envelope rates"). Pitch does not change it.
const SID_DECAY = [0.006, 0.024, 0.048, 0.072, 0.114, 0.168, 0.204, 0.24, 0.3, 0.75, 1.5, 2.4, 3, 9, 15, 24];

// Percussion by name, whole words only ("Phat Lead" is not a hat); role overrides either way.
const DRUM_NAME = /\b(?:kick|snare|hi-?hat|hat|clap|crash|ride|tom|drum|perc|noise)s?\b/i;
const percussive = (s, inferred) => s.role === 'percussion' || (s.role !== 'pitched' && inferred);

/** A SID note's length in seconds: held to the key off when it sustains, else attack and decay. */
export const sidSeconds = ({ attack, decay }, sustain) => (sustain > 0 ? Infinity : SID_DECAY[attack] / 3 + SID_DECAY[decay]);

// A SID row lasts whole PAL frames (sid/FORMAT.md, Speed and funktempo): sid.speed, or the IT
// speed and tempo rounded, or with funktempo alternating so two rows take round(2 x exact).
const PAL_FPS = 985248 / 19656;
/** The seconds row `row` of a SID song lasts at IT speed `speed` and tempo `bpm` (shared with tools/json2midi.js). */
export function sidRowSeconds(sid, speed, bpm, row) {
  const exact = (speed * 125) / bpm, frame = (f) => Math.min(255, Math.max(2, f));
  const pair = Math.round(2 * exact);
  const frames = sid.speed ?? (sid.funktempo ? frame(row % 2 ? Math.floor(pair / 2) : Math.ceil(pair / 2)) : frame(Math.round(exact)));
  return frames / PAL_FPS;
}
// With sid.speed the driver ignores A and T: the analysis counts one tick per frame and takes
// neither speed nor tempo from the effects (hosted/admit.js bounds its work the same way).
const startSpeed = (song) => song.sid?.speed ?? song.ticks ?? 6;
const timingFx = (song, fx) => (song.sid?.speed ? undefined : fx);
// What the SID compiler drops from a row's cells, writing nothing for them (tools/sid-tracks.js):
// every effect but J, E, F, G, H, A, T, B and C (so SDx delays nothing, SCx cuts nothing and Dxy
// slides nothing), fine slides and tempo slides; every A and T under sid.speed; a B to no such order
// on a row with no other jump; every volume column but vNN, and a vNN on a row without a note. A
// SID song's rows play without them (playedEvent), so they neither sound nor tend a held note, and
// one note per kind names the first in the order list. (A second A or T, or a second B or C, on a
// row gets no bytes of its own but is not dropped: the compiler combines the row's speed and jump
// from every channel and writes the result on the first, so it changes what plays.) Speed and flow
// read the row's own cells, as the compiler does. Per channel: { fx, vol }, the kind of each part
// dropped, or null; null for an IT song.
const SID_FX = 'JEFGHATBC';
const cellFx = (ev) => (ev !== null && typeof ev === 'object' && typeof ev.fx === 'string' ? ev.fx : '');
function sidRowDrops(song, cells) {
  if (song.sid === undefined) return null;
  const free = !song.sid.speed; // A and T count only without sid.speed
  return cells.map((ev) => {
    const fx = cellFx(ev), L = fx[0], v = parseInt(fx.slice(1), 16);
    let drop = null, vol = null;
    if (!fx) drop = null;
    else if (!SID_FX.includes(L)) drop = L;
    else if ((L === 'E' || L === 'F') && v >= 0xe0) drop = 'fine';
    else if ((L === 'A' || L === 'T') && !free) drop = 'speed';
    else if (L === 'T' && v < 0x20) drop = 'tempo';
    else if (L === 'B' && v >= song.order.length) drop = 'order';
    if (ev !== null && typeof ev === 'object' && typeof ev.vol === 'string') vol = ev.vol[0] !== 'v' ? ev.vol[0] : isNote(ev.note) ? null : 'alone';
    return drop || vol ? { fx: drop, vol } : null;
  });
}
const playedEvent = (ev, drop) => {
  if (!drop) return ev;
  const played = { ...ev };
  if (drop.fx) delete played.fx;
  if (drop.vol) delete played.vol;
  return played;
};
// The note for each kind sidRowDrops names, given the dropped text (`shown`).
function sidDropNote(song, kind, shown) {
  const effect = (what, whats, warning, so = '') =>
    `${shown} and every other ${what} play as if absent: the SID compiler drops ${whats} (json2sid warns "${warning}")${so}`;
  const column = (what, warning, so = '') =>
    `${shown} ${what} play as if absent: the SID compiler drops them (json2sid warns "${warning}")${so}`;
  if (kind === 'fx:S') return effect('S effect', 'S effects', 'effect S is not supported',
    ', so a note delay (SDx) plays on the row\'s first tick and a note cut (SCx) cuts nothing');
  if (kind === 'fx:D') return effect('D effect', 'D effects', 'effect D is not supported', ', so a volume slide (Dxy) leaves the note at its level');
  if (kind === 'fx:tempo') return effect('tempo slide (T00..T1F)', 'tempo slides', 'T0x/T1x tempo slides are not supported', ', so the tempo holds');
  if (kind === 'fx:speed') return `${shown} and every other A and T effect play as if absent: with sid.speed the SID compiler drops them ` +
    `(json2sid warns "${shown} is ignored: sid.speed sets ${song.sid.speed} frames per row"), so every row lasts ${song.sid.speed} frames`;
  if (kind === 'fx:order') return effect('B to no such order', 'them', `${shown}: no such order`, ', so playback goes on to the next row');
  if (kind === 'fx:fine') return effect('fine slide (EEx, EFx, FEx, FFx)', 'fine slides', 'fine slides are not supported', ', so the pitch holds');
  if (kind.startsWith('fx:')) return effect(`${kind[3]} effect`, `${kind[3]} effects`, `effect ${kind[3]} is not supported`);
  if (kind === 'vol:alone') return column('on a row without a note and every other such volume', 'volume changes without a note are not supported',
    ', so the note playing keeps its sustain level');
  const c = kind[4];
  return column(`and every other ${c}xx in the volume column`, `volume column ${c}xx is not supported`,
    'abcd'.includes(c) ? ', so a volume slide leaves the note at its level' : 'ef'.includes(c) ? ', so the pitch holds'
      : c === 'g' ? ', so gxx supplies no portamento request' : '');
}

function sidInfo(s) {
  const [a, d, sustain] = s.sid.adsr;
  const steps = s.sid.wave.map((step) => (Array.isArray(step) ? step[0] : step));
  const noisy = steps.slice(0, 4).filter((w) => typeof w === 'string' ? w.includes('noise') : w & 0x80).length;
  // Every step at a fixed note (a drum): the row's note does not set the pitch.
  const fixed = s.sid.wave.every((step) => Array.isArray(step) && isNoteName(step[1]));
  // By its wavetable, not its name: a "kick bass" is a bass.
  const percussion = percussive(s, fixed || noisy * 2 > Math.min(4, steps.length));
  return { sid: true, attack: a, decay: d, looped: sustain > 0, seconds: sidSeconds({ attack: a, decay: d }, sustain),
    rateRatio: 1, pitched: !percussion, volume: 64, transpose: s.sid.transpose ?? 0,
    // The pitch a held note sounds, as semitones from the row's note, frame by frame
    // (sid/FORMAT.md, Wavetable). A table that does not loop holds its last step: the steps
    // before it are an attack (a click, a kick's drop, an octave blip) and count as that pitch.
    // A looping table cycles its tonal steps (an arpeggio); its noise steps and the steps
    // before the loop count as the cycle's first pitch.
    cycle: (() => {
      const rel = (step) => (Array.isArray(step) && Number.isInteger(step[1]) ? step[1] : 0);
      const noisy = (step) => { const w = Array.isArray(step) ? step[0] : step; return typeof w === 'string' ? w.includes('noise') : (w & 0x80) !== 0; };
      if (s.sid.loop === undefined) return [rel(s.sid.wave.at(-1))];
      const looped = s.sid.wave.slice(s.sid.loop), first = looped.find((x) => !noisy(x));
      return looped.map((x) => rel(noisy(x) ? first ?? x : x));
    })(), loop: s.sid.loop ?? 0 };
}

/** A SID instrument's pitch offset `frame` frames into its note. */
function wavetableOffset(meta, frame) {
  return meta.cycle[Math.max(0, frame - meta.loop) % meta.cycle.length];
}

/**
 * What the analysis knows of a song sample without rendering it (shared with tools/json2midi.js):
 * { looped, seconds (a one-shot's length at its own rate, else Infinity), rateRatio, pitched
 * (false for percussion), volume }, and for a SID instrument its envelope, transpose and wavetable.
 * sampleMeta(def, index) -> { frames, samplerate } | null gives a non-synth sample's length;
 * without it the sample counts as unbounded at its c5speed.
 */
export function describeSample(s, index, sampleMeta = () => null) {
  if (s.sid) return sidInfo(s);
  const synth = s.synth ? describeSynth(s.synth) : null;
  let seconds = Infinity, rateRatio = 1;
  const looped = Boolean(s.loop || s.susloop || synth && synth.mode !== 'shot');
  const meta = synth ? null : sampleMeta(s, index);
  if (synth && !looped) {
    seconds = synth.seconds;
    rateRatio = (s.c5speed ?? synth.c5speed ?? synth.samplerate) / synth.samplerate;
  } else if (meta) {
    if (!looped) seconds = meta.frames / meta.samplerate;
    rateRatio = (s.c5speed ?? meta.samplerate) / meta.samplerate;
  }
  rateRatio *= 2 ** ((s.detune ?? 0) / 1200);
  const percussion = percussive(s, synth?.percussion ||
    DRUM_NAME.test(`${s.name ?? ''} ${(s.file ?? '').replace(/[/\\._-]+/g, ' ')}`));
  return { looped, seconds, rateRatio, pitched: !percussion, volume: s.volume ?? s.synth?.volume ?? 64 };
}

/**
 * Analyze a song without touching files. Same report as analyzeSong (tools/song-analysis.js);
 * past maxTicks ticks or maxSeconds seconds of the order list it stops with an `analysis exceeded`
 * error, and past maxWarnings warnings it stops recording them (a limitation says so).
 *
 * The warnings follow playback: from order 0 along B and C jumps (rows after a jump never play)
 * until playback reaches a row it has played, then from each section start (sid.sections,
 * adaptive.sections) with the initial state; a start the walk had reached plays again from
 * there until its state is the walk's or it comes back to a row it played. An order none of them reaches warns once. Where
 * playback rejoins music already walked (a loop back, a section going on into another), the
 * rows after the seam play again with the state carried across it, until every voice that
 * crossed it has been answered (a note, a cut, a control) or warned; those rows warn only what
 * the walk had not. An IT song ends where the order list ends; a SID song goes on at sid.loop.
 * The work is at most the order list's rows twice and 97 rows: each row once, and that again
 * after seams and section starts.
 */
export function analyzeSongCore(song, { sampleMeta = () => null, maxRing = 16, maxVoices = 4, trace = false,
  maxTicks = Infinity, maxSeconds = Infinity, maxWarnings = Infinity } = {}) {
  const errors = validateSong(song, { sid: song?.sid !== undefined });
  const warnings = [], limitations = new Set();
  const result = { title: song?.title ?? '', errors, warnings, limitations: [], notes: [], metrics: {}, ...(trace ? { timeline: [] } : {}) };
  if (errors.length) return result;
  let samples;
  try { samples = song.samples.map((s, i) => describeSample(s, i, sampleMeta)); }
  catch (e) { errors.push(`sample analysis: ${e.message}`); return result; }
  // IT instrument mode (itwriter writes it once any sample has instrument settings): every sample
  // plays through an instrument, its own or the default one (tools/instrument-voices.js). Every
  // change instrument mode makes below is behind `im`: a song without instruments analyzes as before.
  const im = song.sid === undefined && song.samples.some((s) => s.instrument);
  const insInfo = im ? song.samples.map((s) => describeInstrument(s.instrument)) : null;
  if (im) insInfo.forEach((info, i) => {
    if (info.filter) limitations.add(`Filter envelope (samples[${i}]) is not simulated: the filter may quieten what the lint counts as sounding.`);
    else if (info.pitchMoves) limitations.add(`Pitch envelope (samples[${i}]) is not simulated: clash checks use the written note.`);
  });

  // The duration is the order list played once, jumps not followed, as hosted admission and
  // estimateSeconds (player/compile.js) count it; maxTicks and maxSeconds bound it. Its speed and
  // tempo are playback's: A and T count only on rows playback reaches from order 0, not after a
  // B or C on their pattern, nor in the orders a forward B passes over or before the row a C
  // enters (a jump back does not loop: the list goes on with the next order).
  let seconds = 0, orderRows = 0, orderTicks = 0;
  {
    let bpm = song.bpm ?? 120, speed = startSpeed(song);
    let next = { order: 0, row: 0 }; // where playback goes on
    for (const [oi, pattern] of song.order.entries()) {
      const p = song.patterns[pattern];
      for (let row = 0; row < p.rows; row++, orderRows++, orderTicks += speed) {
        // Flow as IT resolves it: the rightmost B picks the order, a C the row (row 0 for SID).
        let to = null, c = null;
        for (const ch of oi === next.order && row >= next.row ? p.channels : []) {
          const fx = timingFx(song, ch[row]?.fx), n = parseInt(fx?.slice(1), 16);
          if (fx?.[0] === 'A' && n) speed = n;
          if (fx?.[0] === 'T' && n >= 32) bpm = n;
          const flow = ch[row]?.fx;
          if (flow?.[0] === 'B') { const v = parseInt(flow.slice(1), 16); if (!song.sid || v < song.order.length) to = v; } // the SID compiler drops it
          else if (flow?.[0] === 'C') c = flow;
        }
        if (to !== null || c !== null) {
          const order = to > oi && to < song.order.length ? to : oi + 1, row = c && !song.sid ? parseInt(c.slice(1), 16) || 0 : 0;
          // a break past the destination pattern's end goes to its row 0, as the walk's next() plays it
          next = { order, row: row < (song.patterns[song.order[order]]?.rows ?? 0) ? row : 0 };
        }
        if (orderTicks + speed > maxTicks) {
          errors.push(`analysis exceeded ${maxTicks} ticks`);
          return result;
        }
        for (let tick = 0; tick < speed; tick++) seconds += song.sid ? sidRowSeconds(song.sid, speed, bpm, row) / speed : 2.5 / bpm;
        if (seconds > maxSeconds) {
          errors.push(`analysis exceeded ${maxSeconds} seconds`);
          return result;
        }
      }
      if (next.order === oi) next = { order: oi + 1, row: 0 }; // played to its end
    }
  }

  const nCh = Math.max(...song.patterns.map(p => p.channels.length));
  // started: a SID voice has started a note since the driver's init (a G note on it is legato).
  // (in instrument mode also bg, the channel's background voices, and last, the channel's last note
  // { note, sample, keyOff }, which an instrument number alone starts again once no voice plays)
  const fresh = () => Array.from({ length: nCh }, () => ({ sample: null, voice: null, volume: 64, arp: 0, slide: 0, volSlide: 0, stopped: null, pending: null, started: false,
    ...(im ? { bg: [], last: null } : {}) }));
  let peakBackground = 0, voiceTicks = 0;
  const backgroundCount = () => state.reduce((n, s) => n + s.bg.length, 0);
  // A voice moves to the background (its new note action is not cut). Past MAX_BACKGROUND_VOICES the
  // quietest background voice leaves the simulation, and a limitation says so.
  const toBackground = (s, v) => {
    s.bg.push(v);
    let n = backgroundCount();
    if (n > MAX_BACKGROUND_VOICES) {
      let quiet = Infinity, at = null, index = 0;
      for (const t of state) for (let i = 0; i < t.bg.length; i++) {
        const w = t.bg[i], loud = w.level * w.volume;
        if (loud < quiet) { quiet = loud; at = t; index = i; }
      }
      at.bg.splice(index, 1);
      n--;
      limitations.add(`More than ${MAX_BACKGROUND_VOICES} background voices sounded at once: the quietest were left out of the simulation (IT keeps up to 256 voices).`);
    }
    peakBackground = Math.max(peakBackground, n);
  };
  // A note (not a portamento) on channel c in instrument mode, of sample `sample` at semitone `note`:
  // the duplicate check of every voice on the channel, then the playing voice's new note action.
  const newNote = (s, sample, note) => {
    if (sample !== null) {
      if (s.voice && duplicates(s.voice, sample, note) && !applyAction(s.voice, s.voice.info.dca)) { s.voice = null; s.volume = 0; }
      s.bg = s.bg.filter((w) => !duplicates(w, sample, note) || applyAction(w, w.info.dca));
    }
    const v = s.voice;
    s.voice = null;
    if (v && v.volume > 0 && applyAction(v, v.info.nna)) toBackground(s, v);
  };
  // (part of a SID song's state only where a G can read it)
  const legato = song.sid !== undefined && song.patterns.some((p) => p.channels.some((ch) => Object.values(ch ?? {}).some((ev) => ev?.fx?.[0] === 'G')));
  let state, bpm, speed, clock = 0, totalRows = 0, totalTicks = 0, maxPitched = 0;
  // A loop is unattended after maxRing rows and also maxRing rows' worth of speed-6 ticks:
  // fast speeds (3, 4) get the same musical time as speed 6, slow ones keep the row count.
  const ringTicks = maxRing * 6;
  let previousClashes, crowded, lastActive = [], lastPairs = [];
  // (instrument mode: keep the items of `list` that `ok` passes, in place; whether two ticks' sounding voices are the same)
  const keepIf = (list, ok) => { let n = 0; for (const x of list) if (ok(x)) list[n++] = x; list.length = n; };
  const sameVoices = (a, b) => a.length === b.length && a.every((x, i) => x.channel === b[i].channel && x.semi === b[i].semi && x.bg === b[i].bg);
  const used = new Set(song.order);
  // seam: while rows after a seam replay, { from, voices } (the last row before it, the voices
  // that crossed it). Those rows record a warning the walk had not, marked as across the seam.
  let seam = null;
  const recorded = new Set();
  const warn = (order, pattern, row, code, message) => {
    const key = `${order}|${row}|${code}|${message}`;
    if (recorded.has(key)) return;
    if (warnings.length >= maxWarnings) { limitations.add(`warnings truncated after ${maxWarnings}`); return; }
    recorded.add(key); // only kept warnings, so memory stays bounded by maxWarnings
    if (seam && code !== 'seam') message += ` (across the seam from O${seam.from.order} r${seam.from.row})`;
    warnings.push({ order, pattern, row, code, message });
  };

  // Where playback goes after a row, as IT plays it: the rightmost B picks the order, a C the row
  // (alone, in the next order); a SID C goes to row 0, and past the last order a SID song goes to
  // sid.loop (sid/FORMAT.md, Flow). null: the song ends.
  const len = song.order.length;
  const next = (order, row) => {
    const p = song.patterns[song.order[order]];
    let target = null, breakRow = null;
    for (const ch of p.channels) {
      const fx = ch[row]?.fx, v = parseInt(fx?.slice(1), 16) || 0;
      if (fx?.[0] === 'B') { if (v < len) target = v; else if (!song.sid) target = len; } // the SID compiler drops it
      else if (fx?.[0] === 'C') breakRow = song.sid ? 0 : v;
    }
    if (target === null) {
      if (breakRow === null && row + 1 < p.rows) return { order, row: row + 1 };
      target = order + 1;
    }
    if (target >= len) {
      if (!song.sid) return null;
      target = song.sid.loop ?? 0;
    }
    return { order: target, row: breakRow !== null && breakRow < song.patterns[song.order[target]].rows ? breakRow : 0 };
  };

  const play = (order, row) => {
    const pattern = song.order[order], p = song.patterns[pattern];
    const cells = state.map((_, c) => p.channels[c]?.[row] ?? {});
    const drops = sidRowDrops(song, cells);
    const events = cells.map((ev, c) => playedEvent(ev, drops?.[c]));
    // Speed and tempo from every A and T on the row (a SID row's second A still sets its speed),
    // none under sid.speed; a SID tempo slide is dropped, not approximated.
    for (const ev of song.sid?.speed ? [] : cells) {
      if (ev.fx?.[0] === 'A') { const n = parseInt(ev.fx.slice(1), 16); if (n) speed = n; }
      if (ev.fx?.[0] === 'T') {
        const n = parseInt(ev.fx.slice(1), 16);
        if (n >= 32) bpm = n;
        else if (!song.sid) limitations.add('Tempo slides are not simulated; timing after T00..T1F is approximate.');
      }
    }
    const rowClashes = new Set();
    let rowMax = 0;
    const rowSounding = im && trace ? state.map(() => 0) : null; // (traced: each channel's most voices sounding at once)
    let rowPairs = null; // (instrument mode: the clash pairs this row has added)
    for (let tick = 0; tick < speed; tick++) {
      events.forEach((ev, c) => {
        const s = state[c];
        const fx = ev.fx ?? '', param = parseInt(fx.slice(1), 16) || 0;
        const delayed = fx.startsWith('SD');
        const eventTick = delayed ? (param & 15) || 1 : 0;
        // An IT note delay at or past the speed never plays its note, instrument or volume column
        // (as libopenmpt plays it), but its instrument is pending for the next note with none.
        // (A SID song has no S effects here: playedEvent dropped them.)
        const never = delayed && eventTick >= speed;
        if (tick === 0) {
          if (never) {
            const pend = ev.instrument !== undefined;
            if (pend) s.pending = ev.instrument;
            warn(order, pattern, row, 'delay', `ch${c}: ${fx} delays the note beyond this row's ${speed} ticks` +
              (pend ? ': IT never plays it; the next note with no instrument takes its instrument' : ': IT never plays it'));
          }
          if (fx.startsWith('SC') && (param & 15) >= speed) warn(order, pattern, row, 'cut', `ch${c}: ${fx} does not cut within this row's ${speed} ticks`);
          if (fx.startsWith('J') && param) s.arp = param;
          if (fx.startsWith('D') && param) s.slide = param;
          if (fx && !/^(?:A|B|C|D|J|T|X)/.test(fx) && !/^S[CD]/.test(fx))
            limitations.add(`Effect ${fx[0]} is not simulated (pitch, volume or flow may differ).`);
          if (ev.vol && /^[efgh]/.test(ev.vol)) limitations.add(`Volume effect ${ev.vol[0]} is not simulated.`);
        }
        if (tick === eventTick && im && isNote(ev.note) && !(fx.startsWith('G') || ev.vol?.startsWith('g')))
          newNote(s, ev.instrument ?? s.pending ?? s.sample, pitch(ev.note));
        if (tick === eventTick) {
          // An instrument a never-playing delay left pending: an instrument that plays replaces it;
          // a note with none takes it, at the channel's volume, or at that sample's default on a
          // channel with no sample yet (checked only while one is pending: this runs per event)
          let seamed = false; // the note takes an instrument left pending across a seam
          if (s.pending !== null) {
            if (ev.instrument === undefined && isNote(ev.note)) {
              if (s.sample === null) s.volume = samples[s.pending].volume;
              s.sample = s.pending;
              seamed = seam !== null && s.pending === seam.pending[c];
            }
            if (ev.instrument !== undefined || isNote(ev.note)) s.pending = null;
          }
          if (ev.instrument !== undefined) {
            s.sample = ev.instrument;
            s.volume = samples[s.sample].volume;
          }
          // (A SID vNN is its note's sustain level, not a channel volume: the driver's start_note
          // takes it for that note only. It sets that note's length below and nothing else.)
          if (ev.vol?.startsWith('v') && !song.sid) s.volume = Number(ev.vol.slice(1));
          // IT key-off does not cut a normal loop in sample mode (no envelope); a SID key off
          // starts the release, counted here as the end of the note.
          if (s.stopped && (ev.note === '^^' || isNote(ev.note))) s.stopped = null; // (checked only while a note is stopped: this runs per event)
          // SCx stops an IT voice but keeps its note: an instrument with no note starts the
          // sample again there (as libopenmpt plays it), at the instrument's volume
          if (ev.instrument !== undefined && !ev.note && s.stopped && !s.voice) {
            const meta = samples[s.sample], semi = s.stopped.pitch + (meta.transpose ?? 0);
            s.voice = { semi, sample: s.sample, remaining: playSeconds(meta.seconds, meta.rateRatio, semi), volume: s.volume,
              lastControl: totalTicks + tick, lastRow: totalRows, warned: false, frame: 0,
              ...(im ? { note: s.stopped.pitch, ...startState(insInfo[s.sample]) } : {}) };
            if (im) s.last = { note: s.stopped.pitch, sample: s.sample, keyOff: false };
            // a note stopped across a seam: the walk never had this voice, so it rings on as one that crossed
            if (seam && s.stopped === seam.stopped?.[c]) { s.voice.seamed = true; seam.voices[c] = s.voice; }
            s.stopped = null;
          }
          // In instrument mode an instrument number alone (the last note's own) on a channel with no
          // voice playing (its sample, envelope or fade ended it) starts the last note again from the
          // sample's start, envelope and fade from the top, unless == released it or ^^ cut it (as
          // libopenmpt plays it); a voice still playing goes on as it was.
          if (im && ev.instrument !== undefined && !ev.note) {
            const v = s.voice ?? s.last;
            if (v && v.sample !== ev.instrument)
              limitations.add('An instrument number without a note that changes a playing voice\'s instrument is not simulated (IT instrument mode).');
            else if (!s.voice && v && !v.keyOff) {
              const meta = samples[v.sample];
              s.voice = { semi: v.note, sample: v.sample, remaining: playSeconds(meta.seconds, meta.rateRatio, v.note), volume: s.volume,
                lastControl: totalTicks + tick, lastRow: totalRows, warned: false, frame: 0, note: v.note, ...startState(insInfo[v.sample]) };
            }
          }
          if (ev.note === '^^') { s.voice = null; if (im) s.last = null; }
          else if (im && ev.note === '==') {
            // In instrument mode == releases the note (the envelope leaves its sustain, the fade may start).
            const v = s.voice;
            if (v) {
              keyOff(v);
              if (samples[v.sample].looped && !song.samples[v.sample].susloop && ringsOn(v, true))
                warn(order, pattern, row, 'keyoff', v.info.custom
                  ? `ch${c}: == releases this instrument's note but it keeps sounding: ${whyRingsOn(v.info)}; give it a fadeout or a volume envelope that ends at 0, or use ^^ for an intended rest`
                  : `ch${c}: == does not stop this ordinary sample loop; use ^^ for an intended rest`);
            }
            if (s.last) s.last.keyOff = true;
          }
          else if (ev.note === '==' && s.voice && samples[s.voice.sample].sid) s.voice = null;
          else if (ev.note === '==' && s.voice && samples[s.voice.sample].looped && !song.samples[s.voice.sample].susloop)
            warn(order, pattern, row, 'keyoff', `ch${c}: == does not stop this ordinary sample loop; use ^^ for an intended rest`);
          else if (isNote(ev.note)) {
            if (s.sample === null) warn(order, pattern, row, 'sample', `ch${c}: note has no current sample`);
            else if (song.sid && s.started && !s.voice && fx.startsWith('G')) {
              // A SID G note on a voice that has started a note is legato (sid/driver.s apply_voice):
              // it starts nothing, so after a key off, a cut or a decay to silence it stays silent.
            } else {
              const meta = samples[s.sample], semi = pitch(ev.note) + (meta.transpose ?? 0);
              const porta = fx.startsWith('G') || ev.vol?.startsWith('g');
              if (song.sid) s.started = true;
              s.voice = { semi, sample: s.sample,
                remaining: porta && s.voice ? s.voice.remaining
                  : meta.sid ? (ev.vol?.startsWith('v') ? sidSeconds(meta, Math.round(Number(ev.vol.slice(1)) * 15 / 64)) : meta.seconds)
                  : playSeconds(meta.seconds, meta.rateRatio, semi),
                volume: s.volume,
                lastControl: totalTicks + tick, lastRow: totalRows, warned: false, frame: 0,
                // (a portamento keeps the playing voice's envelope and fade; partial: G is not simulated)
                ...(im ? { note: pitch(ev.note), ...(porta && s.voice ? instrumentOf(s.voice) : startState(insInfo[s.sample])) } : {}) };
              if (im) s.last = { note: pitch(ev.note), sample: s.sample, keyOff: false };
              // the walk never had this voice (its sample came across the seam): it rings on as one that crossed
              if (seamed) { s.voice.seamed = true; seam.voices[c] = s.voice; }
            }
          }
          if (s.voice && (ev.note || ev.vol || fx)) { s.voice.lastControl = totalTicks + tick; s.voice.lastRow = totalRows; } // SDx acts late
        }
        const v = s.voice;
        if (fx.startsWith('SC') && tick === ((param & 15) || 1)) {
          if (v) s.stopped = { pitch: v.semi - (samples[v.sample].transpose ?? 0) };
          s.voice = null;
          return;
        }
        if (fx.startsWith('D')) s.volume = itVolumeSlide(s.volume, param || s.slide, tick);
        if (ev.vol && /^[abcd]/.test(ev.vol) && !never) { // (nor the volume column of a delay that never plays)
          const type = ev.vol[0], n = Number(ev.vol.slice(1));
          if (n) s.volSlide = n;
          s.volume = itVolumeColumnSlide(s.volume, type, n || s.volSlide, tick);
        }
        if (v) v.volume = s.volume;
      });
      // Instrument voices take this tick's fade step and level; a voice whose fade reached 0 is gone.
      if (im) for (const s of state) {
        if (s.voice && !tickStart(s.voice)) s.voice = null;
        if (s.bg.length) keepIf(s.bg, tickStart);
        voiceTicks += (s.voice ? 1 : 0) + s.bg.length;
      }
      const sounds = (v) => v.remaining > 1e-9 && v.volume > 0 && (!im || v.level > 0);
      const active = state.flatMap((s, c) => {
        const v = s.voice;
        // (in instrument mode the channel's background voices follow its own, unmoved by its effects)
        const bg = [];
        if (im) for (const w of s.bg) if (sounds(w) && samples[w.sample].pitched) bg.push({ channel: c, semi: w.semi, bg: true });
        if (rowSounding) rowSounding[c] = Math.max(rowSounding[c], (v && sounds(v) ? 1 : 0) + s.bg.filter(sounds).length);
        if (!v || !sounds(v) || !samples[v.sample].pitched) return bg;
        const arp = events[c].fx?.startsWith('J') ? s.arp : 0;
        const offset = tick % 3 === 1 ? arp >> 4 : tick % 3 === 2 ? arp & 15 : 0;
        const meta = samples[v.sample];
        const own = { channel: c, semi: v.semi + offset + (meta.sid ? wavetableOffset(meta, Math.floor(v.frame)) : 0) };
        if (!bg.length) return [own];
        bg.unshift(own);
        return bg;
      });
      rowMax = Math.max(rowMax, active.length);
      // (in instrument mode the pairs are worked out again only when the voices sounding change: up
      // to MAX_BACKGROUND_VOICES more of them make the pairs the costly part)
      let pairs;
      if (im) {
        if (!sameVoices(active, lastActive)) { lastActive = active; lastPairs = clashPairs(active); }
        pairs = lastPairs;
      } else pairs = clashPairs(active);
      const label = (a) => `ch${a.channel}${a.bg ? ' (background)' : ''}`;
      // (pairs already added this row can warn nothing new: every key is in rowClashes)
      if (pairs !== rowPairs) for (const { a: x, b: y, d, key } of pairs) {
        if (!rowClashes.has(key) && !previousClashes.has(key))
          warn(order, pattern, row, 'clash', `clash: ${label(x)} and ${label(y)}, ${d} semitones at tick ${tick}; check duration and harmonic intent`);
        rowClashes.add(key);
      }
      if (im) rowPairs = pairs;
      const dt = song.sid ? sidRowSeconds(song.sid, speed, bpm, row) / speed : 2.5 / bpm;
      clock += dt;
      for (const [c, s] of state.entries()) if (s.voice) {
        const arp = events[c].fx?.startsWith('J') ? s.arp : 0;
        const offset = tick % 3 === 1 ? arp >> 4 : tick % 3 === 2 ? arp & 15 : 0;
        s.voice.remaining -= samples[s.voice.sample].sid ? dt : dt * 2 ** (offset / 12);
        s.voice.frame += song.sid ? dt * PAL_FPS : 0;
        if (s.voice.remaining <= 1e-9) s.voice = null;
      }
      // Instrument voices: their envelopes move on a tick; one that ends at 0 ends its voice.
      if (im) for (const s of state) {
        if (s.voice && !tickEnd(s.voice)) s.voice = null;
        if (s.bg.length) keepIf(s.bg, (w) => (w.remaining -= dt) > 1e-9 && tickEnd(w));
      }
    }
    previousClashes = rowClashes;
    maxPitched = Math.max(maxPitched, rowMax);
    if (rowMax > maxVoices && !crowded) {
      warn(order, pattern, row, 'density', `${rowMax} pitched voices (budget ${maxVoices}); review hierarchy, not just channel count`);
      crowded = true;
    }
    // (an instrument voice only while it sounds and nothing ahead of it ends it: a sustain or loop
    // its envelope holds, or a level its envelope ends at with no fadeout)
    const unattended = (v) => samples[v.sample].looped && v.volume > 0 && !v.warned && totalRows - v.lastRow > maxRing && totalTicks - v.lastControl > ringTicks &&
      (!im || (v.level > 0 && ringsOn(v, true)));
    state.forEach((s, c) => {
      const v = s.voice;
      if (v && unattended(v)) {
        const what = samples[v.sample].sid ? 'held SID note' : 'looped sample', beats = speed < 6 ? ` (${maxRing / 4} beats at speed 6)` : '';
        if (seam?.voices.includes(v)) warn(order, pattern, row, 'seam', `ch${c}: ${what} rings across the seam from O${seam.from.order} r${seam.from.row} unattended for more than ${maxRing} rows${beats}`);
        else warn(order, pattern, row, 'sustain', `ch${c}: ${what} unattended for more than ${maxRing} rows${beats}`);
        v.warned = true;
      }
      if (im) for (const w of s.bg) if (unattended(w)) {
        const beats = speed < 6 ? ` (${maxRing / 4} beats at speed 6)` : '', what = `background voice (new note action ${w.info.nna}) of a looped sample`;
        if (seam?.bg.has(w)) warn(order, pattern, row, 'seam', `ch${c}: ${what} rings across the seam from O${seam.from.order} r${seam.from.row} unattended for more than ${maxRing} rows${beats}`);
        else warn(order, pattern, row, 'sustain', `ch${c}: ${what} unattended for more than ${maxRing} rows${beats}`);
        w.warned = true;
      }
    });
    if (trace) result.timeline.push({ order, pattern, row, seconds: clock, bpm, speed, pitched: rowMax, ...(seam ? { seam: true } : {}),
      voices: state.map(s => s.voice ? { semi: s.voice.semi, volume: s.voice.volume, remaining: s.voice.remaining } : null),
      ...(im ? { background: state.map((s) => s.bg.map((w) => ({ semi: w.semi, volume: w.volume, remaining: w.remaining, level: w.level }))), sounding: rowSounding } : {}) });
    totalRows++;
    totalTicks += speed;
  };

  // The loop guard: playback plays each order row once, and the rows after a seam at most
  // seamRows (enough for a held voice to fail the sustain test at speed 1), the rows replayed
  // from section starts until they catch up; all of these together at most as many rows as the
  // order list and one seam more.
  const at0 = (order) => ({ order, row: 0 }), key = ({ order, row }) => `${order}:${row}`;
  const starts = [...Object.values(song.sid?.sections ?? {}), ...Object.values(song.adaptive?.sections ?? {}).map(r => r[0])];
  const visited = new Set(), reached = new Set();
  const seamRows = Math.max(maxRing, ringTicks) + 1;
  let seamBudget = orderRows + seamRows;
  // A row's entry state as the walk first played it: the settings, and each voice's sound and age.
  const entered = new Map();
  // (with the note an SCx stopped, which an instrument alone starts again)
  // (and the instrument a never-playing note delay left pending)
  // (and in a SID song with a G, which voices have started a note)
  const settings = () => [speed, bpm, ...state.map(s => s.stopped || s.pending !== null
    ? [s.sample, s.volume, s.arp, s.slide, s.volSlide, s.stopped?.pitch, s.pending] : [s.sample, s.volume, s.arp, s.slide, s.volSlide]),
  ...(legato ? [state.map(s => (s.started ? 1 : 0)).join('')] : []),
  // (in instrument mode, the notes an instrument number alone can start again)
  ...(im ? [state.map(s => (s.last ? `${s.last.note},${s.last.sample},${s.last.keyOff ? 1 : 0}` : '')).join('/')] : [])].join(';');
  // (an instrument voice with its envelope and fade)
  const voiceAt = (v) => v && [v.semi, v.sample, v.remaining.toFixed(6), v.volume, totalRows - v.lastRow, totalTicks - v.lastControl, v.frame.toFixed(6), v.warned,
    ...(im ? [instrumentKey(v)] : [])].join(',');
  // (every channel's background voices, as a digest: a row's entry state is kept for every row)
  const backgroundAt = () => digest(state.map((s) => s.bg.map(voiceAt).join('/')).join('|'));
  const snapshot = () => ({ settings: settings(), voices: state.map(s => voiceAt(s.voice)), ...(im ? { bg: backgroundAt() } : {}) });
  // A replay has caught up when its settings are the walk's and each of its voices is silent or
  // the walk's own: from there on it warns only what the walk warned.
  const caughtUp = (was) => was && settings() === was.settings && state.every((s, c) => !s.voice || voiceAt(s.voice) === was.voices[c])
    && (!im || backgroundAt() === was.bg);
  // (an instrument voice, background voices too, if nothing ahead of it ends it, or if its envelope
  // or fade ends it only after more than maxRing rows, as long as the unattended test allows)
  const ended = (last) => state.forEach((s, c) => {
    const tail = (v) => {
      const t = tailTicks(v, samples[v.sample].looped);
      return t / speed > maxRing && t > ringTicks ? ` ${Math.ceil(t / speed)} rows (${(t * 2.5 / bpm).toFixed(1)} s)` : '';
    };
    const at = (code, message) => warn(last.order, song.order[last.order], last.row, code, message);
    const v = s.voice;
    if (v && samples[v.sample].looped && v.volume > 0) {
      if (!im || ringsOn(v, true))
        at('end', `ch${c}: ${samples[v.sample].sid ? 'held SID note' : 'looped sample'} rings past song end; write a cut or document the intended loop seam`);
      else if (tail(v)) at('end', `ch${c}: looped sample rings${tail(v)} past song end before it falls silent; end it sooner or write a cut`);
    }
    if (im) for (const w of s.bg) if (w.volume > 0) {
      const what = `ch${c}: background voice (new note action ${w.info.nna}) of a looped sample rings`;
      if (ringsOn(w, samples[w.sample].looped)) at('end', `${what} past song end; end it with a volume envelope that reaches 0 or a fadeout`);
      else if (tail(w)) at('end', `${what}${tail(w)} past song end before it falls silent; end it sooner`);
    }
  });
  const outOfBudget = () => limitations.add('Seam checks stopped: the rows after seams reached the order list\'s length.');
  const begin = () => {
    state = fresh();
    bpm = song.bpm ?? 120;
    speed = startSpeed(song);
    previousClashes = new Set();
  };
  const walk = (start) => {
    begin();
    let at = at0(start), last = null;
    const step = () => {
      if (!last || at.order !== last.order || at.row !== last.row + 1) crowded = false; // an order arrived at
      play(at.order, at.row);
      last = at;
      at = next(at.order, at.row);
    };
    while (at && !visited.has(key(at))) {
      visited.add(key(at));
      reached.add(at.order);
      if (!im || starts.length) entered.set(key(at), snapshot()); // (read only by replay: in instrument mode kept only for section starts)
      step();
    }
    if (!at) return ended(last);
    const since = totalRows;
    // (and the notes an SCx stopped, which an instrument alone starts again, and the instruments
    // a never-playing note delay left pending, which the next note takes)
    // (and in instrument mode every voice that crossed it, followed into the background when a new
    // note moves it there, until it ends or warns)
    seam = { from: last, voices: state.map(s => s.voice), stopped: state.map(s => s.stopped), pending: state.map(s => s.pending),
      ...(im ? { bg: new Set(state.flatMap((s) => (s.voice ? [s.voice, ...s.bg] : s.bg))) } : {}) };
    // In instrument mode, when a voice that rings on crossed with a new note action that keeps it
    // (not cut), the rows after the seam replay one whole pass, back to where the seam leads: a
    // channel with more voices ringing on there than at the seam piles one up every pass.
    const ringing = () => state.map((s) => (s.voice ? [s.voice, ...s.bg] : s.bg)
      .filter((v) => v.volume > 0 && v.remaining > 1e-9 && ringsOn(v, samples[v.sample].looped)));
    let pass = im && ringing().some((list) => list.some((v) => v.info.nna !== 'cut')) ? { at: key(at), counts: ringing().map((l) => l.length) } : null;
    const crossing = () => seam.voices.some((v, c) => v && state[c].voice === v && !v.warned && (v.lastRow < since || v.seamed) && v.remaining > 1e-9 && v.volume > 0)
      || state.some((s, c) => (s.stopped && s.stopped === seam.stopped[c]) || (s.pending !== null && s.pending === seam.pending[c]))
      || (im && state.some((s) => s.bg.some((w) => seam.bg.has(w) && !w.warned && w.volume > 0)));
    // A row that comes round again in the same state plays as it did and can warn nothing new (a
    // silent loop that keeps a pending instrument or a stopped note): the replay stops there instead
    // of spending the shared budget. The state is all the next rows play from: the row and the one
    // before it, the settings, each voice (with its age, and whether it crossed the seam), the
    // stopped notes that crossed, the last row's clashes and the density flag. (Only replayed rows
    // build it.)
    const states = new Set();
    const replayState = () => [key(at), key(last), settings(), crowded, [...previousClashes].join(','),
      ...state.map((s, c) => `${voiceAt(s.voice)}${s.voice && s.voice === seam.voices[c] ? '*' : ''}${s.stopped && s.stopped === seam.stopped[c] ? '^' : ''}`),
      ...(im ? state.map((s) => s.bg.map((w) => `${voiceAt(w)}${seam.bg.has(w) ? '*' : ''}`).join('/')) : [])].join('|');
    for (let n = 0; at && ((n < seamRows && crossing()) || pass); n++, seamBudget--) {
      if (pass && n > 0 && key(at) === pass.at) {
        ringing().forEach((list, c) => {
          if (list.length > pass.counts[c]) warn(at.order, song.order[at.order], at.row, 'pileup', `ch${c}: voices pile up: ${pass.counts[c]} ring on as this loop starts, ` +
            `${list.length} after one more pass; each pass leaves another that never ends (new note action ${list.find((v) => v.info.nna !== 'cut')?.info.nna ?? 'cut'})`);
        });
        pass = null;
        if (!(n < seamRows && crossing())) break;
      }
      if (!seamBudget) { outOfBudget(); break; }
      const now = im ? digest(replayState()) : replayState(); // (instrument mode: a pass can replay many rows)
      if (states.has(now)) break;
      states.add(now);
      step();
    }
    seam = null;
  };
  // A section start the walk already played starts again from the initial state (a game can
  // enter there), until it catches up with the walk or comes back to a row it played, within
  // the seam budget.
  const replay = (start) => {
    begin();
    let at = at0(start), last = null;
    const seen = new Set();
    for (; at && !seen.has(key(at)) && !caughtUp(entered.get(key(at))); seamBudget--) {
      if (!seamBudget) { limitations.add('Section start checks stopped (simulation incomplete): the rows replayed after seams and section starts reached the order list\'s length.'); return; }
      seen.add(key(at));
      if (!last || at.order !== last.order || at.row !== last.row + 1) crowded = false;
      play(at.order, at.row);
      last = at;
      at = next(at.order, at.row);
    }
    if (!at) ended(last);
  };
  walk(0);
  for (const start of starts)
    if (!visited.has(key(at0(start)))) walk(start);
    else if (start !== 0) replay(start);
  for (let order = 0; order < len; order++) if (!reached.has(order))
    warn(order, song.order[order], 0, 'unreached', `O${order} never plays: no jump or section reaches it`);

  // Informational: the report's `notes` never make a warning or a limitation (lint --strict ignores them).
  result.notes = adaptiveNotes(song).map((f) => `O${f.order} r${f.row}: ${f.message}`);
  // What a SID song plays as if absent (playedEvent): one note per kind, at its first in the order
  // list (the lowest row, then channel, of the first order that has it).
  if (song.sid !== undefined) {
    const firstIn = new Map(); // pattern -> Map(kind -> { row, c, shown }), each kind's first
    const firstOf = (pattern) => {
      if (!firstIn.has(pattern)) {
        const found = new Map(), { channels } = song.patterns[pattern];
        const rows = [...new Set(channels.flatMap((ch) => Object.keys(ch ?? {}).map(Number)))].sort((a, b) => a - b);
        for (const row of rows) {
          const cells = Array.from({ length: nCh }, (_, c) => channels[c]?.[row] ?? {});
          sidRowDrops(song, cells).forEach((drop, c) => {
            for (const [kind, shown] of drop ? [[drop.fx && `fx:${drop.fx}`, cells[c].fx], [drop.vol && `vol:${drop.vol}`, cells[c].vol]] : [])
              if (kind && !found.has(kind)) found.set(kind, { row, c, shown });
          });
        }
        firstIn.set(pattern, found);
      }
      return firstIn.get(pattern);
    };
    const firsts = new Map(); // kind -> { order, row, c, shown }
    song.order.forEach((pattern, order) => { for (const [kind, at] of firstOf(pattern)) if (!firsts.has(kind)) firsts.set(kind, { order, ...at }); });
    for (const [kind, { order, row, c, shown }] of [...firsts].sort(([, a], [, b]) => a.order - b.order || a.row - b.row || a.c - b.c))
      result.notes.push(`O${order} r${row}: ch${c}: ${sidDropNote(song, kind, shown)}`);
  }

  if (song.samples.some(s => s.susloop)) limitations.add('Sustain-loop release tails are not simulated.');
  if (samples.some(s => s.sid)) limitations.add('SID notes end at a key off (release tails are not counted); filter and pulse are not simulated.');
  result.limitations = [...limitations];
  result.metrics = { seconds: +seconds.toFixed(3), rows: orderRows, orders: song.order.length,
    uniquePatterns: used.size, unusedPatterns: song.patterns.length - used.size,
    maxPitchedVoices: maxPitched, rowsPerBeat: 24 / (song.ticks ?? 6),
    rowsPerBar4_4: 96 / (song.ticks ?? 6),
    // (instrument mode: the most background voices at once, and the voices simulated tick by tick)
    ...(im ? { backgroundVoices: peakBackground, voiceTicks } : {}) };
  return result;
}
