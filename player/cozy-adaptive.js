// SPDX-License-Identifier: MIT-0
// Copyright (c) Gand (Arda Karaduman, Tokyo, Japan). No attribution required: see LICENSE-MIT-0.
/**
 * CozyAdaptive — the drop-in adaptive-music runtime for the web.
 *
 * Pairs a cozy-generated module (.it) with its manifest (.cozy.json):
 *
 *   const music = await CozyAdaptive.create('level1.it', 'level1.cozy.json');
 *   music.setIntensity(0.7);      // mutes layers above the threshold
 *   music.transitionTo('combat'); // jumps at the next pattern boundary
 *   music.transitionTo('explore', { via: 'bridge' }); // musical transition
 *
 * Manifest shape:
 *   { layers:   [{ name, channels: [..], above: 0.0 }, ...],   // intensity-ordered
 *     sections: { name: [firstOrder, lastOrder], ... },
 *     loop: "explore" }
 *
 * Sections loop themselves until a transition is requested. Section changes are
 * made inside the audio worklet (adaptive-sections.js), on the exact frame where
 * the playing order ends: no row of another order plays first. A module may loop a
 * section, or end a bridge in its destination, with its own Bxx jump: arriving at
 * a section's first order on row 0 is adopted without a seek. Layer control is
 * real engine-level channel muting (libopenmpt ext interactive interface),
 * so intensity changes are sample-accurate and free.
 */
import { ChiptuneJsPlayer } from './vendor/chiptune3/chiptune3.js';

export class CozyAdaptive {
  constructor(player, manifest) {
    this.player = player;
    this.manifest = manifest;
    this.intensity = 1;
    this.section = null;     // the section playing, as the worklet reports it
    this._sectionCbs = [];
    this._progressCbs = [];
    this.playing = false;

    player.onProgress((d) => this._onProgress(d));
    player.onSection((d) => this._onSection(d));
  }

  /**
   * Load module + manifest and start. Rejects (instead of hanging) when the
   * worklet, manifest or module cannot load, when a manifest section reaches past
   * the module's order list, or when the whole load takes longer than opts.timeout
   * ms (default 15000). A failed create aborts its downloads and closes the
   * AudioContext it opened.
   */
  static async create(moduleUrl, manifest, opts = {}) {
    const g = globalThis;
    if (!opts.createPlayer && (!g.isSecureContext || !('audioWorklet' in (g.AudioContext?.prototype ?? {})))) {
      throw new Error(`audio needs HTTPS — open https://${g.location?.host}${g.location?.pathname}`);
    }
    const timeout = opts.timeout ?? 15000;
    // Construct before any await so the AudioContext is created inside the user gesture.
    const player = opts.createPlayer
      ? opts.createPlayer()
      : new ChiptuneJsPlayer({ repeatCount: -1, context: opts.context });
    const ownsContext = !opts.context;
    // One deadline covers every step; each step races it, named for the error.
    const abort = new AbortController();
    const waiters = [];
    let stage = 'audio worklet', timer;
    const deadline = new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(`${stage} did not load within ${timeout} ms`)), timeout);
    });
    deadline.catch(() => {}); // a step that is racing it reports the error
    const step = (what, promise) => { stage = what; return Promise.race([promise, deadline]); };
    try {
      const initialized = waitFor(player, 'onInitialized', 'audio worklet', waiters);
      if (typeof manifest === 'string') manifest = await step(manifest, fetchChecked(manifest, (r) => r.json(), abort.signal));
      validateManifest(manifest);
      const buf = await step(moduleUrl, fetchChecked(moduleUrl, (r) => r.arrayBuffer(), abort.signal));
      await step('audio worklet', initialized);
      const ready = waitFor(player, 'onMetadata', 'module', waiters);
      player.playAdaptive(buf);
      checkOrders(manifest, (await step('module', ready))?.totalOrders);
    } catch (e) {
      abort.abort();
      disposePlayer(player, ownsContext);
      throw e;
    } finally {
      clearTimeout(timer);
      for (const settle of waiters) settle();
    }
    if (ownsContext && player.context?.state === 'suspended') {
      Promise.resolve(player.context.resume?.()).catch(() => {});
    }
    const ca = new CozyAdaptive(player, manifest);
    ca._ownsContext = ownsContext;
    ca.playing = true;
    ca._jump(manifest.loop || Object.keys(manifest.sections)[0]);
    ca.setIntensity(opts.intensity ?? 1);
    return ca;
  }

  /** 0..1 — layers with `above` greater than this are muted. */
  setIntensity(x) {
    this.intensity = Math.max(0, Math.min(1, x));
    for (const layer of this.manifest.layers || []) {
      const active = this.intensity >= (layer.above ?? 0);
      for (const ch of layer.channels) this.player.setChannelMute(ch, !active);
    }
    return this;
  }

  /** Names of layers currently sounding at this intensity. */
  activeLayers() {
    return (this.manifest.layers || [])
      .filter((l) => this.intensity >= (l.above ?? 0))
      .map((l) => l.name);
  }

  /**
   * Move to a named section at the next pattern boundary. `section` and onSection
   * follow when the worklet starts it there.
   * opts.via: play another section (e.g. a bridge) once on the way.
   * opts.now: jump immediately instead of waiting for the boundary.
   */
  transitionTo(name, opts = {}) {
    if (!Object.hasOwn(this.manifest.sections ?? {}, name)) throw new Error(`unknown section: ${name}`);
    if (opts.via && !Object.hasOwn(this.manifest.sections ?? {}, opts.via)) throw new Error(`unknown section: ${opts.via}`);
    const queue = opts.via ? [opts.via, name] : [name];
    if (opts.now || !this.playing) this._jump(queue.shift(), queue);
    else this._plan({ queue, next: true });
    return this;
  }

  onSection(cb) { this._sectionCbs.push(cb); return this; }
  onProgress(cb) { this._progressCbs.push(cb); return this; }

  pause() { this.player.pause(); this.playing = false; return this; }
  resume() {
    if (this._ownsContext && this.player.context?.state === 'suspended') {
      Promise.resolve(this.player.context.resume?.()).catch(() => {});
    }
    this.player.unpause();
    this.playing = true;
    return this;
  }
  setVolume(v) { this.player.setVol(v); return this; }
  stop() { this.player.stop(); this.playing = false; return this; }
  /** Stop and release audio resources; closes the AudioContext create() opened. */
  dispose() {
    this.playing = false;
    this._disposed = true;
    this._sectionCbs = [];
    this._progressCbs = [];
    disposePlayer(this.player, this._ownsContext);
  }

  // --- internals -------------------------------------------------------------
  // The worklet keeps the plan: the section after the current one ends (or at the
  // next order end with `next`), and `jump` starts a section right now.
  _plan(p) {
    this.player.setSections({ sections: this.manifest.sections, queue: [], next: false, ...p });
  }

  // Start `name` now; `queue` plays after it.
  _jump(name, queue = []) {
    this.section = name;
    this._plan({ queue, jump: name });
    for (const cb of this._sectionCbs) cb(name);
  }

  // The worklet started a section: a requested transition, the next part of a
  // via route, or a section looping.
  _onSection(d) {
    if (this._disposed) return;
    this.section = d.section;
    for (const cb of this._sectionCbs) cb(d.section);
  }

  _onProgress(d) {
    if (!this.playing) return;
    for (const cb of this._progressCbs) cb(d);
  }
}

function validateManifest(m) {
  const names = Object.keys(m?.sections ?? {});
  if (!names.length) throw new Error('manifest has no sections');
  for (const name of names) {
    const r = m.sections[name];
    if (!Array.isArray(r) || r.length !== 2 || !r.every(Number.isInteger) || r[0] < 0 || r[1] < r[0]) {
      throw new Error(`manifest section ${name} must be [firstOrder, lastOrder]`);
    }
  }
  if (m.loop != null && !Object.hasOwn(m.sections, m.loop)) throw new Error(`manifest loop names unknown section: ${m.loop}`);
  for (const layer of m.layers ?? []) {
    if (!Array.isArray(layer.channels) || !layer.channels.every((c) => Number.isInteger(c) && c >= 0)) {
      throw new Error(`manifest layer ${layer.name} needs integer channels`);
    }
  }
}

// Sections must lie inside the module's order list: the worklet ignores one that does not
// (SectionScheduler#plan), which would leave a jump to it silent.
function checkOrders(m, orders) {
  if (!Number.isInteger(orders)) return; // the engine did not say (a test double)
  const past = Object.entries(m.sections).filter(([, r]) => r[1] >= orders);
  if (past.length) {
    const list = past.map(([name, r]) => `${name} [${r[0]}, ${r[1]}]`).join(', ');
    throw new Error(`the module has ${orders} orders; manifest sections reach past them: ${list}`);
  }
}

async function fetchChecked(url, read, signal) {
  const res = await fetch(url, { signal });
  if (!res.ok) throw new Error(`${url}: HTTP ${res.status}`);
  return read(res);
}

// chiptune3 handlers cannot be removed, so each waiter ignores late events. A waiter
// rejected before anyone awaits it is not an unhandled rejection; `waiters` collects the
// settle functions create() calls on cleanup, so none is left pending.
function waitFor(player, event, what, waiters) {
  let settle;
  const promise = new Promise((resolve, reject) => {
    let done = false;
    settle = (fn = resolve, v) => { if (!done) { done = true; fn(v); } };
    player[event]((v) => settle(resolve, v));
    player.onError?.((e) => settle(reject, new Error(`${what} failed to load (${e?.type ?? 'error'})`)));
  });
  promise.catch(() => {});
  waiters.push(() => settle());
  return promise;
}

function disposePlayer(player, closeContext) {
  try { player.stop?.(); } catch { /* already gone */ }
  try { player.processNode?.disconnect(); } catch { /* not connected */ }
  if (closeContext && player.context?.state !== 'closed') player.context?.close?.().catch(() => {});
}
