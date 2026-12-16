import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { analyzeSong } from '../tools/song-analysis.js';
import { echo, echoChannel } from '../songs/lib.js';
import { validateSong } from '../tools/validate-song.js';
import { mergeSongs } from '../tools/merge.js';
import { jsTokens } from './js-tokens.js';

const root = new URL('../', import.meta.url);
const loop = { name: 'lead', synth: { wave: 'sine' } };
const note = (note, instrument = 0) => ({ note, instrument });
function run(song, tool = 'lint', flags = []) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cozy-composition-'));
  try {
    const input = path.join(dir, 'song.json');
    fs.writeFileSync(input, JSON.stringify(song));
    return spawnSync(process.execPath, [`tools/${tool}.js`, input,
      ...(tool === 'json2it' ? [path.join(dir, 'song.it')] : []), ...flags],
    { cwd: root, encoding: 'utf8' });
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}
const song = (patterns, samples = [loop]) => ({ bpm: 120, ticks: 6, samples,
  patterns, order: patterns.map((_, i) => i) });

test('lint catches a held note clashing after the next order begins', () => {
  const s = song([{ rows: 4, channels: [{ 0: note('C-5') }, {}] },
    { rows: 4, channels: [{}, { 0: note('C#5') }] }]);
  assert.match(run(s).stdout, /clash/);
});

test('a low one-shot lasts longer when transposed down', () => {
  const s = song([{ rows: 16, channels: [{ 0: note('C-3') }, { 8: note('C#3', 1) }] }],
    [{ name: 'bell', synth: { wave: 'pluck', seconds: 1 } }, loop]);
  assert.match(run(s).stdout, /clash/);
});

test('strict lint fails for an unclosed loop', () => {
  assert.equal(run(song([{ rows: 4, channels: [{ 0: note('C-5') }] }]), 'lint', ['--strict']).status, 1);
});

test('compiler rejects malformed sharp notes before serialization', () => {
  const result = run(song([{ rows: 4, channels: [{ 0: note('C#-5') }] }]), 'json2it');
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /note/);
});

test('compiler rejects rows which would silently disappear', () => {
  const result = run(song([{ rows: 4, channels: [{ 4: note('C-5') }] }]), 'json2it');
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /row/);
});

test('arpeggio pitches are checked on sounding ticks and stop on a blank effect row', () => {
  const s = song([{ rows: 3, channels: [
    { 0: { ...note('C-5'), fx: 'J47' }, 2: { note: '^^' } },
    // Row 1's G#6 is a minor ninth over the arp's G-5 (a clash row 0 does not have, so it is
    // not hidden as a repeat) and clear of C-5: it clashes only if the arp runs on wrongly.
    { 0: note('F-5'), 1: note('G#6'), 2: { note: '^^' } },
  ] }]);
  const report = analyzeSong(s);
  const clashes = report.warnings.filter(w => w.code === 'clash');
  assert.ok(clashes.some(w => w.row === 0));
  assert.ok(!clashes.some(w => w.row === 1));
});

test('fades execute only on stamped rows, and zero-volume voices can resume', () => {
  const s = song([{ rows: 6, channels: [{
    0: { ...note('C-5'), vol: 'v20' }, 1: { fx: 'D01' },
    3: { vol: 'v00' }, 4: { vol: 'v10' }, 5: { note: '^^' },
  }] }]);
  const report = analyzeSong(s, { trace: true });
  assert.equal(report.timeline[1].voices[0].volume, 15);
  assert.equal(report.timeline[2].voices[0].volume, 15);
  assert.equal(report.timeline[3].pitched, 0);
  assert.equal(report.timeline[4].pitched, 1);
  assert.equal(report.warnings.length, 0);
});

test('sample memory, speed/tempo stamps and cross-pattern note endings are respected', () => {
  const s = song([{ rows: 2, channels: [{ 0: note('C-5') }] },
    { rows: 2, channels: [{ 0: { note: 'D-5', fx: 'A03' }, 1: { note: '^^', fx: 'T3C' } }] }]);
  const report = analyzeSong(s, { trace: true });
  assert.equal(report.timeline[2].voices[0].semi, 62);
  assert.equal(report.metrics.seconds, 0.438);
  assert.equal(report.warnings.length, 0);
});

test('unsupported playback flow is disclosed instead of claiming a complete simulation', () => {
  const report = analyzeSong(song([{ rows: 4, channels: [{ 0: note('C-5'), 3: { note: '^^', fx: 'SB1' } }] }]));
  assert.match(report.limitations.join('\n'), /Effect S/);
});

// A looped lead: order 0 rests it, order 1 (32 rows, the loop) holds E-5 from its last row.
const seamSong = (loopStart, last = { 31: note('E-5') }) => song([
  { rows: 4, channels: [{ 0: note('C-5'), 3: { note: '^^' } }, {}] },
  { rows: 32, channels: [{ ...loopStart, 31: { ...last[31], fx: 'B01' } }, {}] }]);
const codes = (report) => report.warnings.map((w) => w.code);

test('lint follows a loop back: the seam is checked as the music joins, not as a song end', () => {
  const unlooped = seamSong({ 0: note('G-5'), 8: { note: '^^' } });
  delete unlooped.patterns[1].channels[0][31].fx;
  assert.deepEqual(codes(analyzeSong(unlooped)), ['end']);
  // The loop start answers the held note: no warning.
  assert.deepEqual(analyzeSong(seamSong({ 0: note('G-5'), 8: { note: '^^' } })).warnings, []);
  // Nothing answers it: it rings across the seam until the sustain test fails there.
  const r = analyzeSong(seamSong({}));
  assert.deepEqual(codes(r), ['seam']);
  assert.match(r.warnings[0].message, /ch0: looped sample rings across the seam from O1 r31 unattended/);
  assert.equal(r.warnings[0].order, 1);
  // A note that clashes with a voice carried across the seam warns there, once.
  const clash = seamSong({ 0: { vol: 'v64' } });                 // ch0 is attended, so only the clash is new
  clash.patterns[1].channels[1] = { 0: note('F-5'), 2: { note: '^^' } };
  const c = analyzeSong(clash).warnings;
  assert.deepEqual(c.map((w) => [w.code, w.order, w.row]), [['clash', 1, 0]]);
  assert.match(c[0].message, /across the seam from O1 r31/);
});

test('lint skips what forward B and C skip, enters a C row, and times the whole order list', () => {
  const clashing = (extra = {}) => ({ rows: 4, channels: [{ 0: note('C-5'), ...extra }, { 0: note('C#5') }] });
  const quiet = (cell = {}) => ({ rows: 4, channels: [{ 0: { note: '^^', ...cell } }, { 0: { note: '^^' } }] });
  // B02 on order 0's first row jumps over order 1.
  const b = song([quiet({ fx: 'B02' }), clashing(), quiet()]);
  assert.deepEqual(analyzeSong(b).warnings.map((w) => [w.code, w.order]), [['unreached', 1]]);
  b.patterns[0].channels[0][0] = { note: '^^' };
  assert.deepEqual(codes(analyzeSong(b)), ['clash']);
  // C02 on order 0's row 1 enters order 1 at row 2: its row 0 and order 0's rows 2-3 never play.
  const c = song([{ rows: 4, channels: [{ 1: { fx: 'C02' }, 2: note('C-5') }, { 2: note('C#5') }] }, clashing({ 3: { note: '^^' } }), quiet()]);
  c.patterns[1].channels[1][3] = { note: '^^' };
  assert.deepEqual(codes(analyzeSong(c)), []);
  // The duration stays the order list played once (hosted admission's contract).
  assert.equal(analyzeSong(b).metrics.seconds, analyzeSong(c).metrics.seconds);
  assert.equal(analyzeSong(c).metrics.rows, 12);
  assert.doesNotMatch(analyzeSong(c).limitations.join('\n'), /Effect [BC]/);
});

test('the flow walk ends at a row played before, however the jumps loop', () => {
  const self = song([{ rows: 1, channels: [{ 0: { ...note('C-5'), fx: 'B00' } }] }]);
  assert.deepEqual(analyzeSong(self).warnings, []);
  // Order 0 starts a held note, then orders 1 and 2 jump to each other (on ch1: an effect on
  // ch0 would count as attending the note).
  const pingPong = song([{ rows: 2, channels: [{ 0: note('C-5') }, { 1: { fx: 'B01' } }] },
    { rows: 2, channels: [{}, { 1: { fx: 'B02' } }] }, { rows: 2, channels: [{}, { 1: { fx: 'B01' } }] }]);
  const r = analyzeSong(pingPong, { trace: true });
  assert.deepEqual(r.timeline.filter((t) => !t.seam).map((t) => [t.order, t.row]), [[0, 0], [0, 1], [1, 0], [1, 1], [2, 0], [2, 1]]);
  assert.ok(r.timeline.filter((t) => t.seam).length <= 97, 'the rows after a seam are bounded');
  assert.deepEqual(codes(r), ['seam']);
});

test('SID lint loops at sid.loop, breaks to row 0, and walks sections from the initial state', () => {
  const sid = { name: 'held', sid: { adsr: [0, 9, 10, 4], wave: ['pulse'] } };
  const s = { bpm: 125, ticks: 6, sid: { loop: 1 }, order: [0, 1, 2], samples: [sid], patterns: [
    { rows: 4, channels: [{ 0: note('C-5') }, {}, {}] },
    { rows: 4, channels: [{ 0: note('E-5') }, {}, {}] },
    { rows: 4, channels: [{ 3: note('G-5') }, {}, {}] }] };
  // The order list ends at sid.loop, whose first row answers the held G-5.
  assert.deepEqual(analyzeSong(s).warnings, []);
  s.sid.loop = 0;
  assert.deepEqual(analyzeSong(s).warnings, []);
  // A SID C goes to row 0 of the next order, whatever its parameter (in IT, C02 skips row 1).
  s.patterns[0].channels[0][1] = { fx: 'C02' };
  s.patterns[1].channels[1] = { 1: note('F-5'), 2: { note: '^^' } };   // clashes with E-5
  assert.deepEqual(analyzeSong(s).warnings.map((w) => [w.code, w.order, w.row]), [['clash', 1, 1]]);
  // A section starts from silence: order 0 loops to itself, so its held E-5 never meets the sting.
  const sections = { bpm: 125, ticks: 6, sid: { sections: { sting: 1 } }, order: [0, 1], samples: [sid], patterns: [
    { rows: 4, channels: [{ 0: note('C-5'), 3: { ...note('E-5'), fx: 'B00' } }, {}, {}] },
    { rows: 4, channels: [{ 0: { note: '==' }, 3: { fx: 'B01' } }, { 0: note('D#5'), 2: { note: '==' } }, {}] }] };
  assert.deepEqual(analyzeSong(sections).warnings, []);
  delete sections.sid.sections;
  assert.deepEqual(codes(analyzeSong(sections)), ['unreached']);
});

test('a section start the walk reached also plays from the initial state', () => {
  // Order 0 picks the instrument and order 1, a section, plays a bare note: the walk carries the
  // instrument in, but a game entering at the section has none.
  const s = song([{ rows: 4, channels: [{ 0: note('C-5'), 2: { note: '^^' } }] },
    { rows: 4, channels: [{ 0: { note: 'E-5' }, 2: { note: '^^' } }] }]);
  s.order = [0, 1];
  assert.deepEqual(codes(analyzeSong(s)), []);
  s.adaptive = { layers: [], sections: { intro: [0, 0], verse: [1, 1] } };
  const r = analyzeSong(s, { trace: true });
  assert.deepEqual(r.warnings.map((w) => [w.code, w.order, w.row]), [['sample', 1, 0]]);
  // Without an instrument it never becomes the walk again, so it plays to the song's end; one
  // that picks the instrument on row 1 is the walk again from row 2.
  assert.equal(r.timeline.length, 8 + 4);
  s.patterns[1].channels[0][1] = { instrument: 0 };
  assert.equal(analyzeSong(s, { trace: true }).timeline.length, 8 + 2);
  // A section that picks its own instrument is the walk again after its first row.
  s.patterns[1].channels[0][0] = note('E-5');
  const same = analyzeSong(s, { trace: true });
  assert.deepEqual(same.warnings, []);
  assert.equal(same.timeline.length, 8 + 1);
  // The replay goes past the 97 seam rows while it still differs: a bare note at row 128.
  const long = song([{ rows: 4, channels: [{ 0: note('C-5'), 2: { note: '^^' } }] },
    { rows: 132, channels: [{ 128: { note: 'E-5' }, 129: { note: '^^' } }] }]);
  long.order = [0, 1];
  long.adaptive = { layers: [], sections: { intro: [0, 0], verse: [1, 1] } };
  const far = analyzeSong(long);
  assert.deepEqual(far.warnings.map((w) => [w.code, w.order, w.row]), [['sample', 1, 128]]);
  assert.doesNotMatch(far.limitations.join('\n'), /stopped/);
  // Past the shared budget it stops and says so.
  long.order = [0, 1, 1, 1];
  long.adaptive.sections = { a: [1, 1], b: [2, 2], c: [3, 3] };
  assert.match(analyzeSong(long).limitations.join('\n'), /Section start checks stopped \(simulation incomplete\)/);
});

test('unplayed patterns do not contribute audible warnings', () => {
  const s = song([{ rows: 4, channels: [{ 0: note('C-5') }] },
    { rows: 4, channels: [{ 0: note('D-5'), 3: { note: '^^' } }] }]);
  s.order = [1];
  assert.equal(analyzeSong(s).warnings.length, 0);
});

test('key-off does not silence an ordinary looping sample in sample mode', () => {
  const s = song([{ rows: 6, channels: [{ 0: note('C-5'), 1: { note: '==' }, 4: { note: '^^' } }] }]);
  const report = analyzeSong(s, { trace: true });
  assert.equal(report.timeline[1].pitched, 1);
  assert.equal(report.timeline[3].pitched, 1);
  assert.equal(report.timeline[4].pitched, 0);
  assert.ok(report.warnings.some(w => w.code === 'keyoff' && w.row === 1));
});

test('channel volume memory survives silence and explicit cuts', () => {
  const s = song([{ rows: 6, channels: [{ 0: { instrument: 0, vol: 'v00' },
    1: { note: 'C-5' }, 2: { note: '^^' }, 3: { note: 'D-5' }, 4: { note: '^^' } }] }]);
  const report = analyzeSong(s, { trace: true });
  assert.ok(report.timeline.every(r => r.pitched === 0));
});

test('packed patterns exceeding the IT byte limit are rejected', () => {
  const ch = Object.fromEntries(Array.from({ length: 256 }, (_, row) => [row, { ...note('C-5'), vol: 'v64', fx: 'J00' }]));
  const report = analyzeSong(song([{ rows: 256, channels: Array.from({ length: 64 }, () => ch) }]));
  assert.match(report.errors.join('\n'), /65535-byte/);
});

test('delayed echo retains a cut when its original ending falls past the pattern', () => {
  const events = [[56, 'C-5', 32], [62, '^^']];
  assert.equal(echo(events, { delay: 4 })[63].note, '^^');
  assert.equal(echo(events, { delay: 4, boundary: 'carry' })[63], undefined);
});

test('event-map echo copies envelope and effect rows while scaling only volume', () => {
  const source = { 0: { ...note('C-5'), vol: 'v32', fx: 'J47' },
    1: { vol: 'v16', fx: 'J47' }, 2: { vol: 'p10' }, 3: { note: '^^' } };
  const copy = echoChannel(source, { delay: 4, scale: 0.5, semi: 2, rows: 16 });
  assert.deepEqual(copy, { 4: { ...note('D-5'), vol: 'v16', fx: 'J47' },
    5: { vol: 'v8', fx: 'J47' }, 6: { vol: 'p10' }, 7: { note: '^^' } });
  assert.equal(source[0].note, 'C-5');
});

test('echo scales onsets without a vNN too, from the sample volume', () => {
  // A note (or a bare instrument, which resets the volume) without vNN plays at the sample's
  // default volume, so its echo needs one stamped, or it rings as loud as the original.
  const source = { 0: note('C-5'), 2: { instrument: 0 }, 4: { ...note('E-5'), vol: 'p10' }, 6: { note: '==' }, 8: { fx: 'D04' } };
  assert.deepEqual(echoChannel(source, { delay: 1, scale: 0.5, rows: 16, boundary: 'carry' }),
    { 1: { ...note('C-5'), vol: 'v32' }, 3: { instrument: 0, vol: 'v32' }, 5: { ...note('E-5'), vol: 'p10' }, 7: { note: '==' }, 9: { fx: 'D04' } });
  assert.deepEqual(echoChannel({ 0: note('C-5') }, { delay: 1, scale: 0.5, volume: 40, rows: 4, boundary: 'carry' }), { 1: { ...note('C-5'), vol: 'v20' } });
  assert.deepEqual(echoChannel({ 0: note('C-5') }, { delay: 1, scale: 1, rows: 4, boundary: 'carry' }), { 1: note('C-5') }, 'scale 1 copies as is');
  assert.deepEqual(echo([[0, 'C-5']], { delay: 1, scale: 0.25, volume: 48, rows: 4, boundary: 'carry' }), { 1: { ...note('C-5'), vol: 'v12' } });
  assert.throws(() => echoChannel({}, { volume: 65 }), /volume must be an integer 0\.\.64/);
  // A bare note keeps the channel's volume: after a scaled vNN it needs no stamp (levels:
  // tests/echo-levels.test.js); after an instrument reset under pan it is at the sample's.
  assert.deepEqual(echoChannel({ 0: { ...note('C-5'), vol: 'v16' }, 4: { note: 'C-5' } }, { delay: 1, scale: 0.5, rows: 8, boundary: 'carry' }),
    { 1: { ...note('C-5'), vol: 'v8' }, 5: { note: 'C-5' } });
  assert.deepEqual(echoChannel({ 0: { ...note('C-5'), vol: 'p10' }, 4: { note: 'C-5' } }, { delay: 1, scale: 0.5, rows: 8, boundary: 'carry' }),
    { 1: { ...note('C-5'), vol: 'p10' }, 5: { note: 'C-5', vol: 'v32' } });
});

test('special IT volume slides apply on tick zero', () => {
  for (const [fx, volume] of [['D0F', 17], ['DF0', 47], ['DFF', 47]]) {
    const s = song([{ rows: 1, channels: [{ 0: { ...note('C-5'), vol: 'v32', fx } }] }]);
    s.ticks = 1;
    assert.equal(analyzeSong(s, { trace: true }).timeline[0].voices[0].volume, volume);
  }
});

// songs/ (and any subfolders listed here), as paths relative to songs/
const SONG_DIRS = [''];
const songFiles = (pattern) => SONG_DIRS.flatMap(sub =>
  fs.readdirSync(new URL(`../songs/${sub}`, import.meta.url)).filter(f => pattern.test(f)).sort().map(f => sub + f));

test('all checked-in song sources satisfy the binary format contract', () => {
  const dir = new URL('../songs/', import.meta.url);
  for (const file of songFiles(/\.json$/)) {
    const song = JSON.parse(fs.readFileSync(new URL(file, dir)));
    assert.deepEqual(validateSong(song, { sid: song.sid !== undefined }), [], file);
  }
});

test('generators reproduce checked-in JSON without the optional sample library', () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'cozy-generators-'));
  // from a directory whose name needs URL-encoding: a generator that reads or writes a sibling
  // through a URL's pathname (not fileURLToPath) fails here
  const dir = path.join(base, 'a b%20ç#');
  const sourceDir = new URL('../songs/', import.meta.url);
  try {
    for (const sub of SONG_DIRS) fs.mkdirSync(path.join(dir, 'songs', sub), { recursive: true });
    fs.mkdirSync(path.join(dir, 'tools', 'hosted'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'package.json'), '{"type":"module"}');
    for (const file of songFiles(/\.(js|json)$/))
      fs.copyFileSync(new URL(file, sourceDir), path.join(dir, 'songs', file));
    for (const file of ['merge.js', 'validate-song.js', 'validate-sid.js', 'synth.js', 'synth-presets.js', 'sound-library.js'])
      fs.copyFileSync(new URL(`../tools/${file}`, import.meta.url), path.join(dir, 'tools', file));
    fs.copyFileSync(new URL('../tools/hosted/adaptive.js', import.meta.url), path.join(dir, 'tools', 'hosted', 'adaptive.js'));
    for (const file of songFiles(/\.gen\.js$/)) {
      const result = spawnSync(process.execPath, [path.join(dir, 'songs', file)], { cwd: dir, encoding: 'utf8' });
      assert.equal(result.status, 0, `${file}: ${result.stderr}`);
      const output = file.replace(/\.gen\.js$/, '.json');
      const gotText = fs.readFileSync(path.join(dir, 'songs', output), 'utf8');
      const wantText = fs.readFileSync(new URL(output, sourceDir), 'utf8');
      // never deepEqual whole songs: on a mismatch its diff of two megabyte
      // objects grew past 30 GB
      if (gotText !== wantText) {
        const got = JSON.parse(gotText), want = JSON.parse(wantText);
        assert.fail(JSON.stringify(got) === JSON.stringify(want) ? `${file} generated the same song with different bytes`
          : `${file} generated JSON is stale: first difference at ${firstDifference(got, want)}`);
      }
    }
  } finally { fs.rmSync(base, { recursive: true, force: true }); }
});

test('scripts turn their own file URLs into paths with fileURLToPath, never a URL pathname', () => {
  // A pathname keeps the URL's escapes ("a%20b"), so a checkout whose path needs URL-encoding
  // breaks the script (generators and tests have done this before).
  // By tokens (tests/js-tokens.js), so comments, strings and regular expressions never count and
  // spacing and line breaks do not matter: a `new URL(` call whose last argument is import.meta.url
  // (in parentheses or not, a trailing comma allowed) and whose first is not an absolute URL, then
  // `.pathname`, `?.pathname` or `["pathname"]`, the call in parentheses or not. Known limit: the
  // URL kept in a variable first (`const u = new URL(...); u.pathname`) is not followed, and a regular
  // expression right after `)` or `}` is read as code (jsTokens' own limit).
  const count = (source) => {
    const toks = jsTokens(source), is = (k, t, v) => toks[k]?.t === t && toks[k].v === v;
    let n = 0;
    for (let k = 0; k < toks.length; k++) {
      if (!is(k, 'id', 'new') || !is(k + 1, 'id', 'URL') || !is(k + 2, 'p', '(')) continue;
      let j = k + 3;
      for (let depth = 0; j < toks.length && !(depth === 0 && is(j, 'p', ')')); j++) depth += is(j, 'p', '(') ? 1 : is(j, 'p', ')') ? -1 : 0;
      let last = is(j - 1, 'p', ',') ? j - 2 : j - 1; // a trailing comma
      while (last > k + 3 && is(last, 'p', ')')) last--; // (import.meta.url)
      const first = toks[k + 3];
      const absolute = (first?.t === 'str' || first?.t === 'tpl') && /^[a-z][a-z0-9+.-]*:/i.test(first.v ?? '');
      let after = j + 1;
      while (is(after, 'p', ')')) after++; // (new URL(...))
      if (is(after, 'p', '?')) after++;
      const pathname = (is(after, 'p', '.') && is(after + 1, 'id', 'pathname')) || (is(after, 'p', '[') && is(after + 1, 'str', 'pathname') && is(after + 2, 'p', ']'));
      if (!absolute && pathname && is(last - 4, 'id', 'import') && is(last - 3, 'p', '.') && is(last - 2, 'id', 'meta') && is(last - 1, 'p', '.') && is(last, 'id', 'url')) n++;
    }
    return n;
  };
  const files = spawnSync('git', ['ls-files', '-z', '--', '*.js', '*.mjs'], { cwd: root, encoding: 'utf8' }).stdout.split('\0').filter(Boolean);
  assert.ok(files.length > 50, `only ${files.length} scripts`);
  const found = files.filter((f) => count(fs.readFileSync(new URL(f, root), 'utf8')) > 0);
  assert.deepEqual(found, []);
  for (const use of ["new URL('.', import.meta.url).pathname", 'new URL(import.meta.url).pathname', 'new URL(".", import.meta.url ).pathname',
    'new URL(\n  "../x.json",\n  import.meta.url,\n)\n  .pathname', 'new URL(`${a}/`, import.meta.url).pathname', '(new URL(".", import.meta.url)).pathname',
    'new URL(".", (import.meta.url)).pathname', 'new URL(".", import.meta.url)["pathname"]', 'new URL(".", import.meta.url)?.pathname'])
    assert.equal(count(`const dir = ${use};`), 1, use);
  // comments, strings and regular expressions name the pattern without using it
  assert.equal(count('// never new URL(import.meta.url).pathname\nconst s = "new URL(\'.\', import.meta.url).pathname";'), 0);
  assert.equal(count('const used = /new URL\\(import.meta.url\\).pathname/.test(text);'), 0);
  // fileURLToPath, a URL's pathname of anything else, an absolute URL and a property named pathname are fine
  assert.equal(count('fileURLToPath(new URL(".", import.meta.url)); new URL(req.url, "http://x").pathname; out.pathname'), 0);
  assert.equal(count('new URL("https://example.com/x", import.meta.url).pathname'), 0);
});

// The path of the first value two JSON trees disagree on, and both values, kept short.
function firstDifference(a, b, at = '$') {
  if (a && b && typeof a === 'object' && typeof b === 'object' && Array.isArray(a) === Array.isArray(b)) {
    for (const k of new Set([...Object.keys(a), ...Object.keys(b)])) {
      if (JSON.stringify(a[k]) !== JSON.stringify(b[k])) return firstDifference(a[k], b[k], `${at}.${k}`);
    }
  }
  const show = (v) => { const s = JSON.stringify(v) ?? 'undefined'; return s.length > 80 ? `${s.slice(0, 80)}...` : s; };
  return `${at}: ${show(a)} (generated) vs ${show(b)} (checked in)`;
}

test('a stale generated song is reported by its first difference, cheaply', () => {
  const big = { samples: [{ channels: [Array.from({ length: 200000 }, (_, i) => i % 7)] }], order: [0, 1] };
  const other = structuredClone(big);
  other.samples[0].channels[0][123456] = 9;
  assert.equal(firstDifference(other, big), '$.samples.0.channels.0.123456: 9 (generated) vs 4 (checked in)');
  assert.equal(firstDifference({ a: [1] }, { a: [1, 2] }), '$.a.1: undefined (generated) vs 2 (checked in)');
});

function compileSample(t, sample) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cozy-sample-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const input = path.join(dir, 'song.json'), output = path.join(dir, 'song.it');
  fs.writeFileSync(input, JSON.stringify({ samples: [sample], patterns: [{ rows: 1, channels: [{}] }], order: [0] }));
  const r = spawnSync(process.execPath, ['tools/json2it.js', input, output], { cwd: root, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  const b = fs.readFileSync(output);
  const ptr = b.readUInt32LE(0xc0 + b.readUInt16LE(0x20) + b.readUInt16LE(0x22) * 4);
  return { flags: b[ptr + 0x12], loop: [b.readUInt32LE(ptr + 0x34), b.readUInt32LE(ptr + 0x38)], c5speed: b.readUInt32LE(ptr + 0x3c) };
}

test('json2it applies detune to raw PCM samples and keeps synth loops', (t) => {
  const raw = compileSample(t, { channels: [[0, 0.5, 0, -0.5]], samplerate: 8000, detune: 1200 });
  assert.equal(raw.c5speed, 16000);
  const synth = compileSample(t, { synth: { wave: 'noise', seconds: 0.1 }, loop: { start: 0, end: 1000 } });
  assert.equal(synth.flags & 0x10, 0x10, 'loop flag');
  assert.deepEqual(synth.loop, [0, 1000]);
});

test('json2it refuses to overwrite its input', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cozy-self-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const input = path.join(dir, 'song');
  const source = JSON.stringify({ samples: [loop], patterns: [{ rows: 1, channels: [{}] }], order: [0] });
  fs.writeFileSync(input, source);
  const r = spawnSync(process.execPath, ['tools/json2it.js', input, input], { cwd: root, encoding: 'utf8' });
  assert.equal(r.status, 1);
  assert.equal(fs.readFileSync(input, 'utf8'), source);
});

test('writeSong only accepts *.gen.js generators', async () => {
  const { writeSong } = await import('../songs/lib.js');
  assert.throws(() => writeSong('file:///tmp/mysong.js', { patterns: [], order: [] }), /gen\.js/);
});

test('echo boundary cuts never replace an echoed event on the final row', () => {
  const onset = echoChannel({ 60: { note: 'E-5', vol: 'v40', fx: 'J37' } }, { delay: 3, rows: 64 });
  assert.deepEqual(onset[63], { note: 'E-5', vol: 'v20', fx: 'J37' });
  const volumeOnly = echoChannel({ 0: note('C-5'), 60: { vol: 'v40' } }, { delay: 3, rows: 64 });
  assert.deepEqual(volumeOnly[63], { vol: 'v20', note: '^^' });
});

test('validator rejects non-string text fields and unusable channel names', () => {
  const base = { samples: [loop], patterns: [{ rows: 1, channels: [{}] }], order: [0] };
  const errors = (extra) => validateSong({ ...base, ...extra }).join('\n');
  assert.match(errors({ title: 2024 }), /title: expected a string/);
  assert.match(errors({ message: ['x'] }), /message: expected a string/);
  assert.match(errors({ message: 'x'.repeat(8001) }), /8000/);
  assert.match(errors({ channelnames: {} }), /channelnames/);
  assert.match(errors({ channelnames: { lead: 'x' } }), /channelnames/);
  assert.equal(errors({ channelnames: ['kick', 'bass'] }), '');
});

test('the unattended-loop warning keeps musical time at fast speeds, never stricter at slow ones', () => {
  // one pad note, attended only on its first row, held 30 rows
  const song = (ticks) => ({ bpm: 120, ticks, samples: [{ name: 'pad', synth: { wave: 'triangle' } }],
    patterns: [{ rows: 32, channels: [{ 0: { note: 'C-5', instrument: 0, vol: 'v30' }, 30: { note: '^^' } }] }], order: [0] });
  const sustains = (ticks) => analyzeSong(song(ticks)).warnings.filter((w) => w.code === 'sustain').length;
  assert.equal(sustains(6), 1); // 30 rows: more than a bar at speed 6
  assert.equal(sustains(12), 1); // still more than 16 rows
  assert.equal(sustains(3), 0); // 30 rows at speed 3 is under a bar (32 rows)
  assert.equal(sustains(4), 1); // 30 rows at speed 4 is more than a bar (24 rows)
  // a delayed control counts from the tick it acts on (review round 4)
  const delayed = { bpm: 120, ticks: 6, samples: [{ name: 'pad', synth: { wave: 'triangle' } }],
    patterns: [{ rows: 96, channels: [{ 0: { note: 'C-5', instrument: 0, vol: 'v30', fx: 'SD5' }, 94: { note: '^^' } }, { 1: { fx: 'A01' } }] }], order: [0] };
  assert.equal(analyzeSong(delayed).warnings.filter((w) => w.code === 'sustain').length, 0);
});

test('lint --strict can accept named effects that a render checked', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cozy-lint-allow-'));
  try {
    const file = path.join(dir, 'vib.json');
    fs.writeFileSync(file, JSON.stringify({ bpm: 120, ticks: 6, samples: [{ name: 'lead', synth: { wave: 'sine' } }],
      patterns: [{ rows: 8, channels: [{ 0: { note: 'C-5', instrument: 0, vol: 'v30' }, 2: { fx: 'H42' }, 3: { fx: 'H00' }, 4: { note: '^^' } }] }], order: [0] }));
    const lint = (...args) => spawnSync(process.execPath, [fileURLToPath(new URL('../tools/lint.js', import.meta.url)), file, '--strict', ...args], { encoding: 'utf8' });
    assert.equal(lint().status, 1);
    const ok = lint('--allow-partial', 'H');
    assert.equal(ok.status, 0, ok.stdout + ok.stderr);
    assert.match(ok.stdout, /allowed: checked by render/);
    assert.equal(lint('--allow-partial', 'G').status, 1);
    assert.equal(lint('--allow-partial', 'h').status, 2);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('lint reads SID songs: held notes clash, fixed-pitch drums and transposition count', () => {
  const sid = (adsr, wave, extra = {}) => ({ name: 'i', sid: { adsr, wave, ...extra } });
  const s = { bpm: 125, ticks: 6, sid: {}, order: [0], samples: [
    sid([0, 9, 10, 4], ['pulse']),                                  // held lead
    sid([0, 6, 0, 0], [['noise', 'C-7'], ['pulse', 'E-4']]),        // drum: the row note is not its pitch
    sid([0, 9, 10, 4], ['saw'], { transpose: 12 }),                 // sounds an octave up
  ], patterns: [{ rows: 8, channels: [
    { 0: note('C-5', 0), 7: { note: '==' } },
    { 2: note('C#5', 1) },
    { 4: note('C#4', 2) },
  ] }] };
  const report = analyzeSong(s);
  assert.deepEqual(report.errors, []);
  const clashes = report.warnings.filter(w => w.code === 'clash');
  // C-5 against C#4 + 12, not the drum; the held C#5 rings on into the loop's C-5.
  assert.deepEqual(clashes.map(w => w.row), [4, 0]);
  assert.match(clashes[1].message, /across the seam from O0 r7/);
});

test('render, json2it (with its manifest) and json2sid refuse to overwrite their input', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cozy-collide-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const tool = (name, args) => spawnSync(process.execPath, [`tools/${name}.js`, ...args], { cwd: root, encoding: 'utf8' });
  // A manifest named like the source: compiling collision.cozy.json to collision.it would write collision.cozy.json.
  const src = path.join(dir, 'collision.cozy.json');
  const text = JSON.stringify({ samples: [loop], patterns: [{ rows: 1, channels: [{}] }], order: [0],
    adaptive: { layers: [], sections: { a: [0, 0] }, loop: 'a' } });
  fs.writeFileSync(src, text);
  assert.equal(tool('json2it', [src, path.join(dir, 'collision.it')]).status, 1);
  assert.equal(fs.readFileSync(src, 'utf8'), text);
  const it = path.join(dir, 'song.it');
  fs.writeFileSync(path.join(dir, 'song.json'), JSON.stringify({ samples: [loop], patterns: [{ rows: 1, channels: [{}] }], order: [0] }));
  assert.equal(tool('json2it', [path.join(dir, 'song.json'), it]).status, 0);
  const before = fs.readFileSync(it);
  assert.equal(tool('render', [it, it, '--rate', '8000']).status, 1);
  assert.deepEqual(fs.readFileSync(it), before);
  const sidSong = path.join(dir, 'sid.json');
  const sidText = JSON.stringify({ bpm: 125, ticks: 6, sid: {}, order: [0], samples: [{ name: 'p', sid: { adsr: [0, 0, 15, 0], wave: ['pulse'], pulse: { width: 2048 } } }],
    patterns: [{ rows: 1, channels: [{ 0: { note: 'C-5', instrument: 0 } }] }] });
  fs.writeFileSync(sidSong, sidText);
  assert.equal(tool('json2sid', [sidSong, path.join(dir, 'x.sid'), '--prg', sidSong]).status, 1);
  assert.equal(fs.readFileSync(sidSong, 'utf8'), sidText);
});

test('merging keeps a quieter song at its level through its own global-volume commands', () => {
  const src = (mixvol, fx) => ({ bpm: 125, ticks: 6, mixvol, samples: [loop], order: [0],
    patterns: [{ rows: 4, channels: [{ 0: note('C-5'), 1: { fx: fx[0] }, 2: { fx: fx[1] }, 3: { fx: fx[2] } }] }] });
  const merged = mergeSongs(src(48, ['V40', 'W02', 'WF1']), src(96, ['V40', 'W20', 'W00']));
  const a = merged.patterns[0].channels[0], b = merged.patterns[1].channels[1];
  assert.deepEqual([a[1].fx, a[2].fx, a[3].fx], ['V20', 'W01', 'WF1']);  // A is compensated by 48/96
  assert.deepEqual([b[1].fx, b[2].fx, b[3].fx], ['V40', 'W20', 'W00']);  // B is the louder: as written
});

test('lint times SID rows in frames, honours a sustain set by the volume column, and reads names by word', () => {
  const sid = (adsr) => ({ name: 'i', sid: { adsr, wave: ['pulse'] } });
  const s = { bpm: 125, ticks: 6, sid: { speed: 2 }, order: [0], samples: [sid([0, 2, 0, 0]), sid([0, 9, 10, 4])],
    patterns: [{ rows: 4, channels: [{ 0: { note: 'C-5', instrument: 0, vol: 'v64' } }, { 3: note('C#5', 1) }] }] };
  const r = analyzeSong(s);
  assert.equal(r.metrics.seconds, +(8 / (985248 / 19656)).toFixed(3));                 // 4 rows of 2 frames
  assert.ok(r.warnings.some(w => w.code === 'clash' && w.row === 3), 'v64 holds the sustain-0 note');
  for (const name of ['Phat Lead', 'Custom sine']) {
    const t = song([{ rows: 2, channels: [{ 0: note('C-5') }, { 0: note('C#5', 1) }] }], [{ ...loop, name }, { ...loop, name }]);
    assert.equal(analyzeSong(t).metrics.maxPitchedVoices, 2, name);
  }
});

test('validation rejects synth settings the synthesizer would reject', () => {
  for (const synth of [{ wave: 'noise', seed: -1 }, { wave: 'sine', cycle: 2.5 }, { wave: 'square', pulse: '0.5' }]) {
    const s = song([{ rows: 1, channels: [{ 0: note('C-5') }] }], [{ name: 'x', synth }]);
    assert.notDeepEqual(validateSong(s), [], JSON.stringify(synth));
    assert.equal(run(s, 'lint', ['--strict']).status, 2, JSON.stringify(synth));
  }
});

test('analyze counts an instrument chosen on a row before its bare note', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cozy-analyze-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const src = path.join(dir, 'song.json'), it = path.join(dir, 'song.it'), out = path.join(dir, 'a.json');
  fs.writeFileSync(src, JSON.stringify(song([{ rows: 4, channels: [{ 0: { instrument: 0 }, 1: { note: 'C-5' } }] }])));
  assert.equal(spawnSync(process.execPath, ['tools/json2it.js', src, it], { cwd: root }).status, 0);
  const r = spawnSync(process.execPath, ['tools/analyze.js', it, '--json', out], { cwd: root, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  const a = JSON.parse(fs.readFileSync(out, 'utf8'));
  assert.deepEqual(a.stats.channels[0].instruments, [1]);
});

test('lint follows SID wavetable chords frame by frame', () => {
  const sid = (wave, extra = {}) => ({ name: 'i', sid: { adsr: [0, 0, 15, 0], wave, ...extra } });
  const chord = sid([['pulse', 0], ['pulse', 4], ['pulse', 7]], { loop: 0 }); // C E G on C-5
  const against = (lead) => analyzeSong({ bpm: 125, ticks: 6, sid: {}, order: [0], samples: [chord, sid(['pulse'])],
    patterns: [{ rows: 4, channels: [{ 0: note('C-5', 0), 3: { note: '==' } }, { 0: note(lead, 1), 3: { note: '==' } }] }] })
    .warnings.filter(w => w.code === 'clash').map(w => w.message);
  assert.match(against('F-5').join('\n'), /1 semitones/);   // the chord's E against F
  assert.deepEqual(against('G-5'), []);                       // a chord tone
});

test('seam checks share one budget: the order list\'s rows and one seam more', () => {
  // 32 sections (the most a manifest may have) of two rows: a held note, then a row that loops on
  // itself (B to its order and C01 to its row 1, on other channels than the note's), so each seam
  // would replay 17 rows.
  const n = 32, hex = (i) => i.toString(16).padStart(2, '0').toUpperCase();
  const s = song(Array.from({ length: n }, (_, i) => ({ rows: 2,
    channels: [{ 0: note('C-5') }, { 1: { fx: `B${hex(i)}` } }, { 1: { fx: 'C01' } }] })));
  s.adaptive = { layers: [], sections: Object.fromEntries(s.order.map((o) => [`s${o}`, [o, o]])) };
  const r = analyzeSong(s, { trace: true });
  const replayed = r.timeline.filter((t) => t.seam).length;
  assert.ok(replayed <= 2 * n + 97 && replayed > 2 * n, `${replayed} seam rows`);
  assert.match(r.limitations.join('\n'), /Seam checks stopped/);
  assert.ok(r.warnings.filter((w) => w.code === 'seam').length >= 5);
});
