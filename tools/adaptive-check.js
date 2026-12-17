#!/usr/bin/env node
/**
 * adaptive-check — exercise an adaptive song the way a game would, and report what it found.
 *
 * Usage: node tools/adaptive-check.js <song.json | module.it [manifest.cozy.json]> [options]
 *
 * It renders, through the web runtime's own section scheduler (player/adaptive-sections.js, the
 * code tools/hosted/route.js renders routes with):
 *  - every section at every distinct intensity level (one pass each): length, peak, RMS, clipping,
 *    silence;
 *  - each section's orders, timed by the renderer: the longest is the worst wait between a
 *    transitionTo() and the change, which happens when the playing order ends;
 *  - each section's own wrap (its last order back to its first) and transitions between sections,
 *    direct and through bridges (renderRoute), with the level on each side of the seam and the
 *    step at the seam sample;
 *  - the structure: orders in no section, sections nothing reaches, first rows that leave a
 *    channel ringing (adaptiveNotes), a loop that names no section.
 * docs/adaptive-check.md explains each check, its thresholds and what it cannot tell you.
 * Nothing is played aloud: the report measures, it does not judge the music.
 */
import fs from 'fs';
import path from 'path';
import { parseArgs } from 'util';
import itwriter from '../vendor/itwriter/index.js';
import { SectionScheduler, SectionRenderer, libopenmptRows } from '../player/adaptive-sections.js';
import { RenderError, loadLib, dropLib, interactive, setCtl, SET_CHANNEL_MUTE } from './render-core.js';
import { renderRoute } from './hosted/route.js';
import { manifestOf, adaptiveNotes } from './hosted/adaptive.js';
import { resolveSample, ROOT } from './resolve-sample.js';
import { assertSong } from './validate-song.js';
import { itToSong } from './it2json.js';
import { isMain, outputClash, songSampleFiles } from './cli.js';

const QUANTUM = 128; // the AudioWorklet render quantum, as the worklet and renderRoute render

/** Defaults for checkAdaptive's options (docs/adaptive-check.md explains each). */
export const DEFAULTS = Object.freeze({
  rate: 48000,
  silenceDb: -70, // a pass whose RMS is below this is effectively silent
  jumpDb: 12, // a level change across a seam larger than this is flagged
  seamMs: 50, // the window on each side of a seam the level is measured over
  clickMin: 0.05, // a discontinuity at the seam sample at least this large (full scale 1) ...
  clickRatio: 4, // ... and this many times the largest within a millisecond around it is a click
  maxWait: null, // seconds: a section whose longest order is longer fails (null: report only)
  // Audio rendered for transitions, in seconds, before the rest are skipped. Rendering runs at
  // roughly 400-500x real time on synth songs (measured on demos/iron_lantern.it: 742 s of audio in
  // 1.5 s), so 30 minutes of audio is a few seconds of work; the wall clock bounds the rest.
  maxSeconds: 1800,
  maxWallSeconds: 120, // wall clock for the whole check, before the rest is skipped
  maxPassSeconds: 300, // a section pass that has not wrapped by then is reported as endless
  via: [], // extra bridge sections, beside those the name rule finds
});

/** The rule a section is taken as a bridge by: its name, or the part after the last ':', starts with bridge or to_. */
export const BRIDGE_RULE = 'a section whose name, or the part after its last ":", starts with "bridge" or "to_" (any case), plus every --via section';
export const isBridgeName = (name) => /^(bridge|to_)/i.test(name.slice(name.lastIndexOf(':') + 1));

/** An input the check cannot run on (a usage or input error, exit 2 in the CLI). */
export class InputError extends Error {
  constructor(message) {
    super(message);
    this.name = 'InputError';
  }
}

const object = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const dB = (x) => (x > 0 ? 20 * Math.log10(x) : -Infinity);
const round = (x, n = 3) => (Number.isFinite(x) ? Math.round(x * 10 ** n) / 10 ** n : x);

/**
 * The module bytes, manifest and (when it can be read) song data of an input: a song object
 * (compiled in memory as json2it compiles it) or { bytes, manifest } (a module and its sidecar).
 */
function prepare(input) {
  if (input?.bytes !== undefined) {
    const bytes = input.bytes instanceof Uint8Array ? input.bytes : null;
    if (!bytes || !bytes.length) throw new InputError('the module is empty');
    const manifest = input.manifest;
    if (!object(manifest) || !object(manifest.sections)) throw new InputError('the manifest has no sections object');
    if (manifest.layers !== undefined && !Array.isArray(manifest.layers)) throw new InputError('the manifest\'s layers is not an array');
    for (const [name, r] of Object.entries(manifest.sections))
      if (!Array.isArray(r) || r.length !== 2 || !Number.isInteger(r[0]) || !Number.isInteger(r[1]) || r[0] < 0 || r[0] > r[1])
        throw new InputError(`the manifest's section ${JSON.stringify(name)} is not [first, last] order positions`);
    for (const [i, l] of (manifest.layers ?? []).entries())
      if (!object(l) || !Array.isArray(l.channels) || !l.channels.every(Number.isInteger) || typeof (l.above ?? 0) !== 'number')
        throw new InputError(`the manifest's layer ${i} is not { name, channels, above }`);
    let song = null;
    try { song = itToSong(bytes).song; } catch { /* not an IT module itwriter's reader takes: no song data */ }
    return { bytes, manifest, song, title: song?.title ?? null };
  }
  if (!object(input)) throw new InputError('expected a song object or { bytes, manifest }');
  const song = structuredClone(input);
  try { assertSong(song); } catch (e) { throw new InputError(e.message); }
  let manifest;
  try { manifest = manifestOf(song); } catch (e) { throw new InputError(e.message); }
  if (!manifest) throw new InputError('the song has no adaptive block');
  let compiled;
  try {
    compiled = { ...song, samples: (song.samples ?? []).map(resolveSample) };
    assertSong(compiled);
  } catch (e) { throw new InputError(`the song does not compile: ${e.message}`); }
  return { bytes: new Uint8Array(itwriter(compiled)), manifest, song, title: song.title ?? null };
}

// The channels that can sound in the section [first, last] (null without song data): a channel with
// a note in it, or one that sounds elsewhere in the song and is not cut (^^ or SCx) on the section's
// first row, since a seek rebuilds the voices the song would have there. Only these decide whether
// two intensity levels sound different in the section.
function sectionChannels(song, first, last) {
  if (!song) return null;
  const note = (ev) => typeof ev?.note === 'string' && ev.note !== '==' && ev.note !== '^^';
  const cut = (ev) => ev?.note === '^^' || /^SC/i.test(ev?.fx ?? '');
  const inside = new Set(), outside = new Set();
  song.order.forEach((p, o) => {
    for (const [c, ch] of (song.patterns?.[p]?.channels ?? []).entries())
      if (Object.values(ch ?? {}).some(note)) (o >= first && o <= last ? inside : outside).add(c);
  });
  const opening = song.patterns?.[song.order[first]]?.channels ?? [];
  for (const c of outside) if (!cut(opening[c]?.[0])) inside.add(c);
  return inside;
}

// The channels muted at `level`, as CozyAdaptive#setIntensity (and renderRoute) leaves them: layers in
// manifest order, a layer sounding at level >= above, a later layer's word on a channel winning.
function mutedAt(layers, level, channels) {
  const muted = new Set();
  for (const layer of layers) {
    const active = level >= (layer.above ?? 0);
    for (const ch of layer.channels) if (ch < channels) (active ? muted.delete(ch) : muted.add(ch));
  }
  return muted;
}

// A Float32 pair that grows as frames arrive.
class Audio {
  constructor(frames) {
    this.left = new Float32Array(frames);
    this.right = new Float32Array(frames);
    this.frames = 0;
  }
  append(heap, leftPtr, rightPtr, n) {
    if (this.frames + n > this.left.length) {
      const size = Math.max(this.frames + n, this.left.length * 2);
      for (const k of ['left', 'right']) { const a = new Float32Array(size); a.set(this[k].subarray(0, this.frames)); this[k] = a; }
    }
    this.left.set(heap.subarray(leftPtr / 4, leftPtr / 4 + n), this.frames);
    this.right.set(heap.subarray(rightPtr / 4, rightPtr / 4 + n), this.frames);
    this.frames += n;
  }
}

/** The order count and channel count libopenmpt reads from the module. */
async function moduleShape(bytes) {
  const lib = await loadLib();
  const ptr = lib._malloc(bytes.length);
  lib.HEAPU8.set(bytes, ptr);
  const mod = lib._openmpt_module_create_from_memory2(ptr, bytes.length, 0, 0, 0, 0, 0, 0, 0);
  lib._free(ptr);
  if (!mod) throw new InputError('libopenmpt could not load the module');
  try {
    return { orders: lib._openmpt_module_get_num_orders(mod), channels: lib._openmpt_module_get_num_channels(mod) };
  } finally {
    lib._openmpt_module_destroy(mod);
  }
}

/**
 * One pass of section `name`, started the way a game starts it (a jump: a seek to its first row),
 * with `muted` channels muted, then `tailFrames` more after it wraps to its own start (the seek the
 * runtime makes when a section loops). The audible module and the muted probe are set up as
 * tools/hosted/route.js sets them up (the worklet's settings), and rendered in the worklet's
 * 128-frame quanta through SectionRenderer.
 *
 * The order ends come from the scheduler itself: SectionScheduler#_orderEnded is wrapped on this
 * instance (it decides whether a new row ends the playing order, counting pattern loops), and
 * SectionRenderer#_late marks the ends found after a chunk rather than on their frame. Both are
 * internal to player/adaptive-sections.js; the tests fail if they change.
 *
 * Returns { audio, endFrame (the wrap's frame; null when the pass did not end within maxFrames),
 * wrapExact, ends: [{ order, frame, exact }] (each order end of the pass, the wrap's included),
 * timedOut }.
 */
async function renderPass(bytes, sections, name, muted, { rate, maxFrames, tailFrames, deadline }) {
  const begun = performance.now();
  const lib = await loadLib();
  let exts = [], leftPtr = 0, rightPtr = 0, renderer = null;
  const open = () => {
    const filePtr = lib._malloc(bytes.length);
    lib.HEAPU8.set(bytes, filePtr);
    const ext = lib._openmpt_module_ext_create_from_memory(filePtr, bytes.length, 0, 0, 0, 0, 0, 0, 0);
    lib._free(filePtr);
    if (ext) exts.push(ext);
    const mod = ext ? lib._openmpt_module_ext_get_module(ext) : 0;
    if (!mod) throw new RenderError('load', 'libopenmpt could not load the module');
    return { ext, mod };
  };
  try {
    const audible = open();
    const setMute = interactive(lib, audible.ext, SET_CHANNEL_MUTE);
    setCtl(lib, audible.mod, 'render.resampler.emulate_amiga', '1', 'load');
    setCtl(lib, audible.mod, 'render.resampler.emulate_amiga_type', 'a1200', 'load');
    const channels = lib._openmpt_module_get_num_channels(audible.mod);
    lib._openmpt_module_set_repeat_count(audible.mod, -1);
    lib._openmpt_module_set_render_param(audible.mod, 2, 100);
    lib._openmpt_module_set_render_param(audible.mod, 3, 0);
    const probe = open();
    const probeMute = interactive(lib, probe.ext, SET_CHANNEL_MUTE);
    if (!setMute || !probeMute) throw new RenderError('channels', 'this libopenmpt build has no channel mute');
    for (let c = 0; c < channels; c++) probeMute(probe.ext, c, 1);
    lib._openmpt_module_set_repeat_count(probe.mod, -1);
    for (const c of muted) if (c < channels) setMute(audible.ext, c, 1);
    const orders = lib._openmpt_module_get_num_orders(audible.mod);
    const scheduler = new SectionScheduler(libopenmptRows(lib, audible.mod), orders);
    renderer = new SectionRenderer(lib, audible.mod, probe.mod, scheduler, rate);

    if (typeof scheduler._orderEnded !== 'function' || typeof renderer._late !== 'function')
      throw new RenderError('internal', 'player/adaptive-sections.js no longer has SectionScheduler#_orderEnded and SectionRenderer#_late, which adaptive-check times orders with');
    const ends = [];
    let late = false, endFrame = null, wrapExact = null, stopAt = Infinity;
    const orderEnded = scheduler._orderEnded;
    scheduler._orderEnded = function (prev, order, row) {
      const ended = orderEnded.call(this, prev, order, row);
      if (ended && endFrame === null) ends.push({ order: prev.order, frame: renderer.now, exact: !late });
      return ended;
    };
    const lateStart = renderer._late;
    renderer._late = function (...args) {
      late = true;
      try { return lateStart.apply(this, args); } finally { late = false; }
    };
    renderer.onStart = (_start, onTime) => {
      if (endFrame !== null) return false;
      endFrame = renderer.now;
      wrapExact = onTime;
      stopAt = endFrame + tailFrames;
      return tailFrames > 0;
    };

    const seek = scheduler.plan({ sections, queue: [], next: false, jump: name });
    if (!seek) throw new RenderError('route', `section ${name} reaches past the module's ${orders} orders`);
    renderer.seek(seek.order, seek.row);

    leftPtr = lib._malloc(4 * QUANTUM);
    rightPtr = lib._malloc(4 * QUANTUM);
    const audio = new Audio(Math.min(maxFrames, rate * 30));
    let timedOut = false;
    while (audio.frames < maxFrames && audio.frames < stopAt) {
      if (performance.now() - begun > deadline) { timedOut = true; break; }
      const r = renderer.render(leftPtr, rightPtr, Math.min(QUANTUM, maxFrames - audio.frames, stopAt - audio.frames));
      audio.append(lib.HEAPF32, leftPtr, rightPtr, r.frames);
      if (r.stopped || !r.frames) break;
    }
    return { audio, endFrame, wrapExact, ends, timedOut };
  } catch (e) {
    if (!(e instanceof RenderError)) { dropLib(); exts = []; leftPtr = rightPtr = 0; renderer = null; }
    throw e instanceof RenderError ? e : new RenderError('wasm', `libopenmpt failed: ${e?.message ?? e}`);
  } finally {
    renderer?.dispose();
    for (const ext of exts) lib._openmpt_module_ext_destroy(ext);
    if (leftPtr) lib._free(leftPtr);
    if (rightPtr) lib._free(rightPtr);
  }
}

// Peak, RMS and clipped samples of [from, to) of a stereo render.
function levels(left, right, from, to) {
  let peak = 0, sum = 0, clipped = 0;
  for (const buf of [left, right]) {
    for (let i = from; i < to; i++) {
      const v = Math.abs(buf[i]);
      if (v > peak) peak = v;
      if (v > 1) clipped++;
      sum += buf[i] * buf[i];
    }
  }
  const n = Math.max(0, to - from);
  return { peak, rms: n ? Math.sqrt(sum / (2 * n)) : 0, clipped };
}

/**
 * The seam at `frame` (the first frame of what follows): the RMS level over `window` frames on each
 * side (floored at the silence threshold, so silence to sound measures from there), and the
 * discontinuity at the seam sample: how far x[frame] lands from the straight line through the two
 * samples before it (|x[f] - 2x[f-1] + x[f-2]|, the larger over both channels), against the largest
 * such value within a millisecond on either side (frame and frame + 1 left out, since a step shows
 * on both). A smooth waveform predicts itself closely; a cut voice or a sample starting mid-wave
 * does not, while bright material (noise, a saw) has large values all around and is not flagged.
 */
function seamAt(left, right, frame, window, rate, t) {
  const w = Math.max(1, Math.min(window, frame, left.length - frame));
  const before = dB(levels(left, right, frame - w, frame).rms);
  const after = dB(levels(left, right, frame, frame + w).rms);
  const floor = (x) => Math.max(x, t.silenceDb);
  const jump = floor(after) - floor(before);
  const residual = (i) => Math.max(Math.abs(left[i] - 2 * left[i - 1] + left[i - 2]), Math.abs(right[i] - 2 * right[i - 1] + right[i - 2]));
  const at = frame >= 2 && frame < left.length ? residual(frame) : 0;
  const ms = Math.max(2, Math.round(rate / 1000));
  let around = 0;
  for (let i = Math.max(2, frame - ms); i < Math.min(left.length, frame + ms + 1); i++) if (i !== frame && i !== frame + 1) around = Math.max(around, residual(i));
  return {
    frame, seconds: round(frame / rate, 4), beforeDb: round(before, 1), afterDb: round(after, 1), jumpDb: round(jump, 1),
    discontinuity: round(at, 4), around: round(around, 4),
    click: at >= t.clickMin && at > t.clickRatio * around,
  };
}

/**
 * Check an adaptive song the way a game plays it.
 *
 * `input`: a song object with an `adaptive` block (compiled in memory as json2it compiles it; its
 * `file` samples are read from the repository), or `{ bytes, manifest }` (an IT module and its
 * .cozy.json manifest). `options`: see DEFAULTS. Returns the structured result (docs/adaptive-check.md
 * describes it); `summary.failed` counts failures and `summary.warnings` warnings.
 * Throws InputError for an input it cannot check.
 */
export async function checkAdaptive(input, options = {}) {
  const begun = performance.now();
  const t = { ...DEFAULTS, ...Object.fromEntries(Object.entries(options).filter(([, v]) => v !== undefined)) };
  if (!Number.isInteger(t.rate) || t.rate < 8000 || t.rate > 192000) throw new InputError('rate must be an integer from 8000 to 192000 Hz');
  for (const k of ['maxSeconds', 'maxWallSeconds', 'maxPassSeconds', 'seamMs', 'clickMin', 'clickRatio'])
    if (!(typeof t[k] === 'number' && t[k] >= 0)) throw new InputError(`${k} must be a number of at least 0`);
  if (t.maxWait !== null && !(typeof t.maxWait === 'number' && t.maxWait >= 0)) throw new InputError('maxWait must be a number of seconds');
  const { bytes, manifest, song, title } = prepare(input);
  const shape = await moduleShape(bytes);
  const rate = t.rate;
  const elapsed = () => (performance.now() - begun) / 1000;
  const wallLeft = () => Math.max(0, t.maxWallSeconds * 1000 - (performance.now() - begun));
  const findings = [];
  const find = (severity, check, message, extra = {}) => findings.push({ severity, check, message, ...extra });
  const layers = manifest.layers ?? [];
  const names = Object.keys(manifest.sections);
  // Song data only where it describes this module's order list.
  const songData = song && Array.isArray(song.order) && song.order.length === shape.orders ? song : null;

  // ---- structure
  const playable = names.filter((n) => manifest.sections[n][1] < shape.orders);
  for (const n of names.filter((x) => !playable.includes(x)))
    find('fail', 'structure', `section "${n}" [${manifest.sections[n].join(', ')}] reaches past the module's ${shape.orders} orders: the runtime ignores it, and a transition to it leaves silence`, { section: n });
  const loopNamed = typeof manifest.loop === 'string';
  const loopOk = loopNamed && Object.hasOwn(manifest.sections, manifest.loop);
  if (manifest.loop !== undefined && !loopOk)
    find('fail', 'structure', `loop ${JSON.stringify(manifest.loop)} names no section`);
  const start = loopOk && playable.includes(manifest.loop) ? manifest.loop : playable[0] ?? null;
  const inSection = new Set();
  for (const n of names) { const [a, b] = manifest.sections[n]; for (let o = a; o <= b; o++) inSection.add(o); }
  const orphans = [];
  for (let o = 0; o < shape.orders; o++) if (!inSection.has(o)) orphans.push(o);
  if (orphans.length) find('warn', 'structure', `order${orphans.length > 1 ? 's' : ''} ${ranges(orphans)} belong${orphans.length > 1 ? '' : 's'} to no section: the runtime never plays ${orphans.length > 1 ? 'them' : 'it'}`, { orders: orphans });
  // adaptiveNotes speaks only for a manifest that validates: give it the sections the module can play.
  const firstRowNotes = songData ? adaptiveNotes({ ...songData, adaptive: { layers: [],
    sections: Object.fromEntries(playable.map((n) => [n, manifest.sections[n]])) } }) : [];
  for (const note of firstRowNotes) find('note', 'structure', note.message, { order: note.order });
  if (!songData) find('note', 'structure', 'no song data for this module (not an IT module this reader takes, or its order list differs): first rows were not checked, and every level is rendered');

  const via = [...new Set(t.via)];
  for (const v of via) if (!Object.hasOwn(manifest.sections, v)) throw new InputError(`--via ${v}: not a section of the manifest`);
  const bridges = playable.filter((n) => via.includes(n) || isBridgeName(n));

  // ---- coverage and order timing
  const levelsList = [...new Set([0, ...layers.map((l) => l.above ?? 0)])].sort((a, b) => a - b);
  const top = levelsList.at(-1);
  const coverage = [], timing = [], wraps = [], passFrames = new Map();
  // Seam problems, one entry per seam (from -> to) and kind, whatever path crossed it.
  const seamIssues = new Map();
  const ownJump = new Map(); // section -> the level change at its own wrap (its last order into its first)
  const noteSeam = (from, to, path, seam, exact) => {
    const kinds = [seam.levelJump && 'jump', seam.click && 'click', exact === false && 'late'].filter(Boolean);
    for (const kind of kinds) {
      const key = `${kind}\u0000${from}\u0000${to}`;
      const issue = seamIssues.get(key) ?? { kind, from, to, wrap: from === to, seam, paths: [] };
      const size = (x) => (kind === 'jump' ? Math.abs(x.jumpDb) : x.discontinuity);
      if (size(seam) > size(issue.seam)) issue.seam = seam;
      issue.paths.push(path);
      seamIssues.set(key, issue);
    }
  };
  const window = Math.round(rate * t.seamMs / 1000);
  let coverageSeconds = 0, skippedCoverage = 0;
  for (const name of playable) {
    const [first, last] = manifest.sections[name];
    const used = sectionChannels(songData, first, last);
    const seen = new Map(); // muted channels that matter -> the level first rendered with them
    // The top level first: every layer sounds, so its wrap seam is measured there.
    for (const level of [top, ...levelsList.filter((l) => l !== top)]) {
      const muted = mutedAt(layers, level, shape.channels);
      const key = [...muted].filter((c) => !used || used.has(c)).sort((a, b) => a - b).join(',');
      const row = { section: name, level, muted: [...muted].sort((a, b) => a - b) };
      if (seen.has(key)) { coverage.push({ ...row, status: 'identical', identicalTo: seen.get(key) }); continue; }
      if (wallLeft() <= 0) { coverage.push({ ...row, status: 'skipped', reason: 'wall clock' }); skippedCoverage++; continue; }
      seen.set(key, level);
      let pass;
      try {
        pass = await renderPass(bytes, manifest.sections, name, muted, {
          rate, maxFrames: Math.round(t.maxPassSeconds * rate) + (level === top ? window + QUANTUM : 0),
          tailFrames: level === top ? window + 1 : 0, deadline: wallLeft() });
      } catch (e) {
        coverage.push({ ...row, status: 'error', error: e.message });
        find('fail', 'coverage', `section "${name}" at intensity ${level}: the render failed: ${e.message}`, { section: name, level });
        continue;
      }
      const end = pass.endFrame ?? pass.audio.frames;
      coverageSeconds += pass.audio.frames / rate;
      const { peak, rms, clipped } = levels(pass.audio.left, pass.audio.right, 0, end);
      const silent = dB(rms) < t.silenceDb;
      coverage.push({ ...row, status: pass.timedOut ? 'partial' : 'checked', ended: pass.endFrame !== null, seconds: round(end / rate),
        peak: round(peak, 4), peakDb: round(dB(peak), 1), rmsDb: round(dB(rms), 1), clipped, silent });
      if (pass.timedOut) find('warn', 'coverage', `section "${name}" at intensity ${level}: the wall clock ran out ${round(end / rate, 1)} s into the pass; its numbers cover that part`, { section: name, level });
      if (clipped) find('fail', 'coverage', `section "${name}" at intensity ${level}: ${clipped} clipped samples (peak ${round(peak, 3)})`, { section: name, level });
      if (silent) find('warn', 'coverage', `section "${name}" at intensity ${level} is effectively silent (RMS ${fmtDb(round(dB(rms), 1))} dBFS, below ${t.silenceDb})`, { section: name, level });
      if (!timing.some((x) => x.section === name) && !pass.timedOut) {
        // The order ends of the pass (or of the first maxPassSeconds of a pass that never wraps:
        // a game's request still changes the section at the next order end).
        const ended = pass.endFrame !== null;
        if (ended) passFrames.set(name, pass.endFrame);
        else find('warn', 'wait', `section "${name}" did not come back to its start within ${t.maxPassSeconds} s (a jump keeps it inside itself): ` +
          'transitions out of it were not rendered, and its order times cover that much of it', { section: name });
        if (!pass.ends.length) {
          timing.push({ section: name, ended, orders: 0 });
          find('fail', 'wait', `section "${name}": no order ended within ${t.maxPassSeconds} s, so a game's request for a change would wait at least that long`, { section: name });
        } else {
          const marks = [0, ...pass.ends.map((e) => e.frame)];
          const secs = pass.ends.map((e, i) => (e.frame - marks[i]) / rate);
          const longest = Math.max(...secs), exact = pass.ends.every((e) => e.exact);
          timing.push({ section: name, ended, orders: secs.length, distinctOrders: new Set(pass.ends.map((e) => e.order)).size,
            shortest: round(Math.min(...secs)), mean: round(secs.reduce((a, b) => a + b, 0) / secs.length), longest: round(longest),
            passSeconds: ended ? round(pass.endFrame / rate) : null, exact, orderSeconds: secs.map((x) => round(x)) });
          if (!exact) find('warn', 'wait', `section "${name}": some order ends were found late (the probe could not follow the module), so its order times are approximate`, { section: name });
          if (t.maxWait !== null && longest > t.maxWait)
            find('fail', 'wait', `section "${name}": the longest order lasts ${round(longest, 2)} s, over --max-wait ${t.maxWait} s: a game can wait that long for a change`, { section: name });
        }
      }
      if (level === top && pass.endFrame !== null && pass.audio.frames > pass.endFrame) {
        const seam = seamAt(pass.audio.left, pass.audio.right, pass.endFrame, window, rate, t);
        wraps.push({ section: name, exact: pass.wrapExact, ...seam, levelJump: false });
        ownJump.set(name, seam.jumpDb);
        noteSeam(name, name, `${name} wrapping to its start`, seam, pass.wrapExact);
      }
    }
  }

  const sectionIndex = (n) => names.indexOf(n);
  coverage.sort((a, b) => sectionIndex(a.section) - sectionIndex(b.section) || a.level - b.level);

  // ---- transitions, in order of importance, within the budget
  const paths = transitionPlan(playable, start, bridges);
  const transitions = [];
  let transitionSeconds = 0, stopped = null;
  for (const p of paths) {
    const row = { from: p.from, ...(p.via ? { via: p.via } : {}), to: p.to };
    if (!stopped && wallLeft() <= 0) stopped = 'wall clock';
    const lead = [p.from, ...(p.via ? [p.via] : [])];
    const known = lead.every((n) => passFrames.has(n));
    if (!known) { transitions.push({ ...row, status: 'skipped', reason: 'a section before the seam has no measured pass' }); continue; }
    const leadFrames = lead.reduce((n, s) => n + passFrames.get(s), 0);
    // The via pass may start without a seek, so its length can differ from the measured one: leave room.
    // The render stops a seam window after the measured passes; a via pass that started without a
    // seek can run longer than its measured pass, so a route that falls short is rendered again
    // with room to spare.
    const tight = leadFrames + window + 2 * QUANTUM;
    if (!stopped && transitionSeconds + tight / rate > t.maxSeconds) stopped = `audio budget (--max-seconds ${t.maxSeconds})`;
    if (stopped) { transitions.push({ ...row, status: 'skipped', reason: stopped }); continue; }
    const steps = [...lead, p.to].map((section) => ({ section, repeats: 1, intensity: 1 }));
    let r;
    try {
      for (const maxFrames of [tight, tight + Math.ceil(leadFrames / 2) + rate]) {
        r = await renderRoute(bytes, manifest, { steps, ending: 'ring-out', tailSeconds: 0 }, { rate, maxFrames, deadline: wallLeft() });
        transitionSeconds += r.frames / rate;
        const last = r.stats.switches[steps.length - 1];
        if (r.timedOut || (last && r.frames >= Math.min(last.frame + window, r.stats.endFrame ?? Infinity))) break;
      }
    } catch (e) {
      transitions.push({ ...row, status: 'error', error: e.message });
      find('fail', 'transition', `${pathName(p)}: the render failed: ${e.message}`, row);
      continue;
    }
    const switches = r.stats.switches;
    if (switches.length < steps.length) {
      transitions.push({ ...row, status: r.timedOut ? 'skipped' : 'error', reason: r.timedOut ? 'wall clock' : undefined, error: r.timedOut ? undefined : 'the target section never started' });
      if (!r.timedOut) find('fail', 'transition', `${pathName(p)}: ${p.to} never started within ${round(r.frames / rate, 1)} s`, row);
      continue;
    }
    // A seam's level change is judged against the one the `from` section makes at its own wrap: a
    // section that ends quietly before a loud downbeat makes that jump every time it loops.
    const seams = switches.slice(1, steps.length).map((s, i) => {
      const seam = seamAt(r.left, r.right, s.frame, window, rate, t);
      const own = ownJump.get(steps[i].section) ?? 0;
      const excess = round(seam.jumpDb - own, 1);
      return { from: steps[i].section, to: s.section, ...seam, ownJumpDb: own, excessDb: excess, levelJump: Math.abs(excess) > t.jumpDb };
    });
    transitions.push({ ...row, status: 'checked', exact: r.stats.exact, seams });
    for (const s of seams) noteSeam(s.from, s.to, pathName(p), s, r.stats.exact);
  }

  for (const issue of seamIssues.values()) {
    const { kind, from, to, seam, paths } = issue;
    const where = issue.wrap ? `section "${from}" wrapping to its start` : `seam ${from} -> ${to}`;
    const crossed = issue.wrap ? '' : ` (${paths.length === 1 ? `path ${paths[0]}` : `${paths.length} paths, e.g. ${paths[0]}`})`;
    if (kind === 'jump') find('warn', 'seam', `${where}: the level changes ${signed(seam.jumpDb)} dB (${fmtDb(seam.beforeDb)} -> ${fmtDb(seam.afterDb)} dBFS ` +
      `over ${t.seamMs} ms each side), ${signed(seam.excessDb)} dB beyond the ${signed(seam.ownJumpDb)} dB ${from} makes at its own wrap (threshold ${t.jumpDb} dB)${crossed}`, { from, to, kind, paths });
    if (kind === 'click') find('warn', 'seam', `${where}: a discontinuity of ${seam.discontinuity} at the seam sample, ` +
      `${round(seam.discontinuity / Math.max(seam.around, 1e-9), 1)}x the largest within a millisecond around it (${seam.around}): a likely click${crossed}`, { from, to, kind, paths });
    if (kind === 'late') find('warn', 'seam', `${where}: the switch was not on its boundary frame${crossed}`, { from, to, kind, paths });
  }

  // Sections nothing reaches: every path into them was checked and none started them.
  const reached = new Set(start ? [start] : []);
  for (const tr of transitions) if (tr.status === 'checked') { reached.add(tr.to); if (tr.via) reached.add(tr.via); }
  const unreachable = playable.filter((n) => !reached.has(n) && transitions.some((tr) => tr.to === n || tr.via === n) &&
    transitions.every((tr) => (tr.to !== n && tr.via !== n) || tr.status === 'error'));
  for (const n of unreachable) find('fail', 'structure', `section "${n}": no transition into it reached it`, { section: n });
  const skipped = transitions.filter((x) => x.status === 'skipped');
  if (skipped.length) find('warn', 'transition', `${skipped.length} of ${transitions.length} transition paths were not checked (${[...new Set(skipped.map((x) => x.reason))].join('; ')}); they are listed under "not checked"`);
  if (skippedCoverage) find('warn', 'coverage', `${skippedCoverage} section passes were not rendered (wall clock); they are listed under "not checked"`);

  const failed = findings.filter((f) => f.severity === 'fail').length;
  const warnings = findings.filter((f) => f.severity === 'warn').length;
  const checked = coverage.filter((c) => c.status === 'checked' || c.status === 'partial').length + timing.filter((x) => x.orders).length + wraps.length +
    transitions.filter((x) => x.status === 'checked').length;
  return {
    title, rate, thresholds: { silenceDb: t.silenceDb, jumpDb: t.jumpDb, seamMs: t.seamMs, clickMin: t.clickMin, clickRatio: t.clickRatio,
      maxWait: t.maxWait, maxSeconds: t.maxSeconds, maxWallSeconds: t.maxWallSeconds, maxPassSeconds: t.maxPassSeconds },
    module: { orders: shape.orders, channels: shape.channels, songData: !!songData },
    manifest: { sections: manifest.sections, layers: layers.map((l) => ({ name: l.name, channels: l.channels, above: l.above ?? 0 })), loop: manifest.loop ?? null },
    start, levels: levelsList, bridges, bridgeRule: BRIDGE_RULE,
    coverage, timing, wraps, transitions,
    structure: { orphanOrders: orphans, unreachable, firstRowNotes, loop: loopOk || manifest.loop === undefined ? null : `${JSON.stringify(manifest.loop)} names no section` },
    findings,
    summary: { checked, failed, warnings, notes: findings.filter((f) => f.severity === 'note').length,
      skipped: skipped.length + skippedCoverage, renderedSeconds: round(coverageSeconds + transitionSeconds, 1),
      transitionSeconds: round(transitionSeconds, 1), wallSeconds: round(elapsed(), 1) },
    listened: false,
  };
}

/**
 * The transition paths in the order they are checked: the start section to every other section and
 * back; then through each bridge from the start section to every other and back; then every other
 * direct pair; then every other path through a bridge. A path through a bridge V is from -> V -> to,
 * with from, to and V distinct.
 */
export function transitionPlan(sections, start, bridges) {
  const out = [], seen = new Set();
  const add = (from, via, to) => {
    const key = `${from}\u0000${via ?? ''}\u0000${to}`;
    if (from === to || seen.has(key) || (via && (via === from || via === to))) return;
    seen.add(key);
    out.push({ from, ...(via ? { via } : {}), to });
  };
  const others = sections.filter((n) => n !== start);
  if (start) for (const x of others) { add(start, null, x); add(x, null, start); }
  if (start) for (const v of bridges) for (const x of others) { add(start, v, x); add(x, v, start); }
  for (const a of sections) for (const b of sections) add(a, null, b);
  for (const v of bridges) for (const a of sections) for (const b of sections) add(a, v, b);
  return out;
}

const pathName = (p) => (p.via ? `${p.from} -> ${p.via} -> ${p.to}` : `${p.from} -> ${p.to}`);
const signed = (x) => `${x > 0 ? '+' : ''}${x}`;
const fmtDb = (x) => (Number.isFinite(x) ? x.toFixed(1) : '-inf');
function ranges(list) {
  const out = [];
  for (let i = 0; i < list.length; i++) {
    let j = i;
    while (j + 1 < list.length && list[j + 1] === list[j] + 1) j++;
    out.push(j > i ? `${list[i]}-${list[j]}` : `${list[i]}`);
    i = j;
  }
  return out.join(', ');
}

/** The readable report of a checkAdaptive result. */
export function formatReport(r, { source } = {}) {
  const lines = [];
  const pad = (s, n) => String(s).padEnd(n);
  const width = Math.max(8, ...Object.keys(r.manifest.sections).map((n) => n.length));
  lines.push(`adaptive-check: ${r.title ?? '(untitled)'}${source ? ` (${source})` : ''}`);
  lines.push(`${Object.keys(r.manifest.sections).length} sections, ${r.module.orders} orders, intensity levels ${r.levels.join(', ')}; ` +
    `start section ${r.start ?? '(none)'}; bridges ${r.bridges.length ? r.bridges.join(', ') : '(none)'}`);
  lines.push('');
  lines.push('coverage: one pass of each section at each intensity level');
  for (const c of r.coverage) {
    const head = `  ${pad(c.section, width)} @${pad(c.level, 5)}`;
    if (c.status === 'identical') lines.push(`${head} same channels as @${c.identicalTo}, not rendered again`);
    else if (c.status === 'skipped') lines.push(`${head} not checked (${c.reason})`);
    else if (c.status === 'error') lines.push(`${head} render failed: ${c.error}`);
    else lines.push(`${head} ${c.seconds.toFixed(2).padStart(7)} s  peak ${fmtDb(c.peakDb).padStart(6)} dBFS  RMS ${fmtDb(c.rmsDb).padStart(6)} dBFS` +
      `${c.clipped ? `  CLIPPED ${c.clipped}` : ''}${c.silent ? '  SILENT' : ''}${c.ended ? '' : '  (did not wrap)'}${c.status === 'partial' ? '  (partial)' : ''}`);
  }
  lines.push('');
  lines.push('wait: the change happens when the playing order ends, so the longest order is the worst wait');
  for (const x of r.timing) {
    if (!x.orders) { lines.push(`  ${pad(x.section, width)} no order ended: not measured`); continue; }
    lines.push(`  ${pad(x.section, width)} ${String(x.orders).padStart(3)} order${x.orders === 1 ? ' ' : 's'}  shortest ${x.shortest.toFixed(2)} s  ` +
      `mean ${x.mean.toFixed(2)} s  longest ${x.longest.toFixed(2)} s${r.thresholds.maxWait !== null && x.longest > r.thresholds.maxWait ? '  OVER --max-wait' : ''}` +
      `${x.exact ? '' : '  (approximate)'}${x.ended ? '' : '  (never wraps)'}`);
  }
  lines.push('');
  lines.push(`seams, every layer sounding: level over ${r.thresholds.seamMs} ms each side (a transition's change is judged beyond the one its`);
  lines.push('  from section makes at its own wrap), and the discontinuity at the seam sample against the largest within 1 ms around it');
  const seamLine = (label, s, exact) => `  ${label}  at ${s.seconds.toFixed(3)} s${exact === false ? ' (late)' : ''}  ${fmtDb(s.beforeDb)} -> ${fmtDb(s.afterDb)} dBFS ` +
    `(${signed(s.jumpDb)}${s.excessDb !== undefined ? `, ${signed(s.excessDb)} beyond the wrap` : ''})  discontinuity ${s.discontinuity} (around ${s.around})${s.levelJump ? '  JUMP' : ''}${s.click ? '  CLICK' : ''}`;
  for (const w of r.wraps) lines.push(seamLine(`${w.section} wraps`, w, w.exact));
  for (const tr of r.transitions) {
    if (tr.status !== 'checked') continue;
    for (const s of tr.seams) lines.push(seamLine(tr.via ? `${pathName(tr)}: ${s.from} -> ${s.to}` : pathName(tr), s, tr.exact));
  }
  const errors = r.transitions.filter((x) => x.status === 'error');
  for (const tr of errors) lines.push(`  ${pathName(tr)}  FAILED: ${tr.error}`);
  const skipped = r.transitions.filter((x) => x.status === 'skipped');
  const skippedPasses = r.coverage.filter((c) => c.status === 'skipped');
  if (skipped.length || skippedPasses.length) {
    lines.push('');
    lines.push('not checked:');
    for (const c of skippedPasses) lines.push(`  pass ${c.section} @${c.level} (${c.reason})`);
    for (const tr of skipped) lines.push(`  ${pathName(tr)} (${tr.reason})`);
  }
  lines.push('');
  lines.push('findings:');
  if (!r.findings.length) lines.push('  none');
  for (const f of r.findings) lines.push(`  ${{ fail: 'FAIL', warn: 'WARN', note: 'note' }[f.severity]}  ${f.message}`);
  lines.push('');
  const s = r.summary;
  lines.push(`summary: checked ${s.checked}, failed ${s.failed}, warnings ${s.warnings}, notes ${s.notes}, skipped ${s.skipped}; ` +
    `rendered ${s.renderedSeconds} s of audio in ${s.wallSeconds} s`);
  lines.push('Measured from renders only: nothing was listened to, and these numbers do not judge the music.');
  return lines.join('\n');
}

const USAGE = `Usage: node tools/adaptive-check.js <song.json | module.it [manifest.cozy.json]> [options]
  --max-wait <s>      fail a section whose longest order lasts longer (the worst wait for a change)
  --via <section>     also route transitions through this section (repeatable)
  --max-seconds <s>   audio rendered for transitions before the rest are skipped (default ${DEFAULTS.maxSeconds})
  --max-wall <s>      wall clock for the whole check (default ${DEFAULTS.maxWallSeconds})
  --silence-db <dB>   RMS below this is silent (default ${DEFAULTS.silenceDb})
  --jump-db <dB>      flag a level change across a seam beyond this (default ${DEFAULTS.jumpDb})
  --click <amount>    the smallest seam discontinuity flagged as a click (default ${DEFAULTS.clickMin})
  --json [file|-]     the structured result to a file, or to stdout (- or no value)
  --strict            warnings fail too`;

// Usage and input errors exit 2 (1 means a check failed), so the CLI parses its own arguments
// the way parseCli does (util.parseArgs, strict) but with that exit code.
function usage(message) {
  console.error(message ? `${message}\n${USAGE}` : USAGE);
  process.exit(2);
}

const number = (v, name) => {
  if (v === undefined) return undefined;
  const n = Number(v);
  if (v === '' || !Number.isFinite(n)) usage(`${name}: expected a number, not ${JSON.stringify(v)}`);
  return n;
};

async function main() {
  const args = process.argv.slice(2).map((a, i, all) => (a === '--json' && (i === all.length - 1 || all[i + 1].startsWith('--')) ? '--json=-' : a));
  let parsed;
  try {
    parsed = parseArgs({ args, allowPositionals: true, strict: true, options: {
      'max-wait': { type: 'string' }, via: { type: 'string', multiple: true }, 'max-seconds': { type: 'string' }, 'max-wall': { type: 'string' },
      'silence-db': { type: 'string' }, 'jump-db': { type: 'string' }, click: { type: 'string' }, json: { type: 'string' }, strict: { type: 'boolean' },
      help: { type: 'boolean', short: 'h' } } });
  } catch (e) { return usage(e.message); }
  const { values: v, positionals } = parsed;
  if (v.help) { console.log(USAGE); return; }
  if (!positionals.length) usage();
  if (positionals.length > 2) usage('expected one song, or one module and at most one manifest');
  const [inFile, manifestArg] = positionals;
  const isSong = /\.json$/i.test(inFile) && !manifestArg;
  const jsonOut = v.json === undefined ? null : v.json;
  const options = {
    maxWait: number(v['max-wait'], '--max-wait') ?? null, via: v.via ?? [], maxSeconds: number(v['max-seconds'], '--max-seconds'),
    maxWallSeconds: number(v['max-wall'], '--max-wall'), silenceDb: number(v['silence-db'], '--silence-db'),
    jumpDb: number(v['jump-db'], '--jump-db'), clickMin: number(v.click, '--click'),
  };

  let input, source, inputs;
  try {
    if (isSong) {
      const song = JSON.parse(fs.readFileSync(inFile, 'utf8'));
      inputs = [inFile, ...songSampleFiles(song, ROOT)];
      input = song;
      source = inFile;
    } else {
      const mFile = manifestArg ?? (/\.it$/i.test(inFile) ? inFile.replace(/\.it$/i, '.cozy.json') : `${inFile}.cozy.json`);
      if (!fs.existsSync(mFile)) throw new InputError(`no manifest: ${mFile} is not there (give it as the second argument)`);
      input = { bytes: new Uint8Array(fs.readFileSync(inFile)), manifest: JSON.parse(fs.readFileSync(mFile, 'utf8')) };
      source = `${inFile} + ${mFile}`;
      inputs = [inFile, mFile];
    }
  } catch (e) {
    console.error(`${inFile}: ${e.message}`);
    process.exit(2);
  }
  if (jsonOut && jsonOut !== '-') {
    const clash = outputClash(inputs, [jsonOut]);
    if (clash) { console.error(clash); process.exit(2); }
  }
  let result;
  try {
    result = await checkAdaptive(input, options);
  } catch (e) {
    console.error(`${path.basename(inFile)}: ${e.message}`);
    process.exit(2);
  }
  if (jsonOut === '-') console.log(JSON.stringify(result, null, 1));
  else {
    console.log(formatReport(result, { source }));
    if (jsonOut) {
      fs.mkdirSync(path.dirname(path.resolve(jsonOut)), { recursive: true });
      fs.writeFileSync(jsonOut, JSON.stringify(result, null, 1));
      console.log(`${jsonOut} (the full result)`);
    }
  }
  process.exitCode = result.summary.failed || (v.strict && result.summary.warnings) ? 1 : 0;
}

if (isMain(import.meta.url)) await main();
