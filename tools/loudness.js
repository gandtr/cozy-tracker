#!/usr/bin/env node
/**
 * loudness — programme loudness and true peak after ITU-R BS.1770-5 and EBU R 128, and a table
 * that compares a set of cues.
 *
 *   node tools/loudness.js a.it b.it c.wav ... [--target <LUFS>] [--tolerance <LU>] [--json] [--rate <Hz>]
 *
 * As a module (portable: the measurement uses no Node API and allocates nothing per sample):
 *
 *   import { measureLoudness, LoudnessMeter } from './loudness.js';
 *   measureLoudness([left, right], 48000)
 *   // → { integrated, momentaryMax, shortTermMax, range, truePeak, samplePeak, seconds,
 *   //     gatedBlocks, blocks, status }
 *
 * What it follows (see docs/loudness.md):
 * - K-weighting, BS.1770-5 Annex 1, Tables 1 and 2. The 48 kHz biquads are taken apart into the
 *   analogue-style parameters they were made from (corner frequency, Q, shelf gains) and put back
 *   together for the actual sample rate, so 48 kHz gets the published coefficients exactly and
 *   other rates the same response.
 * - Channel weights, Table 3: 1.0 for left and right; a mono input is one channel of weight 1.0.
 * - Gating, eqs. (3) to (7): 400 ms blocks every 100 ms, the absolute gate at −70 LUFS and the
 *   relative gate 10 LU below the absolute-gated level. Incomplete blocks at the end are dropped.
 * - Momentary (400 ms) and short-term (3 s) loudness, EBU Tech 3341 §2.2: sliding rectangular
 *   windows, ungated. Their maxima are taken over every sample position at which a whole window
 *   fits in the input.
 * - Loudness range, EBU Tech 3342 §3.1 and its reference implementation: short-term loudness every
 *   100 ms, gated at −70 LUFS and at −20 LU relative, the 95th minus the 10th percentile.
 * - True peak, BS.1770-5 Annex 2: 4× oversampling with the Annex's 48-tap polyphase FIR, in
 *   floating point (so without its 12.04 dB headroom step). The result is never below the sample
 *   peak, since the waveform passes through its samples.
 *
 * It reports; it never changes a song or a level.
 */

// ---- K-weighting -------------------------------------------------------------------------

// BS.1770-5 Annex 1, Table 1 (stage 1, the head's high shelf) and Table 2 (stage 2, the RLB
// high-pass), both for 48 kHz: b0 b1 b2 and a1 a2 (a0 = 1).
export const STAGE1_48K = { b: [1.53512485958697, -2.69169618940638, 1.19839281085285], a: [-1.69065929318241, 0.73248077421585] };
export const STAGE2_48K = { b: [1.0, -2.0, 1.0], a: [-1.99004745483398, 0.99007225036621] };

/**
 * The bilinear-transform parameters a biquad at `rate` was made from: with K = tan(π f0 / rate)
 * and a0 = 1 + K/Q + K²,
 *   b0 = (vh + vb·K/Q + vl·K²)/a0, b1 = 2(vl·K² − vh)/a0, b2 = (vh − vb·K/Q + vl·K²)/a0,
 *   a1 = 2(K² − 1)/a0,            a2 = (1 − K/Q + K²)/a0.
 * vl is the gain at DC, vh the gain at the top of the band, vb the band term. Solving those five
 * equations: 1 + a1 + a2 = 4K²/a0 and 1 − a1 + a2 = 4/a0 give K and a0; 1 − a2 = 2(K/Q)/a0 gives Q;
 * b0 + b1 + b2, b0 − b1 + b2 and b0 − b2 give vl, vh and vb.
 */
function biquadParameters({ b: [b0, b1, b2], a: [a1, a2] }, rate) {
  const a0 = 4 / (1 - a1 + a2);
  const K = Math.sqrt((1 + a1 + a2) / (1 - a1 + a2));
  const KQ = ((1 - a2) * a0) / 2; // K/Q
  return {
    f0: (rate * Math.atan(K)) / Math.PI, Q: K / KQ,
    vl: ((b0 + b1 + b2) * a0) / (4 * K * K), vh: ((b0 - b1 + b2) * a0) / 4, vb: ((b0 - b2) * a0) / (2 * KQ),
  };
}

function biquadAt({ f0, Q, vl, vh, vb }, rate) {
  const K = Math.tan((Math.PI * f0) / rate), KQ = K / Q, K2 = K * K, a0 = 1 + KQ + K2;
  return {
    b: [(vh + vb * KQ + vl * K2) / a0, (2 * (vl * K2 - vh)) / a0, (vh - vb * KQ + vl * K2) / a0],
    a: [(2 * (K2 - 1)) / a0, (1 - KQ + K2) / a0],
  };
}

const STAGE1 = biquadParameters(STAGE1_48K, 48000);
const STAGE2 = biquadParameters(STAGE2_48K, 48000);

/** The two K-weighting biquads for a sample rate: [stage 1, stage 2], each { b: [b0, b1, b2], a: [a1, a2] }. */
export function kWeighting(rate) {
  checkRate(rate);
  return [biquadAt(STAGE1, rate), biquadAt(STAGE2, rate)];
}

// ---- True peak ---------------------------------------------------------------------------

// BS.1770-5 Annex 2: the order-48, 4-phase FIR interpolator, one row of 12 taps per phase.
const PHASE0 = [0.0017089843750, 0.0109863281250, -0.0196533203125, 0.0332031250000, -0.0594482421875, 0.1373291015625,
  0.9721679687500, -0.1022949218750, 0.0476074218750, -0.0266113281250, 0.0148925781250, -0.0083007812500];
const PHASE1 = [-0.0291748046875, 0.0292968750000, -0.0517578125000, 0.0891113281250, -0.1665039062500, 0.4650878906250,
  0.7797851562500, -0.2003173828125, 0.1015625000000, -0.0582275390625, 0.0330810546875, -0.0189208984375];
// Phases 2 and 3 are phases 1 and 0 reversed (the table's columns are).
export const TRUE_PEAK_PHASES = [PHASE0, PHASE1, [...PHASE1].reverse(), [...PHASE0].reverse()];
const TAPS = 12;
const INV_GAIN = 1 / Math.max(...TRUE_PEAK_PHASES.map((p) => p.reduce((s, t) => s + Math.abs(t), 0)));

// ---- The meter ---------------------------------------------------------------------------

const ABSOLUTE_GATE = -70; // LUFS, BS.1770-5 eq. (6)
const RELATIVE_GATE = -10; // LU, BS.1770-5 eq. (6)
const LRA_RELATIVE_GATE = -20; // LU, Tech 3342 §3.1
const LRA_LOW = 10, LRA_HIGH = 95; // percentiles, Tech 3342 §3.1
const OFFSET = -0.691; // BS.1770-5 eq. (2)
const CHUNK = 4096;

const lufs = (power) => (power > 0 ? OFFSET + 10 * Math.log10(power) : -Infinity);
const powerAt = (loudness) => 10 ** ((loudness - OFFSET) / 10);
const db = (amplitude) => (amplitude > 0 ? 20 * Math.log10(amplitude) : -Infinity);

function checkRate(rate) {
  if (!(Number.isInteger(rate) && rate >= 8000 && rate <= 384000))
    throw new RangeError(`the sample rate must be an integer from 8000 to 384000 Hz, not ${rate}`);
}

// A growable list of doubles: one entry every 100 ms, so 18 000 for half an hour.
class Series {
  constructor() { this.data = new Float64Array(1024); this.length = 0; }
  push(v) {
    if (this.length === this.data.length) { const d = new Float64Array(this.data.length * 2); d.set(this.data); this.data = d; }
    this.data[this.length++] = v;
  }
  values() { return this.data.subarray(0, this.length); }
}

/**
 * A loudness meter fed in pieces: `push(channels)` any number of times with the next frames of
 * every channel (equal lengths), then `result()`. Memory is bounded by the 3 s short-term window
 * and one number per 100 ms; no audio is kept.
 */
export class LoudnessMeter {
  constructor(sampleRate, channelCount) {
    checkRate(sampleRate);
    if (channelCount !== 1 && channelCount !== 2)
      throw new RangeError(`loudness takes 1 (mono) or 2 (stereo) channels, not ${channelCount}`);
    this.rate = sampleRate;
    this.channelCount = channelCount;
    this.weights = new Float64Array(channelCount).fill(1); // BS.1770-5 Table 3: L, R (and a lone channel) 1.0
    const [s1, s2] = kWeighting(sampleRate);
    this.k = new Float64Array([...s1.b, ...s1.a, ...s2.b, ...s2.a]);
    this.state = new Float64Array(4 * channelCount); // two transposed direct form II states per stage
    this.history = Array.from({ length: channelCount }, () => new Float64Array(2 * TAPS)); // doubled ring
    this.taps = new Float64Array(TRUE_PEAK_PHASES.flat());
    this.historyAt = 0;
    this.power = new Float64Array(CHUNK);

    this.momentaryFrames = Math.round(0.4 * sampleRate); // Tg, "to the nearest sample"
    this.shortTermFrames = Math.round(3 * sampleRate);
    this.ring = new Float64Array(this.shortTermFrames); // the weighted power of the last 3 s, per frame
    this.sumM = 0; this.sumS = 0;
    this.frames = 0;
    this.maxM = 0; this.maxS = 0; this.haveM = false; this.haveS = false;
    this.blocks = new Series(); // mean-square power of each 400 ms gating block
    this.shortTerm = new Series(); // short-term power every 100 ms, for the loudness range
    this.nextBlockEnd = this.momentaryFrames; // block j covers [round(j·rate/10), that + Tg)
    this.nextShortEnd = this.shortTermFrames;
    this.samplePeak = 0; this.overPeak = 0;
  }

  /** Feed the next frames: one array (Float32Array, Float64Array or plain) per channel, all the same length. */
  push(channels) {
    if (!Array.isArray(channels) || channels.length !== this.channelCount)
      throw new RangeError(`expected ${this.channelCount} channel array(s)`);
    const n = channels[0].length;
    if (!channels.every((c) => c && c.length === n)) throw new RangeError('every channel must have the same number of frames');
    for (let from = 0; from < n; from += CHUNK) this.#chunk(channels, from, Math.min(n, from + CHUNK));
    return this;
  }

  #chunk(channels, from, to) {
    const len = to - from, power = this.power, k = this.k, st = this.state, taps = this.taps;
    power.fill(0, 0, len);
    let samplePeak = this.samplePeak, overPeak = this.overPeak;
    for (let c = 0; c < this.channelCount; c++) {
      const x = channels[c], w = this.weights[c], h = this.history[c];
      let z1 = st[4 * c], z2 = st[4 * c + 1], y1 = st[4 * c + 2], y2 = st[4 * c + 3], at = this.historyAt;
      for (let i = 0; i < len; i++) {
        const v = +x[from + i];
        if (!Number.isFinite(v)) throw new RangeError(`channel ${c} has a sample that is not a finite number`);
        // K-weighting, stage 1 then stage 2 (transposed direct form II).
        const u = k[0] * v + z1;
        z1 = k[1] * v - k[3] * u + z2;
        z2 = k[2] * v - k[4] * u;
        const y = k[5] * u + y1;
        y1 = k[6] * u - k[8] * y + y2;
        y2 = k[7] * u - k[9] * y;
        power[i] += w * y * y;
        // True peak: the newest 12 samples, oldest first, at h[at .. at + 11].
        const a = Math.abs(v);
        if (a > samplePeak) samplePeak = a;
        h[at] = v; h[at + TAPS] = v;
        at = at + 1 === TAPS ? 0 : at + 1;
        // An interpolated value is at most the window's largest sample times the largest sum of
        // absolute taps: skip the four dot products when that bound cannot raise the peak.
        if (a > overPeak * INV_GAIN || this.#mayRaise(h, at, overPeak * INV_GAIN)) {
          for (let p = 0; p < 4; p++) {
            let s = 0;
            for (let t = 0; t < TAPS; t++) s += taps[p * TAPS + t] * h[at + t];
            const m = Math.abs(s);
            if (m > overPeak) overPeak = m;
          }
        }
      }
      st[4 * c] = z1; st[4 * c + 1] = z2; st[4 * c + 2] = y1; st[4 * c + 3] = y2;
      if (c === this.channelCount - 1) this.historyAt = at;
    }
    this.samplePeak = samplePeak; this.overPeak = overPeak;

    // The sliding windows, one frame at a time.
    const ring = this.ring, S = this.shortTermFrames, M = this.momentaryFrames, rate = this.rate;
    let sumM = this.sumM, sumS = this.sumS, frames = this.frames, maxM = this.maxM, maxS = this.maxS;
    for (let i = 0; i < len; i++) {
      const p = power[i], slot = frames % S;
      const oldS = ring[slot]; // the frame 3 s back (0 while the ring fills)
      const oldM = frames >= M ? ring[(frames - M) % S] : 0;
      sumS += p - oldS; sumM += p - oldM;
      ring[slot] = p;
      frames++;
      if (frames % S === 0) { // re-add from scratch once a window, so rounding cannot drift
        sumS = 0; for (let j = 0; j < S; j++) sumS += ring[j];
        sumM = 0; for (let j = S - M; j < S; j++) sumM += ring[j];
      }
      if (sumM < 0) sumM = 0;
      if (sumS < 0) sumS = 0;
      if (frames >= M) {
        if (sumM > maxM || !this.haveM) maxM = sumM;
        this.haveM = true;
        if (frames === this.nextBlockEnd) {
          this.blocks.push(sumM / M);
          this.nextBlockEnd = Math.round((this.blocks.length * rate) / 10) + M;
        }
      }
      if (frames >= S) {
        if (sumS > maxS || !this.haveS) maxS = sumS;
        this.haveS = true;
        if (frames === this.nextShortEnd) {
          this.shortTerm.push(sumS / S);
          this.nextShortEnd = Math.round((this.shortTerm.length * rate) / 10) + S;
        }
      }
    }
    this.sumM = sumM; this.sumS = sumS; this.frames = frames; this.maxM = maxM; this.maxS = maxS;
  }

  // Whether any of the window's samples is above `bound`.
  #mayRaise(h, at, bound) {
    for (let t = 0; t < TAPS; t++) if (Math.abs(h[at + t]) > bound) return true;
    return false;
  }

  // The interpolator's output for the 11 windows that still hold the last samples after the
  // input ends, as if zeros followed (silence after the signal, as before it: the history starts
  // at zero, so the first samples are already seen against the silence before them). Computed on
  // the side, so the meter can be fed on after a result().
  #flushedPeak() {
    let peak = this.overPeak;
    const taps = this.taps, at = this.historyAt;
    for (const h of this.history) {
      for (let shift = 1; shift < TAPS; shift++) {
        for (let p = 0; p < 4; p++) {
          let s = 0;
          for (let t = 0; t < TAPS - shift; t++) s += taps[p * TAPS + t] * h[at + shift + t];
          const m = Math.abs(s);
          if (m > peak) peak = m;
        }
      }
    }
    return peak;
  }

  /**
   * The measurement so far. Loudness in LUFS, range in LU, peaks in dBTP / dBFS; −Infinity when
   * there is none. The measurement interval ends at the last frame given: BS.1770 drops an
   * incomplete 400 ms gating block at the end (eq. (3)), the windows are whole windows inside the
   * input, and the K-weighting's ringing after the last frame is not signal and is not counted.
   * Only the true peak looks past the end, since the waveform between the last samples needs the
   * interpolator's delay line flushed.
   */
  result() {
    const blocks = this.blocks.values();
    const { integrated, gated } = gatedLoudness(blocks);
    const status = blocks.length === 0 ? 'short' : gated === 0 ? 'silent' : 'ok';
    const range = loudnessRange(this.shortTerm.values());
    return {
      integrated,
      momentaryMax: this.haveM ? lufs(this.maxM / this.momentaryFrames) : -Infinity,
      shortTermMax: this.haveS ? lufs(this.maxS / this.shortTermFrames) : -Infinity,
      range,
      truePeak: db(Math.max(this.#flushedPeak(), this.samplePeak)),
      samplePeak: db(this.samplePeak),
      seconds: this.frames / this.rate,
      gatedBlocks: gated,
      blocks: blocks.length,
      status,
    };
  }
}

/**
 * Gated loudness of 400 ms block powers, BS.1770-5 eqs. (5) to (7): the blocks above −70 LUFS,
 * then of those the ones above (their level − 10 LU). { integrated: −Infinity, gated: 0 } when
 * no block passes.
 */
export function gatedLoudness(blocks) {
  const absolute = powerAt(ABSOLUTE_GATE);
  let sum = 0, count = 0;
  for (const p of blocks) if (p > absolute) { sum += p; count++; }
  if (count === 0) return { integrated: -Infinity, gated: 0 };
  const relative = powerAt(lufs(sum / count) + RELATIVE_GATE);
  let sum2 = 0, count2 = 0;
  for (const p of blocks) if (p > absolute && p > relative) { sum2 += p; count2++; }
  return { integrated: lufs(sum2 / count2), gated: count2 };
}

/**
 * Loudness range of short-term powers taken every 100 ms, after EBU Tech 3342's reference
 * implementation (gates "≥", percentiles by rounded index). null when no value passes the gates.
 */
export function loudnessRange(shortTerm) {
  const levels = [];
  for (const p of shortTerm) { const l = lufs(p); if (l >= ABSOLUTE_GATE) levels.push(l); }
  if (levels.length === 0) return null;
  let mean = 0;
  for (const l of levels) mean += 10 ** (l / 10);
  const gate = 10 * Math.log10(mean / levels.length) + LRA_RELATIVE_GATE;
  const kept = levels.filter((l) => l >= gate).sort((a, b) => a - b);
  const at = (pct) => kept[Math.round(((kept.length - 1) * pct) / 100)];
  return at(LRA_HIGH) - at(LRA_LOW);
}

/**
 * Loudness and true peak of a whole signal: `channels` is one array per channel (1 or 2, equal
 * length), `sampleRate` in Hz. See LoudnessMeter.result() for the fields; `status` is 'ok',
 * 'short' (under 400 ms: no gating block) or 'silent' (no block above −70 LUFS), and in the
 * last two `integrated` is −Infinity. `shortTermMax` is −Infinity and `range` null under 3 s.
 */
export function measureLoudness(channels, sampleRate) {
  if (!Array.isArray(channels)) throw new TypeError('channels must be an array of sample arrays');
  return new LoudnessMeter(sampleRate, channels.length).push(channels).result();
}

// ---- Comparing cues ----------------------------------------------------------------------

/** The median of a list of numbers (the mean of the middle two for an even count). */
export function median(values) {
  const s = [...values].sort((a, b) => a - b), mid = s.length >> 1;
  return s.length === 0 ? NaN : s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
}

/**
 * Compare measured cues: [{ name, ...measureLoudness result }] → each cue's distance in LU from
 * the median of the set (or from `target`), the gain in dB that would reach the target, and
 * whether it is an outlier (further than `tolerance`, or not measurable). Nothing is changed.
 */
export function compareCues(cues, { target = null, tolerance = 2 } = {}) {
  const measurable = cues.filter((c) => Number.isFinite(c.integrated));
  const reference = target ?? (measurable.length ? median(measurable.map((c) => c.integrated)) : null);
  const rows = cues.map((c) => {
    const delta = Number.isFinite(c.integrated) && reference !== null ? c.integrated - reference : null;
    return {
      ...c,
      delta,
      gain: target !== null && delta !== null ? -delta : null,
      outlier: delta === null || Math.abs(delta) > tolerance,
    };
  });
  return { reference: { kind: target === null ? 'median' : 'target', value: reference }, tolerance, cues: rows, outliers: rows.filter((r) => r.outlier).map((r) => r.name) };
}

const fixed = (x, digits = 1) => (Number.isFinite(x) ? x.toFixed(digits) : x === -Infinity ? '-inf' : 'n/a');
const signed = (x) => (x === null ? 'n/a' : `${x >= 0 ? '+' : ''}${x.toFixed(1)}`);

/** The comparison as a text table. */
export function formatTable({ reference, tolerance, cues, outliers }) {
  const byTarget = reference.kind === 'target';
  const head = ['cue', 'seconds', 'integrated LUFS', 'short-term max LUFS', 'true peak dBTP', byTarget ? 'vs target LU' : 'vs median LU'];
  if (byTarget) head.push('gain dB');
  head.push('');
  const why = (c) => (c.status === 'error' ? `not measured: ${c.error}` : c.status === 'short' ? 'too short to gate'
    : c.status === 'silent' ? 'silent' : c.outlier ? 'OUTLIER' : '');
  const body = cues.map((c) => {
    const row = [c.name, fixed(c.seconds, 2), fixed(c.integrated), fixed(c.shortTermMax), fixed(c.truePeak), signed(c.delta)];
    if (byTarget) row.push(signed(c.gain));
    row.push(why(c));
    return row;
  });
  const widths = head.map((h, i) => Math.max(h.length, ...body.map((r) => r[i].length)));
  const line = (r) => r.map((v, i) => (i === 0 || i === r.length - 1 ? v.padEnd(widths[i]) : v.padStart(widths[i]))).join('  ').trimEnd();
  const ref = reference.value === null ? 'none (no cue could be measured)' : `${reference.value.toFixed(1)} LUFS`;
  const summary = [`${byTarget ? 'target' : 'median'}: ${ref}; tolerance ±${tolerance} LU`];
  summary.push(outliers.length ? `${outliers.length} outlier(s): ${outliers.join(', ')}` : 'no outliers');
  return [line(head), ...body.map(line), '', ...summary].join('\n');
}

// ---- Command line ------------------------------------------------------------------------

const USAGE = 'Usage: node tools/loudness.js <cue.it|cue.wav> ... [--target <LUFS>] [--tolerance <LU>] [--json] [--rate <Hz>]';
const MAX_SECONDS = 30 * 60; // as tools/render.js: a module renders, and a WAV is read, up to half an hour

// Never process.exit(): stdout to a pipe is written asynchronously, and exiting would cut a long
// report short. Every path sets process.exitCode and returns.
async function main() {
  const fs = await import('node:fs');
  const { parseArgs } = await import('node:util');
  const { fileKey } = await import('./cli.js');
  const { renderModule, RenderError } = await import('./render-core.js');
  const { readWav, readWavHeader } = await import('./wav.js');
  const usage = (message) => { console.error(`${message}\n${USAGE}`); process.exitCode = 1; };

  // A target is nearly always negative: `--target -16` is the flag and its value, not two flags.
  const args = [];
  for (let i = 2, rest = false; i < process.argv.length; i++) {
    const a = process.argv[i];
    if (a === '--') rest = true;
    const next = process.argv[i + 1];
    if (!rest && (a === '--target' || a === '--tolerance') && /^-\d+(\.\d+)?$/.test(next ?? '')) { args.push(`${a}=${next}`); i++; }
    else args.push(a);
  }
  let opts, files;
  try {
    ({ values: opts, positionals: files } = parseArgs({
      args, allowPositionals: true, strict: true, options: {
        target: { type: 'string' }, tolerance: { type: 'string', default: '2' },
        json: { type: 'boolean', default: false }, rate: { type: 'string', default: '48000' },
      },
    }));
  } catch (e) { return usage(e.message); }
  if (files.length === 0) return usage('give one or more cues: modules (.it, .mod, .xm, .s3m, ...) or WAV files');
  const isNumber = (text) => /^[-+]?\d+(\.\d+)?$/.test(text);
  for (const flag of ['target', 'tolerance', 'rate'])
    if (opts[flag] !== undefined && !isNumber(opts[flag])) return usage(`--${flag} takes a number, not ${opts[flag]}`);
  const target = opts.target === undefined ? null : Number(opts.target);
  const tolerance = Number(opts.tolerance);
  if (tolerance < 0) return usage('--tolerance takes a number of LU, 0 or more');
  const rate = Number(opts.rate);
  if (!Number.isInteger(rate) || rate < 8000 || rate > 192000) return usage('--rate must be an integer from 8000 to 192000 Hz');

  // One cue at a time, so only one cue's audio is in memory. A cue that cannot be measured is a
  // row of its own (and an outlier); the rest are still measured.
  const cues = [], seen = new Map();
  for (const file of files) {
    const key = fileKey(file);
    if (seen.has(key)) { console.warn(`${file}: the same file as ${seen.get(key)}; measured once`); continue; }
    seen.set(key, file);
    const failed = (error) => {
      console.error(`${file}: ${error}`);
      cues.push({ name: file, status: 'error', error, seconds: null, integrated: -Infinity, momentaryMax: -Infinity,
        shortTermMax: -Infinity, range: null, truePeak: -Infinity, samplePeak: -Infinity, gatedBlocks: 0, blocks: 0 });
    };
    let bytes;
    try { bytes = new Uint8Array(fs.readFileSync(file)); } catch (e) {
      failed(e.code === 'ENOENT' ? 'no such file' : e.code === 'EISDIR' ? 'a directory, not a file'
        : e.code === 'ERR_FS_FILE_TOO_LARGE' ? 'larger than 2 GiB' : e.message);
      continue;
    }
    const riff = bytes.length >= 12 && String.fromCharCode(...bytes.subarray(0, 4)) === 'RIFF' && String.fromCharCode(...bytes.subarray(8, 12)) === 'WAVE';
    let measured, note = null;
    try {
      if (riff) {
        const head = readWavHeader(bytes);
        if (head.frames > MAX_SECONDS * head.samplerate) { failed(`longer than ${MAX_SECONDS / 60} minutes`); continue; }
        const { samplerate, channels } = readWav(bytes);
        bytes = null;
        measured = measureLoudness(channels, samplerate);
      } else {
        const r = await renderModule(bytes, { rate, maxFrames: MAX_SECONDS * rate });
        if (r.truncated) note = `stopped after ${MAX_SECONDS / 60} minutes; the module plays on`;
        measured = measureLoudness([r.left, r.right], rate);
      }
    } catch (e) {
      failed(e instanceof RenderError && e.code === 'load' ? 'not a WAV, and libopenmpt could not load it as a module'
        : riff ? `WAV: ${e.message}` : e.message);
      continue;
    }
    if (note) console.warn(`WARNING: ${file}: ${note}`);
    cues.push({ name: file, ...measured, ...(note ? { note } : {}) });
  }

  const report = compareCues(cues, { target, tolerance });
  if (opts.json) {
    const finite = (_, v) => (typeof v === 'number' && !Number.isFinite(v) ? null : v); // JSON has no −Infinity
    console.log(JSON.stringify(report, finite, 2));
  } else {
    console.log(formatTable(report));
  }
  process.exitCode = report.outliers.length ? 1 : 0;
}

// Run as a script (also through a symlink); importing the module runs nothing and needs no Node API.
const runAsScript = typeof process !== 'undefined' && Boolean(process.argv?.[1]) && await (async () => {
  const { isMain } = await import('./cli.js');
  return isMain(import.meta.url);
})();
if (runAsScript) await main();
