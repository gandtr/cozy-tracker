// cozy-preview (tools/preview.js): the server on an ephemeral port over a temporary workspace,
// driven with real HTTP requests (node:http, so a request target goes out exactly as written),
// and the tracker page's save control and reload notice in the page harness.
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startPreview, PREVIEW_LIMITS } from '../tools/preview-server.js';
import { packageFiles, inlineScript, scriptHash } from '../tools/preview-files.js';
import { validateSong } from '../tools/validate-song.js';
import { jsTokens } from './js-tokens.js';
import { trackerPage, flushTasks, deferred } from './tracker-page-harness.js';

const ROOT = fileURLToPath(new URL('../', import.meta.url));
const SONG = JSON.parse(fs.readFileSync(path.join(ROOT, 'songs/lantern_walk.json'), 'utf8'));
const DEMO_IT = fs.readFileSync(path.join(ROOT, 'demos/lantern_walk.it'));
const small = (title) => ({ title, bpm: 120, ticks: 6, samples: [{ name: 'sq', synth: { wave: 'square' } }],
  patterns: [{ rows: 8, channels: [{ 0: { note: 'C-5', instrument: 0, vol: 'v40' } }] }], order: [0] });

function wav(frames = 4000) {
  const b = Buffer.alloc(44 + frames * 2);
  b.write('RIFF', 0); b.writeUInt32LE(36 + frames * 2, 4); b.write('WAVE', 8);
  b.write('fmt ', 12); b.writeUInt32LE(16, 16); b.writeUInt16LE(1, 20); b.writeUInt16LE(1, 22);
  b.writeUInt32LE(22050, 24); b.writeUInt32LE(44100, 28); b.writeUInt16LE(2, 32); b.writeUInt16LE(16, 34);
  b.write('data', 36); b.writeUInt32LE(frames * 2, 40);
  for (let i = 0; i < frames; i++) b.writeInt16LE((i * 37) % 2000 - 1000, 44 + 2 * i);
  return b;
}

let tmp, ws, outside, p;
const put = (rel, data) => { const f = path.join(ws, rel); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, data); };

/** One request exactly as written: { status, headers, body (Buffer), text }. */
function request(method, target, { headers = {}, body, host, token = true, raw } = {}) {
  return new Promise((resolve, reject) => {
    const h = { Host: host === undefined ? `127.0.0.1:${p.port}` : host, ...(token ? { Cookie: `${p.cookieName}=${p.token}` } : {}), ...headers };
    if (host === null) delete h.Host;
    const req = http.request({ host: '127.0.0.1', port: p.port, method, path: target, headers: h, setHost: false, agent: false }, (res) => {
      const parts = [];
      res.on('data', (c) => parts.push(c));
      res.on('end', () => { const b = Buffer.concat(parts); resolve({ status: res.statusCode, headers: res.headers, body: b, text: b.toString('utf8') }); });
    });
    req.on('error', reject);
    if (raw) raw(req); else req.end(body);
  });
}
const get = (target, o) => request('GET', target, o);
const saveHeaders = (extra = {}) => ({ 'Content-Type': 'application/json', 'X-Cozy-Preview': 'save', ...extra });
const putSong = (rel, song, extra = {}, o = {}) => request('PUT', `/project/${rel}`, { headers: saveHeaders(extra), body: typeof song === 'string' ? song : JSON.stringify(song), ...o });

before(async () => {
  tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cozy-preview-')));
  ws = path.join(tmp, 'project');
  outside = path.join(tmp, 'outside');
  fs.mkdirSync(ws); fs.mkdirSync(outside);
  put('songs/walk.json', JSON.stringify(SONG, null, 1));
  put('songs/other.json', JSON.stringify(small('other'), null, 1));
  put('songs/gen.json', JSON.stringify(small('generated'), null, 1));
  put('songs/gen.gen.js', '// a generator\n');
  put('songs/adaptive.json', JSON.stringify({ ...small('adaptive one'), adaptive: { layers: [{ name: 'a', channels: [0], above: 0 }], sections: { s: [0, 0] }, loop: 's' } }));
  put('build/walk.it', DEMO_IT);
  put('build/walk.cozy.json', JSON.stringify({ layers: [], sections: {} }));
  put('samples/tone.wav', wav());
  put('notes.txt', 'not served');
  put('package.json', JSON.stringify({ name: 'x' }));
  put('.hidden/secret.json', JSON.stringify(small('hidden')));
  put('node_modules/dep/song.json', JSON.stringify(small('dependency')));
  fs.writeFileSync(path.join(outside, 'secret.json'), JSON.stringify(small('outside')));
  fs.symlinkSync(path.join(outside, 'secret.json'), path.join(ws, 'out.json'));
  fs.symlinkSync(outside, path.join(ws, 'linkdir'));
  p = await startPreview({ root: ws, port: 0 });
});
after(async () => {
  await p?.close();
  if (tmp) fs.rmSync(tmp, { recursive: true, force: true });
});

describe('cozy-preview: what it serves', () => {
  test('binds 127.0.0.1 only, on the port it reports', async () => {
    assert.equal(p.server.address().address, '127.0.0.1');
    assert.equal(p.server.address().family, 'IPv4');
    assert.match(p.url, new RegExp(`^http://127\\.0\\.0\\.1:${p.port}/\\?token=[\\w-]{43}$`));
    const refused = (host) => new Promise((resolve) => {
      const s = net.connect({ host, port: p.port });
      s.on('connect', () => { s.destroy(); resolve(false); });
      s.on('error', () => resolve(true));
    });
    const others = Object.values(os.networkInterfaces()).flat().filter((i) => !i.internal && i.family === 'IPv4').map((i) => i.address);
    for (const host of [...others, '::1']) assert.ok(await refused(host), `nothing answers on ${host}:${p.port}`);
  });

  test('the tracker page and everything it imports load, with the right types', async () => {
    const page = await get('/player/', { token: false });
    assert.equal(page.status, 200);
    assert.equal(page.headers['content-type'], 'text/html; charset=utf-8');
    assert.match(page.text, /<meta name="cozy-preview" content="\/__cozy\/hello" data-prefix="\/project\/">/);
    // The page's inline script runs by its hash and nothing else inline does.
    const csp = page.headers['content-security-policy'];
    assert.ok(csp.includes(scriptHash(inlineScript(page.text))), csp);
    const scriptSrc = csp.split(';').map((d) => d.trim().split(/\s+/)).find((d) => d[0] === 'script-src');
    assert.deepEqual(scriptSrc.filter((v) => !/^'sha256-/.test(v)), ['script-src', "'self'", "'wasm-unsafe-eval'"]);
    // Walk the imports with the tests' own scanner, fetching each.
    const seen = new Map([['/player/index.html', 'text/html; charset=utf-8']]);
    const queue = [['/player/index.html', inlineScript(page.text)]];
    while (queue.length) {
      const [from, source] = queue.shift();
      const toks = jsTokens(source);
      const specs = [];
      toks.forEach((t, i) => {
        if (t.t !== 'str' || !/^\.{1,2}\//.test(t.v)) return;
        const prev = toks[i - 1], before = toks[i - 2];
        const fromImport = prev?.t === 'id' && prev.v === 'from' || prev?.t === 'id' && prev.v === 'import'
          || prev?.v === '(' && before?.v === 'import';
        const urlCall = prev?.v === '(' && before?.v === 'URL' && toks[i + 1]?.v === ',' && toks[i + 2]?.v === 'import';
        if (fromImport || urlCall) specs.push(t.v);
      });
      for (const spec of specs) {
        const url = new URL(spec, `http://x${from}`).pathname;
        if (seen.has(url)) continue;
        const r = await get(url, { token: false });
        assert.equal(r.status, 200, `${url} (imported by ${from})`);
        seen.set(url, r.headers['content-type']);
        if (url.endsWith('.js')) { assert.equal(r.headers['content-type'], 'text/javascript; charset=utf-8', url); queue.push([url, r.text]); }
        if (url.endsWith('.wasm')) assert.equal(r.headers['content-type'], 'application/wasm', url);
      }
    }
    assert.ok(seen.has('/player/vendor/chiptune3/libopenmpt.worklet.js') && seen.has('/player/vendor/crsid/crsid.wasm') && seen.has('/player/sid-worklet.js'));
    // The server's allowlist is exactly that graph, plus the SID driver sources.
    assert.deepEqual([...packageFiles().keys()].sort(), [...seen.keys(), '/sid/driver.s', '/sid/voice.s'].sort());
    for (const f of ['driver.s', 'voice.s']) {
      const r = await get(`/project/sid/${f}`);
      assert.equal(r.status, 200);
      assert.equal(r.text, fs.readFileSync(path.join(ROOT, 'sid', f), 'utf8'));
    }
  });

  test('every response: no-store, nosniff, a strict CSP, no CORS', async () => {
    for (const target of ['/player/tracker.js', '/', '/project/songs/walk.json', '/nothing', '/project/notes.txt']) {
      const r = await get(target, { headers: { Origin: `http://127.0.0.1:${p.port}` } });
      assert.equal(r.headers['cache-control'], 'no-store', target);
      assert.equal(r.headers['x-content-type-options'], 'nosniff', target);
      assert.match(r.headers['content-security-policy'], /default-src 'none'.*frame-ancestors 'none'/, target);
      assert.ok(!Object.keys(r.headers).some((k) => k.startsWith('access-control-')), target);
    }
  });

  test('the index lists the songs and modules, with titles and whether each is adaptive', async () => {
    const r = await get('/');
    assert.equal(r.status, 200);
    for (const rel of ['songs/walk.json', 'songs/other.json', 'songs/adaptive.json', 'build/walk.it'])
      assert.ok(r.text.includes(`href="/player/?song=/project/${rel}"`), rel);
    assert.match(r.text, /Lantern Walk/);
    assert.match(r.text, /songs\/adaptive\.json<\/a><\/td><td>adaptive one<\/td><td>song<\/td><td><span class="tag">adaptive/);
    assert.match(r.text, /build\/walk\.it<\/a><\/td><td>.*<\/td><td>module<\/td><td><span class="tag">adaptive/);
    for (const not of ['package.json', 'walk.cozy.json', 'secret', 'dependency', 'notes.txt', 'out.json', 'linkdir'])
      assert.ok(!r.text.includes(not), `${not} is not listed`);
  });

  test('a song, a module, a manifest and a WAV are served; HEAD and ranges', async () => {
    const song = await get('/project/songs/walk.json');
    assert.equal(song.status, 200);
    assert.equal(song.headers['content-type'], 'application/json; charset=utf-8');
    assert.deepEqual(JSON.parse(song.text), SONG);
    const mod = await get('/project/build/walk.it');
    assert.equal(mod.status, 200);
    assert.deepEqual(mod.body, DEMO_IT);
    assert.equal((await get('/project/build/walk.cozy.json')).status, 200);
    const head = await request('HEAD', '/project/samples/tone.wav');
    assert.equal(head.status, 200);
    assert.equal(head.headers['content-type'], 'audio/wav');
    assert.equal(head.headers['accept-ranges'], 'bytes');
    assert.equal(Number(head.headers['content-length']), wav().length);
    assert.equal(head.body.length, 0);
    const part = await get('/project/samples/tone.wav', { headers: { Range: 'bytes=4-11' } });
    assert.equal(part.status, 206);
    assert.equal(part.headers['content-range'], `bytes 4-11/${wav().length}`);
    assert.deepEqual(part.body, wav().subarray(4, 12));
    const tail = await get('/project/samples/tone.wav', { headers: { Range: 'bytes=-4' } });
    assert.deepEqual(tail.body, wav().subarray(-4));
    assert.equal((await get('/project/samples/tone.wav', { headers: { Range: 'bytes=999999-' } })).status, 416);
  });

  test('traversal, encoded slashes, absolute paths, symlinks out, dot files and unlisted package files are refused', async () => {
    const targets = ['/project/../package.json', '/project/songs/../../tests/preview.test.js', '/project/%2e%2e/outside/secret.json',
      '/project/songs%2Fwalk.json', '/project/%2Fetc%2Fpasswd', '/project//etc/passwd', '/project/%5c..%5cpackage.json',
      '//etc/passwd', '/player/../package.json', '/player/%2e%2e/package.json', '/project/out.json', '/project/linkdir/secret.json',
      '/project/.hidden/secret.json', '/project/notes.txt', '/project/songs/gen.gen.js', '/project/node_modules/../notes.txt',
      '/package.json', '/.git/config', '/.claude-plugin/plugin.json', '/tests/preview.test.js', '/docs/preview.md',
      '/tools/mcp-server.js', '/tools/preview-server.js', '/player/vendor/chiptune3/LICENSE', '/songs/lantern_walk.json',
      '/player/', '/project/', '/project/songs/', '/sid/driver.s', '/project/sid/other.s', '/project/sid/driver.s%00'];
    for (const t of targets) {
      const r = await get(t);
      if (t === '/player/') { assert.equal(r.status, 200); continue; }
      assert.ok(r.status >= 400 && r.status < 500, `${t}: ${r.status}`);
      assert.ok(!r.text.includes('outside') && !r.text.includes('"name":"x"'), t);
    }
  });

  test('a wrong Host is refused (DNS rebinding); localhost on the same port is not', async () => {
    for (const host of ['evil.example', `evil.example:${p.port}`, '127.0.0.1', `127.0.0.1:${p.port + 1}`, `[::1]:${p.port}`, `127.0.0.2:${p.port}`, null]) {
      const r = await get('/player/', { host });
      assert.equal(r.status, host === null ? 400 : 403, String(host)); // Node itself refuses an HTTP/1.1 request without Host
    }
    assert.equal((await get('/player/', { host: `localhost:${p.port}` })).status, 200);
    assert.equal((await get('/project/songs/walk.json', { host: `localhost:${p.port}`, headers: { Origin: `http://localhost:${p.port}` } })).status, 200);
  });

  test('a foreign Origin, or a request another site started, is refused', async () => {
    for (const origin of ['https://evil.example', 'null', `http://localhost:${p.port}`, `http://127.0.0.1:${p.port + 1}`]) {
      assert.equal((await get('/project/songs/walk.json', { headers: { Origin: origin } })).status, 403, origin);
      assert.equal((await putSong('songs/fresh-origin.json', small('x'), { Origin: origin })).status, 403, origin);
    }
    assert.ok(!fs.existsSync(path.join(ws, 'songs/fresh-origin.json')));
    for (const site of ['cross-site', 'same-site']) {
      assert.equal((await get('/project/songs/walk.json', { headers: { 'Sec-Fetch-Site': site, 'Sec-Fetch-Mode': 'no-cors' } })).status, 403, site);
      assert.equal((await get('/__cozy/hello', { headers: { 'Sec-Fetch-Site': site } })).status, 403, site);
      // A navigation to the page from anywhere is fine: it reads nothing without the token.
      assert.equal((await get('/player/', { headers: { 'Sec-Fetch-Site': site, 'Sec-Fetch-Mode': 'navigate' }, token: false })).status, 200, site);
    }
    assert.equal((await get('/project/songs/walk.json', { headers: { 'Sec-Fetch-Site': 'same-origin' } })).status, 200);
  });

  test('the workspace, the probe and the index need the token; the first navigation sets it as a strict cookie', async () => {
    for (const cookie of [undefined, `${p.cookieName}=wrong`, `${p.cookieName}=${p.token}x`, `cozy_preview_1=${p.token}`]) {
      const o = { token: false, headers: cookie ? { Cookie: cookie } : {} };
      assert.equal((await get('/project/songs/walk.json', o)).status, 403, cookie);
      assert.equal((await get('/__cozy/hello', o)).status, 403, cookie);
      assert.equal((await get('/', o)).status, 403, cookie);
      assert.equal((await putSong('songs/fresh-token.json', small('x'), {}, o)).status, 403, cookie);
    }
    assert.ok(!fs.existsSync(path.join(ws, 'songs/fresh-token.json')));
    // The token is not taken from the URL anywhere but the first navigation.
    assert.equal((await get(`/project/songs/walk.json?token=${p.token}`, { token: false })).status, 403);
    assert.equal((await get('/?token=wrong', { token: false })).status, 403);
    const first = await get(`/?token=${p.token}`, { token: false });
    assert.equal(first.status, 200);
    assert.deepEqual(first.headers['set-cookie'], [`${p.cookieName}=${p.token}; Path=/; HttpOnly; SameSite=Strict`]);
    assert.match(first.text, /<meta http-equiv="refresh" content="0; url=\/">/);
    assert.ok(!first.text.includes(p.token), 'the page it leaves for carries no token');
    assert.equal(first.headers['referrer-policy'], 'no-referrer');
    const hello = await get('/__cozy/hello');
    assert.deepEqual(JSON.parse(hello.text), { preview: 1, prefix: '/project/', workspace: 'project' });
  });

  test('malformed requests get 4xx and the server keeps answering', async () => {
    for (const t of ['/%', '/project/%', '/project/%E0%A4%A', '/player/%zz', '/project/songs/walk.json%', '/%00', '/player/\\..\\package.json'])
      assert.ok((await get(t)).status >= 400 && (await get(t)).status < 500, t);
    for (const line of ['GET * HTTP/1.1', 'GET http://evil.example/ HTTP/1.1', 'GET nothing HTTP/1.1', 'BREW / HTTP/1.1', 'GET /\x01 HTTP/1.1']) {
      const reply = await new Promise((resolve) => {
        const s = net.connect({ host: '127.0.0.1', port: p.port });
        let out = '';
        s.on('data', (d) => { out += d; });
        s.on('close', () => resolve(out));
        s.on('error', () => resolve(out));
        s.end(`${line}\r\nHost: 127.0.0.1:${p.port}\r\nConnection: close\r\n\r\n`);
      });
      assert.match(reply, /^HTTP\/1\.1 4\d\d /, line);
    }
    const big = await get('/player/', { headers: { 'X-Pad': 'a'.repeat(PREVIEW_LIMITS.maxHeaderBytes + 10) } }).catch(() => ({ status: 431 }));
    assert.equal(big.status, 431);
    for (const m of ['DELETE', 'POST', 'OPTIONS', 'PATCH']) {
      const r = await request(m, '/project/songs/other.json', { headers: saveHeaders() });
      assert.equal(r.status, 405, m);
      assert.ok(!Object.keys(r.headers).some((k) => k.startsWith('access-control-')), m);
    }
    assert.ok(fs.existsSync(path.join(ws, 'songs/other.json')));
    assert.equal((await get('/player/tracker.js')).status, 200);
  });
});

describe('cozy-preview: saving', () => {
  test('refused saves change nothing', async () => {
    const before = fs.readFileSync(path.join(ws, 'songs/other.json'));
    await get('/project/songs/walk.json'); // opened: the one existing file a save may replace
    const cases = [
      ['no custom header', () => request('PUT', '/project/songs/walk.json', { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(SONG) }), 403],
      ['a form\'s content type', () => request('PUT', '/project/songs/walk.json', { headers: { 'Content-Type': 'text/plain', 'X-Cozy-Preview': 'save' }, body: JSON.stringify(SONG) }), 415],
      ['not JSON', () => putSong('songs/new-a.json', '{"title": '), 400],
      ['not an object', () => putSong('songs/new-b.json', '[1, 2]'), 422],
      ['an invalid song', () => putSong('songs/new-c.json', { title: 'x', samples: [], patterns: 'no', order: [] }), 422],
      ['a .txt path', () => putSong('notes.txt', small('x')), 400],
      ['a .cozy.json path', () => putSong('build/walk.cozy.json', small('x')), 400],
      ['an existing file that was not opened', () => putSong('songs/other.json', small('replaced')), 409],
      ['a song with a generator', () => putSong('songs/gen.json', small('replaced')), 409],
      ['a new file through a symlinked directory', () => putSong('linkdir/new.json', small('x')), 403],
      ['a symlink to a file outside', () => putSong('out.json', small('x')), 403],
      ['a dot directory', () => putSong('.hidden/new.json', small('x')), 404],
      ['traversal', () => putSong('../outside/new.json', small('x')), 405], // the URL is /outside/new.json: not the workspace
      ['a declared body over the limit', () => request('PUT', '/project/songs/big.json', { headers: saveHeaders({ 'Content-Length': String(PREVIEW_LIMITS.maxBodyBytes + 1) }),
        raw: (req) => { req.on('error', () => {}); req.end(); } }), 413],
    ];
    for (const [what, send, status] of cases) {
      const r = await send();
      assert.equal(r.status, status, `${what}: ${r.text}`);
    }
    const gen = await putSong('songs/gen.json', small('replaced'));
    assert.match(gen.text, /songs\/gen\.gen\.js generates songs\/gen\.json\. The generator is the song's source/);
    assert.match((await putSong('songs/new-c.json', { title: 'x', samples: [], patterns: 'no', order: [] })).text, /the song is invalid/);
    assert.deepEqual(fs.readFileSync(path.join(ws, 'songs/other.json')), before);
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(ws, 'songs/walk.json'), 'utf8')), SONG);
    assert.equal(fs.readFileSync(path.join(outside, 'secret.json'), 'utf8'), JSON.stringify(small('outside')));
    for (const f of ['songs/new-a.json', 'songs/new-b.json', 'songs/new-c.json', 'songs/big.json', 'outside/new.json']) assert.ok(!fs.existsSync(path.join(ws, f)), f);
    assert.deepEqual(fs.readdirSync(outside), ['secret.json']);
  });

  test('a body streamed past the limit is refused without being written', async () => {
    const chunk = Buffer.alloc(1024 * 1024, 32);
    const r = await request('PUT', '/project/songs/streamed.json', { headers: saveHeaders({ 'Transfer-Encoding': 'chunked' }), raw: (req) => {
      req.on('error', () => {});
      let sent = 0;
      const more = () => { while (sent <= PREVIEW_LIMITS.maxBodyBytes) { sent += chunk.length; if (!req.write(chunk)) return req.once('drain', more); } req.end(); };
      more();
    } }).catch((e) => ({ status: 413, error: e }));
    assert.equal(r.status, 413);
    assert.ok(!fs.existsSync(path.join(ws, 'songs/streamed.json')));
    assert.equal((await get('/player/')).status, 200);
  });

  test('a save replaces the opened song atomically, with its ETag; a stale one is refused', async () => {
    const file = path.join(ws, 'songs/walk.json');
    const opened = await get('/project/songs/walk.json');
    const ino = fs.statSync(file).ino;
    const edited = structuredClone(SONG);
    edited.title = 'Lantern Walk, edited';
    const ok = await putSong('songs/walk.json', edited, { 'If-Match': opened.headers.etag });
    assert.equal(ok.status, 200, ok.text);
    assert.deepEqual(JSON.parse(ok.text), { path: 'songs/walk.json', bytes: fs.statSync(file).size, created: false });
    assert.equal(fs.readFileSync(file, 'utf8'), JSON.stringify(edited, null, 1));
    assert.deepEqual(validateSong(JSON.parse(fs.readFileSync(file, 'utf8'))), []);
    assert.notEqual(fs.statSync(file).ino, ino, 'renamed into place, not written over');
    assert.deepEqual(fs.readdirSync(path.dirname(file)).filter((f) => f.startsWith('.')), [], 'no temporary file is left');
    assert.equal(ok.headers.etag, (await request('HEAD', '/project/songs/walk.json')).headers.etag);
    const stale = await putSong('songs/walk.json', SONG, { 'If-Match': opened.headers.etag });
    assert.equal(stale.status, 412);
    assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).title, 'Lantern Walk, edited');
  });

  test('a new file is created exclusively, and only once', async () => {
    const r = await putSong('build/walk.json', small('converted'), { 'If-None-Match': '*' });
    assert.equal(r.status, 201, r.text);
    assert.equal(JSON.parse(fs.readFileSync(path.join(ws, 'build/walk.json'), 'utf8')).title, 'converted');
    assert.equal((await putSong('build/walk.json', small('again'), { 'If-None-Match': '*' })).status, 412);
    assert.equal((await putSong('deep/new/dir/song.json', small('nested'))).status, 201);
    assert.equal(JSON.parse(fs.readFileSync(path.join(ws, 'deep/new/dir/song.json'), 'utf8')).title, 'nested');
  });

  test('the file\'s ETag changes when it is rewritten on disk (what the page polls)', async () => {
    const a = (await request('HEAD', '/project/songs/other.json')).headers.etag;
    assert.equal((await request('HEAD', '/project/songs/other.json')).headers.etag, a);
    const f = path.join(ws, 'songs/other.json');
    fs.writeFileSync(f + '.tmp', JSON.stringify(small('other, revised'), null, 1));
    fs.renameSync(f + '.tmp', f);
    const b = (await request('HEAD', '/project/songs/other.json')).headers.etag;
    assert.notEqual(b, a);
    fs.writeFileSync(f, JSON.stringify(small('other, revised again'), null, 1));
    assert.notEqual((await request('HEAD', '/project/songs/other.json')).headers.etag, b);
  });
});

describe('cozy-preview: a save never lands on content it did not check', () => {
  // A second server over the same workspace whose saves call `hook` just before their last check:
  // it stands in for another program (an editor, the assistant) writing at that moment.
  async function withHook(hook, fn) {
    const q = await startPreview({ root: ws, port: 0, beforeCommit: (abs) => hook(abs) });
    const ask = (method, target, headers, body) => new Promise((resolve, reject) => {
      const r = http.request({ host: '127.0.0.1', port: q.port, method, path: target, agent: false,
        headers: { Host: `127.0.0.1:${q.port}`, Cookie: `${q.cookieName}=${q.token}`, ...headers } }, (res) => {
        let b = ''; res.on('data', (d) => { b += d; }); res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, text: b }));
      });
      r.on('error', reject);
      r.end(body);
    });
    try { await fn(ask); } finally { await q.close(); }
  }
  const leftovers = (dir) => fs.readdirSync(path.join(ws, dir)).filter((f) => f.startsWith('.cozy-preview-'));

  test('an edit made between the check and the rename is kept, and the save is refused', async () => {
    put('race/edited.json', JSON.stringify(small('original'), null, 1));
    let once = true;
    await withHook((abs) => { if (once) { once = false; fs.writeFileSync(abs, JSON.stringify(small('from an editor'), null, 1)); } }, async (ask) => {
      const opened = await ask('GET', '/project/race/edited.json');
      const r = await ask('PUT', '/project/race/edited.json', saveHeaders({ 'If-Match': opened.headers.etag }), JSON.stringify(small('from the page')));
      assert.equal(r.status, 412, r.text);
      assert.match(r.text, /changed on disk/);
      assert.equal(JSON.parse(fs.readFileSync(path.join(ws, 'race/edited.json'), 'utf8')).title, 'from an editor');
      // Without If-Match too: the server compares with the version it found when the save began.
      once = true;
      const again = await ask('PUT', '/project/race/edited.json', saveHeaders(), JSON.stringify(small('from the page')));
      assert.equal(again.status, 412, again.text);
      assert.equal(JSON.parse(fs.readFileSync(path.join(ws, 'race/edited.json'), 'utf8')).title, 'from an editor');
    });
    assert.deepEqual(leftovers('race'), []);
  });

  test('a new file someone else creates first is never replaced', async () => {
    await withHook((abs) => { if (!fs.existsSync(abs)) fs.writeFileSync(abs, JSON.stringify(small('theirs'), null, 1)); }, async (ask) => {
      const r = await ask('PUT', '/project/race/new.json', saveHeaders({ 'If-None-Match': '*' }), JSON.stringify(small('ours')));
      assert.equal(r.status, 412, r.text);
      assert.match(r.text, /created meanwhile/);
    });
    assert.equal(JSON.parse(fs.readFileSync(path.join(ws, 'race/new.json'), 'utf8')).title, 'theirs');
    assert.deepEqual(leftovers('race'), []);
  });

  test('two saves of one version at once: one lands, the other is refused', async () => {
    put('race/twice.json', JSON.stringify(small('first'), null, 1));
    await get('/project/race/twice.json');
    const etag = (await request('HEAD', '/project/race/twice.json')).headers.etag;
    const [a, b] = await Promise.all(['A', 'B'].map((who) => putSong('race/twice.json', small(who), { 'If-Match': etag })));
    assert.deepEqual([a.status, b.status].sort(), [200, 412], `${a.text} / ${b.text}`);
    const winner = a.status === 200 ? 'A' : 'B';
    assert.equal(JSON.parse(fs.readFileSync(path.join(ws, 'race/twice.json'), 'utf8')).title, winner);
  });
});

describe('cozy-preview: limits', () => {
  test('a slow request is dropped, and connections past the limit are not served', async () => {
    const q = await startPreview({ root: ws, port: 0, limits: { ...PREVIEW_LIMITS, headersTimeoutMs: 300, requestTimeoutMs: 600, maxConnections: 2 } });
    try {
      const t0 = Date.now();
      const closed = await new Promise((resolve) => {
        const s = net.connect({ host: '127.0.0.1', port: q.port }, () => s.write(`GET /player/ HTTP/1.1\r\nHost: 127.0.0.1:${q.port}\r\n`));
        s.on('data', () => {});
        s.on('close', () => resolve(Date.now() - t0));
        s.on('error', () => {});
      });
      assert.ok(closed < 5000, `closed after ${closed} ms`);
      const held = await Promise.all([0, 1].map(() => new Promise((resolve) => { const s = net.connect({ host: '127.0.0.1', port: q.port }, () => resolve(s)); })));
      const third = await new Promise((resolve) => {
        const s = net.connect({ host: '127.0.0.1', port: q.port }, () => s.end(`GET /player/ HTTP/1.1\r\nHost: 127.0.0.1:${q.port}\r\n\r\n`));
        let out = '';
        s.on('data', (d) => { out += d; });
        s.on('close', () => resolve(out));
        s.on('error', () => resolve(out));
      });
      assert.equal(third, '', 'the third connection is closed unanswered');
      held.forEach((s) => s.destroy());
    } finally { await q.close(); }
  });
});

describe('cozy-preview: the command', () => {
  const cli = (args, opts = {}) => spawn(process.execPath, [path.join(ROOT, 'tools/preview.js'), ...args], { cwd: ws, stdio: ['ignore', 'pipe', 'pipe'], ...opts });
  const exit = (child) => new Promise((resolve) => child.on('close', (code) => resolve(code)));

  test('prints one line with the URL, opens the song given, and stops on SIGINT', async () => {
    const child = cli(['songs/walk.json']);
    let out = '';
    const line = await new Promise((resolve, reject) => {
      child.stdout.on('data', (d) => { out += d; if (out.includes('\n')) resolve(out); });
      child.on('close', () => reject(new Error(`exited: ${out}`)));
    });
    try {
      assert.equal(line.trim().split('\n').length, 1);
      const m = /^cozy-preview: open (http:\/\/127\.0\.0\.1:(\d+)\/\?token=([\w-]+)) /.exec(line);
      assert.ok(m, line);
      const res = await new Promise((resolve) => http.get(m[1], (r) => { let b = ''; r.on('data', (d) => { b += d; }); r.on('end', () => resolve({ r, b })); }));
      assert.match(res.b, /url=\/player\/\?song=\/project\/songs\/walk\.json"/);
    } finally { child.kill('SIGINT'); }
    assert.equal(await exit(child), 0);
  });

  test('refuses what it does not take', async () => {
    for (const args of [['--host', '0.0.0.0'], ['--port', 'x'], ['--port', '70000'], ['a.json', 'b.json'], ['notes.txt'], ['../outside/secret.json'], ['missing.json'], ['--root']]) {
      const child = cli(args);
      let err = '';
      child.stderr.on('data', (d) => { err += d; });
      assert.equal(await exit(child), 2, `${args.join(' ')}: ${err}`);
      assert.match(err, /^cozy-preview: /, args.join(' '));
    }
  });
});

// ---- the page ----

const settle = async (t) => { for (let i = 0; i < 4; i++) { await t.settled(); await flushTasks(); } };
const json = (body, init = {}) => new Response(JSON.stringify(body), { ...init, headers: { 'Content-Type': 'application/json', ...init.headers } });

/** The page in preview mode, with a fake server: files { url: { body, etag } }; saves are recorded. */
function previewPage({ files = {}, putReply, ...options } = {}) {
  const saves = [];
  const handler = (url, init = {}) => {
    const method = init.method ?? 'GET';
    if (url === '/__cozy/hello') return json({ preview: 1, prefix: '/project/', workspace: 'project' });
    const f = files[url];
    if (method === 'PUT') {
      saves.push({ url, headers: init.headers, body: init.body });
      return putReply?.(url, init) ?? new Response(JSON.stringify({ path: url, bytes: 1, created: false }), { status: 200, headers: { ETag: '"saved"' } });
    }
    if (!f) return new Response('not found', { status: 404 });
    if (method === 'HEAD') return new Response(null, { status: 200, headers: { ETag: f.etag } });
    return new Response(f.body instanceof Uint8Array ? f.body : JSON.stringify(f.body), { headers: { ETag: f.etag } });
  };
  const t = trackerPage({ search: '?muted=1', preview: true, handler, ...options });
  return { t, saves };
}

describe('the tracker page under cozy-preview', () => {
  test('on any other site nothing changes: no probe, no save control', async () => {
    const t = trackerPage({ search: '?muted=1' });
    t.serve('../songs/lantern_walk.json', SONG);
    await t.load('../songs/lantern_walk.json');
    await t.runTimers();
    assert.ok(!t.fetched.some((u) => String(u).includes('__cozy')), t.fetched.join(' '));
    assert.ok(!t.tracker.toolbar.children.some((c) => c === t.document.getElementById('previewBar')));
    assert.equal(t.document.getElementById('url').value, '../songs/lantern_walk.json');
  });

  test('save writes the open song back to its file, with its ETag, and reports it', async () => {
    const { t, saves } = previewPage({ search: '?muted=1&song=/project/songs/walk.json', files: { '/project/songs/walk.json': { body: SONG, etag: '"v1"' } } });
    await settle(t);
    const $ = (id) => t.document.getElementById(id);
    assert.equal($('previewBar').hidden, false);
    assert.ok(t.tracker.toolbar.children.includes($('previewBar')));
    assert.equal(t.tracker.doc.json.title, 'Lantern Walk');
    assert.match(t.requests.find((r) => r.url === '/__cozy/hello') ? 'probed' : '', /probed/);
    t.tracker.doc.setCell(0, 1, 0, { note: 'D-5', instrument: 0 });
    assert.ok(t.tracker.doc.dirty);
    $('previewSave').onclick();
    await settle(t);
    assert.equal(saves.length, 1);
    assert.equal(saves[0].url, '/project/songs/walk.json');
    assert.equal(saves[0].headers['X-Cozy-Preview'], 'save');
    assert.equal(saves[0].headers['If-Match'], '"v1"');
    assert.equal(JSON.parse(saves[0].body).patterns[0].channels[0]['1'].note, 'D-5');
    assert.ok(!t.tracker.doc.dirty, 'saved');
    assert.equal($('previewStatus').textContent, 'saved songs/walk.json');
    // Ctrl/Cmd+S saves the same way.
    t.tracker.doc.setCell(0, 2, 0, { note: 'E-5', instrument: 0 });
    await t.key('s', 'KeyS', { ctrlKey: true });
    await settle(t);
    assert.equal(saves.length, 2);
    assert.equal(saves[1].headers['If-Match'], '"saved"', 'the ETag the last save returned');
  });

  test('the server\'s refusal is shown, and the song stays unsaved', async () => {
    const { t } = previewPage({ search: '?muted=1&song=/project/songs/gen.json', files: { '/project/songs/gen.json': { body: small('gen'), etag: '"g"' } },
      putReply: () => new Response('not saved: songs/gen.gen.js generates songs/gen.json. The generator is the song\'s source', { status: 409 }) });
    await settle(t);
    t.tracker.doc.setCell(0, 1, 0, { note: 'D-5', instrument: 0 });
    t.document.getElementById('previewSave').onclick();
    await settle(t);
    assert.match(t.document.getElementById('previewStatus').textContent, /songs\/gen\.gen\.js generates songs\/gen\.json/);
    assert.ok(t.tracker.doc.dirty);
  });

  test('a song opened by a URL with a query saves to, and is watched at, its file\'s path', async () => {
    const file = { body: SONG, etag: '"v1"' };
    const { t, saves } = previewPage({ search: '?muted=1&song=/project/songs/walk.json?v=1#top',
      files: { '/project/songs/walk.json?v=1#top': file, '/project/songs/walk.json': file },
      putReply: (url) => (url.includes('?') || url.includes('#') ? new Response('refused: a save takes no query', { status: 400 }) : undefined) });
    await settle(t);
    assert.equal(t.tracker.doc.json.title, 'Lantern Walk');
    t.tracker.doc.setCell(0, 1, 0, { note: 'D-5', instrument: 0 });
    t.document.getElementById('previewSave').onclick();
    await settle(t);
    assert.deepEqual(saves.map((s) => s.url), ['/project/songs/walk.json']);
    assert.equal(saves[0].headers['If-Match'], '"v1"');
    assert.ok(!t.tracker.doc.dirty, t.document.getElementById('previewStatus').textContent);
    assert.equal(t.document.getElementById('previewStatus').textContent, 'saved songs/walk.json');
    await t.runTimers();
    const heads = t.requests.filter((r) => r.init?.method === 'HEAD').map((r) => r.url);
    assert.ok(heads.length && heads.every((u) => u === '/project/songs/walk.json'), heads.join(' '));
  });

  test('a change on disk shows the notice; reload asks before discarding edits', async () => {
    const files = { '/project/songs/walk.json': { body: SONG, etag: '"v1"' } };
    const { t } = previewPage({ search: '?muted=1&song=/project/songs/walk.json', files, confirmAnswer: false });
    await settle(t);
    const $ = (id) => t.document.getElementById(id);
    await t.runTimers();
    assert.ok(t.requests.some((r) => r.url === '/project/songs/walk.json' && r.init?.method === 'HEAD'), 'it polls');
    assert.notEqual($('previewNotice').hidden, false, 'unchanged: no notice');
    files['/project/songs/walk.json'] = { body: { ...SONG, title: 'Revised' }, etag: '"v2"' };
    t.tracker.doc.setCell(0, 1, 0, { note: 'D-5', instrument: 0 });
    await t.runTimers();
    assert.equal($('previewNotice').hidden, false);
    assert.equal($('previewNoticeText').textContent, 'songs/walk.json changed on disk (you have unsaved edits).');
    assert.equal(t.tracker.doc.json.title, 'Lantern Walk', 'nothing reloads by itself');
    const gets = () => t.requests.filter((r) => r.url === '/project/songs/walk.json' && !r.init).length;
    const before = gets();
    $('previewReload').onclick();
    await settle(t);
    assert.deepEqual(t.confirms, ['Discard unsaved edits?']);
    assert.equal(gets(), before, 'declined: no reload');
    assert.equal(t.tracker.doc.json.title, 'Lantern Walk');
  });

  test('reload from disk opens the new version, and the notice goes', async () => {
    const files = { '/project/songs/walk.json': { body: SONG, etag: '"v1"' } };
    const { t } = previewPage({ search: '?muted=1&song=/project/songs/walk.json', files });
    await settle(t);
    files['/project/songs/walk.json'] = { body: { ...SONG, title: 'Revised' }, etag: '"v2"' };
    await t.runTimers();
    const $ = (id) => t.document.getElementById(id);
    assert.equal($('previewNoticeText').textContent, 'songs/walk.json changed on disk.');
    $('previewReload').onclick();
    await settle(t);
    assert.equal(t.tracker.doc.json.title, 'Revised');
    assert.equal($('previewNotice').hidden, true);
    await t.runTimers();
    assert.equal($('previewNotice').hidden, true, 'the reloaded version is the one on disk');
  });

  test('a converted module saves as a new .json beside it, under the name the user confirms', async () => {
    const it = new Uint8Array(DEMO_IT.buffer, DEMO_IT.byteOffset, DEMO_IT.length).slice();
    const { t, saves } = previewPage({ search: '?muted=1&song=/project/build/walk.it', files: { '/project/build/walk.it': { body: it, etag: '"m"' } },
      promptAnswer: (text, value) => value, putReply: (url) => new Response(JSON.stringify({ path: url, created: true }), { status: 201, headers: { ETag: '"new"' } }) });
    await settle(t);
    assert.ok(!t.tracker.doc);
    assert.equal(await t.tracker.convertModule(), true);
    await settle(t);
    t.document.getElementById('previewSave').onclick();
    await settle(t);
    assert.deepEqual(t.prompts.map((x) => x.value), ['build/walk.json']);
    assert.equal(saves.length, 1);
    assert.equal(saves[0].url, '/project/build/walk.json');
    assert.equal(saves[0].headers['If-None-Match'], '*', 'a new file, never over an existing one');
    assert.deepEqual(validateSong(JSON.parse(saves[0].body)), []);
    assert.ok(!t.tracker.doc.dirty);
    assert.match(t.replaced.at(-1), /\?muted=1&song=\/project\/build\/walk\.json$/);
    assert.equal(t.document.getElementById('url').value, '/project/build/walk.json');
    // Saved again, it goes to that file.
    t.tracker.doc.setCell(0, 1, 0, { note: 'D-5', instrument: 0 });
    t.document.getElementById('previewSave').onclick();
    await settle(t);
    assert.equal(saves[1].url, '/project/build/walk.json');
    assert.equal(saves[1].headers['If-Match'], '"new"');
    assert.equal(t.prompts.length, 1);
  });

  test('no song opens while a save is in flight, and a save stays with the song it was started for', async () => {
    const files = { '/project/songs/a.json': { body: small('A'), etag: '"a1"' }, '/project/songs/b.json': { body: small('B'), etag: '"b1"' } };
    const held = [];
    const { t, saves } = previewPage({ search: '?muted=1&song=/project/songs/a.json', files, promptAnswer: 'songs/a_copy.json',
      putReply: () => { const d = deferred(); held.push(d); return d.promise; } });
    await settle(t);
    const $ = (id) => t.document.getElementById(id);
    const docA = t.tracker.doc;
    $('previewSaveAs').onclick(); // "save as" A: its answer is held
    await settle(t);
    assert.equal(held.length, 1);
    await t.load('/project/songs/b.json'); // refused while the save is in flight
    assert.equal(t.tracker.doc, docA);
    assert.match($('previewStatus').textContent, /a save is in progress/);
    assert.ok(!t.requests.some((r) => r.url === '/project/songs/b.json'));
    // Something else opens B meanwhile (the tracker's own path): the save's answer is then A's alone.
    await t.tracker.load(small('B elsewhere'), { name: 'b.json' });
    await settle(t);
    const docB = t.tracker.doc;
    assert.notEqual(docB, docA);
    held[0].resolve(new Response(JSON.stringify({ created: true }), { status: 201, headers: { ETag: '"copy"' } }));
    await settle(t);
    assert.ok(!t.replaced.some((u) => u.includes('a_copy')), 'the address bar never names A\'s copy for B');
    // B saved now is not written to A's copy: it has no file of its own yet, so it asks for a name.
    t.document.getElementById('previewSave').onclick();
    await settle(t);
    assert.equal(t.prompts.length, 2, 'B asks for its own name');
    // And A's ordinary saves keep A's ETag across a switch of songs.
    const page = previewPage({ search: '?muted=1&song=/project/songs/a.json', files: { ...files } });
    await settle(page.t);
    page.t.document.getElementById('previewSave').onclick();
    await settle(page.t);
    page.t.serve('/project/songs/b.json', small('B'));
    await page.t.load('/project/songs/b.json');
    await settle(page.t);
    page.t.document.getElementById('previewSave').onclick();
    await settle(page.t);
    assert.deepEqual(page.saves.map((x) => [x.url, x.headers['If-Match']]), [['/project/songs/a.json', '"a1"'], ['/project/songs/b.json', '"b1"']]);
    assert.equal(saves.length, 2);
    assert.equal(saves[1].headers['If-None-Match'], '*', 'as a new file, which the server never puts over A\'s copy');
  });

  test('a superseded load never lends its ETag to the content that opened', async () => {
    const answers = [];
    let n = 0;
    const handler = (url, init = {}) => {
      if (url === '/__cozy/hello') return json({ preview: 1, prefix: '/project/', workspace: 'project' });
      if (init.method === 'PUT') { answers.push(init.headers); return new Response('{}', { status: 200, headers: { ETag: '"saved"' } }); }
      if (url !== '/project/songs/a.json' || init.method === 'HEAD') return new Response(null, { status: 200, headers: { ETag: '"v1"' } });
      const d = deferred();
      (n++ === 0 ? (first = d) : (second = d));
      return d.promise;
    };
    let first, second;
    const t = trackerPage({ search: '?muted=1', preview: true, handler });
    await settle(t);
    t.document.getElementById('url').value = '/project/songs/a.json';
    t.document.getElementById('loadUrl').onclick(); // the first load (superseded below)
    t.document.getElementById('loadUrl').onclick(); // the second, newest load
    await settle(t);
    t.holdCompiles(true);
    second.resolve(new Response(JSON.stringify(small('old')), { headers: { ETag: '"v1"' } })); // the newest load reads the old version…
    await settle(t);
    first.resolve(new Response(JSON.stringify(small('new')), { headers: { ETag: '"v2"' } })); // …and the superseded one the new
    await settle(t);
    for (const c of t.compileRequests) c.release();
    await settle(t);
    assert.equal(t.tracker.doc.json.title, 'old');
    t.document.getElementById('previewSave').onclick();
    await settle(t);
    assert.equal(answers.length, 1);
    assert.equal(answers[0]['If-Match'], '"v1"', 'the ETag of the response whose content opened');
  });

  test('without the token the page says so and offers no save', async () => {
    const t = trackerPage({ search: '?muted=1', preview: true, handler: (url) => (url === '/__cozy/hello' ? new Response('refused', { status: 403 }) : undefined) });
    await settle(t);
    const $ = (id) => t.document.getElementById(id);
    assert.equal($('previewBar').hidden, false);
    assert.equal($('previewSave').hidden, true);
    assert.match($('previewStatus').textContent, /without the preview's token/);
    assert.equal($('url').value, '', 'the site\'s example song is not offered');
  });
});

test('the token is 256 bits from a CSPRNG, new each run', async () => {
  const q = await startPreview({ root: ws, port: 0 });
  try {
    assert.notEqual(q.token, p.token);
    assert.equal(Buffer.from(q.token, 'base64url').length, 32);
    assert.notEqual(q.cookieName, p.cookieName);
  } finally { await q.close(); }
  assert.ok(crypto.timingSafeEqual);
});
