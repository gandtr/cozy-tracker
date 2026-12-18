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
import itwriter from '../vendor/itwriter/index.js';
import { RenderError, loadLib, dropLib } from './render-core.js';
import { renderRoute, openSections } from './hosted/route.js';
import { manifestOf, adaptiveNotes } from './hosted/adaptive.js';
import { resolveSample, ROOT } from './resolve-sample.js';
import { assertSong } from './validate-song.js';
import { itToSong } from './it2json.js';
import { isMain, outputClash, songSampleFiles, parseCli, usageError } from './cli.js';
import { GODOT_RULES, UNKNOWNS, DEFAULT_FPS, WRAPPER, godotHooks, recordRows, godotSection, seekStarts, seekVoiceFindings, selfJumpRows, selfJumpFindings,
  godotFailure, formatGodot } from './adaptive-godot.js';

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
  // All audio the check renders (section passes, transitions and the Godot profile's seek renders),
  // in seconds; what does not fit is skipped and listed under "not checked". null: no total limit.
  maxTotalSeconds: null,
  maxWallSeconds: 120, // wall clock for the whole check, before the rest is skipped
  maxPassSeconds: 300, // a section pass that has not wrapped by then is reported as endless
  via: [], // extra bridge sections, beside those the name rule finds
  runtime: 'web', // 'godot' adds the Godot wrapper's profile (tools/adaptive-godot.js); the web checks are the same either way
  fps: DEFAULT_FPS, // the Godot profile's frame rate: the wrapper polls the position once per frame
});

/** A test seam: `passDeadline(deadline)`, when set, replaces a section pass's wall-clock deadline (ms). */
export const checkHooks = { passDeadline: null };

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
    manifestErrors(manifest);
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

/**
 * Throws InputError for a manifest the web runtime refuses (CozyAdaptive.create's validateManifest in
 * player/cozy-adaptive.js), with its wording: no sections, a section that is not
 * [firstOrder, lastOrder] (integers, 0 <= first <= last), a loop naming no section, a layer without
 * integer channels. Also refused: layers that are not a list, a layer that is not an object or
 * whose `above` is not a number. With `orders` (the module's order count), a section reaching past
 * the order list, as create refuses it once the module has loaded (checkOrders). Nothing loops over
 * a range before this has passed.
 */
function manifestErrors(m, orders = null) {
  if (!object(m)) throw new InputError('the manifest is not an object');
  const names = object(m.sections) ? Object.keys(m.sections) : [];
  if (!names.length) throw new InputError('manifest has no sections');
  for (const name of names) {
    const r = m.sections[name];
    if (!Array.isArray(r) || r.length !== 2 || !r.every(Number.isInteger) || r[0] < 0 || r[1] < r[0])
      throw new InputError(`manifest section ${name} must be [firstOrder, lastOrder]`);
  }
  if (m.loop != null && !Object.hasOwn(m.sections, m.loop)) throw new InputError(`manifest loop names unknown section: ${m.loop}`);
  if (m.layers != null && !Array.isArray(m.layers)) throw new InputError('manifest layers must be a list');
  for (const [i, layer] of (m.layers ?? []).entries()) {
    if (!object(layer)) throw new InputError(`manifest layer ${i} must be { name, channels, above }`);
    if (!Array.isArray(layer.channels) || !layer.channels.every((c) => Number.isInteger(c) && c >= 0))
      throw new InputError(`manifest layer ${layer.name} needs integer channels`);
    if (layer.above != null && typeof layer.above !== 'number') throw new InputError(`manifest layer ${layer.name} needs a number above`);
  }
  if (orders !== null) {
    const past = names.filter((n) => m.sections[n][1] >= orders);
    if (past.length) throw new InputError(`the module has ${orders} orders; manifest sections reach past them: ` +
      past.map((n) => `${n} [${m.sections[n][0]}, ${m.sections[n][1]}]`).join(', '));
  }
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
 * runtime makes when a section loops). The audible module and the muted probe are the ones
 * renderRoute plays (openSections in tools/hosted/route.js, the worklet's settings), rendered in the
 * worklet's 128-frame quanta through SectionRenderer. The order ends are the scheduler's own
 * (SectionRenderer#onOrderEnd): a pattern loop going back does not end an order.
 *
 * Returns { audio, endFrame (the wrap's frame; null when the pass did not end within maxFrames),
 * wrapExact, wrapSeek (where the runtime seeked at the wrap; null when the module arrived by
 * itself), ends: [{ order, frame, exact }] (each order end of the pass, the wrap's included),
 * timedOut }. With `rows` (an array), every row start of the pass is pushed to it (recordRows).
 */
async function renderPass(bytes, sections, name, muted, { rate, maxFrames, tailFrames, deadline, rows = null }) {
  const begun = performance.now();
  if (checkHooks.passDeadline) deadline = checkHooks.passDeadline(deadline);
  const lib = await loadLib();
  let exts = [], leftPtr = 0, rightPtr = 0, renderer = null;
  try {
    const opened = openSections(lib, bytes, rate, exts);
    const { audible, setMute, channels, orders, scheduler } = opened;
    renderer = opened.renderer;
    for (const c of muted) if (c < channels) setMute(audible.ext, c, 1);
    const ends = [];
    let endFrame = null, wrapExact = null, wrapSeek = null, stopAt = Infinity;
    renderer.onOrderEnd = (order, frame, exact) => { if (endFrame === null) ends.push({ order, frame, exact }); };
    renderer.onStart = (start, onTime) => {
      if (endFrame !== null) return false;
      endFrame = renderer.now;
      wrapExact = onTime;
      wrapSeek = start.seek ?? null;
      stopAt = endFrame + tailFrames;
      return tailFrames > 0;
    };

    const seek = scheduler.plan({ sections, queue: [], next: false, jump: name });
    if (!seek) throw new RenderError('route', `section ${name} reaches past the module's ${orders} orders`);
    renderer.seek(seek.order, seek.row);
    if (rows) {
      rows.push({ order: seek.order, row: seek.row, frame: renderer.now, exact: true, restart: false, ended: null });
      recordRows(renderer, rows, () => endFrame === null);
    }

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
    return { audio, endFrame, wrapExact, wrapSeek, ends, timedOut };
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
  if (t.maxTotalSeconds !== null && !(typeof t.maxTotalSeconds === 'number' && t.maxTotalSeconds >= 0)) throw new InputError('maxTotalSeconds must be a number of seconds');
  if (t.runtime !== 'web' && t.runtime !== 'godot') throw new InputError(`runtime must be web or godot, not ${JSON.stringify(t.runtime)}`);
  if (!(typeof t.fps === 'number' && Number.isFinite(t.fps) && t.fps > 0 && t.fps <= 1000)) throw new InputError('fps must be a number of frames per second, above 0 and at most 1000');
  const godot = t.runtime === 'godot';
  const { bytes, manifest, song, title } = prepare(input);
  const shape = await moduleShape(bytes);
  manifestErrors(manifest, shape.orders); // before anything loops over a section's range
  const rate = t.rate;
  const elapsed = () => (performance.now() - begun) / 1000;
  const wallLeft = () => Math.max(0, t.maxWallSeconds * 1000 - (performance.now() - begun));
  const findings = [];
  const find = (severity, check, message, extra = {}) => findings.push({ severity, check, message, ...extra });
  const layers = manifest.layers ?? [];
  const names = Object.keys(manifest.sections);
  // Song data only where it describes this module's order list.
  const songData = song && Array.isArray(song.order) && song.order.length === shape.orders ? song : null;

  // ---- structure (manifestErrors refused sections past the order list and a loop naming no section)
  const playable = names;
  // Where CozyAdaptive.create starts: manifest.loop || the first section.
  const start = manifest.loop || names[0];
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
  const godotPasses = new Map(); // section -> the rows of its timed pass, for the Godot profile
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
  // The total budget is spent in order of importance, each item with what the ones before it left:
  // the timed pass of every section (its first level), then the other levels, then transitions, then
  // the Godot profile's seek comparisons. Nothing is reserved ahead for a later item.
  const totalBudget = t.maxTotalSeconds === null ? Infinity : t.maxTotalSeconds;
  const totalReason = `audio budget (--max-total-seconds ${t.maxTotalSeconds})`;
  // The passes, in report order: per section, the top level first (every layer sounds, so its wrap
  // seam is measured there), then the others.
  const sectionPasses = playable.map((name) => {
    const [first, last] = manifest.sections[name];
    return { name, used: sectionChannels(songData, first, last), seen: new Map(), timed: false,
      levels: [top, ...levelsList.filter((l) => l !== top)].map((level) => ({ level, outcome: null })) };
  });
  // Renders one pass, or records why it was not rendered. `seen` (muted channels that matter -> the
  // level first rendered with them) and `timed` (a pass of the section was rendered) follow the
  // section's own level order, whatever order the sections are interleaved in.
  const runPass = async (sp, item) => {
    const { name, used, seen } = sp, { level } = item;
    const muted = mutedAt(layers, level, shape.channels);
    const key = [...muted].filter((c) => !used || used.has(c)).sort((a, b) => a - b).join(',');
    const row = { section: name, level, muted: [...muted].sort((a, b) => a - b) };
    if (seen.has(key)) { item.outcome = { row, status: 'identical', identicalTo: seen.get(key) }; return; }
    if (wallLeft() <= 0) { item.outcome = { row, status: 'skipped', reason: 'wall clock' }; return; }
    const passCap = Math.round(t.maxPassSeconds * rate) + (level === top ? window + QUANTUM : 0);
    const budgetFrames = Math.floor((totalBudget - coverageSeconds) * rate);
    if (budgetFrames <= 0) { item.outcome = { row, status: 'skipped', reason: totalReason }; return; }
    // The pass's own limit: a pass that has not wrapped by then is endless, whatever the budget.
    const passLimit = Math.round(t.maxPassSeconds * rate);
    seen.set(key, level);
    // The pass whose order ends are timed (the first rendered) also gives the Godot profile its rows.
    const rows = godot && !sp.timed ? [] : null;
    try {
      const pass = await renderPass(bytes, manifest.sections, name, muted, {
        rate, maxFrames: Math.min(passCap, budgetFrames),
        tailFrames: level === top ? window + 1 : 0, deadline: wallLeft(), rows });
      coverageSeconds += pass.audio.frames / rate;
      // A pass the wall clock stopped before its first frame measured nothing: not a check.
      if (!pass.audio.frames && pass.timedOut) { seen.delete(key); item.outcome = { row, status: 'skipped', reason: 'wall clock' }; return; }
      sp.timed = true;
      // Cut short by a limit (the budget or the wall clock) only when it stopped before the pass's own limit.
      const budgetCut = budgetFrames < passCap && pass.audio.frames < passLimit;
      const wallCut = pass.timedOut && pass.audio.frames < passLimit;
      // Measured now, so the audio is not held until the results are reported.
      const end = pass.endFrame ?? pass.audio.frames;
      const seam = level === top && pass.endFrame !== null && pass.audio.frames > pass.endFrame
        ? seamAt(pass.audio.left, pass.audio.right, pass.endFrame, window, rate, t) : null;
      const { audio, ...kept } = pass;
      item.outcome = { row, status: 'rendered', pass: { ...kept, frames: audio.frames }, end, levels: levels(audio.left, audio.right, 0, end), seam, budgetCut, wallCut, rows };
    } catch (e) {
      item.outcome = { row, status: 'error', error: e.message };
    }
  };
  // Essential first: each section's timed pass, so a later section's wait and wrap are never starved
  // by an earlier section's other levels. A pass that failed to render hands the timing to the next.
  for (const sp of sectionPasses) {
    for (const item of sp.levels) {
      await runPass(sp, item);
      if (item.outcome.status !== 'error') break;
    }
  }
  for (const sp of sectionPasses) for (const item of sp.levels) if (!item.outcome) await runPass(sp, item);

  // The results, in report order (the same order, findings included, as rendering them in turn).
  for (const sp of sectionPasses) {
    const { name } = sp;
    for (const { level, outcome } of sp.levels) {
      const { row } = outcome;
      if (outcome.status === 'identical') { coverage.push({ ...row, status: 'identical', identicalTo: outcome.identicalTo }); continue; }
      if (outcome.status === 'skipped') { coverage.push({ ...row, status: 'skipped', reason: outcome.reason }); skippedCoverage++; continue; }
      if (outcome.status === 'error') {
        coverage.push({ ...row, status: 'error', error: outcome.error });
        find('fail', 'coverage', `section "${name}" at intensity ${level}: the render failed: ${outcome.error}`, { section: name, level });
        continue;
      }
      const { pass, end, budgetCut, wallCut, rows } = outcome;
      const { peak, rms, clipped } = outcome.levels;
      const silent = dB(rms) < t.silenceDb;
      coverage.push({ ...row, status: pass.timedOut || (budgetCut && pass.endFrame === null) ? 'partial' : 'checked', ended: pass.endFrame !== null, seconds: round(end / rate),
        peak: round(peak, 4), peakDb: round(dB(peak), 1), rmsDb: round(dB(rms), 1), clipped, silent });
      if (pass.timedOut) find('warn', 'coverage', `section "${name}" at intensity ${level}: the wall clock ran out ${round(end / rate, 1)} s into the pass; its numbers cover that part`, { section: name, level });
      if (clipped) find('fail', 'coverage', `section "${name}" at intensity ${level}: ${clipped} clipped samples (peak ${round(peak, 3)})`, { section: name, level });
      if (silent) find('warn', 'coverage', `section "${name}" at intensity ${level} is effectively silent (RMS ${fmtDb(round(dB(rms), 1))} dBFS, below ${t.silenceDb})`, { section: name, level });
      if (!timing.some((x) => x.section === name)) {
        // The order ends of the pass. A pass that did not wrap (a jump keeps the section inside
        // itself, or the render stopped first) still has an order playing when it stopped: that
        // order has lasted at least until then, so the wait is a lower bound, never a pass.
        const ended = pass.endFrame !== null;
        const stoppedAt = round(pass.frames / rate, 1);
        if (ended) passFrames.set(name, pass.endFrame);
        if (rows) godotPasses.set(name, { rows, ended, wrapSeek: pass.wrapSeek, firstOrderSeconds: pass.ends.length ? pass.ends[0].frame / rate : null });
        const marks = [0, ...pass.ends.map((e) => e.frame)];
        const secs = pass.ends.map((e, i) => (e.frame - marks[i]) / rate);
        const done = secs.reduce((a, b) => Math.max(a, b), 0);
        const open = ended ? null : (pass.frames - marks.at(-1)) / rate;
        const worst = ended ? done : Math.max(done, open);
        const exact = pass.ends.every((e) => e.exact);
        timing.push({ section: name, ended, measured: ended, orders: secs.length, distinctOrders: new Set(pass.ends.map((e) => e.order)).size,
          shortest: secs.length ? round(secs.reduce((a, b) => Math.min(a, b), Infinity)) : null, mean: secs.length ? round(secs.reduce((a, b) => a + b, 0) / secs.length) : null,
          longest: ended ? round(done) : null, atLeast: ended ? null : round(worst), openSeconds: ended ? null : round(open),
          passSeconds: ended ? round(pass.endFrame / rate) : null, stoppedSeconds: ended ? null : stoppedAt, exact, orderSeconds: secs.map((x) => round(x)) });
        if (!exact) find('warn', 'wait', `section "${name}": some order ends were found late (the probe could not follow the module), so its order times are approximate`, { section: name });
        const why = wallCut ? 'the wall clock ran out' : budgetCut ? `the ${totalReason} ran out` : `it did not come back to its start within ${t.maxPassSeconds} s (a jump keeps it inside itself)`;
        if (t.maxWait !== null && worst > t.maxWait) {
          find('fail', 'wait', ended
            ? `section "${name}": the longest order lasts ${round(done, 2)} s, over --max-wait ${t.maxWait} s: a game can wait that long for a change`
            : `section "${name}": an order has lasted at least ${round(worst, 2)} s, over --max-wait ${t.maxWait} s (${why} ${stoppedAt} s into the pass, ` +
              'with an order still playing): a game can wait at least that long for a change', { section: name });
        } else if (!ended && !secs.length && !wallCut && !budgetCut) {
          find('fail', 'wait', `section "${name}": no order ended within ${stoppedAt} s (${why}), so a game's request for a change would wait at least that long`, { section: name });
        } else if (!ended && !secs.length) {
          // Cut short by a limit, not by the song: not measured, like everything else a limit skips.
          find('warn', 'wait', `section "${name}": its wait was not measured: no order ended before ${why} ${stoppedAt} s into the pass; ` +
            'transitions out of it were not rendered', { section: name });
        } else if (!ended) {
          find('warn', 'wait', `section "${name}": its wait was not measured, at least ${round(worst, 2)} s: ${why} ${stoppedAt} s into the pass, ` +
            'with an order still playing; transitions out of it were not rendered', { section: name });
        }
      }
      if (outcome.seam) {
        const { seam } = outcome;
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
  const transBudget = Math.min(t.maxSeconds, Math.max(0, totalBudget - coverageSeconds));
  const budgetReason = transBudget < t.maxSeconds ? totalReason : `audio budget (--max-seconds ${t.maxSeconds})`;
  for (const p of paths) {
    const row = { from: p.from, ...(p.via ? { via: p.via } : {}), to: p.to };
    if (!stopped && wallLeft() <= 0) stopped = 'wall clock';
    const lead = [p.from, ...(p.via ? [p.via] : [])];
    const known = lead.every((n) => passFrames.has(n));
    if (!known) { transitions.push({ ...row, status: 'skipped', reason: 'a section before the seam has no measured pass' }); continue; }
    const leadFrames = lead.reduce((n, s) => n + passFrames.get(s), 0);
    // The route is rendered to a seam window past the measured passes. A pass in a route can run
    // longer than measured after a seek (a bridge that inherits the speed `from` set, say), so a
    // route that falls short is rendered again with twice the frames, up to maxPassSeconds for each
    // pass before the seam, within the audio budget.
    const tight = leadFrames + window + 2 * QUANTUM;
    const cap = lead.length * Math.round(t.maxPassSeconds * rate) + window + 2 * QUANTUM;
    if (!stopped && transitionSeconds + tight / rate > transBudget) stopped = budgetReason;
    if (stopped) { transitions.push({ ...row, status: 'skipped', reason: stopped }); continue; }
    const steps = [...lead, p.to].map((section) => ({ section, repeats: 1, intensity: 1 }));
    let r, outcome, maxFrames = Math.min(tight, cap);
    try {
      for (;;) {
        r = await renderRoute(bytes, manifest, { steps, ending: 'ring-out', tailSeconds: 0 }, { rate, maxFrames, deadline: wallLeft() });
        transitionSeconds += r.frames / rate;
        const last = r.stats.switches[steps.length - 1];
        if (r.timedOut) outcome = 'wall clock';
        else if (last && r.frames >= Math.min(last.frame + window, r.stats.endFrame ?? Infinity)) outcome = 'arrived';
        else if (!r.truncated) outcome = 'never'; // the route ended without reaching it
        else if (maxFrames >= cap) outcome = 'limit';
        else if (transitionSeconds + Math.min(cap, 2 * maxFrames) / rate > transBudget) outcome = 'budget';
        else { maxFrames = Math.min(cap, 2 * maxFrames); continue; }
        break;
      }
    } catch (e) {
      transitions.push({ ...row, status: 'error', error: e.message });
      find('fail', 'transition', `${pathName(p)}: the render failed: ${e.message}`, row);
      continue;
    }
    if (outcome === 'budget') stopped = budgetReason;
    if (outcome !== 'arrived' && outcome !== 'never') {
      const reason = outcome === 'limit' ? `did not arrive within ${round(cap / rate, 1)} s (${t.maxPassSeconds} s for each pass before it)` : outcome === 'budget' ? stopped : 'wall clock';
      transitions.push({ ...row, status: 'skipped', reason });
      if (outcome === 'limit') find('warn', 'transition', `${pathName(p)}: ${p.to} did not start within ${round(cap / rate, 1)} s, the limit for ${lead.length} pass${lead.length > 1 ? 'es' : ''} before it; not checked`, row);
      continue;
    }
    if (outcome === 'never') {
      transitions.push({ ...row, status: 'error', error: `the route ended after ${round(r.frames / rate, 1)} s without starting ${p.to}` });
      find('fail', 'transition', `${pathName(p)}: ${p.to} never starts: the module stopped after ${round(r.frames / rate, 1)} s without reaching it`, row);
      continue;
    }
    const switches = r.stats.switches;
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
  if (skippedCoverage) find('warn', 'coverage', `${skippedCoverage} section passes were not rendered (${[...new Set(coverage.filter((c) => c.status === 'skipped').map((c) => c.reason))].join('; ')}); they are listed under "not checked"`);

  const checked = coverage.filter((c) => c.status === 'checked' || c.status === 'partial').length + timing.filter((x) => x.measured).length + wraps.length +
    transitions.filter((x) => x.status === 'checked').length;
  // However the run was cut short, it fails unless something essential was measured: a whole
  // section pass, or at least one order's length.
  const essential = coverage.some((c) => c.status === 'checked') || timing.some((x) => x.orders > 0);
  if (!checked) find('fail', 'summary', 'no check ran: nothing was rendered, so nothing about this song is known');
  else if (!essential) find('fail', 'summary', 'no check ran: no section pass finished and no order ended before the limits stopped the render, so neither a pass nor a wait was measured');
  const failed = findings.filter((f) => f.severity === 'fail').length;
  const warnings = findings.filter((f) => f.severity === 'warn').length;
  // A failure inside the profile is its own failed check: the web result above is kept whole.
  let runtime = null;
  if (godot) {
    // Last in the budget: the seek comparisons get what the web checks left, and never take from them.
    const limits = { seconds: Math.max(0, totalBudget - coverageSeconds - transitionSeconds), reason: totalReason, wallLeft };
    try { runtime = await godotProfile({ bytes, manifest, names, godotPasses, rate, fps: t.fps, limits }); } catch (e) { runtime = godotFailure(t.fps, e); }
  }
  return {
    title, rate, thresholds: { silenceDb: t.silenceDb, jumpDb: t.jumpDb, seamMs: t.seamMs, clickMin: t.clickMin, clickRatio: t.clickRatio,
      maxWait: t.maxWait, maxSeconds: t.maxSeconds, maxWallSeconds: t.maxWallSeconds, maxPassSeconds: t.maxPassSeconds,
      ...(t.maxTotalSeconds === null ? {} : { maxTotalSeconds: t.maxTotalSeconds }) },
    module: { orders: shape.orders, channels: shape.channels, songData: !!songData },
    manifest: { sections: manifest.sections, layers: layers.map((l) => ({ name: l.name, channels: l.channels, above: l.above ?? 0 })), loop: manifest.loop ?? null },
    start, levels: levelsList, bridges, bridgeRule: BRIDGE_RULE,
    coverage, timing, wraps, transitions,
    structure: { orphanOrders: orphans, unreachable, firstRowNotes },
    findings,
    summary: { checked, failed, warnings, notes: findings.filter((f) => f.severity === 'note').length,
      skipped: skipped.length + skippedCoverage, renderedSeconds: round(coverageSeconds + transitionSeconds, 1),
      transitionSeconds: round(transitionSeconds, 1), wallSeconds: round(elapsed(), 1) },
    listened: false,
    ...(runtime ? { runtime } : {}),
  };
}

/**
 * The Godot runtime profile (docs/adaptive-check.md, "The Godot profile"): what the frame-polled
 * wrapper (engines/godot/cozy_adaptive.gd) does with the rows each section's timed pass played.
 * Its findings stay here, apart from the web checks' findings and summary.
 */
async function godotProfile({ bytes, manifest, names, godotPasses, rate, fps, limits }) {
  godotHooks.beforeProfile?.();
  const sections = [], found = [];
  const add = (list) => { for (const f of list) found.push(f); };
  const selfJumps = await selfJumpRows(bytes, Object.fromEntries(names.map((n) => [n, manifest.sections[n]])));
  for (const name of names) {
    const pass = godotPasses.get(name);
    let entry = { section: name, measured: false };
    if (pass) {
      const result = godotSection(name, manifest.sections[name], pass, { rate, fps });
      entry = result.entry;
      add(result.findings);
    }
    const played = new Set();
    for (const x of pass?.rows ?? []) played.add(`${x.order}:${x.row}`);
    add(selfJumpFindings(name, selfJumps[name] ?? [], entry, played));
    sections.push(entry);
  }
  const firstOrders = Object.fromEntries([...godotPasses].map(([n, p]) => [n, p.firstOrderSeconds]));
  const measured = Object.fromEntries(names.filter((n) => godotPasses.has(n)).map((n) => [n, manifest.sections[n]]));
  const { starts, skipped, rendered } = await seekStarts(bytes, measured, firstOrders, rate, limits);
  for (const s of sections) {
    if (Object.hasOwn(starts, s.section)) s.seekStart = starts[s.section];
    const skip = skipped.find((x) => x.section === s.section);
    if (skip) s.seekStart = { status: 'skipped', reason: skip.reason };
  }
  add(seekVoiceFindings(starts));
  // Not checked is a warning, as for the web checks' skipped passes and paths, never a failure.
  if (skipped.length) {
    found.push({ severity: 'warn', check: 'godot', rule: 'seek-voices', message: `${skipped.length} of ${Object.keys(measured).length} seek-voices comparisons were not rendered ` +
      `(${[...new Set(skipped.map((x) => x.reason))].join('; ')}): ${skipped.map((x) => x.section).join(', ')}; they are listed under "not checked"` });
  }
  const frameMs = round(1000 / fps, 1);
  if (sections.some((s) => s.measured)) {
    found.push({ severity: 'note', check: 'godot', rule: 'latency', message: `every change lands up to ${frameMs} ms (one frame at ${fps} fps) after its order boundary, ` +
      'plus the audio server\'s mix block (unknown); until then the order after the boundary plays, and the seek cuts it (the web runtime switches on the boundary frame)' });
  }
  const order = new Map(GODOT_RULES.map((r, i) => [r.id, i]));
  found.sort((a, b) => order.get(a.rule) - order.get(b.rule));
  return {
    name: 'godot', fps, frameMs, wrapper: WRAPPER, runInGodot: false,
    rules: GODOT_RULES.map((r) => ({ id: r.id, title: r.title, wrapperLines: r.lines, ...(r.readme ? { readmeLines: r.readme } : {}), threshold: r.threshold, severity: r.severity,
      findings: found.filter((f) => f.rule === r.id).length })),
    sections, findings: found, unknowns: [...UNKNOWNS],
    summary: { failed: 0, warnings: found.filter((f) => f.severity === 'warn').length, notes: found.filter((f) => f.severity === 'note').length, renderedSeconds: round(rendered, 1) },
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
    if (!x.measured) {
      lines.push(`  ${pad(x.section, width)} ${String(x.orders).padStart(3)} order${x.orders === 1 ? ' ' : 's'} ended  wait not measured, at least ${x.atLeast.toFixed(2)} s ` +
        `(an order still playing when the render stopped at ${x.stoppedSeconds} s)${r.thresholds.maxWait !== null && x.atLeast > r.thresholds.maxWait ? '  OVER --max-wait' : ''}`);
      continue;
    }
    lines.push(`  ${pad(x.section, width)} ${String(x.orders).padStart(3)} order${x.orders === 1 ? ' ' : 's'}  shortest ${x.shortest.toFixed(2)} s  ` +
      `mean ${x.mean.toFixed(2)} s  longest ${x.longest.toFixed(2)} s${r.thresholds.maxWait !== null && x.longest > r.thresholds.maxWait ? '  OVER --max-wait' : ''}` +
      `${x.exact ? '' : '  (approximate)'}`);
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
  if (r.runtime) {
    for (const line of formatGodot(r.runtime, width)) lines.push(line);
    lines.push('');
  }
  lines.push(`summary: checked ${s.checked}, failed ${s.failed}, warnings ${s.warnings}, notes ${s.notes}, skipped ${s.skipped}; ` +
    `rendered ${s.renderedSeconds} s of audio${r.runtime ? ` (and ${r.runtime.summary.renderedSeconds} s for the Godot profile)` : ''} in ${s.wallSeconds} s`);
  lines.push('Measured from renders only: nothing was listened to, and these numbers do not judge the music.');
  if (r.runtime) lines.push(`Godot: derived from the wrapper's source (${r.runtime.wrapper}); not run in Godot.`);
  return lines.join('\n');
}

const USAGE = `Usage: node tools/adaptive-check.js <song.json | module.it [manifest.cozy.json]> [options]
  --max-wait <s>      fail a section whose longest order lasts longer (the worst wait for a change)
  --via <section>     also route transitions through this section (repeatable)
  --max-seconds <s>   audio rendered for transitions before the rest are skipped (default ${DEFAULTS.maxSeconds})
  --max-wall <s>      wall clock for the whole check (default ${DEFAULTS.maxWallSeconds})
  --max-total-seconds <s>  all audio rendered, section passes and transitions included (default: no limit)
  --silence-db <dB>   RMS below this is silent (default ${DEFAULTS.silenceDb})
  --jump-db <dB>      flag a level change across a seam beyond this (default ${DEFAULTS.jumpDb})
  --click <amount>    the smallest seam discontinuity flagged as a click (default ${DEFAULTS.clickMin})
  --runtime <name>    web (default), or godot: also report what the frame-polled Godot wrapper
                      cannot schedule reliably (derived from its source; not run in Godot)
  --fps <n>           the Godot profile's frame rate, one position poll per frame (default ${DEFAULTS.fps})
  --json [file|-]     the structured result to a file, or to stdout (- or no value)
  --strict            warnings fail too (the Godot profile's included)`;

// Usage and input errors exit 2: 1 means a check failed.
const usage = (message) => usageError(USAGE, message, 2);

const number = (v, name) => {
  if (v === undefined) return undefined;
  const n = Number(v);
  if (v === '' || !Number.isFinite(n)) usage(`${name}: expected a number, not ${JSON.stringify(v)}`);
  return n;
};

async function main() {
  const args = process.argv.slice(2).map((a, i, all) => (a === '--json' && (i === all.length - 1 || all[i + 1].startsWith('--')) ? '--json=-' : a));
  const { values: v, positionals } = parseCli(USAGE, {
    'max-wait': { type: 'string' }, via: { type: 'string', multiple: true }, 'max-seconds': { type: 'string' }, 'max-wall': { type: 'string' }, 'max-total-seconds': { type: 'string' },
    'silence-db': { type: 'string' }, 'jump-db': { type: 'string' }, click: { type: 'string' }, json: { type: 'string' }, strict: { type: 'boolean' },
    runtime: { type: 'string' }, fps: { type: 'string' },
    help: { type: 'boolean', short: 'h' } }, args, 2);
  if (v.help) { console.log(USAGE); return; }
  if (!positionals.length) usage();
  if (positionals.length > 2) usage('expected one song, or one module and at most one manifest');
  if (v.runtime !== undefined && v.runtime !== 'web' && v.runtime !== 'godot') usage(`--runtime: expected web or godot, not ${JSON.stringify(v.runtime)}`);
  if (v.fps !== undefined && v.runtime !== 'godot') usage('--fps is the Godot profile\'s frame rate: give it with --runtime godot');
  const fps = number(v.fps, '--fps');
  if (fps !== undefined && !(fps > 0 && fps <= 1000)) usage(`--fps: expected frames per second above 0 and at most 1000, not ${v.fps}`);
  const [inFile, manifestArg] = positionals;
  const isSong = /\.json$/i.test(inFile) && !manifestArg;
  const jsonOut = v.json === undefined ? null : v.json;
  const options = {
    maxWait: number(v['max-wait'], '--max-wait') ?? null, via: v.via ?? [], maxSeconds: number(v['max-seconds'], '--max-seconds'),
    maxWallSeconds: number(v['max-wall'], '--max-wall'), maxTotalSeconds: number(v['max-total-seconds'], '--max-total-seconds') ?? null, silenceDb: number(v['silence-db'], '--silence-db'),
    jumpDb: number(v['jump-db'], '--jump-db'), clickMin: number(v.click, '--click'), runtime: v.runtime, fps,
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
  // Set the status and let the process end: process.exit() right after a large write to a pipe
  // can cut the output short.
  process.exitCode = result.summary.failed || result.runtime?.summary.failed || (v.strict && (result.summary.warnings || result.runtime?.summary.warnings)) ? 1 : 0;
}

if (isMain(import.meta.url)) await main();
