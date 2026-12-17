// The MOD export refuses a sample it cannot hold, or whose whole-sample loop would cost too much to
// resynthesize, from the sample's length and plan: before it allocates or resynthesizes anything.
// Songs that hosted admission accepts are built through tools/hosted-build-cli.js --emit mod in a
// child process that throws on any Float64Array over a million elements, under a time cap.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { renderSample, MAX_BYTES, RESYNTH_WORK } from '../tools/mod-samples.js';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const CLI = path.join(ROOT, 'tools', 'hosted-build-cli.js');
const CAP_MS = 60000;   // before the fix these took from a minute to past four
const GUARD = `const F = globalThis.Float64Array;
globalThis.Float64Array = new Proxy(F, { construct(t, a, nt) {
  if (typeof a[0] === 'number' && a[0] > 1e6) throw new Error('allocation ' + a[0] + ' doubles');
  return Reflect.construct(t, a, nt);
} });
`;
function tmpDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cozy-mod-bounds-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(dir, 'guard.mjs'), GUARD);
  return dir;
}
/** The hosted build of `song` with --emit mod, guarded and capped: its report. */
function hostedMod(dir, name, song) {
  const file = path.join(dir, `${name}.json`), out = path.join(dir, name);
  fs.writeFileSync(file, JSON.stringify(song));
  const r = spawnSync(process.execPath, ['--import', pathToFileURL(path.join(dir, 'guard.mjs')).href, CLI, file, '--out', out, '--emit', 'mod'],
    { encoding: 'utf8', timeout: CAP_MS });
  assert.equal(r.error, undefined, `${name}: ${r.error?.message}`);
  assert.equal(r.status, 0, r.stderr);
  const report = JSON.parse(fs.readFileSync(path.join(out, 'report.json'), 'utf8'));
  assert.equal(report.admission.ok, true, `${name}: admission accepts it`);
  return report;
}
const oneNote = (inst = 0) => ({ rows: 8, channels: [{ 0: { instrument: inst, note: 'C-5' } }] });

test('a sample resampled past a MOD sample is refused before it is allocated, played or not', (t) => {
  const dir = tmpDir(t);
  const samples = [{ synth: { wave: 'square' } }, { synth: { wave: 'noise', samplerate: 44100, seconds: 1 }, c5speed: 1 }];
  for (const [name, patterns] of [['unplayed', [oneNote(0)]], ['played', [oneNote(1)]]]) {
    const { exports: { mod } } = hostedMod(dir, name, { samples, patterns, order: [0] });
    assert.equal(mod.ok, false, name);
    assert.match(mod.reasons.join('\n'), new RegExp(`^samples\\[1\\]: \\d+ bytes after resampling; a MOD sample holds ${MAX_BYTES} `), name);
  }
});

test('a long whole-sample loop is refused before it is resynthesized', (t) => {
  const dir = tmpDir(t);
  const cases = [
    ['pluck', { name: 'pluck', synth: { wave: 'pluck', seconds: 30 }, loop: { start: 0 } }],
    ['noise', { name: 'noise', synth: { wave: 'noise', samplerate: 32768, seconds: 4 }, loop: { start: 0 } }],
  ];
  for (const [name, sample] of cases) {
    const { exports: { mod } } = hostedMod(dir, name, { samples: [sample], patterns: [oneNote(0)], order: [0] });
    assert.equal(mod.ok, false, name);
    assert.match(mod.reasons.join('\n'),
      new RegExp(`^${name}: resynthesizing its \\d+-frame whole-sample loop as \\d+ bytes takes \\d+ steps, over the ${RESYNTH_WORK} left of the ${RESYNTH_WORK} a MOD export allows`), name);
  }
});

test('renderSample sizes and costs a sample from its length alone', () => {
  // the channel is only a length: reading or allocating it would fail or take gigabytes
  const huge = (extra) => ({ name: 'huge', channels: [{ length: 50_000_000 }], ...extra });
  assert.throws(() => renderSample(huge(), { ratio: 1 }), new RegExp(`^Error: huge: 50000002 bytes after resampling; a MOD sample holds ${MAX_BYTES} `));
  assert.throws(() => renderSample(huge({ loop: { start: 0 } }), { ratio: 0.002 }), /^Error: huge: resynthesizing its 50000000-frame whole-sample loop/);
  // the budget is spent across renders: a loop that fits alone is refused once it is spent
  const pad = { name: 'pad', channels: [Float64Array.from({ length: 4096 }, (_, i) => Math.sin(2 * Math.PI * 3 * i / 4096))], loop: { start: 0 } };
  const budget = { left: RESYNTH_WORK };
  const out = renderSample(pad, { ratio: 1 }, budget);
  assert.equal(out.loopLength, 4096);
  const spent = RESYNTH_WORK - budget.left;
  assert.ok(spent > 0 && spent < RESYNTH_WORK);
  budget.left = spent - 1;
  assert.throws(() => renderSample(pad, { ratio: 1 }, budget), /^Error: pad: resynthesizing its 4096-frame whole-sample loop as 4096 bytes takes \d+ steps, over the \d+ left/);
});
