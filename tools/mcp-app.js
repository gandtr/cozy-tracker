/**
 * MCP Apps for the cozy-tracker server: the in-chat player and editor panel (docs/mcp-app.md).
 *
 * MCP Apps is the MCP extension `io.modelcontextprotocol/ui` (SEP-1865), specified in
 * https://github.com/modelcontextprotocol/ext-apps/blob/main/specification/2026-01-26/apps.mdx
 * ("Status: Stable (2026-01-26)"); quotations below are from that file unless they name another.
 * This module is the server's half of it: the negotiation test, the `ui://` resource (one
 * self-contained HTML document built from files in this package), and the tools that are linked
 * to it. tools/mcp-core.js offers all of it only to a client that negotiated the extension, so a
 * client without it sees exactly the server it saw before.
 *
 * Tools:
 * - open_player (model and app): the user gets a player panel for a song or a module; the model
 *   gets a short summary. Its result is small: the view fetches the rest itself. It says whether
 *   the panel may edit the file (a song JSON with no generator beside it, small enough to send
 *   back) and the content hash of the bytes it read.
 * - player_compile (app only): an edited song, compiled in memory for the panel to play (a
 *   "draft": nothing is written; its etag names it in player_chunk and player_pattern).
 * - player_save (app only): the panel's Save. The song is validated as save_song validates it and
 *   written over the file it was loaded from, only while that file still has the content hash
 *   the panel loaded (tools/preview-write.js writeChecked: the preview server's conflict rule).
 * - player_chunk, player_pattern (app only): what the view needs that would not fit in one result
 *   (the server's one size rule, boundResult: 48 KiB a result). The compiled module (for the
 *   view's own libopenmpt), a server render (22,050 Hz mono 16-bit PCM, for a view whose sandbox
 *   blocks WebAssembly or the AudioWorklet) and its row timeline come in base64 chunks of 32 KiB;
 *   pattern grids come a pattern (or part of one) at a time; a song's own text comes in chunks
 *   too (kind song), for the panel's editor. Why tools and not resources/read:
 *   "Visibility" lets a tool be app-only (`["app"]`: hidden from the model), a chunk keeps every
 *   message bounded whatever the song's size, and the host proxies `tools/call` for the view by
 *   the spec ("Standard MCP Messages": the View may send `tools/call`), whereas a resource is read
 *   whole, with no paging inside one resource and no size limit documented for what a host relays.
 */
import crypto from 'node:crypto';
import zlib from 'node:zlib';
import fs from 'node:fs';
import path from 'node:path';
import { PACKAGE_ROOT, ToolError, vetInput, resolvePath, runTool, staging, childJson, inlineSong, requireSongPath, songSampleInputs } from './mcp-workspace.js';
import { validateSong } from './validate-song.js';
import { refuseGenerated, clash } from './mcp-tools.js';
import { etagOf as fileVersion, writeChecked, WriteConflict } from './preview-write.js';

/** "Extension Identifier" and the client capability of the spec's "Client<>Server Capability Negotiation". */
export const UI_EXTENSION = 'io.modelcontextprotocol/ui';
/** "UI Resource Format": `mimeType: "text/html;profile=mcp-app"` (the only content type the spec defines). */
export const UI_MIME = 'text/html;profile=mcp-app';
export const PLAYER_URI = 'ui://cozy-tracker/player';
/** The fallback audio the server renders for a view that cannot run libopenmpt: small, and stated in the result. */
export const PCM_FORMAT = Object.freeze({ rate: 22050, channels: 1, bits: 16, encoding: 'signed', endian: 'little' });
export const PCM_MAX_SECONDS = 300;
/** Raw bytes in one chunk: 32 KiB is 43,692 characters of base64, inside the 48 KiB of one result. */
export const CHUNK_BYTES = 32 * 1024;
/** What player_pattern returns at most, in characters of cells (the rest comes with `from`). */
const PATTERN_BUDGET = 36 * 1024;
const CACHE_ENTRIES = 4; // the file and the newest drafts the panel compiled
const PAGES_KEPT = 16;
const RENDERS_KEPT = 4; // server renders of one entry, by the set of channels muted

const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

/**
 * Whether a client negotiated the extension: "Clients advertise MCP Apps support in the
 * initialize request using the extension identifier", with `mimeTypes` "Array of supported content
 * types (REQUIRED, e.g., ["text/html;profile=mcp-app"])". `caps` is the legacy `initialize`
 * params.capabilities, or the 2026-07-28 per-request `_meta["io.modelcontextprotocol/clientCapabilities"]`
 * (modelcontextprotocol.io/extensions/overview: the same `extensions` map, carried on every request).
 */
export function uiSupported(caps) {
  const ui = isObject(caps) && isObject(caps.extensions) ? caps.extensions[UI_EXTENSION] : undefined;
  return isObject(ui) && Array.isArray(ui.mimeTypes) && ui.mimeTypes.includes(UI_MIME);
}

/**
 * What the server advertises back. The ext-apps specification defines no server-side settings; the
 * extensions overview shows a server's `capabilities.extensions` entry with "an empty object [that]
 * indicates no settings".
 */
export const UI_SERVER_CAPABILITY = Object.freeze({ [UI_EXTENSION]: Object.freeze({}) });

// ---- the ui:// resource ------------------------------------------------------------------------

const read = (rel) => fs.readFileSync(path.join(PACKAGE_ROOT, rel), 'utf8');
const escapeHtml = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

/**
 * The libopenmpt AudioWorklet as ONE module with no imports, so the view can load it from a
 * `blob:` or `data:` URL (relative imports cannot resolve against either). The vendored files are
 * read as they are (player/vendor stays unedited): libopenmpt.worklet.js and
 * player/adaptive-sections.js are wrapped in functions so their top-level names cannot collide
 * with chiptune3.worklet.js, whose two import lines are replaced by those bindings. A processor
 * registered under its own name queues messages until libopenmpt has instantiated (chiptune3
 * does not wait), and reports a failed WebAssembly instantiation inside the worklet, which
 * chiptune3 only logs, as `{ cmd: 'err', val: 'wasm: …' }`.
 */
export function workletBundle() {
  const lib = read('player/vendor/chiptune3/libopenmpt.worklet.js');
  const sections = read('player/adaptive-sections.js');
  const worklet = read('player/vendor/chiptune3/chiptune3.worklet.js');
  const libEnd = /export default libopenmpt;\s*$/;
  if (!libEnd.test(lib)) throw new Error('libopenmpt.worklet.js no longer ends in `export default libopenmpt;`: update workletBundle');
  if (/^\s*import\s/m.test(sections)) throw new Error('player/adaptive-sections.js imports something: update workletBundle');
  const imports = ["import libopenmptPromise from './libopenmpt.worklet.js'", "import { SectionScheduler, SectionRenderer, libopenmptRows } from '../../adaptive-sections.js'"];
  for (const line of imports) if (!worklet.includes(line)) throw new Error(`chiptune3.worklet.js no longer has ${line}: update workletBundle`);
  let body = worklet;
  for (const line of imports) body = body.replace(line, '');
  return [
    '// cozy-tracker player: libopenmpt (BSD-3-Clause, the OpenMPT Project), player/adaptive-sections.js (MIT) and',
    '// chiptune3.worklet.js (MIT, the chiptune2.js and chiptune3 contributors) as one AudioWorklet module. Licences: see the page.',
    `const __cozyLibFactory = (() => {\n${lib.replace(libEnd, '')}\nreturn libopenmpt;\n})();`,
    `const { SectionScheduler, SectionRenderer, libopenmptRows } = (() => {\n${sections.replace(/^export /gm, '')}\nreturn { SectionScheduler, SectionRenderer, libopenmptRows };\n})();`,
    'let __cozyLibReady = null;',
    'const libopenmptPromise = () => (__cozyLibReady ??= __cozyLibFactory());',
    body,
    `class CozyProcessor extends MPT {
  constructor() {
    super();
    const handle = this.port.onmessage, queue = [];
    let ready = false;
    this.port.onmessage = (m) => { if (ready) handle(m); else queue.push(m); };
    libopenmptPromise().then(() => {
      ready = true;
      this.port.postMessage({ cmd: 'cozy-ready', version: libopenmpt && libopenmpt.version ? String(libopenmpt.version) : null });
      for (const m of queue.splice(0)) handle(m);
    }, (e) => this.port.postMessage({ cmd: 'err', val: 'wasm: ' + (e && e.message ? e.message : String(e)) }));
  }
}
registerProcessor('cozy-libopenmpt-processor', CozyProcessor);`,
  ].join('\n');
}

/** The tracker's own browser-safe files the view inlines (the editor's document, grid and cell rules). */
export const SHARED_VIEW_FILES = ['player/tracker-doc.js', 'player/pattern-grid.js', 'player/cell-edit.js'];

/**
 * A module file as a block of the view's one script: its imports dropped (what it imports is
 * already in the script: bridge.js first, then these files in order), its body in a function
 * of its own so its private names cannot collide with another file's, its exports bound.
 */
function scoped(rel) {
  const text = read(rel).replace(/^import [^\n]*\n/gm, '');
  if (/^\s*import\s/m.test(text)) throw new Error(`${rel}: an import the view cannot inline`);
  const names = [...text.matchAll(/^export (?:async )?(?:function\*?|class|const|let) ([A-Za-z_$][\w$]*)/gm)].map((m) => m[1]);
  if (/^export (?!(?:async )?(?:function|class|const|let) )/m.test(text)) throw new Error(`${rel}: an export form the view cannot inline`);
  return `// ---- ${rel} ----\nconst { ${names.join(', ')} } = (() => {\n${text.replace(/^export /gm, '')}\nreturn { ${names.join(', ')} };\n})();`;
}

let htmlCache = null;
/**
 * The player view: player/mcp-app/view.template.html with its CSS, its scripts and the worklet
 * bundle put inline. Nothing in it is fetched: the spec's default CSP for a resource without
 * `_meta.ui.csp` is `default-src 'none'; script-src 'self' 'unsafe-inline'; style-src 'self'
 * 'unsafe-inline'; img-src 'self' data:; media-src 'self' data:; connect-src 'none';`
 * ("Security Implications", 4), so every byte the view needs is inline or comes through the host.
 */
/**
 * The view's script without its page code: bridge.js, then the tracker's shared files and
 * editor.js, each in a scope of its own. The editor shares the tracker's document, grid and cell
 * rules: the same files, inlined (no copy of the rules). Tests evaluate this text headlessly.
 */
export function viewLibrary() {
  const bridge = read('player/mcp-app/bridge.js').replace(/^export /gm, '');
  return `${bridge}\n${[...SHARED_VIEW_FILES, ...PANEL_FILES].map(scoped).join('\n')}`;
}

/** The panel's own files after the tracker's: the editor, the theme logic and the site link. */
export const PANEL_FILES = ['player/mcp-app/editor.js', 'player/mcp-app/theme.js', 'player/mcp-app/site.js'];

/**
 * The type the panel embeds: copies of the site's self-hosted WOFF2 files (assets/fonts, SIL OFL
 * 1.1, byte for byte: a test checks) kept beside the panel in player/mcp-app/fonts, because the
 * package ships player/ and not the site's assets/. They go in as data: URLs, under names of
 * their own so a copy installed on the machine is not taken instead. IBM Plex Mono (400, 600)
 * sets the grid, the readouts and the order list; Archivo 700 the title. Text uses the host's
 * font (`--font-sans`), so the panel reads as part of the chat. A sandbox whose CSP has no
 * `font-src` for data: (the specification's default has none) refuses them and the fallbacks
 * apply; the diagnostics say which happened.
 */
export const EMBEDDED_FONTS = [
  { family: 'Cozy Plex Mono', weight: 400, file: 'player/mcp-app/fonts/ibm-plex-mono-latin-400.woff2', licence: 'player/mcp-app/fonts/OFL-IBMPlexMono.txt' },
  { family: 'Cozy Plex Mono', weight: 600, file: 'player/mcp-app/fonts/ibm-plex-mono-latin-600.woff2', licence: 'player/mcp-app/fonts/OFL-IBMPlexMono.txt' },
  { family: 'Cozy Archivo', weight: 700, file: 'player/mcp-app/fonts/archivo-latin-700.woff2', licence: 'player/mcp-app/fonts/OFL-Archivo.txt' },
];
const fontFaces = () => EMBEDDED_FONTS.map((f) => `@font-face { font-family: "${f.family}"; font-style: normal; font-weight: ${f.weight}; font-display: swap; `
  + `src: url("data:font/woff2;base64,${fs.readFileSync(path.join(PACKAGE_ROOT, f.file)).toString('base64')}") format("woff2"); }`).join('\n');

/** The Cozy Tracker mark (assets/icon-tracker.png at 64 px, for 28 px at 2x) as a data: URL: img-src allows data: in the specification's default CSP. */
const markUrl = () => `data:image/png;base64,${fs.readFileSync(path.join(PACKAGE_ROOT, 'player/mcp-app/mark-64.png')).toString('base64')}`;

/** The one URL the panel links to (player/mcp-app/site.js SITE_URL; tests check the page names no other). */
export function siteLink() {
  const text = read('player/mcp-app/site.js');
  const url = text.match(/^export const SITE_URL = '([^']+)';$/m)?.[1];
  const label = text.match(/^export const SITE_LABEL = '([^']+)';$/m)?.[1];
  if (!url || !label) throw new Error('player/mcp-app/site.js must export SITE_URL and SITE_LABEL as string constants');
  return { url, label };
}

export function playerHtml() {
  if (htmlCache) return htmlCache;
  const view = read('player/mcp-app/view.js').replace(/^import [^\n]*\n/gm, '');
  const fontLicences = [...new Set(EMBEDDED_FONTS.map((f) => f.licence))];
  const licences = ['player/vendor/chiptune3/LICENSE', 'player/vendor/chiptune3/OPENMPT-LICENSE.txt', ...fontLicences]
    .map((rel) => `<h3>${rel}</h3><pre>${escapeHtml(read(rel))}</pre>`).join('\n');
  const site = siteLink();
  const parts = {
    '/*@FONTS@*/': fontFaces(),
    '/*@CSS@*/': read('player/mcp-app/view.css'),
    '/*@SCRIPT@*/': `${viewLibrary()}\n${view}`,
    // gzip, then base64: 0.7 MB instead of 1.5 MB of JavaScript (whose embedded binary would triple as JSON);
    // the view inflates it with DecompressionStream. mtime 0 in the header keeps the document the same on every build.
    '@WORKLET_GZ_BASE64@': zlib.gzipSync(Buffer.from(workletBundle(), 'utf8'), { level: 9 }).toString('base64'),
    '@LICENCES@': licences,
    '@LOGO@': markUrl(),
    '@SITE_URL@': escapeHtml(site.url),
    '@SITE_LABEL@': escapeHtml(site.label),
  };
  let html = read('player/mcp-app/view.template.html');
  for (const [mark, text] of Object.entries(parts)) {
    if (html.split(mark).length !== 2) throw new Error(`view.template.html must hold ${mark} exactly once`);
    html = html.split(mark).join(text);
  }
  htmlCache = html;
  return html;
}

/**
 * `_meta.ui` of the resource ("UIResourceMeta"): no `csp` domains, because the view loads nothing
 * from the network; `prefersBorder` as a hint. No `permissions` (camera, microphone, geolocation,
 * clipboard-write): the view copies its diagnostics without the clipboard permission when it must.
 * The draft specification also reads this from the resources/list entry ("Hosts MUST check both
 * locations"), so it goes on both.
 */
export const PLAYER_UI_META = Object.freeze({ ui: Object.freeze({ csp: Object.freeze({}), prefersBorder: true }) });

export const UI_RESOURCE = Object.freeze({
  uri: PLAYER_URI, name: 'cozy-player', title: 'cozy-tracker player', mimeType: UI_MIME,
  description: 'The in-chat player and editor panel (an MCP App) that open_player shows: play, stop, mute and solo, the order list, the pattern grid, and cell editing with Save for a song JSON.',
  read: playerHtml, _meta: PLAYER_UI_META,
});

// ---- the tools ---------------------------------------------------------------------------------

const str = (description, extra = {}) => ({ type: 'string', description, ...extra });
const int = (description, extra = {}) => ({ type: 'integer', description, ...extra });
const num = (description) => ({ type: 'number', description });
const bool = (description) => ({ type: 'boolean', description });
const input = (properties, required = []) => ({ type: 'object', properties, required, additionalProperties: false });
const output = (properties, required = []) => ({ type: 'object', properties: {
  ...properties,
  truncated: { type: 'boolean', description: 'Present and true when the result was cut to fit the size limit.' },
  omitted: { type: 'object', description: 'When truncated: what was left out.' },
}, required });
const RO = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };
/** "Resource Discovery": `_meta.ui.resourceUri`, plus the deprecated flat key the spec says hosts still read ("will be removed before GA"). */
const link = (visibility) => ({ ui: { resourceUri: PLAYER_URI, visibility }, 'ui/resourceUri': PLAYER_URI });

export const PLAYER_NOTE = 'The player plays for the person in the chat. Nothing was listened to here: you cannot hear it, so do not describe how it sounds.';

const run = (ctx, script, args) => runTool(script, args, { cwd: ctx.root, timeoutMs: ctx.clock.left(), limitMs: ctx.timeoutMs, signal: ctx.signal, limits: ctx.limits });
const workerDeadline = (ctx) => Math.max(500, ctx.clock.left() - 2000);

/** Which version of a file (and of every file it reads) the player data belongs to. */
function etagOf(inputs) {
  const h = crypto.createHash('sha256');
  for (const abs of inputs) {
    const st = fs.statSync(abs);
    h.update(`${abs}\0${st.size}\0${st.mtimeMs}\0`);
  }
  return h.digest('hex').slice(0, 16);
}

/** The content hash the panel loads with a song and gives back on Save: SHA-256 of the file's bytes, hex. */
export const contentHash = (bytes) => crypto.createHash('sha256').update(bytes).digest('hex');

/** An edited song compiled by player_compile: its etag. */
const DRAFT = /^draft-[0-9a-f]{16}$/;

const relOf = (ctx, abs) => path.relative(ctx.root, abs).split(path.sep).join('/');

/** Keep an entry, newest last; the oldest go beyond CACHE_ENTRIES. */
function remember(ctx, e) {
  ctx.appCache.delete(e.etag);
  ctx.appCache.set(e.etag, e);
  while (ctx.appCache.size > CACHE_ENTRIES) ctx.appCache.delete(ctx.appCache.keys().next().value);
}

export const MODULE_READ_ONLY = 'A module is a binary file: this panel plays it and shows its patterns, but it edits only a song JSON. '
  + 'Edit the song the module was built from, or import the module as a song first (import_module).';

/**
 * Whether the panel may edit and save the file, and if not, why: a module is binary; a song with
 * a generator beside it is authored in the generator (the tracker preview's rule); a song larger
 * than an inline song (what save_song accepts) cannot be sent back.
 */
function editInfo(ctx, f, text) {
  if (f.kind !== 'song') return { editable: false, reason: MODULE_READ_ONLY, hash: null, bytes: null };
  const hash = contentHash(text), bytes = text.length;
  const gen = f.abs.replace(/\.json$/i, '.gen.js');
  let generated = false;
  try { fs.lstatSync(gen); generated = true; } catch { /* no generator */ }
  if (generated) return { editable: false, hash, bytes,
    reason: `${relOf(ctx, gen)} generates ${f.rel}. The generator is the song's source: edit the generator and run it.` };
  const size = Buffer.byteLength(JSON.stringify(f.song));
  if (size > ctx.limits.maxInlineSongBytes) return { editable: false, hash, bytes,
    reason: `${f.rel} is ${size} bytes of song JSON, over the ${ctx.limits.maxInlineSongBytes} bytes a song sent back to the server may have, so this panel does not edit it. Edit it in the browser tracker (cozy-preview) or a text editor.` };
  return { editable: true, reason: null, hash, bytes };
}

/** The compiled song or module: its structure and module bytes, from the worker. */
async function compileEntry(ctx, { input, label }) {
  return staged(async (stage) => {
    const job = { op: 'player', input: input(stage), label, stage, deadlineMs: workerDeadline(ctx) };
    const res = childJson('mcp-worker.js', await run(ctx, 'mcp-worker.js', [JSON.stringify(job)]));
    if (res.error) throw new ToolError(res.error);
    return { model: res.model, module: fs.readFileSync(res.module) };
  });
}

/**
 * The cache entry for a file, or for a draft (an etag from player_compile): compiled once by the
 * worker, kept for the session (the newest CACHE_ENTRIES). A song file is read once, as bytes:
 * the module, the text the panel edits and the content hash all come from those bytes.
 */
async function entryFor(a, ctx) {
  if (typeof a.etag === 'string' && DRAFT.test(a.etag)) {
    const f = resolvePath(ctx.root, a.path, { kind: 'file' });
    const e = ctx.appCache.get(a.etag);
    if (!e || e.rel !== f.rel) throw new ToolError(`${f.rel}: the edited version ${a.etag} is no longer kept; compile it again (player_compile)`);
    return e;
  }
  const f = vetInput(ctx.root, a.path, { kinds: ['song', 'module'] });
  const etag = etagOf(f.inputs);
  if (a.etag !== undefined && a.etag !== etag)
    throw new ToolError(`${f.rel} changed since the player opened it (etag ${a.etag}, now ${etag}); open it again with open_player`);
  let e = ctx.appCache.get(etag);
  if (!e) {
    let text = null;
    if (f.kind === 'song') {
      text = fs.readFileSync(f.abs);
      if (etagOf(f.inputs) !== etag) throw new ToolError(`${f.rel} changed while it was being read; open it again with open_player`);
    }
    const c = await compileEntry(ctx, { label: f.rel, input: (stage) => {
      if (!text) return f.abs;
      const file = path.join(stage, 'song.json'); // the bytes just read and hashed, not the file again
      fs.writeFileSync(file, text, { flag: 'wx' });
      return file;
    } });
    e = { etag, rel: f.rel, kind: f.kind, draft: false, ...c, pages: new Map(), renders: new Map(), text, edit: editInfo(ctx, f, text) };
  }
  remember(ctx, e);
  return e;
}

async function staged(fn) {
  const st = staging();
  try { return await fn(st.dir); } finally { st.done(); }
}

/** One page of a pattern's cells, formatted by the worker from the cached module (the newest pages kept). */
async function pageFor(e, pattern, from, ctx) {
  const key = `${pattern}:${from}`;
  let page = e.pages.get(key);
  if (!page) {
    page = await staged(async (stage) => {
      const file = path.join(stage, 'module.bin');
      fs.writeFileSync(file, e.module, { flag: 'wx' });
      const job = { op: 'player-page', input: file, label: e.rel, pattern, from, budget: PATTERN_BUDGET };
      const res = childJson('mcp-worker.js', await run(ctx, 'mcp-worker.js', [JSON.stringify(job)]));
      if (res.error) throw new ToolError(res.error);
      return res;
    });
    e.pages.set(key, page);
    while (e.pages.size > PAGES_KEPT) e.pages.delete(e.pages.keys().next().value);
  }
  return page;
}

/** The channels to render silent, checked: distinct, ascending, each a channel of the module. */
function muteSet(e, mute) {
  const list = [...new Set(mute ?? [])].sort((x, y) => x - y);
  for (const c of list) if (c >= e.model.channels) throw new ToolError(`mute: ${e.rel} has ${e.model.channels} channels (0..${e.model.channels - 1}); no channel ${c}`);
  return list;
}

/** The server render for the fallback path, with the channels in `mute` silent, made on first request (the newest few kept). */
async function pcmFor(e, mute, ctx) {
  const key = mute.join(',');
  let r = e.renders.get(key);
  if (!r) {
    r = await staged(async (stage) => {
      const file = path.join(stage, 'module.bin');
      fs.writeFileSync(file, e.module, { flag: 'wx' });
      const seconds = Math.min(PCM_MAX_SECONDS, ctx.limits.maxRenderSeconds);
      const job = { op: 'player-pcm', input: file, label: e.rel, stage, rate: PCM_FORMAT.rate, maxSeconds: seconds, deadlineMs: workerDeadline(ctx), ...(mute.length ? { mute } : {}) };
      const res = childJson('mcp-worker.js', await run(ctx, 'mcp-worker.js', [JSON.stringify(job)]));
      if (res.error) throw new ToolError(res.error);
      return { pcm: fs.readFileSync(res.pcm), timeline: Buffer.from(JSON.stringify({ rate: PCM_FORMAT.rate, frames: res.frames, truncated: res.truncated, timedOut: res.timedOut,
        maxSeconds: seconds, mute, rows: JSON.parse(fs.readFileSync(res.timeline, 'utf8')) })) };
    });
  }
  e.renders.delete(key);
  e.renders.set(key, r);
  while (e.renders.size > RENDERS_KEPT) e.renders.delete(e.renders.keys().next().value);
  return r;
}

/** What the panel needs to show and play an entry (open_player and player_compile). */
const modelOf = (e, ctx) => {
  const m = e.model;
  return {
    path: e.rel, kind: e.kind, etag: e.etag, title: m.title, format: m.format, seconds: m.seconds, channels: m.channels,
    channelNames: m.channelNames, patterns: m.rows.length, rows: m.rows, orders: m.orders, moduleBytes: e.module.length,
    chunkBytes: CHUNK_BYTES, pcm: { ...PCM_FORMAT, maxSeconds: Math.min(PCM_MAX_SECONDS, ctx.limits.maxRenderSeconds) },
  };
};
const MODEL_SCHEMA = {
  path: str('What the player opened.'),
  kind: { type: 'string', enum: ['song', 'module'], description: 'song (compiled in memory) or module.' },
  etag: str('Which version of the file (or of the edited song) the player data belongs to.'),
  title: str('The title.'),
  format: str('The module format libopenmpt reports (it for a compiled song).'),
  seconds: num('Length estimate in seconds (libopenmpt\'s duration, one pass through the order list).'),
  channels: int('Channels.'),
  channelNames: { type: 'array', items: { type: 'string' }, description: 'One name per channel.' },
  patterns: int('Patterns.'),
  rows: { type: 'array', items: { type: 'integer' }, description: 'Rows of each pattern.' },
  orders: { type: 'array', items: { type: 'integer' }, description: 'The order list: a pattern index per position.' },
  moduleBytes: int('Size of the compiled module, which the panel fetches in chunks.'),
  chunkBytes: int('Bytes per chunk (player_chunk).'),
  pcm: { type: 'object', description: 'The fallback render\'s format: rate, channels, bits, encoding, endian, maxSeconds.' },
};

const open_player = {
  name: 'open_player',
  title: 'Open the player',
  description: 'Show the user an interactive player and editor for a song or a module inside the chat (a panel the client displays). '
    + 'Call it when the user wants to hear, see or edit a song, and after you build a song when the user asked to listen to it. '
    + 'The panel plays the song for the person, with mute and solo per channel, the order list and the pattern grid following '
    + 'playback; for a song JSON without a generator beside it, the person can also edit cells and save the song back to its file. '
    + 'Give a song JSON (compiled in memory, as render_song does) or a module (.it, .mod, .xm, .s3m ...) in the workspace. '
    + 'You cannot hear the player, so never say how the song sounds; ask the person. A save from the panel changes the file on '
    + 'disk: read the song again before you revise it. Returns a short summary for you (title, channels, patterns, orders, '
    + 'length, whether the panel can edit it) and the data the panel needs. Writes nothing itself.',
  inputSchema: input({ path: str('Path of a song JSON file or a module, relative to the workspace.') }, ['path']),
  outputSchema: output({
    ...MODEL_SCHEMA,
    edit: { type: 'object', description: 'Whether the panel edits this file: editable, reason (why not), hash (SHA-256 of the song file\'s bytes as read, hex), bytes.',
      properties: { editable: { type: 'boolean' }, reason: { type: ['string', 'null'] }, hash: { type: ['string', 'null'] }, bytes: { type: ['integer', 'null'] } },
      required: ['editable', 'reason', 'hash', 'bytes'] },
    view: str('The ui:// resource of the panel.'),
    listened: { type: 'boolean', const: false, description: 'Always false: nobody listened through this server.' },
    note: str('What the player is, and that nothing was listened to.'),
  }, ['path', 'kind', 'etag', 'title', 'channels', 'patterns', 'orders', 'edit', 'listened', 'note']),
  annotations: { title: 'Open the player', ...RO },
  _meta: link(['model', 'app']),
  async run(a, ctx) {
    const e = await entryFor({ path: a.path }, ctx);
    const m = e.model;
    const structured = { ...modelOf(e, ctx), edit: e.edit, view: PLAYER_URI, listened: false, note: PLAYER_NOTE };
    const len = Number.isFinite(m.seconds) ? `about ${Math.round(m.seconds)} s` : 'length unknown';
    const editing = e.edit.editable
      ? ' They can also edit its cells and save the song back to the file from the panel; after a save, read the song again before revising it.'
      : ` The panel does not edit it: ${e.edit.reason}`;
    const text = `${e.rel}: "${m.title || '(untitled)'}", ${m.channels} channels, ${structured.patterns} patterns, ${m.orders.length} orders, ${len} `
      + `(${e.kind === 'song' ? 'compiled in memory' : m.format}). The user now has a player for it in the chat, if their client shows `
      + `app panels: they can play it, stop it, mute and solo channels and watch the patterns.${editing} You still have not heard anything: nobody `
      + 'listened through this server, so ask the person what they hear rather than describing it.';
    return { text, structured };
  },
};

const player_chunk = {
  name: 'player_chunk',
  title: 'Player data chunk',
  description: 'For the player panel only: one chunk of the compiled module (kind module), of the server\'s fallback render '
    + '(kind pcm: 22,050 Hz mono 16-bit little-endian PCM, with the channels in `mute` silent), of its row timeline (kind '
    + 'timeline: JSON) or of the song file as read (kind song: its bytes, for the editor), base64, from `offset`. '
    + 'Repeat with the next offset until `done`.',
  inputSchema: input({
    path: str('The path open_player was given.'),
    kind: { type: 'string', enum: ['module', 'pcm', 'timeline', 'song'], description: 'Which data.' },
    offset: int('Byte offset.', { minimum: 0 }),
    etag: str('The etag open_player (or player_compile) returned: refused when the file changed since.'),
    mute: { type: 'array', items: { type: 'integer', minimum: 0, maximum: 63 }, maxItems: 64, description: 'For pcm and timeline: channels rendered silent (zero-based).' },
  }, ['path', 'kind', 'offset']),
  outputSchema: output({
    path: str('The file.'), etag: str('Its version.'), kind: str('Which data.'), offset: int('Byte offset of this chunk.'),
    length: int('Bytes in this chunk.'), total: int('Bytes in all.'), done: { type: 'boolean', description: 'True for the last chunk.' },
    encoding: { type: 'string', const: 'base64', description: 'Always base64.' }, data: str('The bytes, base64.'),
    format: { type: 'object', description: 'For pcm: rate, channels, bits, encoding, endian.' },
    mute: { type: 'array', items: { type: 'integer' }, description: 'For pcm and timeline: the channels rendered silent.' },
  }, ['path', 'etag', 'kind', 'offset', 'length', 'total', 'done', 'encoding', 'data']),
  annotations: { title: 'Player data chunk', ...RO },
  _meta: link(['app']),
  async run(a, ctx) {
    const e = await entryFor(a, ctx);
    let buf, mute = null;
    if (a.kind === 'module') buf = e.module;
    else if (a.kind === 'song') {
      if (!e.text) throw new ToolError(`${e.rel}: ${e.kind === 'module' ? 'a module has no song text' : 'an edited version has no file text'}`);
      buf = e.text;
    } else {
      mute = muteSet(e, a.mute);
      const r = await pcmFor(e, mute, ctx);
      buf = a.kind === 'pcm' ? r.pcm : r.timeline;
    }
    if (a.offset > buf.length) throw new ToolError(`offset ${a.offset} is past the end (${buf.length} bytes)`);
    const end = Math.min(buf.length, a.offset + CHUNK_BYTES);
    const structured = { path: e.rel, etag: e.etag, kind: a.kind, offset: a.offset, length: end - a.offset, total: buf.length, done: end === buf.length,
      encoding: 'base64', data: buf.subarray(a.offset, end).toString('base64'), ...(a.kind === 'pcm' ? { format: { ...PCM_FORMAT } } : {}), ...(mute ? { mute } : {}) };
    return { text: `${e.rel} ${a.kind}${mute?.length ? ` (channels ${mute.join(', ')} muted)` : ''}: bytes ${a.offset}-${end} of ${buf.length}`, structured };
  },
};

const player_pattern = {
  name: 'player_pattern',
  title: 'Player pattern grid',
  description: 'For the player panel only: one pattern\'s rows as formatted tracker cells (note, instrument, volume, effect), '
    + 'from row `from`; a long pattern comes in parts (`next` is the row to ask for next, null at the end).',
  inputSchema: input({
    path: str('The path open_player was given.'),
    pattern: int('The pattern index.', { minimum: 0, maximum: 65535 }),
    from: int('First row (default 0).', { minimum: 0 }),
    etag: str('The etag open_player (or player_compile) returned.'),
  }, ['path', 'pattern']),
  outputSchema: output({
    path: str('The file.'), etag: str('Its version.'), pattern: int('The pattern.'), rows: int('Rows in the pattern.'),
    from: int('First row returned.'), next: { type: ['integer', 'null'], description: 'The next row to ask for, or null.' },
    cells: { type: 'array', items: { type: 'array', items: { type: 'string' } }, description: 'Rows from `from`, a cell per channel.' },
  }, ['path', 'etag', 'pattern', 'rows', 'from', 'next', 'cells']),
  annotations: { title: 'Player pattern grid', ...RO },
  _meta: link(['app']),
  async run(a, ctx) {
    const e = await entryFor(a, ctx);
    const total = e.model.rows[a.pattern];
    if (total === undefined) throw new ToolError(`no pattern ${a.pattern} (the module has ${e.model.rows.length})`);
    const from = a.from ?? 0;
    if (from > total) throw new ToolError(`pattern ${a.pattern} has ${total} rows`);
    const page = await pageFor(e, a.pattern, from, ctx);
    const to = from + page.cells.length;
    const structured = { path: e.rel, etag: e.etag, pattern: a.pattern, rows: total, from, next: page.next, cells: page.cells };
    return { text: `${e.rel} pattern ${a.pattern}: rows ${from}-${to - 1} of ${total}`, structured };
  },
};

const SONG_ARG = { type: ['object', 'string'], description: 'The song, as a JSON object (or JSON text).' };
const invalid = (what, errors) => new ToolError(`not ${what}: the song is invalid (${errors.length} error(s))\n${errors.slice(0, 20).map((e) => `  ${e}`).join('\n')}`
  + (errors.length > 20 ? `\n  … and ${errors.length - 20} more` : ''));

const player_compile = {
  name: 'player_compile',
  title: 'Compile an edited song for the player',
  description: 'For the player panel only: compile the song the panel is editing, in memory, so the panel can play the edits '
    + 'before they are saved. `path` is the song file the panel opened. Validated as validate_song validates; writes nothing. '
    + 'Returns the song\'s structure and an etag for player_chunk and player_pattern.',
  inputSchema: input({ path: str('The song file the panel opened.'), song: SONG_ARG }, ['path', 'song']),
  outputSchema: output(MODEL_SCHEMA, ['path', 'kind', 'etag', 'title', 'channels', 'patterns', 'orders']),
  annotations: { title: 'Compile an edited song for the player', ...RO },
  _meta: link(['app']),
  async run(a, ctx) {
    const f = vetInput(ctx.root, a.path, { kinds: ['song'] });
    const song = inlineSong(a.song, ctx.limits);
    const errors = validateSong(song, { sid: song.sid !== undefined });
    if (errors.length) throw invalid('compiled', errors);
    const inputs = songSampleInputs(ctx.root, song);
    const text = JSON.stringify(song);
    const h = crypto.createHash('sha256').update(`${f.rel}\0${text}\0`);
    for (const abs of inputs) { const st = fs.statSync(abs); h.update(`${abs}\0${st.size}\0${st.mtimeMs}\0`); }
    const etag = `draft-${h.digest('hex').slice(0, 16)}`;
    let e = ctx.appCache.get(etag);
    if (!e) {
      const c = await compileEntry(ctx, { label: f.rel, input: (stage) => {
        const file = path.join(stage, 'song.json');
        fs.writeFileSync(file, text, { flag: 'wx' });
        return file;
      } });
      e = { etag, rel: f.rel, kind: 'song', draft: true, ...c, pages: new Map(), renders: new Map(), text: null, edit: null };
    }
    remember(ctx, e);
    return { text: `${f.rel} (edited, not saved): compiled in memory as ${etag}`, structured: modelOf(e, ctx) };
  },
};

/** Saves run one at a time: each checks and writes after the last one finished (as the preview server's). */
let saving = Promise.resolve();
const serialized = (fn) => { const p = saving.then(fn); saving = p.catch(() => {}); return p; };

const player_save = {
  name: 'player_save',
  title: 'Save the song edited in the player',
  description: 'For the player panel only (its Save button): write the edited song back to the song file it was loaded from. '
    + 'The song is validated as save_song validates it; a song with a generator beside it is refused; the file is replaced '
    + 'only while its content still has `hash`, the SHA-256 the panel loaded (otherwise nothing is written and the result '
    + 'says the file changed on disk). Written as save_song writes, through a temporary file renamed over it. Returns the new hash.',
  inputSchema: input({
    path: str('The song file the panel opened (relative to the workspace).'),
    song: SONG_ARG,
    hash: str('The SHA-256 (hex) of the file\'s content when the panel loaded it, or as the last save returned it.', { pattern: '^[0-9a-f]{64}$' }),
  }, ['path', 'song', 'hash']),
  outputSchema: output({
    path: str('The file.'),
    saved: bool('True when the song was written.'),
    bytes: int('Bytes written.'),
    hash: { type: ['string', 'null'], description: 'Saved: the new content hash. Not saved because of a conflict: the hash on disk now (null when the file is gone).' },
    conflict: { type: 'string', enum: ['changed', 'gone'], description: 'Not saved: the file changed on disk since it was loaded, or is no longer there.' },
  }, ['path', 'saved', 'hash']),
  annotations: { title: 'Save the song edited in the player', readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
  _meta: link(['app']),
  async run(a, ctx) {
    requireSongPath(a.path);
    const song = inlineSong(a.song, ctx.limits);
    const out = resolvePath(ctx.root, a.path, { kind: 'output' });
    const errors = validateSong(song, { sid: song.sid !== undefined });
    if (errors.length) throw invalid('saved', errors);
    clash(songSampleInputs(ctx.root, song), [out.abs]);
    refuseGenerated(ctx, out, 'saved');
    const text = JSON.stringify(song, null, 1);
    return serialized(() => {
      const conflict = (kind, now) => ({
        isError: true,
        text: kind === 'gone' ? `not saved: ${out.rel} is no longer on disk` : `not saved: ${out.rel} changed on disk since the panel loaded it`,
        structured: { path: out.rel, saved: false, hash: now, conflict: kind },
      });
      let version, current;
      try { version = fileVersion(out.abs); current = fs.readFileSync(out.abs); } catch { return conflict('gone', null); }
      let again = null;
      try { again = fileVersion(out.abs); } catch { /* gone meanwhile */ }
      if (again !== version) return conflict(again === null ? 'gone' : 'changed', again === null ? null : contentHash(fs.readFileSync(out.abs)));
      const now = contentHash(current);
      if (now !== a.hash) return conflict('changed', now);
      ctx.clock.check();
      let file;
      try { file = writeChecked(ctx.root, out.rel, text, { expect: version }); } catch (e) {
        if (e instanceof WriteConflict) return conflict('changed', null);
        throw e;
      }
      const hash = contentHash(Buffer.from(text));
      return { text: `saved ${file.path} (${file.bytes} bytes)`, structured: { path: file.path, saved: true, bytes: file.bytes, hash } };
    });
  },
};

/** The tools a client that negotiated the extension gets besides the ordinary ones. */
export const APP_TOOLS = [open_player, player_chunk, player_pattern, player_compile, player_save];
/** Whether a tool is for the view only (its visibility lacks "model"). */
export const appOnly = (tool) => Array.isArray(tool._meta?.ui?.visibility) && !tool._meta.ui.visibility.includes('model');
