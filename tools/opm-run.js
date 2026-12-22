// Runs an HBO1 song on the X68000 page's engine under Node: player/vendor/ymfm/hbo-ym2151.wasm is the player core
// (engines/x68k/hbo.c) on ymfm's YM2151 at 4 MHz, with the MSM6258's ADPCM mixed in. The wasm is committed, so
// this needs no compiler. Nothing is played aloud.
import fs from 'fs';

const WASM = new URL('../player/vendor/ymfm/hbo-ym2151.wasm', import.meta.url);
/** The YM2151's own sample rate at 4 MHz (clock / 64): rendering at it resamples nothing. */
export const CHIP_RATE = 62500;
const RENDER_MAX = 2048;   // frames a call (OUT_MAX in vendor/ymfm/wasm/hbo_wasm.cpp)

/** A fresh instance of the engine. */
export async function loadOpm() {
  const { instance } = await WebAssembly.instantiate(fs.readFileSync(WASM));
  return instance.exports;
}

/** Loads an HBO1 file and starts it at its first tick. */
export function loadSong(w, hbo) {
  if (hbo.length > w.hbo_wasm_file_max()) throw new Error(`the song is ${hbo.length} bytes; the engine holds ${w.hbo_wasm_file_max()}`);
  new Uint8Array(w.memory.buffer, w.hbo_wasm_file(), hbo.length).set(hbo);
  if (w.hbo_wasm_load(hbo.length)) throw new Error('the engine rejected the file: not an HBO1 song it can play');
}

/**
 * Renders `seconds` of the song at `rate` Hz, calling block(left, right, n, at) for each run of n frames (Float32
 * views into the engine's memory, valid during the call; at: frames before it). A song that plays once is silent
 * after its release tail. Returns { frames, ended }: ended once such a song and its tail are over.
 */
export function renderBlocks(w, hbo, { seconds, rate = CHIP_RATE }, block) {
  const total = Math.round(seconds * rate);
  if (!(Number.isInteger(total) && total >= 0)) throw new Error(`cannot render ${seconds} seconds`);
  if (!(Number.isInteger(rate) && rate >= 8000 && rate <= 192000)) throw new Error(`cannot render at ${rate} Hz`);
  loadSong(w, hbo);
  let frames = 0, ended = false;
  while (frames < total) {
    const n = Math.min(RENDER_MAX, total - frames);
    if (!w.hbo_wasm_render(n, rate)) ended = true;
    block(new Float32Array(w.memory.buffer, w.hbo_wasm_out_l(), n), new Float32Array(w.memory.buffer, w.hbo_wasm_out_r(), n), n, frames);
    frames += n;
  }
  return { frames, ended };
}

/** Renders to { left, right, frames, ended, peak }: Float32Arrays in -1..1 (the engine clamps there). */
export function renderOpmPcm(w, hbo, { seconds, rate = CHIP_RATE }) {
  const total = Math.max(0, Math.round(seconds * rate) || 0), left = new Float32Array(total), right = new Float32Array(total);
  let peak = 0;
  const r = renderBlocks(w, hbo, { seconds, rate }, (l, rr, n, at) => {
    left.set(l, at); right.set(rr, at);
    for (let i = 0; i < n; i++) peak = Math.max(peak, Math.abs(l[i]), Math.abs(rr[i]));
  });
  return { left, right, peak, ...r };
}

/** Renders to a WAV file's bytes (stereo, 16-bit, `rate` Hz) and the peak (1: the engine's clamp). */
export function renderWav(w, hbo, { seconds, rate = CHIP_RATE }) {
  const total = Math.max(0, Math.round(seconds * rate) || 0), out = Buffer.alloc(44 + 4 * total);
  let peak = 0;
  const pcm = (v) => Math.max(-32768, Math.min(32767, Math.round(v * 32768)));
  const { ended } = renderBlocks(w, hbo, { seconds, rate }, (l, r, n, at) => {
    for (let i = 0; i < n; i++) {
      out.writeInt16LE(pcm(l[i]), 44 + 4 * (at + i));
      out.writeInt16LE(pcm(r[i]), 46 + 4 * (at + i));
      peak = Math.max(peak, Math.abs(l[i]), Math.abs(r[i]));
    }
  });
  out.write('RIFF', 0); out.writeUInt32LE(36 + 4 * total, 4); out.write('WAVEfmt ', 8);
  out.writeUInt32LE(16, 16); out.writeUInt16LE(1, 20); out.writeUInt16LE(2, 22);   // PCM, stereo
  out.writeUInt32LE(rate, 24); out.writeUInt32LE(4 * rate, 28); out.writeUInt16LE(4, 32); out.writeUInt16LE(16, 34);
  out.write('data', 36); out.writeUInt32LE(4 * total, 40);
  return { wav: out, peak, ended, seconds: total / rate };
}
