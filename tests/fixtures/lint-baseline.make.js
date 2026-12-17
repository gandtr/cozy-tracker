#!/usr/bin/env node
// Writes the lint baseline that tests/lint-instruments.test.js holds the current code to: what the
// lint, its analysis core and hosted admission printed for songs without IT instrument settings
// before the analysis learned instruments (main at 5c845ff). Run it against a checkout of that
// code, never against the code under test:
//
//   node tests/fixtures/lint-baseline.make.js <old-checkout> <captured.jsonl>
//
// It writes two files here:
// - lint-baseline-songs.json: every song in songs/, examples/ and tests/fixtures/ through
//   analyzeSong (the Node adapter), tools/lint.js (text, --json, --strict) and hosted admission
//   (admitSong, buildHosted(...).lint without a render), outputs in full, the checkout's path as <ROOT>.
// - lint-baseline-captured.jsonl.br: every distinct call to analyzeSongCore the test suite made,
//   songs with an `instrument` on a sample left out, as { song, opts, meta, out }: opts without
//   sampleMeta (non-finite numbers as strings), meta the sampleMeta answer per sample (null for synth
//   and SID samples, { throws } where it threw), out the SHA-256 of JSON.stringify(result).
//   <captured.jsonl> came from running `npm test` in the old checkout with analyzeSongCore wrapped
//   to append one such line per call (the wrapper called the original and hashed its result).
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { pathToFileURL, fileURLToPath } from 'node:url';

const [old, captured] = process.argv.slice(2);
if (!old || !captured) { console.error('usage: node tests/fixtures/lint-baseline.make.js <old-checkout> <captured.jsonl>'); process.exit(2); }
const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '../..');
const load = (rel) => import(pathToFileURL(path.join(path.resolve(old), rel)).href);
const { analyzeSong } = await load('tools/song-analysis.js');
const { admitSong } = await load('tools/hosted/admit.js');
const { buildHosted } = await load('tools/hosted/build.js');

export const baselineSongs = () => ['songs', 'examples/adaptive-starter', 'tests/fixtures']
  .flatMap((dir) => fs.readdirSync(path.join(ROOT, dir)).filter((f) => f.endsWith('.json') && !f.startsWith('lint-baseline'))
    .sort().map((f) => `${dir}/${f}`));

const out = {};
for (const rel of baselineSongs()) {
  const song = JSON.parse(fs.readFileSync(path.join(ROOT, rel), 'utf8'));
  const lint = (...args) => {
    const r = spawnSync(process.execPath, [path.join(old, 'tools/lint.js'), rel, ...args], { cwd: ROOT, encoding: 'utf8' });
    return { status: r.status, stdout: r.stdout, stderr: r.stderr };
  };
  out[rel] = {
    analyzeSong: analyzeSong(song),
    lint: lint(), lintJson: lint('--json'), lintStrict: lint('--strict'),
    admit: admitSong(song),
    hostedLint: (await buildHosted(song, { render: false })).lint,
  };
}
// The old checkout's root appears in file errors: written as <ROOT>, as the test writes its own.
const text = JSON.stringify(out, null, 1).split(JSON.stringify(path.resolve(old)).slice(1, -1)).join('<ROOT>');
fs.writeFileSync(path.join(HERE, 'lint-baseline-songs.json'), `${text}\n`);

const seen = new Map();
for (const line of fs.readFileSync(captured, 'utf8').split('\n')) {
  if (!line) continue;
  const r = JSON.parse(line);
  if (Array.isArray(r.song?.samples) && r.song.samples.some((s) => s && typeof s === 'object' && s.instrument !== undefined)) continue;
  const k = crypto.createHash('sha256').update(JSON.stringify([r.song, r.opts, r.meta])).digest('hex');
  if (!seen.has(k)) seen.set(k, r);
}
const lines = [...seen.entries()].sort(([a], [b]) => (a < b ? -1 : 1)).map(([, r]) => JSON.stringify(r)).join('\n') + '\n';
fs.writeFileSync(path.join(HERE, 'lint-baseline-captured.jsonl.br'), zlib.brotliCompressSync(lines, {
  params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 11, [zlib.constants.BROTLI_PARAM_SIZE_HINT]: lines.length } }));
console.log(`${Object.keys(out).length} songs, ${seen.size} captured calls`);
