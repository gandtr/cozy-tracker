#!/usr/bin/env node
/**
 * hosted-build-cli — build a song as the hosted studio does (tools/hosted/build.js): admission,
 * hosted samples only, the IT module (or the .sid for a SID song), a bounded render and the lint.
 *
 * Usage: node tools/hosted-build-cli.js <song.json> [--assets <dir>] [--out <dir>] [--rate 48000]
 *                                       [--model 6581|8580] [--recipe '<json>'] [--emit mod,mid]
 *
 * --assets names a directory with an assets.json manifest:
 *   { "<id>": { "sha256": "<hex>", "file": "<path relative to the directory>" } }
 * Only the entries the song uses are read: each file must hash to its sha256, and is sized from its
 * WAV header (decoded only after admission accepts it). Entries the song does not use are checked
 * for shape and containment only; their files are not read or hashed. The manifest, its entry
 * count and the files the song uses (together) are bounded before they are read
 * (tools/hosted/assets.js MAX_MANIFEST_BYTES, MAX_MANIFEST_ENTRIES, MAX_ASSET_FILE_BYTES).
 *
 * --out (default build/hosted/<song>) receives song.it or song.sid, song.wav (the render; nothing
 * is played), lint.json and report.json. A run first removes every file of those names (and the
 * exports'), so the directory holds only what this run wrote; other files there are left alone.
 * Exits 0 only when the build is ok.
 *
 * --recipe renders what an export would (buildHosted's `recipe`) instead of the song
 * played once: `{"id":"route-v1","steps":[{"section","repeats","intensity"}],"ending":"fade"|
 * "ring-out"|"loop-seam"[,"tailSeconds"]}` or `{"id":"loop-v1"}`. A route or loop recipe without
 * `rate` takes --rate. song.wav is then that render, and report.json carries the recipe and, in
 * `stats`, the route's switches, end and tail (or the loop's points).
 *
 * --emit adds exports of a song that built, each reported under `exports` in report.json; neither
 * changes the exit status. report.json is written before the exports run, with each export as
 * { ok: false, reasons: [...did not finish] }, and rewritten with each export's outcome:
 * - `mod`: song.mod, a 4-channel ProTracker module (tools/json2mod.js, from the hosted samples),
 *   written only when the song is eligible: an IT song of at most 4 channels that json2mod
 *   converts and tools/mod-check.js passes (tuning and images as ptplayer plays it). Otherwise
 *   `exports.mod` is { ok: false, reasons } and says why; either way `warnings` lists what the
 *   conversion did not carry over.
 * - `mid`: song.mid, a format 1 MIDI file (tools/json2midi.js), with its report (tracks, markers,
 *   what was dropped or approximated) in `exports.mid.report`.
 */
import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { buildHosted } from './hosted/build.js';
import { POLICY } from './hosted/policy.js';
import { describeAsset, MAX_MANIFEST_BYTES, MAX_MANIFEST_ENTRIES, MAX_ASSET_FILE_BYTES } from './hosted/assets.js';
import { resolveHostedSamples } from './hosted/resolve.js';
import { readDriver } from './json2sid.js';
import { renderSid } from './sid-run.js';
import { songToMod } from './json2mod.js';
import { parseMod, checkMod } from './mod-check.js';
import { songToMidi } from './json2midi.js';
import { outputClash } from './cli.js';

const USAGE = "Usage: node tools/hosted-build-cli.js <song.json> [--assets <dir>] [--out <dir>] [--rate 48000] [--model 6581|8580] [--recipe '<json>'] [--emit mod,mid]";
// beforeExit: set while the inputs are read (removeStaleOutputs below), so a run that stops there
// still leaves no earlier build's files behind it.
let beforeExit = null;
const fail = (text) => { const hook = beforeExit; beforeExit = null; hook?.(); console.error(text); process.exit(1); };

let values, positionals;
try {
  ({ values, positionals } = parseArgs({
    allowPositionals: true,
    options: { assets: { type: 'string' }, out: { type: 'string' }, rate: { type: 'string', default: '48000' }, model: { type: 'string' },
      recipe: { type: 'string' }, emit: { type: 'string' } },
  }));
} catch (e) {
  fail(`${e.message}\n${USAGE}`);
}
if (positionals.length !== 1) fail(USAGE);
const [songFile] = positionals;
if (!/^\d+$/.test(values.rate)) fail('--rate must be a whole number of Hz (22050, 44100 or 48000)');
const rate = Number(values.rate);
if (values.model !== undefined && !['6581', '8580'].includes(values.model)) fail('--model must be 6581 or 8580');
/** The --recipe value: a JSON object with an id; route and loop recipes default their rate to --rate. */
function parseRecipe(text) {
  if (text === undefined) return undefined;
  let recipe;
  try { recipe = JSON.parse(text); } catch (e) { fail(`--recipe: ${e.message}`); }
  if (recipe === null || typeof recipe !== 'object' || Array.isArray(recipe) || typeof recipe.id !== 'string')
    fail('--recipe must be a JSON object with an "id" (default-v1, route-v1 or loop-v1)');
  return recipe.id !== 'default-v1' && recipe.rate === undefined ? { ...recipe, rate } : recipe;
}
const recipe = parseRecipe(values.recipe);
const EXPORTS = ['mod', 'mid'];
const emit = values.emit === undefined ? [] : [...new Set(values.emit.split(','))];
if (values.emit !== undefined && (!emit.length || emit.some((e) => !EXPORTS.includes(e)))) fail(`--emit takes ${EXPORTS.join(' and/or ')}, separated by commas\n${USAGE}`);
const outDir = values.out ?? path.resolve('build', 'hosted', path.basename(songFile, path.extname(songFile)));
// Every file this CLI writes in outDir. A run removes them all before anything else, so no earlier
// run's module, render, export or report can pass for this run's.
const REPORT_TMP = '.report.json.tmp';
const OUTPUTS = ['song.it', 'song.sid', 'song.wav', ...EXPORTS.map((kind) => `song.${kind}`), 'lint.json', 'report.json', REPORT_TMP];

/** A regular file's bytes, refused from its size (fstat) before any of it is read when that is over `limit`. */
function readBounded(file, limit) {
  const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK ?? 0)); // a FIFO must not block the open
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) throw new Error('not a regular file');
    if (stat.size > limit) throw new Error(`${stat.size} bytes, over the limit of ${limit}`);
    const bytes = Buffer.alloc(stat.size);
    let n = 0, got;
    while (n < bytes.length && (got = fs.readSync(fd, bytes, n, bytes.length - n, n)) > 0) n += got;
    return new Uint8Array(bytes.buffer, bytes.byteOffset, n);
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * Reads <dir>/assets.json into one map of metadata and bytes for the assets the song uses. Every
 * entry is checked for shape and containment; only the used ones are read, hashed and sized from
 * their WAV headers (nothing is decoded here).
 */
async function readAssets(dir, song, files) {
  const manifestFile = path.join(dir, 'assets.json');
  files.push(manifestFile);
  let manifest;
  try { manifest = JSON.parse(Buffer.from(readBounded(manifestFile, MAX_MANIFEST_BYTES)).toString('utf8')); } catch (e) { fail(`${manifestFile}: ${e.message}`); }
  if (manifest === null || typeof manifest !== 'object' || Array.isArray(manifest)) fail(`${manifestFile}: expected an object of assets`);
  const count = Object.keys(manifest).length;
  if (count > MAX_MANIFEST_ENTRIES) fail(`${manifestFile}: ${count} assets (limit ${MAX_MANIFEST_ENTRIES})`);
  const used = new Set(song !== null && typeof song === 'object' && Array.isArray(song.samples)
    ? song.samples.filter((s) => s !== null && typeof s === 'object' && typeof s.asset === 'string').map((s) => s.asset) : []);
  const assets = {};
  let total = 0; // bytes of the used files read so far
  let base;
  try { base = fs.realpathSync(dir); } catch (e) { fail(`${dir}: ${e.message}`); }
  for (const [id, entry] of Object.entries(manifest)) {
    if (entry === null || typeof entry !== 'object' || typeof entry.sha256 !== 'string' || typeof entry.file !== 'string')
      fail(`${manifestFile}: asset ${JSON.stringify(id)} needs "sha256" and "file"`);
    // Containment after symlinks are resolved: a link inside the directory may point out of it.
    let file;
    try { file = fs.realpathSync(path.resolve(base, entry.file)); } catch (e) { fail(`asset ${JSON.stringify(id)} (${entry.file}): ${e.message}`); }
    if (path.isAbsolute(entry.file) || !file.startsWith(base + path.sep)) fail(`asset ${JSON.stringify(id)}: ${entry.file} is outside ${dir}`);
    files.push(file);
    if (!used.has(id)) continue;
    let bytes, meta;
    try {
      bytes = readBounded(file, MAX_ASSET_FILE_BYTES - total);
      total += bytes.byteLength;
      meta = await describeAsset(bytes);
    } catch (e) { fail(`asset ${JSON.stringify(id)} (${entry.file}): ${e.message}`); }
    if (meta.sha256 !== entry.sha256.toLowerCase())
      fail(`asset ${JSON.stringify(id)} (${entry.file}): sha256 ${meta.sha256} does not match the manifest's ${entry.sha256}`);
    assets[id] = { ...meta, bytes };
  }
  return assets;
}

/** 16-bit PCM WAV of a render; mono when both sides are one array (cRSID). */
function wavFile({ left, right, frames, rate: hz }) {
  const sides = left === right || left.buffer === right.buffer && left.byteOffset === right.byteOffset ? [left] : [left, right];
  const n = sides.length, data = Buffer.alloc(44 + frames * 2 * n);
  data.write('RIFF', 0); data.writeUInt32LE(36 + frames * 2 * n, 4); data.write('WAVE', 8);
  data.write('fmt ', 12); data.writeUInt32LE(16, 16); data.writeUInt16LE(1, 20); data.writeUInt16LE(n, 22);
  data.writeUInt32LE(hz, 24); data.writeUInt32LE(hz * 2 * n, 28); data.writeUInt16LE(2 * n, 32); data.writeUInt16LE(16, 34);
  data.write('data', 36); data.writeUInt32LE(frames * 2 * n, 40);
  const clamp = (v) => Math.max(-32768, Math.min(32767, Math.round(v * 32767)));
  let off = 44;
  for (let i = 0; i < frames; i++) for (const side of sides) { data.writeInt16LE(clamp(side[i]), off); off += 2; }
  return data;
}

const MOD_CHANNELS = 4;
/**
 * The song as a ProTracker module, when it is eligible: { ok: true, channels, bytes, patterns,
 * orders, warnings, buffer }, or { ok: false, reasons, channels?, warnings? } saying why not.
 * `warnings` is json2mod's "not carried over / approximated" list as [{ message, count }].
 */
async function exportMod(song, assets) {
  if (song.sid !== undefined) return { ok: false, reasons: ['a SID song has no MOD export'] };
  const channels = Math.max(...song.patterns.map((p) => p.channels.length));
  if (channels > MOD_CHANNELS)
    return { ok: false, channels, reasons: [`the song has ${channels} channels; a ProTracker MOD holds ${MOD_CHANNELS} (arrange it for ${MOD_CHANNELS} first)`] };
  let mod;
  try {
    mod = songToMod(song, { samples: await resolveHostedSamples(song, assets) });
  } catch (e) {
    return { ok: false, channels, reasons: [e?.message ?? String(e)] };
  }
  const warnings = [...mod.warnings].map(([message, count]) => ({ message, count }));
  const { fails } = checkMod(parseMod(mod.buffer));
  if (fails.length) return { ok: false, channels, reasons: fails.map((f) => `mod-check: ${f}`), warnings };
  return { ok: true, channels, bytes: mod.buffer.length, patterns: mod.patterns, orders: mod.order.length, warnings, buffer: mod.buffer };
}

/** The song as a format 1 MIDI file: { ok: true, bytes, report, buffer } or { ok: false, reasons }. Asset lengths come from the manifest's entries. */
function exportMidi(song, assets) {
  const sampleMeta = (s) => (s.asset !== undefined && Object.hasOwn(assets, s.asset) ? { frames: assets[s.asset].frames, samplerate: assets[s.asset].samplerate } : null);
  try {
    // The walk plays pattern loops and row delays out and goes past jumps back, which admission does not count: hold it to
    // the policy's music length and channel ticks (events and bytes keep json2midi's own budgets).
    const { bytes, report } = songToMidi(song, { sampleMeta, maxSeconds: POLICY.maxAudioSeconds, maxWork: POLICY.maxAnalysisWork });
    return { ok: true, bytes: bytes.length, report, buffer: bytes };
  } catch (e) {
    return { ok: false, reasons: [e?.message ?? String(e)] };
  }
}

// Every input is read before the output directory is touched: the song, the assets manifest and
// each asset file it names (`inputs` grows as they are found). None of them may be a file this CLI
// owns in outDir, under any name: it would be removed before it was read, or overwritten after.
// Such a run is refused and leaves everything as it was. Otherwise the previous run's outputs are
// removed, also when reading an input fails, so no earlier report can pass for this run's.
const inputs = [songFile];
const owned = OUTPUTS.map((name) => path.join(outDir, name));
function removeStaleOutputs() {
  if (outputClash(inputs, owned)) return; // never delete an input
  for (const file of owned) {
    try { fs.rmSync(file, { force: true }); } catch (e) { beforeExit = null; fail(`${outDir}: ${e.message}`); }
  }
}
beforeExit = removeStaleOutputs;
let song;
try { song = JSON.parse(fs.readFileSync(songFile, 'utf8')); } catch (e) { fail(`${songFile}: ${e.message}`); }
const assets = values.assets === undefined ? {} : await readAssets(values.assets, song, inputs);
beforeExit = null;
const clash = outputClash(inputs, owned);
if (clash) fail(`${clash}: choose another --out`);
removeStaleOutputs();
const result = await buildHosted(song, { assets, rate, model: values.model, sidDriver: readDriver(), renderSid, recipe });

const { left, right, ...stats } = result.render ?? {};
const { report, ...admission } = result.admission ?? {};
fs.mkdirSync(outDir, { recursive: true });
const written = [];
const write = (name, bytes) => { fs.writeFileSync(path.join(outDir, name), bytes); written.push(name); };
if (result.it) write('song.it', result.it);
if (result.sid) write('song.sid', result.sid);
if (result.render) write('song.wav', wavFile(result.render));
// The reports go next to the build's files before any export runs, so a consumer always finds one;
// report.json is then rewritten (whole, by a rename) with each export's outcome.
const exportsOut = Object.fromEntries(emit.map((kind) => [kind, { ok: false,
  reasons: [result.ok ? 'the export did not finish' : 'the build failed, so nothing was exported'] }]));
const writeReport = () => {
  fs.writeFileSync(path.join(outDir, REPORT_TMP), JSON.stringify({
    ok: result.ok, errors: result.errors, ...(recipe ? { recipe } : {}),
    admission: result.admission ? { ...admission, metrics: report?.metrics ?? null } : null,
    stats: result.render ? stats : null,
    ...(emit.length ? { exports: exportsOut } : {}),
  }, null, 1));
  fs.renameSync(path.join(outDir, REPORT_TMP), path.join(outDir, 'report.json'));
  if (!written.includes('report.json')) written.push('report.json');
};
write('lint.json', JSON.stringify(result.lint, null, 1));
writeReport();
// The exports asked for: only of a song that built, and never a reason for the build to fail.
const exportLines = [];
for (const kind of emit) {
  const file = `song.${kind}`;
  if (!result.ok) { exportLines.push(`${kind}: not written: ${exportsOut[kind].reasons.join('; ')}`); continue; }
  const made = kind === 'mod' ? await exportMod(song, assets) : exportMidi(song, assets);
  const { buffer, ...rest } = made;
  if (made.ok) write(file, buffer);
  exportsOut[kind] = { ...rest, ...(made.ok ? { file } : {}) };
  writeReport();
  exportLines.push(!made.ok ? `${kind}: not written: ${made.reasons.join('; ')}`
    : kind === 'mod' ? `mod: ${file} (${made.bytes} bytes, ${made.patterns} patterns, ${made.warnings.length} conversion notes, mod-check ok)`
      : `mid: ${file} (${made.bytes} bytes, ${made.report.tracks.length} instrument tracks, ${made.report.markers.length} markers, ` +
        `${made.report.dropped.length} dropped and ${made.report.approximated.length} approximated features)`);
}

console.log(`${outDir}: ${written.join(', ')}`);
for (const line of exportLines) console.log(line);
if (result.render) console.log(`${stats.seconds.toFixed(2)}s @ ${stats.rate}Hz, peak ${stats.peakDbfs.toFixed(1)} dBFS, rms ${stats.rmsDbfs.toFixed(1)} dBFS (rendered, not played)`);
console.log(`lint: ${result.lint.warnings.length} warnings, ${result.lint.limitations.length} limitations`);
if (!result.ok) {
  for (const e of result.errors) console.error(e);
  process.exit(1);
}
