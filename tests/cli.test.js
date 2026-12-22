// The command-line tools as a user runs them: through a symlinked checkout, from a path
// that needs URL-encoding, and with flags they do not take.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const node = (args, opts = {}) => spawnSync(process.execPath, args, { encoding: 'utf8', ...opts });
const tmp = (name) => fs.mkdtempSync(path.join(os.tmpdir(), `cozy-cli-${name}-`));

// Each CLI run with arguments that must give its usage line and exit 1.
const USAGE_RUNS = [
  ['mod-check.js', []],
  ['json2mod.js', []],
  ['json2midi.js', []],
  ['it2json.js', []],
  ['json2sid.js', []],
  ['json2opm.js', []],
  ['sound-library.js', ['--bogus']],
];

test('every CLI runs through a symlinked checkout instead of exiting 0 having done nothing', () => {
  const dir = tmp('symlink');
  try {
    const link = path.join(dir, 'linked checkout');
    fs.symlinkSync(ROOT, link, 'dir');
    for (const [tool, args] of USAGE_RUNS) {
      const r = node([path.join(link, 'tools', tool), ...args]);
      assert.equal(r.status, 1, `${tool} through a symlink: exit ${r.status}, stdout ${r.stdout.slice(0, 200)}`);
      assert.match(r.stderr, /Usage: node tools\//, `${tool} through a symlink prints its usage`);
    }
    // a symlink to the script itself, not to the checkout
    fs.symlinkSync(path.join(ROOT, 'tools', 'mod-check.js'), path.join(dir, 'mod-check'));
    const r = node([path.join(dir, 'mod-check')]);
    assert.equal(r.status, 1);
    assert.match(r.stderr, /Usage: node tools\/mod-check\.js/);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('sound-library runs from a path that needs URL-encoding', () => {
  const dir = tmp('encoded');
  try {
    const tools = path.join(dir, 'a b%20ç', 'tools');
    fs.mkdirSync(tools, { recursive: true });
    for (const f of ['sound-library.js', 'synth-presets.js']) fs.copyFileSync(path.join(ROOT, 'tools', f), path.join(tools, f));
    fs.writeFileSync(path.join(dir, 'a b%20ç', 'package.json'), '{"type":"module"}');
    const r = node([path.join(tools, 'sound-library.js')]);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /^# /, 'prints the catalog');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

// Run a CLI from an empty directory, so a flag taken as a file name would land there.
function misuse(tool, args, message) {
  const dir = tmp('misuse');
  try {
    const r = node([path.join(ROOT, 'tools', tool), ...args.map((a) => a.replace('$DIR', dir))], { cwd: dir });
    const what = `${tool} ${args.join(' ')}`;
    assert.equal(r.status, 1, `${what}: exit ${r.status}\n${r.stdout}${r.stderr}`);
    assert.match(r.stderr, message, what);
    assert.match(r.stderr, new RegExp(`Usage: node tools/${tool.replace('.', '\\.')}`), `${what}: the usage line`);
    assert.deepEqual(fs.readdirSync(dir), [], `${what}: nothing written`);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

test('json2it, json2mod, mod-check, it2json and sound-library refuse flags they do not take', () => {
  const song = path.join(ROOT, 'songs', 'demo.json');
  for (const tool of ['json2it.js', 'json2mod.js']) {
    misuse(tool, [song, '--out', '$DIR/x.out'], /Unknown option '--out'/);
    misuse(tool, [song, '$DIR/a.out', '$DIR/b.out'], /one song and at most one output/);
  }
  misuse('mod-check.js', ['--strict', song], /Unknown option '--strict'/);
  misuse('it2json.js', [song, '$DIR/x.json', '--bogus'], /Unknown option '--bogus'/);
  misuse('it2json.js', [song, '$DIR/x.json', '--samples-dir'], /argument missing/);
  misuse('sound-library.js', ['--audition', 'kick.punch', '$DIR/x.it', 'extra'], /unexpected argument/);
  misuse('sound-library.js', ['--write', 'extra'], /unexpected argument/);
  misuse('sound-library.js', ['--audition', 'kick.punch', '--bogus'], /Unknown option '--bogus'/);
  misuse('sound-library.js', ['--audition', '--bogus'], /Unknown option '--bogus'/);
  misuse('sound-library.js', ['--audition'], /a preset/);
  misuse('sound-library.js', ['-x'], /Unknown option '-x'/);
});

test('sound-library takes a dash-prefixed output file after --', () => {
  const dir = tmp('dash');
  try {
    const r = node([path.join(ROOT, 'tools', 'sound-library.js'), '--audition', 'kick.punch', '--', '-kick.it'], { cwd: dir });
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(fs.readdirSync(dir), ['-kick.it']);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('analyze refuses flags it would ignore', () => {
  const mod = path.join(ROOT, 'songs', 'demo.json'); // never read: each run fails on its arguments
  misuse('analyze.js', [mod, '--out', '$DIR/x.json'], /--out goes with --dir/);
  misuse('analyze.js', [mod, '--pattern', '0', '--json', '$DIR/x.json'], /--json and --pattern/);
  misuse('analyze.js', ['--dir', '$DIR', '--json', '$DIR/x.json'], /--dir takes --out/);
  misuse('analyze.js', ['--dir', '$DIR', '--pattern', '0'], /--dir takes --out/);
  misuse('analyze.js', [mod, '--bogus'], /Unknown option '--bogus'/);
});

test('json2sid refuses unknown flags and flags without a value', () => {
  const song = path.join(ROOT, 'tests', 'fixtures', 'sid_hedgerow_reel.json');
  misuse('json2sid.js', [song, '$DIR/x.sid', '--bogus', '3'], /Unknown option '--bogus'/);
  misuse('json2sid.js', [song, '$DIR/x.sid', '--measure'], /argument missing/);
  misuse('json2sid.js', [song, '$DIR/x.sid', '--prg'], /argument missing/);
  misuse('json2sid.js', [song, '$DIR/x.sid', '--measure', '--prg', '$DIR/x.prg'], /ambiguous/);
  misuse('json2sid.js', [song, '$DIR/x.sid', '--measure', 'soon'], /--measure expects a number of seconds/);
  misuse('json2sid.js', [song, '$DIR/x.sid', '--seconds', '5'], /--seconds, --order and --model go with --wav/);
  misuse('json2sid.js', [song, '$DIR/x.sid', '$DIR/y.sid'], /one song and at most one output/);
});

test('json2opm refuses unknown flags, flags without a value and values out of range', () => {
  const song = path.join(ROOT, 'tests', 'fixtures', 'x68k_paper_kite.json');
  misuse('json2opm.js', [song, '$DIR/x.hbo', '--bogus', '3'], /Unknown option '--bogus'/);
  misuse('json2opm.js', [song, '$DIR/x.hbo', '--orders'], /argument missing/);
  misuse('json2opm.js', [song, '$DIR/x.hbo', '--wav'], /argument missing/);
  misuse('json2opm.js', [song, '$DIR/x.hbo', '--orders', '--wav', '$DIR/x.wav'], /ambiguous/);
  misuse('json2opm.js', [song, '$DIR/x.hbo', '--reserve', '3'], /--reserve expects a number of channels from 0 to 2, got "3"/);
  misuse('json2opm.js', [song, '$DIR/x.hbo', '--reserve', 'two'], /--reserve expects a number of channels from 0 to 2/);
  misuse('json2opm.js', [song, '$DIR/x.hbo', '--seconds', '5'], /--seconds goes with --wav/);
  misuse('json2opm.js', [song, '$DIR/x.hbo', '--wav', '$DIR/x.wav', '--seconds', 'soon'], /--seconds expects a number of seconds/);
  misuse('json2opm.js', [song, '$DIR/x.hbo', '$DIR/y.hbo'], /one song and at most one output/);
});
