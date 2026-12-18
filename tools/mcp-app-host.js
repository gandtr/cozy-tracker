#!/usr/bin/env node
/**
 * mcp-app-host — a local test host for the player panel (docs/mcp-app.md). A dev tool, zero
 * dependencies, on 127.0.0.1 only.
 *
 * Usage: node tools/mcp-app-host.js <song or module> [--root <dir>] [--port <n>] [--strict] [--modern] [--no-model-context] [--no-open-links]
 *
 * It plays the HOST side of MCP Apps (the ext-apps specification 2026-01-26,
 * https://github.com/modelcontextprotocol/ext-apps/blob/main/specification/2026-01-26/apps.mdx):
 *
 * - starts the real MCP server (tools/mcp-server.js --root <dir>) as a child process and
 *   negotiates the extension (legacy `initialize` with capabilities.extensions, or with --modern
 *   the 2026-07-28 per-request _meta);
 * - calls open_player on the file, reads the ui:// resource the tool links to;
 * - serves a host page on one port and the view on ANOTHER port (a different origin, as "Sandbox
 *   proxy" requires: "The Sandbox MUST have a different origin than the Host"), in an iframe with
 *   sandbox="allow-scripts allow-same-origin allow-forms" and the CSP as an HTTP header;
 * - answers the view's ui/initialize, sends tool-input and tool-result after
 *   ui/notifications/initialized, proxies its tools/call and resources/read to the server
 *   (refusing tools whose visibility lacks "app", as "Visibility" requires of hosts), follows
 *   size-changed, offers the inline and fullscreen display modes (ui/request-display-mode: the
 *   frame grows to the window), takes ui/update-model-context and shows what the model would get
 *   (--no-model-context answers it as an unknown method, as a host without it would), lists the
 *   links the view asks it to open (ui/open-link) without opening them (--no-open-links refuses
 *   them and does not advertise openLinks, so the panel's fallbacks show), sends
 *   host-context-changed (theme, display mode) and ui/resource-teardown on request, and shows the
 *   traffic and the view's diagnostics (which the view sends as notifications/message).
 *
 * CSP, two modes:
 * - default: the header the ext-apps SDK's own example host builds (examples/basic-host/serve.ts)
 *   for a resource that declares no domains. It allows 'unsafe-eval', blob: and data: scripts.
 * - --strict: the specification's default for a resource without `_meta.ui.csp` ("Security
 *   Implications"), with the draft's object-src. No 'wasm-unsafe-eval', no blob:, so WebAssembly
 *   and the blob:/data: AudioWorklet are refused and the panel must fall back.
 * What Claude's clients apply is not documented; the panel measures it there.
 *
 * Any web page in the browser can send requests to 127.0.0.1, so the proxy endpoint needs a
 * per-run token, checks Host and Origin, and forwards only read-only tools and the app-only tools
 * of the panel (whose visibility is ["app"]: the panel's Save among them, which writes the song
 * file the host was started on, or another song the panel reloads, inside --root).
 */
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseCli, usageError } from './cli.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SERVER = path.join(HERE, 'mcp-server.js');
const HOST = '127.0.0.1';
const UI_EXTENSION = 'io.modelcontextprotocol/ui';
const UI_MIME = 'text/html;profile=mcp-app';
const MODERN = '2026-07-28';

export const CSP = {
  // examples/basic-host/serve.ts, buildCspHeader() with no declared domains.
  normal: "default-src 'self' 'unsafe-inline'; script-src 'self' 'unsafe-inline' 'unsafe-eval' blob: data:; style-src 'self' 'unsafe-inline' blob: data:; "
    + "img-src 'self' data: blob:; font-src 'self' data: blob:; media-src 'self' data: blob:; connect-src 'self'; worker-src 'self' blob:; frame-src 'none'; "
    + "object-src 'none'; base-uri 'none'",
  // The specification's default (2026-01-26, "Security Implications"), plus the draft's object-src 'none'.
  strict: "default-src 'none'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; media-src 'self' data:; "
    + "connect-src 'none'; object-src 'none';",
};
const SANDBOX = 'allow-scripts allow-same-origin allow-forms';

const USAGE = 'Usage: node tools/mcp-app-host.js <song or module> [--root <dir>] [--port <n>] [--strict] [--modern] [--no-model-context] [--no-open-links]';

/** A JSON-RPC client over the server's stdio. */
function startServer(root, { modern = false } = {}) {
  const child = spawn(process.execPath, [SERVER, '--root', root], { stdio: ['pipe', 'pipe', 'pipe'] });
  const pending = new Map();
  const traffic = [];
  let buf = '', nextId = 1, stderr = '';
  const caps = { extensions: { [UI_EXTENSION]: { mimeTypes: [UI_MIME] } } };
  const meta = { 'io.modelcontextprotocol/protocolVersion': MODERN, 'io.modelcontextprotocol/clientCapabilities': caps,
    'io.modelcontextprotocol/clientInfo': { name: 'cozy-tracker test host', version: '0.1.0' } };
  const record = (dir, m, bytes) => {
    traffic.push({ at: Date.now(), dir, method: m.method ?? null, id: m.id ?? null, bytes, error: m.error?.message ?? null });
    if (traffic.length > 500) traffic.shift();
  };
  // Decoded as a stream, so a UTF-8 character split across two reads stays whole.
  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (d) => { stderr = (stderr + d).slice(-4000); });
  child.stdout.on('data', (d) => {
    buf += d;
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i); buf = buf.slice(i + 1);
      let m;
      try { m = JSON.parse(line); } catch { continue; }
      record('server→host', m, line.length);
      const p = pending.get(m.id);
      if (p) { pending.delete(m.id); p(m); }
    }
  });
  const request = (method, params = {}) => new Promise((resolve, reject) => {
    if (child.exitCode !== null) { reject(new Error(`the server exited: ${stderr}`)); return; }
    const id = nextId++;
    const msg = { jsonrpc: '2.0', id, method, params: modern ? { ...params, _meta: { ...(params._meta ?? {}), ...meta } } : params };
    const line = JSON.stringify(msg);
    record('host→server', msg, line.length);
    pending.set(id, resolve);
    child.stdin.write(`${line}\n`);
  });
  const notify = (method, params = {}) => child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method, params })}\n`);
  return { child, request, notify, traffic, caps, stderr: () => stderr, close: () => child.stdin.end() };
}

const esc = (t) => String(t).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

const page = (o) => `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><title>cozy-tracker MCP App test host</title>
<style>
:root { color-scheme: light dark; font: 13px/1.4 system-ui, sans-serif; }
body { margin: 12px; max-width: 1100px; }
h1 { font-size: 16px; margin: 0 0 4px; }
.bar { display: flex; gap: 8px; flex-wrap: wrap; align-items: center; margin: 8px 0; }
iframe { width: 100%; border: 1px solid #8884; border-radius: 6px; height: 360px; background: transparent; }
pre { white-space: pre-wrap; font: 11px/1.35 ui-monospace, Menlo, monospace; border: 1px solid #8884; border-radius: 6px; padding: 6px; max-height: 320px; overflow: auto; }
.cols { display: grid; grid-template-columns: 1fr 1fr; gap: 10px; }
code { font-size: 11px; }
</style></head><body>
<h1>cozy-tracker MCP App test host</h1>
<div>File <code>${esc(o.file)}</code> · mode <b>${o.strict ? 'strict (the specification\'s default CSP)' : 'normal (the SDK example host\'s CSP)'}</b> · server era ${o.modern ? MODERN : 'legacy initialize'} · view origin <code>${o.sandboxOrigin}</code></div>
<div>CSP: <code id="csp"></code></div>
<div>iframe sandbox: <code>${SANDBOX}</code>, no allow attribute</div>
<div class="bar">
  <button type="button" id="theme">Switch theme (host-context-changed)</button>
  <button type="button" id="teardown">Tear down (ui/resource-teardown)</button>
  <button type="button" id="reload">Load the view again</button>
</div>
<div id="frame-box"></div>
<h2 style="font-size:14px">The view's diagnostics (from notifications/message)</h2>
<pre id="diagnostics">(none yet: open the panel's Diagnostics and press "Run audio checks")</pre>
<div class="cols">
  <div><h2 style="font-size:14px">View ↔ host traffic</h2><pre id="traffic"></pre></div>
  <div><h2 style="font-size:14px">Host ↔ server traffic</h2><pre id="server"></pre></div>
</div>
<h2 style="font-size:14px">Model context from the view (ui/update-model-context${o.noModelContext ? ': refused, --no-model-context' : ''})</h2><pre id="model-context">(none)</pre>
<h2 style="font-size:14px">Messages the view sent to the chat (ui/message)</h2><pre id="chat">(none)</pre>
<h2 style="font-size:14px">Links the view asked to open (ui/open-link${o.noOpenLinks ? ': refused, --no-open-links' : ': listed here, not opened'})</h2><pre id="links">(none)</pre>
<script>
const CONFIG = ${JSON.stringify({ token: o.token, sandboxOrigin: o.sandboxOrigin, csp: o.csp, toolArgs: o.toolArgs, toolResult: o.toolResult, tool: o.tool, noModelContext: !!o.noModelContext, noOpenLinks: !!o.noOpenLinks }).replace(/</g, '\\u003c')};
document.getElementById('csp').textContent = CONFIG.csp;
let frame = null, theme = matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light', initialized = false, nextId = 1, mode = 'inline';
const waiting = new Map();
const log = (dir, m) => {
  const t = document.getElementById('traffic');
  const text = JSON.stringify(m);
  t.textContent = (new Date().toISOString().slice(11, 23) + ' ' + dir + ' ' + (m.method ?? ('response ' + m.id)) + ' (' + text.length + ' chars) ' + text.slice(0, 160) + '\\n' + t.textContent).slice(0, 40000);
};
const send = (m) => { log('host→view', m); frame.contentWindow.postMessage(m, CONFIG.sandboxOrigin); };
const reply = (id, result) => send({ jsonrpc: '2.0', id, result });
const fail = (id, code, message) => send({ jsonrpc: '2.0', id, error: { code, message } });
const VARS = {
  light: { '--color-background-primary': '#ffffff', '--color-background-secondary': '#f3f2ee', '--color-text-primary': '#1d1c1a', '--color-text-secondary': '#5b5852', '--color-border-primary': '#d8d4cb', '--font-sans': 'system-ui, sans-serif' },
  dark: { '--color-background-primary': '#1f1e1c', '--color-background-secondary': '#2a2926', '--color-text-primary': '#eceae5', '--color-text-secondary': '#b3afa7', '--color-border-primary': '#46433e', '--font-sans': 'system-ui, sans-serif' },
};
const fullHeight = () => Math.max(300, innerHeight - 40);
const dims = () => mode === 'fullscreen' ? { width: frame.clientWidth, height: fullHeight() } : { width: frame.clientWidth, maxHeight: 1200 };
const context = () => ({ theme, styles: { variables: VARS[theme] }, displayMode: mode, availableDisplayModes: ['inline', 'fullscreen'], containerDimensions: dims(),
  platform: 'web', locale: navigator.language, timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone, userAgent: 'cozy-tracker test host', toolInfo: { tool: CONFIG.tool } });
async function rpc(method, params) {
  const r = await fetch('/rpc', { method: 'POST', headers: { 'content-type': 'application/json', 'x-cozy-token': CONFIG.token }, body: JSON.stringify({ method, params }) });
  return r.json();
}
async function onMessage(e) {
  if (!frame || e.source !== frame.contentWindow || e.origin !== CONFIG.sandboxOrigin) return;
  const m = e.data;
  if (!m || m.jsonrpc !== '2.0') return;
  log('view→host', m);
  if (m.method && m.id !== undefined) {
    switch (m.method) {
      case 'ui/initialize':
        return reply(m.id, { protocolVersion: m.params?.protocolVersion === '2026-01-26' ? '2026-01-26' : '2026-01-26',
          hostInfo: { name: 'cozy-tracker test host', version: '0.1.0' },
          hostCapabilities: { serverTools: {}, serverResources: {}, logging: {}, ...(CONFIG.noOpenLinks ? {} : { openLinks: {} }), message: { text: {} }, ...(CONFIG.noModelContext ? {} : { updateModelContext: { text: {} } }) }, hostContext: context() });
      case 'tools/call': case 'resources/read': case 'resources/list': case 'tools/list': {
        const r = await rpc(m.method, m.params ?? {});
        refreshServer();
        return r.error ? fail(m.id, r.error.code, r.error.message) : reply(m.id, r.result);
      }
      case 'ui/message': {
        const c = document.getElementById('chat');
        c.textContent = (Array.isArray(m.params?.content) ? m.params.content : [m.params?.content]).map((x) => x?.text ?? JSON.stringify(x)).join('\\n') + '\\n---\\n' + (c.textContent === '(none)' ? '' : c.textContent);
        return reply(m.id, {});
      }
      case 'ui/open-link': {
        // A dev host: it lists the link rather than open it (a real host opens it in the browser).
        if (CONFIG.noOpenLinks) return fail(m.id, -32601, 'Method not found: ui/open-link');
        const l = document.getElementById('links');
        l.textContent = new Date().toISOString().slice(11, 19) + ' ' + String(m.params?.url) + '\\n' +(l.textContent === '(none)' ? '' : l.textContent);
        return reply(m.id, {});
      }
      case 'ui/request-display-mode': {
        const want = m.params?.mode;
        if (want === 'inline' || want === 'fullscreen') {
          mode = want;
          frame.style.position = mode === 'fullscreen' ? 'fixed' : '';
          frame.style.inset = mode === 'fullscreen' ? '20px' : '';
          frame.style.width = mode === 'fullscreen' ? 'calc(100% - 40px)' : '';
          frame.style.zIndex = mode === 'fullscreen' ? '10' : '';
          frame.style.background = mode === 'fullscreen' ? 'Canvas' : '';
          if (mode === 'fullscreen') frame.style.height = fullHeight() + 'px';
        }
        reply(m.id, { mode });
        return send({ jsonrpc: '2.0', method: 'ui/notifications/host-context-changed', params: { displayMode: mode, containerDimensions: dims() } });
      }
      case 'ui/update-model-context': {
        if (CONFIG.noModelContext) return fail(m.id, -32601, 'Method not found: ui/update-model-context');
        const text = (Array.isArray(m.params?.content) ? m.params.content : []).map((x) => x?.text ?? JSON.stringify(x)).join('\\n');
        document.getElementById('model-context').textContent = new Date().toISOString().slice(11, 19) + ' (replaces the previous one)\\n' + text + '\\n\\nstructuredContent: ' + JSON.stringify(m.params?.structuredContent ?? null);
        return reply(m.id, {});
      }
      case 'ping': return reply(m.id, {});
      default: return fail(m.id, -32601, 'Method not found: ' + m.method);
    }
  }
  if (m.method) {
    if (m.method === 'ui/notifications/initialized' && !initialized) {
      initialized = true;
      send({ jsonrpc: '2.0', method: 'ui/notifications/tool-input', params: { arguments: CONFIG.toolArgs } });
      send({ jsonrpc: '2.0', method: 'ui/notifications/tool-result', params: CONFIG.toolResult });
    } else if (m.method === 'ui/notifications/size-changed' && Number.isFinite(m.params?.height) && mode === 'inline') {
      frame.style.height = Math.min(1200, Math.max(80, Math.ceil(m.params.height))) + 'px';
    } else if (m.method === 'notifications/message' && typeof m.params?.data?.diagnostics === 'string') {
      document.getElementById('diagnostics').textContent = m.params.data.diagnostics;
      fetch('/report', { method: 'POST', headers: { 'content-type': 'text/plain', 'x-cozy-token': CONFIG.token }, body: m.params.data.diagnostics });
    }
    return;
  }
  const w = waiting.get(m.id);
  if (w) { waiting.delete(m.id); w(m); }
}
window.addEventListener('message', onMessage);
function load() {
  initialized = false;
  const box = document.getElementById('frame-box');
  box.textContent = '';
  frame = document.createElement('iframe');
  frame.setAttribute('sandbox', ${JSON.stringify(SANDBOX)});
  frame.title = 'cozy-tracker player (MCP App view)';
  frame.src = CONFIG.sandboxOrigin + '/view?token=' + encodeURIComponent(CONFIG.token);
  box.append(frame);
}
document.getElementById('theme').onclick = () => {
  theme = theme === 'dark' ? 'light' : 'dark';
  if (initialized) send({ jsonrpc: '2.0', method: 'ui/notifications/host-context-changed', params: { theme, styles: { variables: VARS[theme] } } });
};
document.getElementById('teardown').onclick = () => {
  if (!frame) return;
  const id = 'teardown-' + nextId++;
  const t = setTimeout(() => { waiting.delete(id); frame.remove(); frame = null; }, 3000);
  waiting.set(id, () => { clearTimeout(t); frame.remove(); frame = null; });
  send({ jsonrpc: '2.0', id, method: 'ui/resource-teardown', params: { reason: 'the test host closed the panel' } });
};
document.getElementById('reload').onclick = load;
async function refreshServer() {
  const r = await fetch('/traffic', { headers: { 'x-cozy-token': CONFIG.token } });
  const list = await r.json();
  document.getElementById('server').textContent = list.slice(-80).reverse().map((t) => new Date(t.at).toISOString().slice(11, 23) + ' ' + t.dir + ' ' + (t.method ?? 'response ' + t.id) + ' ' + t.bytes + ' chars' + (t.error ? ' ERROR ' + t.error : '')).join('\\n');
}
load();
refreshServer();
</script></body></html>`;

/** Start the host: resolves to { url, sandboxUrl, close(), reports }. */
export async function startHost({ file, root = process.cwd(), port = 0, strict = false, modern = false, noModelContext = false, noOpenLinks = false, log = () => {} }) {
  const server = startServer(root, { modern });
  const token = crypto.randomBytes(16).toString('hex');
  const csp = strict ? CSP.strict : CSP.normal;
  const reports = [];
  try {
    if (!modern) {
      const init = await server.request('initialize', { protocolVersion: '2025-11-25', capabilities: server.caps, clientInfo: { name: 'cozy-tracker test host', version: '0.1.0' } });
      if (!init.result?.capabilities?.extensions?.[UI_EXTENSION]) throw new Error(`the server did not advertise ${UI_EXTENSION}: ${JSON.stringify(init.error ?? init.result?.capabilities)}`);
      server.notify('notifications/initialized');
    }
    const list = await server.request('tools/list', {});
    const tools = list.result?.tools ?? [];
    const tool = tools.find((t) => t.name === 'open_player');
    if (!tool) throw new Error('the server lists no open_player tool');
    const uri = tool._meta?.ui?.resourceUri ?? tool._meta?.['ui/resourceUri'];
    const res = await server.request('resources/read', { uri });
    const contents = res.result?.contents?.[0];
    if (contents?.mimeType !== UI_MIME || typeof contents.text !== 'string') throw new Error(`resources/read ${uri}: ${JSON.stringify(res.error ?? contents?.mimeType)}`);
    const html = contents.text;
    const toolArgs = { path: file };
    const call = await server.request('tools/call', { name: 'open_player', arguments: toolArgs });
    if (call.error) throw new Error(`open_player: ${call.error.message}`);
    if (call.result.isError) throw new Error(`open_player: ${call.result.content?.[0]?.text}`);
    const visibility = (name) => tools.find((t) => t.name === name)?._meta?.ui?.visibility ?? ['model', 'app'];
    const readOnly = (name) => tools.find((t) => t.name === name)?.annotations?.readOnlyHint === true;

    const sandbox = http.createServer((req, res) => {
      const u = new URL(req.url, 'http://x');
      if (req.method === 'GET' && u.pathname === '/view' && u.searchParams.get('token') === token) {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'content-security-policy': csp, 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' });
        res.end(html);
        return;
      }
      res.writeHead(404, { 'content-type': 'text/plain' }); res.end('not found');
    });
    await new Promise((r) => sandbox.listen(0, HOST, r));
    const sandboxOrigin = `http://${HOST}:${sandbox.address().port}`;

    let origin = null;
    const host = http.createServer(async (req, res) => {
      const u = new URL(req.url, 'http://x');
      const json = (code, v) => { res.writeHead(code, { 'content-type': 'application/json', 'cache-control': 'no-store' }); res.end(JSON.stringify(v)); };
      if (req.headers.host !== new URL(origin).host) { res.writeHead(421); res.end(); return; }
      if (req.method === 'GET' && u.pathname === '/') {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
        res.end(page({ file, strict, modern, sandboxOrigin, csp, token, toolArgs, toolResult: call.result, tool, noModelContext, noOpenLinks }));
        return;
      }
      // Everything else: the page's own requests, with the token, from the page's origin.
      const sameOrigin = req.headers.origin === undefined || req.headers.origin === origin;
      if (req.headers['x-cozy-token'] !== token || !sameOrigin) { json(403, { error: 'forbidden' }); return; }
      if (req.method === 'GET' && u.pathname === '/traffic') { json(200, server.traffic); return; }
      if (req.method === 'POST' && (u.pathname === '/rpc' || u.pathname === '/report')) {
        // The bytes first, decoded once: a UTF-8 character can be split across two chunks.
        const parts = [];
        let size = 0;
        for await (const chunk of req) { parts.push(chunk); size += chunk.length; if (size > 8 << 20) { json(413, { error: 'too large' }); return; } }
        const body = Buffer.concat(parts).toString('utf8');
        if (u.pathname === '/report') {
          reports.push(body);
          log(`diagnostics from the view:\n${body}\n`);
          json(200, {});
          return;
        }
        let m;
        try { m = JSON.parse(body); } catch { json(400, { error: { code: -32700, message: 'Parse error' } }); return; }
        const allowed = ['tools/call', 'resources/read', 'resources/list', 'tools/list'];
        if (!allowed.includes(m.method)) { json(200, { error: { code: -32601, message: `the test host does not proxy ${m.method}` } }); return; }
        if (m.method === 'tools/call') {
          const name = m.params?.name;
          // "Host MUST reject tools/call requests from apps for tools that don't include "app"" (Visibility).
          if (!visibility(name).includes('app')) { json(200, { error: { code: -32602, message: `${name} is not visible to apps` } }); return; }
          // This dev host forwards read-only tools, and the panel's own app-only tools (its Save): any page in the browser can reach 127.0.0.1.
          if (!readOnly(name) && visibility(name).includes('model')) { json(200, { error: { code: -32602, message: `the test host forwards read-only tools and the panel's app-only tools only, not ${name}` } }); return; }
        }
        const r = await server.request(m.method, m.params ?? {});
        json(200, r.error ? { error: r.error } : { result: r.result });
        return;
      }
      json(404, { error: 'not found' });
    });
    await new Promise((r, j) => { host.once('error', j); host.listen(port, HOST, r); });
    origin = `http://${HOST}:${host.address().port}`;
    return {
      url: `${origin}/`, sandboxUrl: `${sandboxOrigin}/view`, token, csp, reports, html,
      close: async () => { server.close(); await Promise.all([new Promise((r) => host.close(r)), new Promise((r) => sandbox.close(r))]); },
    };
  } catch (e) {
    server.close();
    throw e;
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { values: v, positionals } = parseCli(USAGE, {
    root: { type: 'string' }, port: { type: 'string' }, strict: { type: 'boolean' }, modern: { type: 'boolean' }, 'no-model-context': { type: 'boolean' }, 'no-open-links': { type: 'boolean' }, help: { type: 'boolean', short: 'h' },
  });
  if (v.help) { console.error(USAGE); process.exit(0); }
  if (positionals.length !== 1) usageError(USAGE, 'give one song or module, relative to the root');
  const port = v.port === undefined ? 0 : Number(v.port);
  if (!Number.isInteger(port) || port < 0 || port > 65535) usageError(USAGE, '--port takes a port number (0 for any free port)');
  try {
    const h = await startHost({ file: positionals[0], root: v.root ?? process.cwd(), port, strict: Boolean(v.strict), modern: Boolean(v.modern), noModelContext: Boolean(v['no-model-context']), noOpenLinks: Boolean(v['no-open-links']), log: (t) => process.stderr.write(t) });
    process.stdout.write(`cozy-tracker MCP App test host (${v.strict ? 'strict' : 'normal'} CSP): ${h.url}\n`);
    const stop = () => { h.close().then(() => process.exit(0)); };
    process.on('SIGINT', stop);
    process.on('SIGTERM', stop);
  } catch (e) {
    console.error(`mcp-app-host: ${e.message}`);
    process.exit(1);
  }
}
