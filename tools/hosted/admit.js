// Admission of an untrusted song before anything is synthesized or rendered. Every check reads
// the JSON and asset metadata only: sizes, structure, a work bound, then the source-level
// analysis (bounded by that work bound) for the duration. Limits are written as !(value <= limit)
// so NaN refuses. The container caps real process memory (milestone 2); the estimate here keeps
// admitted work under it.
import { validateSong } from '../validate-song.js';
import { describeAllocation, describeSynth, describeSynthWork } from '../synth.js';
import { analyzeSongCore } from '../analysis-core.js';
import { isNoteName } from '../validate-sid.js';
import { noteNumber, DRIVER_NOTE_OFFSET } from '../sid-data.js';
import { POLICY } from './policy.js';

const MIDDLE_C = 261.6256;
/** Per-song bound on synthetic work (inner-loop ops) and per-sample working buffer size. */
export const MAX_SYNTH_WORK_OPS = 1_000_000_000;
export const MAX_SYNTH_WORKING_BYTES16 = 16_777_216;
const MAX_ERRORS = 200;

const object = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const over = (value, limit) => !(value <= limit);
const validAsset = (a) => object(a) && Number.isInteger(a.frames) && a.frames > 0 &&
  (a.channels === 1 || a.channels === 2) && Number.isInteger(a.samplerate) && a.samplerate > 0;

/**
 * Judge a song against the hosted policy. assets maps asset ids to AssetEntry metadata
 * (tools/hosted/assets.js); rate is the render rate the memory estimate assumes.
 * Returns { ok, errors, allocation: { bytes16 }, seconds, report, policyVersion }; report is the
 * analysis report (warnings, limitations, metrics) once the song gets that far, else null.
 */
export function admitSong(song, { assets = {}, policy = POLICY, rate = 48000 } = {}) {
  const errors = [];
  let bytes16 = 0, seconds = null, report = null;
  const done = () => {
    // A hostile song (thousands of bad wavetable steps) gets a short report, as validateSong's
    // is: the first MAX_ERRORS, then one line for the rest. validateSong's own 200 + 1 pass as they are.
    if (errors.length > MAX_ERRORS + 1) errors.splice(MAX_ERRORS, Infinity, `${errors.length - MAX_ERRORS} more errors not listed`);
    return { ok: errors.length === 0, errors, allocation: { bytes16 }, seconds, report, policyVersion: policy.version };
  };

  let json;
  try { json = JSON.stringify(song) ?? ''; } catch (e) { errors.push(`song is not JSON: ${e.message}`); return done(); }
  const size = new TextEncoder().encode(json).length;
  if (over(size, policy.maxJsonBytes)) { errors.push(`song JSON is ${size} bytes (limit ${policy.maxJsonBytes})`); return done(); }

  // A SID song plays sid instruments only; an IT song plays synth specs and stored assets.
  const sid = object(song) && song.sid !== undefined;
  for (const e of validateSong(song, { sid })) errors.push(e);
  // validateSong reports a sample list over its limit and looks no further; so does this.
  if (object(song) && Array.isArray(song.samples) && song.samples.length <= 255) song.samples.forEach((s, i) => {
    const at = `samples[${i}]`;
    if (!object(s)) return;
    if (sid) { if (s.sid === undefined) errors.push(`${at}: SID songs use sid instruments`); }
    else if (s.file !== undefined || s.channels !== undefined || s.buffer !== undefined)
      errors.push(`${at}: hosted songs use synth or asset samples`);
    else if (typeof s.asset === 'string') {
      if (!Object.hasOwn(assets, s.asset)) errors.push(`${at}: unknown asset ${JSON.stringify(s.asset)}`);
      else if (!validAsset(assets[s.asset])) errors.push(`${at}: asset ${JSON.stringify(s.asset)} has invalid metadata`);
    }
  });
  if (errors.length) return done();

  const width = song.patterns.reduce((w, p) => Math.max(w, p.channels.length), 0);
  const maxChannels = sid ? Math.min(3, policy.maxChannels) : policy.maxChannels;
  if (over(song.patterns.length, policy.maxPatterns)) errors.push(`patterns: ${song.patterns.length} patterns (limit ${policy.maxPatterns})`);
  if (over(width, maxChannels)) errors.push(`channels: ${width} channels (limit ${maxChannels})`);
  song.patterns.forEach((p, i) => { if (over(p.rows, policy.maxRows)) errors.push(`patterns[${i}]: ${p.rows} rows (limit ${policy.maxRows})`); });
  if (over(song.samples.length, policy.maxSamples)) errors.push(`samples: ${song.samples.length} samples (limit ${policy.maxSamples})`);
  if (sid) {
    if (song.order.length > 255) errors.push(`order: ${song.order.length} entries (SID driver limit 255)`);
    let wtLen = 0;
    const transpose = song.samples.map((s) => s.sid?.transpose ?? 0);
    song.samples.forEach((s, i) => {
      wtLen += (s.sid?.wave?.length ?? 0) + 1;
      (s.sid?.wave ?? []).forEach((step, wi) => {
        const note = Array.isArray(step) ? step[1] : undefined;
        if (isNoteName(note)) {
          const n = noteNumber(note) - DRIVER_NOTE_OFFSET;
          if (n < 0 || n > 95) errors.push(`samples[${i}].sid.wave[${wi}]: wavetable note ${note} is outside C-1..B-8`);
        }
      });
    });
    if (wtLen > 255) errors.push(`sid: wavetable has ${wtLen} steps (SID driver limit 255)`);
    (song.sid.sfx ?? []).forEach((e, i) => {
      const n = noteNumber(e.note) - DRIVER_NOTE_OFFSET + (transpose[e.instrument] ?? 0);
      if (n < 0 || n > 95) errors.push(`sid.sfx[${i}]: note ${e.note} is outside C-1..B-8`);
    });
  }
  // IT instrument envelopes (validateSong checked their shape and IT's own limits).
  song.samples.forEach((s, i) => {
    for (const kind of ['volenv', 'panenv', 'pitchenv']) {
      const points = s.instrument?.[kind]?.points;
      if (!points) continue;
      const at = `samples[${i}].instrument.${kind}`;
      if (over(points.length, policy.maxEnvelopePoints)) errors.push(`${at}: ${points.length} points (limit ${policy.maxEnvelopePoints})`);
      if (over(points.at(-1)[0], policy.maxEnvelopeTicks)) errors.push(`${at}: ends at tick ${points.at(-1)[0]} (limit ${policy.maxEnvelopeTicks})`);
    }
  });
  if (errors.length) return done();

  // Work bound before any simulation: the analysis runs at most rows x the largest speed ticks
  // twice, and 97 rows more (each row once, and that again where it checks loop seams), each over
  // every channel (and every pair of sounding channels).
  const timelineRows = song.order.reduce((n, i) => n + song.patterns[i].rows, 0);
  // sid.speed: every row is that many frames, one analysis tick each, and A changes nothing.
  let maxSpeed = song.sid?.speed ?? song.ticks ?? 6;
  if (!song.sid?.speed) for (const p of song.patterns) for (const ch of p.channels) for (const ev of Object.values(ch))
    if (ev.fx?.[0] === 'A') maxSpeed = Math.max(maxSpeed, parseInt(ev.fx.slice(1), 16) || 0);
  if (over(timelineRows, policy.maxTimelineRows))
    errors.push(`song is too long to analyze: the order list plays ${timelineRows} rows (limit ${policy.maxTimelineRows})`);
  else if (over(timelineRows * maxSpeed, policy.maxAnalysisTicks))
    errors.push(`song is too long to analyze: ${timelineRows} rows at speed up to ${maxSpeed} make ${timelineRows * maxSpeed} ticks (limit ${policy.maxAnalysisTicks})`);
  else if (over(timelineRows * maxSpeed * width, policy.maxAnalysisWork))
    errors.push(`song is too long to analyze: ${timelineRows * maxSpeed} ticks on ${width} channels make ${timelineRows * maxSpeed * width} channel ticks (limit ${policy.maxAnalysisWork})`);
  if (errors.length) return done();

  // Sample data as 16-bit PCM, from specs and metadata: nothing is synthesized or decoded.
  let synthWorkOps = 0;
  song.samples.forEach((s, i) => {
    let b = 0, frames = null, baseC5 = null;
    if (s.synth !== undefined) {
      try {
        const alloc = describeAllocation(s.synth);
        const work = describeSynthWork(s.synth);
        const info = describeSynth(s.synth);
        frames = alloc.frames;
        b = alloc.bytes16;
        baseC5 = info.c5speed || info.samplerate;
        if (!(Number.isFinite(b) && b >= 0)) {
          errors.push(`samples[${i}]: sample data size is not a finite number of bytes`);
          return;
        }
        if (!(frames >= 1)) { errors.push(`samples[${i}]: synth produces 0 frames`); return; }
        if (over(work.workingBytes16, MAX_SYNTH_WORKING_BYTES16)) {
          errors.push(`samples[${i}]: synth working buffer is ${work.workingBytes16} bytes as 16-bit PCM (limit ${MAX_SYNTH_WORKING_BYTES16})`);
          return;
        }
        synthWorkOps += work.ops;
      } catch (e) { errors.push(`samples[${i}]: ${e.message}`); return; }
    } else if (s.asset !== undefined) {
      const a = assets[s.asset];
      frames = a.frames;
      b = a.frames * a.channels * 2;
      baseC5 = s.loop === 'cycle' ? Math.round(a.frames * MIDDLE_C) : a.samplerate;
    }
    if (frames !== null) {
      for (const k of ['loop', 'susloop']) {
        const l = s[k];
        if (l !== undefined && l !== 'cycle') {
          const start = l.start ?? 0, end = l.end ?? frames;
          if (!(start >= 0 && end <= frames && start < end)) errors.push(`samples[${i}]: ${k} ${start}..${end} lies outside sample (${frames} frames)`);
        }
      }
      let c5 = s.c5speed !== undefined ? s.c5speed : baseC5;
      if (c5 !== null && s.detune) c5 = Math.round(c5 * Math.pow(2, s.detune / 1200));
      if (c5 !== null && !(Number.isInteger(c5) && c5 >= 1 && c5 <= 9999999)) {
        errors.push(`samples[${i}]: derived c5speed ${c5} must be 1..9999999`);
      }
    }
    if (!(Number.isFinite(b) && b >= 0)) errors.push(`samples[${i}]: sample data size is not a finite number of bytes`);
    else bytes16 += b;
  });
  if (!errors.length && over(bytes16, policy.maxSampleBytes16))
    errors.push(`sample data is ${bytes16} bytes as 16-bit PCM (limit ${policy.maxSampleBytes16})`);
  if (!errors.length && over(synthWorkOps, MAX_SYNTH_WORK_OPS))
    errors.push(`synth work is ${Math.round(synthWorkOps)} ops (limit ${MAX_SYNTH_WORK_OPS})`);
  if (errors.length) return done();

  // An asset is a one-shot of its own length unless its def loops.
  const sampleMeta = (s) => {
    if (s.asset === undefined) return null;
    const { frames, samplerate } = assets[s.asset];
    return { frames, samplerate };
  };
  report = analyzeSongCore(song, { sampleMeta, maxTicks: policy.maxAnalysisTicks,
    maxSeconds: policy.maxAudioSeconds, maxWarnings: policy.maxAnalysisWarnings });
  if (report.errors.length) { for (const e of report.errors) errors.push(e); return done(); }
  if (song.samples.some((s) => s.instrument))
    report.limitations.push('IT instrument envelopes, fadeout and new note actions are not simulated: levels and note lengths are the samples\'.');
  seconds = report.metrics.seconds;
  if (over(seconds, policy.maxAudioSeconds)) errors.push(`song plays ${seconds} seconds (limit ${policy.maxAudioSeconds})`);
  const memory = bytes16 * 2 + (policy.maxAudioSeconds + 2) * rate * 8;
  if (over(memory, policy.maxMemoryBytes)) errors.push(`estimated memory ${memory} bytes is over the limit (${policy.maxMemoryBytes})`);
  return done();
}
