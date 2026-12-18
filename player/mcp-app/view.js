import { createBridge, structuredOf, fetchChunks, positionAt, frameOfOrderRow, loopSpan, mutedChannels, createGate, waitForFrames, Cancelled, UI_PROTOCOL_VERSION } from './bridge.js';
import { createEditor, saveAndTell } from './editor.js';
import { cellString, EMPTY_CELL } from '../pattern-grid.js';
import { volDecimal } from '../cell-edit.js';
import { resolveTheme, createThemeStore, channelCss, THEME_CHOICES } from './theme.js';
import { openSite, SITE_URL } from './site.js';
/**
 * The cozy-tracker player panel (an MCP App view): plays a song or a module in the chat, and
 * edits a song JSON. tools/mcp-app.js inlines this file, with bridge.js, editor.js and the
 * tracker's own document, grid and cell files, into the ui:// resource; it runs as one inline
 * module script and fetches nothing.
 *
 * Playback, in order of preference (the panel says which path is in use):
 *   a. "libopenmpt in this panel": the libopenmpt AudioWorklet (WebAssembly) bundled into the page,
 *      loaded from a blob: URL (a data: URL if blob: is refused), playing the compiled module.
 *      Mute and solo go to the worklet, as in the browser tracker.
 *   b. "server render": the server renders 22,050 Hz mono 16-bit PCM (player_chunk kind pcm) with
 *      the muted channels silent, played as a Web Audio buffer, or through an <audio> element as
 *      a WAV when Web Audio fails. A mute change asks for a new render.
 *   c. none: the panel says so and stays a viewer (order list and patterns).
 * Editing (a song JSON with no generator beside it): editor.js, on the tracker's TrackerDoc and
 * cell rules. Edits compile on the server (player_compile) and play here without being saved;
 * Save writes the file (player_save), then tells the model through ui/update-model-context.
 * Nobody listens here: the diagnostics record that code ran (frames rendered, clocks advancing,
 * promises resolved), not that anyone heard a sound.
 */

const $ = (id) => document.getElementById(id);
const APP_INFO = { name: 'cozy-tracker-player', version: '0.2.0' };
const DISPLAY_MODES = ['inline', 'fullscreen'];

// ---- diagnostics -------------------------------------------------------------------------------

const diag = {
  started: new Date().toISOString(),
  checks: new Map(), // name -> { status: 'ok' | 'fail' | 'pending' | 'not run', detail }
  violations: [],
  policy: null, // the CSP text a violation report carried
  notes: [],
  playback: 'not started',
};
const CHECKS = [
  ['wasm.compile', 'WebAssembly.compile (a tiny module)'],
  ['wasm.instantiate', 'WebAssembly.instantiate'],
  ['js.eval', 'new Function (unsafe-eval)'],
  ['worker.blob', 'Web Worker from a blob: URL'],
  ['host.toolCall', 'tools/call through the host (player_pattern)'],
  ['host.resourcesRead', 'resources/read through the host (cozy://guide/format)'],
  ['audio.context', 'AudioContext created, state after a click'],
  ['audio.oscillator', 'oscillator beep through Web Audio'],
  ['worklet.blob', 'audioWorklet.addModule from a blob: URL'],
  ['worklet.data', 'audioWorklet.addModule from a data: URL'],
  ['media.blob', '<audio> playing a generated WAV from a blob: URL'],
  ['media.data', '<audio> playing a generated WAV from a data: URL'],
  ['libopenmpt.worklet', 'libopenmpt worklet ready (WebAssembly inside the AudioWorklet)'],
  ['module.fetch', 'compiled module fetched in chunks (player_chunk)'],
  ['pcm.fetch', 'server render fetched in chunks (player_chunk)'],
  ['song.fetch', 'song text fetched for editing (player_chunk kind song)'],
  ['edit.compile', 'an edit compiled by the server (player_compile)'],
  ['edit.save', 'Save through the host (player_save)'],
  ['host.modelContext', 'ui/update-model-context after a save'],
  ['host.displayMode', 'ui/request-display-mode from the Larger button'],
  ['clipboard', 'copy the diagnostics to the clipboard'],
  ['chat.message', 'ui/message: a message sent to the chat'],
  ['host.openLink', 'the site link: ui/open-link, then window.open'],
  ['fonts', 'the embedded fonts (data: URLs) loaded'],
];
for (const [name] of CHECKS) diag.checks.set(name, { status: 'not run', detail: '' });

/** An error as one line of text, long URLs (a data: URL can be megabytes) cut. */
const errText = (e) => {
  const t = e && (e.name || e.message) ? `${e.name ?? 'Error'}: ${e.message ?? ''}`.trim() : String(e);
  return t.replace(/(data:[\w/+.-]+;base64,)\S{20,}/g, '$1…').slice(0, 600);
};
function check(name, status, detail = '') {
  diag.checks.set(name, { status, detail: String(detail) });
  scheduleDiag();
}
const note = (text) => { diag.notes.push(`${new Date().toISOString().slice(11, 23)} ${text}`); if (diag.notes.length > 40) diag.notes.shift(); scheduleDiag(); };
/** Run `fn`, recording ok with its result or fail with the error text. */
async function measure(name, fn) {
  check(name, 'pending');
  try { const detail = await fn(); check(name, 'ok', detail ?? ''); return true; } catch (e) {
    if (e instanceof Cancelled) { check(name, 'not run', 'stopped before it finished'); throw e; }
    check(name, 'fail', errText(e)); return false;
  }
}
const withTimeout = (p, ms, what) => Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(new Error(`${what}: no result within ${ms} ms`)), ms))]);

document.addEventListener('securitypolicyviolation', (e) => {
  diag.violations.push(`${e.effectiveDirective || e.violatedDirective}: blocked ${e.blockedURI || '(inline)'}${e.disposition === 'report' ? ' (report only)' : ''}`);
  if (e.originalPolicy) diag.policy = e.originalPolicy;
  scheduleDiag();
});

let bridge = null;

function diagText() {
  const s = bridge?.state ?? {};
  const ctx = s.hostContext ?? {};
  const vars = ctx.styles?.variables && typeof ctx.styles.variables === 'object' ? Object.keys(ctx.styles.variables) : [];
  let permissions = 'not available (no document.featurePolicy)';
  try { if (document.featurePolicy) permissions = document.featurePolicy.allowedFeatures().filter((f) => /autoplay|clipboard|microphone|camera|fullscreen|encrypted|midi|speaker|display-capture/.test(f)).join(', ') || '(none of the listed)'; } catch (e) { permissions = errText(e); }
  let storage = 'readable';
  try { void window.localStorage; } catch (e) { storage = errText(e); }
  const lines = [
    'cozy-tracker player diagnostics (MCP App). Nobody listened: these record that code ran, not that sound was heard.',
    `view ${APP_INFO.version}, UI protocol requested ${UI_PROTOCOL_VERSION}, started ${diag.started}`,
    `host: ${s.hostInfo ? `${s.hostInfo.name ?? '?'} ${s.hostInfo.version ?? ''}`.trim() : '(none yet)'}; protocol ${s.protocolVersion ?? '(none)'}${s.initError ? `; handshake failed: ${s.initError}` : ''}`,
    `hostCapabilities: ${JSON.stringify(s.hostCapabilities ?? null)}`,
    `hostContext: theme ${ctx.theme ?? '-'}, displayMode ${ctx.displayMode ?? '-'}, availableDisplayModes ${JSON.stringify(ctx.availableDisplayModes ?? null)}, platform ${ctx.platform ?? '-'}, locale ${ctx.locale ?? '-'}, containerDimensions ${JSON.stringify(ctx.containerDimensions ?? null)}, ${vars.length} style variables, fonts css ${ctx.styles?.css?.fonts ? 'given' : 'none'}`,
    `messages: ${s.received ?? 0} received, ${s.sent ?? 0} sent, ${s.ignored ?? 0} ignored; before the handshake: ${s.early?.length ? s.early.join(', ') : 'none'}`,
    `methods seen: ${Object.entries(s.seen ?? {}).map(([m, n]) => `${m} x${n}`).join(', ') || 'none'}`,
    `largest message received: ${s.largest?.bytes ?? 0} characters (${s.largest?.method ?? '-'})`,
    `size reported: ${s.lastSize ? `${s.lastSize.width} x ${s.lastSize.height}` : 'none yet'}`,
    `origin ${location.origin}, secure context ${window.isSecureContext}, crossOriginIsolated ${window.crossOriginIsolated}, framed ${window.parent !== window}, localStorage ${storage}`,
    `permissions policy (allowed): ${permissions}`,
    `user activation: ${navigator.userActivation ? `hasBeenActive ${navigator.userActivation.hasBeenActive}` : 'not available'}`,
    `CSP in force: ${diag.policy ?? '(not revealed: no violation report yet; a blocked check below reports it)'}`,
    `CSP violations: ${diag.violations.length ? diag.violations.join(' | ') : 'none'}`,
    `playback: ${diag.playback}`,
    `channels muted: ${player.model ? muted().join(', ') || 'none' : '-'}${player.levels ? `; worklet channel peaks over the last second: ${player.levels.peak.map((v) => v.toFixed(2)).join(' ')}` : ''}`,
    `look: theme ${look.theme} (choice ${themeStore.choice}, host ${ctx.theme ?? '-'}, system ${systemTheme() ?? '-'}); frame ${look.hostMatch ? 'in the host\'s style variables' : 'in the panel\'s own colours'}; theme choice storage: ${themeStore.status}`,
    `site link: ${look.site ?? 'not used'}`,
    `editing: ${player.editor ? `on (${player.editor.doc.dirty ? 'unsaved edits' : 'no unsaved edits'}, ${player.saves.length} save(s))` : player.model?.edit?.reason ? `read-only: ${player.model.edit.reason}` : 'off'}`,
    '',
    ...CHECKS.map(([name, label]) => { const c = diag.checks.get(name); return `[${c.status.toUpperCase()}] ${label}${c.detail ? `: ${c.detail}` : ''}`; }),
    '',
    `user agent: ${navigator.userAgent}`,
    ...(diag.notes.length ? ['notes:', ...diag.notes] : []),
  ];
  return lines.join('\n');
}

let diagTimer = null, logTimer = null, lastLogged = '';
function scheduleDiag() {
  if (diagTimer) return;
  diagTimer = setTimeout(() => {
    diagTimer = null;
    const text = diagText();
    const pre = $('diag-text');
    if (pre && pre.value !== text) pre.value = text;
    const fails = [...diag.checks.values()].filter((c) => c.status === 'fail').length;
    const oks = [...diag.checks.values()].filter((c) => c.status === 'ok').length;
    const sum = $('diag-summary');
    if (sum) sum.textContent = `Diagnostics: ${oks} ok, ${fails} failed`;
    // The host's log gets the readout too (notifications/message), when the host takes logging.
    if (bridge?.state.initialized && bridge.state.hostCapabilities?.logging && text !== lastLogged) {
      clearTimeout(logTimer);
      logTimer = setTimeout(() => { lastLogged = text; try { bridge.log('info', { diagnostics: text }); } catch { /* ignore */ } }, 800);
    }
  }, 50);
}

// ---- probes that need no click -----------------------------------------------------------------

// (module (func (export "f") (result i32) i32.const 42))
const WASM = new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0, 1, 5, 1, 96, 0, 1, 127, 3, 2, 1, 0, 7, 5, 1, 1, 102, 0, 0, 10, 6, 1, 4, 0, 65, 42, 11]);

async function staticProbes() {
  let mod = null;
  await measure('wasm.compile', async () => { if (typeof WebAssembly !== 'object') throw new Error('no WebAssembly object'); mod = await WebAssembly.compile(WASM); return 'compiled'; });
  await measure('wasm.instantiate', async () => {
    if (!mod) throw new Error('nothing to instantiate (compile failed)');
    const inst = await WebAssembly.instantiate(mod);
    const v = inst.exports.f();
    if (v !== 42) throw new Error(`f() returned ${v}`);
    return 'f() returned 42';
  });
  await measure('js.eval', async () => { const v = new Function('return 7')(); return `allowed (returned ${v})`; });
  await measure('worker.blob', () => withTimeout(new Promise((resolve, reject) => {
    const url = URL.createObjectURL(new Blob(['onmessage = (e) => postMessage(e.data * 2);'], { type: 'text/javascript' }));
    let w;
    try { w = new Worker(url); } catch (e) { URL.revokeObjectURL(url); reject(e); return; }
    w.onmessage = (e) => { w.terminate(); URL.revokeObjectURL(url); resolve(`answered ${e.data}`); };
    w.onerror = (e) => { w.terminate(); URL.revokeObjectURL(url); reject(new Error(e.message || 'worker error event')); };
    w.postMessage(21);
  }), 3000, 'worker'));
}

// ---- audio probes (after a click) --------------------------------------------------------------

/** A WAV of a quiet sine, as bytes: `seconds` at `rate` Hz mono 16-bit. */
function sineWav(seconds = 0.25, rate = 22050, hz = 660, amp = 0.08) {
  const n = Math.round(seconds * rate);
  const pcm = new Int16Array(n);
  for (let i = 0; i < n; i++) pcm[i] = Math.round(Math.sin((2 * Math.PI * hz * i) / rate) * amp * 32767 * Math.min(1, i / 200, (n - i) / 200));
  return wavOf(new Uint8Array(pcm.buffer), rate);
}
/** A WAV file around 16-bit mono little-endian PCM bytes. */
function wavOf(pcmBytes, rate) {
  const out = new Uint8Array(44 + pcmBytes.length);
  const v = new DataView(out.buffer);
  const tag = (at, s) => { for (let i = 0; i < 4; i++) out[at + i] = s.charCodeAt(i); };
  tag(0, 'RIFF'); v.setUint32(4, 36 + pcmBytes.length, true); tag(8, 'WAVE'); tag(12, 'fmt ');
  v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true); v.setUint32(24, rate, true);
  v.setUint32(28, rate * 2, true); v.setUint16(32, 2, true); v.setUint16(34, 16, true); tag(36, 'data'); v.setUint32(40, pcmBytes.length, true);
  out.set(pcmBytes, 44);
  return out;
}
function toBase64(bytes) {
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  return btoa(s);
}
function fromBase64(b64) {
  const s = atob(b64);
  const out = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
  return out;
}
const PROBE_WORKLET = "registerProcessor('NAME', class extends AudioWorkletProcessor { process() { return true; } });";

/** The page's one AudioContext, made and resumed inside a click. */
async function audioContext() {
  if (player.ctx && player.ctx.state !== 'closed') {
    if (player.ctx.state !== 'running') await withTimeout(player.ctx.resume(), 1500, 'resume').catch(() => {});
    return player.ctx;
  }
  const AC = window.AudioContext || window.webkitAudioContext;
  let ctx = null;
  await measure('audio.context', async () => {
    if (!AC) throw new Error('no AudioContext');
    ctx = new AC();
    const before = ctx.state;
    await withTimeout(ctx.resume(), 1500, 'resume').catch((e) => note(`resume: ${errText(e)}`));
    const t0 = ctx.currentTime;
    await new Promise((r) => setTimeout(r, 250));
    const ran = Math.round((ctx.currentTime - t0) * 1000);
    if (ctx.state !== 'running') throw new Error(`state ${before} -> ${ctx.state}; audio clock advanced ${ran} ms`);
    return `state ${before} -> ${ctx.state}, ${ctx.sampleRate} Hz, audio clock advanced ${ran} ms in 250 ms, baseLatency ${ctx.baseLatency ?? '?'}`;
  });
  if (ctx) {
    player.ctx = ctx;
    player.gain = ctx.createGain();
    player.gain.gain.value = volumeGain();
    player.gain.connect(ctx.destination);
  }
  return ctx;
}

/** audioWorklet.addModule of `source` (text or UTF-8 bytes) from a blob: or a data: URL. */
async function addModuleFrom(ctx, kind, source) {
  const bytes = typeof source === 'string' ? new TextEncoder().encode(source) : source;
  const url = kind === 'blob' ? URL.createObjectURL(new Blob([bytes], { type: 'text/javascript' })) : `data:text/javascript;base64,${toBase64(bytes)}`;
  try { await withTimeout(ctx.audioWorklet.addModule(url), 10000, `addModule (${kind}:)`); } finally { if (kind === 'blob') URL.revokeObjectURL(url); }
}

async function audioProbes() {
  $('run-checks').disabled = true;
  try {
    const ctx = await audioContext();
    if (ctx) {
      await measure('audio.oscillator', async () => {
        const osc = ctx.createOscillator(), g = ctx.createGain();
        osc.frequency.value = 440; g.gain.value = 0.04;
        osc.connect(g).connect(ctx.destination);
        const t0 = ctx.currentTime;
        osc.start(); osc.stop(t0 + 0.15);
        await withTimeout(new Promise((r) => { osc.onended = r; }), 2000, 'oscillator ended');
        return `started and ended; audio clock ${Math.round((ctx.currentTime - t0) * 1000)} ms (a 150 ms tone at low level)`;
      });
      for (const kind of ['blob', 'data']) {
        await measure(`worklet.${kind}`, async () => {
          if (!ctx.audioWorklet) throw new Error('no audioWorklet on the AudioContext');
          const name = `cozy-probe-${kind}`;
          await addModuleFrom(ctx, kind, PROBE_WORKLET.replace('NAME', name));
          const node = new AudioWorkletNode(ctx, name);
          node.disconnect();
          return 'module added, processor constructed';
        });
      }
    } else {
      for (const n of ['audio.oscillator', 'worklet.blob', 'worklet.data']) check(n, 'fail', 'no running AudioContext');
    }
    for (const kind of ['blob', 'data']) await measure(`media.${kind}`, () => playMediaProbe(kind));
    if (ctx) await loadLibopenmptWorklet(ctx).catch(() => {});
  } finally { $('run-checks').disabled = false; scheduleDiag(); }
}

function playMediaProbe(kind) {
  return withTimeout(new Promise((resolve, reject) => {
    const bytes = sineWav();
    const url = kind === 'blob' ? URL.createObjectURL(new Blob([bytes], { type: 'audio/wav' })) : `data:audio/wav;base64,${toBase64(bytes)}`;
    const a = new Audio();
    const done = (fn, v) => { a.pause(); if (kind === 'blob') URL.revokeObjectURL(url); fn(v); };
    a.onended = () => done(resolve, `played to the end (${a.duration.toFixed(2)} s)`);
    a.onerror = () => done(reject, new Error(`media error ${a.error?.code ?? '?'} ${a.error?.message ?? ''}`.trim()));
    a.volume = 0.5;
    a.src = url;
    const p = a.play();
    if (p && p.catch) p.catch((e) => done(reject, e));
  }), 4000, `<audio> ${kind}:`);
}

// ---- the libopenmpt worklet --------------------------------------------------------------------

let workletLoad = null;
/** Add the bundled libopenmpt worklet (blob:, then data:) and wait for libopenmpt to instantiate inside it. */
function loadLibopenmptWorklet(ctx) {
  if (workletLoad) return workletLoad;
  workletLoad = (async () => {
    check('libopenmpt.worklet', 'pending');
    // The bundle is gzip + base64 in the page (tools/mcp-app.js); DecompressionStream inflates it.
    let source;
    try {
      if (typeof DecompressionStream !== 'function') throw new Error('no DecompressionStream');
      const gz = fromBase64($('cozy-worklet').textContent.trim());
      source = new Uint8Array(await new Response(new Blob([gz]).stream().pipeThrough(new DecompressionStream('gzip'))).arrayBuffer());
    } catch (e) { check('libopenmpt.worklet', 'fail', `inflating the bundled worklet: ${errText(e)}`); throw e; }
    let via = null, firstErr = null;
    for (const kind of ['blob', 'data']) {
      try { await addModuleFrom(ctx, kind, source); via = kind; break; } catch (e) { firstErr ??= e; note(`libopenmpt addModule via ${kind}: failed: ${errText(e)}`); }
    }
    if (!via) { check('libopenmpt.worklet', 'fail', `addModule failed: ${errText(firstErr)}`); throw firstErr; }
    const node = new AudioWorkletNode(ctx, 'cozy-libopenmpt-processor', { numberOfInputs: 0, numberOfOutputs: 1, outputChannelCount: [2] });
    const ready = await withTimeout(new Promise((resolve, reject) => {
      node.port.onmessage = (m) => {
        if (m.data?.cmd === 'cozy-ready') resolve(m.data);
        else if (m.data?.cmd === 'err') reject(new Error(String(m.data.val)));
      };
      node.onprocessorerror = () => reject(new Error('processorerror'));
    }), 15000, 'libopenmpt in the worklet').catch((e) => { check('libopenmpt.worklet', 'fail', `${errText(e)} (module added via ${via}:)`); throw e; });
    check('libopenmpt.worklet', 'ok', `ready via ${via}: URL${ready.version ? `, libopenmpt ${ready.version}` : ''}`);
    node.port.onmessage = onWorkletMessage;
    node.port.postMessage({ cmd: 'config', val: { repeatCount: -1, stereoSeparation: 100, interpolationFilter: 0 } });
    node.connect(player.gain);
    player.node = node;
    return node;
  })();
  workletLoad.catch(() => {});
  return workletLoad;
}

function onWorkletMessage(m) {
  const d = m.data ?? {};
  if (d.cmd === 'pos') {
    player.pos = { order: d.order, pattern: d.pattern, row: d.row, seconds: d.pos };
    player.framesSeen++;
    // The peak channel levels libopenmpt reported over the last second: a muted channel reads 0 (diagnostics).
    if (Array.isArray(d.vu)) {
      player.vu = d.vu;
      const now = performance.now();
      if (!player.levels || now - player.levels.at > 1000) { player.levels = { at: now, peak: d.vu.map(() => 0) }; scheduleDiag(); }
      d.vu.forEach((v, c) => { player.levels.peak[c] = Math.max(player.levels.peak[c] ?? 0, Math.max(v?.left ?? 0, v?.right ?? 0)); });
    }
    // Loop the pattern: the worklet has no loop of its own, so the panel sends it back to the
    // start of the looped order as soon as a position report shows it left (within a few ms).
    if (player.loop !== null && player.playing && player.mode === 'worklet' && d.order !== player.loop && player.everPlayed) {
      player.node.port.postMessage({ cmd: 'setOrderRow', val: { o: player.loop, r: 0 } });
    }
    requestPaint();
  } else if (d.cmd === 'err') {
    note(`worklet error: ${d.val}`);
    if (player.mode === 'worklet' && player.playing && !player.everPlayed) player.workletError = String(d.val);
  } else if (d.cmd === 'end') {
    player.playing = false; setPlayState();
  }
}

// ---- the player --------------------------------------------------------------------------------

const player = {
  model: null, // open_player's structured result (orders and rows updated by player_compile)
  path: null,
  etag: null, // the data the panel plays: the file's etag, or a draft's after an edit compiled
  ctx: null, gain: null, node: null, audio: null, source: null, buffer: null,
  mode: null, // 'worklet' | 'pcm-webaudio' | 'pcm-audio' | 'none'
  module: null, moduleEtag: null, pcm: null, timeline: null, // pcm: { key, bytes }
  playing: false, everPlayed: false, framesSeen: 0, run: 0,
  pos: null, startedAt: 0, startFrame: 0, span: null,
  patterns: new Map(), // pattern -> rows of cells from the server (or a Promise while loading), for a file the panel does not edit
  shownPattern: -1, shownRow: -1, shownOrder: -1,
  workletError: null, // an error the worklet reported before its first frames
  mute: [], solo: null, // per channel, as the tracker keeps them; they survive Stop, Play and jumps
  loop: null, // the order position looped, or null
  follow: true,
  view: 0, // the order position shown
  cursor: { row: 0, ch: 0 },
  editor: null, hash: null, saves: [], savedEditor: null, saving: false, conflict: false, compileGen: 0, compileTimer: null, told: null,
  vu: null, // the worklet's latest channel levels, for the meters in the grid's head
};
/** The play generation (bridge.js createGate): Play begins a run; Stop, teardown and another song cancel it. */
const gate = createGate();

const volumeGain = () => { const v = Number($('volume')?.value ?? 70) / 100; return v * v; };
const fmtTime = (s) => (Number.isFinite(s) ? `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, '0')}` : '-:--');
const hex2 = (n) => n.toString(16).toUpperCase().padStart(2, '0');
const isPcm = (m = player.mode) => m === 'pcm-webaudio' || m === 'pcm-audio';
/** The order list and pattern rows the panel shows: the song being edited, else what the server reported. */
const orders = () => player.editor ? player.editor.doc.json.order : player.model?.orders ?? [];
const patternCount = () => player.editor ? player.editor.doc.json.patterns.length : player.model?.patterns ?? 0;
const rowsOf = (p) => player.editor ? player.editor.doc.json.patterns[p]?.rows ?? 0 : player.model?.rows?.[p] ?? 0;
// A song's channels come from the song (the tracker's count); the compiled module's only for a module.
const channelCount = () => player.editor ? player.editor.channels() : player.model?.channels ?? 0;
const channelName = (c) => player.editor ? player.editor.channelName(c, player.model.channelNames) : player.model.channelNames[c] ?? `Ch ${c + 1}`;
const muted = () => mutedChannels(player.mute, player.solo, channelCount());
/** What a render or the worklet is asked to mute: the muted channels the compiled module has. */
const renderMuted = () => muted().filter((c) => c < (player.model?.channels ?? 0));
/** The tag of the server render the panel needs now: the song version (etag) and the mute set. */
const pcmKey = () => `${player.etag}|${renderMuted().join(',')}`;

const PATHS = {
  worklet: 'libopenmpt in this panel (AudioWorklet + WebAssembly), the compiled module',
  'pcm-webaudio': 'server render (22,050 Hz mono 16-bit) through Web Audio',
  'pcm-audio': 'server render (22,050 Hz mono 16-bit) through an <audio> element',
  none: 'no audio path works in this panel: viewer only',
};
const LOOP_NOTES = {
  worklet: 'Loop pattern: the panel sends playback back to the start of the pattern as it leaves it (a few milliseconds of the next pattern can sound).',
  'pcm-webaudio': 'Loop pattern: loops that pattern\'s stretch of the server render.',
  'pcm-audio': 'Loop pattern is not available here: this panel plays the server render through an <audio> element, which cannot loop a stretch exactly.',
};
function setMode(mode, why = '') {
  player.mode = mode;
  diag.playback = `${PATHS[mode]}${why ? ` (${why})` : ''}`;
  $('path').textContent = `Playback: ${PATHS[mode]}`;
  $('loop').disabled = mode === 'pcm-audio' || mode === 'none';
  $('loop').title = mode === 'pcm-audio' ? LOOP_NOTES['pcm-audio'] : 'Loop the pattern at the current order';
  if (mode === 'pcm-audio' && player.loop !== null) setLoop(null);
  showLoopNote();
  scheduleDiag();
}
function showLoopNote() {
  const text = player.loop !== null || player.mode === 'pcm-audio' ? LOOP_NOTES[player.mode] ?? '' : '';
  $('loop-note').textContent = text;
  $('loop-note').hidden = !text;
}
function setStatus(text) { const el = $('status'); el.textContent = text; el.title = text; } // two lines show; the title holds the rest
function setPlayState() {
  $('play').textContent = player.playing ? 'Playing' : 'Play';
  $('play').setAttribute('aria-pressed', String(player.playing));
  $('stop').disabled = !player.playing;
  if (!player.playing) clearLevels();
}

// ---- opening a file ----------------------------------------------------------------------------

async function openFromResult(result, { force = false } = {}) {
  if (result?.isError) { setStatus(result.content?.[0]?.text ?? 'open_player failed'); return; }
  const s = structuredOf(result);
  if (!s || typeof s.etag !== 'string') { setStatus('The tool result has no player data.'); return; }
  if (!force && player.model?.etag === s.etag && player.path === s.path) return;
  const samePath = player.path === s.path;
  stopPlayback();
  clearTimeout(player.compileTimer);
  player.compileGen++;
  Object.assign(player, { model: s, path: s.path, etag: s.etag, module: null, moduleEtag: null, pcm: null, timeline: null, buffer: null, pos: null,
    mode: player.mode === 'none' ? null : player.mode, editor: null, hash: s.edit?.hash ?? null, conflict: false, view: 0, cursor: { row: 0, ch: 0 }, loop: null, follow: true });
  if (player.audio) { player.audio.pause(); player.audio = null; }
  if (!samePath) { player.mute = []; player.solo = null; } // a reload keeps mute and solo
  player.patterns.clear();
  player.shownPattern = player.shownRow = player.shownOrder = -1;
  $('title').textContent = s.title || '(untitled)';
  $('meta').textContent = `${s.path} · ${s.channels} channels · ${s.patterns} patterns · ${s.orders.length} orders · ${fmtTime(s.seconds)}`;
  $('conflict').hidden = true;
  $('tell').hidden = true;
  setLoop(null);
  setFollow(true);
  $('edit-bar').hidden = true;
  $('readonly').hidden = !s.edit?.reason;
  $('readonly').textContent = s.edit?.reason ? `Read-only: ${s.edit.reason}` : '';
  $('play').disabled = false;
  setStatus('Ready. Nothing plays until you press Play.');
  if (s.edit?.editable) await loadEditor(s);
  renderOrders();
  const first = orders().findIndex((p) => p < patternCount());
  player.view = Math.max(0, first);
  showView();
  // The tool-call probe: one pattern through the host.
  if (diag.checks.get('host.toolCall').status === 'not run') {
    await measure('host.toolCall', async () => {
      const t0 = performance.now();
      const rows = await patternRows(orders()[player.view] ?? 0);
      return `${rows.length} rows in ${Math.round(performance.now() - t0)} ms`;
    });
  }
}

/** Fetch the song text as the server read it (the bytes the content hash is of) and start the editor on it. */
async function loadEditor(s) {
  setStatus('Loading the song for editing…');
  let text = null;
  const ok = await measure('song.fetch', async () => {
    const got = await fetchChunks(bridge.callTool, fromBase64, { path: s.path, etag: s.etag, kind: 'song', alive: () => player.model === s });
    text = new TextDecoder().decode(got.bytes);
    return `${got.bytes.length} bytes in ${got.chunks} chunk(s)`;
  }).catch(() => false);
  if (player.model !== s) return;
  if (!ok) { $('readonly').hidden = false; $('readonly').textContent = 'Read-only: the song text could not be loaded for editing (see the diagnostics).'; setStatus('Ready. Nothing plays until you press Play.'); return; }
  try {
    const editor = createEditor(JSON.parse(text));
    player.editor = editor;
    editor.doc.onChange((change) => onDocChange(change));
  } catch (e) { $('readonly').hidden = false; $('readonly').textContent = `Read-only: ${errText(e)}`; return; }
  $('edit-bar').hidden = false;
  $('grid').setAttribute('aria-readonly', 'false');
  fillInstruments();
  syncEditBar();
  setStatus('Ready. Nothing plays until you press Play. Click a cell (or press Edit) to change notes.');
}

function renderOrders() {
  const box = $('orders');
  box.textContent = '';
  const n = patternCount();
  orders().forEach((p, i) => {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'order';
    b.dataset.order = String(i);
    const marker = p >= n;
    b.textContent = marker ? (p === 254 ? '+++' : '---') : hex2(p);
    b.title = marker ? `order ${i}: marker` : `order ${i}: pattern ${p}`;
    b.setAttribute('aria-label', b.title);
    b.disabled = marker;
    b.addEventListener('click', () => jumpTo(i, 0));
    box.append(b);
  });
  player.shownOrder = -1;
  markOrder();
  markLoop();
}

function markOrder() {
  const at = player.follow && player.playing && player.pos ? player.pos.order : player.view;
  if (player.shownOrder === at) return;
  for (const b of document.querySelectorAll('.order.now')) { b.classList.remove('now'); b.removeAttribute('aria-current'); }
  const b = document.querySelector(`.order[data-order="${at}"]`);
  b?.classList.add('now');
  b?.setAttribute('aria-current', 'true');
  player.shownOrder = at;
}

/** The looped order's chip carries a loop mark (styling only). */
function markLoop() {
  for (const b of document.querySelectorAll('.order.looped')) b.classList.remove('looped');
  if (player.loop !== null) document.querySelector(`.order[data-order="${player.loop}"]`)?.classList.add('looped');
}

function patternRows(p) {
  const have = player.patterns.get(p);
  if (have) return Promise.resolve(have);
  const load = (async () => {
    const rows = [];
    let from = 0;
    for (let guard = 0; guard < 64 && from !== null; guard++) {
      const r = await bridge.callTool('player_pattern', { path: player.path, pattern: p, from, etag: player.etag });
      if (r?.isError) throw new Error(r.content?.[0]?.text ?? 'player_pattern failed');
      const s = structuredOf(r);
      rows.push(...s.cells);
      from = s.next;
    }
    player.patterns.set(p, rows);
    return rows;
  })();
  player.patterns.set(p, load);
  load.catch(() => player.patterns.delete(p));
  return load;
}

/** One cell of the song being edited, as the server formats a module's cells (note, instrument, volume in decimal, effect). */
function jsonCell(ev) {
  const c = cellString(ev) || EMPTY_CELL;
  const vol = c.slice(6, 9).trim();
  return [c.slice(0, 3), c.slice(4, 6), vol === '..' ? '...' : volDecimal(vol), c.slice(10, 13)].join(' ');
}
const isEmptyCell = (c) => /^\.{3}/.test(c) && !/[^.\s]/.test(c);
const CELL_PARTS = ['n', 'i', 'v', 'f']; // note, instrument, volume, effect: view.css colours each
/** A cell's text, its four fields in spans of their own for the column colours (the text stays the same). */
function fillCell(td, text) {
  const parts = text.split(' ');
  td.textContent = '';
  if (parts.length !== 4 || isEmptyCell(text)) { td.textContent = text; return; }
  parts.forEach((part, i) => {
    if (i) td.append(' ');
    const s = document.createElement('span');
    s.className = /^\.+$/.test(part) ? 'z' : CELL_PARTS[i];
    s.textContent = part;
    td.append(s);
  });
}
/** Beat and bar rows: the song format has no rows-per-beat, so the browser tracker's 4 and 16. */
const BEAT_ROWS = 4, BAR_ROWS = 16;

// ---- the grid ----------------------------------------------------------------------------------

/** Show the pattern at order position player.view (or the playing one when following). */
function showView() {
  const at = player.follow && player.playing && player.pos ? player.pos.order : player.view;
  const p = orders()[at];
  markOrder();
  syncEditBar();
  if (p === undefined || p >= patternCount()) return;
  return showPattern(p);
}

async function showPattern(p) {
  if (!player.model || !(p < patternCount())) return;
  if (player.shownPattern === p) { placeCursor(); return; }
  player.shownPattern = p;
  player.shownRow = -1;
  const grid = $('grid');
  grid.setAttribute('aria-busy', 'true');
  let rows;
  if (player.editor) {
    const pat = player.editor.doc.json.patterns[p];
    rows = Array.from({ length: pat.rows }, (_, r) => Array.from({ length: channelCount() }, (_, c) => jsonCell(pat.channels?.[c]?.[String(r)])));
  } else {
    try { rows = await patternRows(p); } catch (e) { grid.textContent = `Pattern ${p}: ${errText(e)}`; grid.removeAttribute('aria-busy'); return; }
    if (player.shownPattern !== p) return; // moved on while loading
  }
  // The ARIA grid pattern: the focusable #grid is the grid, its cells are named by aria-activedescendant.
  const table = document.createElement('table');
  table.setAttribute('role', 'presentation');
  const thead = table.createTHead();
  thead.setAttribute('role', 'presentation');
  const head = thead.insertRow();
  head.setAttribute('role', 'row');
  const corner = document.createElement('th'); corner.textContent = `P${hex2(p)}`; corner.setAttribute('role', 'columnheader'); head.append(corner);
  Array.from({ length: channelCount() }, (_, c) => channelName(c)).forEach((name, c) => {
    const th = document.createElement('th');
    th.setAttribute('role', 'columnheader');
    th.dataset.ch = String(c);
    const wrap = document.createElement('span'); wrap.className = 'ch';
    const label = document.createElement('span'); label.className = 'name'; label.textContent = name;
    const m = document.createElement('button'); m.type = 'button'; m.textContent = 'M'; m.dataset.mute = String(c);
    const s = document.createElement('button'); s.type = 'button'; s.textContent = 'S'; s.dataset.solo = String(c);
    wrap.append(label, m, s); th.append(wrap); head.append(th);
  });
  const body = table.createTBody();
  body.setAttribute('role', 'presentation');
  rows.forEach((cells, r) => {
    const tr = body.insertRow();
    tr.setAttribute('role', 'row');
    if (r % BAR_ROWS === 0) tr.className = 'bar'; else if (r % BEAT_ROWS === 0) tr.className = 'beat';
    const th = document.createElement('th'); th.setAttribute('role', 'rowheader'); th.textContent = hex2(r); th.dataset.row = String(r);
    th.title = `Play from row ${r}`; tr.append(th);
    cells.forEach((c, ch) => {
      const td = tr.insertCell();
      td.setAttribute('role', 'gridcell');
      fillCell(td, c);
      td.id = `cell-${r}-${ch}`;
      td.dataset.row = String(r); td.dataset.ch = String(ch);
      if (isEmptyCell(c)) td.className = 'empty';
    });
  });
  grid.textContent = '';
  grid.append(table);
  grid.removeAttribute('aria-busy');
  syncChannelHeads();
  placeCursor();
  if (player.pos && player.playing) highlightRow(player.pos.pattern === p ? player.pos.row : -1);
}

/** Mute and solo shown in the grid's head (the buttons' state) and on the muted columns. */
function syncChannelHeads() {
  const off = new Set(muted());
  for (const th of document.querySelectorAll('#grid thead th[data-ch]')) {
    const c = Number(th.dataset.ch);
    const name = channelName(c);
    th.classList.toggle('muted', off.has(c));
    const m = th.querySelector('[data-mute]'), s = th.querySelector('[data-solo]');
    m.setAttribute('aria-pressed', String(!!player.mute[c])); m.setAttribute('aria-label', `Mute ${name}`); m.title = `Mute ${name}`;
    s.setAttribute('aria-pressed', String(player.solo === c)); s.setAttribute('aria-label', `Solo ${name}`); s.title = `Solo ${name}`;
  }
  gridStyle();
}

function placeCursor() {
  const grid = $('grid');
  const old = grid.querySelector('td.cursor');
  old?.classList.remove('cursor');
  old?.removeAttribute('aria-selected');
  const rows = rowsOf(player.shownPattern);
  if (!rows) return;
  player.cursor.row = Math.max(0, Math.min(rows - 1, player.cursor.row));
  player.cursor.ch = Math.max(0, Math.min(channelCount() - 1, player.cursor.ch));
  const td = $(`cell-${player.cursor.row}-${player.cursor.ch}`);
  if (!td) return;
  td.classList.add('cursor');
  td.setAttribute('aria-selected', 'true');
  grid.setAttribute('aria-activedescendant', td.id);
  syncCellInputs();
}

function scrollToRow(row) {
  const tr = $('grid').querySelector('tbody')?.rows[row];
  if (!tr) return;
  const grid = $('grid');
  const top = tr.offsetTop - grid.clientHeight / 2 + tr.offsetHeight / 2;
  grid.scrollTop = Math.max(0, top);
}

function highlightRow(row) {
  if (player.shownRow === row) return;
  const body = $('grid').querySelector('tbody');
  if (!body) return;
  body.rows[player.shownRow]?.classList.remove('now');
  player.shownRow = row;
  const tr = body.rows[row];
  if (!tr) return;
  tr.classList.add('now');
  if (player.follow) scrollToRow(row);
}

/** Move the edit cursor: the grid stops following playback (the Follow button turns it back on). */
function moveCursor(row, ch, { scroll = true } = {}) {
  const from = { pattern: player.shownPattern, ...player.cursor };
  player.cursor = { row, ch };
  if (player.follow) { if (player.playing && player.pos) player.view = player.pos.order; setFollow(false); }
  if (player.editor) { player.editor.cursorMoved(from, { pattern: player.shownPattern, row, ch }); $('inst').value = String(player.editor.state.instrument); }
  placeCursor();
  if (scroll) scrollToRow(player.cursor.row);
}

function setFollow(on) {
  player.follow = on;
  $('follow').setAttribute('aria-pressed', String(on));
  if (on) { player.shownOrder = -1; requestPaint(); }
}

let painting = false;
function requestPaint() {
  if (painting) return;
  painting = true;
  requestAnimationFrame(() => { painting = false; paint(); });
}
function paint() {
  let pos = player.pos;
  if (isPcm() && player.playing && player.timeline) {
    let frame;
    if (player.mode === 'pcm-webaudio') {
      frame = (player.ctx.currentTime - player.startedAt) * player.timeline.rate + player.startFrame;
      const span = player.span;
      if (span && frame >= span[1]) frame = span[0] + ((frame - span[0]) % (span[1] - span[0]));
    } else frame = player.audio.currentTime * player.timeline.rate;
    pos = { ...positionAt(player.timeline.rows, Math.round(frame)), seconds: frame / player.timeline.rate };
    player.pos = pos;
    requestPaint();
  }
  if (!pos) return;
  $('position').textContent = `order ${pos.order} · pattern ${pos.pattern} · row ${pos.row} · ${fmtTime(pos.seconds)}`;
  if (player.follow && player.playing) {
    player.view = pos.order;
    markOrder();
    if (player.shownPattern !== pos.pattern) { showPattern(pos.pattern); syncEditBar(); return; }
  }
  if (player.playing) highlightRow(player.shownPattern === pos.pattern ? pos.row : -1);
  paintLevels();
}

// ---- playback ----------------------------------------------------------------------------------

/** Play from (order, row): choose the path on first use (a, then b, then c), then start. Playing already: jump there. */
async function play(order = player.loop ?? 0, row = 0) {
  if (!player.model) return;
  if (player.playing) { jumpTo(order, row); return; }
  const run = gate.begin();
  player.run = run;
  $('play').disabled = true;
  try {
    const ctx = await audioContext();
    gate.check(run);
    if (!player.mode || player.mode === 'none') await choosePath(ctx, run);
    if (player.mode === 'worklet') await ensureModule(run);
    else await ensurePcm(run);
    gate.check(run);
    await start(order, row, run);
  } catch (e) {
    if (!(e instanceof Cancelled)) setStatus(`Could not play: ${errText(e)}`);
  } finally { $('play').disabled = !player.model; setPlayState(); }
}

async function choosePath(ctx, run) {
  const reasons = [];
  if (ctx && ctx.state === 'running') {
    try {
      setStatus('Loading libopenmpt and the module…');
      const [node] = await Promise.all([loadLibopenmptWorklet(ctx), ensureModule(run)]);
      gate.check(run);
      if (node) { setMode('worklet'); return; }
    } catch (e) { if (e instanceof Cancelled) throw e; reasons.push(`libopenmpt: ${errText(e)}`); }
  } else reasons.push(ctx ? `AudioContext is ${ctx.state}` : 'no AudioContext');
  try {
    await ensurePcm(run);
    gate.check(run);
    if (ctx && ctx.state === 'running') { setMode('pcm-webaudio', reasons.join('; ')); return; }
    setMode('pcm-audio', reasons.join('; '));
    return;
  } catch (e) { if (e instanceof Cancelled) throw e; reasons.push(`server render: ${errText(e)}`); }
  setMode('none', reasons.join('; '));
  throw new Error(reasons.join('; '));
}

/** The compiled module of what the panel plays now (the file, or the newest compiled edit). */
async function ensureModule(run, alive = () => gate.live(run)) {
  // An edit that compiles while the module is fetched changes player.etag: fetch that one then.
  for (let tries = 0; tries < 4 && !(player.module && player.moduleEtag === player.etag); tries++) {
    const etag = player.etag;
    let got = null;
    const t0 = performance.now();
    const get = () => fetchChunks(bridge.callTool, fromBase64, { path: player.path, etag, kind: 'module', alive, onProgress: (d, t) => setStatus(`Fetching the module: ${d} of ${t} bytes`) });
    if (diag.checks.get('module.fetch').status !== 'ok') {
      await measure('module.fetch', async () => {
        got = await get();
        return `${got.bytes.length} bytes in ${got.chunks} chunk(s), ${Math.round(performance.now() - t0)} ms`;
      });
    } else got = await get();
    if (!got) throw new Error('the module could not be fetched');
    if (player.etag !== etag) continue;
    player.module = got.bytes;
    player.moduleEtag = etag;
  }
  if (!(player.module && player.moduleEtag === player.etag)) throw new Error('the song kept changing while its module was fetched');
  return player.module;
}

/** The server render of what the panel plays now, with the muted channels silent (one per set of channels, as asked). */
async function ensurePcm(run) {
  const mute = renderMuted();
  const key = pcmKey();
  if (player.pcm?.key === key) return;
  let pcm = null, tl = null;
  const alive = () => gate.live(run);
  const t0 = performance.now();
  const get = async () => {
    setStatus(mute.length ? `The server is rendering the song with channel${mute.length > 1 ? 's' : ''} ${mute.map((c) => c + 1).join(', ')} muted…` : 'The server is rendering the song…');
    const t = await fetchChunks(bridge.callTool, fromBase64, { path: player.path, etag: player.etag, kind: 'timeline', mute, alive });
    tl = JSON.parse(new TextDecoder().decode(t.bytes));
    pcm = await fetchChunks(bridge.callTool, fromBase64, { path: player.path, etag: player.etag, kind: 'pcm', mute, alive, onProgress: (d, total) => setStatus(`Fetching the server render: ${Math.round((100 * d) / total)}%`) });
    return `${pcm.bytes.length} bytes (${(tl.frames / tl.rate).toFixed(1)} s${tl.truncated ? ', cut at the server limit' : ''}${mute.length ? `, channels ${mute.join(', ')} muted` : ''}) in ${pcm.chunks} chunk(s), ${Math.round(performance.now() - t0)} ms`;
  };
  if (diag.checks.get('pcm.fetch').status !== 'ok') await measure('pcm.fetch', get);
  else await get();
  if (!pcm) throw new Error('the server render could not be fetched');
  gate.check(run);
  note(`server render: ${(tl.frames / tl.rate).toFixed(1)} s, ${tl.mute?.length ? `channels ${tl.mute.join(', ')} silent (as the server reports)` : 'every channel'}`);
  player.pcm = { key, bytes: pcm.bytes };
  player.timeline = tl;
  player.buffer = null;
  if (player.audio) { player.audio.pause(); player.audio = null; }
}

/** Mute and solo to the worklet (it resets them with every module it is given). */
function applyWorkletMutes() {
  if (player.mode !== 'worklet' || !player.node) return;
  const off = new Set(renderMuted());
  for (let c = 0; c < player.model.channels; c++) player.node.port.postMessage({ cmd: 'mute', val: { ch: c, mute: off.has(c) } });
}

/** The looped stretch of the server render for order `order`, or null. */
const spanFor = (order) => (order === null || !player.timeline ? null : loopSpan(player.timeline.rows, order, player.timeline.frames));

/** Start playing at (order, row), as play run `run` (nothing starts once the run is stale). */
async function start(order, row, run) {
  gate.check(run);
  const m = player.mode;
  if (m === 'worklet') {
    player.everPlayed = false;
    player.workletError = null;
    const before = player.framesSeen;
    player.node.port.postMessage({ cmd: 'play', val: player.module.slice().buffer });
    applyWorkletMutes();
    if (order || row) player.node.port.postMessage({ cmd: 'setOrderRow', val: { o: order, r: row } });
    player.playing = true;
    setPlayState();
    // The first position messages prove the worklet renders frames. Only a timeout or a worklet
    // error falls back; a stale run (Stop) ends here, before anything else can start.
    const got = await waitForFrames(() => player.framesSeen, before + 3, { timeoutMs: 3000, alive: () => gate.live(run) && !player.workletError });
    gate.check(run);
    if (got === 'ok') {
      player.everPlayed = true;
      setStatus('Playing. Nobody listened to this here: you are the first to hear it.');
      note(`worklet rendering: ${player.framesSeen - before} position reports`);
      return;
    }
    const why = got === 'timeout' ? 'the worklet produced no frames' : `the worklet failed: ${player.workletError}`;
    note(`${why}: falling back to the server render`);
    player.node.port.postMessage({ cmd: 'stop' });
    player.playing = false;
    setPlayState();
    setMode(player.ctx?.state === 'running' ? 'pcm-webaudio' : 'pcm-audio', why);
    await ensurePcm(run);
    gate.check(run);
    return start(order, row, run);
  }
  if (isPcm(m)) {
    // Never a render made for another mute set or song version: one on its way when a jump (or a
    // loop, or a new Play) cancelled it is asked for again, in silence, before anything starts.
    if (player.pcm?.key !== pcmKey()) {
      stopSource();
      if (player.audio) player.audio.pause();
      await ensurePcm(run);
      gate.check(run);
    }
    const tl = player.timeline;
    const frame = order || row ? (frameOfOrderRow(tl.rows, order, row) ?? 0) : 0;
    if (m === 'pcm-webaudio') {
      if (!player.buffer) {
        const n = player.pcm.bytes.length >> 1;
        const buf = player.ctx.createBuffer(1, Math.max(1, n), tl.rate);
        const ch = buf.getChannelData(0), v = new DataView(player.pcm.bytes.buffer, player.pcm.bytes.byteOffset, player.pcm.bytes.byteLength);
        for (let i = 0; i < n; i++) ch[i] = v.getInt16(i * 2, true) / 32768;
        player.buffer = buf;
      }
      stopSource();
      const src = player.ctx.createBufferSource();
      src.buffer = player.buffer;
      const span = spanFor(player.loop);
      player.span = span;
      if (span) { src.loop = true; src.loopStart = span[0] / tl.rate; src.loopEnd = span[1] / tl.rate; }
      src.connect(player.gain);
      src.onended = () => { if (player.source === src) { player.playing = false; player.source = null; setPlayState(); } };
      player.startedAt = player.ctx.currentTime;
      player.startFrame = frame;
      src.start(0, frame / tl.rate);
      player.source = src;
    } else {
      if (!player.audio) {
        const wav = wavOf(player.pcm.bytes, tl.rate);
        const a = new Audio();
        let url = URL.createObjectURL(new Blob([wav], { type: 'audio/wav' }));
        a.src = url;
        a.onerror = () => { if (url.startsWith('blob:')) { url = `data:audio/wav;base64,${toBase64(wav)}`; a.src = url; note('<audio> blob: failed, trying data:'); } };
        a.onended = () => { player.playing = false; setPlayState(); };
        player.audio = a;
      }
      player.audio.volume = volumeGain();
      player.audio.currentTime = frame / tl.rate;
      await player.audio.play();
      if (!gate.live(run)) { player.audio.pause(); throw new Cancelled(); }
    }
    player.playing = true;
    setPlayState();
    setStatus('Playing the server render. Nobody listened to this here: you are the first to hear it.');
    requestPaint();
    return;
  }
  throw new Error('no audio path');
}

function stopSource() {
  if (player.source) { const s = player.source; player.source = null; try { s.stop(); } catch { /* not started */ } }
}

function stopPlayback() {
  gate.cancel(); // every start, timer and chunk fetch in progress is now stale
  if (player.mode === 'worklet' && player.node) player.node.port.postMessage({ cmd: 'stop' });
  stopSource();
  if (player.audio) player.audio.pause();
  const was = player.playing;
  player.playing = false;
  if (document.getElementById('play')) { setPlayState(); if (was) setStatus('Stopped.'); }
}

/**
 * The server render changed under a playing panel (a mute, a solo, a compiled edit): fetch the
 * new one and go on from where playback was, as a new run of the play gate, so a Stop, another
 * change or another Play while the server renders cancels it and nothing stale starts.
 */
async function restartPcm(why) {
  const at = player.pos ?? { order: 0, row: 0 };
  const run = gate.begin();
  player.run = run;
  stopSource();
  if (player.audio) player.audio.pause();
  note(`server render again: ${why}`);
  try {
    await ensurePcm(run);
    await start(at.order, at.row, run);
  } catch (e) {
    if (e instanceof Cancelled) return;
    player.playing = false; setPlayState();
    setStatus(`Could not play: ${errText(e)}`);
  }
}

/** Go to (order, row): playing, playback jumps there; stopped, the grid shows it with the cursor on that row. */
function jumpTo(order, row = 0) {
  if (!player.model || order < 0 || order >= orders().length) return;
  if (player.loop !== null && player.loop !== order) setLoop(order); // the loop follows a jump
  if (player.playing && player.mode === 'worklet') {
    player.node.port.postMessage({ cmd: 'setOrderRow', val: { o: order, r: row } });
  } else if (player.playing && isPcm()) {
    const run = gate.begin();
    player.run = run;
    start(order, row, run).catch((e) => { if (!(e instanceof Cancelled)) setStatus(`Could not play: ${errText(e)}`); });
  }
  player.view = order;
  player.cursor.row = row;
  if (!player.playing) { player.pos = { order, pattern: orders()[order], row, seconds: NaN }; $('position').textContent = `order ${order} · pattern ${orders()[order]} · row ${row} · -:--`; }
  player.shownOrder = -1;
  showView();
  scrollToRow(row);
}

function stepOrder(delta) {
  const n = orders().length;
  if (!n) return;
  const from = player.playing && player.follow && player.pos ? player.pos.order : player.view;
  jumpTo((from + delta + n) % n, 0);
}

function setLoop(order) {
  player.loop = order;
  $('loop').setAttribute('aria-pressed', String(order !== null));
  $('loop').textContent = order === null ? 'Loop pattern' : `Loop order ${order}`;
  showLoopNote();
  markLoop();
  if (player.playing && player.mode === 'pcm-webaudio' && player.source) {
    const span = spanFor(order);
    player.span = span;
    // A playing buffer source loops from its next pass through loopEnd: set it there, or restart in the span.
    if (span) {
      const at = player.pos ?? { order: 0, row: 0 };
      if (at.order === order) { player.source.loopStart = span[0] / player.timeline.rate; player.source.loopEnd = span[1] / player.timeline.rate; player.source.loop = true; }
      else { const run = gate.begin(); player.run = run; start(order, 0, run).catch(() => {}); }
    } else player.source.loop = false;
  }
}

function toggleLoop() {
  if (player.loop !== null) { setLoop(null); return; }
  setLoop(player.playing && player.follow && player.pos ? player.pos.order : player.view);
}

function toggleMute(c) { player.mute[c] = !player.mute[c]; mutesChanged(); }
function toggleSolo(c) { player.solo = player.solo === c ? null : c; mutesChanged(); }
function mutesChanged() {
  syncChannelHeads();
  scheduleDiag();
  if (player.mode === 'worklet') applyWorkletMutes();
  else if (isPcm() && player.playing) restartPcm(`channels muted: ${muted().join(', ') || 'none'}`);
  const off = muted();
  setStatus(off.length ? `Muted: ${off.map((c) => channelName(c)).join(', ')}.${isPcm() && !player.playing ? ' The next Play asks the server for a render without them.' : ''}` : 'No channel muted.');
}

// ---- editing -----------------------------------------------------------------------------------

const cursorCell = () => ({ pattern: player.shownPattern, row: player.cursor.row, ch: player.cursor.ch });

function fillInstruments() {
  const sel = $('inst');
  sel.textContent = '';
  (player.editor.doc.json.samples ?? []).forEach((s, i) => {
    const o = document.createElement('option');
    o.value = String(i);
    o.textContent = `${String(i + 1).padStart(2, '0')} ${s?.name ?? ''}`.trim();
    sel.append(o);
  });
  sel.value = String(player.editor.state.instrument);
}

function syncCellInputs() {
  if (!player.editor) return;
  const ev = player.editor.event(cursorCell());
  if (document.activeElement !== $('cell-vol')) $('cell-vol').value = ev?.vol ?? '';
  if (document.activeElement !== $('cell-fx')) $('cell-fx').value = ev?.fx?.toUpperCase() ?? '';
}

function syncEditBar() {
  const ed = player.editor;
  if (!ed) return;
  const doc = ed.doc;
  $('edit').setAttribute('aria-pressed', String(ed.state.editMode));
  $('edit').textContent = ed.state.editMode ? 'Edit: on' : 'Edit: off';
  $('edit-bar').classList.toggle('on', ed.state.editMode);
  $('grid').classList.toggle('editing', ed.state.editMode);
  $('octave').textContent = `octave ${ed.state.octave}`;
  $('undo').disabled = !doc.canUndo;
  $('redo').disabled = !doc.canRedo;
  $('save').disabled = !doc.dirty || player.saving;
  $('dirty').textContent = doc.dirty
    ? 'Unsaved edits. They live only in this panel until you press Save: closing the panel or the conversation loses them (a panel cannot ask first).'
    : player.savedEditor === ed ? `Saved to ${player.path}.` : '';
  const ord = $('ord-pat');
  const pats = doc.json.patterns;
  if (ord.options.length !== pats.length) {
    ord.textContent = '';
    pats.forEach((p, i) => { const o = document.createElement('option'); o.value = String(i); o.textContent = p.name ? `${i} · ${p.name}` : String(i); ord.append(o); });
  }
  if (document.activeElement !== ord) ord.value = String(doc.json.order[player.view] ?? 0);
  $('ord-del').disabled = doc.json.order.length <= 1;
  const sid = ed.sid;
  for (const id of ['bpm', 'ticks']) $(id).disabled = sid;
  if (document.activeElement !== $('bpm')) $('bpm').value = sid ? '' : String(doc.json.bpm ?? 120);
  if (document.activeElement !== $('ticks')) $('ticks').value = sid ? '' : String(doc.json.ticks ?? 6);
}

/** Every change to the document (an edit, an undo, a redo, a save): the grid, the bar, a compile. */
function onDocChange(change) {
  const ed = player.editor;
  if (change.kind === 'cell') {
    if (change.pattern === player.shownPattern) {
      const td = $(`cell-${change.row}-${change.channel}`);
      if (td) {
        const text = jsonCell(ed.doc.json.patterns[change.pattern]?.channels?.[change.channel]?.[String(change.row)]);
        fillCell(td, text);
        td.className = isEmptyCell(text) ? 'empty' : '';
        if (change.row === player.cursor.row && change.channel === player.cursor.ch) td.classList.add('cursor');
      }
    }
    syncCellInputs();
  } else if (change.kind !== 'saved') {
    player.shownPattern = -1;
    renderOrders();
    if (player.view >= orders().length) player.view = orders().length - 1;
    showView();
  }
  syncEditBar();
  if (change.kind !== 'saved') scheduleCompile();
  scheduleDiag();
}

function scheduleCompile() {
  clearTimeout(player.compileTimer);
  player.compileTimer = setTimeout(() => { compileEdits().catch((e) => setStatus(`The edit could not be compiled: ${errText(e)}`)); }, 350);
}

/**
 * Compile the song as edited (player_compile) and play it: the worklet gets the new module where
 * it was; the server render is fetched again. Nothing is written. A newer edit supersedes this one.
 */
async function compileEdits() {
  const ed = player.editor;
  if (!ed) return;
  const gen = ++player.compileGen;
  const version = ed.doc.version;
  setStatus('Compiling the edit…');
  const t0 = performance.now();
  let r;
  try { r = await bridge.callTool('player_compile', { path: player.path, song: ed.doc.snapshot() }, { timeoutMs: 60000 }); } catch (e) {
    if (gen === player.compileGen) { check('edit.compile', 'fail', errText(e)); setStatus(`The edit could not be compiled: ${errText(e)}`); }
    return;
  }
  if (gen !== player.compileGen || player.editor !== ed) return;
  const s = structuredOf(r);
  if (r?.isError || !s?.etag) {
    const text = r?.content?.[0]?.text ?? 'player_compile failed';
    check('edit.compile', 'fail', text.split('\n')[0]);
    setStatus(`The edit does not compile, so the panel still plays the last version that did: ${text}`);
    return;
  }
  check('edit.compile', 'ok', `${s.etag} in ${Math.round(performance.now() - t0)} ms`);
  player.etag = s.etag;
  Object.assign(player.model, { seconds: s.seconds, channels: s.channels, channelNames: s.channelNames, patterns: s.patterns, rows: s.rows, orders: s.orders, moduleBytes: s.moduleBytes });
  player.patterns.clear();
  $('meta').textContent = `${player.path} (edited) · ${s.channels} channels · ${s.patterns} patterns · ${s.orders.length} orders · ${fmtTime(s.seconds)}`;
  if (player.playing && player.mode === 'worklet') {
    const run = player.run;
    try { await ensureModule(run, () => gate.live(run) && gen === player.compileGen); } catch (e) { if (!(e instanceof Cancelled)) setStatus(`The edited module could not be fetched: ${errText(e)}`); return; }
    if (!gate.live(run) || gen !== player.compileGen || !player.playing) return;
    const at = player.pos ?? { order: 0, row: 0 };
    player.node.port.postMessage({ cmd: 'play', val: player.module.slice().buffer });
    applyWorkletMutes();
    player.node.port.postMessage({ cmd: 'setOrderRow', val: { o: Math.min(at.order, s.orders.length - 1), r: at.row } });
    setStatus('Playing your edits (not saved yet).');
  } else if (player.playing && isPcm()) {
    await restartPcm('the song was edited');
    if (player.playing) setStatus('Playing your edits from a new server render (not saved yet).');
  } else setStatus('Edits compiled: Play plays them (not saved yet).');
  if (ed.doc.version !== version) scheduleCompile(); // edited again meanwhile
}

const EDIT_ON_HINT = 'Edit is on: keys enter notes like a piano (z = C, s = C#, x = D … and q = C an octave up); Delete clears. Press Edit to turn it off.';
const EDIT_OFF_HINT = 'Edit is off, so keys change nothing. Click a cell or press Edit to change notes.';

function editKey(e) {
  const ed = player.editor;
  if (!ed) return false;
  const res = ed.key(e.key, cursorCell());
  if (!res) {
    // Never swallow a keypress in silence: with Edit off, say how to turn it on.
    if (!ed.state.editMode && (e.key || '').length === 1) setStatus(EDIT_OFF_HINT);
    return false;
  }
  e.preventDefault();
  if (res.error) setStatus(`Not entered: ${res.error}`);
  if (res.focus) { const el = $(res.focus === 'vol' ? 'cell-vol' : 'cell-fx'); el.focus(); el.select(); }
  if (res.advance) moveCursor(Math.min(rowsOf(player.shownPattern) - 1, player.cursor.row + 1), player.cursor.ch);
  syncEditBar();
  return true;
}

/** A value typed into the vol or fx box applies to the cell selected when typing began. */
function typedField(id, field) {
  const el = $(id);
  let target = null;
  el.addEventListener('focus', () => { target = cursorCell(); });
  el.addEventListener('blur', () => { target = null; });
  const apply = () => {
    if (!player.editor) return;
    const res = player.editor.setField(field, el.value, target ?? cursorCell());
    if (res.error) setStatus(`Not entered: ${res.error}`);
    const ev = player.editor.event(target ?? cursorCell());
    el.value = field === 'fx' ? ev?.fx?.toUpperCase() ?? '' : ev?.[field] ?? ''; // as stored (v20 for 20), or as it was
  };
  el.addEventListener('change', apply);
  el.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); apply(); $('grid').focus(); }
    else if (e.key === 'Escape') { e.preventDefault(); el.value = player.editor?.event(target ?? cursorCell())?.[field] ?? ''; $('grid').focus(); }
  });
}

function structureEdit(fn) {
  if (!player.editor) return false;
  const res = player.editor.structure(fn);
  if (res.error) { setStatus(`Not changed: ${res.error}`); syncEditBar(); return false; }
  return true;
}

async function save() {
  const ed = player.editor;
  if (!ed || player.saving || !ed.doc.dirty) return;
  player.saving = true;
  syncEditBar();
  setStatus(`Saving ${player.path}…`);
  try {
    const { saved, told } = await saveAndTell({ call: bridge.callTool, request: bridge.request }, { path: player.path, editor: ed, hash: player.hash, saves: player.saves });
    if (player.editor !== ed) return;
    if (saved.ok) {
      player.hash = saved.hash;
      player.savedEditor = ed;
      player.conflict = false;
      $('conflict').hidden = true;
      check('edit.save', 'ok', `${saved.bytes} bytes, new hash ${saved.hash.slice(0, 12)}`);
      setStatus(`Saved ${player.path} (${saved.bytes} bytes).${told.ok ? ' The assistant was told the file changed.' : ''}`);
      const advertised = `hostCapabilities.updateModelContext ${bridge.state.hostCapabilities?.updateModelContext ? 'advertised' : 'not advertised'}`;
      if (told.ok) { check('host.modelContext', 'ok', `accepted (${told.text.length} characters; ${advertised})`); $('tell').hidden = true; } else {
        check('host.modelContext', 'fail', `${told.error} (${advertised})`);
        player.told = told.message;
        $('tell').hidden = false;
      }
    } else if (saved.conflict) {
      player.conflict = true;
      check('edit.save', 'ok', `refused: the file ${saved.conflict === 'gone' ? 'is gone' : 'changed on disk'} (nothing written)`);
      $('conflict-text').textContent = saved.conflict === 'gone'
        ? `${player.path} is no longer on disk. Nothing was saved.`
        : `${player.path} changed on disk since this panel loaded it (the assistant or another program wrote it). Nothing was saved.`;
      $('reload').hidden = saved.conflict === 'gone';
      $('conflict').hidden = false;
      setStatus('Not saved: the file on disk is not the version you edited.');
    } else {
      check('edit.save', 'fail', saved.error.split('\n')[0]);
      setStatus(`Not saved: ${saved.error}`);
    }
  } finally {
    player.saving = false;
    syncEditBar();
  }
}

async function reloadFromDisk() {
  setStatus(`Reloading ${player.path} from disk…`);
  try {
    const r = await bridge.callTool('open_player', { path: player.path }, { timeoutMs: 60000 });
    await openFromResult(r, { force: true });
    if (!r?.isError) setStatus(`Reloaded ${player.path} from disk; your edits were discarded.`);
  } catch (e) { setStatus(`Could not reload: ${errText(e)}`); }
}

// ---- the look: theme, channel colours, level meters, fonts, the site link -----------------------

const themeStore = createThemeStore(() => window.localStorage);
const look = { theme: null, hostMatch: false, site: null };
const media = (q) => (typeof matchMedia === 'function' ? matchMedia(q) : null);
const systemQuery = media('(prefers-color-scheme: dark)');
const reducedMotion = media('(prefers-reduced-motion: reduce)');
const systemTheme = () => (systemQuery ? (systemQuery.matches ? 'dark' : 'light') : null);

/** The theme: the person's choice, else the host's, else the system's (theme.js resolveTheme). */
function applyTheme() {
  const host = bridge?.state.hostContext?.theme;
  const theme = resolveTheme({ choice: themeStore.choice, host, system: systemTheme() });
  const root = document.documentElement;
  root.dataset.theme = theme;
  root.style.colorScheme = theme;
  // The frame takes the host's style variables only while it shows the host's own theme (view.css).
  look.hostMatch = host === theme;
  if (look.hostMatch) root.dataset.hostMatch = ''; else delete root.dataset.hostMatch;
  if (look.theme !== theme) { look.theme = theme; gridStyle(); }
  for (const c of THEME_CHOICES) { const r = $(`theme-${c}`); if (r) r.checked = themeStore.choice === c; }
  scheduleDiag();
}

let gridCss = null, gridCssText = '';
/** The channel colours for this theme and the muted columns dimmed, in one style element the view owns. */
function gridStyle() {
  if (!gridCss) { gridCss = document.createElement('style'); gridCss.id = 'grid-css'; document.head.append(gridCss); }
  const n = player.model ? channelCount() : 0;
  const off = player.model ? muted() : [];
  const text = `${channelCss(n, look.theme ?? 'dark')}\n${off.map((c) => `#grid td[data-ch="${c}"] span{opacity:.45}`).join('\n')}`;
  if (text !== gridCssText) { gridCssText = text; gridCss.textContent = text; }
}

let levelsAt = 0, levelsShown = false;
/** The level meters in the grid's head, from the worklet's channel levels (about 4 a second with reduced motion). */
function paintLevels() {
  if (player.mode !== 'worklet' || !player.playing || !player.vu) return;
  const now = performance.now();
  if (reducedMotion?.matches && now - levelsAt < 250) return;
  levelsAt = now;
  for (const th of document.querySelectorAll('#grid thead th[data-ch]')) {
    const v = player.vu[Number(th.dataset.ch)];
    th.style.setProperty('--lvl', v ? Math.min(1, ((v.left ?? 0) + (v.right ?? 0)) / 1.6).toFixed(3) : '0');
  }
  levelsShown = true;
}
function clearLevels() {
  player.vu = null;
  if (!levelsShown) return;
  levelsShown = false;
  for (const th of document.querySelectorAll('#grid thead th[data-ch]')) th.style.removeProperty('--lvl');
}

/** Whether the embedded fonts loaded: a CSP without font-src for data: (the specification's default) refuses them. */
async function checkFonts() {
  await measure('fonts', async () => {
    if (!document.fonts?.load) throw new Error('no document.fonts');
    const faces = ['400 12px "Cozy Plex Mono"', '600 12px "Cozy Plex Mono"', '700 16px "Cozy Archivo"'];
    const got = await Promise.all(faces.map((f) => withTimeout(document.fonts.load(f), 3000, f).then((l) => l.length > 0, () => false)));
    const n = got.filter(Boolean).length;
    if (n < faces.length) throw new Error(`${n} of ${faces.length} faces loaded (the CSP refuses data: fonts here); the fallback fonts show`);
    return 'IBM Plex Mono 400 and 600, Archivo 700';
  }).catch(() => {});
}

/**
 * The site link: the host opens it (ui/open-link), else a window of the panel's own, else the
 * address shows to copy (site.js openSite: one fixed URL, never one from a song or a tool).
 */
async function onSiteClick(e) {
  e.preventDefault();
  const advertised = !!bridge?.state.hostCapabilities?.openLinks;
  let result = null;
  await measure('host.openLink', async () => {
    result = await openSite({ request: bridge?.state.initialized ? bridge.request : null, openWindow: typeof window.open === 'function' ? (u, t) => window.open(u, t) : null, advertised });
    const by = result.via === 'host' ? 'opened by the host (ui/open-link)' : result.via === 'window' ? 'opened by window.open (the sandbox allows popups)' : 'not opened: the address is shown to copy';
    look.site = `${by}; ui/open-link: ${result.host}${advertised ? '' : ' (openLinks not advertised)'}; window.open: ${result.window ?? 'not tried'}`
      + `${result.window ? ' (script cannot read the sandbox flags: window.open\'s answer is the only sign of allow-popups)' : ''}`;
    if (!result.via) throw new Error(look.site);
    return look.site;
  }).catch(() => {});
  const copy = $('site-copy');
  copy.textContent = '';
  copy.hidden = !!result?.via;
  if (!result?.via) {
    const url = document.createElement('span');
    url.className = 'url';
    url.textContent = SITE_URL;
    copy.append('Not opened here; copy ', url);
  }
}

// ---- host context: theme, styles, size, display mode -------------------------------------------

function applyContext() {
  const ctx = bridge.state.hostContext ?? {};
  const root = document.documentElement;
  const vars = ctx.styles?.variables;
  if (vars && typeof vars === 'object') for (const [k, v] of Object.entries(vars)) if (/^--[\w-]+$/.test(k) && typeof v === 'string') root.style.setProperty(k, v);
  applyTheme();
  const full = ctx.displayMode === 'fullscreen';
  document.body.classList.toggle('full', full);
  const canFull = Array.isArray(ctx.availableDisplayModes) && ctx.availableDisplayModes.includes('fullscreen');
  $('expand').hidden = !canFull;
  $('expand').textContent = full ? 'Back to the chat' : 'Larger';
  if (full) {
    const grid = $('grid');
    document.documentElement.style.setProperty('--chrome', `${Math.max(120, grid.getBoundingClientRect().top + 24)}px`);
  }
  scheduleDiag();
}

/** Larger / Back: ui/request-display-mode, from the click itself (hosts refuse one without a recent click). */
async function toggleDisplayMode() {
  const ctx = bridge.state.hostContext ?? {};
  const want = ctx.displayMode === 'fullscreen' ? 'inline' : 'fullscreen';
  if (!(ctx.availableDisplayModes ?? []).includes(want)) return;
  await measure('host.displayMode', async () => {
    const r = await bridge.request('ui/request-display-mode', { mode: want }, { timeoutMs: 10000 });
    const got = r?.mode;
    if (got) bridge.state.hostContext.displayMode = got;
    applyContext();
    return `asked ${want}, got ${got ?? '(no mode in the answer)'}`;
  }).catch(() => {});
}

function watchSize() {
  const send = () => {
    const el = document.documentElement;
    bridge.reportSize(el.scrollWidth, Math.max(el.scrollHeight, document.body.getBoundingClientRect().height));
    scheduleDiag();
  };
  if (typeof ResizeObserver === 'function') new ResizeObserver(() => send()).observe(document.body);
  send();
}

function teardown() {
  stopPlayback();
  clearTimeout(player.compileTimer);
  try { player.ctx?.close(); } catch { /* ignore */ }
  note(`torn down by the host${player.editor?.doc.dirty ? ' (unsaved edits were in this panel and are gone)' : ''}`);
}

// ---- copying and sending the readout -----------------------------------------------------------

async function copyDiagnostics() {
  const text = diagText();
  try {
    await withTimeout(navigator.clipboard.writeText(text), 1500, 'clipboard');
    check('clipboard', 'ok', 'navigator.clipboard.writeText');
  } catch (e) {
    const ta = $('diag-text');
    ta.value = text; ta.focus(); ta.select();
    let done = false;
    try { done = document.execCommand('copy'); } catch { /* ignore */ }
    check('clipboard', done ? 'ok' : 'fail', done ? `execCommand fallback (clipboard API: ${errText(e)})` : `clipboard API: ${errText(e)}; execCommand failed: the text is selected, copy it by hand`);
  }
}

/** A message into the chat as the person: only ever from a click on Send to chat or Tell the assistant. */
async function sendToChat(text) {
  await measure('chat.message', async () => {
    const r = await bridge.request('ui/message', { role: 'user', content: [{ type: 'text', text }] }, { timeoutMs: 15000 });
    if (r?.isError) throw new Error('the host answered isError');
    return 'the host accepted it';
  }).catch(() => {});
}

// ---- keys and clicks ---------------------------------------------------------------------------

function onKeyDown(e) {
  const t = e.target;
  const tag = (t?.tagName || '').toLowerCase();
  if (tag === 'input' || tag === 'select' || tag === 'textarea') return;
  if (e.altKey) return;
  const ed = player.editor;
  if (e.metaKey || e.ctrlKey) {
    const k = (e.key || '').toLowerCase();
    if (k === 'z' && ed) { e.preventDefault(); if (e.shiftKey) ed.doc.redo(); else ed.doc.undo(); }
    else if (k === 's' && ed) { e.preventDefault(); save(); }
    return;
  }
  // Buttons, links and the diagnostics keep their own Space and Enter.
  if ((e.key === ' ' || e.key === 'Enter') && (tag === 'button' || tag === 'summary' || tag === 'a')) return;
  if (e.key === ' ') { e.preventDefault(); if (player.playing) stopPlayback(); else play(); return; }
  if (t !== $('grid') && t !== document.body && t !== document.documentElement) return;
  if (!player.model) return;
  const rows = rowsOf(player.shownPattern), n = channelCount();
  const { row, ch } = player.cursor;
  switch (e.key) {
    case 'ArrowUp': e.preventDefault(); if (rows) moveCursor((row - 1 + rows) % rows, ch); return;
    case 'ArrowDown': e.preventDefault(); if (rows) moveCursor((row + 1) % rows, ch); return;
    case 'ArrowLeft': e.preventDefault(); if (n) moveCursor(row, (ch - 1 + n) % n); return;
    case 'ArrowRight': e.preventDefault(); if (n) moveCursor(row, (ch + 1) % n); return;
    case 'PageUp': e.preventDefault(); moveCursor(Math.max(0, row - 16), ch); return;
    case 'PageDown': e.preventDefault(); moveCursor(Math.min(rows - 1, row + 16), ch); return;
    case 'Home': e.preventDefault(); moveCursor(0, ch); return;
    case 'End': e.preventDefault(); moveCursor(rows - 1, ch); return;
    case 'Enter': e.preventDefault(); play(player.view, row); return;
    case '-': e.preventDefault(); stepOrder(-1); return;
    case '=': e.preventDefault(); stepOrder(1); return;
  }
  if (editKey(e)) return;
}

function onGridClick(e) {
  const el = e.target;
  if (el.dataset?.mute !== undefined) { toggleMute(Number(el.dataset.mute)); return; }
  if (el.dataset?.solo !== undefined) { toggleSolo(Number(el.dataset.solo)); return; }
  const th = el.closest?.('tbody th[data-row]');
  if (th) { const row = Number(th.dataset.row); player.cursor.row = row; placeCursor(); play(player.view, row); return; }
  const td = el.closest?.('td[data-row]');
  if (td) {
    moveCursor(Number(td.dataset.row), Number(td.dataset.ch), { scroll: false });
    $('grid').focus();
    // A click on a cell means "I want to change this": turn Edit on rather than leave keys dead.
    const ed = player.editor;
    if (ed && !ed.state.editMode) { ed.state.editMode = true; syncEditBar(); setStatus(EDIT_ON_HINT); }
  }
}

// ---- start ---------------------------------------------------------------------------------------

async function main() {
  bridge = createBridge({
    source: window.parent,
    post: (m) => window.parent.postMessage(m, '*'),
    appInfo: APP_INFO,
    appCapabilities: { availableDisplayModes: DISPLAY_MODES },
    log: (t) => note(t),
  });
  window.addEventListener('message', (e) => bridge.handle(e));
  bridge.on('ui/notifications/tool-input', (p) => { if (typeof p?.arguments?.path === 'string' && !player.model) $('meta').textContent = `${p.arguments.path} · opening…`; });
  bridge.on('ui/notifications/tool-result', (r) => { openFromResult(r).catch((e) => setStatus(errText(e))); });
  bridge.on('ui/notifications/tool-cancelled', (p) => setStatus(`The tool call was cancelled${p?.reason ? `: ${p.reason}` : ''}.`));
  bridge.on('ui/notifications/host-context-changed', () => applyContext());
  bridge.on('ui/resource-teardown', () => teardown());
  bridge.on('*', () => scheduleDiag());

  $('play').addEventListener('click', () => play());
  $('stop').addEventListener('click', () => stopPlayback());
  $('prev').addEventListener('click', () => stepOrder(-1));
  $('next').addEventListener('click', () => stepOrder(1));
  $('loop').addEventListener('click', () => toggleLoop());
  $('follow').addEventListener('click', () => setFollow(!player.follow));
  $('expand').addEventListener('click', () => toggleDisplayMode());
  for (const c of THEME_CHOICES) $(`theme-${c}`).addEventListener('change', (e) => { if (e.target.checked) { themeStore.save(c); applyTheme(); } });
  systemQuery?.addEventListener?.('change', () => applyTheme());
  themeStore.load();
  applyTheme();
  $('site').addEventListener('click', (e) => { onSiteClick(e); });
  $('volume').style.setProperty('--v', `${$('volume').value}%`);
  $('volume').addEventListener('input', () => {
    $('volume').style.setProperty('--v', `${$('volume').value}%`);
    if (player.gain) player.gain.gain.value = volumeGain();
    if (player.audio) player.audio.volume = volumeGain();
    $('volume-out').textContent = `${$('volume').value}%`;
  });
  $('grid').addEventListener('click', onGridClick);
  document.addEventListener('keydown', onKeyDown);
  $('edit').addEventListener('click', () => { if (!player.editor) return; player.editor.state.editMode = !player.editor.state.editMode; syncEditBar(); $('grid').focus(); });
  $('inst').addEventListener('change', () => { if (player.editor) player.editor.state.instrument = Number($('inst').value); });
  $('undo').addEventListener('click', () => player.editor?.doc.undo());
  $('redo').addEventListener('click', () => player.editor?.doc.redo());
  $('save').addEventListener('click', () => save());
  $('ord-pat').addEventListener('change', () => structureEdit((doc) => doc.setOrderPattern(player.view, Number($('ord-pat').value))));
  $('ord-add').addEventListener('click', () => {
    const at = player.view + 1;
    if (structureEdit((doc) => doc.insertOrder(at, doc.json.order[player.view] ?? 0))) { player.view = at; player.shownPattern = -1; showView(); }
  });
  $('ord-del').addEventListener('click', () => structureEdit((doc) => doc.removeOrder(player.view)));
  for (const [id, key] of [['bpm', 'bpm'], ['ticks', 'ticks']]) {
    $(id).addEventListener('change', () => structureEdit((doc) => doc.setTempo({ [key]: Number($(id).value) })));
  }
  typedField('cell-vol', 'vol');
  typedField('cell-fx', 'fx');
  $('reload').addEventListener('click', () => reloadFromDisk());
  $('keep').addEventListener('click', () => { $('conflict').hidden = true; setStatus('Kept your edits in this panel. Save is refused until the file on disk is the version you loaded: reload it (your edits are then discarded), or copy what you need first.'); });
  $('tell-btn').addEventListener('click', () => { if (player.told) sendToChat(player.told); });
  $('run-checks').addEventListener('click', () => audioProbes());
  $('copy').addEventListener('click', () => copyDiagnostics());
  $('send').addEventListener('click', () => sendToChat(`cozy-tracker player diagnostics:\n\n${diagText()}`));
  setPlayState();
  $('play').disabled = true;
  scheduleDiag();

  const probes = staticProbes();
  checkFonts();
  if (window.parent === window) {
    setStatus('Not inside a host: open this through an MCP client that shows app panels.');
    diag.notes.push('no parent window: not framed by a host');
  }
  await bridge.connect();
  applyContext();
  watchSize();
  if (bridge.state.toolResult) await openFromResult(bridge.state.toolResult).catch((e) => setStatus(errText(e)));
  else if (bridge.state.initialized) setStatus('Waiting for the tool result…');
  else setStatus(`No host answered the handshake (${bridge.state.initError}).`);
  if (bridge.state.initialized) {
    await measure('host.resourcesRead', async () => {
      const t0 = performance.now();
      const r = await bridge.readResource('cozy://guide/format');
      const c = r?.contents?.[0];
      if (!c || typeof c.text !== 'string') throw new Error('no text contents');
      return `${c.text.length} characters in ${Math.round(performance.now() - t0)} ms`;
    });
  }
  await probes;
}

main().catch((e) => { note(`start failed: ${errText(e)}`); });
