/**
 * OKI 4-bit ADPCM as the X68000's MSM6258 plays it (docs/x68k-export.md "ADPCM", experimental): 49 steps
 * floor(16 x 1.1^n), index shifts -1 -1 -1 -1 2 4 6 8 for the nibble's low three bits, two samples a byte, low
 * nibble first. Emulators differ in how wide they take the chip's output (10 bits in one, 12 in another), so the
 * encoder keeps the signal inside the 10-bit range and both decode the same stream alike. Data ends on bytes of
 * $08 (the smallest step up, then down): the output settles instead of stopping at a level, which would pop.
 * No Node APIs.
 */
const STEPS = Array.from({ length: 49 }, (_, n) => Math.floor(16 * 1.1 ** n));
const SHIFT = [-1, -1, -1, -1, 2, 4, 6, 8];
export const LIMIT = 511;              // the top of the 10-bit range
const TAIL = 16;

function diff(step, nib) {
  const s = STEPS[step];
  const d = ((nib & 4) ? s : 0) + ((nib & 2) ? s >> 1 : 0) + ((nib & 1) ? s >> 2 : 0) + (s >> 3);
  return nib & 8 ? -d : d;
}

const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));

/** Decode bytes (low nibble first) to signal values. */
export function decode(bytes, limit = LIMIT) {
  const out = [];
  let signal = 0, step = 0;
  for (const b of bytes) {
    for (const nib of [b & 15, b >> 4]) {
      signal = clamp(signal + diff(step, nib), -limit - 1, limit);
      step = clamp(step + SHIFT[nib & 7], 0, 48);
      out.push(signal);
    }
  }
  return out;
}

/** Encode samples (floats -1..1) at `peak` of the 10-bit range; greedy: each nibble the nearest next value. */
export function encode(samples, peak = 0.9) {
  const target = samples.map((v) => v * peak * LIMIT);
  const nibs = [];
  let signal = 0, step = 0;
  for (const t of target) {
    let best = 0, err = Infinity;
    for (let nib = 0; nib < 16; nib++) {
      const e = Math.abs(clamp(signal + diff(step, nib), -LIMIT - 1, LIMIT) - t);
      if (e < err) { err = e; best = nib; }
    }
    signal = clamp(signal + diff(step, best), -LIMIT - 1, LIMIT);
    step = clamp(step + SHIFT[best & 7], 0, 48);
    nibs.push(best);
  }
  if (nibs.length % 2) nibs.push(8);
  const bytes = [];
  for (let i = 0; i < nibs.length; i += 2) bytes.push(nibs[i] | nibs[i + 1] << 4);
  return Uint8Array.from([...bytes, ...Array(TAIL).fill(0x08)]);
}

/** Linear resampling of one channel from `from` Hz to `to` Hz. */
export function resample(data, from, to) {
  const n = Math.max(1, Math.floor(data.length * to / from)), out = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    const x = i * from / to, k = Math.floor(x), f = x - k;
    out[i] = (data[k] ?? 0) * (1 - f) + (data[k + 1] ?? data[k] ?? 0) * f;
  }
  return out;
}

/** The divider code for a rate with the 8 MHz oscillator: 7812 /1024 (0), 10416 /768 (1), 15625 /512 (2). */
export function rateCode(rate) {
  const code = { 7812: 0, 7813: 0, 10416: 1, 10417: 1, 15625: 2 }[Math.round(rate)];
  if (code === undefined) throw new Error(`ADPCM rate ${rate}: use 7812, 10416 or 15625 Hz (8 MHz oscillator)`);
  return code;
}
export const RATES = [7812.5, 31250 / 3, 15625];
