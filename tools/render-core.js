/**
 * render-core — render a module (.it/.xm/.mod/.s3m/…) to PCM with libopenmpt, bounded in frames
 * and wall clock. Portable (no Node APIs): tools/render.js and tools/hosted/build.js use it, and
 * it runs in a browser or worker the same way. It loads the libopenmpt WASM build the player
 * uses, so what it renders is what the player plays.
 */
import libopenmptFactory from '../player/vendor/chiptune3/libopenmpt.worklet.js';

export class RenderError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'RenderError';
    this.code = code;
  }
}

// One libopenmpt instance, created on first use. A render that fails inside the WASM drops it,
// so the next render starts from a fresh instance; a load that fails is not cached either.
let libPromise = null;
let libFactory = libopenmptFactory;
/** The shared libopenmpt instance (tools/hosted/route.js renders with it too). */
export function loadLib() {
  if (!libPromise) {
    const p = Promise.resolve().then(() => libFactory()).catch((e) => {
      if (libPromise === p) libPromise = null;
      throw new RenderError('init', `libopenmpt failed to initialize: ${e?.message ?? e}`);
    });
    libPromise = p;
  }
  return libPromise;
}

/** Drops the shared instance after a failure inside the WASM, so the next render starts from a fresh one. */
export function dropLib() {
  libPromise = null;
}

/** Test seam: the factory the next load uses (the bundled libopenmpt build when omitted). */
export function setLibopenmptFactory(factory = libopenmptFactory) {
  libFactory = factory;
  libPromise = null;
}

const CHUNK = 1024;
// The interactive interface is a struct of function pointers: slot 0 is set_current_speed, slot 10
// set_channel_mute_status.
export const SET_CURRENT_SPEED = 0;
export const SET_CHANNEL_MUTE = 10;
// A held row lasts this many ticks: at the slowest tempo (32 BPM, 78 ms a tick) that is over an hour.
export const HOLD_TICKS = 65535;
export const RING_FADE_SECONDS = 0.01; // the ring-out ends with a 10 ms linear fade

const channelSet = (list, name) => {
  if (list === null || list === undefined) return null;
  const set = new Set(list);
  for (const c of set) if (!(Number.isInteger(c) && c >= 0 && c < 64))
    throw new RenderError('channels', `${name} takes zero-based channel numbers below 64, not ${c}`);
  return set;
};

// A function from libopenmpt's interactive interface, by slot (null when the build has none).
export function interactive(lib, ext, slot) {
  const label = new TextEncoder().encode('interactive\0');
  const name = lib._malloc(label.length), iface = lib._malloc(64);
  lib.HEAPU8.set(label, name);
  const found = lib._openmpt_module_ext_get_interface(ext, name, iface, 64);
  const fn = found ? lib.wasmTable.get(new DataView(lib.HEAPU8.buffer, iface, 64).getUint32(slot * 4, true)) : null;
  lib._free(name); lib._free(iface);
  return fn;
}

// Whether a cell's effect keeps working on every tick of a held row. `p` is the
// parameter byte. Fine and extra-fine slides, set-tempo, Bxx, Cxx, Axx, SCx, SDx and the like act on
// tick 0 only and are not listed. A zero parameter (the effect's memory) counts as running.
const fineSlide = (p) => ((p & 15) === 15 && p >> 4 !== 0) || ((p >> 4) === 15 && (p & 15) !== 0);
const PER_TICK_FX = {
  D: (p) => !fineSlide(p), N: (p) => !fineSlide(p), P: (p) => !fineSlide(p), W: (p) => !fineSlide(p), // slides
  E: (p) => p >> 4 < 14, F: (p) => p >> 4 < 14, // portamento down / up (EFx, EEx are fine)
  K: () => true, L: () => true, G: () => true, H: () => true, U: () => true, // vibrato / tone portamento mixes
  I: () => true, J: () => true, Q: () => true, R: () => true, Y: () => true, // tremor, arpeggio, retrigger, tremolo, panbrello
  T: (p) => p < 0x20, // tempo slide
};
const PER_TICK_VOL = new Set(['c', 'd', 'e', 'f', 'g', 'h']); // volume-column slides, portamento, vibrato (a, b are fine slides)
// Of those, the ones with global scope in Impulse Tracker: the global volume slide W (not WxF/WFx)
// and the tempo slide T0x/T1x. They act on every channel whichever channel holds them, so a muted
// or cut channel's W fades the channels that sound, and its T speeds or slows the whole hold. Every
// other per-tick effect (and every volume-column one) acts on its own channel; the other global
// commands (A, B, C, V, SBx, SEx, S6x, a T of 20 or more) act on tick 0 or on the row, not per tick.
const GLOBAL_FX = new Set(['W', 'T']);
// Module types whose effect columns use the Impulse Tracker letters above; others are not inspected.
const IT_LETTER_TYPES = new Set(['it', 's3m', 'mptm']);

/**
 * Whether an effect, as the song JSON writes it ('Q02' in the effect column, 'c03' in the volume
 * column), keeps working on every tick of its row (see PER_TICK_FX). Shared with tools/hosted/route.js.
 * @param {'fx' | 'vol'} column
 * @param {string} effect
 */
export function runsEveryTick(column, effect) {
  if (typeof effect !== 'string' || !effect) return false;
  if (column === 'vol') return PER_TICK_VOL.has(effect[0]);
  return PER_TICK_FX[effect[0]]?.(Number.parseInt(effect.slice(1), 16) || 0) ?? false;
}

/**
 * Whether a per-tick effect (runsEveryTick) has global scope: W and T0x/T1x (see GLOBAL_FX), which
 * act on every channel, so they count whatever the state of the channel that holds them.
 * @param {'fx' | 'vol'} column
 * @param {string} effect
 */
export function globalEveryTick(column, effect) {
  return column === 'fx' && runsEveryTick(column, effect) && GLOBAL_FX.has(effect[0]);
}

function cString(lib, ptr) {
  const text = lib.UTF8ToString(ptr);
  lib._openmpt_free_string(ptr);
  return text;
}

/**
 * The per-tick effects on the module's current row, as [{ channel, column: 'fx' | 'vol', effect }]
 * (`effect` as the song JSON writes it: 'Q02', 'c03'), skipping channels that are silenced except
 * for their global ones (globalEveryTick: W, T0x/T1x act on the channels that sound); null when
 * the module's format is not one whose effect letters are inspected.
 */
export function currentRowEffects(lib, mod, silenced) {
  const key = lib._malloc(8);
  lib.HEAPU8.set(new TextEncoder().encode('type\0'), key);
  const type = cString(lib, lib._openmpt_module_get_metadata(mod, key));
  lib._free(key);
  if (!IT_LETTER_TYPES.has(type)) return null;
  const pattern = lib._openmpt_module_get_current_pattern(mod), row = lib._openmpt_module_get_current_row(mod);
  const cell = (channel, command) => cString(lib, lib._openmpt_module_format_pattern_row_channel_command(mod, pattern, row, channel, command));
  const found = [];
  for (let channel = 0, n = lib._openmpt_module_get_num_channels(mod); channel < n; channel++) {
    const quiet = silenced(channel);
    const letter = cell(channel, 3), param = cell(channel, 5), vol = cell(channel, 2), volParam = cell(channel, 4);
    if (runsEveryTick('fx', letter + param) && (!quiet || globalEveryTick('fx', letter + param))) found.push({ channel, column: 'fx', effect: letter + param });
    if (!quiet && runsEveryTick('vol', vol + volParam)) found.push({ channel, column: 'vol', effect: vol + volParam });
  }
  return found;
}

// libopenmpt's ctl_set, the string form the worklet uses: it parses booleans, numbers and text
// (ctl_set_text leaves a boolean ctl unchanged). A ctl the build does not know is a RenderError
// with `code`. Shared with tools/hosted/route.js.
export function setCtl(lib, mod, key, value, code = 'ring-out') {
  const [k, v] = [key, value].map((text) => {
    const bytes = new TextEncoder().encode(`${text}\0`), ptr = lib._malloc(bytes.length);
    lib.HEAPU8.set(bytes, ptr);
    return ptr;
  });
  const ok = lib._openmpt_module_ctl_set(mod, k, v);
  lib._free(k); lib._free(v);
  if (!ok) throw new RenderError(code, `this libopenmpt build does not accept ${key}=${value}`);
}

/**
 * Renders `bytes` once through (no repeat) at `rate` Hz into two Float32Arrays allocated once at
 * `maxFrames`. Stops early at `maxFrames` (`truncated` when the module still had audio) or when
 * `deadlineMs` of wall clock have passed (`timedOut`). `solo` / `mute` list zero-based channels
 * to keep / silence. Returns { left, right, frames, truncated, timedOut, stats: { peak, rms, clipped,
 * endFrame, tailFrames } } with left and right cut to `frames`; `clipped` counts samples past full
 * scale. Throws RenderError (with `code`) for bad options, a module libopenmpt cannot load, or a
 * libopenmpt build that fails to initialize (`init`; the next render tries again).
 *
 * `end` is how the render ends. 'fade' (default) is libopenmpt's own end of song: the
 * music, then its 100 ms fade-out. 'ring-out' sets libopenmpt's `play.at_end` to `continue` (no
 * fade-out), renders the music to its exact last frame and then HOLDS THE LAST ROW for `tailSeconds`
 * (default 0): the notes that were playing carry on, the song does not start over and no later row
 * is read. It is not a run of empty rows: the held row's per-tick effects keep running for the whole
 * tail (a retrigger Qxy re-fires its note every tick, slides D/K/L/E/F and tremolo/vibrato/tremor/
 * arpeggio R/H/U/I/J/G and the volume-column slides, portamento and vibrato keep going, so a pitch
 * slide runs away and a volume slide fades the tail out); tick-0 effects (note delay, fine slides,
 * Bxx, Cxx, Axx, SCx) already fired and are harmless. `stats.heldEffects` lists the running ones.
 * A caller that has the song source gets true empty rows by appending them before compiling. A
 * linear 10 ms fade follows the tail, so the file is endFrame + tailFrames + 10 ms long.
 * libopenmpt stops dead at the last frame with repeat count 0 whatever `play.at_end` says and loops
 * the song from row 0 with any other count, so the tail comes from a second pass over the same
 * module: it renders up to the last frame and, one frame short of it, sets the row to last 65535
 * ticks (the interactive interface's set_current_speed) before the song can end. That is about
 * 21 minutes at 125 BPM, 10 at 255 BPM; a longer tail is refused (RenderError `tail`). The first
 * pass is the render itself, so the audio up to endFrame is what 'fade' renders. `tailSeconds` is
 * ignored by 'fade'.
 *
 * `stats.endFrame` is the musical end: the frame where the order list ends, the same for both
 * modes ('fade' adds libopenmpt's fade of floor(rate / 10) frames after it); null when the render
 * stopped (cap or deadline) before the end. `stats.tailFrames` is the ring-out tail rendered
 * after endFrame, before the final fade (0 for 'fade'). A ring-out cut short by `maxFrames` is
 * `truncated`; one cut by the deadline is `timedOut`; neither gets the final fade (endFrame is
 * still reported when the cut fell in the tail). `stats.heldEffects` is
 * [{ channel, column: 'fx' | 'vol', effect }] (e.g. 'Q02', 'c03'; silenced channels left out but for
 * their global W and T0x/T1x, which act on the channels that sound) for
 * the held row's per-tick effects, [] when it has none, and null when not inspected: 'fade', a cut
 * render, or a module that is not an IT/S3M-style one.
 */
export async function renderModule(bytes, { rate = 48000, maxFrames, deadlineMs = Infinity, solo = null, mute = null, end = 'fade', tailSeconds = 0 } = {}) {
  const start = performance.now();
  if (!Number.isInteger(rate) || rate < 8000 || rate > 192000)
    throw new RenderError('rate', 'rate must be an integer from 8000 to 192000 Hz');
  if (!Number.isInteger(maxFrames) || maxFrames <= 0)
    throw new RenderError('maxFrames', 'maxFrames must be a positive integer');
  if (!(deadlineMs >= 0)) throw new RenderError('deadline', 'deadlineMs must be a number of milliseconds');
  if (end !== 'fade' && end !== 'ring-out') throw new RenderError('end', "end must be 'fade' or 'ring-out'");
  if (end === 'ring-out' && !(typeof tailSeconds === 'number' && Number.isFinite(tailSeconds) && tailSeconds >= 0))
    throw new RenderError('tail', 'tailSeconds must be a finite number of seconds, 0 or more');
  if (solo != null && mute != null) throw new RenderError('channels', 'give solo or mute, not both');
  const soloSet = channelSet(solo, 'solo'), muteSet = channelSet(mute, 'mute');
  if (!(bytes instanceof Uint8Array) || bytes.length === 0) throw new RenderError('module', 'the module is empty');
  const ring = end === 'ring-out';

  const left = new Float32Array(maxFrames), right = new Float32Array(maxFrames);
  const lib = await loadLib();
  let exts = [], leftPtr = 0, rightPtr = 0;
  // A module ready to read: loaded, channels soloed or muted, played once.
  const open = () => {
    const filePtr = lib._malloc(bytes.length);
    lib.HEAPU8.set(bytes, filePtr);
    // The ext module reaches libopenmpt's interactive interface (channel mute, speed), as the player does.
    const ext = lib._openmpt_module_ext_create_from_memory(filePtr, bytes.length, 0, 0, 0, 0, 0, 0, 0);
    lib._free(filePtr);
    if (ext) exts.push(ext); // destroyed in `finally` whatever happens next
    const mod = ext ? lib._openmpt_module_ext_get_module(ext) : 0;
    if (!mod) throw new RenderError('load', 'libopenmpt could not load the module');

    const only = soloSet ?? muteSet;
    if (only) {
      const channels = lib._openmpt_module_get_num_channels(mod);
      for (const c of only) if (c >= channels)
        throw new RenderError('channels', `the module has ${channels} channels (0..${channels - 1}); no channel ${c}`);
      const setMute = interactive(lib, ext, SET_CHANNEL_MUTE);
      if (!setMute) throw new RenderError('channels', 'this libopenmpt build has no channel mute; cannot solo or mute');
      for (let c = 0; c < channels; c++) setMute(ext, c, (soloSet ? !soloSet.has(c) : muteSet.has(c)) ? 1 : 0);
    }
    if (ring) setCtl(lib, mod, 'play.at_end', 'continue');
    lib._openmpt_module_set_repeat_count(mod, 0); // play once
    return { ext, mod };
  };
  try {
    const { mod } = open();
    leftPtr = lib._malloc(4 * CHUNK);
    rightPtr = lib._malloc(4 * CHUNK);
    let frames = 0, truncated = false, timedOut = false, ended = false;
    for (;;) {
      if (frames === maxFrames) {
        // Full: the render is truncated if the module has anything left to play.
        truncated = lib._openmpt_module_read_float_stereo(mod, rate, 1, leftPtr, rightPtr) > 0;
        ended = !truncated;
        break;
      }
      if (performance.now() - start > deadlineMs) { timedOut = true; break; }
      const n = lib._openmpt_module_read_float_stereo(mod, rate, Math.min(CHUNK, maxFrames - frames), leftPtr, rightPtr);
      if (n === 0) { ended = true; break; }
      left.set(lib.HEAPF32.subarray(leftPtr / 4, leftPtr / 4 + n), frames);
      right.set(lib.HEAPF32.subarray(rightPtr / 4, rightPtr / 4 + n), frames);
      frames += n;
    }

    // 'fade' ends with libopenmpt's own fade, floor(rate / 10) frames after the music; ring-out's
    // endFrame is where the music itself stopped. Neither is known when the render did not get there.
    let endFrame = null, tailFrames = 0, heldEffects = null;
    if (ended) endFrame = ring ? frames : Math.max(0, frames - Math.floor(rate / 10));
    if (ring && ended && frames > 0) {
      // The tail: a second pass over the same module, to one frame short of the end, then the last row held.
      const fadeFrames = Math.round(rate * RING_FADE_SECONDS);
      const wanted = Math.round(tailSeconds * rate) + fadeFrames; // frames after the end, fade included
      const goal = Math.min(maxFrames, endFrame + wanted);
      truncated = endFrame + wanted > maxFrames;
      const { ext: ext2, mod: mod2 } = open();
      const setSpeed = interactive(lib, ext2, SET_CURRENT_SPEED);
      if (!setSpeed) throw new RenderError('ring-out', 'this libopenmpt build cannot hold the last row (no set_current_speed)');
      // The module has no frame to give after the song but the one this pass leaves unread: skip to it.
      let skipped = 0;
      while (skipped < endFrame - 1 && !timedOut) {
        if (performance.now() - start > deadlineMs) { timedOut = true; break; }
        const n = lib._openmpt_module_read_float_stereo(mod2, rate, Math.min(CHUNK, endFrame - 1 - skipped), leftPtr, rightPtr);
        if (n === 0) throw new RenderError('ring-out', 'the second pass over the module ended before the first one did');
        skipped += n;
      }
      if (!timedOut && goal > endFrame) {
        // The row is about to be held: say which of its effects will keep running.
        heldEffects = currentRowEffects(lib, mod2, (c) => (soloSet ? !soloSet.has(c) : muteSet?.has(c) ?? false));
        // How long the hold lasts at this tempo: a tail beyond it would end silently short, so refuse it.
        const holdSeconds = (HOLD_TICKS - lib._openmpt_module_get_current_speed(mod2)) * 2.5 / lib._openmpt_module_get_current_tempo2(mod2);
        if ((goal - endFrame) / rate > holdSeconds * 0.99)
          throw new RenderError('tail', `the last row can be held for about ${Math.floor(holdSeconds)} s at this tempo; tailSeconds ${tailSeconds} is too long`);
        setSpeed(ext2, HOLD_TICKS);
        // The unread last frame belongs to the music, which the first pass has rendered: drop it.
        if (lib._openmpt_module_read_float_stereo(mod2, rate, 1, leftPtr, rightPtr) !== 1)
          throw new RenderError('ring-out', 'the second pass over the module ended before the first one did');
        while (frames < goal) {
          if (performance.now() - start > deadlineMs) { timedOut = true; break; }
          const n = lib._openmpt_module_read_float_stereo(mod2, rate, Math.min(CHUNK, goal - frames), leftPtr, rightPtr);
          if (n === 0) break; // the row did not hold; the tail is what there is
          left.set(lib.HEAPF32.subarray(leftPtr / 4, leftPtr / 4 + n), frames);
          right.set(lib.HEAPF32.subarray(rightPtr / 4, rightPtr / 4 + n), frames);
          frames += n;
        }
      }
      // A render that reached its goal (or whose row ran out) ends with the fade; a cut one stops where it is.
      const complete = !truncated && !timedOut;
      const faded = complete ? Math.min(fadeFrames, frames - endFrame) : 0;
      for (let i = 0; i < faded; i++) {
        const gain = 1 - (i + 1) / faded;
        left[frames - faded + i] *= gain;
        right[frames - faded + i] *= gain;
      }
      tailFrames = frames - endFrame - faded;
    }

    let peak = 0, sumSq = 0, clipped = 0;
    for (const buf of [left, right]) {
      for (let i = 0; i < frames; i++) {
        const v = Math.abs(buf[i]);
        if (v > peak) peak = v;
        if (v > 1) clipped++;
        sumSq += buf[i] * buf[i];
      }
    }
    const rms = frames ? Math.sqrt(sumSq / (frames * 2)) : 0;
    return { left: left.subarray(0, frames), right: right.subarray(0, frames), frames, truncated, timedOut, stats: { peak, rms, clipped, endFrame, tailFrames, heldEffects } };
  } catch (e) {
    if (!(e instanceof RenderError)) { libPromise = null; exts = []; leftPtr = rightPtr = 0; }
    throw e instanceof RenderError ? e : new RenderError('wasm', `libopenmpt failed: ${e?.message ?? e}`);
  } finally {
    for (const ext of exts) lib._openmpt_module_ext_destroy(ext);
    if (leftPtr) lib._free(leftPtr);
    if (rightPtr) lib._free(rightPtr);
  }
}
