// MCP Apps (tools/mcp-app.js, player/mcp-app/, tools/mcp-app-host.js): the player and editor panel.
//
// Covers the negotiation in both protocol eras and the unchanged server without it; the ui://
// resource (listed, readable, self-contained, its worklet bundle evaluated headlessly and playing
// frames); open_player on a song and a module, its refusals and its size bound; the chunks and
// their reassembly; the pattern parts; the view's protocol code (bridge.js) driven with fake
// postMessage traffic; the editor (editor.js on the tracker's own files) and Save with its
// model-context update; player_compile and player_save; the fallback render with channels muted;
// and the local test host's endpoints. No browser: nobody listens here.
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { validate } from './json-schema-lite.js';
import { createSession, handleMessage, MODERN_VERSION } from '../tools/mcp-core.js';
import { TOOLS } from '../tools/mcp-tools.js';
import { APP_TOOLS, UI_EXTENSION, UI_MIME, PLAYER_URI, CHUNK_BYTES, PCM_FORMAT, playerHtml, workletBundle, uiSupported, viewLibrary, SHARED_VIEW_FILES, PANEL_FILES, EMBEDDED_FONTS, contentHash, MODULE_READ_ONLY } from '../tools/mcp-app.js';
import { resolveTheme, createThemeStore, channelColor, channelCss, contrast, hsl, hue, GRID_BACKGROUNDS, THEME_KEY } from '../player/mcp-app/theme.js';
import { openSite, SITE_URL, SITE_LABEL } from '../player/mcp-app/site.js';
import { createEditor, saveAndTell, savedContext } from '../player/mcp-app/editor.js';
import { TrackerDoc } from '../player/tracker-doc.js';
import { LIMITS } from '../tools/mcp-workspace.js';
import * as bridgeModule from '../player/mcp-app/bridge.js';
const { createBridge, structuredOf, fetchChunks, positionAt, frameOfOrder, UI_PROTOCOL_VERSION } = bridgeModule;
import { compileSong } from '../tools/listen-core.js';

const ROOT = fileURLToPath(new URL('../', import.meta.url));
const UI_CAPS = { extensions: { [UI_EXTENSION]: { mimeTypes: [UI_MIME] } } };
const LEGACY_INIT = (capabilities) => ({ protocolVersion: '2025-11-25', capabilities, clientInfo: { name: 'test', version: '0' } });
const modernMeta = (caps) => ({ 'io.modelcontextprotocol/protocolVersion': MODERN_VERSION, 'io.modelcontextprotocol/clientCapabilities': caps });
const APP_NAMES = ['open_player', 'player_chunk', 'player_pattern', 'player_compile', 'player_save'];

let tmp, ws, nextId = 1;

/** A session in the workspace, initialized (legacy) with `caps`, or modern when `modern`. */
async function client(caps, { modern = false, limits = {} } = {}) {
  const session = createSession({ root: ws, limits });
  const rq = async (method, params = {}) => {
    const m = await handleMessage({ jsonrpc: '2.0', id: nextId++, method, params: modern ? { ...params, _meta: modernMeta(caps) } : params }, session);
    return m;
  };
  if (!modern) {
    const init = await rq('initialize', LEGACY_INIT(caps));
    assert.ok(init.result, JSON.stringify(init.error));
    return { session, rq, init: init.result };
  }
  return { session, rq };
}
const call = async (c, name, args) => {
  const r = await c.rq('tools/call', { name, arguments: args });
  assert.ok(r.result, `${name}: ${JSON.stringify(r.error)}`);
  return r.result;
};
const ok = (r) => { assert.ok(!r.isError, r.content?.[0]?.text); return r.structuredContent; };

before(() => {
  tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cozy-mcp-app-')));
  ws = path.join(tmp, 'ws');
  fs.mkdirSync(path.join(ws, 'songs'), { recursive: true });
  fs.mkdirSync(path.join(ws, 'build'));
  fs.mkdirSync(path.join(tmp, 'outside'));
  fs.copyFileSync(path.join(ROOT, 'songs/lantern_walk.json'), path.join(ws, 'songs/lantern.json'));
  fs.copyFileSync(path.join(ROOT, 'tests/fixtures/sid_hedgerow_reel.json'), path.join(ws, 'songs/sid.json'));
  fs.copyFileSync(path.join(ROOT, 'songs/lantern_walk.json'), path.join(tmp, 'outside/secret.json'));
  fs.symlinkSync(path.join(tmp, 'outside'), path.join(ws, 'link'));
  fs.writeFileSync(path.join(ws, 'notes.txt'), 'not a song');
  execFileSync(process.execPath, [path.join(ROOT, 'tools/json2it.js'), path.join(ws, 'songs/lantern.json'), path.join(ws, 'build/lantern.it')], { stdio: 'pipe' });
  // A wide, long pattern: its grid comes in parts.
  const channels = Array.from({ length: 40 }, (_, c) => Object.fromEntries(Array.from({ length: 200 }, (_, r) => [r, { note: 'C-5', instrument: 0, vol: 'v20', fx: 'J37' }])));
  fs.writeFileSync(path.join(ws, 'songs/wide.json'), JSON.stringify({ title: 'wide', bpm: 125, ticks: 6, samples: [{ name: 'sq', synth: { wave: 'square', volume: 10 } }],
    patterns: [{ rows: 200, channels }], order: [0] }));
});
after(() => { if (tmp) fs.rmSync(tmp, { recursive: true, force: true }); });

// ---- negotiation ------------------------------------------------------------------------------

describe('negotiation', () => {
  test('uiSupported: the extension with the HTML profile, nothing else', () => {
    assert.equal(uiSupported(UI_CAPS), true);
    assert.equal(uiSupported({}), false);
    assert.equal(uiSupported(undefined), false);
    assert.equal(uiSupported({ extensions: { [UI_EXTENSION]: {} } }), false, 'mimeTypes is required');
    assert.equal(uiSupported({ extensions: { [UI_EXTENSION]: { mimeTypes: ['text/html'] } } }), false);
    assert.equal(uiSupported({ extensions: { 'io.example/other': { mimeTypes: [UI_MIME] } } }), false);
  });

  test('a legacy client without the extension sees exactly the server it saw before', async () => {
    const c = await client({});
    assert.deepEqual(Object.keys(c.init.capabilities).sort(), ['prompts', 'resources', 'tools']);
    const tools = (await c.rq('tools/list')).result.tools;
    assert.deepEqual(tools.map((t) => t.name), TOOLS.map((t) => t.name));
    assert.ok(tools.every((t) => t._meta === undefined));
    const resources = (await c.rq('resources/list')).result.resources;
    assert.ok(!resources.some((r) => r.uri.startsWith('ui://')));
    assert.equal((await c.rq('resources/read', { uri: PLAYER_URI })).error.code, -32002);
    for (const name of APP_NAMES) assert.equal((await c.rq('tools/call', { name, arguments: { path: 'songs/lantern.json' } })).error.code, -32602, name);
  });

  test('a legacy client with the extension gets it in capabilities, the tools linked to the resource, and the resource', async () => {
    const c = await client(UI_CAPS);
    assert.deepEqual(c.init.capabilities.extensions, { [UI_EXTENSION]: {} });
    const tools = (await c.rq('tools/list')).result.tools;
    assert.deepEqual(tools.map((t) => t.name), [...TOOLS.map((t) => t.name), ...APP_NAMES]);
    const byName = Object.fromEntries(tools.map((t) => [t.name, t]));
    for (const name of APP_NAMES) {
      assert.equal(byName[name]._meta.ui.resourceUri, PLAYER_URI, name);
      assert.equal(byName[name]._meta['ui/resourceUri'], PLAYER_URI, `${name}: the deprecated key too`);
      assert.equal(byName[name].annotations.readOnlyHint, name !== 'player_save', name);
    }
    assert.deepEqual(byName.open_player._meta.ui.visibility, ['model', 'app']);
    for (const name of APP_NAMES.slice(1)) assert.deepEqual(byName[name]._meta.ui.visibility, ['app'], `${name} is for the panel only`);
    assert.equal(byName.player_save.annotations.destructiveHint, true);
    assert.ok(TOOLS.every((t) => byName[t.name]._meta === undefined), 'the ordinary tools are unchanged');
    const res = (await c.rq('resources/list')).result.resources.find((r) => r.uri === PLAYER_URI);
    assert.equal(res.mimeType, UI_MIME);
    assert.equal(res.size, Buffer.byteLength(playerHtml()));
    assert.equal(res._meta.ui.prefersBorder, true);
    const read = (await c.rq('resources/read', { uri: PLAYER_URI })).result.contents[0];
    assert.equal(read.mimeType, UI_MIME);
    assert.deepEqual(read._meta, res._meta);
    assert.match(read.text, /^<!DOCTYPE html>/);
  });

  test('2026-07-28: per-request capabilities decide; results that depend on them are private', async () => {
    const plain = await client({}, { modern: true });
    const d0 = (await plain.rq('server/discover')).result;
    assert.equal(d0.capabilities.extensions, undefined);
    assert.equal(d0.cacheScope, 'public');
    const l0 = (await plain.rq('tools/list')).result;
    assert.equal(l0.cacheScope, 'public');
    assert.ok(!l0.tools.some((t) => APP_NAMES.includes(t.name)));
    assert.equal((await plain.rq('resources/read', { uri: PLAYER_URI })).error.code, -32602);

    const ui = await client(UI_CAPS, { modern: true });
    const d1 = (await ui.rq('server/discover')).result;
    assert.deepEqual(d1.capabilities.extensions, { [UI_EXTENSION]: {} });
    assert.equal(d1.cacheScope, 'private');
    const l1 = (await ui.rq('tools/list')).result;
    assert.equal(l1.cacheScope, 'private');
    assert.deepEqual(l1.tools.slice(-APP_NAMES.length).map((t) => t.name), APP_NAMES);
    const r1 = (await ui.rq('resources/read', { uri: PLAYER_URI })).result;
    assert.equal(r1.resultType, 'complete');
    assert.equal(r1.cacheScope, 'private');
    const guide = (await ui.rq('resources/read', { uri: 'cozy://guide/format' })).result;
    assert.equal(guide.cacheScope, 'public', 'a resource that does not depend on the capabilities stays public');
    const op = (await ui.rq('tools/call', { name: 'open_player', arguments: { path: 'songs/lantern.json' } })).result;
    assert.equal(op.resultType, 'complete');
    assert.ok(!op.isError, op.content[0].text);
  });
});

// ---- the resource -------------------------------------------------------------------------------

describe('the ui:// resource', () => {
  test('self-contained: nothing it names would be fetched, and its size', () => {
    const html = playerHtml();
    // One link, the project site, which the host opens on a click (site.js); nothing else names a URL to load.
    for (const m of html.matchAll(/\b(?:src|href|action|poster|srcset)\s*=\s*["']?([^"'\s>]+)/gi)) {
      if (m[1] === SITE_URL) continue;
      assert.doesNotMatch(m[1], /^(?:https?:)?\/\//i, `an external URL: ${m[0]}`);
    }
    assert.doesNotMatch(html, /<link\b/i, 'no <link>');
    assert.doesNotMatch(html, /@import\b/i);
    assert.doesNotMatch(html, /url\(\s*["']?(?:https?:)?\/\//i);
    assert.doesNotMatch(html, /<(?:iframe|object|embed|base)\b/i);
    // The view's own code names no http(s) URL but the site's, and that only in site.js; the licence texts (shown, not fetched) do.
    const own = ['player/mcp-app/bridge.js', 'player/mcp-app/view.js', 'player/mcp-app/view.css', 'player/mcp-app/view.template.html', ...PANEL_FILES]
      .map((f) => [f, fs.readFileSync(path.join(ROOT, f), 'utf8').replace(/\/\*\*[\s\S]*?\*\/|^\s*\/\/.*$|^ \* .*$/gm, '')]);
    for (const [f, text] of own) {
      const urls = text.match(/https?:\/\/[^\s'"`)]*/g) ?? [];
      assert.deepEqual(urls, f === 'player/mcp-app/site.js' ? [SITE_URL] : [], `${f} names ${urls.join(', ')}`);
    }
    // The specification sets no size limit for a UI resource; this keeps the prototype in check.
    assert.ok(Buffer.byteLength(html) < 1024 * 1024, `${Buffer.byteLength(html)} bytes`);
    assert.ok(html.includes('BSD') && html.includes('chiptune3'), 'the licences are in the page');
  });

  test('the built resource fetches nothing: every src and url() is data:, the one href is the site link', () => {
    const html = playerHtml();
    const srcs = [...html.matchAll(/\bsrc\s*=\s*"([^"]*)"/g)].map((m) => m[1]);
    assert.ok(srcs.length >= 1, 'the mark');
    for (const v of srcs) assert.match(v, /^data:image\/png;base64,/, `src ${v.slice(0, 40)}`);
    const urls = [...html.matchAll(/url\(\s*["']?([^"')]+)/g)].map((m) => m[1]);
    assert.equal(urls.length, EMBEDDED_FONTS.length, 'one url() per embedded font face, nothing else');
    for (const v of urls) assert.match(v, /^data:font\/woff2;base64,/);
    const hrefs = [...html.matchAll(/<(\w+)\b[^>]*\bhref\s*=\s*"([^"]*)"[^>]*>/g)];
    assert.deepEqual(hrefs.map((m) => [m[1], m[2]]), [['a', SITE_URL]], 'one anchor, to the site');
    assert.match(hrefs[0][0], /id="site"/);
    assert.match(hrefs[0][0], /target="_blank"/);
    assert.match(hrefs[0][0], /rel="noopener noreferrer"/);
    assert.ok(html.includes(`<span class="url">${SITE_LABEL}</span>`), 'the address is in the link text');
    assert.doesNotMatch(html, /\b(?:srcset|poster|action|formaction|ping|background)\s*=/i);
    // The view's own code opens no connection: no fetch, XHR, sockets, beacons or dynamic imports.
    for (const f of ['player/mcp-app/bridge.js', 'player/mcp-app/view.js', ...PANEL_FILES]) {
      const text = fs.readFileSync(path.join(ROOT, f), 'utf8');
      assert.doesNotMatch(text, /(?<![\w.])fetch\(|XMLHttpRequest|WebSocket|EventSource|sendBeacon|\bimport\(/, f);
    }
    // The fonts are the site's own files (the copies beside the panel are identical), whole, with their OFL texts in "About and licences".
    for (const f of EMBEDDED_FONTS) {
      for (const rel of [f.file, f.licence]) assert.deepEqual(fs.readFileSync(path.join(ROOT, rel)), fs.readFileSync(path.join(ROOT, 'assets/fonts', path.basename(rel))), `${rel} is the site's file`);
      assert.ok(html.includes(fs.readFileSync(path.join(ROOT, f.file)).toString('base64')), f.file);
      assert.ok(html.includes(fs.readFileSync(path.join(ROOT, f.licence), 'utf8').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')), f.licence);
    }
  });

  test('the inline script parses as a module, and the worklet bundle inflates to the bundle', () => {
    const html = playerHtml();
    const script = html.slice(html.indexOf('<script type="module">') + 22, html.lastIndexOf('</script>'));
    assert.doesNotMatch(script, /^\s*(?:import|export)\s/m, 'nothing left to import');
    const file = path.join(tmp, 'view-script.mjs');
    fs.writeFileSync(file, script);
    const r = spawnSync(process.execPath, ['--check', file], { encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    const b64 = html.match(/<script type="text\/plain" id="cozy-worklet">([A-Za-z0-9+/=]+)<\/script>/)[1];
    assert.equal(zlib.gunzipSync(Buffer.from(b64, 'base64')).toString('utf8'), workletBundle());
  });

  test('the worklet bundle runs headlessly: libopenmpt instantiates, a module plays, frames come out', async () => {
    const registered = {};
    class AudioWorkletProcessor {
      constructor() {
        const port = { posted: [], onmessage: null, postMessage(m) { port.posted.push(m); } };
        this.port = port;
      }
    }
    const context = vm.createContext({ AudioWorkletProcessor, registerProcessor: (name, cls) => { registered[name] = cls; }, sampleRate: 48000, console, WebAssembly });
    // An AudioWorklet module is a module (libopenmpt reads import.meta.url); vm runs scripts, so that is given as a string.
    vm.runInContext(workletBundle().replace(/import\.meta\.url/g, '"blob:test"'), context, { filename: 'cozy-worklet.js' });
    assert.deepEqual(Object.keys(registered).sort(), ['cozy-libopenmpt-processor', 'libopenmpt-processor']);
    const p = new registered['cozy-libopenmpt-processor']();
    const bytes = compileSong(JSON.parse(fs.readFileSync(path.join(ws, 'songs/lantern.json'), 'utf8'))).bytes;
    // Sent before libopenmpt is ready: queued, not lost.
    p.port.onmessage({ data: { cmd: 'config', val: { repeatCount: 0, stereoSeparation: 100, interpolationFilter: 0 } } });
    p.port.onmessage({ data: { cmd: 'play', val: bytes.slice().buffer } });
    for (let i = 0; i < 200 && !p.port.posted.some((m) => m.cmd === 'cozy-ready'); i++) await new Promise((r) => setTimeout(r, 25));
    const ready = p.port.posted.find((m) => m.cmd === 'cozy-ready');
    assert.ok(ready, JSON.stringify(p.port.posted).slice(0, 300));
    assert.match(String(ready.version), /^0\.8/);
    const meta = p.port.posted.find((m) => m.cmd === 'meta');
    assert.ok(meta && meta.meta.dur > 20, 'the queued play ran');
    let peak = 0;
    const L = new Float32Array(128), R = new Float32Array(128);
    for (let i = 0; i < 400; i++) { p.process([], [[L, R]], {}); for (const v of L) peak = Math.max(peak, Math.abs(v)); }
    const pos = p.port.posted.filter((m) => m.cmd === 'pos');
    assert.equal(pos.length, 400);
    assert.ok(pos.at(-1).pos > 1, `rendered ${pos.at(-1).pos} s`);
    assert.ok(peak > 0.001, `frames are not silent (peak ${peak}); nobody listened to them`);
  });
});

// ---- the tools ----------------------------------------------------------------------------------

describe('open_player, player_chunk, player_pattern', () => {
  let c, schemas;
  before(async () => {
    c = await client(UI_CAPS);
    schemas = Object.fromEntries((await c.rq('tools/list')).result.tools.map((t) => [t.name, t.outputSchema]));
  });
  const callFits = async (name, args) => {
    const r = await call(c, name, args);
    if (!r.isError) {
      assert.deepEqual(validate(schemas[name], r.structuredContent), [], `${name} fits its outputSchema`);
      assert.ok(Buffer.byteLength(JSON.stringify(r.structuredContent)) <= LIMITS.maxInlineResultBytes);
    }
    return r;
  };

  test('open_player on a song: the summary for the model, the data for the view', async () => {
    const r = await callFits('open_player', { path: 'songs/lantern.json' });
    const s = ok(r);
    assert.equal(r.content.length, 2, 'model-visible: text and the JSON text block, like every other tool');
    assert.equal(s.kind, 'song');
    assert.equal(s.title, 'Lantern Walk');
    assert.equal(s.channels, 4);
    assert.equal(s.channelNames.length, 4);
    assert.equal(s.rows.length, s.patterns);
    assert.ok(s.orders.length >= 1 && s.seconds > 20);
    assert.equal(s.listened, false);
    assert.equal(s.chunkBytes, CHUNK_BYTES);
    assert.deepEqual({ ...s.pcm, maxSeconds: undefined }, { ...PCM_FORMAT, maxSeconds: undefined });
    const text = r.content[0].text;
    for (const word of ['4 channels', 'patterns', 'orders', 'player', 'not heard anything', 'nobody listened']) assert.ok(text.includes(word), word);
  });

  test('open_player on a module', async () => {
    const s = ok(await callFits('open_player', { path: 'build/lantern.it' }));
    assert.equal(s.kind, 'module');
    assert.equal(s.format, 'it');
    assert.equal(s.moduleBytes, fs.statSync(path.join(ws, 'build/lantern.it')).size);
  });

  test('refusals: the workspace rules, the kinds, a SID song, a changed file', async () => {
    const refused = async (args, pattern) => {
      const r = await call(c, 'open_player', args);
      assert.equal(r.isError, true, JSON.stringify(args));
      assert.match(r.content[0].text, pattern);
    };
    await refused({ path: '/etc/passwd' }, /absolute/);
    await refused({ path: '../outside/secret.json' }, /leaves the workspace/);
    await refused({ path: 'link/secret.json' }, /symlink/);
    await refused({ path: 'notes.txt' }, /is not a song/);
    await refused({ path: 'songs/missing.json' }, /does not exist/);
    await refused({ path: 'songs/sid.json' }, /SID song/);
    await refused({}, /missing path/);
    const stale = await call(c, 'player_chunk', { path: 'songs/lantern.json', kind: 'module', offset: 0, etag: 'not-this-one' });
    assert.equal(stale.isError, true);
    assert.match(stale.content[0].text, /changed since the player opened it/);
    const past = await call(c, 'player_chunk', { path: 'build/lantern.it', kind: 'module', offset: 10_000_000 });
    assert.match(past.content[0].text, /past the end/);
    assert.equal((await call(c, 'player_chunk', { path: 'songs/lantern.json', kind: 'wav', offset: 0 })).isError, true);
    assert.equal((await call(c, 'player_pattern', { path: 'songs/lantern.json', pattern: 999 })).isError, true);
  });

  test('the module chunks reassemble to the compiled bytes; an app-only result has no second text block', async () => {
    const open = ok(await call(c, 'open_player', { path: 'songs/lantern.json' }));
    const calls = [];
    const via = async (name, args) => { const r = await callFits(name, args); calls.push(r); return r; };
    const got = await fetchChunks(via, (b) => new Uint8Array(Buffer.from(b, 'base64')), { path: 'songs/lantern.json', etag: open.etag, kind: 'module' });
    const expected = compileSong(JSON.parse(fs.readFileSync(path.join(ws, 'songs/lantern.json'), 'utf8'))).bytes;
    assert.deepEqual(Buffer.from(got.bytes), Buffer.from(expected));
    assert.ok(calls.every((r) => r.content.length === 1));
    const file = await fetchChunks(via, (b) => new Uint8Array(Buffer.from(b, 'base64')), { path: 'build/lantern.it', kind: 'module' });
    assert.deepEqual(Buffer.from(file.bytes), fs.readFileSync(path.join(ws, 'build/lantern.it')));
  });

  test('the server render: many bounded chunks, reassembled, with its timeline', async () => {
    const decode = (b) => new Uint8Array(Buffer.from(b, 'base64'));
    const sizes = [];
    const via = async (name, args) => { const r = await callFits(name, args); sizes.push(r.structuredContent.length); return r; };
    const tl = JSON.parse(Buffer.from((await fetchChunks(via, decode, { path: 'songs/lantern.json', kind: 'timeline' })).bytes).toString('utf8'));
    assert.equal(tl.rate, PCM_FORMAT.rate);
    assert.ok(tl.rows.length > 100 && tl.rows.every((r) => r.length === 4));
    sizes.length = 0;
    const pcm = await fetchChunks(via, decode, { path: 'songs/lantern.json', kind: 'pcm' });
    assert.equal(pcm.bytes.length, tl.frames * 2, 'mono 16-bit: two bytes a frame');
    assert.ok(pcm.chunks > 10, `${pcm.chunks} chunks`);
    assert.ok(sizes.slice(0, -1).every((n) => n === CHUNK_BYTES) && sizes.at(-1) <= CHUNK_BYTES);
    assert.deepEqual(pcm.format, PCM_FORMAT);
    // Not silence; nobody listened.
    const v = new DataView(pcm.bytes.buffer);
    let peak = 0;
    for (let i = 0; i < pcm.bytes.length; i += 2) peak = Math.max(peak, Math.abs(v.getInt16(i, true)));
    assert.ok(peak > 1000, `peak ${peak}`);
    // The timeline places order 0 at frame 0 and the last order later.
    assert.equal(frameOfOrder(tl.rows, 0), 0);
    assert.deepEqual(positionAt(tl.rows, 0), { order: 0, pattern: tl.rows[0][2], row: 0 });
  });

  test('player_pattern: cells per channel, a long pattern in parts', async () => {
    const s = ok(await callFits('player_pattern', { path: 'songs/lantern.json', pattern: 0 }));
    assert.equal(s.rows, 64);
    assert.equal(s.next, null);
    assert.equal(s.cells.length, 64);
    assert.ok(s.cells.every((row) => row.length === 4 && row.every((cell) => cell.length === 14)), JSON.stringify(s.cells[0]));
    const rows = [];
    let from = 0, parts = 0;
    while (from !== null) {
      const p = ok(await callFits('player_pattern', { path: 'songs/wide.json', pattern: 0, from }));
      assert.equal(p.from, from);
      rows.push(...p.cells);
      from = p.next;
      parts++;
    }
    assert.ok(parts > 1, `${parts} parts`);
    assert.equal(rows.length, 200);
    assert.ok(rows.every((r) => r.length === 40 && r[0] === 'C-5 01 v20 J37'), JSON.stringify(rows[0]?.slice(0, 2)));
  });

  // Review finding: the worker formatted every cell of every pattern before any paging, so a valid
  // 64-channel module of 124 patterns of 256 rows (about 34 MB of cells) overflowed the child's
  // output limit and open_player failed. The work is now bounded by one page.
  test('a large valid module opens, and its patterns page, within one page of work', async () => {
    const big = { title: 'big', bpm: 125, ticks: 6, samples: [{ name: 'sq', synth: { wave: 'square', volume: 10 } }],
      patterns: Array.from({ length: 124 }, (_, i) => ({ rows: 256, channels: Array.from({ length: 64 }, (_, c) => (c === 0 ? { 0: { note: 'C-5', instrument: 0 }, 255: { note: '^^' } } : c === 63 ? { 0: { note: '^^' } } : {})) })),
      order: Array.from({ length: 124 }, (_, i) => i) };
    if (!fs.existsSync(path.join(ws, 'build/big.it'))) {
      fs.writeFileSync(path.join(ws, 'songs/big.json'), JSON.stringify(big));
      execFileSync(process.execPath, [path.join(ROOT, 'tools/json2it.js'), path.join(ws, 'songs/big.json'), path.join(ws, 'build/big.it')], { stdio: 'pipe' });
    }
    const t0 = performance.now();
    const s = ok(await callFits('open_player', { path: 'build/big.it' }));
    assert.equal(s.channels, 64);
    assert.equal(s.patterns, 124);
    assert.ok(s.rows.every((n) => n === 256));
    let from = 0, rows = 0, parts = 0;
    while (from !== null) {
      const p = ok(await callFits('player_pattern', { path: 'build/big.it', pattern: 123, from, etag: s.etag }));
      assert.ok(p.cells.every((r) => r.length === 64));
      rows += p.cells.length; from = p.next; parts++;
    }
    assert.equal(rows, 256);
    assert.ok(parts > 1);
    assert.ok(performance.now() - t0 < 30_000, `${Math.round(performance.now() - t0)} ms`);
  });

  test('every result stays within the limits even when they are small', async () => {
    const small = await client(UI_CAPS, { limits: { maxInlineResultBytes: 2000, maxTextBytes: 2000 } });
    for (const [name, args] of [['open_player', { path: 'songs/wide.json' }], ['player_pattern', { path: 'songs/lantern.json', pattern: 0 }]]) {
      const r = await call(small, name, args);
      assert.ok(Buffer.byteLength(JSON.stringify(r.structuredContent)) <= 2000, name);
      assert.ok(Buffer.byteLength(r.content[0].text) <= 2000, name);
    }
  });
});

// ---- the view's protocol code -------------------------------------------------------------------

describe('the view protocol (bridge.js), with fake postMessage traffic', () => {
  const host = {}, stranger = {};
  const setup = (opts = {}) => {
    const out = [];
    const logs = [];
    const b = createBridge({ source: host, post: (m) => out.push(m), log: (t) => logs.push(t), ...opts });
    const from = (data, source = host) => b.handle({ source, data });
    return { b, out, logs, from };
  };

  test('the handshake: ui/initialize, then ui/notifications/initialized; host context merged', async () => {
    const { b, out, from } = setup({ appInfo: { name: 'x', version: '1' } });
    const done = b.connect();
    assert.equal(out[0].method, 'ui/initialize');
    assert.deepEqual(out[0].params, { appInfo: { name: 'x', version: '1' }, appCapabilities: {}, protocolVersion: UI_PROTOCOL_VERSION });
    assert.equal(from({ jsonrpc: '2.0', id: out[0].id, result: { protocolVersion: '2026-01-26', hostInfo: { name: 'h', version: '2' },
      hostCapabilities: { logging: {} }, hostContext: { theme: 'dark', styles: { variables: { '--a': '1', '--b': '2' } } } } }), 'response');
    const state = await done;
    assert.equal(state.initialized, true);
    assert.equal(out[1].method, 'ui/notifications/initialized');
    assert.equal(out[1].id, undefined);
    from({ jsonrpc: '2.0', method: 'ui/notifications/host-context-changed', params: { theme: 'light', styles: { variables: { '--b': '3' } } } });
    assert.deepEqual(state.hostContext, { theme: 'light', styles: { variables: { '--a': '1', '--b': '3' } } });
  });

  test('a notification before or after the handshake is kept; a wrong source or a non-JSON-RPC message is ignored', async () => {
    const { b, out, from } = setup();
    const seen = [];
    b.on('ui/notifications/tool-result', (r) => seen.push(r));
    assert.equal(from({ jsonrpc: '2.0', method: 'ui/notifications/tool-input', params: { arguments: { path: 'a.json' } } }), 'notification');
    assert.equal(from({ jsonrpc: '2.0', method: 'ui/notifications/tool-result', params: { structuredContent: { etag: 'e' } } }, stranger), 'ignored');
    assert.equal(from({ method: 'ui/notifications/tool-result' }), 'ignored');
    assert.equal(from('text'), 'ignored');
    assert.equal(from(null), 'ignored');
    assert.equal(b.handle(undefined), 'ignored');
    assert.equal(b.state.toolResult, null);
    assert.deepEqual(b.state.toolInput, { path: 'a.json' });
    assert.deepEqual(b.state.early, ['ui/notifications/tool-input']);
    const done = b.connect();
    from({ jsonrpc: '2.0', id: out[0].id, result: { protocolVersion: '2026-01-26' } });
    await done;
    from({ jsonrpc: '2.0', method: 'ui/notifications/tool-result', params: { structuredContent: { etag: 'e' } } });
    assert.deepEqual(seen, [{ structuredContent: { etag: 'e' } }]);
    assert.deepEqual(b.state.toolResult, { structuredContent: { etag: 'e' } });
    assert.equal(b.state.ignored, 5);
  });

  test('requests from the host: ping, teardown, an unknown method; unknown notifications never throw', () => {
    const { b, out, from } = setup();
    let tornDown = 0;
    b.on('ui/resource-teardown', () => { tornDown++; });
    b.on('ui/notifications/tool-input', () => { throw new Error('a listener that throws'); });
    from({ jsonrpc: '2.0', id: 7, method: 'ping' });
    assert.deepEqual(out.at(-1), { jsonrpc: '2.0', id: 7, result: {} });
    from({ jsonrpc: '2.0', id: 'td', method: 'ui/resource-teardown', params: { reason: 'closing' } });
    assert.deepEqual(out.at(-1), { jsonrpc: '2.0', id: 'td', result: {} });
    assert.equal(tornDown, 1);
    assert.equal(b.state.tornDown, true);
    from({ jsonrpc: '2.0', id: 9, method: 'ui/something-new', params: {} });
    assert.equal(out.at(-1).error.code, -32601);
    assert.equal(from({ jsonrpc: '2.0', method: 'ui/notifications/brand-new', params: 5 }), 'notification');
    assert.equal(from({ jsonrpc: '2.0', method: 'ui/notifications/tool-input', params: { arguments: {} } }), 'notification');
    assert.equal(b.state.seen['ui/notifications/brand-new'], 1);
    assert.equal(from({ jsonrpc: '2.0', id: 12345, result: {} }), 'ignored', 'a response to nothing');
  });

  test('requests to the host: results, errors, timeouts; the largest message; the size reported once per change', async () => {
    const { b, out, from } = setup();
    const p1 = b.callTool('player_chunk', { path: 'a', kind: 'module', offset: 0 });
    assert.deepEqual(out.at(-1).params, { name: 'player_chunk', arguments: { path: 'a', kind: 'module', offset: 0 } });
    from({ jsonrpc: '2.0', id: out.at(-1).id, result: { structuredContent: { data: 'x'.repeat(5000) } } });
    assert.equal((await p1).structuredContent.data.length, 5000);
    assert.ok(b.state.largest.bytes > 5000 && /tools\/call/.test(b.state.largest.method));
    const p2 = b.readResource('cozy://guide/format');
    from({ jsonrpc: '2.0', id: out.at(-1).id, error: { code: -32602, message: 'Resource not found' } });
    await assert.rejects(p2, (e) => e.code === -32602 && /not found/.test(e.message));
    await assert.rejects(b.request('ui/message', {}, { timeoutMs: 20 }), (e) => e.code === 'timeout');
    assert.equal(b.pendingCount(), 0);
    assert.equal(b.reportSize(300, 400.2), true);
    assert.equal(b.reportSize(300, 401), false, 'the same size, rounded up: not sent again');
    assert.deepEqual(out.at(-1), { jsonrpc: '2.0', method: 'ui/notifications/size-changed', params: { width: 300, height: 401 } });
    assert.equal(b.reportSize(300, 500), true);
  });

  test('a host that never answers the handshake: connect resolves with the error, nothing throws', async () => {
    const { b } = setup();
    const state = await b.connect({ timeoutMs: 20 });
    assert.equal(state.initialized, false);
    assert.match(state.initError, /no answer/);
  });

  test('structuredOf and the timeline helpers', () => {
    assert.deepEqual(structuredOf({ structuredContent: { a: 1 } }), { a: 1 });
    assert.deepEqual(structuredOf({ content: [{ type: 'text', text: 'hi' }, { type: 'text', text: '{"b":2}' }] }), { b: 2 });
    assert.equal(structuredOf({ content: [{ type: 'text', text: 'hi' }] }), null);
    assert.equal(structuredOf(null), null);
    const rows = [[0, 0, 3, 0], [100, 0, 3, 1], [200, 1, 5, 0], [300, 1, 5, 1]];
    assert.deepEqual(positionAt(rows, 150), { order: 0, pattern: 3, row: 1 });
    assert.deepEqual(positionAt(rows, 200), { order: 1, pattern: 5, row: 0 });
    assert.deepEqual(positionAt(rows, 9999), { order: 1, pattern: 5, row: 1 });
    assert.equal(positionAt([], 5), null);
    assert.equal(frameOfOrder(rows, 1), 200);
    assert.equal(frameOfOrder(rows, 7), null);
  });

  // Review finding: Stop did not cancel a start in progress; a pending timer or a chunk fetch that
  // finished after Stop started the fallback's audio. One play generation now gates every step.
  test('a play gate: a new run or a cancel makes every earlier run stale', () => {
    const gate = bridgeModule.createGate();
    const a = gate.begin();
    assert.equal(gate.live(a), true);
    gate.cancel();
    assert.equal(gate.live(a), false);
    assert.throws(() => gate.check(a), (e) => e instanceof bridgeModule.Cancelled);
    const b = gate.begin();
    const c = gate.begin();
    assert.equal(gate.live(b), false);
    assert.equal(gate.live(c), true);
    gate.check(c);
  });

  test('fetchChunks stops at the next step once its run is stale, even when a response arrives after Stop', async () => {
    const gate = bridgeModule.createGate();
    const run = gate.begin();
    const calls = [], progress = [];
    const chunk = (offset) => ({ structuredContent: { offset, length: 2, total: 6, done: offset === 4, data: Buffer.from('ab').toString('base64') } });
    const call = async (_, a) => {
      calls.push(a.offset);
      if (a.offset === 2) gate.cancel(); // Stop pressed while this chunk is in flight
      return chunk(a.offset);
    };
    await assert.rejects(fetchChunks(call, (b) => new Uint8Array(Buffer.from(b, 'base64')), { path: 'p', kind: 'pcm', alive: () => gate.live(run), onProgress: (d) => progress.push(d) }),
      (e) => e instanceof bridgeModule.Cancelled);
    assert.deepEqual(calls, [0, 2], 'no request after Stop');
    assert.deepEqual(progress, [2], 'the chunk that arrived after Stop is dropped');
  });

  test('waitForFrames: frames, a timeout, or a cancel (never read as a timeout, so Stop never falls back)', async () => {
    const gate = bridgeModule.createGate();
    let frames = 0;
    const r1 = gate.begin();
    setTimeout(() => { frames = 10; }, 30);
    assert.equal(await bridgeModule.waitForFrames(() => frames, 5, { timeoutMs: 1000, alive: () => gate.live(r1), stepMs: 5 }), 'ok');
    const r2 = gate.begin();
    assert.equal(await bridgeModule.waitForFrames(() => frames, 50, { timeoutMs: 40, alive: () => gate.live(r2), stepMs: 5 }), 'timeout');
    const r3 = gate.begin();
    setTimeout(() => gate.cancel(), 20);
    const t0 = performance.now();
    assert.equal(await bridgeModule.waitForFrames(() => frames, 50, { timeoutMs: 3000, alive: () => gate.live(r3), stepMs: 5 }), 'cancelled');
    assert.ok(performance.now() - t0 < 1000, 'a cancel ends the wait at once');
  });

  test('the view wires the gate: Stop cancels, every chunk fetch and the worklet wait carry the run', () => {
    const src = fs.readFileSync(path.join(ROOT, 'player/mcp-app/view.js'), 'utf8');
    const body = (name) => src.slice(src.indexOf(`function ${name}(`), src.indexOf('\n}\n', src.indexOf(`function ${name}(`)));
    assert.match(body('stopPlayback'), /gate\.cancel\(\)/);
    const fetches = src.match(/fetchChunks\([^;]*;/g) ?? [];
    assert.ok(fetches.length >= 3);
    for (const f of fetches) assert.match(f, /\balive\b/, f.slice(0, 120));
    assert.match(body('start'), /waitForFrames\(/);
    assert.match(body('start'), /=== 'timeout'/, 'only a timeout falls back');
    assert.doesNotMatch(src, /setTimeout\(\(\) => \{ clearInterval/, 'the old ungated timer is gone');
  });

  test('fetchChunks refuses a chunk that does not fit', async () => {
    const chunks = { 0: { offset: 0, length: 3, total: 6, done: false, data: Buffer.from('abc').toString('base64') },
      3: { offset: 3, length: 3, total: 6, done: true, data: Buffer.from('dXf').toString('base64') } };
    const decode = (b) => new Uint8Array(Buffer.from(b, 'base64'));
    const got = await fetchChunks(async (_, a) => ({ structuredContent: chunks[a.offset] }), decode, { path: 'p', kind: 'module' });
    assert.equal(Buffer.from(got.bytes).toString(), 'abcdXf');
    await assert.rejects(fetchChunks(async () => ({ structuredContent: { ...chunks[0], length: 4 } }), decode, { path: 'p', kind: 'module' }), /has 3 bytes, not 4/);
    await assert.rejects(fetchChunks(async () => ({ isError: true, content: [{ type: 'text', text: 'nope' }] }), decode, { path: 'p', kind: 'module' }), /nope/);
    const asked = [];
    await fetchChunks(async (_, a) => { asked.push(a); return { structuredContent: chunks[a.offset] }; }, decode, { path: 'p', kind: 'pcm', mute: [2, 0] });
    assert.deepEqual(asked.map((a) => a.mute), [[2, 0], [2, 0]], 'the muted channels go with every chunk request');
    asked.length = 0;
    await fetchChunks(async (_, a) => { asked.push(a); return { structuredContent: chunks[a.offset] }; }, decode, { path: 'p', kind: 'pcm', mute: [] });
    assert.ok(asked.every((a) => !('mute' in a)), 'none muted: no mute argument');
  });
});

// ---- the local test host ------------------------------------------------------------------------

describe('the test host (tools/mcp-app-host.js)', { timeout: 60_000 }, () => {
  // Review finding: the proxy decoded each chunk of a request body on its own, so a UTF-8 character
  // split across two chunks became replacement characters and was saved that way.
  test('a body whose UTF-8 characters are split across chunks reaches the server intact', async () => {
    const { startHost } = await import('../tools/mcp-app-host.js');
    fs.copyFileSync(path.join(ROOT, 'songs/demo.json'), path.join(ws, 'songs/utf8.json'));
    const h = await startHost({ file: 'songs/utf8.json', root: ws });
    try {
      const song = JSON.parse(fs.readFileSync(path.join(ws, 'songs/utf8.json'), 'utf8'));
      song.title = '夜の街 '.repeat(20);
      const body = Buffer.from(JSON.stringify({ method: 'tools/call', params: { name: 'player_save',
        arguments: { path: 'songs/utf8.json', song, hash: contentHash(fs.readFileSync(path.join(ws, 'songs/utf8.json'))) } } }));
      const cut = body.indexOf(Buffer.from('夜')) + 1; // inside the first 夜's three bytes
      const answer = await new Promise((resolve, reject) => {
        const req = http.request(new URL('/rpc', h.url), { method: 'POST', headers: { 'x-cozy-token': h.token, 'content-type': 'application/json' } }, (res) => {
          const parts = []; res.on('data', (d) => parts.push(d)); res.on('end', () => resolve(JSON.parse(Buffer.concat(parts).toString('utf8'))));
        });
        req.on('error', reject);
        req.write(body.subarray(0, cut));
        setTimeout(() => req.end(body.subarray(cut)), 100);
      });
      assert.equal(answer.result.structuredContent.saved, true, JSON.stringify(answer).slice(0, 300));
      const saved = JSON.parse(fs.readFileSync(path.join(ws, 'songs/utf8.json'), 'utf8'));
      assert.equal(saved.title, song.title);
      assert.ok(!saved.title.includes('\uFFFD'));
    } finally { await h.close(); }
  });

  for (const strict of [false, true]) {
    test(`serves the page and the view with the ${strict ? 'strict' : 'normal'} CSP, and guards its proxy`, async () => {
      const { startHost, CSP } = await import('../tools/mcp-app-host.js');
      const h = await startHost({ file: 'songs/lantern.json', root: ws, strict });
      try {
        assert.match(h.url, /^http:\/\/127\.0\.0\.1:\d+\/$/);
        const pageRes = await fetch(h.url);
        assert.equal(pageRes.status, 200);
        const pageText = await pageRes.text();
        assert.ok(pageText.includes(h.token) && pageText.includes('Lantern Walk'));
        const view = await fetch(`${h.sandboxUrl}?token=${h.token}`);
        assert.equal(view.headers.get('content-security-policy'), strict ? CSP.strict : CSP.normal);
        assert.equal(await view.text(), playerHtml());
        assert.equal((await fetch(h.sandboxUrl)).status, 404, 'the view needs the token');
        assert.notEqual(new URL(h.sandboxUrl).origin, new URL(h.url).origin, 'the view has its own origin');
        const rpc = (body, headers = {}) => fetch(new URL('/rpc', h.url), { method: 'POST', headers: { 'x-cozy-token': h.token, ...headers }, body: JSON.stringify(body) });
        assert.equal((await rpc({ method: 'tools/list' }, { 'x-cozy-token': 'wrong' })).status, 403);
        assert.equal((await rpc({ method: 'tools/list' }, { origin: 'http://example.com' })).status, 403);
        const chunk = await (await rpc({ method: 'tools/call', params: { name: 'player_chunk', arguments: { path: 'songs/lantern.json', kind: 'module', offset: 0 } } })).json();
        assert.equal(chunk.result.structuredContent.kind, 'module');
        const write = await (await rpc({ method: 'tools/call', params: { name: 'save_song', arguments: { path: 'songs/x.json', song: {} } } })).json();
        assert.match(write.error.message, /read-only tools and the panel's app-only tools only/);
        // The panel's own Save (app-only) is forwarded: a wrong hash is a conflict, and nothing is written.
        const before = fs.readFileSync(path.join(ws, 'songs/lantern.json'));
        const save = await (await rpc({ method: 'tools/call', params: { name: 'player_save', arguments: { path: 'songs/lantern.json', song: JSON.parse(before), hash: '0'.repeat(64) } } })).json();
        assert.equal(save.result.structuredContent.conflict, 'changed');
        assert.deepEqual(fs.readFileSync(path.join(ws, 'songs/lantern.json')), before);
        assert.ok(pageText.includes('ui/update-model-context') && pageText.includes("'fullscreen'"), 'the host takes model context and offers fullscreen');
        assert.equal((await (await rpc({ method: 'prompts/list' })).json()).error.code, -32601);
        assert.ok(pageText.includes('"noOpenLinks":false') && pageText.includes("case 'ui/open-link'"), 'the host lists the links it is asked to open');
      } finally { await h.close(); }
    });
  }

  test('--no-open-links: the host neither advertises nor takes ui/open-link, so the panel\'s fallbacks show', async () => {
    const { startHost } = await import('../tools/mcp-app-host.js');
    const h = await startHost({ file: 'songs/lantern.json', root: ws, noOpenLinks: true });
    try {
      const pageText = await (await fetch(h.url)).text();
      assert.ok(pageText.includes('"noOpenLinks":true'));
      assert.ok(pageText.includes("...(CONFIG.noOpenLinks ? {} : { openLinks: {} })"));
      assert.ok(pageText.includes("if (CONFIG.noOpenLinks) return fail(m.id, -32601, 'Method not found: ui/open-link')"));
    } finally { await h.close(); }
  });
});

// ---- editing: the tools ---------------------------------------------------------------------------

describe('editing: open_player, player_compile, player_save', () => {
  let c, schemas;
  const file = (rel) => path.join(ws, rel);
  before(async () => {
    fs.copyFileSync(path.join(ROOT, 'songs/demo.json'), file('songs/edit.json'));
    fs.copyFileSync(path.join(ROOT, 'songs/demo.json'), file('songs/gen.json'));
    fs.writeFileSync(file('songs/gen.gen.js'), '// a generator\n');
    c = await client(UI_CAPS);
    schemas = Object.fromEntries((await c.rq('tools/list')).result.tools.map((t) => [t.name, t.outputSchema]));
  });
  const fits = (name, r) => {
    assert.deepEqual(validate(schemas[name], r.structuredContent), [], `${name} fits its outputSchema`);
    assert.ok(Buffer.byteLength(JSON.stringify(r.structuredContent)) <= LIMITS.maxInlineResultBytes);
    return r;
  };
  const decode = (b) => new Uint8Array(Buffer.from(b, 'base64'));
  const via = async (name, args) => fits(name, await call(c, name, args));

  test('open_player says whether the panel edits the file, and the content hash of the bytes it read', async () => {
    const plain = ok(fits('open_player', await call(c, 'open_player', { path: 'songs/edit.json' })));
    assert.deepEqual(plain.edit, { editable: true, reason: null, hash: contentHash(fs.readFileSync(file('songs/edit.json'))), bytes: fs.statSync(file('songs/edit.json')).size });
    const gen = ok(await call(c, 'open_player', { path: 'songs/gen.json' }));
    assert.equal(gen.edit.editable, false);
    assert.equal(gen.edit.reason, "songs/gen.gen.js generates songs/gen.json. The generator is the song's source: edit the generator and run it.");
    const mod = ok(await call(c, 'open_player', { path: 'build/lantern.it' }));
    assert.deepEqual(mod.edit, { editable: false, reason: MODULE_READ_ONLY, hash: null, bytes: null });
    const text = (await call(c, 'open_player', { path: 'songs/edit.json' })).content[0].text;
    assert.match(text, /edit its cells and save/);
    assert.match(text, /read the song again before revising it/);
    // The song's own bytes, in chunks: what the hash is of.
    const got = await fetchChunks(via, decode, { path: 'songs/edit.json', etag: plain.etag, kind: 'song' });
    assert.deepEqual(Buffer.from(got.bytes), fs.readFileSync(file('songs/edit.json')));
    const none = await call(c, 'player_chunk', { path: 'build/lantern.it', kind: 'song', offset: 0 });
    assert.match(none.content[0].text, /a module has no song text/);
  });

  test('player_compile: an edited song compiles in memory to a draft the chunks and patterns serve; nothing is written', async () => {
    const before = fs.readFileSync(file('songs/edit.json'));
    const song = JSON.parse(before);
    song.patterns[0].channels[0]['1'] = { note: 'D-5', instrument: 0, vol: 'v40' };
    const s = ok(fits('player_compile', await call(c, 'player_compile', { path: 'songs/edit.json', song })));
    assert.match(s.etag, /^draft-[0-9a-f]{16}$/);
    assert.equal(s.kind, 'song');
    const again = ok(await call(c, 'player_compile', { path: 'songs/edit.json', song }));
    assert.equal(again.etag, s.etag, 'the same song is the same draft');
    const mod = await fetchChunks(via, decode, { path: 'songs/edit.json', etag: s.etag, kind: 'module' });
    assert.deepEqual(Buffer.from(mod.bytes), Buffer.from(compileSong(song).bytes));
    const page = ok(await via('player_pattern', { path: 'songs/edit.json', pattern: 0, etag: s.etag }));
    assert.equal(page.cells[1][0], 'D-5 01 v40 ...');
    assert.deepEqual(fs.readFileSync(file('songs/edit.json')), before, 'nothing written');
    const bad = await call(c, 'player_compile', { path: 'songs/edit.json', song: { ...song, patterns: 'no' } });
    assert.equal(bad.isError, true);
    assert.match(bad.content[0].text, /not compiled: the song is invalid/);
    assert.equal((await call(c, 'player_compile', { path: 'build/lantern.it', song })).isError, true, 'only for a song file');
    const gone = await call(c, 'player_chunk', { path: 'songs/edit.json', kind: 'module', offset: 0, etag: 'draft-0000000000000000' });
    assert.match(gone.content[0].text, /no longer kept/);
  });

  test('player_save: validated, written whole through a temporary file, the new hash returned', async () => {
    const opened = ok(await call(c, 'open_player', { path: 'songs/edit.json' }));
    const song = JSON.parse(fs.readFileSync(file('songs/edit.json'), 'utf8'));
    song.patterns[0].channels[1]['3'] = { note: 'E-5', instrument: 1, vol: 'v30' };
    const r = fits('player_save', await call(c, 'player_save', { path: 'songs/edit.json', song, hash: opened.edit.hash }));
    const s = ok(r);
    const text = fs.readFileSync(file('songs/edit.json'), 'utf8');
    assert.equal(text, JSON.stringify(song, null, 1), 'written as save_song writes');
    assert.deepEqual(s, { path: 'songs/edit.json', saved: true, bytes: Buffer.byteLength(text), hash: contentHash(Buffer.from(text)) });
    assert.deepEqual(fs.readdirSync(file('songs')).filter((f) => f.endsWith('.tmp')), [], 'no temporary file left');
    // The next save goes on from the returned hash; the old one is now a conflict.
    song.title = 'second save';
    assert.equal(ok(await call(c, 'player_save', { path: 'songs/edit.json', song, hash: s.hash })).saved, true);
    const stale = await call(c, 'player_save', { path: 'songs/edit.json', song, hash: s.hash });
    assert.equal(stale.isError, true);
    assert.equal(stale.structuredContent.conflict, 'changed');
    // Invalid: refused before anything is checked or written.
    const before = fs.readFileSync(file('songs/edit.json'));
    const invalid = await call(c, 'player_save', { path: 'songs/edit.json', song: { ...song, order: 'x' }, hash: contentHash(before) });
    assert.match(invalid.content[0].text, /not saved: the song is invalid/);
    assert.deepEqual(fs.readFileSync(file('songs/edit.json')), before);
  });

  test('player_save refuses a file changed on disk since it was loaded, and never overwrites it', async () => {
    const opened = ok(await call(c, 'open_player', { path: 'songs/edit.json' }));
    const song = JSON.parse(fs.readFileSync(file('songs/edit.json'), 'utf8'));
    const theirs = { ...song, title: 'written by someone else' };
    fs.writeFileSync(file('songs/edit.json'), JSON.stringify(theirs));
    const r = fits('player_save', await call(c, 'player_save', { path: 'songs/edit.json', song: { ...song, title: 'mine' }, hash: opened.edit.hash }));
    assert.equal(r.isError, true);
    assert.deepEqual(r.structuredContent, { path: 'songs/edit.json', saved: false, hash: contentHash(Buffer.from(JSON.stringify(theirs))), conflict: 'changed' });
    assert.match(r.content[0].text, /changed on disk since the panel loaded it/);
    assert.equal(JSON.parse(fs.readFileSync(file('songs/edit.json'), 'utf8')).title, 'written by someone else');
    // Gone.
    fs.copyFileSync(file('songs/edit.json'), file('songs/edit2.json'));
    const h = contentHash(fs.readFileSync(file('songs/edit2.json')));
    fs.rmSync(file('songs/edit2.json'));
    const gone = await call(c, 'player_save', { path: 'songs/edit2.json', song, hash: h });
    assert.deepEqual(gone.structuredContent, { path: 'songs/edit2.json', saved: false, hash: null, conflict: 'gone' });
    assert.ok(!fs.existsSync(file('songs/edit2.json')), 'never created');
  });

  test('player_save refuses a generated song, and anything outside the workspace or not a song', async () => {
    const song = JSON.parse(fs.readFileSync(file('songs/gen.json'), 'utf8'));
    const hash = contentHash(fs.readFileSync(file('songs/gen.json')));
    const refused = async (args, pattern) => {
      const r = await call(c, 'player_save', { song, hash, ...args });
      assert.equal(r.isError, true, JSON.stringify(args));
      assert.match(r.content[0].text, pattern);
    };
    await refused({ path: 'songs/gen.json' }, /songs\/gen\.gen\.js generates songs\/gen\.json/);
    await refused({ path: '../outside/secret.json' }, /leaves the workspace/);
    await refused({ path: 'link/secret.json' }, /symlink/);
    await refused({ path: '/tmp/x.json' }, /absolute/);
    await refused({ path: 'notes.txt' }, /must end in \.json/);
    await refused({ path: 'songs/a.cozy.json' }, /reserved for adaptive manifests/);
    assert.equal(fs.readFileSync(path.join(tmp, 'outside/secret.json'), 'utf8'), fs.readFileSync(path.join(ROOT, 'songs/lantern_walk.json'), 'utf8'));
  });

  test('the server render with channels muted: what is muted is silent, the rest is not', async () => {
    const opened = ok(await call(c, 'open_player', { path: 'songs/edit.json' }));
    const peak = async (mute) => {
      const tl = JSON.parse(Buffer.from((await fetchChunks(via, decode, { path: 'songs/edit.json', etag: opened.etag, kind: 'timeline', mute })).bytes).toString('utf8'));
      assert.deepEqual(tl.mute, [...new Set(mute)].sort((a, b) => a - b));
      const pcm = await fetchChunks(via, decode, { path: 'songs/edit.json', etag: opened.etag, kind: 'pcm', mute });
      const v = new DataView(pcm.bytes.buffer);
      let p = 0;
      for (let i = 0; i < pcm.bytes.length; i += 2) p = Math.max(p, Math.abs(v.getInt16(i, true)));
      return p;
    };
    const all = Array.from({ length: opened.channels }, (_, ch) => ch);
    assert.equal(await peak(all), 0, 'every channel muted: silence');
    assert.ok(await peak([]) > 1000);
    assert.ok(await peak([4, 0, 0]) > 1000, 'some muted: not silence; nobody listened');
    const bad = await call(c, 'player_chunk', { path: 'songs/edit.json', etag: opened.etag, kind: 'pcm', offset: 0, mute: [opened.channels] });
    assert.match(bad.content[0].text, /no channel 5/);
  });
});

// ---- editing: the view's editor, headless ---------------------------------------------------------

describe('the view\'s editor (editor.js on the tracker\'s files), headless', () => {
  const song = () => JSON.parse(fs.readFileSync(path.join(ROOT, 'songs/demo.json'), 'utf8'));
  // The editor as the ui:// resource carries it: its inline script's library part, evaluated in a VM.
  const inline = () => {
    const ctx = vm.createContext({ structuredClone, console, setTimeout, clearTimeout, Date, TextEncoder });
    return vm.runInContext(`${viewLibrary()}\n;({ createEditor, saveAndTell, savedContext, TrackerDoc, mutedChannels, frameOfOrderRow, loopSpan })`, ctx);
  };

  test('the resource inlines the tracker\'s own files whole, and the view keeps no copy of their rules', () => {
    const html = playerHtml();
    assert.ok(html.includes(viewLibrary()));
    for (const rel of SHARED_VIEW_FILES) {
      const body = fs.readFileSync(path.join(ROOT, rel), 'utf8').replace(/^export /gm, '');
      assert.ok(html.includes(body), `${rel} is in the page as it is`);
    }
    for (const rel of ['player/mcp-app/view.js', 'player/mcp-app/editor.js']) {
      const src = fs.readFileSync(path.join(ROOT, rel), 'utf8');
      assert.doesNotMatch(src, /const (PIANO|VOL_RE|FX_RE|NOTE_NAMES)\b|class TrackerDoc/, `${rel} defines none of the shared rules`);
    }
    assert.ok(Buffer.byteLength(html) < 1024 * 1024, `the resource is ${Buffer.byteLength(html)} bytes`);
  });

  for (const [label, lib] of [['as a module', () => ({ createEditor, saveAndTell, savedContext })], ['as the resource inlines it', inline]]) {
    test(`keys edit cells with the tracker's rules, undo and redo (${label})`, () => {
      const { createEditor: make } = lib();
      const ed = make(song());
      const at = { pattern: 0, row: 1, ch: 0 };
      assert.equal(ed.key('z', at), null, 'edit mode off: keys do not edit');
      ed.state.editMode = true;
      ed.state.instrument = 2;
      assert.deepEqual({ ...ed.key('z', at) }, { advance: true, note: 'C-5' });
      assert.deepEqual({ ...ed.event(at) }, { note: 'C-5', instrument: 2, vol: 'v48' });
      assert.deepEqual({ ...ed.key(']', at) }, { octave: 6 });
      ed.key('x', at);
      assert.equal(ed.event(at).note, 'D-6');
      assert.deepEqual({ ...ed.key(';', at) }, { focus: 'vol' });
      assert.deepEqual({ ...ed.setField('vol', '20', at) }, {});
      assert.equal(ed.event(at).vol, 'v20');
      assert.match(ed.setField('fx', 'H4', at).error, /effect must be a letter and two hex digits/);
      ed.setField('fx', 'h44', at);
      assert.equal(ed.event(at).fx, 'H44');
      ed.key('a', at);
      assert.deepEqual({ ...ed.event(at) }, { note: '==' });
      ed.key('Delete', at);
      assert.equal(ed.event(at), undefined);
      assert.equal(ed.doc.dirty, true);
      while (ed.doc.canUndo) ed.doc.undo();
      assert.equal(ed.doc.dirty, false);
      assert.deepEqual(JSON.parse(JSON.stringify(ed.doc.json)), JSON.parse(JSON.stringify(new TrackerDoc(song()).json)));
      ed.doc.redo();
      assert.equal(ed.event(at).note, 'C-5');
      assert.match(ed.key('z', { pattern: 0, row: 999, ch: 0 }).error, /no cell/);
      assert.equal(ed.cursorMoved({ pattern: 0, row: 0, ch: 0 }, { pattern: 0, row: 0, ch: 2 }), 2, 'the instrument follows the channel (bass is instrument 3, index 2)');
      assert.deepEqual({ ...ed.structure((doc) => doc.setTempo({ bpm: 300 })) }.error && 'refused', 'refused');
    });

    test(`Save, then the model-context update; never before a save, never after a refused one (${label})`, async () => {
      const { createEditor: make, saveAndTell: saveTell } = lib();
      const ed = make(song());
      ed.state.editMode = true;
      ed.key('z', { pattern: 0, row: 1, ch: 0 });
      const log = [];
      let answer = { structuredContent: { path: 'songs/x.json', saved: true, bytes: 10, hash: 'b'.repeat(64) } };
      const call = async (name, args) => { log.push(['call', name, args.hash, args.song.patterns[0].channels[0]['1'].note]); return answer; };
      const request = async (method, params) => { log.push(['request', method, params.content[0].text, params.structuredContent.files.length]); return {}; };
      const saves = [];
      const first = await saveTell({ call, request }, { path: 'songs/x.json', editor: ed, hash: 'a'.repeat(64), saves, now: () => 'T1' });
      assert.equal(first.saved.ok, true);
      assert.equal(first.told.ok, true);
      assert.equal(ed.doc.dirty, false, 'marked saved at the version sent');
      assert.deepEqual(log.map((l) => l.slice(0, 2)), [['call', 'player_save'], ['request', 'ui/update-model-context']], 'the save first, then the context');
      assert.equal(log[0][2], 'a'.repeat(64));
      assert.match(log[1][2], /songs\/x\.json/);
      assert.match(log[1][2], /read the song again/);
      // A conflict: no context update.
      ed.key('x', { pattern: 0, row: 1, ch: 0 });
      answer = { isError: true, content: [{ type: 'text', text: 'not saved' }], structuredContent: { path: 'songs/x.json', saved: false, hash: 'c'.repeat(64), conflict: 'changed' } };
      log.length = 0;
      const second = await saveTell({ call, request }, { path: 'songs/x.json', editor: ed, hash: 'b'.repeat(64), saves });
      assert.deepEqual({ ...second.saved }, { ok: false, conflict: 'changed', current: 'c'.repeat(64) });
      assert.equal(second.told, null);
      assert.deepEqual(log.map((l) => l[0]), ['call'], 'no update-model-context after a refused save');
      assert.equal(ed.doc.dirty, true, 'still unsaved');
      // A host without the method: the save stands, the panel offers the button.
      answer = { structuredContent: { path: 'songs/x.json', saved: true, bytes: 10, hash: 'd'.repeat(64) } };
      const third = await saveTell({ call, request: async () => { throw Object.assign(new Error('Method not found'), { code: -32601 }); } }, { path: 'songs/x.json', editor: ed, hash: 'c'.repeat(64), saves });
      assert.equal(third.saved.ok, true);
      assert.equal(third.told.ok, false);
      assert.match(third.told.error, /-32601/);
      assert.match(third.told.message, /^I edited songs\/x\.json/);
      assert.equal(saves.length, 2, 'every save is in the context (each update replaces the last)');
    });
  }

  // Review finding: the panel adopted the instrument of every row the cursor reached, the
  // automatic advance after a note included, so a second note could take another instrument. The
  // browser tracker adopts a track's instrument only when the cursor moves to another track
  // (tests/tracker-keyboard.test.js); the panel now does the same.
  test('consecutive notes keep the chosen instrument; a move to another channel adopts its instrument', () => {
    const { createEditor: make } = inline();
    const s = song();
    s.patterns[0].channels[0] = { 2: { note: 'C-5', instrument: 0 } };
    s.patterns[0].channels[1] = { 0: { note: 'C-5', instrument: 0 } };
    const ed = make(s);
    ed.state.editMode = true;
    ed.state.instrument = 1;
    assert.equal(ed.key('z', { pattern: 0, row: 1, ch: 0 }).advance, true);
    ed.cursorMoved({ pattern: 0, row: 1, ch: 0 }, { pattern: 0, row: 2, ch: 0 }); // the advance, as the view reports it
    assert.equal(ed.state.instrument, 1);
    ed.key('x', { pattern: 0, row: 2, ch: 0 });
    assert.equal(ed.event({ pattern: 0, row: 2, ch: 0 }).instrument, 1, 'the second note keeps the chosen instrument');
    ed.cursorMoved({ pattern: 0, row: 3, ch: 0 }, { pattern: 0, row: 3, ch: 1 });
    assert.equal(ed.state.instrument, 0, 'another channel: its instrument');
    const src = fs.readFileSync(path.join(ROOT, 'player/mcp-app/view.js'), 'utf8');
    const move = src.slice(src.indexOf('function moveCursor('), src.indexOf('\n}\n', src.indexOf('function moveCursor(')));
    assert.match(move, /cursorMoved\(/);
    assert.doesNotMatch(src, /followChannel/, 'the view adopts an instrument only through cursorMoved');
  });

  // Review finding: the grid took its channels from the compiled module, and libopenmpt leaves out
  // an empty, unnamed last channel, so deleting its only note hid it. A song's channels come from
  // the song, as in the browser tracker; the compiled count is only for a module.
  test('a song\'s channels come from the song, not the compiled module, which drops an empty unnamed last one', async () => {
    const { createEditor: make } = inline();
    const s = song();
    delete s.channelnames;
    const ed = make(s);
    for (const [r, ev] of Object.entries(ed.doc.json.patterns[0].channels[4])) if (ev) ed.doc.setCell(0, Number(r), 4, null);
    for (const [r, ev] of Object.entries(ed.doc.json.patterns[1].channels[4])) if (ev) ed.doc.setCell(1, Number(r), 4, null);
    assert.equal(ed.channels(), 5, 'the song still has five channels');
    assert.equal(ed.channelName(4, ['a', 'b', 'c', 'd']), 'Ch 5');
    const c = await client(UI_CAPS);
    fs.writeFileSync(path.join(ws, 'songs/unnamed.json'), JSON.stringify(s));
    const compiled = ok(await call(c, 'player_compile', { path: 'songs/unnamed.json', song: ed.doc.snapshot() }));
    assert.equal(compiled.channels, 4, 'what libopenmpt reports for the compiled song');
    const src = fs.readFileSync(path.join(ROOT, 'player/mcp-app/view.js'), 'utf8');
    assert.match(src, /const channelCount = \(\) => player\.editor \? player\.editor\.channels\(\)/);
    assert.match(src, /renderMuted\(\)/, 'a render asks to mute only channels the compiled module has');
  });

  // Review finding: a jump while a muted render was on its way cancelled it and started the old
  // render, so a muted channel was heard with its mute on. Every start from the server render
  // first makes sure the render is the one for the current song version and mute set.
  test('a start never plays a server render made for another mute set or another version of the song', () => {
    const src = fs.readFileSync(path.join(ROOT, 'player/mcp-app/view.js'), 'utf8');
    const body = (name) => src.slice(src.indexOf(`function ${name}(`), src.indexOf('\n}\n', src.indexOf(`function ${name}(`)));
    const start = body('start');
    const pcm = start.slice(start.indexOf('if (isPcm(m))'));
    const guard = pcm.search(/if \(player\.pcm\?\.key !== pcmKey\(\)\) \{[^}]*stopSource\(\);[^}]*await ensurePcm\(run\);\s*gate\.check\(run\);/);
    assert.ok(guard >= 0, 'the server-render branch checks the render\'s tag first');
    assert.ok(guard < pcm.indexOf('createBuffer') && guard < pcm.indexOf('new Audio'), 'before any sound starts');
    assert.match(body('ensurePcm'), /const key = pcmKey\(\);/, 'renders are tagged with the same key');
    assert.match(src, /const pcmKey = \(\) => `\$\{player\.etag\}\|\$\{renderMuted\(\)\.join\(','\)\}`;/, 'the tag: the song version (etag) and the mute set');
  });

  test('the mute, row and loop helpers', () => {
    const { mutedChannels, frameOfOrderRow, loopSpan } = inline();
    assert.deepEqual([...mutedChannels([true, false, true], null, 3)], [0, 2]);
    assert.deepEqual([...mutedChannels([true, false, false], 1, 3)], [0, 2], 'a solo silences every other channel');
    const rows = [[0, 0, 0, 0], [100, 0, 0, 1], [200, 1, 1, 0], [300, 1, 1, 1], [400, 0, 0, 0]];
    assert.equal(frameOfOrderRow(rows, 1, 1), 300);
    assert.equal(frameOfOrderRow(rows, 1, 9), 200, 'a row it never reached: the order');
    assert.deepEqual([...loopSpan(rows, 0, 500)], [0, 200], 'the first pass');
    assert.deepEqual([...loopSpan(rows, 1, 500)], [200, 400]);
    assert.equal(loopSpan(rows, 7, 500), null);
  });

  test('the view gates every server render it asks for again (a mute, an edit) and changes nothing before a save', () => {
    const src = fs.readFileSync(path.join(ROOT, 'player/mcp-app/view.js'), 'utf8');
    const body = (name) => src.slice(src.indexOf(`function ${name}(`), src.indexOf('\n}\n', src.indexOf(`function ${name}(`)));
    assert.match(body('restartPcm'), /gate\.begin\(\)/);
    assert.match(body('restartPcm'), /ensurePcm\(run\)/);
    assert.match(body('mutesChanged'), /restartPcm\(/);
    assert.match(body('mutesChanged'), /applyWorkletMutes\(\)/);
    assert.match(body('ensurePcm'), /mute, alive/);
    assert.doesNotMatch(src, /request\('ui\/update-model-context'/, 'only editor.js sends it, after a save');
    assert.equal(src.match(/'ui\/message'/g)?.length, 1, 'one place sends a chat message: sendToChat, from a click');
  });
});

// ---- the look: theme, colours, the site link (theme.js, site.js), headless ----------------------

describe('the panel\'s look and its one link, headless', () => {
  /** A Storage stand-in: `fail` names what throws ('get', 'set' or nothing). */
  const storage = ({ fail = null, map = new Map() } = {}) => ({
    map,
    getItem: (k) => { if (fail === 'get') throw new DOMException('denied', 'SecurityError'); return map.has(k) ? map.get(k) : null; },
    setItem: (k, v) => { if (fail === 'set') throw new DOMException('quota', 'QuotaExceededError'); map.set(k, String(v)); },
    removeItem: (k) => { if (fail === 'set') throw new DOMException('quota', 'QuotaExceededError'); map.delete(k); },
  });
  // The theme and site files as the resource inlines them, evaluated in a VM.
  const inline = () => vm.runInContext(`${viewLibrary()}\n;({ resolveTheme, createThemeStore, openSite, SITE_URL, channelColor })`,
    vm.createContext({ structuredClone, console, setTimeout, clearTimeout, Date, TextEncoder, DOMException }));

  for (const [label, lib] of [['as a module', () => ({ resolveTheme, createThemeStore, openSite, SITE_URL, channelColor })], ['as the resource inlines it', inline]]) {
    test(`the theme: the person's choice, then the host's, then the system's, then dark (${label})`, () => {
      const { resolveTheme: theme } = lib();
      assert.equal(theme({}), 'dark', 'nothing known: the tracker\'s own look');
      assert.equal(theme({ system: 'light' }), 'light', 'the host says nothing: prefers-color-scheme');
      assert.equal(theme({ host: 'light', system: 'dark' }), 'light', 'the host\'s theme wins over the system');
      assert.equal(theme({ host: 'dark', system: 'light' }), 'dark');
      assert.equal(theme({ choice: 'light', host: 'dark', system: 'dark' }), 'light', 'the person\'s choice wins');
      assert.equal(theme({ choice: 'dark', host: 'light' }), 'dark');
      assert.equal(theme({ choice: 'auto', host: 'light' }), 'light');
      assert.equal(theme({ choice: 'sepia', host: 'purple', system: 'light' }), 'light', 'values the spec does not name are ignored');
    });

    test(`the theme choice: kept in storage when it works, in memory when storage is blocked, never a throw (${label})`, () => {
      const { createThemeStore: store } = lib();
      const shared = storage();
      const a = store(() => shared);
      assert.equal(a.load(), 'auto');
      assert.equal(a.status, 'available');
      assert.equal(a.save('dark'), true);
      assert.equal(shared.map.get(THEME_KEY), 'dark');
      const b = store(() => shared); // another panel, the same storage
      assert.equal(b.load(), 'dark', 'the choice carries across panels');
      assert.equal(b.save('auto'), true);
      assert.equal(shared.map.has(THEME_KEY), false, 'auto is the default: nothing stored');
      assert.equal(a.save('sepia'), false, 'only auto, light and dark');

      const denied = store(() => { throw new DOMException('The document is sandboxed and lacks the allow-same-origin flag.', 'SecurityError'); });
      assert.equal(denied.load(), 'auto');
      assert.match(denied.status, /^blocked \(SecurityError/);
      assert.equal(denied.save('light'), false, 'not stored');
      assert.equal(denied.choice, 'light', 'but kept for the panel\'s lifetime');
      assert.equal(denied.load(), 'light');

      const readOnly = store(() => storage({ fail: 'set' }));
      assert.equal(readOnly.save('dark'), false);
      assert.match(readOnly.status, /^blocked on write \(QuotaExceededError/);
      assert.equal(readOnly.choice, 'dark');
      const unreadable = store(() => storage({ fail: 'get' }));
      assert.equal(unreadable.load(), 'auto');
      assert.match(unreadable.status, /^blocked on read/);
      const none = store(() => null);
      assert.equal(none.load(), 'auto');
      assert.match(none.status, /unavailable/);
      const junk = store(() => storage({ map: new Map([[THEME_KEY, '<script>']]) }));
      assert.equal(junk.load(), 'auto', 'a stored value that is not a choice is ignored');
    });

    test(`the site link: the host first, then a window, then the address to copy; only the one URL (${label})`, async () => {
      const { openSite: open, SITE_URL: url } = lib();
      assert.equal(url, 'https://tracker.coze.org/');
      const asked = [], opened = [];
      const request = (result) => async (method, params) => { asked.push([method, params.url]); if (result instanceof Error) throw result; return result; };
      const win = (w) => (u, t) => { opened.push([u, t]); if (w instanceof Error) throw w; return w; };

      let r = await open({ request: request({}), openWindow: win({}), advertised: true });
      assert.equal(r.via, 'host');
      assert.deepEqual(asked, [['ui/open-link', url]]);
      assert.deepEqual(opened, [], 'no window when the host opened it');

      asked.length = 0;
      r = await open({ request: request(new Error('Link opening denied by user')), openWindow: win({ opener: {} }) });
      assert.equal(r.via, 'window');
      assert.match(r.host, /refused: Link opening denied by user/);
      assert.deepEqual(opened, [[url, '_blank']]);

      opened.length = 0;
      r = await open({ request: request({ isError: true }), openWindow: win(null) });
      assert.equal(r.via, null, 'neither: the caller shows the address');
      assert.match(r.window, /^blocked/);
      r = await open({ request: request(new Error('Method not found')), openWindow: win(new Error('popup blocked')) });
      assert.equal(r.via, null);
      assert.match(r.window, /blocked \(Error: popup blocked\)/);
      r = await open({ openWindow: null });
      assert.deepEqual([r.via, r.host, r.window], [null, 'no host', 'not available']);

      // Whatever else the caller passes, the one URL is what is asked for.
      asked.length = 0; opened.length = 0;
      await open({ request: request(new Error('no')), openWindow: win(null), url: 'https://example.com/', href: 'javascript:alert(1)' });
      assert.deepEqual([...new Set([...asked, ...opened].map((x) => x[1] === '_blank' ? x[0] : x[1]))], [url]);
    });
  }

  test('only site.js asks to open a link, only with SITE_URL; the view opens a window only through it', () => {
    for (const f of ['player/mcp-app/bridge.js', 'player/mcp-app/view.js', 'player/mcp-app/editor.js', 'player/mcp-app/theme.js']) {
      const text = fs.readFileSync(path.join(ROOT, f), 'utf8').replace(/\/\*\*[\s\S]*?\*\/|^\s*\/\/.*$|^ \* .*$/gm, '');
      assert.doesNotMatch(text, /'ui\/open-link'/, `${f} sends no ui/open-link`);
    }
    const site = fs.readFileSync(path.join(ROOT, 'player/mcp-app/site.js'), 'utf8');
    assert.equal(site.match(/'ui\/open-link'/g)?.length, 1);
    assert.match(site, /request\('ui\/open-link', \{ url: SITE_URL \}/);
    assert.match(site, /openWindow\(SITE_URL, '_blank'\)/);
    assert.doesNotMatch(site, /export (?:async )?function openSite\([^)]*\burl\b/, 'openSite takes no URL');
    const view = fs.readFileSync(path.join(ROOT, 'player/mcp-app/view.js'), 'utf8');
    assert.equal(view.match(/window\.open\(/g)?.length, 1, 'one window.open, handed to openSite');
    assert.match(view, /openSite\(\{ request: [^}]*openWindow: typeof window\.open === 'function' \? \(u, t\) => window\.open\(u, t\) : null/);
    assert.match(view, /url\.textContent = SITE_URL/, 'the fallback shows the fixed address');
  });

  test('the page\'s first-paint script reads the same storage key as theme.js', () => {
    const template = fs.readFileSync(path.join(ROOT, 'player/mcp-app/view.template.html'), 'utf8');
    assert.ok(template.includes(`localStorage.getItem('${THEME_KEY}')`));
  });

  test('channel colours: the tracker\'s hues, AA (4.5:1) on every grid background in both themes', () => {
    for (const theme of ['dark', 'light']) {
      for (let c = 0; c < 64; c++) {
        const col = channelColor(c, theme);
        for (const bg of GRID_BACKGROUNDS[theme]) assert.ok(contrast(col, bg) >= 4.5, `${theme} channel ${c} ${col} on ${bg}: ${contrast(col, bg).toFixed(2)}`);
      }
    }
    assert.equal(channelColor(0, 'dark'), hsl(hue(0), 75, 65), 'a tracker colour that already passes is kept');
    assert.equal(hue(1), 237);
    assert.match(channelCss(3, 'light'), /^#grid \[data-ch="0"\]\{--chc:#[0-9a-f]{6}\}\n.*\n.*\{--chc:#[0-9a-f]{6}\}$/);
    // view.css carries the same grid backgrounds the colours were checked against.
    const css = fs.readFileSync(path.join(ROOT, 'player/mcp-app/view.css'), 'utf8');
    const block = (sel) => css.slice(css.indexOf(sel), css.indexOf('}', css.indexOf(sel)));
    const vars = (b) => ['--grid-bg', '--beat', '--bar', '--now', '--edit-cell'].map((v) => b.match(new RegExp(`${v}: (#[0-9a-f]{6})`))?.[1]);
    assert.deepEqual(vars(block(':root, :root[data-theme="dark"] {')), GRID_BACKGROUNDS.dark);
    assert.deepEqual(vars(block(':root[data-theme="light"] {\n  color-scheme: light;')), GRID_BACKGROUNDS.light);
  });

  test('the text colours view.css introduces meet AA on the surfaces they sit on, in both themes', () => {
    const css = fs.readFileSync(path.join(ROOT, 'player/mcp-app/view.css'), 'utf8');
    const block = (sel) => css.slice(css.indexOf(sel), css.indexOf('}', css.indexOf(sel)));
    const tokens = (b) => Object.fromEntries([...b.matchAll(/(--[\w-]+): (#[0-9a-f]{6})/g)].map((m) => [m[1], m[2]]));
    const t = { dark: tokens(block(':root, :root[data-theme="dark"] {')), light: tokens(block(':root[data-theme="light"] {\n  color-scheme: light;')) };
    // [text, surfaces]: every pair the panel draws text in (the dimmed "..." of an empty field is decoration, below).
    const pairs = [
      ['--text', ['--deck', '--panel2', '--btn', '--field']], ['--text2', ['--deck', '--panel2', '--btn', '--field']], ['--text3', ['--deck', '--grid-head']],
      ['--frame-fg-own', ['--page']], ['--frame-fg2-own', ['--page']], ['--accent', ['--deck', '--btn']], ['--gold', ['--deck']], ['--live', ['--deck']], ['--danger', ['--deck']],
      ['--c-inst', ['--grid-bg', '--beat', '--bar', '--now', '--edit-cell']], ['--c-vol', ['--grid-bg', '--beat', '--bar', '--now', '--edit-cell']],
      ['--c-fx', ['--grid-bg', '--beat', '--bar', '--now', '--edit-cell']], ['--rownum', ['--grid-head']], ['--rownum-beat', ['--grid-head']], ['--accent', ['--now']],
    ];
    for (const theme of ['dark', 'light']) {
      for (const [fg, bgs] of pairs) for (const bg of bgs) {
        const r = contrast(t[theme][fg], t[theme][bg]);
        assert.ok(r >= 4.5, `${theme}: ${fg} ${t[theme][fg]} on ${bg} ${t[theme][bg]} is ${r.toFixed(2)}`);
      }
      // Filled toggles: the letter on the fill.
      assert.ok(contrast(t[theme]['--mute'], theme === 'light' ? '#ffffff' : '#0b0d12') >= 4.5, `${theme} mute letter`);
      assert.ok(contrast(t[theme]['--solo'], '#0b0d12') >= 4.5, `${theme} solo letter`);
      assert.ok(contrast(t[theme]['--accent'], t[theme]['--accent-ink']) >= 4.5, `${theme} Save letter`);
      // The empty-field dots are decoration ("nothing here"), kept quiet: 3:1 on the cell, as non-text content.
      assert.ok(contrast(t[theme]['--c-empty'], t[theme]['--grid-bg']) >= 3);
    }
  });
});
