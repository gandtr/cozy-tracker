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
// Excerpt files start with the first 8 hex digits of the build's hash; `files` lists names without it.
const strip = (name) => name.replace(/^[0-9a-f]{8}-/, '');
const files = (dir) => fs.readdirSync(dir).map(strip).sort();
const at = (dir, name) => path.join(dir, fs.readdirSync(dir).find((f) => strip(f) === name) ?? name);
const MANIFEST = 'cozy-listen-review.json';
const reviewOf = (dir) => JSON.parse(fs.readFileSync(path.join(dir, MANIFEST), 'utf8'));
const frames = (file) => readWavHeader(fs.readFileSync(file)).frames;

test('review of a plain song: the whole song and the loop seam, as 16-bit stereo WAVs of the right length', () => {
  const dir = tmp(), song = write(path.join(dir, 'songs/plain.json'), plainSong()), out = path.join(dir, 'out');
  ok(run(['review', song, '--out', out, '--ledger', path.join(dir, 'listening.jsonl')]));
  assert.deepEqual(files(out), ['cozy-listen-review.json', 'index.html', 'loop-seam.wav', 'whole.wav']);
  for (const f of ['whole.wav', 'loop-seam.wav']) {
    const buf = fs.readFileSync(at(out, f));
    assert.equal(buf.toString('latin1', 0, 4), 'RIFF');
    assert.deepEqual({ ...readWavHeader(buf), frames: undefined }, { channels: 2, samplerate: RATE, frames: undefined });
    assert.equal(buf.readUInt16LE(34), 16, 'bits per sample');
  }
  // One pass is 32 rows: 3.84 s. The seam excerpt is two bars either side of it, clamped at the start.
  assert.equal(frames(at(out, 'whole.wav')), Math.round(32 * ROW * RATE));
  assert.equal(frames(at(out, 'loop-seam.wav')), Math.round(32 * ROW * RATE + 2 * BAR * RATE));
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
    'cozy-listen-review.json', 'index.html', 'loop-seam.wav',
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
  assert.equal(frames(at(out, 'whole.wav')), Math.round(BAR * RATE));
  const direct = frames(at(out, 'transition-calm-to-fight.wav')), via = frames(at(out, 'transition-calm-via-bridge-to-fight.wav'));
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
  assert.deepEqual(change.files.map((f) => strip(f.file)), ['change-p1-before.wav', 'change-p1-after.wav']);
  assert.match(r.summary, /1 pattern changed/);
  // Pattern 1 row 8 plays at 24 rows (2.88 s); the excerpt starts a bar earlier, at 0.96 s, within
  // the 128 frames the row map is exact to. Find where the after excerpt sits in the whole song.
  ok(run(['review', song, '--out', path.join(dir, 'whole')]));
  const whole = readWav(fs.readFileSync(at(path.join(dir, 'whole'), 'whole.wav'))).channels[0];
  const after = readWav(fs.readFileSync(at(out, 'change-p1-after.wav'))).channels[0];
  const expected = Math.round((24 * ROW - BAR) * RATE);
  const sliceAt = (o) => { for (let k = 2000; k < 4000; k++) if (whole[o + k] !== after[k]) return false; return true; };
  let found = null;
  for (let o = expected - 160; o <= expected + 16 && found === null; o++) if (sliceAt(o)) found = o;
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
  const lufs = (f) => { const w = readWav(fs.readFileSync(at(out, f))); return measureLoudness(w.channels.map((c) => Float32Array.from(c)), w.samplerate).integrated; };
  assert.ok(Math.abs(lufs('change-p1-before.wav') - lufs('change-p1-after.wav')) < 0.1);
  assert.match(fs.readFileSync(path.join(out, 'index.html'), 'utf8'), /after lowered by \d+\.\d dB/);
  const raw = path.join(dir, 'raw');
  ok(run(['review', song, '--against', oldFile, '--out', raw, '--no-level-match']));
  const rawLufs = (f) => { const w = readWav(fs.readFileSync(at(raw, f))); return measureLoudness(w.channels.map((c) => Float32Array.from(c)), w.samplerate).integrated; };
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
  assert.deepEqual(files(out), [...r.files.map((f) => strip(f.name)), MANIFEST].sort(), 'files from the bigger run are gone');
  assert.ok(big.length > files(out).length);
  const before = Object.fromEntries(fs.readdirSync(out).map((f) => [f, fs.readFileSync(path.join(out, f))]));
  ok(run(['review', song, '--out', out, '--max-seconds', '6']));
  for (const f of fs.readdirSync(out)) assert.ok(before[f]?.equals(fs.readFileSync(path.join(out, f))), `${f} is the same`);
});

test('review refuses a folder it did not make, a SID song and a module with --against', () => {
  const dir = tmp(), song = write(path.join(dir, 'p.json'), plainSong());
  write(path.join(dir, 'busy/notes.txt'), 'mine');
  const r = run(['review', song, '--out', path.join(dir, 'busy')]);
  assert.equal(r.status, 2);
  assert.match(r.stderr, /not empty and has no cozy-listen-review\.json[\s\S]*Nothing was touched/);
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
  const fieldsets = [...page.matchAll(/<fieldset data-what="[^"]+" data-files="[^"]+"><legend>[^<]+<\/legend>/g)].length;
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
  const withFolder = verdictsFrom({ ...meta, review: 'build/review/x' }, [{ what: 'whole', choice: 'ok', note: '', files: ['ab12cd34-whole.wav'] }]).file;
  assert.equal(withFolder.review, 'build/review/x');
  assert.deepEqual(withFolder.verdicts[0].files, ['ab12cd34-whole.wav']);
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

test('record appends verdicts at the current build and never alters earlier lines', async () => {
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
  // The same file again adds nothing, also for the verdict whose time was filled in (a second later).
  await new Promise((r) => setTimeout(r, 1100));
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
  assert.deepEqual(st.summary, { songs: 4, heard: 1, stale: 1, issue: 1, unheard: 1, unbuildable: 0 });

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

// ---------------------------------------------------------------- review round 1

test('finding 1: a folder is owned only through the tool\'s own manifest, file by file; anything else is refused with exit 2 and nothing touched', () => {
  const dir = tmp(), song = write(path.join(dir, 'p.json'), plainSong());
  const snapshot = (d) => Object.fromEntries(fs.readdirSync(d).map((f) => [f, fs.readFileSync(path.join(d, f), 'utf8')]));
  // A folder that merely has a review.json listing other files.
  const foreign = path.join(dir, 'foreign');
  write(path.join(foreign, 'review.json'), { format: 'cozy-listen-review', files: ['index.html', 'notes.txt'] });
  write(path.join(foreign, 'index.html'), 'mine');
  write(path.join(foreign, 'notes.txt'), 'mine too');
  // One with a manifest of the right name but not of this tool's format, and one listing a file with the wrong hash.
  const fake = path.join(dir, 'fake');
  write(path.join(fake, MANIFEST), { files: [{ name: 'notes.txt', size: 4, sha256: '0'.repeat(64) }] });
  write(path.join(fake, 'notes.txt'), 'mine');
  const forged = path.join(dir, 'forged');
  write(path.join(forged, MANIFEST), { format: 'cozy-listen-review', files: [{ name: 'notes.txt', size: 4, sha256: '0'.repeat(64) }] });
  write(path.join(forged, 'notes.txt'), 'mine');
  for (const d of [foreign, fake, forged]) {
    const before = snapshot(d);
    const r = run(['review', song, '--out', d]);
    assert.equal(r.status, 2, d);
    assert.match(r.stderr, /Nothing was touched/);
    assert.deepEqual(snapshot(d), before, `${d} is untouched`);
  }
  // A folder the tool made: an added file, or a listed file that changed, also stops a rerun.
  const own = path.join(dir, 'own');
  ok(run(['review', song, '--out', own]));
  write(path.join(own, 'notes.txt'), 'mine');
  assert.equal(run(['review', song, '--out', own]).status, 2);
  assert.equal(fs.readFileSync(path.join(own, 'notes.txt'), 'utf8'), 'mine');
  fs.unlinkSync(path.join(own, 'notes.txt'));
  fs.appendFileSync(path.join(own, 'index.html'), '<!-- edited -->');
  assert.equal(run(['review', song, '--out', own]).status, 2);
  assert.match(fs.readFileSync(path.join(own, 'index.html'), 'utf8'), /edited/);
});

test('finding 2: the build covers the adaptive manifest, so changing only the loop section makes a heard song stale', () => {
  const dir = tmp(), ledger = path.join(dir, 'listening.jsonl');
  const song = write(path.join(dir, 'songs/a.json'), adaptiveSong());
  const before = buildOf(song);
  ok(run(['record', verdictFile(dir, 'songs/a.json', before.build, [{ what: 'whole', verdict: 'ok', note: '' }]), '--by', 'T', '--ledger', ledger]));
  const moved = adaptiveSong();
  moved.adaptive.loop = 'fight';
  write(song, moved);
  const after = buildOf(song);
  assert.ok(Buffer.from(after.bytes).equals(Buffer.from(before.bytes)), 'the module bytes are the same');
  assert.notEqual(after.build, before.build);
  assert.equal(JSON.parse(ok(run(['status', song, '--json', '--ledger', ledger])).stdout).songs[0].state, 'stale');
  // A prebuilt module: its .cozy.json beside it is part of the build.
  const mod = path.join(dir, 'm.it');
  fs.writeFileSync(mod, before.bytes);
  const plain = buildOf(mod).build;
  write(path.join(dir, 'm.cozy.json'), before.manifest);
  const withSidecar = buildOf(mod).build;
  write(path.join(dir, 'm.cozy.json'), { ...before.manifest, loop: 'fight' });
  assert.equal(new Set([plain, withSidecar, buildOf(mod).build]).size, 3);
});

test('finding 3: excerpt names carry the build, and record refuses verdicts from a review folder since reused for another build', () => {
  const dir = tmp(), ledger = path.join(dir, 'listening.jsonl'), out = path.join(dir, 'build/review/shared');
  const a = write(path.join(dir, 'songs/a.json'), plainSong()), b = write(path.join(dir, 'songs/b.json'), plainSong({ note8: 'D-5' }));
  ok(run(['review', a, '--out', out, '--ledger', ledger]));
  const ra = reviewOf(out), ba = buildOf(a).build;
  for (const x of ra.excerpts) for (const f of x.files) assert.ok(f.file.startsWith(`${ba.slice(0, 8)}-`), f.file);
  const page = fs.readFileSync(path.join(out, 'index.html'), 'utf8');
  assert.match(page, /"review":"build\/review\/shared"/);
  // The verdicts A's page saves: the folder and each excerpt's files.
  const whole = ra.excerpts.find((x) => x.what === 'whole');
  const saved = verdictsFrom({ song: 'songs/a.json', build: ba, review: 'build/review/shared' }, [{ what: 'whole', choice: 'ok', note: '', files: whole.files.map((f) => f.file) }]).file;
  const vf = write(path.join(dir, 'va.json'), saved);
  const wrong = write(path.join(dir, 'vw.json'), { ...saved, verdicts: [{ ...saved.verdicts[0], files: ['other.wav'] }] });
  const r1 = run(['record', wrong, '--by', 'T', '--ledger', ledger]);
  assert.equal(r1.status, 1);
  assert.match(r1.stderr, /lists no such excerpt/);
  // B reviewed into the same folder: A's file names are gone, so A's open page cannot play B's audio,
  // and A's verdicts are refused while the folder holds B.
  ok(run(['review', b, '--out', out, '--ledger', ledger]));
  for (const f of whole.files) assert.ok(!fs.existsSync(path.join(out, f.file)), `${f.file} is gone`);
  const r2 = run(['record', vf, '--by', 'T', '--ledger', ledger]);
  assert.equal(r2.status, 1);
  assert.match(r2.stderr, /now holds build [0-9a-f]{64}, not build/);
  assert.ok(!fs.existsSync(ledger));
  // Once the folder is gone, only the build check remains.
  fs.rmSync(path.join(dir, 'build'), { recursive: true });
  ok(run(['record', vf, '--by', 'T', '--ledger', ledger]));
});

test('finding 4: a song that cannot be read, parsed, validated or compiled is listed as unbuildable and fails --require', () => {
  const dir = tmp(), ledger = path.join(dir, 'listening.jsonl');
  const good = write(path.join(dir, 'songs/good.json'), plainSong());
  ok(run(['record', verdictFile(dir, 'songs/good.json', buildOf(good).build, [{ what: 'whole', verdict: 'ok', note: '' }]), '--by', 'T', '--ledger', ledger]));
  write(path.join(dir, 'songs/truncated.json'), JSON.stringify(plainSong()).slice(0, 200));
  write(path.join(dir, 'songs/invalid.json'), { ...plainSong(), bpm: 9999 });
  const st = JSON.parse(ok(run(['status', path.join(dir, 'songs'), '--json', '--ledger', ledger])).stdout);
  assert.deepEqual(st.songs.map((s) => [s.song, s.state]), [['songs/good.json', 'heard'], ['songs/invalid.json', 'unbuildable'], ['songs/truncated.json', 'unbuildable']]);
  assert.ok(st.songs.every((s) => s.state === 'heard' || s.error));
  assert.equal(st.summary.unbuildable, 2);
  const text = run(['status', path.join(dir, 'songs'), '--require', '--ledger', ledger]);
  assert.equal(text.status, 1);
  assert.match(text.stdout, /^unbuildable songs\/truncated\.json: cannot be built: /m);
  assert.match(text.stdout, /2 cannot be built \(3 songs\)/);
});

test('finding 5: a start section that never finishes a pass offers no whole song and no seam, only what was rendered under a section name', () => {
  const dir = tmp(), out = path.join(dir, 'out');
  const line4 = (n) => Object.fromEntries([0, 4, 8, 12].map((r) => [r, { note: n, instrument: 0, vol: 'v40' }]));
  const song = write(path.join(dir, 'cycle.json'), {
    title: 'cycle', bpm: 125, ticks: 6, samples: [{ name: 't', synth: { wave: 'triangle' } }],
    // Order 1 jumps back to order 0 on its last row: the section [0, 2] never reaches order 2.
    patterns: [{ rows: 16, channels: [line4('C-5')] }, { rows: 16, channels: [{ ...line4('E-5'), 15: { fx: 'B00' } }] }, { rows: 16, channels: [line4('G-5')] }],
    order: [0, 1, 2],
    adaptive: { layers: [], sections: { loopy: [0, 2] }, loop: 'loopy' },
  });
  ok(run(['review', song, '--out', out]));
  const r = reviewOf(out);
  assert.ok(!r.excerpts.some((x) => x.what === 'whole' || x.what === 'loop-seam'));
  for (const what of ['whole', 'loop-seam']) assert.match(r.leftOut.find((l) => l.what === what)?.reason ?? '', /never finished a pass/, what);
  const partial = r.excerpts.find((x) => x.what === 'section:loopy@1');
  assert.ok(partial, 'what was rendered is offered');
  assert.match(partial.title, /not a whole pass/);
  // A verdict on it does not make the song heard.
  const dir2 = path.dirname(song), ledger = path.join(dir2, 'listening.jsonl');
  ok(run(['record', verdictFile(dir2, 'cycle.json', r.build, [{ what: 'section:loopy@1', verdict: 'ok', note: '' }]), '--by', 'T', '--ledger', ledger]));
  assert.equal(JSON.parse(ok(run(['status', song, '--json', '--ledger', ledger])).stdout).songs[0].state, 'unheard');
});

test('finding 6: the old version\'s sample files come from the same revision; --since refuses where it cannot read them, --against where they are gone', async () => {
  const { encodeWav } = await import('../tools/listen-render.js');
  const { compileSong, gitReader } = await import('../tools/listen-core.js');
  const tone = (f) => { const n = 4800, l = Float32Array.from({ length: n }, (_, i) => 0.5 * Math.sin((2 * Math.PI * f * i) / RATE)); return encodeWav({ left: l, right: l, frames: n }); };
  const dir = tmp();
  const g = (...a) => execFileSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false', ...a], { stdio: 'pipe' });
  fs.writeFileSync(path.join(dir, 'kick.wav'), tone(440));
  const s = { ...plainSong(), samples: [{ name: 'kick', file: 'kick.wav' }, plainSong().samples[1]] };
  const song = write(path.join(dir, 's.json'), s);
  g('init', '-q'); g('add', '.'); g('commit', '-qm', 'one');
  fs.writeFileSync(path.join(dir, 'kick.wav'), tone(660)); // replaced at the same path, song JSON unchanged
  const fromTree = compileSong(s, { readSample: (rel) => fs.readFileSync(path.join(dir, rel)) }).build;
  const fromGit = compileSong(s, { readSample: gitReader(dir, 'HEAD') }).build;
  assert.notEqual(fromGit, fromTree, 'the committed sample builds otherwise than the replaced one');
  fs.writeFileSync(path.join(dir, 'replaced.wav'), tone(440));
  assert.equal(compileSong(s, { readSample: () => fs.readFileSync(path.join(dir, 'replaced.wav')) }).build, fromGit);
  // This song lives outside the tools' repository, so --since cannot read the samples its HEAD version used: refused.
  write(song, plainSong());
  const r = run(['review', song, '--since', 'HEAD', '--out', path.join(dir, 'out')]);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /--since: the old song has file samples/);
  // --against an old song whose sample files are gone.
  const old = write(path.join(dir, 'old.json'), { ...plainSong(), samples: [{ name: 'gone', file: 'no/such/sample.wav' }, plainSong().samples[1]] });
  const r2 = run(['review', write(path.join(dir, 'n.json'), plainSong()), '--against', old, '--out', path.join(dir, 'out2')]);
  assert.equal(r2.status, 1);
  assert.match(r2.stderr, /--against: the old song names sample files that are not there \(no\/such\/sample\.wav\)/);
});
