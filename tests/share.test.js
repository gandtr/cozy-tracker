// The share tool (tools/share.js, cozy-share) and the site's share pages (s/, tools/share-site.js):
// the tags X and others read, escaping of hostile titles, URL refusal, deterministic output, --check,
// refusing to overwrite what it did not write, and the committed pages kept up to date.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  buildShare, COPY_SCRIPT, writeShare, staleFiles, checkUrl, esc, cleanText, titleLayout, ShareError, CARD_WIDTH, CARD_HEIGHT, PLAYER_WIDTH, PLAYER_HEIGHT,
} from '../tools/share.js';
import { showcaseTracks, trackShare, slugOf } from '../tools/share-site.js';
import { encodePng, decodePng, pngSize, pngText, samePixels } from '../tools/png.js';
import { drawable, drawText, textWidth } from '../tools/pixel-font.js';
import { compileSong } from '../tools/listen-core.js';
import { estimateSeconds } from '../player/compile.js';

const ROOT = fileURLToPath(new URL('../', import.meta.url));
const SHARE = path.join(ROOT, 'tools/share.js');
const MODULE = path.join(ROOT, 'demos/crypt_lanterns.it');
const SONG = path.join(ROOT, 'songs/lantern_walk.json');
const URL_OK = 'https://songs.example.org/s/crypt/';
const tmp = () => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cozy-share-')));
const cli = (args, cwd = ROOT) => spawnSync(process.execPath, [SHARE, ...args], { cwd, encoding: 'utf8', timeout: 60_000 });
const file = (built, name) => built.files.find((f) => f.name === name)?.bytes;
const metaOf = (html) => {
  const out = {};
  for (const m of html.matchAll(/<meta (property|name)="([^"]+)" content="([^"]*)">/g)) out[m[2]] = m[3];
  return out;
};
const unesc = (s) => s.replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');

test('the page carries the Open Graph, X player, canonical and oEmbed tags, all absolute', async () => {
  const built = await buildShare(MODULE, { url: URL_OK, title: 'Crypt Lanterns', site: '@cozytracker' });
  assert.deepEqual(built.files.map((f) => f.name), ['index.html', 'oembed.json', 'card.png', 'crypt_lanterns.it']);
  const html = file(built, 'index.html').toString();
  const m = metaOf(html);
  assert.equal(m['og:title'], 'Crypt Lanterns');
  assert.equal(m['og:url'], URL_OK);
  assert.equal(m['og:type'], 'music.song');
  assert.equal(m['og:site_name'], 'Cozy Tracker');
  assert.equal(m['og:image'], `${URL_OK}card.png`);
  assert.equal(m['og:image:width'], String(CARD_WIDTH));
  assert.equal(m['og:image:height'], String(CARD_HEIGHT));
  assert.match(m['og:description'], /^An Impulse Tracker module, \d+:\d\d, playable in the browser\.$/);
  assert.equal(m['twitter:card'], 'player');
  assert.equal(m['twitter:site'], '@cozytracker');
  assert.equal(m['twitter:title'], 'Crypt Lanterns');
  assert.equal(m['twitter:image'], `${URL_OK}card.png`);
  assert.equal(m['twitter:player:width'], String(PLAYER_WIDTH));
  assert.equal(m['twitter:player:height'], String(PLAYER_HEIGHT));
  const player = new URL(unesc(m['twitter:player']));
  assert.equal(player.origin + player.pathname, 'https://tracker.coze.org/embed/');
  assert.equal(player.searchParams.get('song'), `${URL_OK}crypt_lanterns.it`);
  assert.equal(player.searchParams.get('title'), 'Crypt Lanterns');
  assert.match(html, new RegExp(`<link rel="canonical" href="${URL_OK}">`));
  assert.match(html, new RegExp(`<link rel="alternate" type="application/json\\+oembed" href="${URL_OK}oembed.json"`));
  assert.match(html, /<meta name="generator" content="cozy-share">/);
  assert.match(html, /<iframe src="https:\/\/tracker\.coze\.org\/embed\/\?song=/);
  assert.match(html, /href="https:\/\/tracker\.coze\.org\/player\/\?song=https%3A%2F%2Fsongs\.example\.org%2Fs%2Fcrypt%2Fcrypt_lanterns\.it"/);
  // Every URL in the page is absolute https.
  for (const u of html.matchAll(/(?:href|src|content)="(https?:[^"]*)"/g)) assert.match(u[1], /^https:\/\//);
  const oembed = JSON.parse(file(built, 'oembed.json').toString());
  assert.equal(oembed.version, '1.0');
  assert.equal(oembed.type, 'rich');
  assert.equal(oembed.width, PLAYER_WIDTH);
  assert.equal(oembed.thumbnail_url, `${URL_OK}card.png`);
  assert.match(oembed.html, /^<iframe src="https:\/\/tracker\.coze\.org\/embed\/\?song=[^"]+" title="Player: Crypt Lanterns"/);
  const card = file(built, 'card.png');
  assert.deepEqual(pngSize(card), { width: CARD_WIDTH, height: CARD_HEIGHT });
  assert.equal(pngText(card).Software, 'cozy-share');
});

test('hostile titles and descriptions are escaped everywhere, and reach the player URL encoded', async () => {
  const title = '"><script>alert(1)</script>\'&';
  const built = await buildShare(MODULE, { url: URL_OK, title, description: '<img src=x onerror=alert(1)> & "q"' });
  const page = file(built, 'index.html').toString();
  // The page's one script is the fixed copy script, whatever the song says.
  assert.equal(page.split(`<script>${COPY_SCRIPT}</script>`).length, 2, 'the copy script, once, unchanged');
  const html = page.replace(`<script>${COPY_SCRIPT}</script>`, '');
  assert.doesNotMatch(html, /<script/i);
  assert.doesNotMatch(html, /<img/i);
  assert.match(html, /<h1>&quot;&gt;&lt;script&gt;alert\(1\)&lt;\/script&gt;&#39;&amp;<\/h1>/);
  assert.equal(metaOf(html)['og:title'], esc(title));
  const player = new URL(unesc(metaOf(html)['twitter:player']));
  assert.equal(player.searchParams.get('title'), title, 'the title survives as one encoded value');
  assert.deepEqual([...player.searchParams.keys()], ['song', 'title']);
  const oembed = JSON.parse(file(built, 'oembed.json').toString());
  assert.equal(oembed.title, title);
  assert.doesNotMatch(oembed.html, /<script/i);
  // "Embed this player" shows the iframe's code as text: read back, it is the oEmbed html.
  const box = html.match(/<textarea readonly[^>]*>([^<]*)<\/textarea>/);
  assert.ok(box, 'the embed code box holds text only');
  assert.equal(unesc(box[1]), oembed.html);
  assert.equal(html.match(/<iframe/g).length, 1, 'the code in the box is not a second frame');
  // The copy buttons are hidden until the script shows them, and the script runs as written.
  assert.match(page, /<p class="copy" hidden><button type="button" data-copy="link">Copy link<\/button><button type="button" data-copy="embed">Copy embed code<\/button><\/p>/);
  assert.doesNotThrow(() => new Function(COPY_SCRIPT.replace(/^\(\(\) => \{/, '').replace(/\}\)\(\);$/, '')), 'the script parses');
  assert.doesNotMatch(COPY_SCRIPT, /<\/|`|\$\{/, 'nothing in it ends the script element or the template it is written in');
  // Control and bidi characters do not reach the page.
  assert.equal(cleanText('a\u202eb\u0007c', 50), 'a b c');
});

test('addresses that are not absolute https, or that carry credentials or fragments, are refused', async () => {
  for (const [opts, re] of [
    [{ url: 'http://songs.example.org/s/x/' }, /https/],
    [{ url: 'https://songs.example.org/s/x' }, /end with \//],
    [{ url: 's/x/' }, /absolute/],
    [{ url: 'javascript:alert(1)//' }, /https/],
    [{ url: 'https://u:p@songs.example.org/s/x/' }, /user name/],
    [{ url: 'https://songs.example.org/s/x/#a' }, /fragment/],
    [{ url: 'https://songs.example.org/s/x/?a=1' }, /query/],
    [{ url: URL_OK, moduleUrl: 'http://cdn.example.org/a.it' }, /--module-url must be an https URL/],
    [{ url: URL_OK, player: 'ftp://x/embed/' }, /--player must be an https URL/],
    [{ url: URL_OK, player: 'https://example.org/cozy/embed' }, /--player must end with \//],
    [{ url: URL_OK, site: 'cozy tracker' }, /X handle/],
    [{}, /--url is required/],
  ]) await assert.rejects(() => buildShare(MODULE, opts), (e) => e instanceof ShareError && re.test(e.message), JSON.stringify(opts));
  assert.equal(checkUrl('http://localhost:8123/s/x/', '--url', { dir: true }), 'http://localhost:8123/s/x/', 'http on localhost, for testing');
  assert.equal(checkUrl('http://127.0.0.1/s/', '--url', { dir: true }), 'http://127.0.0.1/s/');
  await assert.rejects(() => buildShare(path.join(ROOT, 'demos/iron_lantern.cozy.json'), { url: URL_OK }), /build manifest/);
  await assert.rejects(() => buildShare(path.join(ROOT, 'README.md'), { url: URL_OK }), /not a module/);
});

test('the same input gives the same bytes; a song JSON is compiled and written beside the page', async () => {
  const a = await buildShare(SONG, { url: URL_OK });
  const b = await buildShare(SONG, { url: URL_OK });
  assert.deepEqual(a.files.map((f) => f.name), ['index.html', 'oembed.json', 'card.png', 'lantern_walk.it']);
  for (const f of a.files) assert.ok(f.bytes.equals(file(b, f.name)), `${f.name} is byte-identical`);
  assert.equal(file(a, 'lantern_walk.it').subarray(0, 4).toString('latin1'), 'IMPM');
  assert.equal(metaOf(file(a, 'index.html').toString())['og:title'], 'Lantern Walk', 'the song\'s own title');
  // With --module-url nothing is copied.
  const c = await buildShare(SONG, { url: URL_OK, moduleUrl: 'https://cdn.example.org/m/walk.it' });
  assert.deepEqual(c.files.map((f) => f.name), ['index.html', 'oembed.json', 'card.png']);
  assert.match(file(c, 'index.html').toString(), /song=https%3A%2F%2Fcdn\.example\.org%2Fm%2Fwalk\.it/);
});

test('a SID song becomes a .sid the embed plays, its card rendered in cRSID', async () => {
  const built = await buildShare(path.join(ROOT, 'tests/fixtures/sid_hedgerow_reel.json'), { url: URL_OK });
  assert.deepEqual(built.files.map((f) => f.name), ['index.html', 'oembed.json', 'card.png', 'sid_hedgerow_reel.sid']);
  assert.match(file(built, 'sid_hedgerow_reel.sid').subarray(0, 4).toString('latin1'), /^PSID$/);
  assert.match(metaOf(file(built, 'index.html').toString())['og:description'], /^A C64 SID module, \d+:\d\d/);
});

test('a title the pixel font cannot draw is left off the card, and the tool says so', async () => {
  const built = await buildShare(MODULE, { url: URL_OK, title: 'Kış Gecesi' });
  assert.ok(built.notes.some((n) => /left off the image/.test(n)));
  const plain = await buildShare(MODULE, { url: URL_OK, title: 'Kis Gecesi' });
  assert.ok(!samePixels(file(built, 'card.png'), file(plain, 'card.png')));
  assert.equal(metaOf(file(built, 'index.html').toString())['og:title'], 'Kış Gecesi', 'the page keeps it');
});

test('--image uses the given PNG and its size', async () => {
  const dir = tmp();
  const png = encodePng({ width: 2, height: 3, rgb: new Uint8Array(18).fill(200) });
  fs.writeFileSync(path.join(dir, 'mine.png'), png);
  const built = await buildShare(MODULE, { url: URL_OK, image: path.join(dir, 'mine.png') });
  assert.ok(file(built, 'card.png').equals(png));
  const m = metaOf(file(built, 'index.html').toString());
  assert.equal(m['og:image:width'], '2');
  assert.equal(m['og:image:height'], '3');
  fs.writeFileSync(path.join(dir, 'bad.png'), 'not a png');
  await assert.rejects(() => buildShare(MODULE, { url: URL_OK, image: path.join(dir, 'bad.png') }), /not a PNG/);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('it refuses to replace files it did not write, replaces its own, and never deletes', async () => {
  const built = await buildShare(MODULE, { url: URL_OK });
  const dir = tmp();
  // A foreign index.html.
  fs.writeFileSync(path.join(dir, 'index.html'), '<p>my page</p>');
  assert.throws(() => writeShare(dir, built.files), /refusing to write .*index\.html/);
  assert.equal(fs.readFileSync(path.join(dir, 'index.html'), 'utf8'), '<p>my page</p>');
  assert.deepEqual(fs.readdirSync(dir), ['index.html'], 'nothing else was written');
  // A stray card.png with no index.html of ours.
  fs.rmSync(path.join(dir, 'index.html'));
  fs.writeFileSync(path.join(dir, 'card.png'), 'x');
  assert.throws(() => writeShare(dir, built.files), /card\.png/);
  fs.rmSync(path.join(dir, 'card.png'));
  // Empty: written; again: its own files are replaced; other files stay.
  fs.writeFileSync(path.join(dir, 'notes.txt'), 'mine');
  writeShare(dir, built.files);
  const other = await buildShare(MODULE, { url: URL_OK, title: 'Second' });
  writeShare(dir, other.files);
  assert.match(fs.readFileSync(path.join(dir, 'index.html'), 'utf8'), /<h1>Second<\/h1>/);
  assert.equal(fs.readFileSync(path.join(dir, 'notes.txt'), 'utf8'), 'mine');
  // A later run without the module (--module-url) leaves the old module where it is.
  const remote = await buildShare(MODULE, { url: URL_OK, moduleUrl: 'https://cdn.example.org/a.it' });
  writeShare(dir, remote.files);
  assert.ok(fs.existsSync(path.join(dir, 'crypt_lanterns.it')));
  fs.rmSync(dir, { recursive: true, force: true });
});

test('the command line writes, --check passes on what it wrote and fails on a change', () => {
  const dir = tmp(), out = path.join(dir, 'page');
  const args = [MODULE, '--url', URL_OK, '--out', out, '--title', 'Crypt Lanterns'];
  const w = cli(args);
  assert.equal(w.status, 0, w.stderr);
  assert.match(w.stdout, /index\.html \(\d+ bytes\)/);
  const ok = cli([...args, '--check']);
  assert.equal(ok.status, 0, ok.stderr);
  assert.match(ok.stdout, /up to date/);
  fs.appendFileSync(path.join(out, 'oembed.json'), ' ');
  const bad = cli([...args, '--check']);
  assert.equal(bad.status, 1);
  assert.match(bad.stderr, /out of date: oembed\.json/);
  const missing = cli([MODULE, '--url', URL_OK, '--out', path.join(dir, 'none'), '--check']);
  assert.equal(missing.status, 1);
  assert.equal(fs.existsSync(path.join(dir, 'none')), false, '--check writes nothing');
  // Usage errors.
  assert.equal(cli([MODULE]).status, 1);
  assert.match(cli([MODULE]).stderr, /--url is required/);
  assert.equal(cli([MODULE, '--url', URL_OK, '--bogus']).status, 1);
  assert.match(cli([MODULE, '--url', 'http://example.org/x/', '--out', out]).stderr, /https/);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('a card with the same pixels counts as up to date, whatever its compression', async () => {
  const built = await buildShare(MODULE, { url: URL_OK });
  const dir = tmp();
  writeShare(dir, built.files);
  const card = decodePng(fs.readFileSync(path.join(dir, 'card.png')));
  const rgb = new Uint8Array(card.width * card.height * 3);
  for (let i = 0; i < card.width * card.height; i++) rgb.set(card.rgba.subarray(i * 4, i * 4 + 3), i * 3);
  fs.writeFileSync(path.join(dir, 'card.png'), encodePng({ width: card.width, height: card.height, rgb, text: { Software: 'something else' } }));
  assert.deepEqual(staleFiles(dir, built.files), []);
  rgb[0] ^= 1;
  fs.writeFileSync(path.join(dir, 'card.png'), encodePng({ width: card.width, height: card.height, rgb }));
  assert.deepEqual(staleFiles(dir, built.files), ['card.png']);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('PNG: what is encoded decodes to the same pixels; the repository\'s palette mark decodes', () => {
  const rgb = new Uint8Array(7 * 5 * 3).map((_, i) => (i * 37) & 0xff);
  const back = decodePng(encodePng({ width: 7, height: 5, rgb }));
  assert.equal(back.width, 7);
  for (let i = 0; i < 35; i++) assert.deepEqual([...back.rgba.subarray(i * 4, i * 4 + 4)], [...rgb.subarray(i * 3, i * 3 + 3), 255]);
  const mark = decodePng(fs.readFileSync(path.join(ROOT, 'player/mcp-app/mark-64.png')));
  assert.equal(mark.width, 64);
  assert.ok(mark.rgba.some((v, i) => i % 4 === 3 && v < 255), 'its transparent corners come through');
  assert.throws(() => decodePng(Buffer.from('nope')), /not a PNG/);
});

test('the pixel font draws every printable ASCII character, and titles wrap to fit the card', () => {
  const all = Array.from({ length: 95 }, (_, i) => String.fromCharCode(32 + i)).join('');
  assert.ok(drawable(all));
  assert.ok(!drawable('ş') && !drawable('\t'));
  let cells = 0;
  drawText(all, 0, 0, 1, () => { cells++; });
  assert.ok(cells > 500);
  assert.equal(textWidth('AB', 2), 22);
  assert.deepEqual(titleLayout('Short'), { lines: ['Short'], scale: 10 });
  const long = titleLayout('Brass & Butter Sky-Port at Golden Hour (extended)');
  assert.equal(long.lines.length, 2);
  for (const line of long.lines) assert.ok(textWidth(line, long.scale) <= CARD_WIDTH - 144);
  const huge = titleLayout('x'.repeat(400));
  assert.ok(huge.lines.every((l) => textWidth(l, huge.scale) <= CARD_WIDTH - 144));
});

// ---------- the site's own pages ----------
test('every showcase track has its share page in s/, up to date with tools/share-site.js', async () => {
  const tracks = showcaseTracks();
  assert.ok(tracks.length >= 20, `${tracks.length} tracks`);
  const stale = [];
  for (const track of tracks) {
    const t = trackShare(track);
    const built = await buildShare(t.input, t.options);
    assert.deepEqual(built.files.map((f) => f.name), ['index.html', 'oembed.json', 'card.png'], 'no module is copied');
    for (const name of staleFiles(t.out, built.files)) stale.push(`s/${t.slug}/${name}`);
  }
  assert.deepEqual(stale, [], 'run node tools/share-site.js');
  // Nothing else lives under s/.
  const dirs = fs.readdirSync(path.join(ROOT, 's')).sort();
  assert.deepEqual(dirs, tracks.map((t) => slugOf(t.file)).sort());
  for (const d of dirs) assert.deepEqual(fs.readdirSync(path.join(ROOT, 's', d)).sort(), ['card.png', 'index.html', 'oembed.json']);
});

test('the sitemap lists every share page, and the jukebox links the same pages', () => {
  const sitemap = fs.readFileSync(path.join(ROOT, 'sitemap.xml'), 'utf8');
  for (const t of showcaseTracks()) assert.match(sitemap, new RegExp(`<loc>https://tracker\\.coze\\.org/s/${slugOf(t.file)}/</loc>`));
  const jukebox = fs.readFileSync(path.join(ROOT, 'listen/jukebox.js'), 'utf8');
  assert.match(jukebox, /replace\(\/\\\.\(\?:it\|sid\)\$\/i, ''\)\.replace\(\/_\/g, '-'\)/, 'the jukebox derives the slug as slugOf does');
});

test('the showcase\'s SID tunes: each .sid is its song JSON compiled, its seconds one pass, and its page plays the song', async () => {
  const tunes = showcaseTracks().filter((t) => /\.sid$/.test(t.file));
  assert.deepEqual(tunes.map((t) => [t.file, t.song]), [['the_tower_strikes_thirteen.sid', 'the_tower_strikes_thirteen.json'], ['escapement_stair.sid', 'escapement_stair.json'], ['crystal_courier.sid', 'crystal_courier.json'], ['hedgerow_reel.sid', 'hedgerow_reel.json']]);
  for (const t of tunes) {
    const song = JSON.parse(fs.readFileSync(path.join(ROOT, 'demos', t.song), 'utf8'));
    const built = compileSong(song);
    assert.equal(built.kind, 'sid');
    assert.ok(Buffer.from(built.bytes).equals(fs.readFileSync(path.join(ROOT, 'demos', t.file))), `run node tools/json2sid.js demos/${t.song} demos/${t.file}`);
    // A SID tune has no end: the jukebox moves on after one pass.
    assert.equal(t.seconds, Math.round(estimateSeconds(song) * 100) / 100);
    // The page plays the song JSON (the player compiles it and shows its patterns), not the .sid.
    const page = fs.readFileSync(path.join(ROOT, 's', slugOf(t.file), 'index.html'), 'utf8');
    assert.ok(page.includes(`embed/?song=${encodeURIComponent(`https://tracker.coze.org/demos/${t.song}`)}&amp;title=`), 'the player is given the song JSON');
    assert.match(metaOf(page)['og:description'], /^C64 SID · /);
  }
});

test('the share pages are not part of the npm package', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  assert.ok(!pkg.files.some((f) => /^s\/?$|^embed\/?$/.test(f)));
  assert.equal(pkg.bin['cozy-share'], 'tools/share.js');
});
