#!/usr/bin/env node
/**
 * share: a static share page for one song: the page a link on X, Mastodon or a blog points at.
 *
 *   node tools/share.js <song.json | module> --url <https://host/path/> [--out <dir>] [--title …]
 *        [--description …] [--module-url <https://…>] [--player <embed URL>] [--image <card.png>]
 *        [--site @handle] [--check]
 *
 * Writes into --out (default build/share/<name>/):
 * - index.html: the page, with Open Graph and X (twitter:card=player) tags, a canonical link and
 *   an oEmbed discovery link; the embed player (embed/) in an iframe; links to the tracker and home;
 *   "Copy link" and "Copy embed code" buttons, and the iframe's code in a read-only box ("Embed
 *   this player"). The page's one script is the same on every page (COPY_SCRIPT): it shows the
 *   two buttons and copies; nothing of the song is written into it.
 * - oembed.json: the oEmbed answer (type rich, the iframe as html), static beside the page.
 * - card.png (1200×630): the song's waveform, rendered from the module with libopenmpt (cRSID for
 *   SID) in the Cozy palette, the title in a pixel font and the Cozy Tracker mark. --image uses
 *   another PNG instead.
 * - the module: a song JSON is compiled (Impulse Tracker; SID for a song with a `sid` object), a
 *   module is copied; with --module-url nothing is copied and the pages point at that URL.
 *
 * Everything is derived from the inputs, with no dates, so the same input gives the same bytes and
 * --check compares what is on disk with what would be written (exit 1 when anything differs; a
 * card.png that holds the same pixels counts as the same, whatever zlib made of it). The tool
 * writes only those files; it refuses to replace a file in --out that it did not write (an
 * index.html without its generator tag, or any of the others when no such index.html is there),
 * and it never deletes. docs/share.md says how to host the result.
 */
import fs from 'node:fs';
import path from 'node:path';
import { parseCli, usageError, isMain } from './cli.js';
import { compileSong } from './listen-core.js';
import { renderModule } from './render-core.js';
import { loadCrsid, renderSidPcm } from './sid-run.js';
import { estimateSeconds } from '../player/compile.js';
import { moduleKind, moduleTitle } from '../player/module-kind.js';
import { MAX_MODULE_BYTES, MAX_SONG_JSON_BYTES } from '../player/read-bounded.js';
import { PACKAGE_ROOT } from './resolve-sample.js';
import { encodePng, decodePng, pngSize, samePixels } from './png.js';
import { drawText, drawable, textWidth, ADVANCE, GLYPH_H } from './pixel-font.js';

export const USAGE = 'Usage: node tools/share.js <song.json | module> --url <https://host/path/> [--out <dir>] [--title <text>] ' +
  '[--description <text>] [--module-url <https://…>] [--player <embed URL>] [--image <card.png>] [--site @handle] [--check]';

export const DEFAULT_PLAYER = 'https://tracker.coze.org/embed/';
/** The player's size in X's card and the oEmbed answer: the embed's tall layout (the pattern) at a square. */
export const PLAYER_WIDTH = 480, PLAYER_HEIGHT = 480;
export const CARD_WIDTH = 1200, CARD_HEIGHT = 630;
export const GENERATOR = 'cozy-share';
export const OWN_FILES = ['index.html', 'oembed.json', 'card.png'];
export const MAX_TITLE = 120, MAX_DESCRIPTION = 300;

/** A problem with the inputs, said to the person running the tool. */
export class ShareError extends Error {}

const FORMATS = { it: 'Impulse Tracker', mod: 'ProTracker MOD', xm: 'FastTracker II', s3m: 'Scream Tracker 3', sid: 'C64 SID' };
const ARTICLE = { it: 'An', mod: 'A', xm: 'A', s3m: 'A', sid: 'A' };
const LOCAL = new Set(['localhost', '127.0.0.1', '[::1]']);

/** Text for HTML text and attribute values. */
export const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

/** Plain text from an option or a song: control characters out, spaces collapsed, at most `max` characters. */
export function cleanText(value, max) {
  if (typeof value !== 'string') return '';
  const t = value.replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2066-\u2069]/g, ' ').replace(/\s+/g, ' ').trim();
  return t.length > max ? `${t.slice(0, max - 1).trimEnd()}…` : t;
}

/**
 * An absolute URL the pages may name: https, or http on localhost (for testing); no user name or
 * password, no fragment. `dir`: it must end with '/' (the page's own address). `query`: whether a
 * query is allowed. Returns the URL's href.
 */
export function checkUrl(value, what, { dir = false, query = true } = {}) {
  let u;
  try { u = new URL(value); } catch { throw new ShareError(`${what} must be an absolute URL (https://…): ${value}`); }
  if (u.protocol !== 'https:' && !(u.protocol === 'http:' && LOCAL.has(u.hostname))) {
    throw new ShareError(`${what} must be an https URL (http only on localhost, for testing): ${value}`);
  }
  if (u.username || u.password) throw new ShareError(`${what} must not carry a user name or password`);
  if (u.hash) throw new ShareError(`${what} must not have a #fragment`);
  if (!query && u.search) throw new ShareError(`${what} must not have a query`);
  if (dir && !u.pathname.endsWith('/')) throw new ShareError(`${what} must end with / (it names a directory, whose index.html is the page): ${value}`);
  return u.href;
}

const fmtTime = (seconds) => {
  const s = Math.round(seconds);
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
};

// ---- the module ------------------------------------------------------------------------------------

/**
 * The module the page plays, from a song JSON (compiled) or a module file (as it is):
 * { bytes, kind ('it' | 'sid' | 'mod' | 'xm' | 's3m'), name (the file name beside the page),
 * own (the song's own title), song (the parsed JSON, or null) }.
 */
export function readInput(file) {
  const base = path.basename(file);
  let st;
  try { st = fs.statSync(file); } catch { throw new ShareError(`${file}: no such file`); }
  if (!st.isFile()) throw new ShareError(`${file} is not a file`);
  const safe = (name) => name.replace(/[^A-Za-z0-9._-]+/g, '_').replace(/^\.+/, '_');
  if (/\.cozy\.json$/i.test(base)) throw new ShareError(`${file} is a build manifest, not a song: give the song JSON or the module`);
  if (/\.json$/i.test(base)) {
    if (st.size > MAX_SONG_JSON_BYTES) throw new ShareError(`${file} is larger than the ${MAX_SONG_JSON_BYTES / 1048576} MiB a song file may be`);
    let song;
    try { song = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { throw new ShareError(`${file}: not JSON (${e.message})`); }
    let built;
    try { built = compileSong(song); } catch (e) { throw new ShareError(`${file} does not build: ${e.message}`); }
    return { bytes: built.bytes, kind: built.kind, name: safe(`${base.replace(/\.json$/i, '')}.${built.kind}`), own: typeof song.title === 'string' ? song.title : '', song };
  }
  if (st.size > MAX_MODULE_BYTES) throw new ShareError(`${file} is larger than the ${MAX_MODULE_BYTES / 1048576} MiB the player opens`);
  const bytes = new Uint8Array(fs.readFileSync(file));
  const { kind } = moduleKind(bytes, base);
  if (!FORMATS[kind]) throw new ShareError(`${file}: not a module the player plays (.it, .mod, .xm, .s3m or .sid)`);
  let name = safe(base);
  if (OWN_FILES.includes(name.toLowerCase())) name = `song_${name}`;
  return { bytes, kind, name, own: moduleTitle(bytes, kind), song: null };
}

/** Bars of loudness across the song: { levels (0..1, one a bar), seconds (or null), notes }. */
export async function songLevels(input, bars) {
  const notes = [];
  let left, right, frames, rate, seconds = null;
  if (input.kind === 'sid') {
    rate = 22050;
    const estimate = input.song ? estimateSeconds(input.song) : null;
    const want = Math.min(600, Number.isFinite(estimate) && estimate > 0 ? estimate : 60);
    if (!(Number.isFinite(estimate) && estimate > 0)) notes.push('the SID file does not say how long it is: the card shows its first minute');
    else seconds = estimate;
    const r = renderSidPcm(await loadCrsid(rate), input.bytes, null, { seconds: want, rate }); // the whole tune, from its start
    ({ left, right, frames } = r);
  } else {
    rate = 8000;
    const maxFrames = rate * 600;
    const r = await renderModule(input.bytes, { rate, maxFrames });
    ({ left, right, frames } = r);
    if (r.truncated) notes.push('the song is longer than 10 minutes: the card shows the first 10');
    seconds = (r.stats.endFrame ?? frames) / rate;
  }
  const levels = new Array(bars).fill(0);
  let max = 0;
  for (let i = 0; i < bars; i++) {
    const a = Math.floor((i * frames) / bars), b = Math.max(a + 1, Math.floor(((i + 1) * frames) / bars));
    let sum = 0, n = 0;
    for (let f = a; f < b && f < frames; f++) { sum += left[f] * left[f] + right[f] * right[f]; n += 2; }
    levels[i] = n ? Math.sqrt(sum / n) : 0;
    if (levels[i] > max) max = levels[i];
  }
  // Squared, so the quiet and loud parts of a song read apart (most music sits near its top level).
  return { levels: levels.map((v) => (max > 0 ? (v / max) * (v / max) : 0)), seconds, notes };
}

// ---- the card ----------------------------------------------------------------------------------------

const hex = (h) => [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16));
const PALETTE = { bg: hex('#0c0e13'), text: hex('#eceef3'), dim: hex('#a4adc0'), line: hex('#242938'),
  cyan: hex('#4fc1ff'), magenta: hex('#ff5ac0'), gold: hex('#e0a458') };
const MARGIN = 72, WAVE_TOP = 344, WAVE_BOTTOM = 556, BAR_W = 4, BAR_GAP = 2;
export const CARD_BARS = Math.floor((CARD_WIDTH - 2 * MARGIN + BAR_GAP) / (BAR_W + BAR_GAP));

function canvas(w, h, bg) {
  const rgb = new Uint8Array(w * h * 3);
  for (let i = 0; i < w * h; i++) rgb.set(bg, i * 3);
  const rect = (x, y, rw, rh, c) => {
    for (let yy = Math.max(0, y); yy < Math.min(h, y + rh); yy++)
      for (let xx = Math.max(0, x); xx < Math.min(w, x + rw); xx++) rgb.set(c, (yy * w + xx) * 3);
  };
  const blend = (x, y, c, a) => {
    if (x < 0 || y < 0 || x >= w || y >= h || a === 0) return;
    const o = (y * w + x) * 3;
    for (let k = 0; k < 3; k++) rgb[o + k] = Math.floor((c[k] * a + rgb[o + k] * (255 - a) + 127) / 255);
  };
  return { w, h, rgb, rect, blend };
}

/** The colour at t (0..1) along cyan, magenta, gold: whole-number steps, so every run draws the same. */
function along(t) {
  const [a, b, u] = t < 0.5 ? [PALETTE.cyan, PALETTE.magenta, t * 2] : [PALETTE.magenta, PALETTE.gold, t * 2 - 1];
  return a.map((v, k) => v + Math.round((b[k] - v) * u));
}

/** The title in lines at the largest pixel scale that fits the card: { lines, scale }. */
export function titleLayout(title, width = CARD_WIDTH - 2 * MARGIN, height = WAVE_TOP - 176 - 24) {
  for (const [scale, maxLines] of [[10, 1], [9, 1], [8, 2], [7, 2], [6, 2], [5, 3], [4, 3], [3, 4]]) {
    const perLine = Math.floor((width + scale) / (ADVANCE * scale));
    const lines = [];
    let line = '';
    for (const word of title.split(' ')) {
      let w = word;
      while (w.length > perLine) { // a word longer than a line breaks where it must
        if (line) { lines.push(line); line = ''; }
        lines.push(w.slice(0, perLine));
        w = w.slice(perLine);
      }
      if (!w) continue;
      if (!line) line = w;
      else if (line.length + 1 + w.length <= perLine) line += ` ${w}`;
      else { lines.push(line); line = w; }
    }
    if (line) lines.push(line);
    const tall = lines.length * GLYPH_H * scale + (lines.length - 1) * 3 * scale;
    if (lines.length <= maxLines && tall <= height) return { lines, scale };
  }
  return { lines: [title.slice(0, Math.floor((width + 3) / (ADVANCE * 3)))], scale: 3 };
}

/** The 1200×630 card as RGB pixels. */
export function drawCard({ title, host, levels, footer, mark }) {
  const c = canvas(CARD_WIDTH, CARD_HEIGHT, PALETTE.bg);
  const text = (s, x, y, scale, colour) => drawText(s, x, y, scale, (fx, fy, fw, fh) => c.rect(fx, fy, fw, fh, colour));
  // The mark and the name.
  let nameX = MARGIN;
  if (mark) {
    for (let y = 0; y < mark.height; y++) for (let x = 0; x < mark.width; x++) {
      const o = (y * mark.width + x) * 4;
      c.blend(MARGIN + x, 60 + y, [mark.rgba[o], mark.rgba[o + 1], mark.rgba[o + 2]], mark.rgba[o + 3]);
    }
    nameX = MARGIN + mark.width + 20;
  }
  text('Cozy Tracker', nameX, 66, 4, PALETTE.text);
  if (host && drawable(host)) text(host, nameX, 106, 2, PALETTE.dim);
  // The title.
  if (title) {
    const { lines, scale } = titleLayout(title);
    lines.forEach((line, i) => text(line, MARGIN, 176 + i * 10 * scale, scale, PALETTE.text));
  }
  // The waveform: one bar per slice of the song, mirrored about the middle.
  const mid = (WAVE_TOP + WAVE_BOTTOM) >> 1, half = (WAVE_BOTTOM - WAVE_TOP) >> 1;
  c.rect(MARGIN, mid, CARD_WIDTH - 2 * MARGIN, 1, PALETTE.line);
  levels.forEach((v, i) => {
    const h = Math.max(1, Math.round(v * half));
    c.rect(MARGIN + i * (BAR_W + BAR_GAP), mid - h, BAR_W, 2 * h, along(levels.length > 1 ? i / (levels.length - 1) : 0));
  });
  if (footer && drawable(footer)) text(footer, MARGIN, 580, 3, PALETTE.dim);
  // Three solid stripes along the foot.
  [PALETTE.cyan, PALETTE.magenta, PALETTE.gold].forEach((colour, i) => c.rect(0, CARD_HEIGHT - 12 + 4 * i, CARD_WIDTH, 4, colour));
  return c.rgb;
}

let markCache;
/** The Cozy Tracker mark (player/mcp-app/mark-64.png, in the package), decoded once; null if it cannot be read. */
function cozyMark() {
  if (markCache === undefined) {
    try { markCache = decodePng(fs.readFileSync(path.join(PACKAGE_ROOT, 'player/mcp-app/mark-64.png'))); } catch { markCache = null; }
  }
  return markCache;
}

// ---- the pages -----------------------------------------------------------------------------------------

const PAGE_CSS = `
:root { color-scheme: dark; --bg: #0c0e13; --panel: #151821; --line: #242938; --text: #eceef3; --dim: #b7bfd0; --accent: #4fc1ff; }
@media (prefers-color-scheme: light) {
  :root { color-scheme: light; --bg: #f6f7fa; --panel: #ffffff; --line: #d5dae6; --text: #0f131b; --dim: #323a4c; --accent: #075e91; }
}
* { box-sizing: border-box; }
html, body { margin: 0; }
body { background: var(--bg); color: var(--text); font: 400 16px/1.55 "IBM Plex Sans", system-ui, -apple-system, "Segoe UI", sans-serif; }
a { color: var(--accent); text-underline-offset: 3px; }
a:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; border-radius: 3px; }
.top { max-width: 760px; margin: 0 auto; padding: 18px 20px 0; }
.home { font: 700 15px/1 "Archivo", system-ui, sans-serif; color: var(--text); text-decoration: none; letter-spacing: -.01em; }
.home::before { content: ""; display: inline-block; width: 10px; height: 10px; margin-right: 8px; border-radius: 2px; background: var(--accent); }
main { max-width: 760px; margin: 0 auto; padding: 12px 20px 32px; }
h1 { font: 700 clamp(26px, 5vw, 40px)/1.15 "Archivo", system-ui, sans-serif; letter-spacing: -.02em; margin: 18px 0 8px; overflow-wrap: anywhere; }
.desc { color: var(--dim); margin: 0 0 20px; max-width: 62ch; overflow-wrap: anywhere; }
.frame { background: var(--panel); border: 1px solid var(--line); border-radius: 14px; overflow: hidden; width: 100%; max-width: ${PLAYER_WIDTH}px; }
.frame iframe { display: block; width: 100%; height: ${PLAYER_HEIGHT}px; border: 0; }
.links { display: flex; flex-wrap: wrap; gap: 6px 18px; margin: 18px 0 0; }
.copy { display: flex; flex-wrap: wrap; gap: 8px; margin: 14px 0 0; }
.copy[hidden] { display: none; }
.copy button { font: 600 14px/1 "IBM Plex Sans", system-ui, sans-serif; color: var(--text); background: var(--panel); border: 1px solid var(--dim);
  border-radius: 8px; padding: 10px 14px; cursor: pointer; }
.copy button:hover { border-color: var(--accent); color: var(--accent); }
.copy button:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
.embed { margin: 18px 0 0; max-width: ${PLAYER_WIDTH}px; }
.embed summary { cursor: pointer; color: var(--accent); width: fit-content; }
.embed summary:focus-visible, .embed textarea:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; border-radius: 3px; }
.embed p { color: var(--dim); font-size: 14px; margin: 8px 0; }
.embed textarea { display: block; width: 100%; resize: vertical; padding: 10px 12px; background: var(--panel); color: var(--text);
  border: 1px solid var(--line); border-radius: 8px; font: 400 13px/1.5 "IBM Plex Mono", ui-monospace, "SF Mono", Menlo, monospace; }
footer { max-width: 760px; margin: 0 auto; padding: 0 20px 28px; color: var(--dim); font-size: 14px; }
@media (prefers-reduced-motion: reduce) {
  * { animation: none !important; transition: none !important; }
}`;

/**
 * The share page's script, the same text on every page: it shows the two copy buttons (hidden
 * without it) and makes them copy the page's address (its canonical link) or the embed code (the
 * text of the box below). Where the clipboard is closed it opens the box and selects the code.
 */
export const COPY_SCRIPT = `(() => {
  const box = document.querySelector('.embed textarea');
  const write = async (text) => {
    try { await navigator.clipboard.writeText(text); return true; } catch { /* the older way */ }
    try {
      const area = document.createElement('textarea');
      area.value = text; area.setAttribute('readonly', ''); area.style.cssText = 'position:fixed;top:0;left:0;opacity:0';
      document.body.appendChild(area); area.select();
      const ok = document.execCommand('copy'); area.remove(); return Boolean(ok);
    } catch { return false; }
  };
  for (const button of document.querySelectorAll('.copy button')) {
    const label = button.textContent;
    button.addEventListener('click', async () => {
      const code = button.dataset.copy === 'embed';
      const ok = await write(code ? box.value : document.querySelector('link[rel="canonical"]').href);
      if (!ok && code) { box.closest('details').open = true; box.focus(); box.select(); }
      button.textContent = ok ? 'Copied' : code ? 'Select and copy the code below' : 'Copy the address from the address bar';
      setTimeout(() => { button.textContent = label; }, ok ? 1800 : 4000);
    });
  }
  document.querySelector('.copy').hidden = false;
})();`;

/** index.html for the song. */
export function pageHtml(s) {
  const meta = (attr, key, value) => `<meta ${attr}="${key}" content="${esc(value)}">`;
  const og = (k, v) => meta('property', `og:${k}`, v), tw = (k, v) => meta('name', `twitter:${k}`, v);
  const alt = `Waveform of ${s.title}`;
  const head = [
    '<meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width, initial-scale=1">',
    `<meta name="generator" content="${GENERATOR}">`,
    `<title>${esc(s.title)} · Cozy Tracker</title>`,
    meta('name', 'description', s.description),
    `<link rel="canonical" href="${esc(s.pageUrl)}">`,
    `<link rel="alternate" type="application/json+oembed" href="${esc(s.oembedUrl)}" title="${esc(s.title)}">`,
    og('type', 'music.song'), og('site_name', 'Cozy Tracker'), og('title', s.title), og('description', s.description), og('url', s.pageUrl),
    og('image', s.imageUrl), og('image:width', s.imageWidth), og('image:height', s.imageHeight), og('image:alt', alt),
    tw('card', 'player'), ...(s.site ? [tw('site', s.site)] : []), tw('title', s.title), tw('description', s.description),
    tw('image', s.imageUrl), tw('image:alt', alt), tw('player', s.embedUrl), tw('player:width', PLAYER_WIDTH), tw('player:height', PLAYER_HEIGHT),
    `<style>${PAGE_CSS}\n</style>`,
  ];
  return `<!DOCTYPE html>
<html lang="en">
<head>
${head.join('\n')}
</head>
<body>
<header class="top"><a class="home" href="${esc(s.homeUrl)}">Cozy Tracker</a></header>
<main>
<h1>${esc(s.title)}</h1>
<p class="desc">${esc(s.description)}</p>
<div class="frame">${iframeHtml(s)}</div>
<p class="copy" hidden><button type="button" data-copy="link">Copy link</button><button type="button" data-copy="embed">Copy embed code</button></p>
<p class="links"><a href="${esc(s.trackerUrl)}">Open in the tracker</a><a href="${esc(s.moduleUrl)}">Download the ${esc(s.format)} module</a><a href="${esc(s.homeUrl)}">What is Cozy Tracker?</a></p>
<details class="embed"><summary>Embed this player</summary>
<p>Paste this where your page should show the player. To post the song, share this page's address.</p>
<textarea readonly rows="5" spellcheck="false" aria-label="Embed code for ${esc(s.title)}">${esc(iframeHtml(s))}</textarea>
</details>
</main>
<footer><p>The player fetches the song to show its pattern and loads the audio engine when you press Play. This page sets no cookies.</p></footer>
<script>${COPY_SCRIPT}</script>
</body>
</html>
`;
}

/** The player iframe, for the page and the oEmbed answer. */
export function iframeHtml(s) {
  return `<iframe src="${esc(s.embedUrl)}" title="${esc(`Player: ${s.title}`)}" width="${PLAYER_WIDTH}" height="${PLAYER_HEIGHT}" loading="lazy" ` +
    'sandbox="allow-scripts allow-same-origin allow-popups allow-popups-to-escape-sandbox" style="border:0;max-width:100%"></iframe>';
}

/** oembed.json for the song. */
export function oembedJson(s) {
  return `${JSON.stringify({
    version: '1.0', type: 'rich', title: s.title, provider_name: 'Cozy Tracker', provider_url: s.homeUrl,
    html: iframeHtml(s), width: PLAYER_WIDTH, height: PLAYER_HEIGHT,
    thumbnail_url: s.imageUrl, thumbnail_width: s.imageWidth, thumbnail_height: s.imageHeight,
  }, null, 1)}\n`;
}

// ---- the whole set -------------------------------------------------------------------------------------

/**
 * Everything the share page needs, in memory: { files: [{ name, bytes }], notes, info }. `file` is
 * the song JSON or module; options as the command line's (url, title, description, moduleUrl,
 * player, image, site). Throws ShareError on inputs it refuses.
 */
export async function buildShare(file, options = {}) {
  if (!options.url) throw new ShareError('--url is required: the absolute address where the page will live, ending in /');
  const pageUrl = checkUrl(options.url, '--url', { dir: true, query: false });
  // A directory, like --url: the tracker and the home page are found relative to it (../player/, ../).
  const player = checkUrl(options.player ?? DEFAULT_PLAYER, '--player', { dir: true, query: false });
  const moduleUrlOption = options.moduleUrl === undefined ? null : checkUrl(options.moduleUrl, '--module-url');
  const site = options.site === undefined ? null : options.site;
  if (site !== null && !/^@[A-Za-z0-9_]{1,15}$/.test(site)) throw new ShareError(`--site must be an X handle like @name: ${site}`);
  const notes = [];
  const input = readInput(file);
  const title = cleanText(options.title ?? '', MAX_TITLE) || cleanText(input.own, MAX_TITLE) || input.name.replace(/\.[^.]+$/, '');
  const format = FORMATS[input.kind];

  let card, imageWidth = CARD_WIDTH, imageHeight = CARD_HEIGHT, seconds = null;
  if (options.image !== undefined) {
    let bytes;
    try { bytes = fs.readFileSync(options.image); ({ width: imageWidth, height: imageHeight } = pngSize(bytes)); } catch (e) {
      throw new ShareError(`--image ${options.image}: ${e.code === 'ENOENT' ? 'no such file' : e.message}`);
    }
    card = bytes; // nothing is rendered: the length is known only for a SID song, from its patterns
    if (input.kind === 'sid' && input.song) seconds = estimateSeconds(input.song);
  } else {
    const lv = await songLevels(input, CARD_BARS);
    seconds = lv.seconds;
    notes.push(...lv.notes);
    const host = new URL(pageUrl).host;
    if (!drawable(title)) notes.push('the title has characters the card\'s pixel font does not draw (it draws printable ASCII): it is left off the image');
    if (!cozyMark()) notes.push('the Cozy Tracker mark (player/mcp-app/mark-64.png) could not be read: the card is drawn without it');
    const footer = [format, seconds ? fmtTime(seconds) : ''].filter(Boolean).join(' - ');
    const rgb = drawCard({ title: drawable(title) ? title : '', host, levels: lv.levels, footer, mark: cozyMark() });
    card = encodePng({ width: CARD_WIDTH, height: CARD_HEIGHT, rgb, text: { Software: GENERATOR } });
  }
  const length = Number.isFinite(seconds) && seconds > 0 ? `, ${fmtTime(seconds)}` : '';
  const description = cleanText(options.description ?? '', MAX_DESCRIPTION) || `${ARTICLE[input.kind]} ${format} module${length}, playable in the browser.`;

  const moduleUrl = moduleUrlOption ?? new URL(input.name, pageUrl).href;
  const s = {
    title, description, format, site, pageUrl, moduleUrl,
    oembedUrl: new URL('oembed.json', pageUrl).href,
    imageUrl: new URL('card.png', pageUrl).href, imageWidth, imageHeight,
    embedUrl: `${player}?song=${encodeURIComponent(moduleUrl)}&title=${encodeURIComponent(title)}`,
    trackerUrl: `${new URL('../player/', player).href}?song=${encodeURIComponent(moduleUrl)}`,
    homeUrl: new URL('../', player).href,
  };
  const files = [
    { name: 'index.html', bytes: Buffer.from(pageHtml(s)) },
    { name: 'oembed.json', bytes: Buffer.from(oembedJson(s)) },
    { name: 'card.png', bytes: Buffer.from(card) },
  ];
  if (!moduleUrlOption) files.push({ name: input.name, bytes: Buffer.from(input.bytes) });
  return { files, notes, info: { ...s, moduleName: input.name, kind: input.kind, seconds } };
}

/** Whether a file on disk is the same as `bytes` (a card with the same pixels counts as the same). */
function sameFile(file, name, bytes) {
  let disk;
  try { disk = fs.readFileSync(file); } catch { return false; }
  return disk.equals(bytes) || (name.endsWith('.png') && samePixels(disk, bytes));
}

/** The names among `files` whose copy in `outDir` is missing or different. */
export function staleFiles(outDir, files) {
  return files.filter((f) => !sameFile(path.join(outDir, f.name), f.name, f.bytes)).map((f) => f.name);
}

/**
 * Writes `files` into `outDir` (made if missing). Refuses, writing nothing, when it would replace a
 * file it did not write: an index.html without the generator tag, or any other of its files while
 * no such index.html is there. Returns the names written.
 */
export function writeShare(outDir, files) {
  const index = path.join(outDir, 'index.html');
  const ownIndex = fs.existsSync(index) && fs.readFileSync(index, 'utf8').includes(`<meta name="generator" content="${GENERATOR}">`);
  const refused = [];
  for (const f of files) {
    const p = path.join(outDir, f.name);
    let st = null;
    try { st = fs.lstatSync(p); } catch { /* not there */ }
    if (!st) continue;
    if (!st.isFile()) refused.push(`${f.name} (not a regular file)`);
    else if (!ownIndex) refused.push(f.name);
  }
  if (refused.length) {
    throw new ShareError(`refusing to write into ${outDir}: ${refused.join(', ')} ${refused.length === 1 ? 'is' : 'are'} there and ` +
      `not from cozy-share (no index.html with <meta name="generator" content="${GENERATOR}">). Use an empty or new --out.`);
  }
  fs.mkdirSync(outDir, { recursive: true });
  for (const f of files) fs.writeFileSync(path.join(outDir, f.name), f.bytes);
  return files.map((f) => f.name);
}

// ---- the command line ------------------------------------------------------------------------------------

async function main(argv = process.argv.slice(2)) {
  const str = { type: 'string' };
  const { values: v, positionals } = parseCli(USAGE, {
    url: str, out: str, title: str, description: str, 'module-url': str, player: str, image: str, site: str, check: { type: 'boolean' },
  }, argv);
  if (positionals.length !== 1) usageError(USAGE, positionals.length ? 'give one song or module' : '');
  const [file] = positionals;
  const outDir = v.out ?? path.join('build', 'share', path.basename(file).replace(/\.[^.]+$/, ''));
  let built;
  try {
    built = await buildShare(file, { url: v.url, title: v.title, description: v.description, moduleUrl: v['module-url'], player: v.player, image: v.image, site: v.site });
  } catch (e) {
    if (e instanceof ShareError) { console.error(`share: ${e.message}`); process.exit(1); }
    throw e;
  }
  for (const n of built.notes) console.warn(`note: ${n}`);
  if (v.check) {
    const stale = staleFiles(outDir, built.files);
    if (stale.length) { console.error(`${outDir}: out of date: ${stale.join(', ')} (run without --check to write)`); process.exit(1); }
    console.log(`${outDir}: up to date (${built.files.map((f) => f.name).join(', ')})`);
    return;
  }
  try {
    writeShare(outDir, built.files);
  } catch (e) {
    if (e instanceof ShareError) { console.error(`share: ${e.message}`); process.exit(1); }
    throw e;
  }
  for (const f of built.files) console.log(`${path.join(outDir, f.name)} (${f.bytes.length} bytes)`);
  console.log(`page: ${built.info.pageUrl}\nplayer: ${built.info.embedUrl}`);
}

if (isMain(import.meta.url)) await main();
