/**
 * Ranged copies of single-cycle loops, so an exported lead is in tune and
 * free of Paula's images (the symptom: "the lead sounds off key").
 *
 * Two things put a MOD lead off key:
 * - ProTracker's periods are whole numbers. Against A-3, G-3 and G#3 are 5.4
 *   and 5.8 cents flat, E-3 4.8, D#3 3.8 and D-3 2.6 sharp (periodCents): a
 *   held note beats against an in-tune bass and chords.
 * - Paula's images. A sample's lower notes play at lower rates, Paula holds
 *   each byte (HRM 05 "Aliasing distortion"), and a loop's images fall
 *   between its harmonics as a shimmer (tools/mod-check.js imageDb).
 * So a single-cycle loop (mod-samples.js singleCycle) is given copies: its
 * note events are grouped so that no note sits more than SPAN semitones under
 * its copy's top, and the period errors of a copy's notes are within
 * TOL_CENTS of each other; planSample then retunes each copy so its notes' errors centre on
 * zero, and renderSample keeps only the harmonics whose images stay above
 * 16 kHz at its lowest note. json2mod narrows a sample's span while a copy
 * still images or that cap takes more than 1% of its energy (KEPT).
 *
 * A multi-cycle wave (a whole-sample loop longer than a single cycle whose
 * pitch mod-check reads: a pwm sweep, a detuned lead or pad, a choir; see
 * waveLoop) is retuned the same way, and copied by tuning alone: a copy of a
 * K-cycle loop costs K x rate / f bytes, so splitting one by range as a
 * single cycle is (8 semitones a copy, each top at A-3) would multiply its
 * chip RAM, and those copies get no harmonic cap. They keep their source's
 * rate (never upsampled) and may sit up to LOWER semitones under it.
 *
 * Which copy a cell plays depends on what its channel played before, so
 * noteUsage walks the song in play order with `selector` and records the copy
 * of every cell; convertCell writes that copy.
 */
import { noteNumber, noteUsage } from './mod-patterns.js';
import { PAL_CLOCK, PERIODS, TOP_NOTE, LOOP_TOL, MAX_BYTES, singleCycle, wholeLoop, periodCents, itRate } from './mod-samples.js';
import { imageDb, waveCycles, TUNE_CENTS } from './mod-check.js';

export const SPAN = 8;          // semitones a copy reaches under its top: C#3..A-3, every note at 17.6 kHz or more
export const TOL_CENTS = 3;     // spread of the period errors inside one copy (each note within 1.5 cents once centred)
export const MAX_TOL = 4.5;     // the widest spread json2mod allows to stay within 31 samples (each note within 2.25)
export const LOWER = SPAN;      // a copy's top may map this far under A-3 when that tunes its notes better
export const KEPT = 0.99;       // a copy keeps at least this share of its waveform's energy under the harmonic cap
export { LIMIT_DB } from './mod-check.js';

const isNote = (s) => typeof s === 'string' && s !== '==' && s !== '^^';
const modRate = (m) => PAL_CLOCK / PERIODS[m];
const mono = (s) => s.channels.length === 1 ? Array.from(s.channels[0])
  : s.channels[0].map((v, i) => (v + s.channels[1][i]) / 2);

/**
 * The cycles of a multi-cycle wave's pitch (mod-check waveCycles on the
 * source loop), or 0: a whole-sample loop longer than a single cycle that
 * mod-check will judge for tuning, so json2mod must retune it.
 */
const waves = new WeakMap();
export function waveLoop(s) {
  if (!wholeLoop(s) || singleCycle(s)) return 0;
  const key = s.channels[0];
  if (!waves.has(key)) waves.set(key, waveCycles(mono(s)));
  return waves.get(key);
}

/**
 * The highest MOD note a multi-cycle wave's copy may put IT note `top` on:
 * its source's rate or under (planSample), within MAX_BYTES.
 */
export const waveTop = (s) => (top) => {
  const n = s.channels[0].length;
  let m = TOP_NOTE;
  while (m > 0 && (modRate(m) > itRate(s, top) * 1.000001 || n * modRate(m) / itRate(s, top) + 4 > MAX_BYTES)) m--;
  return m;
};

/**
 * Group note events into copies: [{ top, notes, t }], each copy's top mapped
 * to MOD note base(top) - t. `units` are the events' note sets (noteUsage
 * events: a note, its arpeggio tones and the notes it glides to), each of
 * which plays on one copy; copies may share notes. A unit wider than `span`
 * can't be split, so its top is chosen for the tuning alone; when `span`
 * was narrowed under SPAN, such a unit keeps its bottom within SPAN if its
 * notes tune there within `near` cents of each other. `base(top)` is the
 * highest MOD note a copy whose top is IT note `top` may sit at (A-3 for a
 * single cycle; mod-copies waveTop for a multi-cycle wave), and each copy's
 * top maps to base(top) - t. Returns the groups and, per unit, its group's
 * index.
 */
export function groupNotes(units, span = SPAN, tol = TOL_CENTS, near = MAX_TOL, base = () => TOP_NOTE) {
  units = units.map((u) => [...new Set(u)].sort((a, b) => b - a));
  const spread = (top, ns, t) => {
    const B = base(top), errs = ns.map((x) => periodCents(B - t - (top - x), B - t));
    return Math.max(...errs) - Math.min(...errs);
  };
  // the offset t under base(top) with the smallest error spread, the highest rate that is good enough
  const best = (top, ns, alone = false) => {
    const width = top - Math.min(...ns), fits = width <= span;
    const search = (limit) => {
      let pick = null;
      for (let t = 0; t <= Math.min(LOWER, base(top) - width); t++) {
        if (width + t > limit) break;
        const sp = spread(top, ns, t);
        if (!pick || sp < pick.sp - 1e-9) pick = { t, sp };
        if (sp <= tol) break;
      }
      return pick;
    };
    if (fits || !alone) return search(span);
    // a unit wider than a narrowed span (its images, or its cap, are why the
    // span was narrowed) keeps its bottom within SPAN under A-3 when its
    // notes can be tuned there within `near`; else it is placed for its
    // tuning alone
    const within = width <= SPAN ? search(SPAN) : null;
    return within && within.sp <= near ? within : search(Infinity);
  };
  const order = units.map((_, i) => i).sort((a, b) => units[b][0] - units[a][0] || units[b].length - units[a].length);
  const groups = [], of = [];
  for (const i of order) {
    const u = units[i];
    let fit = null;
    for (const [k, g] of groups.entries()) {
      if (u.every((n) => g.notes.includes(n))) { fit = { k, b: { t: g.t } }; break; }
      const top = Math.max(g.top, u[0]), b = best(top, [...new Set([...g.notes, ...u])]);
      if (b && b.sp <= tol && top === g.top) { fit = { k, b }; break; }
    }
    if (fit) {
      const g = groups[fit.k];
      g.notes = [...new Set([...g.notes, ...u])];
      g.t = fit.b.t;
      of[i] = fit.k;
      continue;
    }
    const b = best(u[0], u, true) ?? { t: 0 };
    of[i] = groups.push({ top: u[0], notes: [...u], t: b.t }) - 1;
  }
  return { groups, of };
}

/**
 * Group a multi-cycle wave's note events into copies by tuning alone:
 * [{ top, notes, t }] as groupNotes, each copy's top mapped to MOD note
 * base(top) - t. Every copy sits at the same offset, so a note's period error
 * is the same in each and a copy only moves its notes' errors together (its
 * retune): the copies cover the events' error ranges with windows `tol` wide
 * (or as wide as the widest event a window starts with). The offset is the
 * highest rate (at most LOWER semitones under the source's) whose windows
 * leave the least spread over `tol`: an event whose notes ProTracker's
 * periods put further apart than that (a wide chord) can't be split. A copy
 * placed lower plays every note at a lower rate, which images more.
 * `whole`: one copy, at the source's rate (only retuned).
 */
export function groupWave(units, tol = TOL_CENTS, base = () => TOP_NOTE, whole = false) {
  units = units.map((u) => [...new Set(u)].sort((a, b) => b - a));
  // MOD note = IT note - off - t; a range wider than the source rate allows plays its top higher
  const lo = Math.min(...units.flat()), off = Math.min(lo, Math.max(...units.map((u) => u[0] - base(u[0]))));
  const err = (x, t) => periodCents(x - off - t, TOP_NOTE), hi = Math.max(...units.flat());
  // wider than a MOD sample: planSample refuses it
  if (hi - lo > TOP_NOTE) return { groups: [{ top: hi, notes: [...new Set(units.flat())], t: 0 }], of: units.map(() => 0) };
  let pick = null;
  for (let t = 0; t <= (whole ? 0 : Math.max(0, Math.min(LOWER, lo - off))); t++) {
    const range = units.map((u) => { const e = u.map((x) => err(x, t)); return [Math.min(...e), Math.max(...e)]; });
    let groups;
    if (whole) groups = [units.map((_, i) => i)];
    else {
      groups = [];
      const left = new Set(units.keys());
      while (left.size) {
        // a window from the lowest error left, as wide as tol or the widest event starting there
        const from = Math.min(...[...left].map((i) => range[i][0]));
        const w = Math.max(tol, ...[...left].filter((i) => range[i][0] === from).map((i) => range[i][1] - from));
        const g = [...left].filter((i) => range[i][1] <= from + w + 1e-9);
        g.forEach((i) => left.delete(i));
        groups.push(g);
      }
    }
    const over = groups.reduce((sum, g) =>
      sum + Math.max(0, Math.max(...g.map((i) => range[i][1])) - Math.min(...g.map((i) => range[i][0])) - tol), 0);
    if (!pick || over < pick.over - 0.05) pick = { over, t, groups };
  }
  const of = [], groups = pick.groups.map((g, k) => {
    g.forEach((i) => { of[i] = k; });
    const notes = [...new Set(g.flatMap((i) => units[i]))], top = Math.max(...notes);
    return { top, notes, t: base(top) - (top - off - pick.t) };   // may be negative: over its source's rate
  });
  return { groups, of };
}

/**
 * The sample a cell plays, given its channel's state { inst: the sample
 * (copy) it holds, note: its IT note } and its cell key:
 * - a note event's cell plays its event's copy (`eventCopy`);
 * - a glide (Gxx), or an instrument with no note (a retrigger, a volume
 *   reset), keeps the copy the channel holds when it is the same
 *   instrument's, so a glide has somewhere to glide from;
 * - otherwise (a row that never plays) the first copy holding the note.
 */
export function selector(eventCopy, noteCopy, origin) {
  return {
    origin,
    select(st, e, key) {
      const orig = e.instrument ?? origin[st.inst];
      if (!noteCopy.has(orig)) return orig;
      if (eventCopy.has(key) && origin[eventCopy.get(key)] === orig) return eventCopy.get(key);
      const note = isNote(e.note) ? noteNumber(e.note) : null;
      if ((note == null || e.fx?.[0] === 'G') && st.inst != null && origin[st.inst] === orig) return st.inst;
      return noteCopy.get(orig).get(note ?? st.note) ?? orig;
    },
  };
}

/**
 * Give each single-cycle loop playing more than one note its copies (`spans`:
 * another span for a sample, by index; `tol`: the spread allowed inside a
 * copy; `usage`: noteUsage(song)), and with `waves` (json2mod modWaves) each
 * multi-cycle wave (waveLoop) its copies by tuning, or one retuned copy if it
 * is in `whole`. Copy 0 keeps the sample's index, the others are appended;
 * a wave's copies are tagged `modWave` (its cycles), for planSample. Returns { song, splits: [{ sample,
 * copies: [{ index, notes }] }], sel } (sel null when nothing is split);
 * json2mod keeps the total within 31 samples. `loopTol` is the song's loop
 * tolerance (json2mod modLoopTol): a loop rendered within it adds up to
 * 1200 log2(1 + loopTol) cents to every note, so a placement groupNotes
 * keeps within SPAN must leave that much of mod-check's TUNE_CENTS (a loop
 * cut short by modLoopMax may add more: mod-check judges it).
 */
export function splitLoops(song, spans = new Map(), tol = TOL_CENTS, usage = noteUsage(song), loopTol = LOOP_TOL, whole = new Set(), waves = false) {
  const near = Math.min(MAX_TOL, 2 * (TUNE_CENTS - 1200 * Math.log2(1 + loopTol)));
  const { notes, events } = usage, samples = [...song.samples], splits = [];
  const origin = song.samples.map((_, i) => i), eventCopy = new Map(), noteCopy = new Map();
  song.samples.forEach((s, i) => {
    const K = waves ? waveLoop(s) : 0;
    if (K) samples[i] = { ...s, modWave: K };
    if (!(singleCycle(s) || K) || notes[i].size < 2) return;
    const evs = [...events].filter(([, ev]) => ev.inst === i);
    const ids = new Map(), units = [];
    for (const [, ev] of evs) {
      const k = [...ev.notes].sort((a, b) => a - b).join();
      if (!ids.has(k)) ids.set(k, units.push([...ev.notes]) - 1);
    }
    if (!units.length) return;
    const base = K ? waveTop(s) : () => TOP_NOTE;
    const { groups, of } = K ? groupWave(units, tol, base, whole.has(i)) : groupNotes(units, spans.get(i) ?? SPAN, tol, near);
    const top = (g) => base(g.top) - g.t;
    samples[i] = { ...samples[i], topNote: top(groups[0]) };
    if (groups.length < 2) return;
    const index = groups.map((g, k) => k ? samples.push({ ...samples[i], name: `${s.name} ${k + 1}`, topNote: top(g) }) - 1 : i);
    for (const x of index) origin[x] = i;
    for (const [key, ev] of evs) eventCopy.set(key, index[of[ids.get([...ev.notes].sort((a, b) => a - b).join())]]);
    const first = new Map();
    groups.forEach((g, k) => g.notes.forEach((n) => { if (!first.has(n)) first.set(n, index[k]); }));
    noteCopy.set(i, first);
    splits.push({ sample: i, copies: groups.map((g, k) => ({ index: index[k], notes: [...g.notes].sort((a, b) => a - b) })) });
  });
  return { song: { ...song, samples }, splits, sel: splits.length ? selector(eventCopy, noteCopy, origin) : null };
}

/** The worst image (dB, MOD note) of a rendered resynthesized loop over the IT notes it plays, or null. */
export function worstImage(s, notes) {
  if (!s.used || !s.loopLength || !s.plan.cycles || s.loopStart) return null;
  const y = Array.from(s.data.subarray(0, s.loopLength), (v) => v / 128);
  let worst = null;
  for (const n of notes) {
    const db = imageDb(y, s.plan.cycles, PAL_CLOCK / PERIODS[n - s.plan.off]);
    if (!worst || db > worst.db) worst = { db, note: n };
  }
  return worst;
}
