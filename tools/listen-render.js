/**
 * listen-render — the audio of a listening review: renders through libopenmpt (render-core's
 * shared instance, set up as the player's worklet sets it up), excerpts cut from them, level
 * matching by integrated loudness, and 16-bit WAV files. tools/listen.js decides what to render.
 */
import { RenderError, loadLib, dropLib, setCtl } from './render-core.js';
import { measureLoudness } from './loudness.js';

export const RATE = 48000;
/** Each excerpt fades in and out over this many seconds where it was cut out of a longer render. */
export const EDGE_FADE_SECONDS = 0.01;
const CHUNK = 128; // frames a read: the row map is exact to this (2.7 ms at 48 kHz)

/**
 * Renders a module straight through from its start, the way the player plays it (the worklet's
 * settings: the Amiga resampler for Amiga formats, full stereo separation), and notes the frame
 * each (order, row) is first reached. `repeat` 0 plays one pass with libopenmpt's own fade-out at
 * the end; 1 plays on into a second pass, as the looping player does: the render then stops
 * `extraSeconds` after the end of the first pass. Bounded by `maxSeconds` of audio and `deadline`
 * (wall-clock milliseconds from the call).
 *
 * Returns { left, right, frames, passFrames (the first pass's length, from libopenmpt's own
 * duration), rows: Map('order:row' → first frame), truncated, timedOut }.
 */
export async function renderTimeline(bytes, { rate = RATE, repeat = 0, extraSeconds = 0, maxSeconds = 1800, deadline = Infinity } = {}) {
  const begun = performance.now();
  const lib = await loadLib();
  let mod = 0, leftPtr = 0, rightPtr = 0;
  try {
    const ptr = lib._malloc(bytes.length);
    lib.HEAPU8.set(bytes, ptr);
    mod = lib._openmpt_module_create_from_memory2(ptr, bytes.length, 0, 0, 0, 0, 0, 0, 0);
    lib._free(ptr);
    if (!mod) throw new RenderError('load', 'libopenmpt could not load the module');
    setCtl(lib, mod, 'render.resampler.emulate_amiga', '1', 'load');
    setCtl(lib, mod, 'render.resampler.emulate_amiga_type', 'a1200', 'load');
    lib._openmpt_module_set_render_param(mod, 2, 100);
    lib._openmpt_module_set_repeat_count(mod, repeat);
    const passFrames = Math.round(lib._openmpt_module_get_duration_seconds(mod) * rate);
    const want = repeat === 0 ? passFrames + Math.ceil(rate / 10) + CHUNK : passFrames + Math.round(extraSeconds * rate);
    const cap = Math.min(want, Math.round(maxSeconds * rate));
    const left = new Float32Array(cap), right = new Float32Array(cap);
    leftPtr = lib._malloc(4 * CHUNK);
    rightPtr = lib._malloc(4 * CHUNK);
    const rows = new Map();
    let frames = 0, timedOut = false, ended = false;
    rows.set(`${lib._openmpt_module_get_current_order(mod)}:${lib._openmpt_module_get_current_row(mod)}`, 0);
    while (frames < cap) {
      if (performance.now() - begun > deadline) { timedOut = true; break; }
      const n = lib._openmpt_module_read_float_stereo(mod, rate, Math.min(CHUNK, cap - frames), leftPtr, rightPtr);
      if (n === 0) { ended = true; break; }
      left.set(lib.HEAPF32.subarray(leftPtr / 4, leftPtr / 4 + n), frames);
      right.set(lib.HEAPF32.subarray(rightPtr / 4, rightPtr / 4 + n), frames);
      // The row playing at the end of this read started within it: count it from the read's start.
      const key = `${lib._openmpt_module_get_current_order(mod)}:${lib._openmpt_module_get_current_row(mod)}`;
      if (!rows.has(key)) rows.set(key, frames);
      frames += n;
    }
    const truncated = !ended && !timedOut && frames < want;
    return { left: left.subarray(0, frames), right: right.subarray(0, frames), frames, passFrames, rows, truncated, timedOut };
  } catch (e) {
    if (!(e instanceof RenderError)) { dropLib(); mod = 0; leftPtr = rightPtr = 0; }
    throw e instanceof RenderError ? e : new RenderError('wasm', `libopenmpt failed: ${e?.message ?? e}`);
  } finally {
    if (mod) lib._openmpt_module_destroy(mod);
    if (leftPtr) lib._free(leftPtr);
    if (rightPtr) lib._free(rightPtr);
  }
}

/**
 * Frames [from, to) of a render as a new stereo pair, with a short fade where the cut falls inside
 * the render (not at its very start or end, which are the music's own).
 */
export function cut(render, from, to, rate = RATE) {
  const a = Math.max(0, Math.round(from)), b = Math.min(render.frames, Math.round(to));
  const left = render.left.slice(a, Math.max(a, b)), right = render.right.slice(a, Math.max(a, b));
  const n = left.length, fade = Math.min(Math.round(EDGE_FADE_SECONDS * rate), n >> 1);
  for (let i = 0; i < fade; i++) {
    const g = (i + 1) / (fade + 1);
    if (a > 0) { left[i] *= g; right[i] *= g; }
    if (b < render.frames) { left[n - 1 - i] *= g; right[n - 1 - i] *= g; }
  }
  return { left, right, frames: n };
}

/** Integrated loudness of a stereo pair in LUFS, or null when it cannot be measured (under 400 ms, or silent). */
export function loudnessOf(audio, rate = RATE) {
  const r = measureLoudness([audio.left, audio.right], rate);
  return r.status === 'ok' && Number.isFinite(r.integrated) ? r.integrated : null;
}

/**
 * Level matching for a before/after pair: the louder side is lowered to the quieter one's
 * integrated loudness (never raised, so nothing can clip that did not). Returns { before, after
 * (LUFS or null), side ('before' | 'after' | null), gainDb (0 or negative), reason (why it was
 * not matched, or null) }. A difference under 0.05 LU is left alone.
 */
export function levelMatch(before, after, rate = RATE) {
  const lb = loudnessOf(before, rate), la = loudnessOf(after, rate);
  if (lb === null || la === null)
    return { before: lb, after: la, side: null, gainDb: 0, reason: 'one side is under 400 ms or silent, so its loudness cannot be measured' };
  const d = la - lb;
  if (Math.abs(d) < 0.05) return { before: lb, after: la, side: null, gainDb: 0, reason: null };
  return { before: lb, after: la, side: d > 0 ? 'after' : 'before', gainDb: -Math.abs(d), reason: null };
}

/** A 16-bit PCM stereo WAV of a stereo pair, with `gainDb` applied (clamped at full scale). */
export function encodeWav(audio, { rate = RATE, gainDb = 0 } = {}) {
  const { left, right, frames } = audio;
  const g = 10 ** (gainDb / 20);
  const data = Buffer.alloc(44 + frames * 4);
  data.write('RIFF', 0); data.writeUInt32LE(36 + frames * 4, 4); data.write('WAVE', 8);
  data.write('fmt ', 12); data.writeUInt32LE(16, 16); data.writeUInt16LE(1, 20); data.writeUInt16LE(2, 22);
  data.writeUInt32LE(rate, 24); data.writeUInt32LE(rate * 4, 28); data.writeUInt16LE(4, 32); data.writeUInt16LE(16, 34);
  data.write('data', 36); data.writeUInt32LE(frames * 4, 40);
  const q = (v) => Math.max(-32768, Math.min(32767, Math.round(v * g * 32767)));
  for (let i = 0, off = 44; i < frames; i++, off += 4) {
    data.writeInt16LE(q(left[i]), off);
    data.writeInt16LE(q(right[i]), off + 2);
  }
  return data;
}
