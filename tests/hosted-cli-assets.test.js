// tools/hosted-build-cli.js on untrusted assets and a reused --out: the manifest and the files it
// names are bounded before they are read, only the assets the song uses are read, and they are sized
// from their headers, so nothing is decoded before admission accepts it; every run leaves only its
// own files in --out; report.json is there before any export runs. The CLI runs in a child with an
// allocation guard, so a regression fails the test instead of allocating gigabytes.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { wavBytes } from './tracker-page-harness.js';
import { sha256Hex, MAX_MANIFEST_BYTES, MAX_MANIFEST_ENTRIES, MAX_ASSET_FILE_BYTES } from '../tools/hosted/assets.js';
import { POLICY } from '../tools/hosted/policy.js';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const CLI = path.join(ROOT, 'tools', 'hosted-build-cli.js');
// Arrays: tools/wav.js decodes into one per channel. Typed arrays: a render allocates its buffers
// once at the policy's length (maxAudioSeconds + 2 at 48 kHz, 17,376,000 floats), which is allowed.
const ARRAY_LIMIT = 2_000_000, TYPED_LIMIT = 32_000_000;

const tmpDir = (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cozy-hosted-cli-assets-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
};

// Throws on any Array or typed array constructed with a length over its limit: decoding a long WAV
// (tools/wav.js readWav) does that; reading and hashing its bytes (Buffers) does not.
const GUARD = `const guard = (C, limit) => new Proxy(C, {
  construct(target, args, newTarget) {
    if (typeof args[0] === 'number' && args[0] > limit) throw new RangeError('allocation guard: ' + target.name + '(' + args[0] + ')');
    return Reflect.construct(target, args, newTarget);
  },
  apply(target, self, args) {
    if (typeof args[0] === 'number' && args[0] > limit) throw new RangeError('allocation guard: ' + target.name + '(' + args[0] + ')');
    return Reflect.apply(target, self, args);
  },
});
globalThis.Array = guard(Array, ${ARRAY_LIMIT});
for (const name of ['Int8Array', 'Uint8Array', 'Uint8ClampedArray', 'Int16Array', 'Uint16Array', 'Int32Array', 'Uint32Array', 'Float32Array', 'Float64Array'])
  globalThis[name] = guard(globalThis[name], ${TYPED_LIMIT});
`;
// Kills the process (SIGKILL: no handler, no cleanup) as it starts writing song.mid.
const KILL_ON_MID = `import fs from 'node:fs';
const write = fs.writeFileSync;
fs.writeFileSync = function (file, ...rest) {
  if (String(file).endsWith('song.mid')) process.kill(process.pid, 'SIGKILL');
  return write.call(this, file, ...rest);
};
`;

/** Runs the CLI with the guard (and any other preloads): { status, signal, stdout, stderr, files, report }. */
function run(dir, songFile, out, args = [], preloads = []) {
  const imports = [];
  for (const [name, code] of [['guard.mjs', GUARD], ...preloads]) {
    const file = path.join(dir, name);
    fs.writeFileSync(file, code);
    imports.push('--import', pathToFileURL(file).href);
  }
  const r = spawnSync(process.execPath, [...imports, CLI, songFile, '--out', out, ...args], { encoding: 'utf8', timeout: 120000 });
  const reportFile = path.join(out, 'report.json');
  return { ...r, files: fs.existsSync(out) ? fs.readdirSync(out).sort() : [],
    report: fs.existsSync(reportFile) ? JSON.parse(fs.readFileSync(reportFile, 'utf8')) : null };
}

const writeJson = (file, value) => { fs.writeFileSync(file, JSON.stringify(value)); return file; };
const synthSong = (extra = {}) => ({ title: 'synth', bpm: 125, ticks: 6, samples: [{ name: 'lead', synth: { wave: 'square' } }],
  order: [0], patterns: [{ rows: 8, channels: [{ 0: { note: 'C-5', instrument: 0 }, 6: { note: '^^' } }] }], ...extra });

/**
 * A mono WAV of `frames` frames at `bits` (8 or 16) without building its samples in memory: the
 * header of a wavBytes WAV, rewritten for that length and depth, then the file extended with zeros.
 */
function longWav(file, frames, bits = 16) {
  const head = Buffer.from(wavBytes(1).subarray(0, 44));
  const data = frames * (bits / 8);
  head.writeUInt32LE(36 + data, 4);
  head.writeUInt32LE(22050 * (bits / 8), 28); head.writeUInt16LE(bits / 8, 32); head.writeUInt16LE(bits, 34);
  head.writeUInt32LE(data, 40);
  fs.writeFileSync(file, head);
  fs.truncateSync(file, 44 + data);
  return file;
}

// One frame over the policy's sample data as 16-bit mono.
const OVER_FRAMES = POLICY.maxSampleBytes16 / 2 + 1;

test('an asset the song does not use is not read, hashed or decoded', async (t) => {
  const dir = tmpDir(t), assets = path.join(dir, 'assets');
  fs.mkdirSync(assets);
  assert.equal(OVER_FRAMES, 4_194_305);
  longWav(path.join(assets, 'unused.wav'), OVER_FRAMES);
  // its sha256 is wrong as well: an entry the song does not use is checked for shape and containment only
  writeJson(path.join(assets, 'assets.json'), { unused: { sha256: '0'.repeat(64), file: 'unused.wav' } });
  const r = run(dir, writeJson(path.join(dir, 'song.json'), synthSong()), path.join(dir, 'out'), ['--assets', assets]);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.report.ok, true);
  assert.deepEqual(r.files, ['lint.json', 'report.json', 'song.it', 'song.wav']);
});

test('a used asset over the PCM policy is refused by admission from its header, before any decode', async (t) => {
  const dir = tmpDir(t), assets = path.join(dir, 'assets');
  fs.mkdirSync(assets);
  const file = longWav(path.join(assets, 'big.wav'), OVER_FRAMES);
  writeJson(path.join(assets, 'assets.json'), { big: { sha256: await sha256Hex(fs.readFileSync(file)), file: 'big.wav' } });
  const song = synthSong({ samples: [{ name: 'big', asset: 'big' }] });
  const r = run(dir, writeJson(path.join(dir, 'song.json'), song), path.join(dir, 'out'), ['--assets', assets]);
  assert.equal(r.status, 1);
  assert.doesNotMatch(r.stderr, /allocation guard/);
  assert.equal(r.report.ok, false);
  assert.equal(r.report.admission.ok, false);
  assert.match(r.report.errors.join('\n'), new RegExp(`sample data is ${OVER_FRAMES * 2} bytes as 16-bit PCM`));
  assert.deepEqual(r.files, ['lint.json', 'report.json']);
});

test('a used asset file over the size bound is refused from its size before it is read', async (t) => {
  const dir = tmpDir(t), assets = path.join(dir, 'assets');
  fs.mkdirSync(assets);
  const frames = 100_000_000; // 100 MB of 8-bit mono (sparse: the zeros take no disk)
  assert.ok(44 + frames > MAX_ASSET_FILE_BYTES);
  assert.equal(MAX_ASSET_FILE_BYTES, 2 * POLICY.maxSampleBytes16 + 1_048_576, 'a 32-bit WAV inside the policy, plus 1 MiB of headers');
  longWav(path.join(assets, 'huge.wav'), frames, 8);
  writeJson(path.join(assets, 'assets.json'), { huge: { sha256: '0'.repeat(64), file: 'huge.wav' } });
  const song = synthSong({ samples: [{ name: 'huge', asset: 'huge' }] });
  const r = run(dir, writeJson(path.join(dir, 'song.json'), song), path.join(dir, 'out'), ['--assets', assets]);
  assert.equal(r.status, 1);
  assert.doesNotMatch(r.stderr, /allocation guard/);
  assert.match(r.stderr, new RegExp(`asset "huge" \\(huge\\.wav\\): ${44 + frames} bytes, over the limit of ${MAX_ASSET_FILE_BYTES}`));

  // the bound is on the files of all the assets the song uses together
  const half = Math.floor((MAX_ASSET_FILE_BYTES - 44) / 2) + 1;
  const a = longWav(path.join(assets, 'a.wav'), half, 8), b = longWav(path.join(assets, 'b.wav'), half, 8);
  writeJson(path.join(assets, 'assets.json'), { a: { sha256: await sha256Hex(fs.readFileSync(a)), file: 'a.wav' },
    b: { sha256: await sha256Hex(fs.readFileSync(b)), file: 'b.wav' } });
  const two = synthSong({ samples: [{ name: 'a', asset: 'a' }, { name: 'b', asset: 'b' }] });
  const r2 = run(dir, writeJson(path.join(dir, 'two.json'), two), path.join(dir, 'two'), ['--assets', assets]);
  assert.equal(r2.status, 1);
  assert.match(r2.stderr, new RegExp(`asset "b" \\(b\\.wav\\): ${44 + half} bytes, over the limit of ${MAX_ASSET_FILE_BYTES - 44 - half}`));
});

test('the manifest is bounded in bytes and in entries', (t) => {
  const dir = tmpDir(t), assets = path.join(dir, 'assets');
  fs.mkdirSync(assets);
  const songFile = writeJson(path.join(dir, 'song.json'), synthSong());
  const manifest = path.join(assets, 'assets.json');

  fs.writeFileSync(manifest, '{' + ' '.repeat(MAX_MANIFEST_BYTES) + '}');
  const big = run(dir, songFile, path.join(dir, 'big'), ['--assets', assets]);
  assert.equal(big.status, 1);
  assert.match(big.stderr, new RegExp(`assets\\.json: ${MAX_MANIFEST_BYTES + 2} bytes, over the limit of ${MAX_MANIFEST_BYTES}`));

  const many = {};
  for (let i = 0; i <= MAX_MANIFEST_ENTRIES; i++) many[`a${i}`] = { sha256: '0', file: 'x.wav' };
  writeJson(manifest, many);
  const r = run(dir, songFile, path.join(dir, 'many'), ['--assets', assets]);
  assert.equal(r.status, 1);
  assert.match(r.stderr, new RegExp(`assets\\.json: ${MAX_MANIFEST_ENTRIES + 1} assets \\(limit ${MAX_MANIFEST_ENTRIES}\\)`));
});

test('a run leaves only its own files in --out: a failed build removes the previous build\'s, other files stay', (t) => {
  const dir = tmpDir(t), out = path.join(dir, 'out');
  fs.mkdirSync(out);
  fs.writeFileSync(path.join(out, 'notes.txt'), 'mine');
  const good = run(dir, writeJson(path.join(dir, 'song.json'), synthSong()), out, ['--emit', 'mid']);
  assert.equal(good.status, 0, good.stderr);
  assert.deepEqual(good.files, ['lint.json', 'notes.txt', 'report.json', 'song.it', 'song.mid', 'song.wav']);

  const failed = run(dir, writeJson(path.join(dir, 'empty.json'), {}), out);
  assert.equal(failed.status, 1);
  assert.equal(failed.report.ok, false);
  assert.deepEqual(failed.files, ['lint.json', 'notes.txt', 'report.json'], 'the first build\'s song.it, song.mid and song.wav are gone');

  // a run that stops before building (here at the asset manifest) leaves no earlier report either
  run(dir, path.join(dir, 'song.json'), out, ['--emit', 'mid']);
  const stopped = run(dir, path.join(dir, 'song.json'), out, ['--assets', path.join(dir, 'missing')]);
  assert.equal(stopped.status, 1);
  assert.match(stopped.stderr, /assets\.json/);
  assert.deepEqual(stopped.files, ['notes.txt']);
  assert.equal(fs.readFileSync(path.join(out, 'notes.txt'), 'utf8'), 'mine');
});

test('report.json is written before the exports run, so a killed export still leaves a report', (t) => {
  const dir = tmpDir(t), out = path.join(dir, 'out');
  const r = run(dir, writeJson(path.join(dir, 'song.json'), synthSong()), out, ['--emit', 'mid'], [['kill.mjs', KILL_ON_MID]]);
  assert.equal(r.signal, 'SIGKILL', r.stderr);
  assert.deepEqual(r.files, ['lint.json', 'report.json', 'song.it', 'song.wav']);
  assert.equal(r.report.ok, true);
  assert.equal(r.report.admission.ok, true);
  assert.ok(r.report.stats.peak > 0);
  assert.equal(r.report.exports.mid.ok, false);
  assert.match(r.report.exports.mid.reasons.join('\n'), /did not finish/);

  // without the kill, the report carries the export's outcome
  const done = run(dir, path.join(dir, 'song.json'), out, ['--emit', 'mid']);
  assert.equal(done.status, 0, done.stderr);
  assert.equal(done.report.exports.mid.ok, true);
  assert.equal(done.report.exports.mid.file, 'song.mid');
  assert.deepEqual(done.files, ['lint.json', 'report.json', 'song.it', 'song.mid', 'song.wav']);
});
