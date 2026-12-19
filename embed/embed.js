// The embed player page (embed/index.html): one song, Play/Stop, position and seek, volume, a level
// meter and, in a tall frame, the pattern. Audio starts only on a click in the frame, and the
// engine (libopenmpt's AudioWorklet, about 1.5 MB, or cRSID for SID) is fetched on the first Play.
// A tall frame fetches the song when it opens, to show its first pattern while idle; a compact
// one, or a browser asking to save data, fetches it on the first Play. The pure parts are
// embed-core.js.
//
// On a phone the song keeps playing with the page in the background or the screen locked, and the
// lock screen shows it with play and pause (player/background-audio.js). A pause from there holds
// the song where it is: the button here then says Resume.
//
// Runs in a sandboxed cross-origin iframe (allow-scripts allow-same-origin allow-popups): no
// dialogs, no forms, no storage, no top-level navigation; the one link opens a new tab.
import {
  readParams, displayTitle, formatTime, seekText, trackerHref, siteRoot, cellParts, emptyField,
  rowWindow, transport, fetchError, engineError, looksLikeJson, drawable,
} from './embed-core.js?v=b1c9deddbe';
import { readBounded, MAX_MODULE_BYTES, MAX_SONG_JSON_BYTES, tooLarge } from '../player/read-bounded.js?v=b1c9deddbe';
import { gainFromPos, VOLUME_DEFAULT_POS } from '../player/volume-taper.js?v=b1c9deddbe';
import { resolveTheme, channelCss } from '../player/mcp-app/theme.js?v=b1c9deddbe';
import { moduleKind, moduleTitle, sidFile } from '../player/module-kind.js?v=b1c9deddbe';
import { createBackgroundAudio } from '../player/background-audio.js?v=b1c9deddbe';

const $ = (id) => document.getElementById(id);
const params = readParams(location.search, location.href);
const SPAN = 16;              // rows shown each side of the playing row (the frame clips what does not fit)
const MAX_CHANNELS = 32;      // channels drawn in the pattern view
const BEAT = 4, BAR = 16;     // the tracker's beat and bar rows
const COLS = ['n', 'i', 'v', 'f']; // note, instrument, volume, effect: each has its colour
const REDUCED_FRAME_MS = 250; // with reduced motion, about four updates a second
const COMPILE_TIMEOUT_MS = 30_000;

/** A message for the page, as opposed to a programming error. */
class Shown extends Error {}

let state = 'idle';           // idle | loading | playing | error
let generation = 0;           // a newer Play or Stop makes older async work moot
let ctx = null;               // the AudioContext, made inside the first Play click
const engines = {};           // 'mpt' | 'sid' -> { player, ready }
let engine = null;            // the engine of the loaded song
let source = null;            // promise of the fetched file: { json } or { bytes, mk }
let song = null;              // promise of { engine, data, own, seconds, grid }, ready to play
let ownTitle = '';
let dur = NaN, pos = 0, order = -1, pattern = -1, row = -1, vu = [];
let grid = null;              // { channels, patterns: [{ rows }], orders: [{ pat }] }
let lastStart = 0, startedAt = 0; // when the song started (page clock; audio clock)
let volPos = params.muted ? 0 : VOLUME_DEFAULT_POS;
let theme = 'dark';
let seeking = false;
let held = false;             // playing, but paused from the lock screen (or by a phone call): the context is suspended
const bg = createBackgroundAudio();

// ---- text and theme --------------------------------------------------------------------------

function showTitle() {
  const name = params.song.ok ? params.song.name : '';
  const title = displayTitle({ param: params.title, own: ownTitle, name });
  $('title').textContent = title;
  document.title = `${title} · Cozy Tracker`;
  bg.describe({ title, artist: 'Cozy Tracker', artwork: [{ src: new URL('../assets/logo.png', location.href).href, sizes: '1024x1024', type: 'image/png' }] });
}
function say(text, error = false) {
  $('status').textContent = text;
  $('status').title = text; // a long message is clipped to two lines in a small frame
  if (!error) return;
  setState('error');
  if (!cells.length || !grid) { $('grid-note').textContent = text; $('grid-note').hidden = false; } // in full where there is room
}
const subtitle = () => (params.song.ok ? [params.song.name, Number.isFinite(dur) ? formatTime(dur) : ''].filter(Boolean).join(' · ') : '');

const channelStyle = document.createElement('style');
document.head.append(channelStyle);
function applyTheme() {
  const system = matchMedia('(prefers-color-scheme: light)').matches ? 'light' : 'dark';
  theme = resolveTheme({ choice: params.theme, system });
  document.documentElement.dataset.theme = theme;
  channelStyle.textContent = grid ? channelCss(Math.min(grid.channels.length, MAX_CHANNELS), theme) : '';
}
matchMedia('(prefers-color-scheme: light)').addEventListener?.('change', applyTheme);

// ---- the transport -----------------------------------------------------------------------------

function setState(next) {
  state = next;
  $('card').dataset.state = next;
  const t = transport(next);
  const b = $('play');
  b.querySelector('.label').textContent = t.text;
  b.setAttribute('aria-pressed', String(t.pressed));
  b.setAttribute('aria-label', t.label);
  if (t.busy) b.setAttribute('aria-busy', 'true'); else b.removeAttribute('aria-busy');
  syncSeek();
  wake();
}

let seekShown = '';
function syncSeek() {
  const s = $('seek');
  const seekable = state === 'playing' && engine?.kind === 'mpt' && dur > 0;
  if (s.disabled === seekable) s.disabled = !seekable;
  if (!seeking) s.value = String(dur > 0 ? Math.round(Math.min(1, pos / dur) * 1000) : 0);
  const at = seeking ? (Number(s.value) / 1000) * dur : pos;
  const key = `${s.value}|${formatTime(at)}|${formatTime(dur)}`;
  if (key === seekShown) return; // nothing a person could see changed
  seekShown = key;
  s.style.setProperty('--v', `${(Number(s.value) / 10).toFixed(1)}%`);
  s.setAttribute('aria-valuetext', seekText(at, dur));
  $('elapsed').textContent = formatTime(at);
  $('total').textContent = formatTime(dur);
}

/** The AudioContext, made (and resumed) inside the click, as browsers want for audio to start. */
function audioContext() {
  const AC = window.AudioContext ?? window.webkitAudioContext;
  if (!window.isSecureContext || !AC || !('audioWorklet' in AC.prototype)) {
    throw new Shown('Audio needs a secure page (https) and a browser with AudioWorklet.');
  }
  // 48 kHz: libopenmpt takes any rate; cRSID none above 65535.
  ctx ??= new AC({ sampleRate: 48000 });
  if (ctx.state === 'suspended') ctx.resume().catch(() => {});
  return ctx;
}

async function play() {
  if (!params.song.ok) return;
  const request = ++generation;
  const current = () => request === generation;
  try {
    audioContext();
    held = false;
    bg.playing(); // here, inside the click
    bg.watch(ctx);
    bg.position(NaN);
    setState('loading');
    say(song ? 'Starting…' : 'Loading the song…');
    if (!cells.length) $('grid-note').textContent = 'Loading the song…';
    if (!song) {
      song = loadSong();
      song.catch(() => { song = null; }); // the next Play tries again
    }
    const s = await song;
    if (!current()) return;
    say('Starting the audio engine…');
    const e = await startEngine(s.engine);
    if (!current()) return;
    if (ctx.state === 'suspended') await ctx.resume();
    if (!current()) return;
    engine = e;
    grid = s.grid ?? grid;
    if (Number.isFinite(s.seconds) && !Number.isFinite(dur)) dur = s.seconds;
    ownTitle = s.own || ownTitle;
    showTitle();
    buildGrid();
    pos = 0; order = pattern = row = -1;
    lastStart = performance.now();
    startedAt = ctx.currentTime;
    e.player.setVol(params.muted ? 0 : gainFromPos(volPos));
    e.player.play(s.data);
    setState('playing');
    say(subtitle() || 'Playing');
    bg.position(dur, 0);
  } catch (error) {
    if (!current()) return;
    held = false;
    bg.stopped();
    stopEngine();
    say(error instanceof Shown ? error.message : `Could not play the song: ${error?.message ?? error}`, true);
  }
}

function stopEngine() {
  for (const e of Object.values(engines)) e.player?.stop?.();
  if (ctx && ctx.state === 'running') ctx.suspend().catch(() => {}); // a stopped frame costs no audio thread
}

function stop(error = null) {
  generation++;
  held = false;
  bg.stopped();
  stopEngine();
  pos = 0; order = pattern = row = -1;
  vu = [];
  setState('idle');
  if (error) say(error, true); else say(subtitle() || 'Press Play to listen.');
  drawGrid(true);
}

// A pause from outside the page (the lock screen, a headset, a phone call): the song waits where
// it is, with the audio thread stopped, and the button here resumes it.
function hold() {
  if (state !== 'playing' || held) return;
  held = true;
  bg.paused();
  bg.position(dur, pos);
  if (ctx?.state === 'running') ctx.suspend().catch(() => {});
  const b = $('play');
  b.querySelector('.label').textContent = 'Resume';
  b.setAttribute('aria-label', 'Resume');
  b.setAttribute('aria-pressed', 'false');
  say('Paused');
}
function release() {
  if (!held) return;
  held = false;
  bg.playing();
  ctx.resume().catch(() => {});
  setState('playing');
  say(subtitle() || 'Playing');
  bg.position(dur, pos);
}
function seekTo(seconds) {
  if (state !== 'playing' || engine?.kind !== 'mpt' || !(dur > 0) || !Number.isFinite(seconds)) return;
  pos = Math.max(0, Math.min(dur, seconds));
  engine.player.setPos(pos);
  bg.position(dur, pos);
}
bg.actions({
  play: () => { if (held) release(); else if (state === 'idle' || state === 'error') play(); },
  pause: () => { if (state === 'loading') stop(); else hold(); },
  stop: () => stop(),
  seekto: seekTo,
});

$('play').addEventListener('click', () => (held ? release() : state === 'playing' || state === 'loading' ? stop() : play()));

// ---- fetching and compiling --------------------------------------------------------------------

/** The song's file, fetched once: the idle preview and Play share it. A failed fetch is tried again. */
function fetched() {
  if (!source) {
    source = fetchSource();
    source.catch(() => { source = null; });
  }
  return source;
}

async function fetchSource() {
  const { href, name, kind } = params.song;
  let res;
  try {
    res = await fetch(href, { credentials: 'omit', referrerPolicy: 'no-referrer', cache: 'default' });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
  } catch (e) { throw new Shown(fetchError(e, href)); }
  let bytes;
  try {
    bytes = await readBounded(res, kind === 'song' ? MAX_SONG_JSON_BYTES : MAX_MODULE_BYTES, kind === 'song' ? 'song JSON' : 'module');
  } catch (e) { throw new Shown(fetchError(e, href)); }
  // A module is known by its magic bytes first: a MOD or S3M title may begin with `{`.
  if (kind === 'song' || (moduleKind(bytes).kind === 'unknown' && looksLikeJson(bytes))) {
    if (bytes.length > MAX_SONG_JSON_BYTES) throw new Shown(fetchError(tooLarge('song JSON', MAX_SONG_JSON_BYTES), href));
    let json;
    try { json = JSON.parse(new TextDecoder().decode(bytes)); } catch { throw new Shown('The song file is not valid JSON.'); }
    if (!json || typeof json !== 'object' || Array.isArray(json)) throw new Shown('The song file is not a song.');
    return { json };
  }
  return { bytes, mk: moduleKind(bytes, name) };
}

async function loadSong() {
  const file = await fetched();
  if (file.json) return compile(file.json);
  const { bytes, mk } = file;
  if (mk.kind === 'sid') {
    const module = sidFile(bytes);
    return { engine: 'sid', data: module, own: module.meta.title, seconds: NaN, grid: null };
  }
  const exact = bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength ? bytes.buffer : bytes.slice().buffer;
  return { engine: 'mpt', data: exact, own: moduleTitle(bytes, mk.kind), seconds: NaN, grid: null };
}

async function compile(json) {
  say('Compiling the song…');
  const { createPreviewCompiler } = await import('../player/preview-client.js?v=b1c9deddbe');
  const compiler = createPreviewCompiler({ timeoutMs: COMPILE_TIMEOUT_MS });
  let r;
  try {
    r = await compiler.compile(json, { mode: 'public', fetchBase: siteRoot(location.href) });
  } finally { compiler.dispose(); }
  if (!r.ok) throw new Shown(`The song did not compile: ${String(r.errors?.[0] ?? 'unknown error').slice(0, 300)}`);
  const own = typeof json.title === 'string' ? json.title : '';
  if (r.sid) {
    const { gridFromSong } = await import('../player/pattern-grid.js?v=b1c9deddbe');
    const songGrid = gridFromSong(json);
    const data = { psid: r.sid.psid, org: r.sid.org, orderMap: r.sid.orderMap, meta: { title: own, song: songGrid } };
    return { engine: 'sid', data, own, seconds: r.seconds ?? NaN, grid: songGrid };
  }
  const it = r.it;
  const data = it.byteOffset === 0 && it.byteLength === it.buffer.byteLength ? it.buffer : it.slice().buffer;
  return { engine: 'mpt', data, own, seconds: r.seconds ?? NaN, grid: null };
}

// ---- the idle preview: the first pattern, before Play -------------------------------------------

let previewed = false;
/**
 * In a tall frame, fetch the song and draw its first pattern without the audio engine: song JSON
 * and Impulse Tracker modules, which are read here; other modules show their pattern once they
 * play. Not where the browser asks to save data. A preview only: what fails here is reported by
 * Play, which fetches again.
 */
async function preview() {
  if (previewed || !params.song.ok || !tall.matches || navigator.connection?.saveData) return;
  previewed = true;
  try {
    const file = await fetched();
    let g = null, own = '';
    if (file.json) {
      own = typeof file.json.title === 'string' ? file.json.title : '';
      if (drawable(file.json)) {
        const { gridFromSong } = await import('../player/pattern-grid.js?v=b1c9deddbe');
        g = gridFromSong(file.json);
      }
    } else if (file.mk.kind !== 'sid') {
      own = moduleTitle(file.bytes, file.mk.kind);
      const { isIt, gridFromIt } = await import('../player/it-grid.js?v=b1c9deddbe');
      if (isIt(file.bytes)) g = gridFromIt(file.bytes);
    }
    if (own && !ownTitle) { ownTitle = own; showTitle(); }
    if (!g?.patterns?.length || !g.channels.length || grid) return; // nothing to draw, or the engine's own grid is here
    const first = g.patterns[g.orders?.[0]?.pat ?? 0];
    for (let r = 0; r <= 2 * SPAN && r < first.rows.length; r++) void first.rows[r]; // a song JSON's rows are built on reading: any that cannot be built stops the preview here
    grid = g;
    buildGrid();
  } catch { /* no preview */ }
}

// ---- the engines -------------------------------------------------------------------------------

async function startEngine(kind) {
  if (engines[kind]) return engines[kind].ready;
  const e = engines[kind] = { kind, player: null, ready: null };
  e.ready = (async () => {
    let player;
    if (kind === 'sid') {
      const { SidPlayer } = await import('../player/sid-player.js?v=b1c9deddbe');
      player = new SidPlayer({ context: ctx });
    } else {
      const { ChiptuneJsPlayer } = await import('../player/vendor/chiptune3/chiptune3.js?v=b1c9deddbe');
      player = new ChiptuneJsPlayer({ repeatCount: 0, context: ctx });
      player.gain.connect(ctx.destination); // with a context given, chiptune3 leaves its output unconnected
    }
    e.player = player;
    // A tap for the level meter of a tune that reports no levels (a PSID file not made here).
    e.analyser = ctx.createAnalyser();
    e.analyser.fftSize = 1024;
    e.samples = new Float32Array(e.analyser.fftSize);
    await new Promise((resolve, reject) => {
      player.onInitialized(resolve);
      player.onError((err) => {
        if (err?.type === 'Init') reject(new Shown(engineError('Init')));
        else if (engine === e && state === 'playing') stop(engineError(err?.type));
      });
    });
    (player.processNode ?? player.gain).connect(e.analyser); // before the volume, so ?muted=1 still shows a level
    player.onMetadata((m) => {
      if (engine !== e || !m) return;
      if (Number.isFinite(m.dur) && m.dur > 0) dur = m.dur;
      if (m.song?.patterns?.length) { grid = m.song; buildGrid(); }
      if (typeof m.title === 'string' && m.title.trim()) { ownTitle = m.title; showTitle(); }
      if (state === 'playing' && !held) say(subtitle());
      syncSeek();
      if (state === 'playing') bg.position(dur, pos);
    });
    player.onProgress((d) => {
      if (engine !== e || state !== 'playing') return;
      pos = d.pos; order = d.order; pattern = d.pattern; row = d.row; vu = d.vu ?? [];
    });
    player.onEnded(() => {
      // An end posted by the song before a restart can arrive just after it.
      if (engine !== e || state !== 'playing' || performance.now() - lastStart < 1000) return;
      stop();
    });
    return e;
  })();
  e.ready.catch(() => { delete engines[kind]; });
  return e.ready;
}

// ---- volume and seek ---------------------------------------------------------------------------

const vol = $('volume');
function applyVolume() {
  vol.value = String(volPos);
  vol.style.setProperty('--v', `${Math.round(volPos * 100)}%`);
  vol.setAttribute('aria-valuetext', volPos <= 0 ? 'muted' : `${Math.round(volPos * 100)}%`);
  const g = params.muted ? 0 : gainFromPos(volPos);
  for (const e of Object.values(engines)) e.player?.setVol?.(g);
}
vol.addEventListener('input', () => { volPos = Math.max(0, Math.min(1, Number(vol.value) || 0)); applyVolume(); });
if (params.muted) { vol.disabled = true; vol.title = 'muted (?muted=1)'; }
applyVolume();

const seek = $('seek');
seek.addEventListener('input', () => { seeking = true; syncSeek(); });
seek.addEventListener('change', () => {
  seeking = false;
  if (dur > 0) seekTo((Number(seek.value) / 1000) * dur);
  syncSeek();
});

// ---- the pattern view --------------------------------------------------------------------------

const tall = matchMedia('(min-height: 300px)');
let cells = [];   // per shown row: { el, rn, ch: [[n, i, v, f]] }
let heads = [];
let shown = '';   // what the rows show now, so a frame without a new row writes nothing

function buildGrid() {
  const head = $('grid-head'), rows = $('grid-rows');
  const channels = grid ? Math.min(grid.channels.length, MAX_CHANNELS) : 0;
  applyTheme();
  head.replaceChildren(); rows.replaceChildren(); cells = []; heads = []; shown = '';
  if (!grid || !grid.patterns?.length || !channels) {
    $('grid-note').textContent = engine?.kind === 'sid' && grid === null ? 'This file has no pattern data to show.' : 'The pattern shows here while the song plays.';
    $('grid-note').hidden = false;
    return;
  }
  const rn = document.createElement('span');
  rn.className = 'rn';
  head.append(rn);
  for (let c = 0; c < channels; c++) {
    const h = document.createElement('span');
    h.className = 'c';
    h.dataset.ch = String(c);
    const name = typeof grid.channels[c] === 'string' ? grid.channels[c].trim() : '';
    h.textContent = name ? `${c + 1} ${name}` : String(c + 1);
    head.append(h);
    heads.push(h);
  }
  for (let i = 0; i <= 2 * SPAN; i++) {
    const el = document.createElement('div');
    el.className = 'r';
    const num = document.createElement('span');
    num.className = 'rn';
    el.append(num);
    const ch = [];
    for (let c = 0; c < channels; c++) {
      const cell = document.createElement('span');
      cell.className = 'c';
      cell.dataset.ch = String(c);
      const [n, i, v, sp, f] = ['n', 'i', 'v', 'sp', 'f'].map((col) => {
        const s = document.createElement('span');
        s.dataset.col = col;
        return s;
      });
      sp.textContent = ' ';
      cell.append(n, ' ', i, v, sp, f); // the 13-wide cell: "C-5 01v40 J37"
      el.append(cell);
      ch.push([n, i, v, f]);
    }
    rows.append(el);
    cells.push({ el, num, ch });
  }
  rows.style.setProperty('--half', String(-(SPAN + 0.5)));
  $('grid-note').hidden = true;
  drawGrid(true);
}

/**
 * The pattern at the playing position, the playing row in the middle; when not playing, the first
 * order's pattern from its first row (the page puts the rows under the head then). Rows are
 * written only when they change.
 */
function drawGrid(force = false) {
  if (!cells.length || !grid) return;
  const at = order >= 0 ? order : 0;
  const pat = pattern >= 0 ? pattern : grid.orders?.[at]?.pat ?? 0;
  const p = grid.patterns[pat];
  const playing = state === 'playing';
  const current = row >= 0 ? row : 0;
  const centre = playing ? current : SPAN;
  const key = `${pat}:${centre}:${state}`;
  if (!force && key === shown) return;
  shown = key;
  const count = p?.rows?.length ?? 0;
  rowWindow(count, centre, SPAN).forEach((r, i) => {
    const { el, num, ch } = cells[i];
    el.className = r < 0 ? 'r out' : `r${r % BAR === 0 ? ' measure' : r % BEAT === 0 ? ' beat' : ''}${r === current && playing ? ' now' : ''}`;
    if (r < 0) return;
    num.textContent = String(r).padStart(2, '0');
    const line = p.rows[r] ?? [];
    ch.forEach((parts, c) => {
      cellParts(line[c]).forEach((text, k) => {
        const s = parts[k];
        if (s.textContent !== text) s.textContent = text;
        const cls = emptyField(text) ? 'z' : COLS[k];
        if (s.className !== cls) s.className = cls;
      });
    });
  });
}

// ---- the frame loop: only while playing and visible --------------------------------------------

const reduced = matchMedia('(prefers-reduced-motion: reduce)');
let frame = null, timer = null, level = 0;
const levels = [];
const running = () => state === 'playing' && document.visibilityState !== 'hidden';
function wake() {
  if (frame !== null || timer !== null || !running()) return;
  frame = requestAnimationFrame(tick);
}
function tick() {
  frame = null;
  const calm = reduced.matches;
  let master = 0;
  heads.forEach((h, c) => {
    const v = vu[c] ? Math.min(1, ((vu[c].left ?? 0) + (vu[c].right ?? 0)) * 0.7) : 0;
    levels[c] = calm || !running() ? v : Math.max(v, (levels[c] ?? 0) * 0.86);
    h.style.setProperty('--lvl', levels[c].toFixed(3));
  });
  for (const v of vu) master = Math.max(master, ((v?.left ?? 0) + (v?.right ?? 0)) * 0.7);
  if (running() && engine && !vu.length) {
    // No positions or levels from the engine (a PSID file not made here): the audio clock and the output.
    if (engine.kind === 'sid' && !grid) pos = Math.max(0, ctx.currentTime - startedAt);
    engine.analyser.getFloatTimeDomainData(engine.samples);
    let peak = 0;
    for (const x of engine.samples) peak = Math.max(peak, Math.abs(x));
    master = Math.min(1, peak * 1.4);
  }
  level = calm || !running() ? Math.min(1, master) : Math.max(Math.min(1, master), level * 0.86);
  $('meter').style.setProperty('--lvl', level.toFixed(3));
  if (tall.matches) drawGrid();
  syncSeek();
  if (!running()) return;
  if (calm) timer = setTimeout(() => { timer = null; wake(); }, REDUCED_FRAME_MS);
  else frame = requestAnimationFrame(tick);
}
document.addEventListener('visibilitychange', wake);
tall.addEventListener?.('change', () => { drawGrid(true); preview(); });

// ---- start -------------------------------------------------------------------------------------

applyTheme();
showTitle();
if (params.song.ok) {
  $('open').href = trackerHref(params.song.href, location.href);
  say('Press Play to listen.');
  preview();
} else {
  $('play').disabled = true;
  $('open').href = trackerHref(null, location.href);
  say(params.song.error, true);
}
syncSeek();
addEventListener('pagehide', () => { generation++; held = false; bg.stopped(); stopEngine(); });
