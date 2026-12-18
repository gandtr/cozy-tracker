/**
 * What the preview server (tools/preview.js) serves, decided before it listens: the tracker page
 * and the exact set of package files it loads, the MIME types, and the cheap scan of the
 * workspace that the index page lists. Node only.
 *
 * The package files are not a directory listing: they are the static import graph of
 * player/index.html, walked from the page's inline module script through every
 * `import ... from`, `export ... from`, `import()` and `new URL('./x', import.meta.url)` (workers,
 * worklets, the SID player's WASM), plus the SID driver sources the page compiles a SID song with.
 * Every one must lie under player/, tools/, vendor/ or sid/ and have a served extension; anything
 * else in the package (dot files, tests/, docs/, the site) is never served.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { PACKAGE_ROOT, MODULE_EXTS } from './mcp-workspace.js';
import { DRIVER_FILES } from './sid-compile.js';

export const PAGE = 'player/index.html';
const PACKAGE_DIRS = ['player/', 'tools/', 'vendor/', 'sid/'];
const PACKAGE_EXTS = ['.html', '.js', '.wasm', '.s'];

export const MIME = Object.freeze({
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.wasm': 'application/wasm',
  '.wav': 'audio/wav',
  '.s': 'text/plain; charset=utf-8',
  '.sid': 'application/octet-stream',
});
/** The MIME type of a served file, from its name. */
export const mimeOf = (name) => MIME[path.extname(name).toLowerCase()] ?? 'application/octet-stream';

/** What a workspace file is, from its name: 'song', 'manifest', 'module', 'wav' or null (not served). */
export function workspaceKind(name) {
  const n = name.toLowerCase();
  if (n.endsWith('.cozy.json')) return 'manifest';
  if (n.endsWith('.json')) return 'song';
  if (n.endsWith('.wav')) return 'wav';
  if (n.endsWith('.sid') || MODULE_EXTS.some((e) => n.endsWith(e))) return 'module';
  return null;
}

const toPosix = (p) => p.split(path.sep).join('/');

// The relative specifiers a module names: static and dynamic imports, re-exports and
// new URL('./x', import.meta.url). Comments may yield a name that does not exist: those are
// dropped (the walk keeps only files that are there).
const SPECIFIERS = [
  /\b(?:import|export)\b[^'"`;()]*?\bfrom\s*(['"])(\.{1,2}\/[^'"]+)\1/g,
  /\bimport\s*\(?\s*(['"])(\.{1,2}\/[^'"]+)\1/g,
  /\bnew\s+URL\(\s*(['"])(\.{1,2}\/[^'"]+)\1\s*,\s*import\.meta\.url\s*\)/g,
];
export function specifiers(source) {
  const out = new Set();
  for (const re of SPECIFIERS) for (const m of source.matchAll(re)) out.add(m[2]);
  return [...out];
}

/** The page's inline module script (the one <script type="module"> in player/index.html). */
export function inlineScript(html) {
  const open = '<script type="module">';
  const start = html.indexOf(open);
  if (start < 0) throw new Error(`${PAGE} has no inline module script`);
  const end = html.indexOf('</script>', start);
  return html.slice(start + open.length, end);
}

/**
 * The package files the tracker page loads: a Map of URL path ('/player/tracker.js') to the
 * file's real path. Throws when the graph leaves the allowed directories or types.
 */
export function packageFiles(root = PACKAGE_ROOT) {
  const files = new Map();
  const add = (abs) => {
    const rel = toPosix(path.relative(root, abs));
    if (rel.startsWith('..') || path.isAbsolute(rel) || !PACKAGE_DIRS.some((d) => rel.startsWith(d)) ||
      rel.split('/').some((part) => part.startsWith('.')) || !PACKAGE_EXTS.includes(path.extname(rel)))
      throw new Error(`the tracker page loads ${rel}, which the preview does not serve`);
    if (files.has('/' + rel)) return false;
    files.set('/' + rel, fs.realpathSync(abs));
    return true;
  };
  const walk = (abs, source) => {
    for (const spec of specifiers(source)) {
      const target = path.resolve(path.dirname(abs), spec.split(/[?#]/)[0]);
      if (!fs.existsSync(target) || !fs.statSync(target).isFile()) continue;
      if (add(target) && target.endsWith('.js')) walk(target, fs.readFileSync(target, 'utf8'));
    }
  };
  const page = path.join(root, PAGE);
  add(page);
  walk(page, inlineScript(fs.readFileSync(page, 'utf8')));
  for (const f of DRIVER_FILES) add(path.join(root, 'sid', f));
  return files;
}

/** The CSP source for an inline script: 'sha256-…'. */
export const scriptHash = (text) => `'sha256-${crypto.createHash('sha256').update(text, 'utf8').digest('base64')}'`;

// ---- the workspace index ----------------------------------------------------------------------

export const SCAN = Object.freeze({ maxDepth: 6, maxEntries: 5000, maxListed: 500, parseBytes: 2 * 1024 * 1024, headBytes: 64 * 1024 });
const SKIP_DIRS = new Set(['node_modules']);

/**
 * The songs and modules under `root` (a real path), for the index page: [{ rel, kind, title,
 * adaptive }] in path order, and `cut` when a limit stopped the scan. Symlinks are not followed;
 * dot files and dot directories, node_modules and .git are skipped. A .json file is listed when
 * it reads as a song (patterns and order); its title and whether it is adaptive come from the
 * parsed file, or from its first bytes when it is large. A module is adaptive when a .cozy.json
 * manifest sits beside it.
 */
export function scanWorkspace(root, limits = SCAN) {
  const found = [];
  let entries = 0, cut = false;
  const visit = (dir, depth) => {
    let names;
    try { names = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    names.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const d of names) {
      if (cut) return;
      if (++entries > limits.maxEntries || found.length >= limits.maxListed) { cut = true; return; }
      if (d.name.startsWith('.')) continue;
      const abs = path.join(dir, d.name);
      if (d.isDirectory()) {
        if (SKIP_DIRS.has(d.name)) continue;
        if (depth < limits.maxDepth) visit(abs, depth + 1); else cut = true;
        continue;
      }
      if (!d.isFile()) continue; // symlinks and the rest are not listed
      const kind = workspaceKind(d.name);
      if (kind === 'song') { const s = readSongHead(abs, limits); if (s) found.push({ rel: toPosix(path.relative(root, abs)), kind, ...s }); }
      else if (kind === 'module') found.push({ rel: toPosix(path.relative(root, abs)), kind, title: null,
        adaptive: fs.existsSync(abs.replace(/\.[^./\\]+$/, '') + '.cozy.json') });
    }
  };
  visit(root, 0);
  return { files: found, cut };
}

function readSongHead(abs, limits) {
  let size;
  try { size = fs.statSync(abs).size; } catch { return null; }
  if (size <= limits.parseBytes) {
    let j;
    try { j = JSON.parse(fs.readFileSync(abs, 'utf8')); } catch { return null; }
    if (!j || typeof j !== 'object' || !Array.isArray(j.patterns) || !Array.isArray(j.order)) return null;
    return { title: typeof j.title === 'string' ? j.title : null, adaptive: !!j.adaptive && typeof j.adaptive === 'object' };
  }
  const buf = Buffer.alloc(limits.headBytes);
  let n = 0;
  try { const fd = fs.openSync(abs, 'r'); try { n = fs.readSync(fd, buf, 0, buf.length, 0); } finally { fs.closeSync(fd); } } catch { return null; }
  const head = buf.subarray(0, n).toString('utf8');
  if (!/^\s*\{/.test(head) || !/"(patterns|order|samples)"\s*:/.test(head)) return null;
  const t = /"title"\s*:\s*"((?:[^"\\]|\\.){0,200})"/.exec(head);
  let title = null;
  if (t) try { title = JSON.parse(`"${t[1]}"`); } catch { /* left out */ }
  return { title, adaptive: /"adaptive"\s*:\s*\{/.test(head) };
}
