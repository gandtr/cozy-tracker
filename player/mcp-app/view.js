import { createBridge, structuredOf, fetchChunks, positionAt, frameOfOrder, createGate, waitForFrames, Cancelled, UI_PROTOCOL_VERSION } from './bridge.js';
/**
 * The cozy-tracker player panel (an MCP App view): a prototype whose first job is to MEASURE what
 * the host's sandbox allows, and to play when it can. tools/mcp-app.js inlines this file, with
 * bridge.js, into the ui:// resource; it runs as one inline module script and fetches nothing.
 *
 * Playback, in order of preference (the panel says which path is in use):
 *   a. "libopenmpt in this panel": the libopenmpt AudioWorklet (WebAssembly) bundled into the page,
 *      loaded from a blob: URL (a data: URL if blob: is refused), playing the compiled module.
 *   b. "server render": the server renders 22,050 Hz mono 16-bit PCM (player_chunk kind pcm),
 *      played as a Web Audio buffer, or through an <audio> element as a WAV when Web Audio fails.
 *   c. none: the panel says so and stays a viewer (order list and patterns).
 * Nobody listens here: the diagnostics record that code ran (frames rendered, clocks advancing,
 * promises resolved), not that anyone heard a sound.
 */

const $ = (id) => document.getElementById(id);
const APP_INFO = { name: 'cozy-tracker-player', version: '0.1.0' };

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
  ['clipboard', 'copy the diagnostics to the clipboard'],
  ['chat.message', 'ui/message: diagnostics sent to the chat'],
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
    'cozy-tracker player diagnostics (MCP App prototype). Nobody listened: these record that code ran, not that sound was heard.',
    `view ${APP_INFO.version}, UI protocol requested ${UI_PROTOCOL_VERSION}, started ${diag.started}`,
    `host: ${s.hostInfo ? `${s.hostInfo.name ?? '?'} ${s.hostInfo.version ?? ''}`.trim() : '(none yet)'}; protocol ${s.protocolVersion ?? '(none)'}${s.initError ? `; handshake failed: ${s.initError}` : ''}`,
    `hostCapabilities: ${JSON.stringify(s.hostCapabilities ?? null)}`,
    `hostContext: theme ${ctx.theme ?? '-'}, displayMode ${ctx.displayMode ?? '-'}, platform ${ctx.platform ?? '-'}, locale ${ctx.locale ?? '-'}, containerDimensions ${JSON.stringify(ctx.containerDimensions ?? null)}, ${vars.length} style variables, fonts css ${ctx.styles?.css?.fonts ? 'given' : 'none'}`,
    `messages: ${s.received ?? 0} received, ${s.sent ?? 0} sent, ${s.ignored ?? 0} ignored; before the handshake: ${s.early?.length ? s.early.join(', ') : 'none'}`,
    `methods seen: ${Object.entries(s.seen ?? {}).map(([m, n]) => `${m} x${n}`).join(', ') || 'none'}`,
    `largest message received: ${s.largest?.bytes ?? 0} characters (${s.largest?.method ?? '-'})`,
    `origin ${location.origin}, secure context ${window.isSecureContext}, crossOriginIsolated ${window.crossOriginIsolated}, framed ${window.parent !== window}, localStorage ${storage}`,
    `permissions policy (allowed): ${permissions}`,
    `user activation: ${navigator.userActivation ? `hasBeenActive ${navigator.userActivation.hasBeenActive}` : 'not available'}`,
    `CSP in force: ${diag.policy ?? '(not revealed: no violation report yet; a blocked check below reports it)'}`,
    `CSP violations: ${diag.violations.length ? diag.violations.join(' | ') : 'none'}`,
    `playback: ${diag.playback}`,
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
  model: null, // open_player's structured result
  path: null,
  ctx: null, gain: null, node: null, audio: null, source: null,
  mode: null, // 'worklet' | 'pcm-webaudio' | 'pcm-audio' | 'none'
  module: null, pcm: null, timeline: null,
  playing: false, everPlayed: false, framesSeen: 0,
  pos: null, startedAt: 0, startFrame: 0,
  patterns: new Map(), // pattern -> rows of cells (or a Promise while loading)
  shownPattern: -1, shownRow: -1, shownOrder: -1,
  workletError: null, // an error the worklet reported before its first frames
};
/** The play generation (bridge.js createGate): Play begins a run; Stop, teardown and another song cancel it. */
const gate = createGate();

const volumeGain = () => { const v = Number($('volume')?.value ?? 70) / 100; return v * v; };
const fmtTime = (s) => (Number.isFinite(s) ? `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, '0')}` : '-:--');
const hex2 = (n) => n.toString(16).toUpperCase().padStart(2, '0');

const PATHS = {
  worklet: 'libopenmpt in this panel (AudioWorklet + WebAssembly), the compiled module',
  'pcm-webaudio': 'server render (22,050 Hz mono 16-bit) through Web Audio',
  'pcm-audio': 'server render (22,050 Hz mono 16-bit) through an <audio> element',
  none: 'no audio path works in this panel: viewer only',
};
function setMode(mode, why = '') {
  player.mode = mode;
  diag.playback = `${PATHS[mode]}${why ? ` (${why})` : ''}`;
  $('path').textContent = `Playback: ${PATHS[mode]}`;
  scheduleDiag();
}
function setStatus(text) { $('status').textContent = text; }
function setPlayState() {
  $('play').textContent = player.playing ? 'Playing' : 'Play';
  $('play').setAttribute('aria-pressed', String(player.playing));
  $('stop').disabled = !player.playing;
}

async function openFromResult(result) {
  if (result?.isError) { setStatus(result.content?.[0]?.text ?? 'open_player failed'); return; }
  const s = structuredOf(result);
  if (!s || typeof s.etag !== 'string') { setStatus('The tool result has no player data.'); return; }
  if (player.model?.etag === s.etag) return;
  stopPlayback();
  Object.assign(player, { model: s, path: s.path, module: null, pcm: null, timeline: null, pos: null, mode: player.mode === 'none' ? null : player.mode });
  player.patterns.clear();
  player.shownPattern = player.shownRow = player.shownOrder = -1;
  $('title').textContent = s.title || '(untitled)';
  $('meta').textContent = `${s.path} · ${s.channels} channels · ${s.patterns} patterns · ${s.orders.length} orders · ${fmtTime(s.seconds)}`;
  renderOrders();
  $('play').disabled = false;
  setStatus('Ready. Nothing plays until you press Play.');
  const first = s.orders.find((p) => p < s.patterns) ?? 0;
  showPattern(first, 0);
  // The tool-call probe: one pattern through the host.
  if (diag.checks.get('host.toolCall').status === 'not run') {
    await measure('host.toolCall', async () => {
      const t0 = performance.now();
      const rows = await patternRows(first);
      return `${rows.length} rows in ${Math.round(performance.now() - t0)} ms`;
    });
  }
}

function renderOrders() {
  const box = $('orders');
  box.textContent = '';
  player.model.orders.forEach((p, i) => {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'order';
    b.dataset.order = String(i);
    const marker = p >= player.model.patterns;
    b.textContent = marker ? (p === 254 ? '+++' : '---') : hex2(p);
    b.title = marker ? `order ${i}: marker` : `order ${i}: pattern ${p}`;
    b.setAttribute('aria-label', b.title);
    b.disabled = marker;
    b.addEventListener('click', () => jumpTo(i));
    box.append(b);
  });
}

function patternRows(p) {
  const have = player.patterns.get(p);
  if (have) return Promise.resolve(have);
  const load = (async () => {
    const rows = [];
    let from = 0;
    for (let guard = 0; guard < 64 && from !== null; guard++) {
      const r = await bridge.callTool('player_pattern', { path: player.path, pattern: p, from, etag: player.model.etag });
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

async function showPattern(p, row) {
  if (!player.model || !(p < player.model.patterns)) return;
  if (player.shownPattern !== p) {
    player.shownPattern = p;
    player.shownRow = -1;
    const grid = $('grid');
    grid.setAttribute('aria-busy', 'true');
    let rows;
    try { rows = await patternRows(p); } catch (e) { grid.textContent = `Pattern ${p}: ${errText(e)}`; grid.removeAttribute('aria-busy'); return; }
    if (player.shownPattern !== p) return; // moved on while loading
    const table = document.createElement('table');
    const head = table.createTHead().insertRow();
    const corner = document.createElement('th'); corner.textContent = `P${hex2(p)}`; head.append(corner);
    for (const name of player.model.channelNames) { const th = document.createElement('th'); th.scope = 'col'; th.textContent = name; head.append(th); }
    const body = table.createTBody();
    rows.forEach((cells, r) => {
      const tr = body.insertRow();
      const th = document.createElement('th'); th.scope = 'row'; th.textContent = hex2(r); tr.append(th);
      for (const c of cells) { const td = tr.insertCell(); td.textContent = c; if (/^\.{3}/.test(c) || !c.trim()) td.className = 'empty'; }
    });
    grid.textContent = '';
    grid.append(table);
    grid.removeAttribute('aria-busy');
  }
  highlightRow(row);
}

function highlightRow(row) {
  if (player.shownRow === row) return;
  const body = $('grid').querySelector('tbody');
  if (!body) return;
  body.rows[player.shownRow]?.classList.remove('now');
  const tr = body.rows[row];
  player.shownRow = row;
  if (!tr) return;
  tr.classList.add('now');
  const grid = $('grid');
  const top = tr.offsetTop - grid.clientHeight / 2 + tr.offsetHeight / 2;
  grid.scrollTop = Math.max(0, top);
}

let painting = false;
function requestPaint() {
  if (painting) return;
  painting = true;
  requestAnimationFrame(() => { painting = false; paint(); });
}
function paint() {
  let pos = player.pos;
  if ((player.mode === 'pcm-webaudio' || player.mode === 'pcm-audio') && player.playing && player.timeline) {
    const seconds = player.mode === 'pcm-webaudio' ? player.ctx.currentTime - player.startedAt + player.startFrame / player.timeline.rate : player.audio.currentTime;
    pos = { ...positionAt(player.timeline.rows, Math.round(seconds * player.timeline.rate)), seconds };
    player.pos = pos;
    requestPaint();
  }
  if (!pos) return;
  $('position').textContent = `order ${pos.order} · pattern ${pos.pattern} · row ${pos.row} · ${fmtTime(pos.seconds)}`;
  if (player.shownOrder !== pos.order) {
    document.querySelector('.order.now')?.classList.remove('now');
    const b = document.querySelector(`.order[data-order="${pos.order}"]`);
    b?.classList.add('now');
    b?.setAttribute('aria-current', 'true');
    player.shownOrder = pos.order;
  }
  showPattern(pos.pattern, pos.row);
}

/** Play: choose the path on first use (a, then b, then c), then start. */
async function play() {
  if (!player.model || player.playing) return;
  const run = gate.begin();
  $('play').disabled = true;
  try {
    const ctx = await audioContext();
    gate.check(run);
    if (!player.mode || player.mode === 'none') await choosePath(ctx, run);
    await start(0, run);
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

async function ensureModule(run) {
  if (player.module) return player.module;
  let got = null;
  await measure('module.fetch', async () => {
    const t0 = performance.now();
    got = await fetchChunks(bridge.callTool, fromBase64, { path: player.path, etag: player.model.etag, kind: 'module', alive: () => gate.live(run), onProgress: (d, t) => setStatus(`Fetching the module: ${d} of ${t} bytes`) });
    return `${got.bytes.length} bytes in ${got.chunks} chunk(s), ${Math.round(performance.now() - t0)} ms`;
  });
  if (!got) throw new Error('the module could not be fetched');
  player.module = got.bytes;
  return got.bytes;
}

async function ensurePcm(run) {
  if (player.pcm) return;
  let pcm = null, tl = null;
  await measure('pcm.fetch', async () => {
    const t0 = performance.now();
    setStatus('The server is rendering the song…');
    const t = await fetchChunks(bridge.callTool, fromBase64, { path: player.path, etag: player.model.etag, kind: 'timeline', alive: () => gate.live(run) });
    tl = JSON.parse(new TextDecoder().decode(t.bytes));
    pcm = await fetchChunks(bridge.callTool, fromBase64, { path: player.path, etag: player.model.etag, kind: 'pcm', alive: () => gate.live(run), onProgress: (d, total) => setStatus(`Fetching the server render: ${Math.round((100 * d) / total)}%`) });
    return `${pcm.bytes.length} bytes (${(tl.frames / tl.rate).toFixed(1)} s${tl.truncated ? ', cut at the server limit' : ''}) in ${pcm.chunks} chunk(s), ${Math.round(performance.now() - t0)} ms`;
  });
  if (!pcm) throw new Error('the server render could not be fetched');
  player.pcm = pcm.bytes;
  player.timeline = tl;
}

/** Start playing from order position `order`, as play run `run` (nothing starts once the run is stale). */
async function start(order, run) {
  gate.check(run);
  const m = player.mode;
  if (m === 'worklet') {
    player.everPlayed = false;
    player.workletError = null;
    const before = player.framesSeen;
    player.node.port.postMessage({ cmd: 'play', val: player.module.slice().buffer });
    if (order) player.node.port.postMessage({ cmd: 'setOrderRow', val: { o: order, r: 0 } });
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
    await ensurePcm(run);
    gate.check(run);
    setMode(player.ctx?.state === 'running' ? 'pcm-webaudio' : 'pcm-audio', why);
    return start(order, run);
  }
  if (m === 'pcm-webaudio' || m === 'pcm-audio') {
    const tl = player.timeline;
    const frame = order ? (frameOfOrder(tl.rows, order) ?? 0) : 0;
    if (m === 'pcm-webaudio') {
      if (!player.buffer) {
        const n = player.pcm.length >> 1;
        const buf = player.ctx.createBuffer(1, Math.max(1, n), tl.rate);
        const ch = buf.getChannelData(0), v = new DataView(player.pcm.buffer, player.pcm.byteOffset, player.pcm.byteLength);
        for (let i = 0; i < n; i++) ch[i] = v.getInt16(i * 2, true) / 32768;
        player.buffer = buf;
      }
      const src = player.ctx.createBufferSource();
      src.buffer = player.buffer;
      src.connect(player.gain);
      src.onended = () => { if (player.source === src) { player.playing = false; player.source = null; setPlayState(); } };
      player.startedAt = player.ctx.currentTime;
      player.startFrame = frame;
      src.start(0, frame / tl.rate);
      player.source = src;
    } else {
      if (!player.audio) {
        const wav = wavOf(player.pcm, tl.rate);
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

function stopPlayback() {
  gate.cancel(); // every start, timer and chunk fetch in progress is now stale
  if (player.mode === 'worklet' && player.node) player.node.port.postMessage({ cmd: 'stop' });
  if (player.source) { try { player.source.stop(); } catch { /* not started */ } player.source = null; }
  if (player.audio) player.audio.pause();
  const was = player.playing;
  player.playing = false;
  if (document.getElementById('play')) { setPlayState(); if (was) setStatus('Stopped.'); }
}

async function jumpTo(order) {
  if (!player.model) return;
  const p = player.model.orders[order];
  if (player.playing && player.mode === 'worklet') { player.node.port.postMessage({ cmd: 'setOrderRow', val: { o: order, r: 0 } }); return; }
  if (player.playing && (player.mode === 'pcm-webaudio' || player.mode === 'pcm-audio')) {
    if (player.source) { const s = player.source; player.source = null; try { s.stop(); } catch { /* ignore */ } }
    try { await start(order, gate.begin()); } catch (e) { if (!(e instanceof Cancelled)) setStatus(`Could not play: ${errText(e)}`); }
    return;
  }
  // Stopped: show the pattern; Play starts from the top.
  player.pos = { order, pattern: p, row: 0, seconds: NaN };
  paint();
}

// ---- host context: theme, styles, size ---------------------------------------------------------

function applyContext() {
  const ctx = bridge.state.hostContext ?? {};
  const root = document.documentElement;
  if (ctx.theme === 'light' || ctx.theme === 'dark') { root.dataset.theme = ctx.theme; root.style.colorScheme = ctx.theme; }
  const vars = ctx.styles?.variables;
  if (vars && typeof vars === 'object') for (const [k, v] of Object.entries(vars)) if (/^--[\w-]+$/.test(k) && typeof v === 'string') root.style.setProperty(k, v);
  scheduleDiag();
}

function watchSize() {
  const send = () => {
    const el = document.documentElement;
    bridge.reportSize(el.scrollWidth, Math.max(el.scrollHeight, document.body.getBoundingClientRect().height));
  };
  if (typeof ResizeObserver === 'function') new ResizeObserver(() => send()).observe(document.body);
  send();
}

function teardown() {
  stopPlayback();
  try { player.ctx?.close(); } catch { /* ignore */ }
  note('torn down by the host');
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

async function sendToChat() {
  await measure('chat.message', async () => {
    const r = await bridge.request('ui/message', { role: 'user', content: [{ type: 'text', text: `cozy-tracker player diagnostics:\n\n${diagText()}` }] }, { timeoutMs: 15000 });
    if (r?.isError) throw new Error('the host answered isError');
    return 'the host accepted it';
  });
}

// ---- start ---------------------------------------------------------------------------------------

async function main() {
  bridge = createBridge({
    source: window.parent,
    post: (m) => window.parent.postMessage(m, '*'),
    appInfo: APP_INFO,
    appCapabilities: { availableDisplayModes: ['inline'] },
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
  $('volume').addEventListener('input', () => {
    if (player.gain) player.gain.gain.value = volumeGain();
    if (player.audio) player.audio.volume = volumeGain();
    $('volume-out').textContent = `${$('volume').value}%`;
  });
  $('run-checks').addEventListener('click', () => audioProbes());
  $('copy').addEventListener('click', () => copyDiagnostics());
  $('send').addEventListener('click', () => sendToChat());
  setPlayState();
  $('play').disabled = true;
  scheduleDiag();

  const probes = staticProbes();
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
