/**
 * MCP Apps for the cozy-tracker server: the in-chat player prototype (docs/mcp-app.md).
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
 *   gets a short summary. Its result is small: the view fetches the rest itself.
 * - player_chunk, player_pattern (app only): what the view needs that would not fit in one result
 *   (the server's one size rule, boundResult: 48 KiB a result). The compiled module (for the
 *   view's own libopenmpt), a server render (22,050 Hz mono 16-bit PCM, for a view whose sandbox
 *   blocks WebAssembly or the AudioWorklet) and its row timeline come in base64 chunks of 32 KiB;
 *   pattern grids come a pattern (or part of one) at a time. Why tools and not resources/read:
 *   "Visibility" lets a tool be app-only (`["app"]`: hidden from the model), a chunk keeps every
 *   message bounded whatever the song's size, and the host proxies `tools/call` for the view by
 *   the spec ("Standard MCP Messages": the View may send `tools/call`), whereas a resource is read
 *   whole, with no paging inside one resource and no size limit documented for what a host relays.
 */
import crypto from 'node:crypto';
import zlib from 'node:zlib';
import fs from 'node:fs';
import path from 'node:path';
import { PACKAGE_ROOT, ToolError, vetInput, runTool, staging, childJson } from './mcp-workspace.js';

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
const CACHE_ENTRIES = 2;
const PAGES_KEPT = 16;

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

let htmlCache = null;
/**
 * The player view: player/mcp-app/view.template.html with its CSS, its scripts and the worklet
 * bundle put inline. Nothing in it is fetched: the spec's default CSP for a resource without
 * `_meta.ui.csp` is `default-src 'none'; script-src 'self' 'unsafe-inline'; style-src 'self'
 * 'unsafe-inline'; img-src 'self' data:; media-src 'self' data:; connect-src 'none';`
 * ("Security Implications", 4), so every byte the view needs is inline or comes through the host.
 */
export function playerHtml() {
  if (htmlCache) return htmlCache;
  const bridge = read('player/mcp-app/bridge.js').replace(/^export /gm, '');
  const view = read('player/mcp-app/view.js').replace(/^import [^\n]*\n/gm, '');
  const licences = ['player/vendor/chiptune3/LICENSE', 'player/vendor/chiptune3/OPENMPT-LICENSE.txt']
    .map((rel) => `<h3>${rel}</h3><pre>${escapeHtml(read(rel))}</pre>`).join('\n');
  const parts = {
    '/*@CSS@*/': read('player/mcp-app/view.css'),
    '/*@SCRIPT@*/': `${bridge}\n${view}`,
    // gzip, then base64: 0.7 MB instead of 1.5 MB of JavaScript (whose embedded binary would triple as JSON);
    // the view inflates it with DecompressionStream. mtime 0 in the header keeps the document the same on every build.
    '@WORKLET_GZ_BASE64@': zlib.gzipSync(Buffer.from(workletBundle(), 'utf8'), { level: 9 }).toString('base64'),
    '@LICENCES@': licences,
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
  description: 'The in-chat player panel (an MCP App) that open_player shows: play, stop, volume, the order list and the pattern grid.',
  read: playerHtml, _meta: PLAYER_UI_META,
});

// ---- the tools ---------------------------------------------------------------------------------

const str = (description, extra = {}) => ({ type: 'string', description, ...extra });
const int = (description, extra = {}) => ({ type: 'integer', description, ...extra });
const num = (description) => ({ type: 'number', description });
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

/** The cache entry for a file: compiled once by the worker, kept for the session (the newest two). */
async function entryFor(a, ctx) {
  const f = vetInput(ctx.root, a.path, { kinds: ['song', 'module'] });
  const etag = etagOf(f.inputs);
  if (a.etag !== undefined && a.etag !== etag)
    throw new ToolError(`${f.rel} changed since the player opened it (etag ${a.etag}, now ${etag}); open it again with open_player`);
  const cache = ctx.appCache;
  let e = cache.get(etag);
  if (!e) {
    e = await staged(async (stage) => {
      const job = { op: 'player', input: f.abs, label: f.rel, stage, deadlineMs: workerDeadline(ctx) };
      const res = childJson('mcp-worker.js', await run(ctx, 'mcp-worker.js', [JSON.stringify(job)]));
      if (res.error) throw new ToolError(res.error);
      return { etag, rel: f.rel, kind: f.kind, model: res.model, module: fs.readFileSync(res.module), pages: new Map(), pcm: null, timeline: null };
    });
    cache.set(etag, e);
    while (cache.size > CACHE_ENTRIES) cache.delete(cache.keys().next().value);
  }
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

/** The server render for the fallback path, made on first request. */
async function pcmFor(e, ctx) {
  if (e.pcm) return;
  await staged(async (stage) => {
    const file = path.join(stage, 'module.bin');
    fs.writeFileSync(file, e.module, { flag: 'wx' });
    const seconds = Math.min(PCM_MAX_SECONDS, ctx.limits.maxRenderSeconds);
    const job = { op: 'player-pcm', input: file, label: e.rel, stage, rate: PCM_FORMAT.rate, maxSeconds: seconds, deadlineMs: workerDeadline(ctx) };
    const res = childJson('mcp-worker.js', await run(ctx, 'mcp-worker.js', [JSON.stringify(job)]));
    if (res.error) throw new ToolError(res.error);
    e.pcm = fs.readFileSync(res.pcm);
    e.timeline = Buffer.from(JSON.stringify({ rate: PCM_FORMAT.rate, frames: res.frames, truncated: res.truncated, timedOut: res.timedOut,
      maxSeconds: seconds, rows: JSON.parse(fs.readFileSync(res.timeline, 'utf8')) }));
  });
}

const open_player = {
  name: 'open_player',
  title: 'Open the player',
  description: 'Show the user an interactive player for a song or a module inside the chat (a panel the client displays): play, '
    + 'stop, volume, the order list and the current pattern\'s grid, which follows playback. Give a song JSON (compiled in '
    + 'memory, as render_song does) or a module (.it, .mod, .xm, .s3m ...) in the workspace. Use it when the user wants to '
    + 'hear or see a song, typically after build_song. The player is for the person: you cannot hear it, so never say how '
    + 'it sounds. Returns a short summary for you (title, channels, patterns, orders, length) and the data the panel needs. '
    + 'Writes nothing.',
  inputSchema: input({ path: str('Path of a song JSON file or a module, relative to the workspace.') }, ['path']),
  outputSchema: output({
    path: str('What the player opened.'),
    kind: { type: 'string', enum: ['song', 'module'], description: 'song (compiled in memory) or module.' },
    etag: str('Which version of the file the player data belongs to.'),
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
    view: str('The ui:// resource of the panel.'),
    listened: { type: 'boolean', const: false, description: 'Always false: nobody listened through this server.' },
    note: str('What the player is, and that nothing was listened to.'),
  }, ['path', 'kind', 'etag', 'title', 'channels', 'patterns', 'orders', 'listened', 'note']),
  annotations: { title: 'Open the player', ...RO },
  _meta: link(['model', 'app']),
  async run(a, ctx) {
    const e = await entryFor(a, ctx);
    const m = e.model;
    const structured = {
      path: e.rel, kind: e.kind, etag: e.etag, title: m.title, format: m.format, seconds: m.seconds, channels: m.channels,
      channelNames: m.channelNames, patterns: m.rows.length, rows: m.rows, orders: m.orders, moduleBytes: e.module.length,
      chunkBytes: CHUNK_BYTES, pcm: { ...PCM_FORMAT, maxSeconds: Math.min(PCM_MAX_SECONDS, ctx.limits.maxRenderSeconds) },
      view: PLAYER_URI, listened: false, note: PLAYER_NOTE,
    };
    const len = Number.isFinite(m.seconds) ? `about ${Math.round(m.seconds)} s` : 'length unknown';
    const text = `${e.rel}: "${m.title || '(untitled)'}", ${m.channels} channels, ${structured.patterns} patterns, ${m.orders.length} orders, ${len} `
      + `(${e.kind === 'song' ? 'compiled in memory' : m.format}). The user now has a player for it in the chat, if their client shows `
      + `app panels: they can play it, stop it, set the volume and watch the patterns. You still have not heard anything: nobody `
      + 'listened through this server, so ask the person what they hear rather than describing it.';
    return { text, structured };
  },
};

const player_chunk = {
  name: 'player_chunk',
  title: 'Player data chunk',
  description: 'For the player panel only: one chunk of the compiled module (kind module), of the server\'s fallback render '
    + '(kind pcm: 22,050 Hz mono 16-bit little-endian PCM) or of its row timeline (kind timeline: JSON), base64, from `offset`. '
    + 'Repeat with the next offset until `done`.',
  inputSchema: input({
    path: str('The path open_player was given.'),
    kind: { type: 'string', enum: ['module', 'pcm', 'timeline'], description: 'Which data.' },
    offset: int('Byte offset.', { minimum: 0 }),
    etag: str('The etag open_player returned: refused when the file changed since.'),
  }, ['path', 'kind', 'offset']),
  outputSchema: output({
    path: str('The file.'), etag: str('Its version.'), kind: str('Which data.'), offset: int('Byte offset of this chunk.'),
    length: int('Bytes in this chunk.'), total: int('Bytes in all.'), done: { type: 'boolean', description: 'True for the last chunk.' },
    encoding: { type: 'string', const: 'base64', description: 'Always base64.' }, data: str('The bytes, base64.'),
    format: { type: 'object', description: 'For pcm: rate, channels, bits, encoding, endian.' },
  }, ['path', 'etag', 'kind', 'offset', 'length', 'total', 'done', 'encoding', 'data']),
  annotations: { title: 'Player data chunk', ...RO },
  _meta: link(['app']),
  async run(a, ctx) {
    const e = await entryFor(a, ctx);
    if (a.kind !== 'module') await pcmFor(e, ctx);
    const buf = a.kind === 'module' ? e.module : a.kind === 'pcm' ? e.pcm : e.timeline;
    if (a.offset > buf.length) throw new ToolError(`offset ${a.offset} is past the end (${buf.length} bytes)`);
    const end = Math.min(buf.length, a.offset + CHUNK_BYTES);
    const structured = { path: e.rel, etag: e.etag, kind: a.kind, offset: a.offset, length: end - a.offset, total: buf.length, done: end === buf.length,
      encoding: 'base64', data: buf.subarray(a.offset, end).toString('base64'), ...(a.kind === 'pcm' ? { format: { ...PCM_FORMAT } } : {}) };
    return { text: `${e.rel} ${a.kind}: bytes ${a.offset}-${end} of ${buf.length}`, structured };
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
    etag: str('The etag open_player returned.'),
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

/** The tools a client that negotiated the extension gets besides the ordinary ones. */
export const APP_TOOLS = [open_player, player_chunk, player_pattern];
/** Whether a tool is for the view only (its visibility lacks "model"). */
export const appOnly = (tool) => Array.isArray(tool._meta?.ui?.visibility) && !tool._meta.ui.visibility.includes('model');
