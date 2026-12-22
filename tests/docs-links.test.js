// Every relative link in the Markdown docs and every local href, src, import and url() in the
// static pages resolves to a file in the repository (and every in-page #anchor to an id).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('../', import.meta.url));

// The tracked files when git is at hand, else what is on disk (build/ is never part of it).
const tracked = (() => {
  try {
    return new Set(execFileSync('git', ['ls-files', '-z'], { cwd: ROOT, encoding: 'utf8' }).split('\0').filter(Boolean));
  } catch {
    return null;
  }
})();
const exists = (rel) => {
  if (rel.startsWith('build/') || rel.startsWith('..')) return false;
  if (tracked) return tracked.has(rel) || [...tracked].some((f) => f.startsWith(rel.endsWith('/') ? rel : rel + '/'));
  return fs.existsSync(path.join(ROOT, rel));
};
const isExternal = (url) => /^(?:[a-z][a-z0-9+.-]*:|\/\/)/i.test(url);
// A local URL as a repository path, resolved against the file it appears in. A directory URL
// ("listen/", "../") means its index.html for a page and the directory itself for a document.
function target(fromFile, url, { page = false } = {}) {
  const clean = url.split('#')[0].split('?')[0];
  if (!clean) return null;
  let rel = path.posix.normalize(path.posix.join(path.posix.dirname(fromFile), decodeURI(clean)));
  if (rel === '.') rel = '';
  if (page && (clean.endsWith('/') || rel === '')) rel = path.posix.join(rel, 'index.html');
  return rel.replace(/\/$/, '');
}

const markdownFiles = (tracked ? [...tracked] : [])
  .filter((f) => f.endsWith('.md') && !f.startsWith('vendor/') && !f.startsWith('player/vendor/'));
const docs = [...new Set(['README.md', 'AGENTS.md', 'CLAUDE.md', 'llms.txt', 'THIRD-PARTY-NOTICES.md',
  ...fs.readdirSync(path.join(ROOT, 'docs')).filter((f) => f.endsWith('.md')).map((f) => `docs/${f}`),
  ...markdownFiles])];

test('every relative Markdown link resolves to a file in the repository', () => {
  const broken = [];
  for (const file of docs) {
    const text = fs.readFileSync(path.join(ROOT, file), 'utf8').replace(/```[\s\S]*?```/g, '');
    for (const m of text.matchAll(/!?\[[^\]]*\]\(\s*<?([^)\s>]+)>?(?:\s+"[^"]*")?\s*\)/g)) {
      const url = m[1];
      if (isExternal(url) || url.startsWith('#')) continue;
      const rel = target(file, url);
      if (!exists(rel)) broken.push(`${file}: ${url}`);
    }
  }
  assert.ok(docs.length >= 6, 'the documents were found');
  assert.deepEqual(broken, []);
});

const sharePages = fs.readdirSync(path.join(ROOT, 's')).map((d) => `s/${d}/index.html`);
const pages = ['index.html', 'listen/index.html', 'x68k/index.html', 'soundtracks/index.html',
  ...['heliobane-pc', 'heliobane-amiga', 'farstrand-pc', 'farstrand-amiga'].map((d) => `soundtracks/${d}/index.html`), 'player/index.html', 'embed/index.html', ...sharePages];
const scripts = ['listen/jukebox.js', 'embed/embed.js', 'x68k/opm-player.js'];

function localReferences(file) {
  // A script's doc comment shows usage from another page: only its code counts.
  let text = fs.readFileSync(path.join(ROOT, file), 'utf8');
  if (file.endsWith('.js')) text = text.replace(/\/\*[\s\S]*?\*\//g, '');
  const refs = [];
  for (const m of text.matchAll(/\b(?:href|src)\s*=\s*"([^"]+)"/g)) refs.push(m[1]);
  for (const m of text.matchAll(/\bimport\s+(?:[^'"]*?\s+from\s+)?['"]([^'"]+)['"]/g)) refs.push(m[1]);
  for (const m of text.matchAll(/url\(\s*["']?([^"')]+)["']?\s*\)/g)) refs.push(m[1]);
  return refs.filter((url) => !isExternal(url) && !url.startsWith('${'));
}

test('every local href, src, import and url() in the pages resolves to a file', () => {
  const broken = [];
  let checked = 0;
  for (const file of [...pages, ...scripts]) {
    const html = fs.readFileSync(path.join(ROOT, file), 'utf8');
    const ids = new Set([...html.matchAll(/\bid="([^"]+)"/g)].map((m) => m[1]));
    for (const url of localReferences(file)) {
      checked++;
      if (url.startsWith('#')) {
        if (!ids.has(url.slice(1))) broken.push(`${file}: ${url} (no such id)`);
        continue;
      }
      const rel = target(file, url, { page: true });
      if (!exists(rel)) broken.push(`${file}: ${url}`);
      // The player's deep links name a song relative to player/.
      const song = /[?&]song=([^&#]+)/.exec(url)?.[1];
      if (song && !exists(target(rel, decodeURIComponent(song)))) broken.push(`${file}: ${url} (song)`);
    }
  }
  assert.ok(checked > 40, `${checked} references were found`);
  assert.deepEqual(broken, []);
});

test('the songs the pages name for loading are in the repository', () => {
  // The tracker's song box default and the jukebox's playlist.
  const player = fs.readFileSync(path.join(ROOT, 'player/index.html'), 'utf8');
  const value = /id="url"[^>]*value="([^"]+)"/.exec(player)?.[1];
  assert.ok(value && exists(target('player/index.html', value)), `player song box default ${value}`);
  const jukebox = fs.readFileSync(path.join(ROOT, 'listen/jukebox.js'), 'utf8');
  const files = [...jukebox.matchAll(/\bfile: '([^']+)'/g)].map((m) => m[1]);
  assert.ok(files.length > 0);
  assert.deepEqual(files.filter((f) => !exists(`demos/${f}`)), []);
  // The landing page's adaptive demo.
  const landing = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');
  for (const m of landing.matchAll(/CozyAdaptive\.create\('([^']+)', '([^']+)'/g)) {
    assert.ok(exists(m[1]) && exists(m[2]), `${m[1]} and ${m[2]}`);
  }
});

test('the landing page states the demo manifest as demos/iron_lantern.cozy.json has it', () => {
  const landing = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');
  const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, 'demos/iron_lantern.cozy.json'), 'utf8'));
  const head = landing.indexOf('<span>iron_lantern.cozy.json</span>');
  const pre = landing.slice(landing.indexOf('<pre>', head) + 5, landing.indexOf('</pre>', head));
  assert.deepEqual(JSON.parse(pre.replace(/<[^>]+>/g, '')), manifest, 'the manifest snippet');
  const sections = Object.keys(manifest.sections);
  const metric = /<div class="m-val">(\d+)<\/div>\s*<div class="m-lbl">sections: ([^<]+)<\/div>/.exec(landing);
  assert.equal(Number(metric[1]), sections.length, 'the section count');
  assert.deepEqual(metric[2].split(', '), sections, 'the section names');
  const layers = /<div class="m-val">(\d+)<\/div>\s*<div class="m-lbl">layers: ([^<]+)<\/div>/.exec(landing);
  assert.equal(Number(layers[1]), manifest.layers.length, 'the layer count');
  assert.deepEqual(layers[2].split(', '), manifest.layers.map((l) => l.name), 'the layer names');
});

test('package.json bin and exports name files that exist', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  for (const [name, file] of Object.entries(pkg.bin)) {
    assert.ok(exists(file), `bin ${name}: ${file}`);
    assert.ok(fs.readFileSync(path.join(ROOT, file), 'utf8').startsWith('#!/usr/bin/env node'), `bin ${name} has a shebang`);
  }
  for (const [name, file] of Object.entries(pkg.exports)) {
    if (!file.includes('*')) assert.ok(exists(file.replace(/^\.\//, '')), `export ${name}: ${file}`);
  }
  // llms.txt lists every command.
  const llms = fs.readFileSync(path.join(ROOT, 'llms.txt'), 'utf8');
  assert.deepEqual(Object.keys(pkg.bin).filter((name) => !llms.includes(`\`${name}\``)), []);
});

test('the README counts the demos and presets the repository has', async () => {
  const readme = fs.readFileSync(path.join(ROOT, 'README.md'), 'utf8');
  const demos = fs.readdirSync(path.join(ROOT, 'demos'));
  const words = ['zero', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine'];
  const m = /`demos\/` holds (\d+) prebuilt modules and (\w+) adaptive manifests/.exec(readme);
  assert.ok(m, 'the README states the demo counts');
  assert.equal(Number(m[1]), demos.filter((f) => f.endsWith('.it')).length);
  assert.equal(words.indexOf(m[2]), demos.filter((f) => f.endsWith('.cozy.json')).length);
  const { PRESETS } = await import('../tools/synth-presets.js');
  assert.match(readme, new RegExp(`one of ${Object.keys(PRESETS).length} named, synthesized`));
});
