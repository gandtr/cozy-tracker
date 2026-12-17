// IT instrument voices for the source-level analysis (tools/analysis-core.js): the volume envelope,
// the fadeout, note off and the new note and duplicate actions, tick by tick, as libopenmpt plays an
// IT module in instrument mode. Only what decides whether a voice sounds: pan envelopes are ignored,
// pitch and filter envelopes are reported as not simulated. docs/lint-instruments.md has the rules
// and the measurements behind them. Browser-safe, no imports.

/** At most this many background voices are simulated at once (IT keeps up to 256 voices in all). */
export const MAX_BACKGROUND_VOICES = 64;

const FADE_FULL = 1024; // a fadeout of f takes f / 1024 of the level a tick

const max = (list) => list.reduce((m, v) => (v > m ? v : m), -Infinity);

/**
 * What the analysis needs of a sample's IT instrument settings (`def` = samples[i].instrument, or
 * undefined for the default instrument every other sample gets in instrument mode).
 */
export function describeInstrument(def = {}) {
  const env = def.volenv;
  let volenv = null;
  if (env) {
    const points = env.points, last = points.at(-1);
    const region = (r) => r && { start: points[r[0]][0], end: points[r[1]][0], peak: max(points.slice(r[0], r[1] + 1).map((p) => p[1])) };
    volenv = { points, last: last[0], lastValue: last[1], sustain: region(env.sustain), loop: region(env.loop) };
  }
  const pitch = def.pitchenv;
  return {
    custom: def !== undefined && Object.keys(def).length > 0,
    volenv, fadeout: def.fadeout ?? 0, nna: def.nna ?? 'cut', dct: def.dct ?? 'off', dca: def.dca ?? 'cut',
    // a pitch envelope that moves the note (all zero moves nothing), and a filter envelope
    pitchMoves: Boolean(pitch && !pitch.filter && pitch.points.some((p) => p[1] !== 0)),
    filter: Boolean(pitch?.filter),
  };
}

/** The volume envelope's value (0..64) at tick `pos`, linear between points. */
export function envelopeValue(env, pos) {
  const p = env.points;
  if (pos >= env.last) return env.lastValue;
  let i = 1;
  while (p[i][0] <= pos) i++;
  const [t0, v0] = p[i - 1], [t1, v1] = p[i];
  return v0 + ((v1 - v0) * (pos - t0)) / (t1 - t0);
}

/** A new voice's instrument state: envelope at its start, no note off, no fade. */
export const startState = (info) => ({ info, pos: 0, keyOff: false, fading: false, fade: FADE_FULL, atEnd: false, level: 1 });

/** A voice's instrument state, to carry onto the voice that replaces it (a portamento). */
export const instrumentOf = (v) => ({ info: v.info, pos: v.pos, keyOff: v.keyOff, fading: v.fading, fade: v.fade, atEnd: v.atEnd, level: v.level });

/**
 * A note off (==, NNA off, DCA off): the sustain ends; the fade starts at once without a volume
 * envelope, or with a looping one when the fadeout is not 0 (libopenmpt KeyOff).
 */
export function keyOff(v) {
  if (v.keyOff) return;
  v.keyOff = true;
  const env = v.info.volenv;
  if (!env || (env.loop && v.info.fadeout)) v.fading = true;
}

/**
 * The start of a tick: the fade takes its step (from the tick of the note off itself), then the
 * level is the envelope's value at the voice's position times the fade. Returns false when the
 * fade has reached 0: the voice is gone.
 */
export function tickStart(v) {
  if (v.fading && v.info.fadeout) {
    v.fade -= v.info.fadeout;
    if (v.fade <= 0) { v.fade = 0; v.level = 0; return false; }
  }
  v.level = (v.info.volenv ? envelopeValue(v.info.volenv, v.pos) / 64 : 1) * (v.fade / FADE_FULL);
  return true;
}

/**
 * The end of a tick: the envelope moves on one tick, round its sustain range while the note is
 * held, else round its loop; at its last point it stays, and a tick after reaching it the
 * envelope has ended: a last value of 0 ends the voice (returns false), any other value starts
 * the fade.
 */
export function tickEnd(v) {
  const env = v.info.volenv;
  if (!env) return true;
  const range = env.sustain && !v.keyOff ? env.sustain : env.loop;
  if (range) {
    v.pos = v.pos + 1 > range.end ? range.start : v.pos + 1;
    return true;
  }
  if (v.pos < env.last) { v.pos++; return true; }
  if (!v.atEnd) { v.atEnd = true; return true; }
  if (env.lastValue === 0) { v.level = 0; return false; }
  v.fading = true;
  return true;
}

/**
 * Whether a live voice of a looped sample sounds for ever if nothing more is written: its fade
 * does not run, and its envelope holds a sustain (the note is not released) or loops, or ends
 * above 0, at a level above 0. A one-shot sample ends by itself.
 */
export function ringsOn(v, looped) {
  if (!looped) return false;
  const { volenv: env, fadeout } = v.info;
  if (v.fading && fadeout) return false;
  if (!env) return true;
  if (env.sustain && !v.keyOff) return env.sustain.peak > 0;
  if (env.loop) return env.loop.peak > 0;
  return env.lastValue > 0 && !fadeout;
}

/**
 * How many more ticks a live voice of a looped sample sounds if nothing more is written: Infinity
 * when it rings on (ringsOn), else until its fade or its envelope ends it (0 for one-shot samples,
 * which the lint does not follow past the end).
 */
export function tailTicks(v, looped) {
  if (ringsOn(v, looped)) return Infinity;
  if (!looped) return 0;
  const { volenv: env, fadeout } = v.info;
  let t = v.fading && fadeout ? Math.ceil(v.fade / fadeout) : Infinity;
  if (env && !(env.sustain && !v.keyOff) && !env.loop) {
    const toLast = Math.max(0, env.last - v.pos);
    t = Math.min(t, env.lastValue === 0 ? toLast : toLast + 2 + Math.ceil(FADE_FULL / fadeout));
  }
  return t === Infinity ? 0 : t; // (a held range that is silent)
}

/** Why a released note keeps sounding (for the keyoff warning). */
export function whyRingsOn(info) {
  const env = info.volenv;
  if (!env) return 'it has no volume envelope and fadeout 0';
  if (env.loop) return 'its volume envelope loops and fadeout is 0';
  return 'its volume envelope ends above 0 and fadeout is 0';
}

/**
 * Whether the duplicate check of `v`'s instrument (`v.info.dct`) matches a new note `note`
 * (semitone) of sample `sample`: every check needs the same instrument, and with one instrument
 * per sample `sample` and `instrument` are the same check; `note` also needs the same note.
 */
export function duplicates(v, sample, note) {
  const dct = v.info.dct;
  if (dct === 'off' || v.sample !== sample) return false;
  return dct !== 'note' || v.note === note;
}

/**
 * Apply a duplicate or new note action `action` (cut, off, fade, continue) to `v`.
 * Returns false when the voice is gone (cut).
 */
export function applyAction(v, action) {
  if (action === 'cut') return false;
  if (action === 'off') keyOff(v);
  else if (action === 'fade') v.fading = true;
  return true;
}

/**
 * A 64-bit digest of `text` (two 32-bit FNV-1a hashes), as 16 hex digits: the analysis keeps the
 * background voices of every row it may compare in this form, not as text, so up to
 * MAX_BACKGROUND_VOICES more voices do not multiply what it holds per row.
 */
export function digest(text) {
  let a = 0x811c9dc5, b = 0x01000193 ^ 0x5bd1e995;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    a = Math.imul(a ^ c, 0x01000193);
    b = Math.imul(b ^ c, 0x5bd1e995) ^ (b >>> 15);
  }
  return (a >>> 0).toString(16).padStart(8, '0') + (b >>> 0).toString(16).padStart(8, '0');
}

/** The instrument part of a voice's state, for the analysis's state comparisons. */
export const instrumentKey = (v) => `${v.pos},${v.keyOff ? 1 : 0},${v.fading ? 1 : 0},${v.fade},${v.atEnd ? 1 : 0}`;
