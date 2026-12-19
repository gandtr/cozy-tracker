#!/usr/bin/env node
/**
 * embed-version: the version tag on the embed player's scripts (embed/index.html and embed/embed.js).
 *
 *   node tools/embed-version.js           # write the tag
 *   node tools/embed-version.js --check   # exit 1 if the tag is out of date
 *
 * The site's host tells browsers to keep a script for hours and a page for minutes. So the page
 * names its scripts with a tag (`embed.js?v=<tag>`), and embed.js names the files it imports with
 * the same tag: when any of them changes the tag changes, the addresses change, and a returning
 * visitor gets the new files with the next copy of the page instead of hours later.
 *
 * The tag is the first ten hex digits of a SHA-256 over those files: embed/index.html,
 * embed/boot.js, embed/embed.js and every file embed.js imports (with the tags themselves left
 * out, so writing the tag does not change it). Files further down (a worker, an audio worklet,
 * what the imported files import) keep their plain addresses and the host's own lifetime.
 * tests/embed.test.js runs the check: after changing any of those files, run this tool.
 * Run it from a checkout of the repository (the npm package has no embed/).
 */
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { parseCli, usageError, isMain } from './cli.js';
import { PACKAGE_ROOT } from './resolve-sample.js';

const USAGE = 'Usage: node tools/embed-version.js [--check]';
const PAGE = 'embed/index.html', SCRIPT = 'embed/embed.js';
const TAG = /\?v=[0-9a-f]+/g;
// A local file embed.js imports, statically or with import(): the quote, the path, its tag if any.
const IMPORT = /(\bfrom\s+|\bimport\s*\(\s*)(['"])(\.{1,2}\/[^'"?]+)(\?v=[0-9a-f]+)?\2/g;
// The page's own scripts: <script … src="boot.js"> and <script … src="embed.js">.
const PAGE_SCRIPT = /(<script\b[^>]*\bsrc=")((?:boot|embed)\.js)(\?v=[0-9a-f]+)?(")/g;

/** The files the tag covers, as repository paths: the page, its scripts and what embed.js imports. */
export function taggedFiles(root = PACKAGE_ROOT) {
  const script = fs.readFileSync(path.join(root, SCRIPT), 'utf8');
  const imports = [...script.matchAll(IMPORT)].map((m) => path.posix.normalize(path.posix.join(path.posix.dirname(SCRIPT), m[3])));
  return [PAGE, 'embed/boot.js', SCRIPT, ...[...new Set(imports)].sort()];
}

/** The tag for the files as they are now. */
export function embedTag(root = PACKAGE_ROOT) {
  const hash = createHash('sha256');
  for (const rel of taggedFiles(root)) {
    const bytes = fs.readFileSync(path.join(root, rel));
    // The two files that carry the tag are hashed without it.
    hash.update(`${rel}\n`).update(rel === PAGE || rel === SCRIPT ? bytes.toString('utf8').replace(TAG, '') : bytes).update('\n');
  }
  return hash.digest('hex').slice(0, 10);
}

/** The page and the script with `tag` on every address it belongs on: [{ rel, text }]. */
export function stamped(tag, root = PACKAGE_ROOT) {
  const page = fs.readFileSync(path.join(root, PAGE), 'utf8').replace(PAGE_SCRIPT, (_m, open, name, _old, close) => `${open}${name}?v=${tag}${close}`);
  const script = fs.readFileSync(path.join(root, SCRIPT), 'utf8').replace(IMPORT, (_m, lead, quote, file) => `${lead}${quote}${file}?v=${tag}${quote}`);
  return [{ rel: PAGE, text: page }, { rel: SCRIPT, text: script }];
}

/** The files whose tag is missing or old. */
export function staleEmbed(root = PACKAGE_ROOT) {
  return stamped(embedTag(root), root).filter((f) => fs.readFileSync(path.join(root, f.rel), 'utf8') !== f.text).map((f) => f.rel);
}

function main(argv = process.argv.slice(2)) {
  const { values: v, positionals } = parseCli(USAGE, { check: { type: 'boolean' } }, argv);
  if (positionals.length) usageError(USAGE, 'no file arguments');
  const tag = embedTag();
  if (v.check) {
    const stale = staleEmbed();
    if (stale.length) { console.error(`embed version: out of date in ${stale.join(', ')}: run node tools/embed-version.js`); process.exit(1); }
    console.log(`embed version: up to date (${tag})`);
    return;
  }
  for (const f of stamped(tag)) fs.writeFileSync(path.join(PACKAGE_ROOT, f.rel), f.text);
  console.log(`embed version: ${tag}`);
}

if (isMain(import.meta.url)) main();
