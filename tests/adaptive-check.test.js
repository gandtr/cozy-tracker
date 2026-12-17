import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import itwriter from '../vendor/itwriter/index.js';
import { resolveSample, ROOT } from '../tools/resolve-sample.js';
import { checkAdaptive, formatReport, transitionPlan, isBridgeName, InputError } from '../tools/adaptive-check.js';
import { songSampleFiles } from '../tools/cli.js';

const TOOL = fileURLToPath(new URL('../tools/adaptive-check.js', import.meta.url));
const ROW = 0.12; // speed 6, tempo 125 at 48 kHz: 6 x 960 frames
const tone = { name: 'tone', synth: { wave: 'sine' } };

// A song of `patterns` (each { rows, channels: [ { row: cell } ] }) played in order, with an adaptive block.
const song = (patterns, adaptive, extra = {}) => ({
  title: 'check', bpm: 125, ticks: 6, samples: [tone], channelpan: [32, 32, 32],
  patterns, order: patterns.map((_, i) => i), adaptive, ...extra,
});
// A pattern where each listed channel plays `note` at `vol` on row 0, held until its last row,
// which silences it (so the next note starts from silence: a retriggered sine mid-wave would click).
const held = (rows, notes, vol = 'v32') => ({ rows, channels: notes.map((note) => (note ? { 0: { note, instrument: 0, vol }, [rows - 1]: { vol: 'v00' } } : {})) });
const three = [{ name: 'bed', channels: [0], above: 0 }, { name: 'pulse', channels: [1], above: 0.4 }, { name: 'lead', channels: [2], above: 0.8 }];
const chord = ['C-4', 'G-4', 'E-5'];
const findings = (r, severity, check) => r.findings.filter((f) => f.severity === severity && (!check || f.check === check));

test('an explore/bridge/combat song with three layers: every pass, wait and transition is checked, and nothing is found', async () => {
  const s = song([held(8, chord), held(8, chord), held(8, chord), held(8, chord), held(8, chord)],
    { layers: three, sections: { explore: [0, 1], bridge: [2, 2], combat: [3, 4] }, loop: 'explore' });
  const r = await checkAdaptive(s);
  assert.deepEqual(r.levels, [0, 0.4, 0.8]);
  assert.equal(r.start, 'explore');
  assert.deepEqual(r.bridges, ['bridge']);
  // 3 sections x 3 levels, each a different set of sounding channels
  assert.equal(r.coverage.length, 9);
  assert.ok(r.coverage.every((c) => c.status === 'checked' && c.ended && !c.silent && c.clipped === 0), JSON.stringify(r.coverage));
  const rms = (name, level) => r.coverage.find((c) => c.section === name && c.level === level).rmsDb;
  assert.ok(rms('explore', 0) < rms('explore', 0.4) && rms('explore', 0.4) < rms('explore', 0.8), 'each layer adds level');
  assert.deepEqual(r.timing.map((x) => [x.section, x.orders, x.shortest, x.longest, x.passSeconds]),
    [['explore', 2, 8 * ROW, 8 * ROW, 16 * ROW], ['bridge', 1, 8 * ROW, 8 * ROW, 8 * ROW], ['combat', 2, 8 * ROW, 8 * ROW, 16 * ROW]].map((x) => x.map((v) => (typeof v === 'number' ? Math.round(v * 1000) / 1000 : v))));
  assert.ok(r.timing.every((x) => x.exact));
  // explore <-> bridge, explore <-> combat, then through the bridge, then bridge <-> combat
  assert.deepEqual(r.transitions.map((x) => [x.from, x.via ?? null, x.to, x.status]), [
    ['explore', null, 'bridge', 'checked'], ['bridge', null, 'explore', 'checked'], ['explore', null, 'combat', 'checked'], ['combat', null, 'explore', 'checked'],
    ['explore', 'bridge', 'combat', 'checked'], ['combat', 'bridge', 'explore', 'checked'],
    ['bridge', null, 'combat', 'checked'], ['combat', null, 'bridge', 'checked']]);
  // the seam is where the from pass ends, every switch on its boundary frame
  const ec = r.transitions.find((x) => x.from === 'explore' && x.to === 'combat' && !x.via);
  assert.equal(ec.seams[0].frame, 16 * 5760);
  assert.equal(ec.exact, true);
  const ebc = r.transitions.find((x) => x.via === 'bridge' && x.from === 'explore');
  assert.deepEqual(ebc.seams.map((x) => [x.from, x.to, x.frame]), [['explore', 'bridge', 16 * 5760], ['bridge', 'combat', 24 * 5760]]);
  assert.equal(r.wraps.length, 3);
  assert.deepEqual(r.findings, []);
  assert.deepEqual(r.structure.orphanOrders, []);
  assert.equal(r.summary.failed, 0);
  assert.equal(r.summary.warnings, 0);
  assert.equal(r.summary.skipped, 0);
  assert.equal(r.listened, false);
  const text = formatReport(r);
  assert.match(text, /summary: checked \d+, failed 0, warnings 0, notes 0, skipped 0/);
  assert.match(text, /nothing was listened to/);
});

test('a section that is silent at intensity 0 is found, at that level only', async () => {
  // stealth plays only the lead layer (above 0.8), and cuts the bed and pulse on its first row.
  const s = song([held(8, chord), { rows: 8, channels: [{ 0: { note: '^^' } }, { 0: { note: '^^' } }, { 0: { note: 'E-5', instrument: 0, vol: 'v32' } }] }],
    { layers: three, sections: { explore: [0, 0], stealth: [1, 1] }, loop: 'explore' });
  const r = await checkAdaptive(s);
  const stealth = r.coverage.filter((c) => c.section === 'stealth');
  assert.deepEqual(stealth.map((c) => [c.level, c.status, c.silent ?? null, c.identicalTo ?? null]),
    [[0, 'checked', true, null], [0.4, 'identical', null, 0], [0.8, 'checked', false, null]]);
  assert.deepEqual(findings(r, 'warn', 'coverage').map((f) => [f.section, f.level]), [['stealth', 0]]);
  assert.match(findings(r, 'warn', 'coverage')[0].message, /effectively silent \(RMS (-inf|-\d+\.\d) dBFS, below -70\)/);
  assert.equal(r.summary.failed, 0);
});

test('a level jump at a seam is found, beyond what the section makes at its own wrap', async () => {
  const s = song([held(8, chord, 'v04'), held(8, chord, 'v64')], { layers: [], sections: { quiet: [0, 0], loud: [1, 1] }, loop: 'quiet' });
  const r = await checkAdaptive(s);
  const jumps = r.findings.filter((f) => f.kind === 'jump');
  assert.deepEqual(jumps.map((f) => [f.from, f.to]), [['quiet', 'loud'], ['loud', 'quiet']]);
  const up = r.transitions.find((x) => x.from === 'quiet').seams[0];
  assert.ok(up.jumpDb > 20 && up.excessDb > 20, JSON.stringify(up));
  // Each section starts from the silence its last row leaves, so its own wrap jumps too: that is the
  // song, and only the change beyond it is flagged (about 24 dB, v04 against v64).
  assert.ok(r.wraps.every((w) => w.jumpDb > 20 && !w.levelJump), JSON.stringify(r.wraps));
  assert.ok(Math.abs(up.excessDb - 20 * Math.log10(64 / 4)) < 1.5, `${up.excessDb}`);
  // a higher threshold lets the same seams pass
  const lax = await checkAdaptive(s, { jumpDb: 30 });
  assert.equal(lax.findings.filter((f) => f.kind === 'jump').length, 0);
});

test('a long order trips --max-wait; without it the wait is only reported', async () => {
  const s = song([held(8, chord), held(64, chord), held(8, chord)], { layers: [], sections: { a: [0, 0], long: [1, 2] }, loop: 'a' });
  const r = await checkAdaptive(s);
  const long = r.timing.find((x) => x.section === 'long');
  assert.deepEqual([long.orders, long.shortest, long.longest], [2, 0.96, 7.68]);
  assert.equal(r.summary.failed, 0);
  const strict = await checkAdaptive(s, { maxWait: 2 });
  assert.deepEqual(findings(strict, 'fail').map((f) => [f.check, f.section]), [['wait', 'long']]);
  assert.match(findings(strict, 'fail')[0].message, /7\.68 s, over --max-wait 2 s/);
});

test('order times come from the renderer: a pattern loop and a speed change are counted', async () => {
  const s = song([
    held(8, chord),
    // rows 0-3 play twice (SB0 at row 0, SB1 at row 3): 12 rows
    { rows: 8, channels: [{ 0: { note: 'C-4', instrument: 0, vol: 'v32', fx: 'SB0' }, 3: { fx: 'SB1' } }] },
    // speed 3 for this order (and back to 6 on the next): 8 rows of half length
    { rows: 8, channels: [{ 0: { note: 'C-4', instrument: 0, vol: 'v32', fx: 'A03' } }] },
    { rows: 8, channels: [{ 0: { note: 'C-4', instrument: 0, vol: 'v32', fx: 'A06' } }] },
  ], { layers: [], sections: { a: [0, 0], b: [1, 3] }, loop: 'a' });
  const r = await checkAdaptive(s);
  const b = r.timing.find((x) => x.section === 'b');
  assert.deepEqual(b.orderSeconds, [12 * ROW, 4 * ROW, 8 * ROW].map((x) => Math.round(x * 1000) / 1000));
  assert.equal(b.longest, 1.44);
  assert.equal(b.exact, true);
});

test('a section a jump keeps inside itself: its order times are measured, transitions out of it are not rendered', async () => {
  // loop [1, 3]: order 2 jumps back to order 1, so order 3 is never reached and the pass never wraps
  const s = song([held(8, chord), held(8, chord), { ...held(8, chord), channels: [{ 0: { note: 'C-4', instrument: 0, vol: 'v32' }, 7: { fx: 'B01' } }] }, held(8, chord)],
    { layers: [], sections: { a: [0, 0], loop: [1, 3] }, loop: 'a' });
  const r = await checkAdaptive(s, { maxPassSeconds: 5 });
  const loop = r.timing.find((x) => x.section === 'loop');
  assert.equal(loop.ended, false);
  assert.equal(loop.longest, 0.96);
  assert.ok(loop.orders >= 5);
  assert.ok(findings(r, 'warn', 'wait').some((f) => f.section === 'loop' && /did not come back to its start within 5 s/.test(f.message)));
  assert.deepEqual(r.transitions.map((x) => [x.from, x.to, x.status]), [['a', 'loop', 'checked'], ['loop', 'a', 'skipped']]);
  assert.equal(r.summary.failed, 0);
});

test('an order in no section is found', async () => {
  const s = song([held(8, chord), held(8, chord), held(8, chord), held(8, chord)], { layers: [], sections: { a: [0, 1], b: [3, 3] }, loop: 'a' });
  const r = await checkAdaptive(s);
  assert.deepEqual(r.structure.orphanOrders, [2]);
  assert.deepEqual(findings(r, 'warn', 'structure').map((f) => f.orders), [[2]]);
  assert.equal(findings(r, 'warn').length, 1, JSON.stringify(r.findings));
});

test('a module and manifest: a loop that names no section and a section past the order list fail; first rows are noted', async () => {
  const s = song([held(8, chord), held(8, [null, 'G-4', null])], { layers: [], sections: { a: [0, 0], b: [1, 1] } });
  const bytes = new Uint8Array(itwriter({ ...s, samples: s.samples.map(resolveSample) }));
  const r = await checkAdaptive({ bytes, manifest: { layers: [], sections: { a: [0, 0], b: [1, 1], far: [5, 6] }, loop: 'nope' } });
  assert.deepEqual(findings(r, 'fail', 'structure').map((f) => f.message.slice(0, 40)).sort(),
    ['loop "nope" names no section', 'section "far" [5, 6] reaches past the mo']);
  assert.equal(r.start, 'a', 'with no loop section the runtime starts at the first section');
  assert.ok(r.coverage.every((c) => c.section !== 'far'));
  // b's first row leaves channels 0 and 2 ringing on from a
  assert.equal(r.structure.firstRowNotes.length, 1);
  assert.match(r.structure.firstRowNotes[0].message, /section "b" starts at O1: its first row has no note or cut on channels 0, 2/);
  await assert.rejects(checkAdaptive({ bytes, manifest: { sections: { a: [1, 0] } } }), InputError);
  await assert.rejects(checkAdaptive(song([held(8, chord)], undefined)), /no adaptive block/);
});

test('the work is bounded: paths past the audio budget are listed as not checked, in plan order', async () => {
  const names = ['a', 'b', 'c', 'bridge_x'];
  const s = song(names.map(() => held(8, chord)), { layers: [], sections: Object.fromEntries(names.map((n, i) => [n, [i, i]])), loop: 'a' });
  const plan = transitionPlan(names, 'a', ['bridge_x']);
  // start to every other and back, then through the bridge from and to the start, then the rest
  assert.deepEqual(plan.slice(0, 8).map((p) => `${p.from}${p.via ? `>${p.via}` : ''}>${p.to}`),
    ['a>b', 'b>a', 'a>c', 'c>a', 'a>bridge_x', 'bridge_x>a', 'a>bridge_x>b', 'b>bridge_x>a']);
  assert.equal(plan.length, 12 + 6);
  const r = await checkAdaptive(s, { maxSeconds: 5 });
  assert.equal(r.transitions.length, plan.length);
  const checked = r.transitions.filter((x) => x.status === 'checked');
  assert.ok(checked.length >= 3 && checked.length < plan.length, `${checked.length} checked`);
  assert.deepEqual(r.transitions.slice(0, checked.length).map((x) => x.status), checked.map(() => 'checked'), 'the first paths are the ones checked');
  assert.ok(r.transitions.slice(checked.length).every((x) => x.status === 'skipped' && /audio budget/.test(x.reason)));
  assert.equal(r.summary.skipped, plan.length - checked.length);
  assert.match(formatReport(r), /not checked:\n {2}.*\(audio budget/);
  assert.ok(findings(r, 'warn', 'transition').some((f) => /were not checked/.test(f.message)));
  assert.equal(isBridgeName('siege:bridge'), true);
  assert.equal(isBridgeName('To_Night'), true);
  assert.equal(isBridgeName('drawbridge'), false);
});

test('the CLI: text report, --json, --strict and exit codes', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'adaptive-check-'));
  try {
    const clean = path.join(dir, 'clean.json');
    fs.writeFileSync(clean, JSON.stringify(song([held(8, chord), held(8, chord)], { layers: [], sections: { a: [0, 0], b: [1, 1] }, loop: 'a' })));
    const orphan = path.join(dir, 'orphan.json');
    fs.writeFileSync(orphan, JSON.stringify(song([held(8, chord), held(8, chord), held(8, chord)], { layers: [], sections: { a: [0, 0], b: [2, 2] }, loop: 'a' })));
    const longWait = path.join(dir, 'long.json');
    fs.writeFileSync(longWait, JSON.stringify(song([held(8, chord), held(64, chord)], { layers: [], sections: { a: [0, 0], b: [1, 1] }, loop: 'a' })));
    const run = (...args) => spawnSync(process.execPath, [TOOL, ...args], { encoding: 'utf8' });

    let p = run(clean);
    assert.equal(p.status, 0, p.stderr);
    assert.match(p.stdout, /^adaptive-check: check/);
    assert.match(p.stdout, /summary: checked \d+, failed 0, warnings 0/);
    p = run(orphan);
    assert.equal(p.status, 0, 'a warning alone does not fail');
    assert.match(p.stdout, /WARN {2}order 1 belongs to no section/);
    assert.equal(run(orphan, '--strict').status, 1);
    p = run(longWait, '--max-wait', '5');
    assert.equal(p.status, 1);
    assert.match(p.stdout, /FAIL {2}section "b": the longest order lasts 7\.68 s/);
    p = run(clean, '--json');
    assert.equal(p.status, 0);
    assert.equal(JSON.parse(p.stdout).summary.failed, 0);
    const out = path.join(dir, 'out', 'result.json');
    p = run(clean, '--json', out);
    assert.equal(p.status, 0, p.stderr);
    assert.equal(JSON.parse(fs.readFileSync(out, 'utf8')).listened, false);
    assert.equal(run(clean, '--json', clean).status, 2, 'never writes over its input');
    assert.equal(run(clean, '--bogus').status, 2);
    assert.equal(run(clean, '--max-wait', 'soon').status, 2);
    assert.equal(run().status, 2);
    assert.equal(run(path.join(dir, 'missing.json')).status, 2);
    assert.equal(run(clean, '--via', 'nowhere').status, 2);
    const plain = path.join(dir, 'plain.json');
    fs.writeFileSync(plain, JSON.stringify(song([held(8, chord)], undefined)));
    p = run(plain);
    assert.equal(p.status, 2);
    assert.match(p.stderr, /no adaptive block/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('demos/iron_lantern.it with its manifest', async () => {
  const bytes = new Uint8Array(fs.readFileSync(new URL('../demos/iron_lantern.it', import.meta.url)));
  const manifest = JSON.parse(fs.readFileSync(new URL('../demos/iron_lantern.cozy.json', import.meta.url), 'utf8'));
  const r = await checkAdaptive({ bytes, manifest });
  assert.equal(r.summary.failed, 0, JSON.stringify(findings(r, 'fail')));
  assert.equal(r.start, 'explore');
  assert.deepEqual(r.levels, [0, 0.2, 0.45, 0.7, 0.85]);
  assert.deepEqual(r.timing.map((x) => [x.section, x.orders, x.longest]),
    [['intro', 1, 4.8], ['explore', 8, 4.8], ['bridge', 1, 3.868], ['combat', 8, 3.868], ['boss', 8, 3.636]]);
  assert.ok(r.timing.every((x) => x.exact));
  assert.equal(r.transitions.length, 32);
  assert.ok(r.transitions.every((x) => x.status === 'checked' && x.exact), 'every path within the default budget, every switch exact');
  assert.ok(r.coverage.every((c) => c.status === 'identical' || (c.status === 'checked' && !c.silent && c.clipped === 0)));
});

for (const name of ['siege_engine', 'siege_to_night']) {
  const file = fileURLToPath(new URL(`./fixtures/${name}.json`, import.meta.url));
  const fixture = JSON.parse(fs.readFileSync(file, 'utf8'));
  const missing = songSampleFiles(fixture, ROOT).filter((f) => !fs.existsSync(f));
  test(`tests/fixtures/${name}.json`, { skip: missing.length ? `needs ${missing.length} sample files that are not in the repository (${path.relative(ROOT, missing[0])}, ...)` : false }, async () => {
    const r = await checkAdaptive(fixture, { maxSeconds: 300 });
    assert.equal(r.summary.failed, 0, JSON.stringify(findings(r, 'fail')));
    assert.ok(r.timing.every((x) => x.ended && x.exact));
  });
}
