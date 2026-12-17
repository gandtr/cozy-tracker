// The command-line tools refuse to write an output over one of their inputs (the song, a WAV
// sample it reads, the module) or over another of their outputs, whatever name reaches the
// file: a hard link, a symlink, a linked directory or, on a case-insensitive filesystem, another
// spelling. A refused run writes nothing. json2it keeps a module and its adaptive manifest as one
// output set: a build without a manifest removes a generated one left beside the module.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('../', import.meta.url));
const run = (tool, args) => spawnSync(process.execPath, [path.join(ROOT, 'tools', `${tool}.js`), ...args], { cwd: ROOT, encoding: 'utf8' });

function scratch(t) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cozy-identity-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

// Whether this filesystem ignores case: decided at runtime, so the case-alias cases skip on Linux.
function caseInsensitive(dir) {
  const probe = path.join(dir, 'case-probe');
  fs.writeFileSync(probe, '');
  const insensitive = fs.existsSync(path.join(dir, 'CASE-PROBE'));
  fs.unlinkSync(probe);
  return insensitive;
}

// Every entry under dir: file bytes, link targets, directories.
function snapshot(dir) {
  const out = {};
  const walk = (d) => {
    for (const name of fs.readdirSync(d).sort()) {
      const p = path.join(d, name), st = fs.lstatSync(p), rel = path.relative(dir, p);
      if (st.isSymbolicLink()) out[rel] = `-> ${fs.readlinkSync(p)}`;
      else if (st.isDirectory()) { out[rel] = 'dir'; walk(p); }
      else out[rel] = fs.readFileSync(p).toString('base64');
    }
  };
  walk(dir);
  return out;
}

function refused(dir, tool, args, pattern, what) {
  const before = snapshot(dir);
  const r = run(tool, args);
  assert.notEqual(r.status, 0, `${what}: exited 0\n${r.stdout}`);
  assert.match(r.stderr, pattern, what);
  assert.deepEqual(snapshot(dir), before, `${what}: a file changed`);
}

const SAME = /refusing to overwrite the input|they are the same file/;

const song = (extra = {}) => ({ title: 't', bpm: 125, ticks: 6, samples: [{ name: 'sq', synth: { wave: 'square' } }],
  patterns: [{ rows: 4, channels: [{ 0: { note: 'C-5', instrument: 0 } }] }], order: [0], ...extra });
const sidSong = { bpm: 125, ticks: 6, sid: {}, order: [0], samples: [{ name: 'p', sid: { adsr: [0, 0, 15, 0], wave: ['pulse'], pulse: { width: 2048 } } }],
  patterns: [{ rows: 1, channels: [{ 0: { note: 'C-5', instrument: 0 } }] }] };

// A 16-bit mono WAV of a short ramp.
function wav(frames = 64) {
  const b = Buffer.alloc(44 + frames * 2);
  b.write('RIFF', 0); b.writeUInt32LE(36 + frames * 2, 4); b.write('WAVE', 8);
  b.write('fmt ', 12); b.writeUInt32LE(16, 16); b.writeUInt16LE(1, 20); b.writeUInt16LE(1, 22);
  b.writeUInt32LE(8363, 24); b.writeUInt32LE(8363 * 2, 28); b.writeUInt16LE(2, 32); b.writeUInt16LE(16, 34);
  b.write('data', 36); b.writeUInt32LE(frames * 2, 40);
  for (let i = 0; i < frames; i++) b.writeInt16LE((i * 512) - 16384, 44 + i * 2);
  return b;
}

function write(dir, name, value) {
  const p = path.join(dir, name);
  fs.writeFileSync(p, typeof value === 'string' || Buffer.isBuffer(value) ? value : JSON.stringify(value));
  return p;
}

// A song that reads a WAV sample from dir, by absolute path.
function withSample(dir) {
  const w = write(dir, 'w.wav', wav());
  return { wavFile: w, song: write(dir, 'sampled.json', song({ samples: [{ name: 'w', file: w }] })) };
}

for (const [tool, ext] of [['json2it', 'it'], ['json2mod', 'mod'], ['json2midi', 'mid']]) {
  test(`${tool} refuses an output that is the song or a sample it reads, under another name`, (t) => {
    const dir = scratch(t);
    const inFile = write(dir, 'in.json', song());
    fs.linkSync(inFile, path.join(dir, `alias.${ext}`));
    refused(dir, tool, [inFile, path.join(dir, `alias.${ext}`)], SAME, 'hard-linked output');
    fs.symlinkSync(inFile, path.join(dir, `sym.${ext}`));
    refused(dir, tool, [inFile, path.join(dir, `sym.${ext}`)], SAME, 'symlinked output');
    if (caseInsensitive(dir)) refused(dir, tool, [inFile, path.join(dir, 'IN.JSON')], SAME, 'case alias');
    else t.diagnostic('case-sensitive filesystem: case alias not tested');

    const { wavFile, song: sampled } = withSample(dir);
    fs.linkSync(wavFile, path.join(dir, `w-alias.${ext}`));
    refused(dir, tool, [sampled, path.join(dir, `w-alias.${ext}`)], SAME, 'output over a WAV sample');
    // The same song to a fresh output still builds.
    const ok = run(tool, [sampled, path.join(dir, `fresh.${ext}`)]);
    assert.equal(ok.status, 0, ok.stderr);
  });
}

test('json2midi refuses a --report over the MIDI file, the song or a linked spelling of either', (t) => {
  const dir = scratch(t);
  const inFile = write(dir, 'a.json', song());
  const out = path.join(dir, 'out.mid');
  refused(dir, 'json2midi', [inFile, out, '--report', out], SAME, 'report is the MIDI file');
  fs.linkSync(inFile, path.join(dir, 'r.json'));
  refused(dir, 'json2midi', [inFile, out, '--report', path.join(dir, 'r.json')], SAME, 'report hard-linked to the song');
  // Neither exists yet; a linked parent directory makes them one file.
  fs.symlinkSync(dir, path.join(dir, 'linked'));
  refused(dir, 'json2midi', [inFile, out, '--report', path.join(dir, 'linked', 'out.mid')], SAME, 'report through a linked directory');
  if (caseInsensitive(dir)) refused(dir, 'json2midi', [inFile, out, '--report', path.join(dir, 'OUT.MID')], SAME, 'report case alias');
});

test('json2it refuses to write the module or its manifest over an input', (t) => {
  const dir = scratch(t);
  const inFile = write(dir, 'a.json', song({ adaptive: { sections: { intro: [0, 0] } } }));
  fs.linkSync(inFile, path.join(dir, 'out.cozy.json'));
  refused(dir, 'json2it', [inFile, path.join(dir, 'out.it')], SAME, 'manifest hard-linked to the song');
  fs.symlinkSync(dir, path.join(dir, 'linked'));
  refused(dir, 'json2it', [inFile, path.join(dir, 'linked', 'out.it')], SAME, 'manifest through a linked directory');
  if (caseInsensitive(dir)) {
    // m.cozy.json compiled to M.it: the manifest M.cozy.json is the song under another spelling.
    const m = write(dir, 'm.cozy.json', song({ adaptive: { sections: { intro: [0, 0] } } }));
    refused(dir, 'json2it', [m, path.join(dir, 'M.it')], SAME, 'manifest case alias');
  }
});

test('json2sid refuses an output over the song or over another output', (t) => {
  const dir = scratch(t);
  const inFile = write(dir, 's.json', sidSong);
  fs.linkSync(inFile, path.join(dir, 'alias.sid'));
  refused(dir, 'json2sid', [inFile, path.join(dir, 'alias.sid')], SAME, 'hard-linked .sid');
  fs.linkSync(inFile, path.join(dir, 'alias.prg'));
  refused(dir, 'json2sid', [inFile, path.join(dir, 'x.sid'), '--prg', path.join(dir, 'alias.prg')], SAME, 'hard-linked --prg');
  fs.symlinkSync(inFile, path.join(dir, 'sym.wav'));
  refused(dir, 'json2sid', [inFile, path.join(dir, 'x.sid'), '--wav', path.join(dir, 'sym.wav'), '--seconds', '1'], SAME, 'symlinked --wav');
  refused(dir, 'json2sid', [inFile, path.join(dir, 'x.sid'), '--prg', path.join(dir, 'x.sid')], SAME, '--prg is the .sid');
  fs.symlinkSync(dir, path.join(dir, 'linked'));
  refused(dir, 'json2sid', [inFile, path.join(dir, 'x.sid'), '--prg', path.join(dir, 'y.prg'), '--wav', path.join(dir, 'linked', 'y.prg'), '--seconds', '1'], SAME, '--wav is the --prg through a linked directory');
  if (caseInsensitive(dir)) refused(dir, 'json2sid', [inFile, path.join(dir, 'S.JSON')], SAME, 'case alias');
  const ok = run('json2sid', [inFile, path.join(dir, 'x.sid'), '--prg', path.join(dir, 'x.prg')]);
  assert.equal(ok.status, 0, ok.stderr);
});

test('analyze refuses a --json or --out that is a module it reads', (t) => {
  const dir = scratch(t);
  const it = path.join(dir, 'an.it');
  assert.equal(run('json2it', [write(dir, 'an.json', song()), it]).status, 0);
  fs.symlinkSync(it, path.join(dir, 'link.json'));
  refused(dir, 'analyze', [it, '--json', path.join(dir, 'link.json')], /overwrite/, '--json symlinked to the module');
  fs.linkSync(it, path.join(dir, 'hard.json'));
  refused(dir, 'analyze', [it, '--json', path.join(dir, 'hard.json')], /overwrite/, '--json hard-linked to the module');
  if (caseInsensitive(dir)) refused(dir, 'analyze', [it, '--json', path.join(dir, 'AN.IT')], /overwrite/, '--json case alias');
  const mods = path.join(dir, 'mods');
  fs.mkdirSync(mods);
  fs.copyFileSync(it, path.join(mods, 'one.it'));
  fs.symlinkSync(path.join(mods, 'one.it'), path.join(dir, 'one-link.json'));
  refused(dir, 'analyze', ['--dir', mods, '--out', path.join(dir, 'one-link.json')], /overwrite/, '--out symlinked to a module in the directory');
  fs.symlinkSync(mods, path.join(dir, 'mods-link'));
  refused(dir, 'analyze', ['--dir', mods, '--out', path.join(dir, 'mods-link', 'one.it')], /overwrite/, '--out through a linked directory');
  if (caseInsensitive(dir)) refused(dir, 'analyze', ['--dir', mods, '--out', path.join(mods, 'ONE.IT')], /overwrite/, '--out case alias');
  const ok = run('analyze', [it, '--json', path.join(dir, 'dump.json')]);
  assert.equal(ok.status, 0, ok.stderr);
});

test('render refuses a WAV that is the module under another name', (t) => {
  const dir = scratch(t);
  const mod = path.join(dir, 'rn.mod');
  assert.equal(run('json2mod', [write(dir, 'rn.json', song()), mod]).status, 0);
  if (caseInsensitive(dir)) refused(dir, 'render', [mod, path.join(dir, 'RN.MOD'), '--rate', '8000'], SAME, 'case alias');
  fs.linkSync(mod, path.join(dir, 'hard.wav'));
  refused(dir, 'render', [mod, path.join(dir, 'hard.wav'), '--rate', '8000'], SAME, 'hard-linked WAV');
  fs.symlinkSync(mod, path.join(dir, 'sym.wav'));
  refused(dir, 'render', [mod, path.join(dir, 'sym.wav'), '--rate', '8000', '--solo', '0'], SAME, 'symlinked stem');
  fs.symlinkSync(dir, path.join(dir, 'linked'));
  refused(dir, 'render', [mod, path.join(dir, 'linked', 'rn.mod'), '--rate', '8000'], SAME, 'through a linked directory');
});

test('json2it removes a generated manifest a build without one would leave beside the module', (t) => {
  const dir = scratch(t);
  const a = write(dir, 'a.json', song({ adaptive: { sections: { intro: [0, 0] } } }));
  const clock = write(dir, 'clock.json', song());
  const it = path.join(dir, 'reuse.it'), sidecar = path.join(dir, 'reuse.cozy.json');
  assert.equal(run('json2it', [a, it]).status, 0);
  assert.ok(fs.existsSync(sidecar));
  const r = run('json2it', [clock, it]);
  assert.equal(r.status, 0, r.stderr);
  assert.ok(!fs.existsSync(sidecar), 'the old manifest is gone');
  assert.match(r.stdout, /removed .*reuse\.cozy\.json/);
  const back = run('it2json', [it, path.join(dir, 'back.json')]);
  assert.equal(back.status, 0, back.stderr);
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'back.json'), 'utf8')).adaptive, undefined);
});

test('json2it refuses, writing nothing, when a file that is not a generated manifest sits where the manifest goes', (t) => {
  const dir = scratch(t);
  const clock = write(dir, 'clock.json', song());
  for (const junk of ['notes, not JSON', '{"hello": 1}', '[]', '{"layers": [], "sections": []}']) {
    write(dir, 'reuse.cozy.json', junk);
    refused(dir, 'json2it', [clock, path.join(dir, 'reuse.it')], /reuse\.cozy\.json/, junk);
  }
  // A song named like the manifest of its own module: never removed.
  fs.rmSync(path.join(dir, 'reuse.cozy.json'));
  const named = write(dir, 'named.cozy.json', song());
  refused(dir, 'json2it', [named, path.join(dir, 'named.it')], /named\.cozy\.json/, 'the input sits where the manifest goes');
  // A generated manifest hard-linked to the module's own path is not removed either.
  assert.equal(run('json2it', [clock, path.join(dir, 'self.it')]).status, 0);
  fs.writeFileSync(path.join(dir, 'm.json'), JSON.stringify({ layers: [], sections: { intro: [0, 0] } }));
  fs.linkSync(path.join(dir, 'm.json'), path.join(dir, 'self.cozy.json'));
  fs.rmSync(path.join(dir, 'self.it'));
  fs.linkSync(path.join(dir, 'm.json'), path.join(dir, 'self.it'));
  refused(dir, 'json2it', [clock, path.join(dir, 'self.it')], /self\.cozy\.json/, 'the manifest is the module');
});
