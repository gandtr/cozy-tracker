// The embed player (embed/): its address handling and display logic (embed/embed-core.js), and
// static checks on the page and its script: the content security policy, no dialogs, storage,
// forms or HTML sinks, text contrast in both themes, reduced motion. Nothing here plays audio or
// renders the page; tests/pages-a11y.test.js holds the site-wide checks.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {
  songUrl, readParams, cleanTitle, fileName, kindOfPath, looksLikeJson, displayTitle, formatTime, seekText,
  trackerHref, siteRoot, cellParts, emptyField, rowWindow, transport, fetchError, engineError, drawable, MAX_URL_LENGTH, MAX_TITLE_LENGTH,
} from '../embed/embed-core.js';
import { contrast, channelColor } from '../player/mcp-app/theme.js';
import { cellString, gridFromSong, EMPTY_CELL } from '../player/pattern-grid.js';

const read = (path) => fs.readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');
const PAGE = 'https://tracker.coze.org/embed/?song=x';

test('a relative song URL resolves against the embed page, and its kind comes from the path', () => {
  assert.deepEqual(songUrl('../demos/night_bus.it', PAGE), { ok: true, href: 'https://tracker.coze.org/demos/night_bus.it', name: 'night_bus.it', kind: 'module' });
  assert.equal(songUrl('https://example.com/a/b/song.json?v=2#frag', PAGE).href, 'https://example.com/a/b/song.json?v=2', 'the fragment is dropped');
  assert.equal(songUrl('https://example.com/a/b/song.json?v=2', PAGE).kind, 'song');
  assert.equal(songUrl('https://example.com/tune.SID', PAGE).kind, 'module');
  assert.equal(songUrl('https://example.com/download?id=3', PAGE).kind, 'module', 'a name without an extension is tried as a module');
  assert.equal(songUrl('http://localhost:8123/demos/a.it', PAGE).ok, true, 'http is allowed (local servers)');
  assert.equal(songUrl('//example.com/a.it', PAGE).href, 'https://example.com/a.it');
});

test('song URLs that are not http(s), carry credentials, are too long or name a manifest are refused', () => {
  for (const bad of ['javascript:alert(1)', 'JaVaScRiPt:alert(1)', 'data:audio/x-it;base64,AAAA', 'file:///etc/passwd', 'blob:https://x/1', 'ftp://example.com/a.it', 'about:blank']) {
    const r = songUrl(bad, PAGE);
    assert.equal(r.ok, false, bad);
    assert.match(r.error, /http or https/);
  }
  assert.match(songUrl('https://user:pw@example.com/a.it', PAGE).error, /user name or password/);
  assert.match(songUrl(`https://example.com/${'a'.repeat(MAX_URL_LENGTH)}.it`, PAGE).error, /longer than/);
  assert.match(songUrl('https://example.com/song.cozy.json', PAGE).error, /build manifest/);
  assert.match(songUrl('', PAGE).error, /No song given/);
  assert.match(songUrl(null, PAGE).error, /No song given/);
  assert.match(songUrl('http://[::1', PAGE).error, /not a URL/);
  // A relative URL on a page opened from disk resolves to file: and is refused too.
  assert.equal(songUrl('song.it', 'file:///Users/x/embed/index.html').ok, false);
});

test('the page parameters: theme, muted and the title, cleaned', () => {
  const p = readParams('?song=../demos/a.it&title=%20Night%20%20Bus%20&theme=light&muted=1', PAGE);
  assert.equal(p.song.ok, true);
  assert.equal(p.title, 'Night Bus');
  assert.equal(p.theme, 'light');
  assert.equal(p.muted, true);
  const q = readParams('?song=a.it&theme=purple&muted=true', PAGE);
  assert.equal(q.theme, 'auto');
  assert.equal(q.muted, false, 'only muted=1');
  assert.equal(q.title, null);
});

test('titles lose control and bidi-override characters and are cut', () => {
  assert.equal(cleanTitle('a\u0000b\u202ec\u2066d\nnew'), 'a b c d new');
  assert.equal(cleanTitle('   '), null);
  assert.equal(cleanTitle(42), null);
  const long = cleanTitle('x'.repeat(500));
  assert.equal(long.length, MAX_TITLE_LENGTH);
  assert.ok(long.endsWith('…'));
  // Markup stays text: the page writes titles with textContent only.
  assert.equal(cleanTitle('"><script>alert(1)</script>'), '"><script>alert(1)</script>');
});

test('the file name is decoded when it decodes, and kept as written when it does not', () => {
  assert.equal(fileName('https://x.org/a/Night%20Bus.it'), 'Night Bus.it');
  assert.equal(fileName('https://x.org/a/bad%E0%A4%A.it'), 'bad%E0%A4%A.it');
  assert.equal(fileName('https://x.org/'), '');
  assert.equal(fileName('not a url'), '');
  assert.equal(kindOfPath('/a/B.JSON'), 'song');
  assert.equal(kindOfPath('/a/b.Cozy.Json'), 'manifest');
});

test('the shown title: the address, else the song\'s own, else the file name', () => {
  assert.equal(displayTitle({ param: 'Mine', own: 'Module', name: 'a.it' }), 'Mine');
  assert.equal(displayTitle({ own: ' Module\u0000 ', name: 'a.it' }), 'Module');
  assert.equal(displayTitle({ own: '', name: 'a.it' }), 'a.it');
  assert.equal(displayTitle({}), 'Untitled song');
});

test('JSON is told from a module by its first non-space byte', () => {
  const bytes = (s) => new TextEncoder().encode(s);
  assert.equal(looksLikeJson(bytes(' \n {"title":1}')), true);
  assert.equal(looksLikeJson(bytes('\ufeff{"a":1}')), true, 'a byte order mark');
  assert.equal(looksLikeJson(bytes('IMPM')), false);
  assert.equal(looksLikeJson(new Uint8Array(0)), false);
});

test('times, the seek slider\'s words and the transport button', () => {
  assert.equal(formatTime(0), '0:00');
  assert.equal(formatTime(102.9), '1:42');
  assert.equal(formatTime(3725), '1:02:05');
  assert.equal(formatTime(NaN), '-:--');
  assert.equal(formatTime(-1), '-:--');
  assert.equal(seekText(12, 102), '0:12 of 1:42');
  assert.equal(seekText(12, NaN), '0:12');
  assert.deepEqual(transport('idle'), { label: 'Play', text: 'Play', pressed: false, busy: false });
  assert.deepEqual(transport('error'), transport('idle'));
  assert.equal(transport('loading').busy, true);
  assert.equal(transport('loading').label, 'Stop', 'a click while loading cancels');
  assert.equal(transport('playing').pressed, true);
});

test('the tracker link carries the song URL as one encoded query value, and nothing else from the address', () => {
  const hostile = 'https://example.com/a.it?x=1&song=../evil#"><script>';
  const href = trackerHref(hostile, PAGE);
  assert.equal(href, `https://tracker.coze.org/player/?song=${encodeURIComponent(hostile)}`);
  const u = new URL(href);
  assert.deepEqual([...u.searchParams.keys()], ['song']);
  assert.equal(u.searchParams.get('song'), hostile);
  assert.equal(u.hash, '');
  assert.equal(trackerHref(null, PAGE), 'https://tracker.coze.org/player/');
  assert.equal(trackerHref('https://x/a.it', 'http://localhost:8123/sub/embed/?song=a'), 'http://localhost:8123/sub/player/?song=https%3A%2F%2Fx%2Fa.it');
  assert.equal(siteRoot('http://localhost:8123/sub/embed/?song=a'), 'http://localhost:8123/sub/');
});

test('cells split into note, instrument, volume and effect, the way the pattern grid writes them', () => {
  const cell = cellString({ note: 'C-5', instrument: 0, vol: 'v48', fx: 'J37' });
  assert.deepEqual(cellParts(cell), ['C-5', '01', 'v30', 'J37']);
  const [n, i, v, f] = cellParts(cell);
  assert.equal(`${n} ${i}${v} ${f}`, cell, 'the parts make the cell again');
  assert.deepEqual(cellParts(EMPTY_CELL), ['...', '..', ' ..', '...']);
  assert.deepEqual(cellParts(undefined), cellParts(EMPTY_CELL), 'a missing cell is empty');
  assert.ok(emptyField(' ..') && emptyField('...') && !emptyField('C-5'));
});

test('a song JSON is drawn before Play only when its sizes are the format\'s', () => {
  const song = JSON.parse(read('songs/demo.json'));
  assert.equal(drawable(song), true);
  const grid = gridFromSong(song);
  assert.ok(grid.patterns[grid.orders[0].pat].rows[0].every((c) => c.length === 13), 'and its first row is cells');
  const pattern = { rows: 16, channels: [[]] };
  assert.equal(drawable({ patterns: [pattern], order: [0] }), true);
  assert.equal(drawable({ patterns: [pattern], order: [0], channelnames: { 0: 'lead', note: 'x' } }), true);
  for (const bad of [
    null, [], {}, { patterns: [], order: [] }, { patterns: [pattern] }, { patterns: [pattern], order: [] },
    { patterns: [pattern], order: [1] }, { patterns: [pattern], order: [0.5] }, { patterns: [pattern], order: ['0'] },
    { patterns: [{ rows: 1e9, channels: [[]] }], order: [0] }, { patterns: [{ rows: 0, channels: [[]] }], order: [0] },
    { patterns: [{ rows: 16, channels: new Array(65).fill([]) }], order: [0] }, { patterns: [{ rows: 16 }], order: [0] },
    { patterns: [null], order: [0] }, { patterns: new Array(255).fill(pattern), order: [0] },
    { patterns: [pattern], order: [0], channelnames: { 4000000000: 'far' } }, { patterns: [pattern], order: [0], channelnames: 'lead' },
  ]) assert.equal(drawable(bad), false, JSON.stringify(bad)?.slice(0, 80));
});

test('the row window centres the playing row and blanks what runs past the pattern', () => {
  assert.deepEqual(rowWindow(64, 0, 2), [-1, -1, 0, 1, 2]);
  assert.deepEqual(rowWindow(64, 63, 2), [61, 62, 63, -1, -1]);
  assert.deepEqual(rowWindow(4, 1, 3), [-1, -1, 0, 1, 2, 3, -1]);
  assert.equal(rowWindow(0, 0, 16).length, 33);
});

test('fetch failures and engine errors in words', () => {
  assert.equal(fetchError(new Error('HTTP 404'), 'https://x.org/a.it'), 'The song host answered HTTP 404.');
  assert.match(fetchError(new Error('module is larger than 64 MiB'), 'https://x.org/a.it'), /too large/);
  assert.match(fetchError(new TypeError('Failed to fetch'), 'https://x.org/a.it'), /x\.org.*CORS/);
  assert.match(engineError('ptr'), /could not read this file/);
  assert.match(engineError('Init'), /did not start/);
});

// ---------- the page and its script ----------
const html = read('embed/index.html');
const scripts = { 'embed/embed.js': read('embed/embed.js'), 'embed/embed-core.js': read('embed/embed-core.js'), 'embed/boot.js': read('embed/boot.js') };
const code = (s) => s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/[^\n]*/g, '$1');

test('the page has a strict content security policy and no inline script', () => {
  const csp = /http-equiv="Content-Security-Policy" content="([^"]+)"/.exec(html)?.[1];
  assert.ok(csp, 'a CSP meta tag');
  const rules = Object.fromEntries(csp.split(';').map((r) => r.trim().split(/\s+/)).map(([k, ...v]) => [k, v]));
  assert.deepEqual(rules['default-src'], ["'none'"]);
  assert.deepEqual(rules['script-src'], ["'self'", "'wasm-unsafe-eval'"]);
  assert.deepEqual(rules['img-src'], ["'self'"]);
  assert.deepEqual(rules['font-src'], ["'self'"]);
  assert.deepEqual(rules['media-src'], ['blob:'], 'only the silent track the player makes itself');
  assert.deepEqual(rules['form-action'], ["'none'"]);
  assert.ok(!csp.includes("'unsafe-eval'") && !/script-src[^;]*unsafe-inline/.test(csp));
  for (const m of html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/g)) {
    assert.match(m[1], /\bsrc="/, 'every script is a file');
    assert.equal(m[2].trim(), '');
  }
  assert.match(html, /<meta name="referrer" content="no-referrer">/);
  assert.doesNotMatch(html, /<form\b/);
  // Every outside reference is to the site's own files.
  for (const m of html.matchAll(/\b(?:href|src)="([^"]+)"/g)) assert.doesNotMatch(m[1], /^(?:[a-z]+:)?\/\//i, m[1]);
  for (const m of html.matchAll(/url\("([^"]+)"\)/g)) assert.match(m[1], /^\.\.\/assets\/fonts\//);
});

test('the scripts use no dialogs, storage, cookies, HTML sinks or top-level navigation', () => {
  for (const [name, source] of Object.entries(scripts)) {
    const c = code(source);
    for (const [what, re] of [
      ['innerHTML', /\.(?:inner|outer)HTML\b|insertAdjacentHTML|document\.write/], ['a dialog', /\b(?:alert|confirm|prompt)\s*\(/],
      ['storage', /\b(?:localStorage|sessionStorage|indexedDB)\b/], ['cookies', /document\.cookie/],
      ['a new window', /window\.open\s*\(/], ['top-level navigation', /\b(?:top|parent)\.location|location\.(?:assign|replace|href\s*=)/],
      ['eval', /\beval\s*\(|new Function\s*\(/], ['postMessage to the parent', /\bparent\.postMessage/],
    ]) assert.doesNotMatch(c, re, `${name} uses ${what}`);
  }
  // The one URL the page writes is the tracker link, built by trackerHref.
  const hrefs = [...code(scripts['embed/embed.js']).matchAll(/\.href\s*=\s*([^;]+);/g)].map((m) => m[1].trim());
  assert.ok(hrefs.length >= 1);
  for (const h of hrefs) assert.match(h, /^trackerHref\(/);
  assert.doesNotMatch(code(scripts['embed/embed.js']), /setAttribute\(\s*['"](?:href|src|style|on\w+)/);
});

test('audio starts from the Play click only', () => {
  const c = code(scripts['embed/embed.js']);
  assert.match(c, /\$\('play'\)\.addEventListener\('click'/);
  // The AudioContext is made in audioContext(), which only play() calls.
  const calls = [...c.matchAll(/\baudioContext\(\)/g)].length;
  assert.equal(calls, 2, 'defined once, called once (from play)');
  assert.doesNotMatch(c, /\bautoplay\b/);
  // The engines load on demand.
  assert.match(c, /await import\('\.\.\/player\/vendor\/chiptune3\/chiptune3\.js(?:\?v=[0-9a-f]+)?'\)/);
  assert.doesNotMatch(c, /^import[^\n]*chiptune3/m);
});

// ---------- look ----------
function themeVars(selector) {
  const css = [...html.matchAll(/<style>([\s\S]*?)<\/style>/g)].map((m) => m[1]).join('\n');
  const block = css.match(new RegExp(`${selector.replace(/[[\]"]/g, '\\$&')}\\s*\\{([^}]*)\\}`))[1];
  return Object.fromEntries([...block.matchAll(/(--[\w-]+)\s*:\s*(#[0-9a-f]{6})\b/gi)].map((m) => [m[1], m[2]]));
}

test('text colours reach 4.5:1 on every surface in both themes, channel colours 7:1, empty-cell dots 3:1', () => {
  const dark = themeVars(':root');
  const light = { ...dark, ...themeVars(':root[data-theme="light"]') };
  const failures = [];
  for (const [name, v] of [['dark', dark], ['light', light]]) {
    const surfaces = ['--bg', '--btn', '--grid-bg', '--grid-head', '--beat', '--bar', '--now'];
    for (const t of ['--text', '--text2', '--text3', '--rownum', '--rownum-beat', '--c-inst', '--c-vol', '--c-fx', '--accent', '--danger']) {
      for (const s of surfaces) { const r = contrast(v[t], v[s]); if (r < 4.5) failures.push(`${name} ${t} on ${s}: ${r.toFixed(2)}`); }
    }
    for (const s of surfaces) { const r = contrast(v['--c-empty'], v[s]); if (r < 3) failures.push(`${name} --c-empty on ${s}: ${r.toFixed(2)}`); }
    if (contrast(v['--accent-ink'], v['--accent']) < 4.5) failures.push(`${name} Play`);
    if (contrast(v['--live-ink'], v['--live']) < 4.5) failures.push(`${name} Stop`);
    for (let c = 0; c < 16; c++) for (const s of ['--grid-bg', '--beat', '--bar', '--now', '--grid-head']) {
      const r = contrast(channelColor(c, name), v[s]);
      if (r < 7) failures.push(`${name} channel ${c} on ${s}: ${r.toFixed(2)}`);
    }
  }
  assert.deepEqual(failures, []);
});

test('controls are solid fills, and the page honours reduced motion and both theme switches', () => {
  const css = [...html.matchAll(/<style>([\s\S]*?)<\/style>/g)].map((m) => m[1]).join('\n');
  // The only gradient is the range slider's two-colour fill with a hard stop (the panel's).
  const gradients = [...css.matchAll(/linear-gradient\(([^;]+)\)/g)].map((m) => m[1]);
  assert.deepEqual(gradients, ['90deg, var(--accent) var(--v), var(--meter) var(--v)']);
  assert.doesNotMatch(css, /radial-gradient|box-shadow:\s*0\s+\d+px\s+\d+px/);
  const reduced = css.match(/@media\s*\(prefers-reduced-motion:\s*reduce\)\s*\{([\s\S]*?\})\s*\}/)?.[1] ?? '';
  assert.match(reduced, /animation:\s*none/);
  assert.match(reduced, /transition:\s*none/);
  assert.match(scripts['embed/boot.js'], /prefers-color-scheme: light/);
  assert.match(css, /@media \(max-height: 299px\)/, 'the short layout');
});

// ---- the version tag on the embed's scripts (tools/embed-version.js) ----------------------------

test('the embed\'s scripts carry the current version tag, on the page and on every import of embed.js', async () => {
  const { embedTag, staleEmbed, taggedFiles, stamped } = await import('../tools/embed-version.js');
  assert.deepEqual(staleEmbed(), [], 'run node tools/embed-version.js');
  const tag = embedTag();
  assert.match(tag, /^[0-9a-f]{10}$/);
  assert.ok(html.includes(`<script src="boot.js?v=${tag}"></script>`) && html.includes(`<script type="module" src="embed.js?v=${tag}"></script>`));
  // Every local import of embed.js, static or dynamic, has the tag, so none is left on the host's long cache.
  const imports = [...code(scripts['embed/embed.js']).matchAll(/(?:\bfrom\s+|\bimport\s*\(\s*)['"]([^'"]+)['"]/g)].map((m) => m[1]);
  assert.ok(imports.length >= 11, `${imports.length} imports were found`);
  for (const spec of imports) assert.ok(spec.endsWith(`.js?v=${tag}`), `${spec} has the tag`);
  const files = taggedFiles();
  for (const rel of ['embed/index.html', 'embed/boot.js', 'embed/embed.js', 'embed/embed-core.js', 'player/background-audio.js', 'player/it-grid.js', 'player/vendor/chiptune3/chiptune3.js']) {
    assert.ok(files.includes(rel), `${rel} is covered`);
  }
  // Writing the tag does not change it, and writing it again changes nothing.
  assert.deepEqual(stamped(tag).map((f) => f.text), [html, scripts['embed/embed.js']]);
});

test('the version tag follows the files: a change to any covered file changes it', async () => {
  const { embedTag, staleEmbed, stamped, taggedFiles } = await import('../tools/embed-version.js');
  const os = await import('node:os'), path = await import('node:path'), { fileURLToPath } = await import('node:url');
  const ROOT = fileURLToPath(new URL('../', import.meta.url));
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cozy-embed-version-'));
  try {
    for (const rel of taggedFiles()) {
      fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
      fs.copyFileSync(path.join(ROOT, rel), path.join(root, rel));
    }
    const before = embedTag(root);
    assert.equal(before, embedTag());
    assert.deepEqual(staleEmbed(root), []);
    // An imported file changes: the tag is another, and both carriers are out of date until written again.
    fs.appendFileSync(path.join(root, 'player/it-grid.js'), '\n// changed\n');
    const after = embedTag(root);
    assert.notEqual(after, before);
    assert.deepEqual(staleEmbed(root), ['embed/index.html', 'embed/embed.js']);
    for (const f of stamped(after, root)) fs.writeFileSync(path.join(root, f.rel), f.text);
    assert.deepEqual(staleEmbed(root), []);
    assert.equal(embedTag(root), after, 'the tag does not depend on itself');
    assert.ok(!fs.readFileSync(path.join(root, 'embed/embed.js'), 'utf8').includes(before));
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});
