// tools/hosted-build-cli.js never deletes or overwrites one of its own inputs: a song, assets
// manifest or asset file that is one of the files the CLI owns in --out (under any name) is refused
// before anything in --out is removed, and every file is left as it was.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { wavBytes } from './tracker-page-harness.js';
import { sha256Hex } from '../tools/hosted/assets.js';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const CLI = path.join(ROOT, 'tools', 'hosted-build-cli.js');
const SONG = fs.readFileSync(path.join(ROOT, 'songs/lantern_walk.json'));

const tmpDir = (t) => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cozy-hosted-cli-inputs-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
};
const cli = (cwd, args) => spawnSync(process.execPath, [CLI, ...args], { cwd, encoding: 'utf8' });
/** Every file under dir with its bytes. */
const snapshot = (dir) => Object.fromEntries(fs.readdirSync(dir, { recursive: true }).sort()
  .filter((f) => fs.statSync(path.join(dir, f)).isFile()).map((f) => [f, fs.readFileSync(path.join(dir, f)).toString('base64')]));

test('a song saved where the default --out puts report.json is refused, not deleted', (t) => {
  const dir = tmpDir(t);
  // build/hosted/report/report.json: the default --out is build/hosted/report, which owns report.json.
  fs.mkdirSync(path.join(dir, 'build/hosted/report'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'build/hosted/report/report.json'), SONG);
  fs.writeFileSync(path.join(dir, 'build/hosted/report/song.it'), 'an earlier build');
  const before = snapshot(dir);
  const r = cli(dir, ['build/hosted/report/report.json']);
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /refusing to overwrite the input .*report\.json/);
  assert.match(r.stderr, /--out/);
  assert.deepEqual(snapshot(dir), before, 'nothing was removed or written');
});

test('a song reached through a symlink in --out is refused', (t) => {
  const dir = tmpDir(t);
  fs.writeFileSync(path.join(dir, 'song.json'), SONG);
  fs.mkdirSync(path.join(dir, 'out'));
  fs.symlinkSync(path.join(dir, 'song.json'), path.join(dir, 'out', 'lint.json'));
  const before = snapshot(dir);
  const r = cli(dir, ['song.json', '--out', 'out']);
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /refusing to overwrite the input/);
  assert.deepEqual(snapshot(dir), before);
});

test('an asset file that --out owns is refused before anything is removed', async (t) => {
  const dir = tmpDir(t);
  const wav = wavBytes(256);
  // The assets directory is --out itself, and one asset is stored as song.wav, a file the CLI writes.
  fs.writeFileSync(path.join(dir, 'song.wav'), wav);
  fs.writeFileSync(path.join(dir, 'assets.json'), JSON.stringify({ tone: { sha256: await sha256Hex(wav), file: 'song.wav' } }));
  const song = JSON.parse(SONG);
  song.samples[0] = { name: 'tone', asset: 'tone' };
  fs.writeFileSync(path.join(dir, 'song.json'), JSON.stringify(song));
  fs.writeFileSync(path.join(dir, 'report.json'), 'an earlier report');
  const before = snapshot(dir);
  const r = cli(dir, ['song.json', '--assets', '.', '--out', '.']);
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /refusing to overwrite the input .*song\.wav/);
  assert.deepEqual(snapshot(dir), before);
});

test('an unrelated --out still builds', (t) => {
  const dir = tmpDir(t);
  fs.writeFileSync(path.join(dir, 'song.json'), SONG);
  const r = cli(dir, ['song.json']);
  assert.equal(r.status, 0, r.stderr);
  assert.ok(fs.existsSync(path.join(dir, 'build/hosted/song/report.json')));
});

test('an unreadable song stored as one of the outputs is not deleted on the way out', (t) => {
  const dir = tmpDir(t);
  fs.mkdirSync(path.join(dir, 'out'));
  fs.writeFileSync(path.join(dir, 'out/report.json'), '{ not json');
  fs.writeFileSync(path.join(dir, 'out/song.it'), 'an earlier build');
  const before = snapshot(dir);
  const r = cli(dir, ['out/report.json', '--out', 'out']);
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /report\.json/);
  assert.deepEqual(snapshot(dir), before);
});
