// The package as someone else gets it: `npm pack` the repository, install the tarball into a fresh
// project in a temporary directory outside the repository (offline: there are no dependencies),
// then run the installed `node_modules/.bin/cozy-*` commands with that project as the working
// directory, and import the `exports` entries from it.
//
// Checks that every command exits 0 and writes its outputs under the project, that a song's `file`
// samples resolve against the working directory, and that nothing writes into the installed
// package: its files are made read-only for the run, and the whole node_modules tree is hashed
// before and after.
//
// Skipped where there is no `npm` on PATH, and on Windows (the .bin shims are .cmd files there).
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('../', import.meta.url));
const PKG = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));

// npm's own environment from an enclosing `npm test` (npm_config_*, npm_package_*, ...) stays out:
// the nested npm gets only what this test gives it. node itself comes first on PATH, so the bins'
// `#!/usr/bin/env node` runs the Node that runs the tests.
const ENV = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^npm_/i.test(k)));
ENV.PATH = `${path.dirname(process.execPath)}${path.delimiter}${ENV.PATH ?? ''}`;
ENV.NO_UPDATE_NOTIFIER = '1';

const npmVersion = process.platform === 'win32' ? null : spawnSync('npm', ['--version'], { env: ENV, encoding: 'utf8' });
const skip = process.platform === 'win32' ? 'the installed .bin shims are .cmd files on Windows'
  : npmVersion.error || npmVersion.status !== 0 ? 'npm is not on PATH: the installed-package test needs npm pack and npm install'
  : false;

let tmp, project, cache, installed;

function npm(args, cwd) {
  const r = spawnSync('npm', [...args, '--cache', cache, '--no-update-notifier', '--loglevel', 'error'],
    { cwd, env: ENV, encoding: 'utf8', timeout: 60_000 });
  assert.equal(r.status, 0, `npm ${args.join(' ')}\n${r.stdout}\n${r.stderr}${r.error ? `\n${r.error.message}` : ''}`);
  return r.stdout;
}

/** Run an installed command in the project; it must exit 0. */
function run(bin, args) {
  const r = spawnSync(path.join(project, 'node_modules', '.bin', bin), args, { cwd: project, env: ENV, encoding: 'utf8', timeout: 30_000 });
  assert.equal(r.status, 0, `${bin} ${args.join(' ')} exited ${r.status}${r.error ? ` (${r.error.message})` : ''}\n${r.stdout}\n${r.stderr}`);
  return r.stdout;
}

/** Each named file exists under the project and is not empty. */
function wrote(...files) {
  for (const f of files) {
    const st = fs.statSync(path.join(project, f), { throwIfNoEntry: false });
    assert.ok(st?.isFile() && st.size > 0, `${f} was not written under the project`);
  }
}

/** Every entry under `dir` with its kind, mode and content hash (or link target), in a stable order. */
function treeHash(dir) {
  const h = crypto.createHash('sha256');
  const walk = (d) => {
    for (const name of fs.readdirSync(d).sort()) {
      const p = path.join(d, name), rel = path.relative(dir, p), st = fs.lstatSync(p);
      if (st.isSymbolicLink()) h.update(`L ${rel} ${fs.readlinkSync(p)}\n`);
      else if (st.isDirectory()) { h.update(`D ${rel} ${(st.mode & 0o777).toString(8)}\n`); walk(p); }
      else h.update(`F ${rel} ${(st.mode & 0o777).toString(8)} ${crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex')}\n`);
    }
  };
  walk(dir);
  return h.digest('hex');
}

/** Add (writable) or remove (read-only) the write bits on everything under `dir`. */
function setWritable(dir, writable) {
  const apply = (p) => {
    const st = fs.lstatSync(p);
    if (st.isSymbolicLink()) return;
    if (st.isDirectory() && writable) fs.chmodSync(p, st.mode | 0o200); // before reading it
    if (st.isDirectory()) for (const name of fs.readdirSync(p)) apply(path.join(p, name));
    fs.chmodSync(p, writable ? st.mode | 0o200 : st.mode & ~0o222);
  };
  apply(dir);
}

/** A mono 16-bit WAV: a decaying 440 Hz tone. */
function toneWav(rate = 22050, frames = 2205) {
  const b = Buffer.alloc(44 + frames * 2);
  b.write('RIFF', 0); b.writeUInt32LE(36 + frames * 2, 4); b.write('WAVE', 8);
  b.write('fmt ', 12); b.writeUInt32LE(16, 16); b.writeUInt16LE(1, 20); b.writeUInt16LE(1, 22);
  b.writeUInt32LE(rate, 24); b.writeUInt32LE(rate * 2, 28); b.writeUInt16LE(2, 32); b.writeUInt16LE(16, 34);
  b.write('data', 36); b.writeUInt32LE(frames * 2, 40);
  for (let i = 0; i < frames; i++) b.writeInt16LE(Math.round(12000 * Math.sin(2 * Math.PI * 440 * i / rate) * (1 - i / frames)), 44 + 2 * i);
  return b;
}

/** A 4-channel song whose first sample is a WAV named relative to the working directory. */
const ev = (note, instrument, vol) => ({ note, instrument, vol });
const TONE_SONG = {
  title: 'install check', bpm: 120, ticks: 6,
  samples: [{ name: 'tone', file: 'samples/tone.wav' }, { name: 'square', synth: { wave: 'square', pulse: 0.25, volume: 32 } }],
  patterns: [{ rows: 16, channels: [
    { 0: ev('C-5', 0, 'v48'), 8: ev('G-5', 0, 'v40') },
    { 0: ev('C-4', 1, 'v32'), 12: { note: '^^' } },
    { 4: ev('E-5', 0, 'v32') },
    { 8: ev('G-4', 1, 'v24'), 15: { note: '^^' } },
  ] }],
  order: [0, 0],
};

describe('the installed package', { skip, timeout: 180_000 }, () => {
  let hashBefore;

  before(() => {
    // realpath: on macOS the temporary directory is reached through a symlink (/var -> /private/var).
    tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cozy-tracker-install-')));
    assert.ok(path.relative(ROOT, tmp).startsWith('..'), `${tmp} is outside the repository`);
    cache = path.join(tmp, 'npm-cache');
    project = path.join(tmp, 'project');
    fs.mkdirSync(project);

    const [packed] = JSON.parse(npm(['pack', '--json', '--ignore-scripts', '--pack-destination', tmp], ROOT));
    const tarball = path.join(tmp, packed.filename);
    assert.ok(fs.statSync(tarball).isFile(), 'npm pack wrote the tarball');

    fs.writeFileSync(path.join(project, 'package.json'), JSON.stringify({ name: 'install-check', version: '0.0.0', private: true }, null, 2));
    npm(['install', '--offline', '--no-audit', '--no-fund', '--ignore-scripts', tarball], project);
    installed = path.join(project, 'node_modules', PKG.name);

    // The project's own files, copied from the repository.
    fs.copyFileSync(path.join(ROOT, 'songs/lantern_walk.json'), path.join(project, 'song.json'));
    fs.copyFileSync(path.join(ROOT, 'songs/lantern_walk.json'), path.join(project, 'song-copy.json'));
    fs.copyFileSync(path.join(ROOT, 'tests/fixtures/sid_hedgerow_reel.json'), path.join(project, 'sid.json'));
    fs.copyFileSync(path.join(ROOT, 'tests/fixtures/x68k_paper_kite.json'), path.join(project, 'x68k.json'));
    fs.copyFileSync(path.join(installed, 'examples/adaptive-starter/song.json'), path.join(project, 'adaptive.json'));
    fs.mkdirSync(path.join(project, 'samples'));
    fs.writeFileSync(path.join(project, 'samples/tone.wav'), toneWav());
    fs.writeFileSync(path.join(project, 'tone.json'), JSON.stringify(TONE_SONG, null, 1));

    setWritable(installed, false);
    hashBefore = treeHash(path.join(project, 'node_modules'));
  });

  after(() => {
    if (installed && fs.existsSync(installed)) setWritable(installed, true);
    if (tmp) fs.rmSync(tmp, { recursive: true, force: true });
  });

  test('ships what the commands and runtimes need, and none of the site or the tests', () => {
    for (const f of ['LICENSE', 'LICENSE-MIT-0', 'THIRD-PARTY-NOTICES.md', 'README.md', 'AGENTS.md',
      'vendor/itwriter/LICENSE', 'player/vendor/chiptune3/LICENSE', 'player/vendor/chiptune3/OPENMPT-LICENSE.txt',
      'player/vendor/crsid/crsid.wasm', 'player/vendor/ymfm/hbo-ym2151.wasm', 'player/vendor/ymfm/LICENSE', 'docs/x68k-export.md', 'sid/driver.s', 'songs/lib.js', 'schema/song.schema.json'])
      assert.ok(fs.existsSync(path.join(installed, f)), `${f} is in the package`);
    for (const f of ['tests', 'demos', 'assets', 'index.html', '.github', '.claude', 'build', 'embed', 's'])
      assert.ok(!fs.existsSync(path.join(installed, f)), `${f} is not in the package`);
    for (const bin of Object.keys(PKG.bin)) {
      const p = path.join(project, 'node_modules', '.bin', bin);
      assert.ok(fs.existsSync(p), `${bin} is installed`);
      fs.accessSync(p, fs.constants.X_OK);
    }
  });

  test('cozy-json2it builds under ./build, and file samples resolve against the working directory', () => {
    run('cozy-json2it', ['song.json']);
    run('cozy-json2it', ['tone.json']);
    run('cozy-json2it', ['adaptive.json']);
    wrote('build/song.it', 'build/tone.it', 'build/adaptive.it', 'build/adaptive.cozy.json');
  });

  test('cozy-lint', () => {
    run('cozy-lint', ['song.json']);
    run('cozy-lint', ['adaptive.json']);
  });

  test('cozy-lint reads a song\'s file samples from the working directory', () => {
    assert.match(run('cozy-lint', ['tone.json']), /tone\.json: \d+ warning/);
  });

  test('cozy-render --stats-only, and a WAV under ./build by default', () => {
    assert.match(run('cozy-render', ['build/song.it', '--stats-only']), /peak .*clipped samples: 0/);
    run('cozy-render', ['build/tone.it']);
    wrote('build/tone.wav');
  });

  test('cozy-analyze', () => {
    assert.ok(run('cozy-analyze', ['build/song.it', '--pattern', '0']).length > 0);
  });

  test('cozy-json2midi', () => {
    run('cozy-json2midi', ['song.json']);
    run('cozy-json2midi', ['tone.json']);
    wrote('build/song.mid', 'build/tone.mid');
  });

  test('cozy-json2mod on a 4-channel song, then cozy-mod-check', () => {
    run('cozy-json2mod', ['tone.json']);
    wrote('build/tone.mod');
    assert.match(run('cozy-mod-check', ['build/tone.mod']), /ok/);
  });

  test('cozy-json2sid reads its driver from the package', () => {
    run('cozy-json2sid', ['sid.json']);
    wrote('build/sid.sid');
  });

  test('cozy-json2opm exports under ./build and renders on the engine from the package', () => {
    assert.match(run('cozy-json2opm', ['x68k.json', '--wav', 'build/x68k.wav', '--seconds', '1']), /4 FM channels.*\n.*rendered on the emulated YM2151/s);
    wrote('build/x68k.hbo', 'build/x68k.wav');
  });

  test('cozy-it2json writes sample paths relative to the working directory', () => {
    run('cozy-it2json', ['build/tone.it', 'back.json', '--samples-dir', 'wavs']);
    wrote('back.json', 'wavs/01.wav');
    const back = JSON.parse(fs.readFileSync(path.join(project, 'back.json'), 'utf8'));
    assert.equal(back.samples[0].file, 'wavs/01.wav');
    run('cozy-json2it', ['back.json']);
    wrote('build/back.it');
  });

  test('cozy-share writes a share page under the project, card included, and --check agrees', () => {
    const args = ['song.json', '--url', 'http://localhost:8123/s/song/', '--out', 'share/song'];
    run('cozy-share', args);
    wrote('share/song/index.html', 'share/song/oembed.json', 'share/song/card.png', 'share/song/song.it');
    assert.match(run('cozy-share', [...args, '--check']), /up to date/);
  });

  test('cozy-adaptive-check', () => {
    run('cozy-adaptive-check', ['adaptive.json']);
  });

  test('cozy-adaptive-check --runtime godot', () => {
    assert.match(run('cozy-adaptive-check', ['adaptive.json', '--runtime', 'godot']), /godot runtime/);
  });

  test('cozy-listen: status and a review folder under ./build, with the ledger in the working directory', () => {
    // No ledger yet and nothing heard: status reports the song as never heard and still exits 0 without --require.
    assert.match(run('cozy-listen', ['status', 'adaptive.json']), /never heard/);
    run('cozy-listen', ['review', 'adaptive.json', '--max-seconds', '40']);
    assert.ok(fs.existsSync(path.join(project, 'build', 'review', 'adaptive', 'index.html')));
  });

  test('cozy-loudness', () => {
    // Two unrelated cues differ by more than the default ±2 LU, which loudness reports as outliers (exit 1).
    assert.match(run('cozy-loudness', ['build/song.it', 'build/tone.it', '--tolerance', '20']), /LUFS/);
  });

  test('cozy-diff', () => {
    run('cozy-diff', ['song.json', 'song-copy.json']);
  });

  test('cozy-sound-library prints the catalog and builds an audition under ./build', () => {
    assert.match(run('cozy-sound-library', []), /\|/);
    run('cozy-sound-library', ['--audition', 'kick.punch']);
    wrote('build/audition/kick.punch.it');
  });

  test('cozy-hosted-build', () => {
    run('cozy-hosted-build', ['song.json']);
    wrote('build/hosted/song/song.it', 'build/hosted/song/report.json');
  });

  test('cozy-hosted-build refuses a song stored as one of its own outputs, and deletes nothing', () => {
    // The default --out for build/hosted/report/report.json is build/hosted/report, which owns report.json.
    const song = path.join(project, 'build/hosted/report/report.json');
    fs.mkdirSync(path.dirname(song), { recursive: true });
    fs.copyFileSync(path.join(project, 'song.json'), song);
    const r = spawnSync(path.join(project, 'node_modules', '.bin', 'cozy-hosted-build'), ['build/hosted/report/report.json'],
      { cwd: project, env: ENV, encoding: 'utf8', timeout: 30_000 });
    assert.notEqual(r.status, 0, r.stdout);
    assert.match(r.stderr, /refusing to overwrite the input/);
    assert.deepEqual(fs.readFileSync(song), fs.readFileSync(path.join(project, 'song.json')));
    assert.deepEqual(fs.readdirSync(path.dirname(song)), ['report.json']);
  });

  test('cozy-mcp answers initialize and tools/list over stdio, and builds a song in the project', async () => {
    const child = spawn(path.join(project, 'node_modules', '.bin', 'cozy-mcp'), [], { cwd: project, env: ENV, stdio: ['pipe', 'pipe', 'pipe'] });
    const replies = new Map();
    let buf = '', stderr = '';
    child.stderr.on('data', (d) => { stderr += d; });
    child.stdout.on('data', (d) => {
      buf += d;
      for (let i; (i = buf.indexOf('\n')) >= 0; buf = buf.slice(i + 1)) { const m = JSON.parse(buf.slice(0, i)); if (m.id !== undefined) replies.get(m.id)?.(m); }
    });
    const ask = (id, method, params) => new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error(`no reply to ${method}\n${stderr}`)), 30_000);
      replies.set(id, (m) => { clearTimeout(t); resolve(m); });
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    });
    try {
      const init = await ask(1, 'initialize', { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'install-check', version: '0' } });
      assert.equal(init.result.serverInfo.name, 'cozy-tracker');
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);
      const list = await ask(2, 'tools/list', {});
      assert.ok(list.result.tools.some((t) => t.name === 'build_song'));
      const built = await ask(3, 'tools/call', { name: 'build_song', arguments: { path: 'tone.json', output: 'build/mcp-tone.it' } });
      assert.ok(!built.result.isError, built.result.content[0].text);
      assert.deepEqual(built.result.structuredContent.files.map((f) => f.path), ['build/mcp-tone.it']);
      wrote('build/mcp-tone.it');
    } finally {
      child.stdin.end();
      await new Promise((r) => child.on('close', r));
    }
  });

  // cozy-preview, as npm installs it (.bin) and as the plugin's skill starts it (node <plugin root>/tools/preview.js,
  // in the project): it prints its URL, takes the token, lists the project and serves the page and its imports from the
  // installed copy.
  for (const [how, cmd, args] of [['the installed bin', () => path.join(project, 'node_modules', '.bin', 'cozy-preview'), []],
    ['node <package>/tools/preview.js', () => process.execPath, () => [path.join(installed, 'tools/preview.js')]]]) {
    test(`cozy-preview (${how}) serves the project and the tracker page from the package`, async () => {
      const child = spawn(cmd(), [...(typeof args === 'function' ? args() : args), 'tone.json'], { cwd: project, env: ENV, stdio: ['ignore', 'pipe', 'pipe'] });
      let out = '', err = '';
      child.stderr.on('data', (d) => { err += d; });
      try {
        const line = await new Promise((resolve, reject) => {
          const t = setTimeout(() => reject(new Error(`no URL printed\n${err}`)), 30_000);
          child.stdout.on('data', (d) => { out += d; if (out.includes('\n')) { clearTimeout(t); resolve(out); } });
          child.on('close', (code) => { clearTimeout(t); reject(new Error(`exited ${code}\n${out}\n${err}`)); });
        });
        const url = /open (http:\/\/127\.0\.0\.1:\d+\/\?token=[\w-]+)/.exec(line)?.[1];
        assert.ok(url, line);
        const origin = new URL(url).origin;
        const first = await fetch(url, { redirect: 'manual' });
        assert.equal(first.status, 200);
        assert.match(await first.text(), /url=\/player\/\?song=\/project\/tone\.json/);
        const cookie = first.headers.get('set-cookie').split(';')[0];
        const index = await fetch(`${origin}/`, { headers: { cookie } });
        assert.match(await index.text(), /tone\.json/);
        assert.equal((await fetch(`${origin}/project/samples/tone.wav`, { headers: { cookie } })).status, 200);
        for (const f of ['/player/', '/player/tracker.js', '/player/vendor/chiptune3/libopenmpt.worklet.js', '/tools/it2json-core.js'])
          assert.equal((await fetch(origin + f)).status, 200, f);
      } finally {
        child.kill('SIGINT');
        await new Promise((r) => (child.exitCode === null ? child.on('close', r) : r()));
      }
    });
  }

  test('every exports entry that loads under Node imports from the installed package', () => {
    // Wildcard entries are tried with one file each.
    const sample = { './player/*': 'player/compile.js', './tools/*': 'tools/synth.js', './schema/*': 'schema/song.schema.json' };
    const specs = Object.keys(PKG.exports).map((key) => {
      const sub = key.includes('*') ? sample[key] : key.slice(2);
      assert.ok(sub, `a sample file for the exports entry ${key}`);
      return `${PKG.name}/${sub}`;
    });
    const script = [
      'const out = {};',
      ...specs.map((s) => `out[${JSON.stringify(s)}] = Object.keys(await import(${JSON.stringify(s)}${s.endsWith('.json') ? ", { with: { type: 'json' } }" : ''})).length;`),
      'console.log(JSON.stringify(out));',
    ].join('\n');
    fs.writeFileSync(path.join(project, 'imports.mjs'), script);
    const r = spawnSync(process.execPath, ['imports.mjs'], { cwd: project, env: ENV, encoding: 'utf8', timeout: 30_000 });
    assert.equal(r.status, 0, r.stderr);
    const counts = JSON.parse(r.stdout);
    for (const s of specs) assert.ok(counts[s] > 0, `${s} has exports`);
  });

  test('nothing was written into node_modules', () => {
    assert.equal(treeHash(path.join(project, 'node_modules')), hashBefore);
  });
});
