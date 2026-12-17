// tools/listen.js: the review folder (files, WAV headers and lengths, where a changed pattern's
// excerpt starts, level matching, the budget's left-out list, paths in the page), `record`
// (accepts a matching file, refuses a stale build, a malformed file and an unknown `what`, never
// alters earlier lines), `status` (heard, stale, issue, never heard) and the page's verdict function.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { readWav, readWavHeader } from '../tools/wav.js';
import { measureLoudness } from '../tools/loudness.js';
import { buildOf, whatError, parseLedger, songStatus, LEDGER_KEYS } from '../tools/listen-core.js';
import { verdictsFrom, pageHtml } from '../tools/listen-page.js';

const ROOT = fileURLToPath(new URL('../', import.meta.url));
const TOOL = path.join(ROOT, 'tools/listen.js');
const RATE = 48000;
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'cozy-listen-'));
const run = (args, opts = {}) => spawnSync(process.execPath, [TOOL, ...args], { encoding: 'utf8', ...opts });
const ok = (r) => { assert.equal(r.status, 0, `exit ${r.status}\n${r.stdout}\n${r.stderr}`); return r; };
const write = (file, value) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, typeof value === 'string' ? value : JSON.stringify(value, null, 1)); return file; };

// 125 BPM, speed 6: a row is 0.12 s, a 16-row pattern 1.92 s, which is one 4/4 bar (240 / 125).
const ROW = 0.12, BAR = 1.92;
const line = (rows, note, vol, every = 2) => Object.fromEntries(Array.from({ length: rows / every }, (_, i) => [i * every, { note: i % 2 ? note : 'C-5', instrument: 0, vol }]));
function plainSong({ vol1 = 'v40', note8 = 'G-5' } = {}) {
  const p1 = line(16, 'E-5', vol1);
  p1[8] = { note: note8, instrument: 0, vol: vol1 };
  return {
    title: 'plain', bpm: 125, ticks: 6,
    samples: [{ name: 'tri', synth: { wave: 'triangle', volume: 40 } }, { name: 'sq', synth: { wave: 'square', pulse: 0.25, volume: 30 } }],
    patterns: [
      { rows: 16, channels: [line(16, 'E-5', 'v40'), { 0: { note: 'C-3', instrument: 1, vol: 'v32' } }] },
      { rows: 16, channels: [p1, { 0: { note: 'G-2', instrument: 1, vol: 'v32' } }] },
    ],
    order: [0, 1],
  };
}
function adaptiveSong() {
  const pat = (n) => ({ rows: 16, channels: [line(16, n, 'v40'), { 0: { note: 'C-3', instrument: 1, vol: 'v32' }, 15: { note: '^^' } }] });
  return {
    title: 'adaptive', bpm: 125, ticks: 6,
    samples: [{ name: 'tri', synth: { wave: 'triangle', volume: 40 } }, { name: 'sq', synth: { wave: 'square', pulse: 0.25, volume: 30 } }],
    patterns: [pat('E-5'), pat('F-5'), pat('A-5')],
    order: [0, 1, 2],
    adaptive: {
      layers: [{ name: 'bed', channels: [0], above: 0 }, { name: 'bass', channels: [1], above: 0.5 }],
      sections: { calm: [0, 0], bridge: [1, 1], fight: [2, 2] },
      loop: 'calm',
    },
  };
}
const files = (dir) => fs.readdirSync(dir).sort();
const reviewOf = (dir) => JSON.parse(fs.readFileSync(path.join(dir, 'review.json'), 'utf8'));
const frames = (file) => readWavHeader(fs.readFileSync(file)).frames;

test('review of a plain song: the whole song and the loop seam, as 16-bit stereo WAVs of the right length', () => {
  const dir = tmp(), song = write(path.join(dir, 'songs/plain.json'), plainSong()), out = path.join(dir, 'out');
  ok(run(['review', song, '--out', out, '--ledger', path.join(dir, 'listening.jsonl')]));
  assert.deepEqual(files(out), ['index.html', 'loop-seam.wav', 'review.json', 'whole.wav']);
  for (const f of ['whole.wav', 'loop-seam.wav']) {
    const buf = fs.readFileSync(path.join(out, f));
    assert.equal(buf.toString('latin1', 0, 4), 'RIFF');
    assert.deepEqual({ ...readWavHeader(buf), frames: undefined }, { channels: 2, samplerate: RATE, frames: undefined });
    assert.equal(buf.readUInt16LE(34), 16, 'bits per sample');
  }
  // One pass is 32 rows: 3.84 s. The seam excerpt is two bars either side of it, clamped at the start.
  assert.equal(frames(path.join(out, 'whole.wav')), Math.round(32 * ROW * RATE));
  assert.equal(frames(path.join(out, 'loop-seam.wav')), Math.round(32 * ROW * RATE + 2 * BAR * RATE));
  const r = reviewOf(out);
  assert.equal(r.song, 'songs/plain.json', 'the song is named relative to the ledger');
  assert.equal(r.build, buildOf(song).build);
  assert.deepEqual(r.excerpts.map((x) => x.what), ['loop-seam', 'whole']);
  assert.deepEqual(r.leftOut, []);
});

test('review of an adaptive song: the start section, its seam, transitions through the bridge and each section at its lowest and highest intensity', () => {
  const dir = tmp(), song = write(path.join(dir, 'a.json'), adaptiveSong()), out = path.join(dir, 'out');
  ok(run(['review', song, '--out', out]));
  assert.deepEqual(files(out), [
    'index.html', 'loop-seam.wav', 'review.json',
    'section-bridge-at-0.wav', 'section-bridge-at-1.wav', 'section-calm-at-0.wav', 'section-fight-at-0.wav', 'section-fight-at-1.wav',
    'transition-calm-to-fight.wav', 'transition-calm-via-bridge-to-fight.wav', 'transition-fight-to-calm.wav', 'transition-fight-via-bridge-to-calm.wav',
    'whole.wav',
  ]);
  const r = reviewOf(out);
  assert.deepEqual(r.excerpts.map((x) => x.what), [
    'loop-seam', 'transition:calm>fight', 'transition:fight>calm', 'transition:calm>fight via:bridge', 'transition:fight>calm via:bridge',
    'whole', 'section:calm@0', 'section:bridge@0', 'section:bridge@1', 'section:fight@0', 'section:fight@1',
  ]);
  for (const x of r.excerpts) assert.equal(whatError(x.what, buildOf(song).manifest), null, x.what);
  // Every section is one 1.92 s pattern: the whole is one pass of calm; a transition is two bars of
  // calm and two of fight, each clamped to the one bar it has, and fight ends with libopenmpt's
  // 0.1 s fade; through the bridge, one more bar.
  assert.equal(frames(path.join(out, 'whole.wav')), Math.round(BAR * RATE));
  const direct = frames(path.join(out, 'transition-calm-to-fight.wav')), via = frames(path.join(out, 'transition-calm-via-bridge-to-fight.wav'));
  assert.ok(Math.abs(direct - (2 * BAR + 0.1) * RATE) < 256, `direct ${direct}`);
  assert.ok(Math.abs(via - direct - BAR * RATE) < 256, `via ${via}`);
});

test('review --against: a before and an after excerpt of the changed pattern, a bar before its first changed row', () => {
  const dir = tmp(), oldFile = write(path.join(dir, 'old.json'), plainSong()), song = write(path.join(dir, 'new.json'), plainSong({ note8: 'B-5' }));
  const out = path.join(dir, 'out');
  ok(run(['review', song, '--against', oldFile, '--out', out, '--no-level-match']));
  const r = reviewOf(out);
  const change = r.excerpts[0];
  assert.equal(change.what, 'change:pattern 1, ch0, rows 8-8');
  assert.match(change.diffLine, /pattern 1: ch0: 1 repitched/);
  assert.equal(change.level.reason, 'turned off (--no-level-match)');
  assert.deepEqual(change.files.map((f) => f.file), ['change-p1-before.wav', 'change-p1-after.wav']);
  assert.match(r.summary, /1 pattern changed/);
  // Pattern 1 row 8 plays at 24 rows (2.88 s); the excerpt starts a bar earlier, at 0.96 s, within
  // the 128 frames the row map is exact to. Find where the after excerpt sits in the whole song.
  ok(run(['review', song, '--out', path.join(dir, 'whole')]));
  const whole = readWav(fs.readFileSync(path.join(dir, 'whole/whole.wav'))).channels[0];
  const after = readWav(fs.readFileSync(path.join(out, 'change-p1-after.wav'))).channels[0];
  const expected = Math.round((24 * ROW - BAR) * RATE);
  const at = (o) => { for (let k = 2000; k < 4000; k++) if (whole[o + k] !== after[k]) return false; return true; };
  let found = null;
  for (let o = expected - 160; o <= expected + 16 && found === null; o++) if (at(o)) found = o;
  assert.ok(found !== null, 'the after excerpt is a slice of the song');
  assert.ok(expected - found >= 0 && expected - found <= 128, `starts at frame ${found}, expected ${expected}`);
  // It would run to a bar after row 8, but pattern 1 ends the song: it stops at the song's end,
  // with libopenmpt's 0.1 s fade.
  const end = Math.round((32 * ROW + 0.1) * RATE);
  assert.ok(after.length >= end - found - 1 && after.length <= end - found + 1, `length ${after.length}`);
});

test('review level-matches a before/after pair by integrated loudness, and says so', () => {
  const dir = tmp(), oldFile = write(path.join(dir, 'old.json'), plainSong()), song = write(path.join(dir, 'new.json'), plainSong({ vol1: 'v64' }));
  const out = path.join(dir, 'out');
  ok(run(['review', song, '--against', oldFile, '--out', out]));
  const change = reviewOf(out).excerpts[0];
  assert.equal(change.level.side, 'after');
  assert.ok(change.level.gainDb < -1, `gain ${change.level.gainDb}`);
  const lufs = (f) => { const w = readWav(fs.readFileSync(path.join(out, f))); return measureLoudness(w.channels.map((c) => Float32Array.from(c)), w.samplerate).integrated; };
  assert.ok(Math.abs(lufs('change-p1-before.wav') - lufs('change-p1-after.wav')) < 0.1);
  assert.match(fs.readFileSync(path.join(out, 'index.html'), 'utf8'), /after lowered by \d+\.\d dB/);
  const raw = path.join(dir, 'raw');
  ok(run(['review', song, '--against', oldFile, '--out', raw, '--no-level-match']));
  const rawLufs = (f) => { const w = readWav(fs.readFileSync(path.join(raw, f))); return measureLoudness(w.channels.map((c) => Float32Array.from(c)), w.samplerate).integrated; };
  assert.ok(rawLufs('change-p1-after.wav') - rawLufs('change-p1-before.wav') > 1);
});

test('review --against an identical build says nothing sounding changed and adds no excerpt for it', () => {
  const dir = tmp(), song = write(path.join(dir, 'new.json'), plainSong()), oldFile = write(path.join(dir, 'old.json'), { ...plainSong(), message: '' });
  const out = path.join(dir, 'out');
  const r = ok(run(['review', song, '--against', oldFile, '--out', out]));
  assert.match(r.stdout, /nothing sounding changed/);
  assert.ok(!files(out).some((f) => f.startsWith('change-')));
  assert.match(fs.readFileSync(path.join(out, 'index.html'), 'utf8'), /nothing sounding changed/);
});

test('review --since reads the old version from git', () => {
  const dir = tmp();
  const song = write(path.join(dir, 's.json'), plainSong());
  const g = (...a) => execFileSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false', ...a], { stdio: 'pipe' });
  g('init', '-q'); g('add', '.'); g('commit', '-qm', 'one');
  write(song, plainSong({ note8: 'A-5' }));
  const out = path.join(dir, 'out');
  ok(run(['review', song, '--since', 'HEAD', '--out', out]));
  const r = reviewOf(out);
  assert.match(r.against, /at HEAD \(--since\)/);
  assert.equal(r.excerpts[0].what, 'change:pattern 1, ch0, rows 8-8');
});

test('a small budget leaves excerpts out and lists them on the page; a rerun cleans its own old files and is identical', () => {
  const dir = tmp(), song = write(path.join(dir, 'a.json'), adaptiveSong()), out = path.join(dir, 'out');
  ok(run(['review', song, '--out', out]));
  const big = files(out);
  ok(run(['review', song, '--out', out, '--max-seconds', '6']));
  const r = reviewOf(out);
  assert.ok(r.seconds <= 6);
  assert.ok(r.leftOut.length > 0);
  for (const l of r.leftOut) assert.match(l.reason, /audio limit/);
  // Greedy in order of importance: a transition that does not fit is left out, a shorter excerpt after it still goes in.
  assert.ok(r.leftOut.some((l) => l.what === 'transition:calm>fight'));
  assert.ok(r.excerpts.some((x) => x.what === 'whole'));
  const page = fs.readFileSync(path.join(out, 'index.html'), 'utf8');
  assert.match(page, /<h2 id="left-h">Left out<\/h2>/);
  for (const l of r.leftOut) assert.ok(page.includes(l.what.replace(/>/g, '&gt;')), l.what);
  assert.deepEqual(files(out), [...r.files].sort(), 'files from the bigger run are gone');
  assert.ok(big.length > files(out).length);
  const before = Object.fromEntries(files(out).map((f) => [f, fs.readFileSync(path.join(out, f))]));
  ok(run(['review', song, '--out', out, '--max-seconds', '6']));
  for (const f of files(out)) assert.ok(before[f]?.equals(fs.readFileSync(path.join(out, f))), `${f} is the same`);
});

test('review refuses a folder it did not make, a SID song and a module with --against', () => {
  const dir = tmp(), song = write(path.join(dir, 'p.json'), plainSong());
  write(path.join(dir, 'busy/notes.txt'), 'mine');
  const r = run(['review', song, '--out', path.join(dir, 'busy')]);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /not empty and has no review\.json/);
  assert.deepEqual(files(path.join(dir, 'busy')), ['notes.txt']);
  const sid = run(['review', path.join(ROOT, 'tests/fixtures/sid_hedgerow_reel.json'), '--out', path.join(dir, 'sid')]);
  assert.equal(sid.status, 1);
  assert.match(sid.stderr, /SID/);
  const mod = run(['review', path.join(ROOT, 'demos/first_light.it'), '--against', song, '--out', path.join(dir, 'm')]);
  assert.equal(mod.status, 1);
  assert.equal(run(['review']).status, 2);
  assert.equal(run(['nope']).status, 2);
});

test('every path in the generated page resolves to a file inside the review folder; nothing external', () => {
  const dir = tmp(), song = write(path.join(dir, 'a.json'), adaptiveSong()), out = path.join(dir, 'out');
  ok(run(['review', song, '--out', out]));
  const page = fs.readFileSync(path.join(out, 'index.html'), 'utf8');
  const refs = [...page.matchAll(/\b(?:src|href)="([^"]*)"/g)].map((m) => m[1]);
  assert.ok(refs.length >= 11);
  for (const ref of refs) {
    assert.ok(!/^[a-z][a-z0-9+.-]*:|^\/\//i.test(ref), `${ref} is not external`);
    const target = path.resolve(out, decodeURI(ref));
    assert.ok(target.startsWith(out + path.sep), `${ref} stays inside the folder`);
    assert.ok(fs.existsSync(target), `${ref} exists`);
  }
  assert.doesNotMatch(page, /<link\b|<script\s+src|<iframe|<img/i);
  assert.doesNotMatch(page.match(/<style>([\s\S]*?)<\/style>/)[1], /@import|url\(|@font-face/i, 'no external fonts or images in the CSS');
  assert.match(page, /prefers-reduced-motion/);
  assert.match(page, new RegExp(buildOf(song).build));
  // Every verdict control has a label: one fieldset with a legend, two labelled radios and a labelled note each.
  const fieldsets = [...page.matchAll(/<fieldset data-what="[^"]+"><legend>[^<]+<\/legend>/g)].length;
  assert.equal(fieldsets, reviewOf(out).excerpts.length);
  assert.equal([...page.matchAll(/<label><input type="radio"/g)].length, 2 * fieldsets);
  for (const m of page.matchAll(/<textarea id="([^"]+)"/g)) assert.ok(page.includes(`for="${m[1]}"`), m[1]);
});

test('the page text contrast is at least 4.5:1 in both colour schemes', () => {
  const page = pageHtml({ title: 't', song: 's.json', build: 'a'.repeat(64), kind: 'IT', against: null, summary: null, notes: [], maxSeconds: 600, seconds: 1 }, [], []);
  const blocks = [...page.matchAll(/(--fg|--bg|--muted|--accent): (#[0-9a-f]{6})/g)];
  const schemes = [{}, {}];
  for (const [, k, v] of blocks) (k in schemes[0] ? schemes[1] : schemes[0])[k] = v;
  const lum = (hex) => {
    const [r, g, b] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255).map((c) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
  };
  const ratio = (a, b) => { const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p); return (x + 0.05) / (y + 0.05); };
  for (const s of schemes) {
    assert.equal(Object.keys(s).length, 4);
    for (const fg of ['--fg', '--muted', '--accent']) assert.ok(ratio(s[fg], s['--bg']) >= 4.5, `${fg} on --bg: ${ratio(s[fg], s['--bg']).toFixed(2)}`);
  }
});

test('verdictsFrom: the verdict file the page saves from its form state', () => {
  const meta = { song: 'songs/x.json', build: 'b'.repeat(64) };
  const items = [
    { what: 'whole', choice: 'ok', note: '  fine  ' },
    { what: 'loop-seam', choice: null, note: 'not sure yet' },
    { what: 'change:pattern 2, lead (ch5), rows 0-15', choice: 'issue', note: 'too loud' },
    { what: 'section:a@0', choice: 'bogus', note: '' },
  ];
  assert.deepEqual(verdictsFrom(meta, items), {
    file: { format: 'cozy-listen-verdicts', version: 1, song: 'songs/x.json', build: 'b'.repeat(64), verdicts: [
      { what: 'whole', verdict: 'ok', note: 'fine' },
      { what: 'change:pattern 2, lead (ch5), rows 0-15', verdict: 'issue', note: 'too loud' },
    ] },
    unanswered: ['loop-seam', 'section:a@0'],
  });
  const stamped = verdictsFrom(meta, items.slice(0, 1), '2026-12-18T09:30:00Z').file.verdicts;
  assert.deepEqual(stamped, [{ what: 'whole', verdict: 'ok', note: 'fine', at: '2026-12-18T09:30:00Z' }]);
  assert.deepEqual(verdictsFrom(meta, []).file.verdicts, []);
});

test('whatError knows the names an excerpt can have', () => {
  const m = adaptiveSong().adaptive;
  for (const w of ['whole', 'loop-seam', 'section:calm@0', 'section:fight@1', 'section:bridge@0.5', 'transition:calm>fight', 'transition:fight>calm via:bridge', 'change:pattern 1, ch0, rows 8-8'])
    assert.equal(whatError(w, m), null, w);
  for (const w of ['', 'all', 'section:nope@1', 'section:calm@2', 'section:calm', 'transition:calm>calm', 'transition:calm>fight via:calm', 'transition:calm>nope', 'change:', 'change:  '])
    assert.ok(whatError(w, m), w);
  assert.ok(whatError('section:calm@1', null), 'a song without sections has none');
});

// ---------------------------------------------------------------- record and status

function ledgerRepo() {
  const dir = tmp();
  const song = write(path.join(dir, 'songs/plain.json'), plainSong());
  const ledger = path.join(dir, 'listening.jsonl');
  return { dir, song, ledger };
}
const verdictFile = (dir, song, build, verdicts, name = 'verdicts.json') =>
  write(path.join(dir, name), { format: 'cozy-listen-verdicts', version: 1, song, build, verdicts });
const EARLIER = '{"song":"songs/other.json","build":"' + 'c'.repeat(64) + '","what":"whole","verdict":"ok","note":"","by":"someone","at":"2026-01-01T00:00:00Z","commit":null}\n';

test('record appends verdicts at the current build and never alters earlier lines', () => {
  const { dir, song, ledger } = ledgerRepo();
  fs.writeFileSync(ledger, EARLIER);
  const { build } = buildOf(song);
  const vf = verdictFile(dir, 'songs/plain.json', build, [
    { what: 'whole', verdict: 'ok', note: 'good', at: '2026-12-18T09:30:00Z' },
    { what: 'loop-seam', verdict: 'issue', note: 'a click' },
  ]);
  const r = ok(run(['record', vf, '--by', 'Tester', '--ledger', ledger]));
  assert.match(r.stdout, /recorded 2 verdicts/);
  const text = fs.readFileSync(ledger, 'utf8');
  assert.ok(text.startsWith(EARLIER), 'the earlier line is untouched');
  const lines = text.trimEnd().split('\n');
  assert.equal(lines.length, 3);
  const [, a, b] = lines.map((l) => JSON.parse(l));
  assert.deepEqual(Object.keys(a), LEDGER_KEYS);
  assert.deepEqual({ ...a }, { song: 'songs/plain.json', build, what: 'whole', verdict: 'ok', note: 'good', by: 'Tester', at: '2026-12-18T09:30:00Z', commit: null });
  assert.match(b.at, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/, 'at is filled when missing');
  assert.equal(parseLedger(text).length, 3);
  // The same file again adds nothing.
  const again = ok(run(['record', vf, '--by', 'Tester', '--ledger', ledger]));
  assert.match(again.stdout, /recorded 0 verdicts/);
  assert.equal(fs.readFileSync(ledger, 'utf8'), text);
});

test('record refuses a stale build, naming both hashes, and changes nothing', () => {
  const { dir, song, ledger } = ledgerRepo();
  fs.writeFileSync(ledger, EARLIER);
  const heard = buildOf(song).build;
  const vf = verdictFile(dir, 'songs/plain.json', heard, [{ what: 'whole', verdict: 'ok', note: '' }]);
  write(song, plainSong({ note8: 'A-5' }));
  const now = buildOf(song).build;
  const r = run(['record', vf, '--by', 'Tester', '--ledger', ledger]);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /the listened build is not the current one/);
  assert.ok(r.stderr.includes(heard) && r.stderr.includes(now));
  assert.equal(fs.readFileSync(ledger, 'utf8'), EARLIER);
});

test('a change that does not change the build (key order, a generator comment) keeps a song heard', () => {
  const { dir, song, ledger } = ledgerRepo();
  const { build } = buildOf(song);
  ok(run(['record', verdictFile(dir, 'songs/plain.json', build, [{ what: 'whole', verdict: 'ok', note: '' }]), '--by', 'T', '--ledger', ledger]));
  const s = plainSong();
  write(song, JSON.stringify({ order: s.order, patterns: s.patterns, samples: s.samples, ticks: s.ticks, bpm: s.bpm, title: s.title }));
  assert.equal(buildOf(song).build, build);
  const st = JSON.parse(ok(run(['status', path.join(dir, 'songs'), '--json', '--ledger', ledger])).stdout);
  assert.equal(st.songs[0].state, 'heard');
});

test('record refuses a malformed file and an unknown what', () => {
  const { dir, song, ledger } = ledgerRepo();
  const { build } = buildOf(song);
  const cases = [
    [{ song: 'songs/plain.json', build, verdicts: [{ what: 'whole', verdict: 'ok' }] }, /format must be/],
    [{ format: 'cozy-listen-verdicts', version: 1, song: 'songs/plain.json', build: 'xyz', verdicts: [{ what: 'whole', verdict: 'ok' }] }, /build must be/],
    [{ format: 'cozy-listen-verdicts', version: 1, song: 'songs/plain.json', build, verdicts: [] }, /non-empty list/],
    [{ format: 'cozy-listen-verdicts', version: 1, song: 'songs/plain.json', build, verdicts: [{ what: 'whole', verdict: 'great' }] }, /verdict must be ok or issue/],
    [{ format: 'cozy-listen-verdicts', version: 1, song: 'songs/plain.json', build, verdicts: [{ what: 'whole', verdict: 'ok', by: 'x' }] }, /unknown key by/],
    [{ format: 'cozy-listen-verdicts', version: 1, song: 'songs/missing.json', build, verdicts: [{ what: 'whole', verdict: 'ok' }] }, /not a file/],
    [{ format: 'cozy-listen-verdicts', version: 1, song: 'songs/plain.json', build, verdicts: [{ what: 'section:calm@1', verdict: 'ok' }] }, /unknown what[\s\S]*no adaptive sections/],
    [{ format: 'cozy-listen-verdicts', version: 1, song: 'songs/plain.json', build, verdicts: [{ what: 'everything', verdict: 'ok' }] }, /unknown what/],
  ];
  for (const [i, [content, message]] of cases.entries()) {
    const vf = write(path.join(dir, `v${i}.json`), content);
    const r = run(['record', vf, '--by', 'Tester', '--ledger', ledger]);
    assert.equal(r.status, 1, `case ${i}`);
    assert.match(r.stderr, message, `case ${i}`);
  }
  fs.writeFileSync(path.join(dir, 'broken.json'), '{ not json');
  assert.equal(run(['record', path.join(dir, 'broken.json'), '--by', 'T', '--ledger', ledger]).status, 1);
  assert.ok(!fs.existsSync(ledger), 'nothing was written');
});

test('status: heard, heard an earlier build (with the diff since), open issue and never heard; --require', () => {
  const dir = tmp();
  const g = (...a) => execFileSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false', ...a], { stdio: 'pipe', encoding: 'utf8' });
  const songs = {
    heard: write(path.join(dir, 'songs/heard.json'), plainSong()),
    stale: write(path.join(dir, 'songs/stale.json'), plainSong({ vol1: 'v30' })),
    issue: write(path.join(dir, 'songs/issue.json'), plainSong({ vol1: 'v50' })),
    never: write(path.join(dir, 'songs/never.json'), plainSong({ vol1: 'v20' })),
  };
  write(path.join(dir, 'songs/never.cozy.json'), { sections: {} }); // a manifest, not a song
  const ledger = path.join(dir, 'listening.jsonl');
  fs.writeFileSync(ledger, '');
  g('init', '-q'); g('add', '.'); g('commit', '-qm', 'songs');
  const record = (key, verdicts) => ok(run(['record', verdictFile(dir, `songs/${key}.json`, buildOf(songs[key]).build, verdicts, `v-${key}.json`), '--by', 'Tester', '--ledger', ledger]));
  record('heard', [{ what: 'whole', verdict: 'ok', note: '' }, { what: 'loop-seam', verdict: 'ok', note: '' }]);
  record('stale', [{ what: 'whole', verdict: 'ok', note: '' }]);
  record('issue', [{ what: 'whole', verdict: 'ok', note: '' }, { what: 'loop-seam', verdict: 'issue', note: 'clicks' }]);
  assert.match(fs.readFileSync(ledger, 'utf8'), new RegExp(`"commit":"${g('rev-parse', '--short', 'HEAD').trim()}"`));
  write(songs.stale, plainSong({ vol1: 'v30', note8: 'D-5' })); // changed since it was heard

  const st = JSON.parse(ok(run(['status', '--json', '--ledger', ledger])).stdout);
  const by = Object.fromEntries(st.songs.map((s) => [s.song, s]));
  assert.deepEqual(Object.keys(by).sort(), ['songs/heard.json', 'songs/issue.json', 'songs/never.json', 'songs/stale.json']);
  assert.equal(by['songs/heard.json'].state, 'heard');
  assert.deepEqual(by['songs/heard.json'].parts.sort(), ['loop-seam', 'whole']);
  assert.equal(by['songs/stale.json'].state, 'stale');
  assert.match(by['songs/stale.json'].earlier.since, /1 pattern changed/);
  assert.equal(by['songs/issue.json'].state, 'issue');
  assert.deepEqual(by['songs/issue.json'].issues.map((i) => [i.what, i.note]), [['loop-seam', 'clicks']]);
  assert.equal(by['songs/never.json'].state, 'unheard');
  assert.deepEqual(st.summary, { songs: 4, heard: 1, stale: 1, issue: 1, unheard: 1, error: 0 });

  const text = run(['status', '--ledger', ledger]);
  assert.equal(text.status, 0, 'without --require, status reports and exits 0');
  assert.match(text.stdout, /^stale\s+songs\/stale\.json\s+build \w+: heard build \w+ on \d{4}-\d\d-\d\d \(commit \w+\); since then: 1 pattern changed/m);
  assert.match(text.stdout, /^summary: 1 heard, 1 heard an earlier build, 1 with an open issue, 1 never heard \(4 songs\)$/m);
  assert.equal(run(['status', '--require', '--ledger', ledger]).status, 1);
  assert.equal(run(['status', songs.heard, '--require', '--ledger', ledger]).status, 0);
  // A later ok on the same part closes the issue.
  record('issue', [{ what: 'loop-seam', verdict: 'ok', note: 'fixed by ear' }]);
  assert.equal(JSON.parse(ok(run(['status', songs.issue, '--json', '--ledger', ledger])).stdout).songs[0].state, 'heard');
});

test('songStatus: later lines win, and an issue at an earlier build is not open', () => {
  const e = (build, what, verdict) => ({ song: 's', build, what, verdict, note: '', by: 'x', at: '2026-01-01T00:00:00Z', commit: null });
  const A = 'a'.repeat(64), B = 'b'.repeat(64);
  assert.equal(songStatus([], 's', A).state, 'unheard');
  assert.equal(songStatus([e(A, 'whole', 'issue'), e(A, 'whole', 'ok')], 's', A).state, 'heard');
  assert.equal(songStatus([e(A, 'whole', 'ok'), e(A, 'whole', 'issue')], 's', A).state, 'issue');
  const s = songStatus([e(A, 'whole', 'ok'), e(A, 'loop-seam', 'issue')], 's', B);
  assert.equal(s.state, 'stale');
  assert.equal(s.earlierIssues.length, 1);
  assert.deepEqual(songStatus([e(B, 'loop-seam', 'ok')], 's', B), { state: 'unheard', parts: ['loop-seam'], issues: [], whole: null, earlier: null, earlierIssues: [] });
});

test('the repository ledger exists, is append-only JSON Lines, and parses', () => {
  const text = fs.readFileSync(path.join(ROOT, 'listening.jsonl'), 'utf8');
  assert.ok(text === '' || text.endsWith('\n'));
  for (const e of parseLedger(text)) assert.deepEqual(Object.keys(e), LEDGER_KEYS);
});
