// The tracker page (player/index.html over player/tracker.js) run in a VM with fake audio engines,
// for tests. The same harness as trackerPage() in tests/runtime.test.js, with a little more
// recorded: engine pause state, the preview worker's sample requests, and (on request) every
// JSON.stringify the page makes.
import fs from 'node:fs';
import vm from 'node:vm';
import { readWav, readWavHeader } from '../tools/wav.js';
import { report as sidReport } from '../tools/sid-compile.js';
import { gridFromSong, updateGridCell } from '../player/pattern-grid.js';
import { TrackerDoc } from '../player/tracker-doc.js';
import { resolvePreviewSample, compileSong, prgFromPsid, hostedAdmission, PUBLIC_MAX_SAMPLE_BYTES16, estimateSeconds } from '../player/compile.js';
import { unpackPattern, noteName, volName } from '../tools/it2json-core.js';
import { moduleKind, planItEdit, reportLines, handleConvertMessage } from '../player/module-edit.js';
import { sidFile } from '../player/module-kind.js';
import { readBounded, readSongJson, tooLarge, MAX_SONG_JSON_BYTES, MAX_MODULE_BYTES } from '../player/read-bounded.js';
import { gainFromPos, posFromGain, VOLUME_DEFAULT_POS } from '../player/volume-taper.js';
import * as cellEdit from '../player/cell-edit.js';
import { channelColor } from '../player/mcp-app/theme.js';

export function deferred() {
  let resolve, reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}
export const flushTasks = () => new Promise((resolve) => setImmediate(resolve));
export const plain = (v) => JSON.parse(JSON.stringify(v)); // objects made in a VM have its prototypes
export const pageSong = (title, rows = [8]) => ({ title, samples: [{ name: 'sq', synth: { wave: 'square' } }],
  patterns: rows.map((n) => ({ rows: n, channels: [{}] })), order: rows.map((_, i) => i) });

// A 16-bit PCM WAV file of `frames` frames (a ramp, so no two files of different lengths match).
export function wavBytes(frames, { channels = 1, samplerate = 22050 } = {}) {
  const data = frames * channels * 2;
  const b = Buffer.alloc(44 + data);
  b.write('RIFF', 0); b.writeUInt32LE(36 + data, 4); b.write('WAVE', 8);
  b.write('fmt ', 12); b.writeUInt32LE(16, 16); b.writeUInt16LE(1, 20); b.writeUInt16LE(channels, 22);
  b.writeUInt32LE(samplerate, 24); b.writeUInt32LE(samplerate * channels * 2, 28); b.writeUInt16LE(channels * 2, 32); b.writeUInt16LE(16, 34);
  b.write('data', 36); b.writeUInt32LE(data, 40);
  for (let i = 0; i < frames * channels; i++) b.writeInt16LE(((i * 37) % 2000) - 1000, 44 + i * 2);
  return new Uint8Array(b.buffer, b.byteOffset, b.length);
}

// What libopenmpt would report for an IT song: the pattern view's empty cells.
const displayMeta = (j) => ({ title: j.title, song: {
  channels: j.patterns[0].channels.map((_, c) => `ch ${c}`), orders: j.order.map((pat) => ({ pat })),
  patterns: j.patterns.map((p) => ({ rows: Array.from({ length: p.rows }, () => p.channels.map(() => '')) })) } });
const moduleMeta = { title: 'Module', tracker: 'Impulse Tracker', song: { channels: ['a', 'b'], orders: [{ pat: 0 }], patterns: [{ rows: [['C-5 01 .. ...', '']] }] } };

// routes: what the server answers before the page script runs ({ body } or { pending }).
// Also recorded: every fillText the canvases draw (`drawn`: { text, x, y }), the animation frames
// the page asks for (frame() runs the pending ones) and history.replaceState's URLs (`replaced`).
// modulePatterns: give the page the IT pattern reader (tools/it2json-core.js), so an .it module
// shows its patterns when it loads, as in a browser. Off by default: the older tests open a module
// as one whose grid comes only from the engine, which is what the page falls back to without it.
// engineMeta: the metadata the engine reports for a module it plays (default: a two-track module).
// spyStringify: record the length of every value the page passes to JSON.stringify (strings
// and arrays by length, objects by key count) in `stringified`.
// Module conversions run handleConvertMessage in this realm, as the worker would, after a task;
// holdConversions(true) keeps each one pending until its release(). `conversions` lists them
// ({ options, cancelled, release }).
// preview: the page as cozy-preview serves it (the <meta name="cozy-preview"> it adds). handler(url,
// init): answers a fetch before the routes (a Response, or nothing to fall through); every fetch is
// recorded with its init in `requests`. promptAnswer: what prompt() returns (a string, null, or a
// function of the message and default); `prompts` lists { text, value }. setHidden(on) sets
// document.hidden.
export function trackerPage({ confirmAnswer = true, search = '', routes: initialRoutes = {}, jsonLimit = MAX_SONG_JSON_BYTES,
  moduleLimit = MAX_MODULE_BYTES, policy, spyStringify = false, modulePatterns = false, engineMeta,
  preview = false, handler, promptAnswer = null } = {}) {
  const requests = [], prompts = [];
  const elements = new Map(), listeners = new Map(), engines = [], confirms = [], downloads = [], fetched = [], sources = [];
  const sampleRequests = [], stringified = [], conversions = [];
  const drawn = [], replaced = [];
  let frames = [];
  let holdConversions = false, holdCompiles = false;
  const compileRequests = [];
  let lastBlob = null; // the Blob of the newest download link
  let holdSamples = false;
  const routes = new Map(Object.entries(initialRoutes));
  const gradient = { addColorStop() {} };
  const drawing = new Proxy({ fillText: (text, x, y) => { drawn.push({ text: String(text), x, y }); } }, { get: (target, key) => key in target ? target[key]
    : key === 'measureText' ? () => ({ width: 7 }) : String(key).startsWith('create') ? () => gradient : () => {} });
  class Node {
    constructor(tag = 'div') { this.tagName = tag.toUpperCase(); this.children = []; this.style = {}; this.value = ''; this.textContent = ''; this.title = ''; this.classes = new Set(); }
    get classList() {
      const c = this.classes;
      return { toggle(name, on = !c.has(name)) { on ? c.add(name) : c.delete(name); }, add(name) { c.add(name); }, contains: (name) => c.has(name) };
    }
    // The tracker's markup: every data-ct element becomes a node querySelector finds.
    set innerHTML(v) {
      this.children = []; this.html = v; this.parts = new Map();
      for (const [, tag, name] of v.matchAll(/<(\w+)\b[^>]*?\bdata-ct="([\w-]+)"/g)) this.parts.set(name, new Node(tag));
    }
    querySelector(sel) { const m = /data-ct="([\w-]+)"/.exec(sel); return (m && this.parts?.get(m[1])) ?? null; }
    contains(node) { return node === this || [...(this.parts?.values() ?? [])].some((part) => part.contains(node)) || this.children.includes(node); }
    appendChild(child) { this.children.push(child); }
    append(child) { this.children.push(child); }
    // Listeners are recorded (dispatch() runs them); focus() and blur() follow a browser's order:
    // a text input whose value changed since it gained focus gets `change` before `blur`.
    addEventListener(type, fn) { (this.listeners ??= []).push([type, fn]); }
    dispatch(type, ev = {}) {
      const event = { type, target: this, preventDefault() {}, ...ev };
      this['on' + type]?.(event);
      for (const [t, fn] of this.listeners ?? []) if (t === type) fn(event);
    }
    focus() {
      if (doc.activeElement === this) return;
      doc.activeElement?.blur?.();
      doc.activeElement = this; this.focusValue = this.value;
      this.dispatch('focus');
    }
    blur() {
      if (doc.activeElement !== this) return;
      if (this.focusValue !== undefined && this.value !== this.focusValue) this.dispatch('change');
      doc.activeElement = body; this.focusValue = undefined;
      this.dispatch('blur');
    }
    setAttribute(name, v) { (this.attrs ??= {})[name] = String(v); }
    getAttribute(name) { return this.attrs?.[name] ?? null; }
    matches(sel) { return sel === ':focus-visible' && !!this.focusVisible; }
    getBoundingClientRect() { return { width: 800, height: 400, left: 0, top: 0 }; }
    getContext() { return drawing; }
    click() { if (this.download) downloads.push({ name: this.download, blob: lastBlob }); }
  }
  const pageEl = (id) => { if (!elements.has(id)) elements.set(id, new Node()); return elements.get(id); };
  const body = new Node('body');
  const doc = { getElementById: pageEl, createElement: (tag) => new Node(tag), body, documentElement: new Node('html'), activeElement: body };
  if (preview) {
    const meta = new Node('meta');
    meta.setAttribute('name', 'cozy-preview'); meta.setAttribute('content', '/__cozy/hello'); meta.setAttribute('data-prefix', '/project/');
    doc.querySelector = (sel) => (sel === 'meta[name="cozy-preview"]' ? meta : null);
  }
  pageEl('url').value = '../songs/lantern_walk.json'; // the song box's value in the markup
  const $ = (id) => pageEl('tracker').parts?.get(id) ?? pageEl(id); // tracker parts, else the page's own
  class Engine {
    constructor(kind) {
      this.kind = kind; this.handlers = []; this.plays = []; this.calls = []; this.autoMeta = true;
      this.paused = false; // like the worklets: play() and unpause() run, pause() stops
      const param = () => ({ value: 1, setValueAtTime() {}, linearRampToValueAtTime() {}, cancelScheduledValues() {} });
      this.context = { state: 'running', currentTime: 0, resume: async () => {}, suspend: async () => {}, close: async () => {},
        createAnalyser: () => ({ fftSize: 0, getFloatTimeDomainData() {} }),
        createBuffer: (n, length, samplerate) => ({ length, samplerate, duration: length / samplerate, copyToChannel() {} }),
        createGain: () => ({ gain: param(), connect() {}, disconnect() {} }),
        createBufferSource: () => {
          const src = { playbackRate: param(), started: false, cut: false, connect() {}, start() { src.started = true; }, stop(at) { if (at === undefined) src.cut = true; } };
          sources.push(src);
          return src;
        } };
      this.gain = { connect() {} };
      engines.push(this);
      queueMicrotask(() => this.fire('onInitialized'));
    }
    fire(name, v) { for (const [n, fn] of this.handlers) if (n === name) fn(v); }
    onInitialized(fn) { this.handlers.push(['onInitialized', fn]); }
    onError(fn) { this.handlers.push(['onError', fn]); }
    onMetadata(fn) { this.handlers.push(['onMetadata', fn]); }
    onProgress(fn) { this.handlers.push(['onProgress', fn]); }
    play(module) {
      this.plays.push(module);
      this.calls.push('play');
      this.paused = false;
      const meta = module.meta ?? (page.tracker.doc ? displayMeta(page.tracker.doc.json) : engineMeta ?? moduleMeta);
      if (this.autoMeta) queueMicrotask(() => this.fire('onMetadata', meta));
    }
    stop() { this.calls.push('stop'); }
    pause() { this.calls.push('pause'); this.paused = true; }
    unpause() { this.calls.push('unpause'); this.paused = false; }
    setOrderRow(o, r) { this.calls.push(['seek', o, r]); }
    setPos(seconds) { this.calls.push(['pos', seconds]); }
    setChannelMute(c, on) { (this.muteCalls ??= []).push([c, on]); } // kept apart from calls
    setVol(v) { this.calls.push(['vol', v]); }
    setTempo(v) { this.calls.push(['tempo', v]); }
    setPitch(v) { this.calls.push(['pitch', v]); }
  }
  const fetch = async (url, init) => {
    fetched.push(url);
    requests.push({ url: String(url), init });
    const answer = await handler?.(String(url), init);
    if (answer) return answer;
    if (url.startsWith('http://localhost/sid/')) // the SID driver, as the site serves it
      return { ok: true, status: 200, text: async () => fs.readFileSync(new URL('../sid/' + url.slice(21), import.meta.url), 'utf8') };
    const route = routes.get(url);
    if (!route) return { ok: false, status: 404 };
    const body = route.pending ? await route.pending.promise : route.body;
    if (body instanceof Response) return body;
    return new Response(body instanceof ArrayBuffer ? body : JSON.stringify(body));
  };
  // The preview worker, run in this realm: the request copies the JSON when it is posted.
  const createPreviewCompiler = () => ({
    // holdCompiles(true): a compile waits for its release() (listed in compileRequests).
    compile(j, o) {
      const json = structuredClone(j), run = () => compileSong(json, { policy, ...o, fetch });
      if (!holdCompiles) return run();
      const pending = deferred();
      compileRequests.push({ json, release: () => pending.resolve(run()) });
      return pending.promise;
    },
    // A held request waits for its release() (holdSamples(true)).
    sample(d, o) {
      const request = { def: structuredClone(d), options: o };
      sampleRequests.push(request);
      const resolve = () => resolvePreviewSample(request.def, { ...o, fetch });
      if (!holdSamples) return resolve();
      const pending = deferred();
      request.release = () => pending.resolve(resolve());
      return pending.promise;
    },
    admit(j, o) { return Promise.resolve(hostedAdmission(structuredClone(j), { policy, ...o })); },
    dispose() {},
  });
  // The module converter (player/module-edit.js createModuleConverter): the worker's handler in
  // this realm, its reply copied as posting would copy it.
  const createModuleConverter = () => ({
    convert(buf, options) {
      const bytes = new Uint8Array(buf).slice();
      const pending = deferred();
      const request = { options: structuredClone(options), cancelled: false, settled: false };
      const settle = (reply) => { if (!request.settled) { request.settled = true; pending.resolve(reply); } };
      request.release = () => settle(structuredClone(handleConvertMessage({ id: conversions.length, op: 'convert', bytes, options: request.options })));
      conversions.push(request);
      if (!holdConversions) setImmediate(request.release);
      return { promise: pending.promise, cancel: () => { request.cancelled = true; settle({ ok: false, cancelled: true, errors: ['conversion cancelled'] }); } };
    },
    dispose() {},
  });
  const timers = new Map();
  let nextTimer = 1;
  const context = vm.createContext({
    ChiptuneJsPlayer: class extends Engine { constructor() { super('it'); } },
    SidPlayer: class extends Engine {
      constructor() { super('sid'); this.loads = []; }
      play(module) { this.loads.push(module); super.play(module); }
      setModel(model) { this.calls.push(['model', model]); }
    },
    readWav, readWavHeader, sidReport, prgFromPsid, TrackerDoc, gridFromSong, updateGridCell, createPreviewCompiler,
    PUBLIC_MAX_SAMPLE_BYTES16, moduleKind, sidFile, planItEdit, reportLines, createModuleConverter,
    gainFromPos, posFromGain, VOLUME_DEFAULT_POS, channelColor, ...cellEdit,
    readBounded, readSongJson: (r) => readSongJson(r, jsonLimit), tooLarge, MAX_SONG_JSON_BYTES: jsonLimit, MAX_MODULE_BYTES: moduleLimit,
    window: { isSecureContext: true, AudioContext: class { get audioWorklet() { return {}; } },
      history: { replaceState: (state, title, url) => { replaced.push(String(url)); } } },
    estimateSeconds, ...(modulePatterns ? { unpackPattern, noteName, volName } : {}),
    document: doc,
    location: { origin: 'http://localhost', search, host: 'localhost', pathname: '/player/' },
    addEventListener(type, fn) { listeners.set(type, [...(listeners.get(type) ?? []), fn]); },
    removeEventListener(type, fn) { listeners.set(type, (listeners.get(type) ?? []).filter((f) => f !== fn)); },
    requestAnimationFrame: (fn) => { frames.push(fn); return frames.length; }, cancelAnimationFrame() {}, devicePixelRatio: 1,
    setTimeout: (fn) => { timers.set(nextTimer, fn); return nextTimer++; }, clearTimeout: (id) => { timers.delete(id); },
    confirm: (text) => { confirms.push(text); return confirmAnswer; },
    prompt: (text, value) => { prompts.push({ text, value }); return typeof promptAnswer === 'function' ? promptAnswer(text, value) : promptAnswer; },
    fetch, URL: class extends URL { static createObjectURL(blob) { lastBlob = blob; return 'blob:test'; } static revokeObjectURL() {} },
    URLSearchParams, Blob, TextDecoder, TextEncoder, console, queueMicrotask, structuredClone,
  });
  if (spyStringify) {
    const realJSON = vm.runInContext('JSON', context);
    const size = (v) => typeof v === 'string' || Array.isArray(v) ? v.length : v && typeof v === 'object' ? Object.keys(v).length : 0;
    context.JSON = { parse: realJSON.parse, stringify: (v, ...rest) => { stringified.push({ value: v, size: size(v) }); return realJSON.stringify(v, ...rest); } };
  }
  const strip = (source) => source.replace(/^import [^\n]+$/gm, '');
  const component = strip(fs.readFileSync(new URL('../player/tracker.js', import.meta.url), 'utf8')).replace(/^export /gm, '');
  const html = fs.readFileSync(new URL('../player/index.html', import.meta.url), 'utf8');
  const start = html.indexOf('<script type="module">') + '<script type="module">'.length;
  const source = strip(html.slice(start, html.indexOf('</script>', start)));
  const page = vm.runInContext(`"use strict";
    const mountTracker = (() => { ${component}; return mountTracker; })();
    ${source}
    ;({ tracker, mountTracker })`, context);
  const key = async (k, code = 'Key' + k.toUpperCase(), mods = {}) =>
    Promise.all((listeners.get('keydown') ?? []).map((fn) => fn({ key: k, code, target: body, preventDefault() {}, ...mods })));
  const settled = async () => { for (let i = 0; i < 5; i++) await flushTasks(); };
  const serve = (url, body) => routes.set(url, { body });
  const load = async (url) => { $('url').value = url; $('loadUrl').onclick(); await settled(); };
  const play = async () => { $('play').onclick(); await settled(); };
  const state = () => page.tracker.state;
  const mount = (options) => { const el = new Node(); return { tracker: page.mountTracker(el, options), $: (name) => el.parts.get(name) }; };
  const runTimers = async () => { const due = [...timers.values()]; timers.clear(); for (const fn of due) fn(); await settled(); };
  // A mouse press on `node` as a browser runs it: mousedown listeners first, then the press moves
  // focus to `node`, which blurs (and so commits) the input that had it.
  const mousedown = (node, ev = {}) => { node.dispatch('mousedown', ev); node.focus(); };
  // An event on the window (drop, dragover...): runs the page's listeners for `type`.
  const windowEvent = async (type, ev = {}) => Promise.all((listeners.get(type) ?? []).map((fn) => fn({ type, preventDefault() {}, ...ev })));
  // Runs the animation frames the page asked for (each asks for the next): `n` frames.
  const frame = (n = 1) => { for (let i = 0; i < n; i++) { const due = frames; frames = []; for (const fn of due) fn(); } };
  return { drawn, replaced, frame, tracker: page.tracker, state, $, key, document: doc, mousedown, windowEvent, engines, serve, load, play, settled, confirms, downloads, mount, fetched,
    runTimers, sources, sampleRequests, stringified, holdSamples: (on) => { holdSamples = on; },
    conversions, holdConversions: (on) => { holdConversions = on; },
    compileRequests, holdCompiles: (on) => { holdCompiles = on; },
    requests, prompts, setHidden: (on) => { doc.hidden = on; } };
}
