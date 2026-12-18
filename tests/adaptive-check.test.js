import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import itwriter from '../vendor/itwriter/index.js';
import { resolveSample, ROOT } from '../tools/resolve-sample.js';
import { checkAdaptive, formatReport, transitionPlan, isBridgeName, InputError, checkHooks } from '../tools/adaptive-check.js';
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
  assert.equal(loop.measured, false);
  assert.equal(loop.longest, null, 'an order was still playing: the longest is not known');
  assert.ok(loop.atLeast >= 0.96 - 1e-9 && loop.atLeast <= 0.961, `${loop.atLeast}`);
  assert.ok(loop.orders >= 4);
  assert.ok(findings(r, 'warn', 'wait').some((f) => f.section === 'loop' && /wait was not measured, at least 0\.96 s: it did not come back to its start within 5 s/.test(f.message)));
  assert.deepEqual(r.transitions.map((x) => [x.from, x.to, x.status]), [['a', 'loop', 'checked'], ['loop', 'a', 'skipped']]);
  assert.equal(r.summary.failed, 0);
});

test('--max-wait fails an order still playing when the render stopped, once it has lasted longer', async () => {
  // b's second order is 64 rows (7.68 s); passes stop after 5 s, inside it
  const s = song([held(8, chord), held(8, chord), held(64, chord)], { layers: [], sections: { a: [0, 0], b: [1, 2] }, loop: 'a' });
  const over = await checkAdaptive(s, { maxWait: 3, maxPassSeconds: 5 });
  const b = over.timing.find((x) => x.section === 'b');
  // the render stops a little past 5 s (the top level renders a seam window more): about 4.04 s into the 7.68 s order
  assert.deepEqual([b.measured, b.orders, b.longest], [false, 1, null]);
  assert.ok(b.atLeast >= 4.04 && b.atLeast < 4.1 && b.openSeconds === b.atLeast, JSON.stringify(b));
  assert.deepEqual(findings(over, 'fail').map((f) => [f.check, f.section]), [['wait', 'b']]);
  assert.match(findings(over, 'fail')[0].message, /an order has lasted at least 4\.0\d+ s, over --max-wait 3 s/);
  // under the limit so far: not a pass either, a wait that was not measured
  const under = await checkAdaptive(s, { maxWait: 5, maxPassSeconds: 5 });
  assert.equal(under.summary.failed, 0);
  assert.ok(findings(under, 'warn', 'wait').some((f) => f.section === 'b' && /wait was not measured, at least 4\.0\d+ s/.test(f.message)));
  assert.match(formatReport(under), /b +1 order  ended  wait not measured, at least 4\.0\d+ s/);
});

test('a bridge the module reaches by its own jump inherits the speed: the route is rendered until it arrives', async () => {
  // explore (order 2) sets speed 48 and jumps to order 0, bridge's first row: the runtime adopts that
  // arrival without a seek, so bridge plays at speed 48 (7.68 s), though after a seek it lasts 0.96 s.
  const fade = { 7: { vol: 'v00' } };
  const s = song([
    { rows: 8, channels: [{ 0: { note: 'C-4', instrument: 0, vol: 'v32' }, ...fade }] },
    { rows: 8, channels: [{ 0: { note: 'C-4', instrument: 0, vol: 'v32', fx: 'A06' }, ...fade }] },
    { rows: 8, channels: [{ 0: { note: 'C-4', instrument: 0, vol: 'v32', fx: 'A30' }, 7: { vol: 'v00', fx: 'B00' } }] },
  ], { layers: [], sections: { bridge: [0, 0], combat: [1, 1], explore: [2, 2] }, loop: 'explore' });
  const r = await checkAdaptive(s);
  assert.equal(r.timing.find((x) => x.section === 'bridge').passSeconds, 0.96);
  const ebc = r.transitions.find((x) => x.from === 'explore' && x.via === 'bridge' && x.to === 'combat');
  assert.equal(ebc.status, 'checked');
  assert.deepEqual(ebc.seams.map((x) => [x.to, x.seconds]), [['bridge', 7.68], ['combat', 15.36]]);
  assert.equal(r.summary.failed, 0, JSON.stringify(findings(r, 'fail')));
});

test('a check in which nothing ran fails', async () => {
  const s = song([held(8, chord), held(8, chord)], { layers: [], sections: { a: [0, 0], b: [1, 1] }, loop: 'a' });
  const r = await checkAdaptive(s, { maxWallSeconds: 0 });
  assert.equal(r.summary.checked, 0);
  assert.ok(findings(r, 'fail', 'summary').some((f) => /no check ran/.test(f.message)));
  assert.ok(r.coverage.every((c) => c.status === 'skipped'));
});

test('an order in no section is found', async () => {
  const s = song([held(8, chord), held(8, chord), held(8, chord), held(8, chord)], { layers: [], sections: { a: [0, 1], b: [3, 3] }, loop: 'a' });
  const r = await checkAdaptive(s);
  assert.deepEqual(r.structure.orphanOrders, [2]);
  assert.deepEqual(findings(r, 'warn', 'structure').map((f) => f.orders), [[2]]);
  assert.equal(findings(r, 'warn').length, 1, JSON.stringify(r.findings));
});

test('a module and manifest: a manifest the runtime refuses is an input error; first rows are noted', async () => {
  const s = song([held(8, chord), held(8, [null, 'G-4', null])], { layers: [], sections: { a: [0, 0], b: [1, 1] } });
  const bytes = new Uint8Array(itwriter({ ...s, samples: s.samples.map(resolveSample) }));
  // CozyAdaptive.create's own refusals, in its words, before anything loops over a range
  const refused = async (manifest, message) => {
    const begun = performance.now();
    await assert.rejects(checkAdaptive({ bytes, manifest }), (e) => e instanceof InputError && message.test(e.message));
    assert.ok(performance.now() - begun < 2000, 'refused at once');
  };
  await refused({ sections: {} }, /^manifest has no sections$/);
  await refused({ layers: [] }, /^manifest has no sections$/);
  await refused({ sections: { a: [0, 4294967295] } }, /the module has 2 orders; manifest sections reach past them: a \[0, 4294967295\]/);
  await refused({ sections: { a: [0, 0], far: [5, 6] } }, /reach past them: far \[5, 6\]/);
  await refused({ sections: { a: [1, 0] } }, /manifest section a must be \[firstOrder, lastOrder\]/);
  await refused({ sections: { a: [0, 0.5] } }, /manifest section a must be/);
  await refused({ sections: { a: [0, 0] }, loop: 'nope' }, /manifest loop names unknown section: nope/);
  await refused({ sections: { a: [0, 0] }, layers: [{ name: 'x', channels: [-1] }] }, /manifest layer x needs integer channels/);
  const r = await checkAdaptive({ bytes, manifest: { layers: [], sections: { a: [0, 0], b: [1, 1] }, loop: null } });
  assert.equal(r.start, 'a', 'with no loop section the runtime starts at the first section');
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
    // a sidecar the runtime refuses (no sections) is an input error, not a pass with zero checks
    const empty = path.join(dir, 'empty.cozy.json');
    fs.writeFileSync(empty, '{"sections":{}}');
    p = run(fileURLToPath(new URL('../demos/iron_lantern.it', import.meta.url)), empty);
    assert.equal(p.status, 2);
    assert.match(p.stderr, /manifest has no sections/);
    const plain = path.join(dir, 'plain.json');
    fs.writeFileSync(plain, JSON.stringify(song([held(8, chord)], undefined)));
    p = run(plain);
    assert.equal(p.status, 2);
    assert.match(p.stderr, /no adaptive block/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('--json through a pipe arrives whole, past 64 KiB', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'adaptive-check-'));
  try {
    const names = ['bridge', ...Array.from({ length: 11 }, (_, i) => `s${i}`)];
    const file = path.join(dir, 'many.json');
    fs.writeFileSync(file, JSON.stringify(song(names.map(() => held(2, chord)), { layers: [],
      sections: Object.fromEntries(names.map((n, i) => [n, [i, i]])), loop: 's0' })));
    const reader = 'let n=0,t="";process.stdin.setEncoding("utf8");process.stdin.on("data",(d)=>{t+=d;n+=Buffer.byteLength(d)});' +
      'process.stdin.on("end",()=>{const r=JSON.parse(t);console.log(n,r.transitions.length)})';
    const q = (x) => `'${x.replace(/'/g, `'\\''`)}'`;
    const p = spawnSync('/bin/sh', ['-c', `${q(process.execPath)} ${q(TOOL)} ${q(file)} --json | ${q(process.execPath)} -e ${q(reader)}`], { encoding: 'utf8' });
    assert.equal(p.status, 0, p.stderr);
    const [bytes, paths] = p.stdout.trim().split(' ').map(Number);
    assert.ok(bytes > 65536, `${bytes} bytes`);
    assert.equal(paths, 11 * 12 + 11 * 10);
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

test('a pass the wall clock stops before its first frame is not a check, and a run that measured nothing fails', async () => {
  const s = song([held(8, chord), held(8, chord)], { layers: three, sections: { a: [0, 0], b: [1, 1] }, loop: 'a' });
  for (const options of [{}, { maxTotalSeconds: 5 }, { maxTotalSeconds: 5, runtime: 'godot' }]) {
    checkHooks.passDeadline = () => -1; // the wall clock runs out while the pass is being set up
    let r;
    try { r = await checkAdaptive(s, options); } finally { checkHooks.passDeadline = null; }
    const label = JSON.stringify(options);
    assert.ok(r.coverage.every((c) => c.status === 'skipped' || c.status === 'identical'), label);
    assert.ok(r.coverage.filter((c) => c.status === 'skipped').every((c) => c.reason === 'wall clock'), label);
    assert.equal(r.summary.checked, 0, label);
    assert.equal(r.summary.renderedSeconds, 0, label);
    assert.ok(findings(r, 'fail', 'summary').some((f) => /^no check ran: nothing was rendered/.test(f.message)), label);
    assert.ok(r.summary.failed >= 1, label);
  }
});

test('a pass that runs to its own limit without an order ending fails, whatever budget was in force', async () => {
  // one 64-row order at speed 128 (A80), tempo 32: 10 s a row, 640 s an order
  const s = song([{ rows: 64, channels: [{ 0: { note: 'C-4', instrument: 0, vol: 'v32', fx: 'A80' } }] }], { layers: [], sections: { long: [0, 0] }, loop: 'long' }, { bpm: 32 });
  const wait = (r) => r.findings.filter((f) => f.check === 'wait');
  for (const [maxTotalSeconds, severity] of [[null, 'fail'], [300.06, 'fail'], [300, 'fail'], [299.9, 'warn']]) {
    const r = await checkAdaptive(s, { maxTotalSeconds });
    assert.deepEqual(wait(r).map((f) => f.severity), [severity], `${maxTotalSeconds}: ${JSON.stringify(wait(r))}`);
    if (severity === 'fail') {
      assert.match(wait(r)[0].message, /no order ended within 300(\.1)? s \(it did not come back to its start within 300 s/);
      assert.equal(r.coverage[0].status, 'checked', `${maxTotalSeconds}`);
    } else {
      assert.match(wait(r)[0].message, /no order ended before the audio budget \(--max-total-seconds 299\.9\) ran out/);
      assert.equal(r.coverage[0].status, 'partial');
      // nothing essential was measured: the run fails all the same
      assert.ok(findings(r, 'fail', 'summary').some((f) => /^no check ran/.test(f.message)));
    }
  }
});
