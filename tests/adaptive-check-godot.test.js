// The Godot runtime profile of tools/adaptive-check.js (--runtime godot): each rule on a song made
// to trigger it, a song that triggers none, the frame rate moving the short-row verdict, the web
// results unchanged by the profile, and the JSON and text shapes. Nothing here runs Godot.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkAdaptive, formatReport, InputError } from '../tools/adaptive-check.js';
import { GODOT_RULES, godotHooks } from '../tools/adaptive-godot.js';

const TOOL = fileURLToPath(new URL('../tools/adaptive-check.js', import.meta.url));
const tone = { name: 'tone', synth: { wave: 'sine' } };
const note = (n = 'C-4', extra = {}) => ({ note: n, instrument: 0, vol: 'v32', ...extra });
// An 8-row pattern on channel 0 whose note is silenced on its last row; `cells` adds rows/channels.
const plain = (rows = 8, cells = [{}]) => ({ rows, channels: [{ 0: note(), [rows - 1]: { vol: 'v00' }, ...cells[0] }, ...cells.slice(1)] });
const song = (patterns, sections, extra = {}) => ({
  title: 'profile', bpm: 125, ticks: 6, samples: [tone], channelpan: [32, 32, 32],
  patterns, order: patterns.map((_, i) => i), adaptive: { sections, loop: Object.keys(sections)[0] }, ...extra,
});
const godot = (s, fps = 60) => checkAdaptive(s, { runtime: 'godot', fps });
const rules = (r, severity) => r.runtime.findings.filter((f) => !severity || f.severity === severity).map((f) => f.rule);
const finding = (r, rule) => r.runtime.findings.find((f) => f.rule === rule);
// The web result without what differs between runs (the wall clock) and without the profile.
const web = (r) => {
  const copy = structuredClone(r);
  delete copy.runtime;
  delete copy.summary.wallSeconds;
  return JSON.stringify(copy);
};

test('a plain song triggers no rule: only the latency note, and every rule is listed as checked', async () => {
  const s = song([plain(), plain(), plain()], { explore: [0, 1], combat: [2, 2] });
  const r = await godot(s);
  assert.deepEqual(rules(r), ['latency']);
  assert.equal(r.runtime.summary.warnings, 0);
  assert.equal(r.runtime.summary.notes, 1);
  assert.deepEqual(r.runtime.rules.map((x) => x.id), GODOT_RULES.map((x) => x.id));
  assert.ok(r.runtime.rules.every((x) => x.wrapperLines && x.threshold && Number.isInteger(x.findings)));
  const explore = r.runtime.sections.find((x) => x.section === 'explore');
  assert.deepEqual(explore.shortestRow, { order: 0, row: 0, ms: 120, exact: true });
  assert.deepEqual(explore.latency, { ms: 16.7, plusMixBlock: 'unknown', rowsAtFastest: 0.14 });
  assert.equal(explore.wrap, 'seek'); // explore's last order flows into combat: the runtime seeks back
  assert.equal(explore.rows01Ms, 240);
});

test('short-row: rows of 19.6 ms pass at 60 fps and warn at 30 fps', async () => {
  // speed 2, tempo 255: 2 x floor(48000 x 2.5 / 255) = 940 frames, 19.6 ms
  const s = song([plain(), plain()], { a: [0, 1] }, { bpm: 255, ticks: 2 });
  const at60 = await godot(s, 60);
  assert.ok(!rules(at60).includes('short-row'));
  assert.equal(at60.runtime.sections[0].shortestRow.ms, 19.6);
  assert.equal(at60.runtime.sections[0].rowsUnderFrame, 0);
  const at30 = await godot(s, 30);
  assert.ok(rules(at30, 'warn').includes('short-row'));
  assert.equal(at30.runtime.sections[0].rowsUnderFrame, 16);
  assert.match(finding(at30, 'short-row').message, /16 rows shorter than a frame at 30 fps \(33\.3 ms\), the shortest O0 R0 at 19\.6 ms/);
  assert.equal(at30.runtime.fps, 30);
  assert.equal(at30.runtime.frameMs, 33.3);
  // the web checks do not move with the frame rate
  assert.equal(web(at60), web(at30));
});

test('settle: a first order shorter than a frame', async () => {
  // a's first order is one row of 120 ms; at 5 fps a poll comes every 200 ms
  const s = song([plain(1), plain()], { a: [0, 1] });
  const r = await godot(s, 5);
  assert.ok(rules(r, 'warn').includes('settle'));
  assert.match(finding(r, 'settle').message, /first order O0 lasts 120 ms, less than a frame at 5 fps/);
  assert.ok(!rules(await godot(s, 60)).includes('settle'));
});

test('short-last-order: a section that loops itself through a last order shorter than a frame', async () => {
  const s = song([plain(), { rows: 1, channels: [{ 0: { fx: 'B00' } }] }], { a: [0, 1] });
  const r = await godot(s, 5);
  assert.equal(r.runtime.sections[0].wrap, 'adopted');
  assert.ok(rules(r, 'warn').includes('short-last-order'));
  assert.match(finding(r, 'short-last-order').message, /last order O1 lasts 120 ms/);
  assert.ok(!rules(await godot(s, 60)).includes('short-last-order'));
});

test('unseen-wrap: a two-row section looping itself comes round between two polls', async () => {
  const s = song([{ rows: 2, channels: [{ 0: note(), 1: { fx: 'B00' } }] }, plain()], { a: [0, 0], b: [1, 1] });
  const r = await godot(s, 5);
  assert.ok(rules(r, 'warn').includes('unseen-wrap'));
  assert.match(finding(r, 'unseen-wrap').message, /a pass lasts 240 ms and its longest row 120 ms; at 5 fps \(200 ms\)/);
  assert.ok(!rules(await godot(s, 60)).includes('unseen-wrap'));
});

test('adopt-window: rows 0-1 of a self-looping section shorter than a frame together', async () => {
  const s = song([plain(), { rows: 8, channels: [{ 0: note(), 7: { vol: 'v00', fx: 'B00' } }] }], { a: [0, 1] });
  const r = await godot(s, 4); // 250 ms; rows 0-1 last 240 ms
  assert.equal(r.runtime.sections[0].wrap, 'adopted');
  assert.equal(r.runtime.sections[0].rows01Ms, 240);
  assert.ok(rules(r, 'warn').includes('adopt-window'));
  assert.ok(!rules(await godot(s, 5)).includes('adopt-window'));
});

test('invisible-end: a one-row section jumping to itself is never seen to end; a jump to a later row of the same order is not either', async () => {
  const self = song([{ rows: 1, channels: [{ 0: note('C-4', { fx: 'B00' }) }] }, plain()], { loop1: [0, 0], next: [1, 1] });
  const r = await godot(self);
  const f = finding(r, 'invisible-end');
  assert.equal(f.severity, 'warn');
  assert.match(f.message, /O0 R0 -> O0 R0 is invisible to the poll \(a row that jumps to itself/);
  assert.match(f.message, /never starts/);
  assert.equal(f.section, 'loop1');

  // order 0 row 2 jumps to its own row 5 (B00 C05): the web scheduler ends the order there
  const forward = song([{ rows: 8, channels: [{ 0: note(), 7: { vol: 'v00' } }, { 2: { fx: 'B00' } }, { 2: { fx: 'C05' } }] }, plain()], { a: [0, 1] });
  const g = finding(await godot(forward), 'invisible-end');
  assert.match(g.message, /O0 R2 -> O0 R5 is invisible to the poll \(a jump to a later row of the same order/);
  assert.match(g.message, /waits for the next boundary the poll can see/);
});

test('pattern-loop: a loop back is an order end to the wrapper; on the last order it restarts the section', async () => {
  // rows 2-5 play twice (SB0 at row 2, SB1 at row 5)
  const loop = { rows: 8, channels: [{ 0: note(), 7: { vol: 'v00' } }, { 2: { fx: 'SB0' }, 5: { fx: 'SB1' } }] };
  const last = await godot(song([loop], { a: [0, 0] }));
  const f = finding(last, 'pattern-loop');
  assert.equal(f.severity, 'warn');
  assert.match(f.message, /the pattern loop at O0 R5 back to row 2 \(1 time a pass\)/);
  assert.match(f.message, /taken for the section's end: the wrapper seeks back/);
  assert.deepEqual(last.runtime.sections[0].loopBacks, [{ order: 0, from: 5, to: 2, times: 1 }]);

  const inner = await godot(song([loop, plain()], { a: [0, 1] }));
  const g = finding(inner, 'pattern-loop');
  assert.match(g.message, /a queued transition can fire there, mid-order$/);
});

test('adopt-row-1: a jump back to row 1 of the section start, which the web runtime seeks away from', async () => {
  const s = song([plain(), { rows: 8, channels: [{ 0: note(), 7: { vol: 'v00' } }, { 7: { fx: 'B00' } }, { 7: { fx: 'C01' } }] }], { a: [0, 1] });
  const r = await godot(s);
  assert.equal(r.runtime.sections[0].wrap, 'seek');
  const f = finding(r, 'adopt-row-1');
  assert.equal(f.severity, 'note');
  assert.match(f.message, /comes back to O0 R1 by its own jump; the web runtime seeks to row 0 there, the wrapper adopts it/);
});

test('seek-voices: a voice ringing into a section is rebuilt by the web seek, not by the wrapper\'s', async () => {
  // channel 0's sine starts in order 0 and is never stopped; order 1 (section b) plays nothing on it
  const s = song([{ rows: 8, channels: [{ 0: note() }] }, { rows: 8, channels: [{}, { 0: note('G-4'), 7: { vol: 'v00' } }] }], { a: [0, 0], b: [1, 1] });
  const r = await godot(s);
  const f = finding(r, 'seek-voices');
  assert.equal(f.severity, 'note');
  assert.equal(f.section, 'b');
  const b = r.runtime.sections.find((x) => x.section === 'b');
  assert.ok(b.seekStart.maxDiff > 0.05, JSON.stringify(b.seekStart));
  assert.equal(r.runtime.sections.find((x) => x.section === 'a').seekStart.maxDiff, 0);
});

test('the web results are byte-identical with and without the profile', async () => {
  const s = song([plain(), { rows: 8, channels: [{ 0: note(), 7: { vol: 'v00' } }, { 2: { fx: 'SB0' }, 5: { fx: 'SB1' } }] }, plain()], { a: [0, 1], b: [2, 2] });
  const plainResult = await checkAdaptive(s);
  const withGodot = await godot(s);
  assert.equal(plainResult.runtime, undefined);
  assert.equal(web(plainResult), web(withGodot));
  assert.ok(withGodot.runtime.findings.length > 0);
  assert.equal(withGodot.summary.warnings, plainResult.summary.warnings, 'the profile\'s warnings stay out of the web summary');
});

test('the JSON shape, and the text report\'s heading and footer', async () => {
  const s = song([plain(), plain()], { a: [0, 0], b: [1, 1] });
  const r = await godot(s, 50);
  assert.deepEqual(Object.keys(r.runtime), ['name', 'fps', 'frameMs', 'wrapper', 'runInGodot', 'rules', 'sections', 'findings', 'unknowns', 'summary']);
  assert.equal(r.runtime.name, 'godot');
  assert.equal(r.runtime.runInGodot, false);
  assert.equal(r.runtime.wrapper, 'engines/godot/cozy_adaptive.gd');
  assert.equal(r.runtime.frameMs, 20);
  for (const rule of r.runtime.rules) assert.deepEqual(Object.keys(rule).filter((k) => k !== 'readmeLines'), ['id', 'title', 'wrapperLines', 'threshold', 'severity', 'findings']);
  for (const f of r.runtime.findings) assert.ok(['warn', 'note'].includes(f.severity) && f.check === 'godot' && f.rule);
  assert.ok(r.runtime.unknowns.some((u) => /mix block/.test(u)));
  assert.deepEqual(Object.keys(r.runtime.summary), ['failed', 'warnings', 'notes', 'renderedSeconds']);
  assert.deepEqual(Object.keys(r.runtime.sections[0]), ['section', 'measured', 'ended', 'wrap', 'rows', 'shortestRow', 'rowsUnderFrame', 'latency',
    'firstOrderMs', 'lastOrderMs', 'rows01Ms', 'invisibleEnds', 'loopBacks', 'seekStart']);
  const text = formatReport(r);
  assert.match(text, /\ngodot runtime \(frame-polled, 50 fps\): rules from engines\/godot\/cozy_adaptive\.gd, one poll per frame \(20 ms\)\n/);
  assert.match(text, /rules checked: short-row, latency, settle/);
  assert.match(text, /Godot: derived from the wrapper's source \(engines\/godot\/cozy_adaptive\.gd\); not run in Godot\.$/);
  assert.doesNotMatch(formatReport(await checkAdaptive(s)), /godot/i);
});

test('bad options are input errors', async () => {
  const s = song([plain()], { a: [0, 0] });
  await assert.rejects(checkAdaptive(s, { runtime: 'unity' }), InputError);
  await assert.rejects(checkAdaptive(s, { runtime: 'godot', fps: 0 }), InputError);
  await assert.rejects(checkAdaptive(s, { runtime: 'godot', fps: 'fast' }), InputError);
});

test('the CLI: --runtime godot --fps, usage errors, and --strict counting the profile\'s warnings', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'runtime-profile-'));
  try {
    const file = path.join(dir, 'song.json');
    fs.writeFileSync(file, JSON.stringify(song([plain(), plain()], { a: [0, 1] }, { bpm: 255, ticks: 2 })));
    const run = (...args) => spawnSync(process.execPath, [TOOL, file, ...args], { encoding: 'utf8' });
    const ok = run('--runtime', 'godot');
    assert.equal(ok.status, 0, ok.stderr);
    assert.match(ok.stdout, /godot runtime \(frame-polled, 60 fps\)/);
    const slow = run('--runtime', 'godot', '--fps', '30', '--strict');
    assert.equal(slow.status, 1, 'a Godot warning fails with --strict');
    assert.match(slow.stdout, /WARN {2}section "a": 16 rows shorter than a frame at 30 fps/);
    assert.equal(run('--runtime', 'godot', '--fps', '30').status, 0);
    const json = JSON.parse(run('--runtime', 'godot', '--fps', '30', '--json=-').stdout);
    assert.equal(json.runtime.fps, 30);
    assert.equal(run('--runtime', 'unity').status, 2);
    assert.equal(run('--fps', '30').status, 2, '--fps needs --runtime godot');
    assert.equal(run('--runtime', 'godot', '--fps', '-1').status, 2);
    assert.doesNotMatch(run().stdout, /godot/i);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('the cited wrapper and README lines still say what the rules follow from', () => {
  const lines = (file) => fs.readFileSync(fileURLToPath(new URL(`../${file}`, import.meta.url)), 'utf8').split('\n');
  const gd = lines('engines/godot/cozy_adaptive.gd'), readme = lines('engines/godot/README.md');
  const at = (src, n) => src[n - 1];
  // the poll (269-275), the boundary rule (282-283), the settle (240-242, 290-293), the section end (298)
  assert.match(at(gd, 269), /func _process/);
  assert.match(at(gd, 273), /get_current_order/);
  assert.match(at(gd, 274), /get_current_row/);
  assert.match(at(gd, 282), /row_wrapped := order == previous_order and row < _last_row/);
  assert.match(at(gd, 283), /boundary := order != previous_order or row_wrapped/);
  assert.match(at(gd, 240), /_settling = section_name/);
  assert.match(at(gd, 241), /_last_order = -1/);
  assert.match(at(gd, 290), /if _settling != "":/);
  assert.match(at(gd, 298), /previous_order == int\(r\[1\]\)/);
  // the adoption window (255) and the seek (244), sample sync off (95, 107)
  assert.match(at(gd, 255), /order == int\(_range_of\(section_name\)\[0\]\) and row <= 1/);
  assert.match(at(gd, 244), /_playback.call\("seek", first, 0\)/);
  assert.match(at(gd, 95), /sync_samples", false/);
  assert.match(at(gd, 107), /set_sync_samples", false/);
  // README: low frame rates (92-95), pattern loops (97-104), rows that jump to themselves (106-112), sample sync (57-59)
  assert.match(readme.slice(88, 95).join(' '), /a frame must\s+come at least once a row/);
  assert.match(readme.slice(96, 104).join(' '), /an SBx loop back to an earlier row/);
  assert.match(readme.slice(105, 112).join(' '), /A row that jumps to itself is invisible to the poll/);
  assert.match(readme.slice(52, 59).join(' '), /sync_samples = false/);
});

test('invisible-end, found without rendering: a row that jumps to itself which only a jump reaches', async () => {
  // explore's last row jumps to combat's O1 R1 (B01 C01); O1 R1 jumps to itself (B01 C01), and the
  // pass from combat's row 0 never plays it (row 0 breaks to O2 with C00)
  const s = song([
    { rows: 4, channels: [{ 0: note(), 3: { vol: 'v00' } }, { 3: { fx: 'B01' } }, { 3: { fx: 'C01' } }] },
    { rows: 2, channels: [{ 0: note() }, { 0: { fx: 'C00' }, 1: { fx: 'B01' } }, { 1: { fx: 'C01' } }] },
    plain(),
  ], { explore: [0, 0], combat: [1, 2] });
  const r = await godot(s);
  const f = r.runtime.findings.filter((x) => x.rule === 'invisible-end');
  assert.equal(f.length, 1, JSON.stringify(f));
  assert.equal(f[0].section, 'combat');
  assert.equal(f[0].severity, 'warn');
  assert.match(f[0].message, /O1 R1 jumps to itself .*reached only by a jump/);
  const combat = r.runtime.sections.find((x) => x.section === 'combat');
  assert.deepEqual(combat.invisibleEnds, [{ order: 1, from: 1, to: 1, times: 0, wrap: false, reachedByRender: false }]);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'runtime-trap-'));
  try {
    const file = path.join(dir, 'song.json');
    fs.writeFileSync(file, JSON.stringify(s));
    const strict = spawnSync(process.execPath, [TOOL, file, '--runtime', 'godot', '--strict'], { encoding: 'utf8' });
    assert.equal(strict.status, 1, '--strict fails the song that traps the wrapper');
    assert.match(strict.stdout, /WARN {2}section "combat": O1 R1 jumps to itself/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a long section: 131,072 rows in one pass, and the profile completes', async () => {
  // 256 orders of 512 rows at speed 1, tempo 255 (9.8 ms rows): 1284 s in one pass
  const patterns = [{ rows: 512, channels: [{ 0: note() }] }];
  const s = { title: 'long', bpm: 255, ticks: 1, samples: [tone], patterns, order: Array(256).fill(0), adaptive: { sections: { all: [0, 255] } } };
  const r = await checkAdaptive(s, { runtime: 'godot', maxPassSeconds: 1400 });
  assert.equal(r.runtime.error, undefined, r.runtime.error);
  assert.equal(r.runtime.summary.failed, 0);
  assert.equal(r.runtime.sections[0].rows, 131072);
  assert.ok(r.runtime.findings.some((f) => f.rule === 'short-row'));
});

test('a failure inside the profile keeps the web result and is a failed check', async () => {
  const s = song([plain(), plain()], { a: [0, 1] });
  const webOnly = await checkAdaptive(s);
  godotHooks.beforeProfile = () => { throw new Error('boom'); };
  let r;
  try { r = await godot(s); } finally { godotHooks.beforeProfile = null; }
  assert.equal(web(r), web(webOnly));
  assert.equal(r.runtime.summary.failed, 1);
  assert.equal(r.runtime.error, 'boom');
  assert.deepEqual(r.runtime.findings.map((f) => [f.severity, f.message]), [['fail', 'godot profile failed: boom']]);
  assert.match(formatReport(r), /FAIL {2}godot profile failed: boom/);
});

// The audio budget (--max-total-seconds) with the profile: the web checks spend it first, in order
// of importance, and the profile's seek comparisons get what is left.
const STARTER = fileURLToPath(new URL('../examples/adaptive-starter/song.json', import.meta.url));
const starter = () => JSON.parse(fs.readFileSync(STARTER, 'utf8'));
const essential = (r) => new Set([
  ...r.coverage.filter((c) => c.status === 'checked').map((c) => `pass ${c.section}@${c.level}`),
  ...r.timing.filter((x) => x.measured).map((x) => `wait ${x.section}`),
  ...r.wraps.map((w) => `wrap ${w.section}`),
]);

test('a small total budget: the Godot run checks what the web run checks, with the same exit code', async () => {
  const run = (...args) => spawnSync(process.execPath, [TOOL, STARTER, '--max-total-seconds', '20', '--json=-', ...args], { encoding: 'utf8' });
  const w = run(), g = run('--runtime', 'godot');
  assert.equal(g.status, w.status, g.stderr);
  assert.equal(w.status, 0, w.stderr);
  const webR = JSON.parse(w.stdout), godotR = JSON.parse(g.stdout);
  assert.equal(web(godotR), web(webR), 'the web part of the Godot run is the web run');
  assert.ok(godotR.summary.renderedSeconds >= webR.summary.renderedSeconds);
  assert.equal(webR.summary.renderedSeconds, 20);
  // every section's timed pass comes before any section's other levels
  assert.deepEqual(webR.timing.map((x) => x.section), ['explore', 'bridge', 'combat']);
  assert.equal(webR.summary.failed, 0);
  // the seek comparisons did not fit: not checked, a warning, never a failure
  assert.equal(godotR.runtime.summary.failed, 0);
  assert.equal(godotR.runtime.summary.renderedSeconds, 0);
  assert.ok(godotR.runtime.sections.every((s) => s.seekStart?.status === 'skipped' && /--max-total-seconds 20/.test(s.seekStart.reason)));
  const skip = godotR.runtime.findings.find((f) => f.rule === 'seek-voices');
  assert.equal(skip.severity, 'warn');
  assert.match(skip.message, /3 of 3 seek-voices comparisons were not rendered \(audio budget \(--max-total-seconds 20\)\)/);
  assert.match(formatReport(godotR), /\n {2}not checked:\n {4}seek-voices explore \(audio budget/);
  assert.match(formatReport(godotR), /rendered 20 s of audio \(and 0 s for the Godot profile\)/);
  // --strict counts the profile's warnings, as documented
  assert.equal(run('--runtime', 'godot', '--strict').status, 1);
});

test('a budget sweep: the essential checks only grow with the budget, and nothing renders past it', async () => {
  const s = starter();
  const full = await checkAdaptive(s, { runtime: 'godot' });
  let before = new Set();
  for (const budget of [0, 0.5, 1, 3, 10, 16, 17, 19, 20, 25, 34, 40, 60, 120, 240, 245, 250, 260, 1000]) {
    const g = await checkAdaptive(s, { runtime: 'godot', maxTotalSeconds: budget });
    const w = await checkAdaptive(s, { maxTotalSeconds: budget });
    assert.equal(web(g), web(w), `${budget} s: the profile changes nothing in the web result`);
    assert.equal(g.runtime.summary.failed, 0, `${budget} s`);
    const now = essential(g);
    for (const item of before) assert.ok(now.has(item), `${budget} s: ${item} was checked with less`);
    before = now;
    // each total is rounded to 0.1 s
    assert.ok(g.summary.renderedSeconds + g.runtime.summary.renderedSeconds <= budget + 0.1,
      `${budget} s: rendered ${g.summary.renderedSeconds} + ${g.runtime.summary.renderedSeconds} s`);
    // a limit is never a failure by itself, but a run that measured neither a whole pass nor an order fails
    const measured = g.coverage.some((c) => c.status === 'checked') || g.timing.some((x) => x.orders > 0);
    assert.equal(g.summary.failed, measured ? 0 : 1, `${budget} s: ${JSON.stringify(g.findings.filter((f) => f.severity === 'fail'))}`);
    if (!measured) assert.ok(g.findings.some((f) => f.check === 'summary' && /^no check ran/.test(f.message)));
    if (budget >= 40) assert.ok(g.timing.every((x) => x.measured), `${budget} s: every section's wait is measured`);
  }
  assert.deepEqual(before, essential(full), 'an ample budget checks everything');
});

test('a budget that is not reached changes nothing but the threshold it reports', async () => {
  const s = starter();
  const free = await checkAdaptive(s, { runtime: 'godot' });
  const ample = await checkAdaptive(s, { runtime: 'godot', maxTotalSeconds: 10000 });
  assert.equal(ample.thresholds.maxTotalSeconds, 10000);
  delete ample.thresholds.maxTotalSeconds;
  assert.equal(web(ample), web(free));
  assert.deepEqual(ample.runtime, free.runtime);
  assert.ok(free.runtime.sections.every((x) => typeof x.seekStart.maxDiff === 'number'));
});

test('a pass cut short by the budget before an order ends is not measured (a warning), not a failure', async () => {
  // explore's pass takes 16 s; bridge's (one 2 s order) is cut 0.9 s in
  const r = await checkAdaptive(starter(), { runtime: 'godot', maxTotalSeconds: 17 });
  assert.equal(r.summary.failed, 0, JSON.stringify(r.findings));
  const f = r.findings.find((x) => x.check === 'wait');
  assert.equal(f.severity, 'warn');
  assert.match(f.message, /section "bridge": its wait was not measured: no order ended before the audio budget \(--max-total-seconds 17\) ran out 0\.9 s into the pass/);
  assert.equal(r.coverage.find((c) => c.section === 'bridge' && c.level === 0.75).status, 'partial');
});
