import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import { X68K_TRACKS, formatOpmNote, soundingNote } from '../x68k/opm-player.js';

const ROOT = fileURLToPath(new URL('../', import.meta.url));
const WASM_PATH = path.join(ROOT, 'player/vendor/ymfm/hbo-ym2151.wasm');
const TRACK_DIR = path.join(ROOT, 'demos/x68k');

function instantiateWasm() {
  const bytes = fs.readFileSync(WASM_PATH);
  const mod = new WebAssembly.Module(bytes);
  return { mod, w: new WebAssembly.Instance(mod, {}).exports, bytes };
}

function loadTrack(w, filename) {
  const buf = fs.readFileSync(path.join(TRACK_DIR, filename));
  assert.ok(buf.length <= w.hbo_wasm_file_max(), `${filename} fits in WASM buffer`);
  new Uint8Array(w.memory.buffer, w.hbo_wasm_file(), buf.length).set(buf);
  assert.equal(w.hbo_wasm_load(buf.length), 0, `${filename} loads cleanly`);
  return buf;
}

function renderRmsDb(w, seconds, sr = 48000) {
  const total = Math.floor(seconds * sr);
  let sumSq = 0, peak = 0, rendered = 0, alive = 1;
  while (rendered < total) {
    const n = Math.min(128, total - rendered);
    alive = w.hbo_wasm_render(n, sr);
    const L = new Float32Array(w.memory.buffer, w.hbo_wasm_out_l(), n);
    const R = new Float32Array(w.memory.buffer, w.hbo_wasm_out_r(), n);
    for (let i = 0; i < n; i++) {
      const m = 0.5 * (L[i] + R[i]);
      sumSq += m * m;
      peak = Math.max(peak, Math.abs(L[i]), Math.abs(R[i]));
    }
    rendered += n;
    if (!alive) break;
  }
  const rmsDb = 10 * Math.log10(sumSq / Math.max(1, rendered) + 1e-14);
  return { rmsDb, peak, rendered, alive };
}

test('hbo-ym2151.wasm is standalone freestanding with zero host imports', () => {
  const { mod, bytes } = instantiateWasm();
  assert.deepEqual(WebAssembly.Module.imports(mod), []);
  assert.ok(bytes.length > 8192 && bytes.length < 131072, `unexpected wasm size: ${bytes.length}`);
});

test('all 25 X68000 showcase HBO tracks exist, match metadata, and synthesize live audio', () => {
  assert.equal(X68K_TRACKS.length, 25);
  const { w } = instantiateWasm();
  for (const t of X68K_TRACKS) {
    loadTrack(w, t.file);
    assert.equal(w.hbo_wasm_channels(), t.ch, `${t.file} channel count`);
    assert.equal(w.hbo_wasm_patches(), t.patches, `${t.file} patch count`);
    assert.equal(w.hbo_wasm_is_looping() !== 0, t.loop, `${t.file} loop flag`);
    // Render 2.5 s at 48 kHz sequentially on the same chip instance (verifies hbo.c shadow stays coherent).
    const { rmsDb, peak } = renderRmsDb(w, 2.5, 48000);
    assert.ok(rmsDb > -45 && peak > 0.01, `${t.file} audible (rms=${rmsDb.toFixed(1)} dB, peak=${peak.toFixed(3)})`);
  }
});

test('channel mute mask silences audio and unmute restores synthesis', () => {
  const { w } = instantiateWasm();
  loadTrack(w, 'song_boss.hbo');
  const full = renderRmsDb(w, 1.5, 48000);
  assert.ok(full.rmsDb > -30, `unmuted boss audible: ${full.rmsDb.toFixed(1)} dB`);

  w.hbo_wasm_set_mute(0xFF);
  // Drain 0.35 s for any held notes to key-off cleanly, then measure silence.
  renderRmsDb(w, 0.35, 48000);
  const muted = renderRmsDb(w, 0.5, 48000);
  assert.ok(muted.rmsDb < -70, `muted channels silent: ${muted.rmsDb.toFixed(1)} dB`);

  w.hbo_wasm_set_mute(0);
  const restored = renderRmsDb(w, 1.0, 48000);
  assert.ok(restored.rmsDb > -30, `unmuted boss restored: ${restored.rmsDb.toFixed(1)} dB`);
});

test('one-shot tracks finish cleanly and looping tracks cross loop seam seamlessly', () => {
  const { w } = instantiateWasm();
  // One-shot jingle finishes well under 12 s.
  loadTrack(w, 'song_clear.hbo');
  const clear = renderRmsDb(w, 12.0, 16000);
  assert.equal(clear.alive, 0, 'song_clear.hbo finishes after release tail');
  assert.equal(w.hbo_wasm_playing(), 0);

  // Looping track advances past loop 1 and stays audible.
  loadTrack(w, 'song_stage10.hbo');
  const loopRun = renderRmsDb(w, 80.0, 16000);
  assert.equal(loopRun.alive, 1, 'looping song stays alive');
  assert.ok(w.hbo_wasm_loops() >= 1, `expected >= 1 loop, got ${w.hbo_wasm_loops()}`);
  const afterLoop = renderRmsDb(w, 1.5, 48000);
  assert.ok(afterLoop.rmsDb > -35, `audio continues after loop seam (${afterLoop.rmsDb.toFixed(1)} dB)`);
});

test('invalid HBO payloads are rejected without trapping', () => {
  const { w } = instantiateWasm();
  const mem = new Uint8Array(w.memory.buffer, w.hbo_wasm_file(), 64);
  mem.fill(0);
  assert.equal(w.hbo_wasm_load(0), -1);
  assert.equal(w.hbo_wasm_load(16), -1);
  assert.equal(w.hbo_wasm_load(64), -1);
  assert.equal(w.hbo_wasm_load(w.hbo_wasm_file_max() + 1), -1);
});

test('hbo-worklet.js avoids APIs unavailable in AudioWorkletGlobalScope', () => {
  const src = fs.readFileSync(path.join(ROOT, 'x68k/hbo-worklet.js'), 'utf8');
  assert.ok(!/\bTextEncoder\b/.test(src), 'no TextEncoder in AudioWorklet');
  assert.ok(!/\bfetch\s*\(/.test(src), 'no fetch() in AudioWorklet');
  assert.ok(/registerProcessor\s*\(\s*'hbo-ym2151-processor'/.test(src));
  assert.equal(formatOpmNote(-1), '---');
  assert.equal(formatOpmNote(0), 'C#1');
  assert.equal(formatOpmNote(11), 'C2');
});

// ---------- the playlist ----------
test('the playlist names every file in demos/x68k and states its size', () => {
  assert.deepEqual(X68K_TRACKS.map((t) => t.file).sort(), fs.readdirSync(TRACK_DIR).sort());
  for (const t of X68K_TRACKS) {
    const bytes = fs.statSync(path.join(TRACK_DIR, t.file)).size;
    assert.equal(t.kb, Math.round(bytes / 102.4) / 10, `${t.file} size in KiB`);
  }
});

test('a channel\'s note is named as it sounds at 4 MHz, two semitones above its key code', () => {
  // Measured on the engine: key code note 54 on the title song's lead sounds at 440 Hz, the
  // tracker's A5; 45 at 262 Hz, C5. The key code alone would read G5 and A#4.
  assert.equal(formatOpmNote(54), 'G5');
  assert.equal(soundingNote(54), 'A5');
  assert.equal(soundingNote(45), 'C5');
  assert.equal(soundingNote(-1), '---');
});

// ---------- the worklet (x68k/hbo-worklet.js), on the real engine ----------
function worklet(sampleRate = 16000) {
  const posted = [];
  let Processor = null;
  const context = vm.createContext({
    sampleRate, WebAssembly, Uint8Array, Float32Array,
    AudioWorkletProcessor: class { constructor() { this.port = { postMessage: (m) => posted.push(m), onmessage: null }; } },
    registerProcessor: (_name, cls) => { Processor = cls; },
  });
  vm.runInContext(fs.readFileSync(path.join(ROOT, 'x68k/hbo-worklet.js'), 'utf8'), context);
  const proc = new Processor({ processorOptions: { wasm: new Uint8Array(fs.readFileSync(WASM_PATH)) } });
  const out = [[new Float32Array(128), new Float32Array(128)]];
  const send = (cmd, val) => proc.port.onmessage({ data: { cmd, val } });
  // Renders until `done()` or `seconds` have passed; answers the seconds rendered.
  const run = (seconds, done = () => false) => {
    let quanta = 0;
    const max = Math.ceil(seconds * sampleRate / 128);
    while (quanta < max && !done()) { proc.process([], out); quanta++; }
    return quanta * 128 / sampleRate;
  };
  const last = (cmd) => posted.findLast((m) => m.cmd === cmd);
  return { posted, send, run, last, ended: () => posted.some((m) => m.cmd === 'ended') };
}
const hbo = (file) => new Uint8Array(fs.readFileSync(path.join(TRACK_DIR, file)));

test('loop off: a looping song ends the first time it reaches its loop point', () => {
  const w = worklet();
  w.send('load', { hbo: hbo('song_stage10.hbo'), loopMode: 'once' });
  assert.equal(w.last('loaded').isLooping, true);
  const seconds = w.run(120, w.ended);
  assert.ok(w.ended(), 'the song ended');
  assert.equal(w.last('pos').loops, 1);
  const track = X68K_TRACKS.find((t) => t.file === 'song_stage10.hbo');
  assert.ok(Math.abs(seconds - track.dur) < 1.5, `one pass is ${seconds.toFixed(1)} s, the playlist says ${track.dur}`);
});

test('loop switched off after the song went round: it ends at the next loop point, not at once', () => {
  const w = worklet();
  w.send('load', { hbo: hbo('song_stage10.hbo'), loopMode: 'loop' });
  w.run(120, () => (w.last('pos')?.loops ?? 0) >= 1);
  assert.equal(w.last('pos').loops, 1, 'the song went round once');
  assert.equal(w.ended(), false);
  w.send('loop', { loopMode: 'once' });
  const more = w.run(5);
  assert.equal(w.ended(), false, 'it plays on');
  const rest = w.run(120, w.ended);
  assert.ok(w.ended());
  assert.equal(w.last('pos').loops, 2);
  assert.ok(more + rest > 20, `the second pass played (${(more + rest).toFixed(1)} s)`);
  // On again before the loop point: it does not end.
  const again = worklet();
  again.send('load', { hbo: hbo('song_stage10.hbo'), loopMode: 'once' });
  again.run(10);
  again.send('loop', { loopMode: 'loop' });
  again.run(100);
  assert.equal(again.ended(), false);
  assert.ok(again.last('pos').loops >= 1);
});

// ---------- the page and its player (x68k/index.html, x68k/opm-player.js) ----------
const playerSource = fs.readFileSync(path.join(ROOT, 'x68k/opm-player.js'), 'utf8');
const pageSource = fs.readFileSync(path.join(ROOT, 'x68k/index.html'), 'utf8');

test('the X68000 page has the listen page\'s palette, and its player draws no gradient and no small text', () => {
  const vars = (h) => /:root\s*\{([^}]*)\}/.exec(h)[1].replace(/\/\*.*?\*\//g, '').replace(/\s+/g, '');
  assert.equal(vars(pageSource), vars(fs.readFileSync(path.join(ROOT, 'listen/index.html'), 'utf8')));
  for (const [name, source] of [['opm-player.js', playerSource], ['hbo-worklet.js', fs.readFileSync(path.join(ROOT, 'x68k/hbo-worklet.js'), 'utf8')]]) {
    assert.doesNotMatch(source, /gradient\(|create(?:Linear|Radial|Conic)Gradient|shadowBlur/i, `${name} draws a gradient or a glow`);
  }
  const css = playerSource.slice(playerSource.indexOf('const CSS = `'), playerSource.indexOf('`;', playerSource.indexOf('const CSS = `')));
  const rems = [...css.matchAll(/font(?:-size)?\s*:\s*(?:[^;{}"]*?\s)?(\d*\.?\d+)rem/g)].map((m) => Number(m[1]));
  assert.ok(rems.length > 10);
  assert.deepEqual(rems.filter((r) => r < 0.75), [], 'sizes under .75rem');
  assert.doesNotMatch(css, /opacity\s*:/, 'no dimmed text');
  assert.match(css, /button:focus-visible[^{]*\{\s*outline:2px solid/);
  assert.match(css, /prefers-reduced-motion: reduce\) \{\s*\.opm \.opm-eq i \{ animation:none; \}/);
  assert.match(fs.readFileSync(path.join(ROOT, 'sitemap.xml'), 'utf8'), /<loc>https:\/\/tracker\.coze\.org\/x68k\/<\/loc>/);
  assert.ok(fs.existsSync(path.join(ROOT, 'player/vendor/ymfm/LICENSE')), 'the BSD notice sits beside the built engine');
});

function fakeNode(extra = {}) {
  const parts = new Map();
  const node = {
    children: [], style: {}, dataset: {}, textContent: '', innerHTML: '', hidden: false, width: 0, height: 0, value: '', title: '',
    attributes: {}, listeners: {}, classes: new Set(),
    classList: { toggle(name, on) { on ? node.classes.add(name) : node.classes.delete(name); } },
    addEventListener(type, fn) { node.listeners[type] = fn; },
    setAttribute(name, value) { node.attributes[name] = String(value); },
    removeAttribute(name) { delete node.attributes[name]; },
    appendChild(child) { node.children.push(child); },
    querySelector(sel) { if (!parts.has(sel)) parts.set(sel, fakeNode()); return parts.get(sel); },
    getBoundingClientRect: () => ({ width: 100, height: 40 }),
    getContext: () => new Proxy({}, { get: () => () => {} }),
    click(event = {}) { node.listeners.click?.(event); },
    ...extra,
  };
  return node;
}

// The player mounted on a fake page, with a fake AudioContext and worklet node. `say` delivers a
// message from the worklet; `posted` are the messages sent to it.
function showcase({ reduced = false, hash = '' } = {}) {
  const nodes = new Map(), frames = [], timeouts = [], docListeners = {}, posted = [], bgCalls = [], created = [];
  const chs = Array.from({ length: 8 }, () => fakeNode());
  const vmodes = ['wave', 'bars', 'rings'].map((m) => fakeNode({ dataset: { m } }));
  const container = {
    innerHTML: '',
    querySelector(sel) { if (!nodes.has(sel)) nodes.set(sel, fakeNode()); return nodes.get(sel); },
    querySelectorAll: (sel) => (sel === '.opm-ch' ? chs : sel === '.opm-vmode' ? vmodes : []),
  };
  const document = {
    visibilityState: 'visible', baseURI: 'http://localhost/x68k/',
    getElementById: () => null, createElement: () => { const n = fakeNode(); created.push(n); return n; }, head: { appendChild() {} },
    addEventListener(type, fn) { docListeners[type] = fn; }, removeEventListener() {},
  };
  const media = { matches: reduced, addEventListener() {}, removeEventListener() {} };
  let port = null, clock = 0, nextId = 0;
  const net = { fail: false };
  class AudioContext {
    constructor() { this.state = 'running'; this.destination = {}; }
    get audioWorklet() { return { addModule: async () => {} }; }
    createGain() { return { gain: { value: 1 }, connect() {}, disconnect() {} }; }
    createAnalyser() { return { fftSize: 8, frequencyBinCount: 4, connect() {}, disconnect() {}, getFloatTimeDomainData(a) { a.fill(0.25); }, getByteFrequencyData(a) { a.fill(128); } }; }
    async resume() {} async close() {}
  }
  class AudioWorkletNode {
    constructor() { port = this.port = { postMessage: (m) => posted.push(m), onmessage: null }; }
    connect() {} disconnect() {}
  }
  const bg = new Proxy({}, { get: (_t, name) => (...args) => { bgCalls.push([name, ...args]); } });
  const context = vm.createContext({
    window: { isSecureContext: true, AudioContext }, AudioContext, AudioWorkletNode, document, console, devicePixelRatio: 1,
    URL, URLSearchParams, location: { search: '', hash }, history: { replaceState() {} }, performance: { now: () => clock },
    matchMedia: () => media, addEventListener() {}, removeEventListener() {},
    requestAnimationFrame: (fn) => { frames.push(fn); return ++nextId; }, cancelAnimationFrame() {},
    setTimeout: (fn, ms) => { timeouts.push({ fn, ms }); return ++nextId; }, clearTimeout() {},
    fetch: async (url) => (net.fail && !String(url).endsWith('.wasm') ? { ok: false, status: 500 } : { ok: true, arrayBuffer: async () => new ArrayBuffer(4) }),
    createBackgroundAudio: () => bg, gainFromPos: (p) => p, VOLUME_DEFAULT_POS: 0.87,
  });
  const source = playerSource.replace(/^import [^\n]+\n/gm, '').replace(/import\.meta\.url/g, '"http://localhost/x68k/opm-player.js"')
    .replace(/^export /gm, '');
  vm.runInContext(source, context);
  const mounted = context.mountX68kShowcase(container, { base: '/', keyboard: true });
  const runFrames = (max = 1) => { let n = 0; while (frames.length && n < max) { frames.shift()(); n++; } return n; };
  const report = (over = {}) => ({ cmd: 'pos', pos: 1, loops: 0, ticks: 60, channels: 6, nb: 240,
    levels: [255, 128, 0, 0, 0, 0, 0, 0], pans: [3, 1, 2, 3, 3, 3, 0, 0], notes: [54, 45, -1, -1, -1, -1, -1, -1], algs: [4, 5, 0, 0, 0, 0, 0, 0], ...over });
  return { net, mounted, nodes, chs, vmodes, frames, timeouts, runFrames, document, docListeners, posted, bgCalls, created, report,
    say: (data) => port.onmessage({ data }), tick: (ms) => { clock += ms; },
    rows: () => created.filter((n) => n.attributes.role === 'button') };
}
const settle = () => new Promise((resolve) => setImmediate(resolve));
const STAGE_1 = X68K_TRACKS.findIndex((t) => t.file === 'song_stage1.hbo');

test('the showcase draws one idle frame at mount and animates only while a track plays and shows', async () => {
  const page = showcase();
  assert.equal(page.runFrames(10), 1, 'one idle frame, then nothing');
  await page.mounted.playTrack(STAGE_1); await settle();
  assert.equal(page.mounted.state, 'playing');
  assert.equal(page.runFrames(5), 5, 'a frame per frame while playing');
  page.document.visibilityState = 'hidden';
  assert.equal(page.runFrames(10), 1, 'the loop ends while the tab is hidden');
  page.document.visibilityState = 'visible';
  page.docListeners.visibilitychange();
  assert.equal(page.frames.length, 1, 'and starts again when it shows');
  page.mounted.stopAll();
  assert.equal(page.runFrames(10), 1, 'stopping draws one idle frame and ends the loop');
  assert.equal(page.frames.length, 0);
});

test('with reduced motion the showcase draws, and moves its meters, about four times a second', async () => {
  const page = showcase({ reduced: true });
  page.runFrames();
  await page.mounted.playTrack(STAGE_1); await settle();
  page.runFrames();
  assert.equal(page.frames.length, 0);
  assert.deepEqual(page.timeouts.map((t) => t.ms), [250]);
  const bar = page.chs[0].querySelector('.opm-ch-bar i');
  page.tick(1000); page.say(page.report());
  assert.equal(bar.style.height, '100%');
  page.tick(100); page.say(page.report({ levels: [0, 0, 0, 0, 0, 0, 0, 0] }));
  assert.equal(bar.style.height, '100%', 'a report 100 ms later is not drawn');
  page.tick(200); page.say(page.report({ levels: [0, 0, 0, 0, 0, 0, 0, 0] }));
  assert.equal(bar.style.height, '0%');
});

test('the mixer shows sounding notes, mutes and solos the channels a song uses, and leaves the rest alone', async () => {
  const page = showcase();
  await page.mounted.playTrack(STAGE_1); await settle();
  page.say(page.report());
  const note = (c) => page.chs[c].querySelector('[data-note]').textContent;
  assert.deepEqual([note(0), note(1), note(2), note(6)], ['A5', 'C5', '---', 'SFX']);
  assert.equal(page.chs[0].querySelector('[data-pan]').textContent, 'C');
  assert.equal(page.chs[1].querySelector('[data-pan]').textContent, 'L');
  assert.equal(page.chs[7].attributes['aria-disabled'], 'true');
  const masks = () => page.posted.filter((m) => m.cmd === 'mute').map((m) => m.val.mask);
  page.chs[1].click();
  assert.equal(masks().at(-1), 0b10);
  assert.equal(page.chs[1].attributes['aria-pressed'], 'true');
  assert.equal(note(1), 'MUTE');
  page.chs[2].click({ shiftKey: true });
  assert.equal(masks().at(-1), 0b111011, 'solo mutes the other five of the song\'s six channels');
  page.chs[2].click({ shiftKey: true });
  assert.equal(masks().at(-1), 0, 'solo again unmutes all');
  const before = masks().length;
  page.chs[7].click();
  assert.equal(masks().length, before, 'a channel the song does not use is not a control');
});

test('the showcase tells the lock screen what plays, and the loop switch reaches the worklet', async () => {
  const page = showcase();
  const names = () => page.bgCalls.map((c) => c[0]);
  const playing = page.mounted.playTrack(STAGE_1);
  assert.deepEqual(names().slice(-3), ['playing', 'describe', 'position'], 'inside the click, before anything is awaited');
  assert.equal(page.bgCalls.find((c) => c[0] === 'describe')[1].title, 'Stage 1 · Tharsis Belt');
  await playing; await settle();
  assert.ok(names().includes('watch'));
  assert.equal(page.posted.find((m) => m.cmd === 'load').val.loopMode, 'loop');
  assert.ok(Number.isNaN(page.bgCalls.findLast((c) => c[0] === 'position')[1]), 'a song that loops for ever has no length');
  page.nodes.get('.opm-loop').click();
  assert.equal(page.posted.findLast((m) => m.cmd === 'loop').val.loopMode, 'once');
  assert.equal(page.nodes.get('.opm-loop').attributes['aria-pressed'], 'false');
  assert.equal(page.bgCalls.findLast((c) => c[0] === 'position')[1], X68K_TRACKS[STAGE_1].dur);
  page.mounted.togglePlay();
  assert.equal(names().at(-2), 'paused');
  assert.equal(page.nodes.get('.opm-play').attributes['aria-label'], 'play');
  page.mounted.togglePlay();
  page.say({ cmd: 'ended' }); await settle(); await settle();
  assert.equal(page.mounted.currentTrack.file, X68K_TRACKS[STAGE_1 + 1].file, 'the next track starts when one ends');
  page.mounted.stopAll();
  assert.equal(names().at(-1), 'stopped');
});

test('a link that names a track opens the page on it without starting it', () => {
  const page = showcase({ hash: '#song_boss_w2' });
  assert.equal(page.mounted.currentTrack.title, 'World 2 Herald');
  assert.equal(page.mounted.state, 'stopped');
  assert.equal(page.posted.length, 0);
  assert.equal(page.nodes.get('.opm-title').textContent, 'World 2 Herald');
});

test('a track that cannot be fetched does not leave the one before it playing', async () => {
  const page = showcase();
  await page.mounted.playTrack(STAGE_1); await settle();
  page.net.fail = true;
  await page.mounted.playTrack(STAGE_1 + 1); await settle();
  assert.equal(page.mounted.state, 'stopped');
  assert.match(page.nodes.get('.opm-title').textContent, /^Could not play Stage 2 · Verdigris: HTTP 500/);
  const cmds = page.posted.map((m) => m.cmd);
  assert.ok(cmds.lastIndexOf('stop') > cmds.lastIndexOf('load'), 'the engine was stopped after its last load');
  assert.equal(page.bgCalls.at(-1)[0], 'stopped');
});
