// AudioWorkletProcessor for Sharp X68000 HBO1 songs: drives engines/x68k/hbo.c + ymfm YM2151
// (4 MHz, 62,500 Hz -> Web Audio sampleRate) inside standalone freestanding WebAssembly.
//
// Messages in:
//   load    { hbo: Uint8Array, loopMode: 'loop' | 'once' }
//   mute    { mask: number }       // 8-bit mask, bit c = 1 mutes OPM channel c
//   loop    { loopMode: 'loop' | 'once' }
//   pause | unpause | stop
//
// loopMode 'once' ends a looping song the next time it reaches its loop point: counted from the
// load, or from the moment 'once' was asked for if the song had already gone round.
//
// Messages out:
//   loaded  { channels, patches, isLooping }
//   pos     { pos, loops, ticks, channels, nb, levels, pans, notes, algs }
//   ended
//   err     { val, load }

class HboYm2151Processor extends AudioWorkletProcessor {
  constructor(options) {
    super();
    this.ready = false;
    try {
      const wasmBytes = options?.processorOptions?.wasm;
      const mod = wasmBytes instanceof WebAssembly.Module
        ? wasmBytes
        : new WebAssembly.Module(wasmBytes);
      this.w = new WebAssembly.Instance(mod, {}).exports;
      this.ready = true;
    } catch (err) {
      this.port.postMessage({ cmd: 'err', val: String(err?.message || err), load: false });
    }
    this.playing = false;
    this.isLooping = false;
    this.loopMode = 'loop';
    this.loopBase = 0; // the song's loop count when 'once' began to apply
    this.mask = 0;
    this.samples = 0;
    this.quantaSincePos = 0;
    this.port.onmessage = (e) => this.command(e.data);
  }

  command({ cmd, val }) {
    if (!this.ready) {
      return this.port.postMessage({ cmd: 'err', val: 'wasm init failed', load: cmd === 'load' });
    }
    const w = this.w;
    if (cmd === 'load') {
      this.playing = false;
      const fail = (why) => this.port.postMessage({ cmd: 'err', val: why, load: true });
      const data = val?.hbo instanceof Uint8Array ? val.hbo : new Uint8Array(val?.hbo || 0);
      if (data.length === 0 || data.length > w.hbo_wasm_file_max()) {
        return fail('invalid HBO size');
      }
      new Uint8Array(w.memory.buffer, w.hbo_wasm_file(), data.length).set(data);
      if (w.hbo_wasm_load(data.length) !== 0) {
        return fail('not a valid HBO1 file');
      }
      w.hbo_wasm_set_mute(this.mask);
      this.isLooping = w.hbo_wasm_is_looping() !== 0;
      if (val?.loopMode) this.loopMode = val.loopMode === 'once' ? 'once' : 'loop';
      this.loopBase = 0;
      this.samples = 0;
      this.quantaSincePos = 0;
      this.playing = true;
      this.port.postMessage({
        cmd: 'loaded',
        channels: w.hbo_wasm_channels(),
        patches: w.hbo_wasm_patches(),
        isLooping: this.isLooping,
      });
    } else if (cmd === 'mute') {
      this.mask = (val?.mask ?? 0) & 0xFF;
      w.hbo_wasm_set_mute(this.mask);
    } else if (cmd === 'loop') {
      const next = val?.loopMode === 'once' ? 'once' : 'loop';
      if (next === 'once' && this.loopMode !== 'once') this.loopBase = w.hbo_wasm_loops();
      this.loopMode = next;
    } else if (cmd === 'pause') {
      this.playing = false;
    } else if (cmd === 'unpause') {
      this.playing = true;
    } else if (cmd === 'stop') {
      this.playing = false;
      this.samples = 0;
      w.hbo_wasm_stop();
    }
  }

  postTelemetry() {
    const w = this.w;
    const levels = new Array(8);
    const pans = new Array(8);
    const notes = new Array(8);
    const algs = new Array(8);
    for (let c = 0; c < 8; c++) {
      levels[c] = w.hbo_wasm_ch_level(c);
      pans[c] = w.hbo_wasm_ch_pan(c);
      notes[c] = w.hbo_wasm_ch_note(c);
      algs[c] = w.hbo_wasm_ch_alg(c);
    }
    this.port.postMessage({
      cmd: 'pos',
      pos: this.samples / sampleRate,
      loops: w.hbo_wasm_loops(),
      ticks: w.hbo_wasm_ticks(),
      channels: w.hbo_wasm_channels(),
      nb: w.hbo_wasm_nb(),
      levels,
      pans,
      notes,
      algs,
    });
  }

  process(_inputs, outputs) {
    const out = outputs[0];
    if (!out || !out.length) return true;
    const n = out[0].length;
    if (!this.ready || !this.playing) {
      for (const ch of out) ch.fill(0);
      return true;
    }

    const w = this.w;
    const alive = w.hbo_wasm_render(n, sampleRate);
    const left = new Float32Array(w.memory.buffer, w.hbo_wasm_out_l(), n);
    const right = new Float32Array(w.memory.buffer, w.hbo_wasm_out_r(), n);
    out[0].set(left);
    if (out.length > 1) out[1].set(right);

    this.samples += n;
    this.quantaSincePos++;

    // The engine counts loops in a byte: the difference is taken in a byte too.
    const reachedLoop = this.isLooping && this.loopMode === 'once' && ((w.hbo_wasm_loops() - this.loopBase) & 0xFF) >= 1;
    if (!alive || reachedLoop) {
      this.playing = false;
      this.postTelemetry();
      this.port.postMessage({ cmd: 'ended' });
      return true;
    }

    // ~30 Hz telemetry at 48 kHz (12 * 128 = 1536 samples = 32 ms).
    if (this.quantaSincePos >= 12) {
      this.quantaSincePos = 0;
      this.postTelemetry();
    }
    return true;
  }
}

registerProcessor('hbo-ym2151-processor', HboYm2151Processor);
