/**
 * The preview server (cozy-preview, tools/preview.js): the browser tracker over the user's own
 * project, on 127.0.0.1 only. Node's http module; no outgoing connection of any kind.
 *
 *   const p = await startPreview({ root, port, song });  // p.url (with the token), p.port, p.close()
 *
 * URL space:
 *   /                    the index of the workspace's songs and modules (token)
 *   /?token=<t>          the first navigation: sets the token cookie, then leaves for / (or the song)
 *   /player/...          the tracker page and exactly the package files it loads (preview-files.js)
 *   /project/<path>      the workspace: song JSON, .cozy.json manifests, modules, WAV (token);
 *                        PUT of a song JSON saves it (token, X-Cozy-Preview header)
 *   /project/sid/*.s     the package's SID driver sources, which the page fetches beside the songs
 *   /__cozy/hello        what the page probes to show its save controls (token)
 *
 * Any web page the user has open can send requests to 127.0.0.1, so every request passes the
 * checks in `guard` (Host, Origin, Sec-Fetch-Site) and everything that reads or writes the
 * workspace needs the per-run token. docs/preview.md states the defences and their limits.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { PACKAGE_ROOT, ToolError, resolvePath, workspaceRoot } from './mcp-workspace.js';
import { etagOf, writeChecked, WriteConflict } from './preview-write.js';
import { validateSong } from './validate-song.js';
import { MAX_SONG_JSON_BYTES } from '../player/read-bounded.js';
import { PAGE, packageFiles, mimeOf, workspaceKind, scanWorkspace, inlineScript, scriptHash } from './preview-files.js';

export const HOST = '127.0.0.1';
export const PREFIX = '/project/';
export const SAVE_HEADER = 'x-cozy-preview';
export const SAVE_HEADER_VALUE = 'save';

/** The bounds of one server. */
export const PREVIEW_LIMITS = Object.freeze({
  maxBodyBytes: MAX_SONG_JSON_BYTES, // a saved song: the page's own limit for a song file
  maxHeaderBytes: 16 * 1024,
  maxConnections: 32,
  headersTimeoutMs: 10_000, // a request's headers must arrive within this
  requestTimeoutMs: 60_000, // and the whole request, body included, within this
  keepAliveTimeoutMs: 5_000,
  idleSocketMs: 120_000,
});

class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

const toPosix = (p) => p.split(path.sep).join('/');
const escapeHtml = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const sha = (s) => crypto.createHash('sha256').update(String(s)).digest();
/** Compare two strings in constant time (their hashes, so the lengths do not show either). */
export const sameToken = (a, b) => typeof a === 'string' && typeof b === 'string' && crypto.timingSafeEqual(sha(a), sha(b));

/** The Content-Security-Policy of every response. `inline`: the page's inline script hash. */
export function csp(inline) {
  return [
    "default-src 'none'",
    `script-src 'self'${inline ? ` ${inline}` : ''} 'wasm-unsafe-eval'`,
    "worker-src 'self'",
    "connect-src 'self'",
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data:",
    "base-uri 'none'",
    "form-action 'none'",
    "frame-ancestors 'none'",
  ].join('; ');
}

function cookies(req) {
  const out = new Map();
  for (const part of (req.headers.cookie ?? '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0) out.set(part.slice(0, i).trim(), part.slice(i + 1).trim());
  }
  return out;
}

export { etagOf };

/**
 * Start a server. options: { root (the workspace), port (0: a free one), song (a workspace-
 * relative path to open first, already vetted), limits, log, beforeCommit (tests: runs just
 * before a save's last check) }. Resolves { server, port, origin, url, token, close }.
 */
export async function startPreview({ root, port = 0, song = null, limits = PREVIEW_LIMITS, log = () => {}, beforeCommit } = {}) {
  root = workspaceRoot(root);
  const token = crypto.randomBytes(32).toString('base64url'); // 256 bits, per run
  const pkg = packageFiles(PACKAGE_ROOT);
  const opened = new Set(); // real paths of the songs this run served: the files a save may replace
  let writes = Promise.resolve(); // saves run one at a time: each checks and writes after the last one finished
  const serialized = (fn) => { const run = writes.then(fn); writes = run.catch(() => {}); return run; };
  let cookieName = 'cozy_preview';
  let allowedHosts = new Set();

  const server = http.createServer({
    maxHeaderSize: limits.maxHeaderBytes,
    headersTimeout: limits.headersTimeoutMs,
    requestTimeout: limits.requestTimeoutMs,
    keepAliveTimeout: limits.keepAliveTimeoutMs,
    connectionsCheckingInterval: 1_000,
  }, (req, res) => {
    handle(req, res).catch((e) => {
      const status = e instanceof HttpError ? e.status : 500;
      if (status === 500) log(`cozy-preview: ${e?.stack ?? e}`);
      if (!res.headersSent) send(req, res, status, e instanceof HttpError ? e.message : 'internal error', 'text/plain; charset=utf-8');
      else res.destroy();
    });
  });
  server.maxConnections = limits.maxConnections;
  server.setTimeout(limits.idleSocketMs, (socket) => socket.destroy());
  server.on('clientError', (err, socket) => {
    if (!socket.writable) return socket.destroy();
    const status = err.code === 'HPE_HEADER_OVERFLOW' ? 431 : err.code === 'ERR_HTTP_REQUEST_TIMEOUT' ? 408 : 400;
    socket.end(`HTTP/1.1 ${status} ${http.STATUS_CODES[status]}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen({ host: HOST, port, exclusive: true }, () => { server.off('error', reject); resolve(); });
  });
  const bound = server.address();
  if (bound.address !== HOST) { server.close(); throw new Error(`bound ${bound.address}, not ${HOST}`); }
  const origin = `http://${HOST}:${bound.port}`;
  cookieName = `cozy_preview_${bound.port}`; // cookies are per host, not per port: one name per server
  allowedHosts = new Set([`${HOST}:${bound.port}`, `localhost:${bound.port}`]);
  // The tracker on a workspace file: /player/?song=/project/<path> (as the page itself writes it).
  const songLink = (rel) => `/player/?${new URLSearchParams({ song: PREFIX + rel.split('/').map(encodeURIComponent).join('/') }).toString().replace(/%2F/gi, '/')}`;
  const songUrl = song ? songLink(song) : '/';

  // ---- responses ----
  function headers(res, type, extra = {}) {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
    res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
    res.setHeader('X-Frame-Options', 'DENY');
    if (!res.hasHeader('Content-Security-Policy')) res.setHeader('Content-Security-Policy', csp());
    if (type) res.setHeader('Content-Type', type);
    for (const [k, v] of Object.entries(extra)) res.setHeader(k, v);
  }
  function send(req, res, status, body, type = 'text/plain; charset=utf-8', extra = {}) {
    const buf = Buffer.isBuffer(body) ? body : Buffer.from(String(body ?? ''));
    headers(res, body === null ? null : type, extra);
    res.statusCode = status;
    if (body !== null) res.setHeader('Content-Length', buf.length);
    res.end(req.method === 'HEAD' || body === null ? undefined : buf);
  }
  const page = (title, bodyHtml, head = '') => `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">${head}
<title>${escapeHtml(title)}</title><link rel="icon" href="data:,"><meta name="robots" content="noindex">
<style>
  body { margin: 0; padding: 1.25rem; background: #0d0f14; color: #d7dae0; font: 14px/1.5 ui-monospace, "SF Mono", Menlo, monospace; }
  h1 { font-size: 1.1rem; color: #4fc1ff; margin: 0 0 .75rem; }
  a { color: #8fd3ff; } a:focus-visible { outline: 2px solid #4fc1ff; outline-offset: 2px; }
  table { border-collapse: collapse; margin-top: .75rem; } th, td { text-align: left; padding: .3rem .9rem .3rem 0; vertical-align: top; }
  th { color: #b8bfcc; font-weight: normal; border-bottom: 1px solid #2a2f3a; }
  .tag { color: #e0a458; } .dim { color: #a2a9b6; }
  @media (prefers-reduced-motion: reduce) { *, *::before, *::after { animation: none !important; transition: none !important; } }
</style></head><body>${bodyHtml}</body></html>`;

  // ---- checks every request passes ----
  function guard(req, url) {
    const host = req.headers.host;
    if (!host || !allowedHosts.has(host.toLowerCase())) throw new HttpError(403, 'refused: this server answers only http://127.0.0.1 and http://localhost on its own port');
    const self = `http://${host.toLowerCase()}`;
    if (req.headers.origin !== undefined && req.headers.origin !== self) throw new HttpError(403, 'refused: a request from another origin');
    // Browsers say where a request came from. Only the page itself (same-origin) or the user
    // (none: the address bar, a bookmark) reaches the workspace and the API. Navigations to the
    // pages may come from anywhere: they read nothing without the token.
    const site = req.headers['sec-fetch-site'];
    const navigation = req.headers['sec-fetch-mode'] === 'navigate' && req.method === 'GET' && !url.pathname.startsWith(PREFIX) && !url.pathname.startsWith('/__cozy/');
    if (site !== undefined && site !== 'same-origin' && site !== 'none' && !navigation) throw new HttpError(403, 'refused: a request from another site');
  }
  const hasToken = (req) => sameToken(cookies(req).get(cookieName), token);
  function needToken(req) {
    if (!hasToken(req)) throw new HttpError(403, 'refused: no valid preview token. Open the URL that cozy-preview printed (it carries the token).');
  }

  // The path as segments: decoded, with no empty, dot, encoded-slash or NUL segment.
  function segments(pathname) {
    const raw = pathname.split('/').slice(1);
    return raw.map((s) => {
      if (/%2f|%5c|%00/i.test(s)) throw new HttpError(400, 'refused: an encoded slash or NUL in the path');
      let d;
      try { d = decodeURIComponent(s); } catch { throw new HttpError(400, 'refused: a malformed path'); }
      if (d.includes('\\') || d.includes('\0') || d.includes('/')) throw new HttpError(400, 'refused: a malformed path');
      return d;
    });
  }

  async function handle(req, res) {
    if (!req.url?.startsWith('/') || req.url.startsWith('//')) throw new HttpError(400, 'refused: a malformed request target');
    let url;
    try { url = new URL(req.url, origin); } catch { throw new HttpError(400, 'refused: a malformed URL'); }
    guard(req, url);
    const method = req.method;
    const p = url.pathname;
    if (p.startsWith(PREFIX)) return workspace(req, res, url);
    if (method !== 'GET' && method !== 'HEAD') throw new HttpError(405, `refused: ${method} is not served here`);
    if (p === '/') return url.searchParams.has('token') ? handshake(req, res, url) : index(req, res);
    if (p === '/favicon.ico') return send(req, res, 204, null);
    if (p === '/__cozy/hello') {
      needToken(req);
      return send(req, res, 200, JSON.stringify({ preview: 1, prefix: PREFIX, workspace: path.basename(root) }), 'application/json; charset=utf-8');
    }
    if (p === '/player') return send(req, res, 301, '', 'text/plain; charset=utf-8', { Location: '/player/' });
    if (p === '/player/') return trackerPage(req, res);
    const segs = segments(p);
    if (segs.some((s) => s === '' || s.startsWith('.'))) throw new HttpError(404, 'not found');
    const key = '/' + segs.join('/');
    const abs = key.startsWith('/sid/') ? undefined : pkg.get(key); // the SID driver is fetched under /project/sid/ only
    if (!abs) throw new HttpError(404, 'not found');
    if (key === '/' + PAGE) return trackerPage(req, res);
    return sendFile(req, res, abs, mimeOf(abs));
  }

  function handshake(req, res, url) {
    if (!sameToken(url.searchParams.get('token'), token)) throw new HttpError(403, 'refused: that is not this preview\'s token (it changes every time cozy-preview starts)');
    const next = songUrl; // fixed by the server, never taken from the request
    headers(res, 'text/html; charset=utf-8', {
      'Set-Cookie': `${cookieName}=${token}; Path=/; HttpOnly; SameSite=Strict`,
    });
    res.statusCode = 200;
    // The refresh leaves the token behind in history's next entry. That navigation is this page's
    // own (same-site), so the SameSite=Strict cookie goes with it even when the user reached this
    // URL from another site.
    res.end(req.method === 'HEAD' ? undefined : page('cozy-preview', `<p><a href="${escapeHtml(next)}">Continue to the preview</a></p>`,
      `<meta http-equiv="refresh" content="0; url=${escapeHtml(next)}">`));
  }

  function index(req, res) {
    if (!hasToken(req)) {
      return send(req, res, 403, page('cozy-preview: token needed', '<h1>cozy-preview</h1><p>This page needs the preview\'s token. ' +
        'Open the URL that <code>cozy-preview</code> printed in its terminal: it carries the token, which changes every time the preview starts.</p>'),
      'text/html; charset=utf-8');
    }
    const { files, cut } = scanWorkspace(root);
    const link = songLink;
    const rows = files.map((f) => `<tr><td><a href="${escapeHtml(link(f.rel))}">${escapeHtml(f.rel)}</a></td>` +
      `<td>${f.title ? escapeHtml(f.title) : '<span class="dim">—</span>'}</td><td>${f.kind}</td>` +
      `<td>${f.adaptive ? '<span class="tag">adaptive</span>' : ''}</td></tr>`).join('\n');
    const body = `<h1>cozy-preview · ${escapeHtml(path.basename(root))}</h1>
<p class="dim">Songs and modules in this project. Each opens in the tracker: play, step through it, edit it, and save a song back to its file.
Stop the preview with Ctrl+C in its terminal.</p>
${files.length ? `<table><caption class="dim" style="text-align:left">${files.length} file${files.length === 1 ? '' : 's'}${cut ? ' (the list stops at the scan\'s limits)' : ''}</caption>
<thead><tr><th scope="col">file</th><th scope="col">title</th><th scope="col">kind</th><th scope="col">adaptive</th></tr></thead>
<tbody>
${rows}
</tbody></table>` : `<p>No songs or modules found${cut ? ' within the scan\'s limits' : ''}.</p>`}
<p><a href="/player/">Open the tracker with no song</a></p>`;
    send(req, res, 200, page(`cozy-preview · ${path.basename(root)}`, body), 'text/html; charset=utf-8');
  }

  // The tracker page, marked as served by the preview (the page probes /__cozy/hello only then),
  // with its inline script allowed by hash.
  function trackerPage(req, res) {
    const html = fs.readFileSync(path.join(PACKAGE_ROOT, PAGE), 'utf8');
    const marked = html.replace('<meta charset="utf-8">', `<meta charset="utf-8">\n<meta name="cozy-preview" content="/__cozy/hello" data-prefix="${PREFIX}">`);
    res.setHeader('Content-Security-Policy', csp(scriptHash(inlineScript(html))));
    send(req, res, 200, marked, 'text/html; charset=utf-8');
  }

  // A file, with HEAD, ETag and a single byte range.
  function sendFile(req, res, abs, type, onFull) {
    const st = fs.statSync(abs);
    const etag = etagOf(abs);
    headers(res, type, { ETag: etag, 'Accept-Ranges': 'bytes' });
    let start = 0, end = st.size - 1, status = 200;
    const range = req.headers.range;
    if (range !== undefined) {
      const m = /^bytes=(\d*)-(\d*)$/.exec(range.trim());
      const ifRange = req.headers['if-range'];
      if (m && (m[1] !== '' || m[2] !== '') && (ifRange === undefined || ifRange === etag)) {
        if (m[1] === '') { start = Math.max(0, st.size - Number(m[2])); }
        else { start = Number(m[1]); if (m[2] !== '') end = Math.min(end, Number(m[2])); }
        if (start > end || start >= st.size) {
          res.statusCode = 416;
          res.setHeader('Content-Range', `bytes */${st.size}`);
          res.setHeader('Content-Length', 0);
          return res.end();
        }
        status = 206;
        res.setHeader('Content-Range', `bytes ${start}-${end}/${st.size}`);
      }
    }
    res.statusCode = status;
    res.setHeader('Content-Length', st.size === 0 ? 0 : end - start + 1);
    if (req.method === 'HEAD' || st.size === 0) return res.end();
    if (status === 200) onFull?.();
    const stream = fs.createReadStream(abs, { start, end });
    stream.on('error', () => res.destroy());
    stream.pipe(res);
  }

  // ---- the workspace ----
  function workspaceRel(url) {
    const segs = segments(url.pathname.slice(PREFIX.length - 1));
    if (!segs.length || segs.some((s) => s === '' || s === '.' || s === '..' || s.startsWith('.')))
      throw new HttpError(404, 'not found');
    return segs.join('/');
  }

  async function workspace(req, res, url) {
    needToken(req);
    const rel = workspaceRel(url);
    if (req.method === 'PUT') return save(req, res, rel, url);
    if (req.method !== 'GET' && req.method !== 'HEAD') throw new HttpError(405, `refused: ${req.method} is not served here`);
    const driver = rel.startsWith('sid/') && rel.endsWith('.s') ? pkg.get('/' + rel) : undefined; // the page's SID driver
    if (driver) return sendFile(req, res, driver, mimeOf(driver));
    let f;
    try { f = resolvePath(root, rel, { kind: 'file' }); } catch (e) { if (e instanceof ToolError) throw new HttpError(404, 'not found'); throw e; }
    const kind = workspaceKind(f.abs);
    if (!kind || f.rel.split('/').some((s) => s.startsWith('.'))) throw new HttpError(404, 'not found');
    return sendFile(req, res, f.abs, mimeOf(f.abs), () => { if (kind === 'song') opened.add(f.abs); });
  }

  async function save(req, res, rel, url) {
    if (url.search) throw new HttpError(400, 'refused: a save takes no query');
    if (req.headers[SAVE_HEADER] !== SAVE_HEADER_VALUE) throw new HttpError(403, `refused: a save needs the ${SAVE_HEADER} header`);
    if (!/^application\/json\s*(;|$)/i.test(req.headers['content-type'] ?? '')) throw new HttpError(415, 'refused: a save sends application/json');
    if (!/\.json$/i.test(rel) || /\.cozy\.json$/i.test(rel)) throw new HttpError(400, 'refused: only a song file (.json, not .cozy.json) is saved');
    const body = await readBody(req, limits.maxBodyBytes);
    let song;
    try { song = JSON.parse(body.toString('utf8')); } catch (e) { throw new HttpError(400, `not saved: the body is not JSON (${e.message})`); }
    if (!song || typeof song !== 'object' || Array.isArray(song)) throw new HttpError(422, 'not saved: a song is a JSON object');
    const errors = validateSong(song, { sid: song.sid !== undefined });
    if (errors.length) throw new HttpError(422, `not saved: the song is invalid (${errors.length} error${errors.length === 1 ? '' : 's'})\n` +
      errors.slice(0, 20).map((e) => `  ${e}`).join('\n') + (errors.length > 20 ? `\n  … and ${errors.length - 20} more` : ''));
    const text = JSON.stringify(song, null, 1);
    // From here to the write, one save at a time: the checks and the write see the same file.
    return serialized(() => {
      let out;
      try { out = resolvePath(root, rel, { kind: 'output', label: 'path' }); } catch (e) { if (e instanceof ToolError) throw new HttpError(403, `not saved: ${e.message}`); throw e; }
      if (out.rel.split('/').some((s) => s.startsWith('.'))) throw new HttpError(403, 'not saved: a path with a dot file or directory');
      const gen = out.abs.replace(/\.json$/i, '.gen.js');
      let generated = false;
      try { fs.lstatSync(gen); generated = true; } catch { /* no generator */ }
      if (generated) throw new HttpError(409, `not saved: ${toPosix(path.relative(root, gen))} generates ${out.rel}. The generator is the song's source: ` +
        'edit the generator and run it, or save this version under another name.');
      const exists = fs.existsSync(out.abs);
      if (exists && req.headers['if-none-match'] === '*') throw new HttpError(412, `not saved: ${out.rel} exists; save under a new name`);
      let expect = null; // the version the write must still find: null, a new file
      if (exists) {
        if (!opened.has(out.abs)) throw new HttpError(409, `not saved: ${out.rel} exists and is not the song opened in this preview; it is never replaced. Save under a new name.`);
        expect = etagOf(out.abs);
        const want = req.headers['if-match'];
        if (want !== undefined && want !== '*' && want !== expect) throw new HttpError(412, `not saved: ${out.rel} changed on disk since it was opened`);
      } else if (req.headers['if-match'] !== undefined && req.headers['if-match'] !== '*') {
        throw new HttpError(412, `not saved: ${out.rel} no longer exists`);
      }
      let file;
      try { file = writeChecked(root, out.rel, text, { expect, beforeCommit }); } catch (e) {
        if (e instanceof WriteConflict) throw new HttpError(412, `not saved: ${e.message}`);
        if (e instanceof ToolError) throw new HttpError(403, `not saved: ${e.message}`);
        throw e;
      }
      opened.add(out.abs);
      log(`cozy-preview: saved ${file.path} (${file.bytes} bytes)`);
      send(req, res, exists ? 200 : 201, JSON.stringify({ path: file.path, bytes: file.bytes, created: !exists }), 'application/json; charset=utf-8', { ETag: file.etag });
    });
  }

  function readBody(req, limit) {
    const declared = req.headers['content-length'];
    if (declared !== undefined && !(Number(declared) <= limit)) {
      req.resume();
      return Promise.reject(new HttpError(413, `not saved: the body is over ${limit} bytes`));
    }
    return new Promise((resolve, reject) => {
      const parts = [];
      let size = 0, done = false;
      req.on('data', (c) => {
        if (done) return;
        size += c.length;
        if (size > limit) { done = true; reject(new HttpError(413, `not saved: the body is over ${limit} bytes`)); req.resume(); return; }
        parts.push(c);
      });
      req.on('end', () => { if (!done) { done = true; resolve(Buffer.concat(parts)); } });
      req.on('error', (e) => { if (!done) { done = true; reject(e); } });
      req.on('aborted', () => { if (!done) { done = true; reject(new HttpError(400, 'aborted')); } });
    });
  }

  const close = () => new Promise((resolve) => { server.close(() => resolve()); server.closeAllConnections(); });
  return { server, port: bound.port, origin, url: `${origin}/?token=${token}`, token, cookieName, close };
}
