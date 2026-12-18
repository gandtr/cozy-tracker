#!/usr/bin/env node
/**
 * The MCP server's worker: run by tools/mcp-server.js as a child process (so a timeout can stop
 * it), never by hand. One argument, a JSON object; prints one JSON object on stdout. Every path
 * in it is absolute and already vetted by the server; the working directory is the workspace. The
 * worker writes only into the staging paths it is given; the server moves results into place.
 *
 *   { "op": "render", "input", "label", "wav": <staging file>|null, "rate", "solo", "mute", "maxSeconds", "deadlineMs" }
 *     A song (.json) is compiled in memory as json2it compiles it; a module is read as it is.
 *     tools/render-core.js renders (the libopenmpt the player uses), tools/loudness.js measures.
 *   { "op": "loudness", "cues": [{ "file", "label" }], "target", "tolerance", "rate", "maxSeconds", "deadlineMs" }
 *     As `cozy-loudness --json`, with every module render counted against one audio budget.
 *   { "op": "import", "input", "manifest": <file>|null, "samplesDir": <relative>|null, "stage": <dir>, "output": <relative> }
 *     As `cozy-it2json`: the song and its WAVs are written into `stage`.
 *   { "op": "player", "input", "label", "stage", "deadlineMs" }
 *     For the player panel (tools/mcp-app.js): a song compiled in memory (or a module as it is), its
 *     structure (no cells); the module is written to `stage`.
 *   { "op": "player-page", "input" (a module in staging), "label", "pattern", "from", "budget" }
 *     One page of one pattern's cells, from row `from`, up to `budget` characters of JSON.
 *   { "op": "player-pcm", "input" (a module in staging), "label", "stage", "rate", "maxSeconds", "deadlineMs", "mute"? }
 *     The player's fallback render: mono 16-bit little-endian PCM and a row timeline, written to `stage`.
 *     `mute` lists zero-based channels rendered silent (the panel's mute and solo), as render does.
 */
import fs from 'node:fs';
import path from 'node:path';
import { renderModule, RenderError, loadLib, interactive, SET_CHANNEL_MUTE } from './render-core.js';
import { measureLoudness } from './loudness.js';
import { encodeWav } from './listen-render.js';
import { compileSong } from './listen-core.js';
import { compareCues, formatTable } from './loudness.js';
import { readWav, readWavHeader } from './wav.js';
import { itToSong, floatWav } from './it2json.js';
import { songText, report } from './it2json-core.js';

const fail = (message) => { process.stdout.write(JSON.stringify({ error: message })); process.exitCode = 1; };

/** A module's bytes: a song (.json) compiled in memory, a module as it is. { bytes, compiled, song } or { error }. */
function moduleOf(job, refusal) {
  const bytesIn = new Uint8Array(fs.readFileSync(job.input));
  if (!/\.json$/i.test(job.input)) return { bytes: bytesIn, compiled: false, song: null };
  let song;
  try { song = JSON.parse(Buffer.from(bytesIn).toString('utf8')); } catch (e) { return { error: `${job.label}: not JSON: ${e.message}` }; }
  let c;
  try { c = compileSong(song); } catch (e) { return { error: `${job.label}: ${e.message}` }; }
  if (c.kind !== 'it') return { error: `${job.label} is a SID song: build it with build_song (format sid); ${refusal}` };
  return { bytes: c.bytes, compiled: true, song };
}

async function render(job) {
  const m0 = moduleOf(job, 'render_song renders Impulse Tracker and other modules libopenmpt plays');
  if (m0.error) return fail(m0.error);
  const { bytes, compiled } = m0;
  const rate = job.rate;
  let r;
  try {
    r = await renderModule(bytes, { rate, maxFrames: Math.round(job.maxSeconds * rate), deadlineMs: job.deadlineMs,
      solo: job.solo ? new Set(job.solo) : null, mute: job.mute ? new Set(job.mute) : null });
  } catch (e) {
    if (!(e instanceof RenderError)) throw e;
    return fail(e.code === 'load' ? `libopenmpt could not load ${job.label}` : `${job.label}: ${e.message}`);
  }
  const { left, right, frames, truncated, timedOut, stats } = r;
  const db = (x) => (x > 0 ? Math.round(2000 * Math.log10(x)) / 100 : null);
  const loud = measureLoudness([left, right], rate);
  const fin = (x) => (Number.isFinite(x) ? Math.round(x * 100) / 100 : null);
  const out = {
    compiledInMemory: compiled,
    seconds: Math.round((frames / rate) * 1000) / 1000,
    rate,
    frames,
    peak: Math.round(stats.peak * 10000) / 10000,
    peakDbfs: db(stats.peak),
    rms: Math.round(stats.rms * 100000) / 100000,
    rmsDbfs: db(stats.rms),
    clippedSamples: stats.clipped,
    loudness: {
      status: loud.status,
      integratedLufs: fin(loud.integrated),
      shortTermMaxLufs: fin(loud.shortTermMax),
      truePeakDbtp: fin(loud.truePeak),
    },
    truncated: Boolean(truncated),
    timedOut: Boolean(timedOut),
    wav: null,
  };
  if (job.wav) {
    const data = encodeWav({ left, right, frames }, { rate });
    fs.writeFileSync(job.wav, data, { flag: 'wx' });
    out.wav = { bytes: data.length };
  }
  process.stdout.write(JSON.stringify(out));
}

async function loudness(job) {
  const begun = performance.now();
  const { rate } = job;
  let left = job.maxSeconds, rendered = 0;
  const cues = [];
  for (const { file, label } of job.cues) {
    const failed = (error) => cues.push({ name: label, status: 'error', error, seconds: null, integrated: -Infinity, momentaryMax: -Infinity,
      shortTermMax: -Infinity, range: null, truePeak: -Infinity, samplePeak: -Infinity, gatedBlocks: 0, blocks: 0 });
    let bytes = new Uint8Array(fs.readFileSync(file));
    const riff = bytes.length >= 12 && String.fromCharCode(...bytes.subarray(0, 4)) === 'RIFF' && String.fromCharCode(...bytes.subarray(8, 12)) === 'WAVE';
    let measured, note = null;
    try {
      if (riff) {
        readWavHeader(bytes);
        const { samplerate, channels } = readWav(bytes);
        bytes = null;
        measured = measureLoudness(channels, samplerate);
      } else {
        if (left <= 0) { failed(`not measured: the call's audio budget of ${job.maxSeconds} s was used up`); continue; }
        const r = await renderModule(bytes, { rate, maxFrames: Math.max(1, Math.floor(left * rate)), deadlineMs: Math.max(0, job.deadlineMs - (performance.now() - begun)) });
        left -= r.frames / rate;
        rendered += r.frames / rate;
        if (r.truncated) note = `stopped at the call's audio budget of ${job.maxSeconds} s; the module plays on, so these numbers cover only the start`;
        if (r.timedOut) note = 'stopped at the wall clock; these numbers cover only the start';
        measured = measureLoudness([r.left, r.right], rate);
      }
    } catch (e) {
      failed(e instanceof RenderError && e.code === 'load' ? 'not a WAV, and libopenmpt could not load it as a module' : riff ? `WAV: ${e.message}` : e.message);
      continue;
    }
    cues.push({ name: label, ...measured, ...(note ? { note } : {}) });
  }
  const result = compareCues(cues, { target: job.target ?? null, tolerance: job.tolerance ?? 2 });
  const finite = (_, v) => (typeof v === 'number' && !Number.isFinite(v) ? null : v); // JSON has no -Infinity
  process.stdout.write(JSON.stringify({ result: JSON.parse(JSON.stringify(result, finite)), table: formatTable(result), renderedSeconds: Math.round(rendered * 1000) / 1000 }));
}

function importModule(job) {
  const bytes = fs.readFileSync(job.input);
  let manifest;
  if (job.manifest) {
    manifest = JSON.parse(fs.readFileSync(job.manifest, 'utf8'));
    if (manifest === null || typeof manifest !== 'object' || Array.isArray(manifest)) manifest = undefined;
  }
  const { song, warnings, wavs } = itToSong(bytes, { samplesDir: job.samplesDir ?? undefined, manifest });
  const staged = wavs.map((w, i) => {
    const file = path.join(job.stage, `${i}.wav`);
    fs.writeFileSync(file, floatWav(w.pcm, w.samplerate), { flag: 'wx' });
    return { staged: file, dest: w.file.split(path.sep).join('/') };
  });
  const songFile = path.join(job.stage, 'song.json');
  fs.writeFileSync(songFile, songText(song), { flag: 'wx' });
  const ch = Math.max(...song.patterns.map((p) => p.channels.length));
  const summary = `${job.output} (${song.samples.length} samples${wavs.length ? ` as WAVs in ${job.samplesDir}` : ''}, ${song.patterns.length} patterns, ${ch} channels, order length ${song.order.length}${manifest ? ', adaptive manifest from the module\'s .cozy.json' : ''})`;
  process.stdout.write(JSON.stringify({ song: songFile, wavs: staged, report: `${summary}\n${report(warnings)}` }));
}

// ---- the player panel (tools/mcp-app.js) ----

/** A libopenmpt module from bytes, with a cleanup; throws RenderError-like errors as text. */
async function openModule(bytes) {
  const lib = await loadLib();
  const ptr = lib._malloc(bytes.length);
  lib.HEAPU8.set(bytes, ptr);
  const mod = lib._openmpt_module_create_from_memory(ptr, bytes.length, 0, 0, 0);
  lib._free(ptr);
  return { lib, mod, close: () => { if (mod) lib._openmpt_module_destroy(mod); } };
}

/**
 * The same through libopenmpt's ext interface, with the channels in `mute` silenced by its
 * interactive interface (as render-core.js and the player's worklet mute them). { lib, mod, close, error? }.
 */
async function openModuleMuted(bytes, mute) {
  const lib = await loadLib();
  const ptr = lib._malloc(bytes.length);
  lib.HEAPU8.set(bytes, ptr);
  const ext = lib._openmpt_module_ext_create_from_memory(ptr, bytes.length, 0, 0, 0, 0, 0, 0, 0);
  lib._free(ptr);
  const mod = ext ? lib._openmpt_module_ext_get_module(ext) : 0;
  const close = () => { if (ext) lib._openmpt_module_ext_destroy(ext); };
  if (!mod) return { lib, mod, close };
  const channels = lib._openmpt_module_get_num_channels(mod);
  const bad = mute.find((c) => !(Number.isInteger(c) && c >= 0 && c < channels));
  if (bad !== undefined) return { lib, mod, close, error: `the module has ${channels} channels (0..${channels - 1}); cannot mute ${bad}` };
  const setMute = interactive(lib, ext, SET_CHANNEL_MUTE);
  if (!setMute) return { lib, mod, close, error: 'this libopenmpt build has no channel mute' };
  for (const c of mute) setMute(ext, c, 1);
  return { lib, mod, close };
}

const cstr = (lib, ptr) => { const s = lib.UTF8ToString(ptr); lib._openmpt_free_string(ptr); return s; };
function metadata(lib, mod, key) {
  const k = lib._malloc(key.length + 1);
  for (let i = 0; i < key.length; i++) lib.HEAP8[k + i] = key.charCodeAt(i);
  lib.HEAP8[k + key.length] = 0;
  const s = cstr(lib, lib._openmpt_module_get_metadata(mod, k));
  lib._free(k);
  return s;
}

/** A tracker cell, fixed width: note, instrument, volume column, effect ("C-5 01 v40 J37", "... .. ... ..."); the
 * note, instrument and effect as libopenmpt formats them (instrument and effect parameter in hex). */
function cell(lib, mod, p, r, c) {
  const part = (cmd) => cstr(lib, lib._openmpt_module_format_pattern_row_channel_command(mod, p, r, c, cmd)).trim();
  const pad = (text, width) => (text && !/^\.+$/.test(text) ? text.padEnd(width) : '.'.repeat(width));
  // The volume column in decimal, as the song JSON writes it (v40) and trackers show it; libopenmpt formats it in hex.
  const volFx = part(2);
  const vol = volFx && !/^\.+$/.test(volFx) ? volFx + String(lib._openmpt_module_get_pattern_row_channel_command(mod, p, r, c, 4)).padStart(2, '0') : '';
  return [pad(part(0), 3), pad(part(1), 2), pad(vol, 3), pad(part(3) + part(5), 3)].join(' ');
}

async function player(job) {
  const m0 = moduleOf(job, 'the player plays what libopenmpt plays (Impulse Tracker and other modules)');
  if (m0.error) return fail(m0.error);
  const { lib, mod, close } = await openModule(m0.bytes);
  if (!mod) return fail(`libopenmpt could not load ${job.label}`);
  try {
    const begun = performance.now();
    const channels = lib._openmpt_module_get_num_channels(mod);
    const names = m0.song?.channelnames ?? {};
    const channelNames = Array.from({ length: channels }, (_, c) => {
      const fromSong = typeof names[c] === 'string' ? names[c] : '';
      return fromSong || cstr(lib, lib._openmpt_module_get_channel_name(mod, c)) || `Ch ${c + 1}`;
    });
    // The structure only: cells are formatted a page at a time (player-page), so this costs the same for any size of module.
    const rows = Array.from({ length: lib._openmpt_module_get_num_patterns(mod) }, (_, p) => lib._openmpt_module_get_pattern_num_rows(mod, p));
    if (performance.now() - begun > job.deadlineMs) return fail(`${job.label}: stopped at the wall clock while reading its structure`);
    const orders = Array.from({ length: lib._openmpt_module_get_num_orders(mod) }, (_, i) => lib._openmpt_module_get_order_pattern(mod, i));
    const seconds = Math.round(lib._openmpt_module_get_duration_seconds(mod) * 1000) / 1000;
    const model = { title: metadata(lib, mod, 'title') || m0.song?.title || '', format: metadata(lib, mod, 'type'), seconds, channels, channelNames, rows, orders };
    const file = path.join(job.stage, 'module.bin');
    fs.writeFileSync(file, m0.bytes, { flag: 'wx' });
    process.stdout.write(JSON.stringify({ model, module: file }));
  } finally { close(); }
}

/** One page of a pattern's cells from row `from`: rows until `budget` characters of JSON (at least one row). */
async function playerPage(job) {
  const { lib, mod, close } = await openModule(new Uint8Array(fs.readFileSync(job.input)));
  if (!mod) return fail(`libopenmpt could not load ${job.label}`);
  try {
    const channels = lib._openmpt_module_get_num_channels(mod);
    if (job.pattern >= lib._openmpt_module_get_num_patterns(mod)) return fail(`no pattern ${job.pattern}`);
    const total = lib._openmpt_module_get_pattern_num_rows(mod, job.pattern);
    if (job.from > total) return fail(`pattern ${job.pattern} has ${total} rows`);
    const cells = [];
    let r = job.from, used = 0;
    while (r < total) {
      const row = Array.from({ length: channels }, (_, c) => cell(lib, mod, job.pattern, r, c));
      const size = JSON.stringify(row).length;
      if (cells.length && used + size > job.budget) break;
      cells.push(row); used += size; r++;
    }
    process.stdout.write(JSON.stringify({ rows: total, from: job.from, next: r < total ? r : null, cells }));
  } finally { close(); }
}

async function playerPcm(job) {
  const bytes = new Uint8Array(fs.readFileSync(job.input));
  const mute = Array.isArray(job.mute) ? job.mute : [];
  const { lib, mod, close, error } = mute.length ? await openModuleMuted(bytes, mute) : await openModule(bytes);
  if (!mod) { close(); return fail(`libopenmpt could not load ${job.label}`); }
  if (error) { close(); return fail(`${job.label}: ${error}`); }
  const STEP = 256; // frames per read: the timeline's resolution (about 12 ms at 22,050 Hz)
  const ptr = lib._malloc(4 * STEP);
  try {
    const begun = performance.now();
    lib._openmpt_module_set_repeat_count(mod, 0); // once through, as render_song
    const max = Math.round(job.maxSeconds * job.rate);
    const pcm = Buffer.alloc(max * 2); // signed 16-bit little-endian, written as such
    const timeline = [];
    let frames = 0, truncated = false, timedOut = false, last = '';
    for (;;) {
      if (performance.now() - begun > job.deadlineMs) { timedOut = true; break; }
      const order = lib._openmpt_module_get_current_order(mod), row = lib._openmpt_module_get_current_row(mod);
      const at = `${order}:${row}`;
      if (at !== last) { timeline.push([frames, order, lib._openmpt_module_get_current_pattern(mod), row]); last = at; }
      if (frames >= max) { truncated = lib._openmpt_module_read_float_mono(mod, job.rate, 1, ptr) > 0; break; }
      const n = lib._openmpt_module_read_float_mono(mod, job.rate, Math.min(STEP, max - frames), ptr);
      if (n === 0) break;
      const f = lib.HEAPF32.subarray(ptr / 4, ptr / 4 + n);
      for (let i = 0; i < n; i++) pcm.writeInt16LE(Math.max(-32768, Math.min(32767, Math.round(f[i] * 32767))), 2 * (frames + i));
      frames += n;
    }
    const out = pcm.subarray(0, frames * 2);
    const pcmFile = path.join(job.stage, 'pcm.s16'), tlFile = path.join(job.stage, 'timeline.json');
    fs.writeFileSync(pcmFile, out, { flag: 'wx' });
    fs.writeFileSync(tlFile, JSON.stringify(timeline), { flag: 'wx' });
    process.stdout.write(JSON.stringify({ frames, truncated, timedOut, pcm: pcmFile, timeline: tlFile }));
  } finally { lib._free(ptr); close(); }
}

const job = (() => { try { return JSON.parse(process.argv[2] ?? ''); } catch { return null; } })();
const OPS = { render, loudness, import: importModule, player, 'player-page': playerPage, 'player-pcm': playerPcm };
if (!job || !Object.hasOwn(OPS, job.op)) fail('mcp-worker: expected one JSON argument with op render, loudness, import, player, player-page or player-pcm');
else {
  try { await OPS[job.op](job); } catch (e) { fail(e.message); }
}
