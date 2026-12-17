// tools/json2midi.js on untrusted songs: a walk that would build more than its budget (seconds,
// channel ticks, events, bytes) is refused before the memory goes, and a sample tuning no MIDI key
// can carry neither hangs the export nor goes unreported. Every reproduction runs in a child
// process with a small heap and a timeout, so a regression fails the test instead of the machine.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { songToMidi } from '../tools/json2midi.js';
import { analyzeSongCore } from '../tools/analysis-core.js';
import { POLICY } from '../tools/hosted/policy.js';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const MIDI = pathToFileURL(path.join(ROOT, 'tools', 'json2midi.js')).href;
const CLI = path.join(ROOT, 'tools', 'hosted-build-cli.js');
const HEAP = '--max-old-space-size=256';

/**
 * songToMidi(song, opts) in a child with a 256 MB heap: { status, signal, ms, result } where
 * result is { ok: true, report } or { ok: false, error }, or null when the child died or timed out.
 */
function midiInChild(song, opts = {}, timeout = 20000) {
  const code = `import { songToMidi } from ${JSON.stringify(MIDI)};
let input = ''; process.stdin.setEncoding('utf8');
for await (const part of process.stdin) input += part;
const { song, opts } = JSON.parse(input);
let out;
try { const { report } = songToMidi(song, opts); out = { ok: true, report }; }
catch (e) { out = { ok: false, error: e.message }; }
process.stdout.write(JSON.stringify(out));`;
  const t0 = Date.now();
  const r = spawnSync(process.execPath, [HEAP, '--input-type=module', '-e', code],
    { input: JSON.stringify({ song, opts }), encoding: 'utf8', timeout, maxBuffer: 64 << 20 });
  let result = null;
  try { result = JSON.parse(r.stdout); } catch { /* died or timed out */ }
  return { status: r.status, signal: r.signal, ms: Date.now() - t0, result, stderr: r.stderr };
}

// Order 0: one row that loops on itself (B00), so playback, the render and admission see a few
// seconds. Order 1, which only the export walks: nested pattern loops (SB0 / SBF on each of 28
// channels), speed 255, a 16-fold row delay and a retrigger every tick on every looping channel.
function loopBomb() {
  const rows = 30, loops = 28;
  const channels = [];
  for (let c = 0; c < loops; c++) {
    const ch = { 0: { note: 'C-5', instrument: 0, fx: 'SB0' }, [c + 1]: { fx: 'SBF' } };
    for (let r = 1; r < rows; r++) if (r !== c + 1) ch[r] = { fx: 'Q01' };
    channels.push(ch);
  }
  channels.push({ 0: { fx: 'AFF' } });
  const delay = {};
  for (let r = 0; r < rows; r++) delay[r] = { fx: 'SEF' };
  channels.push(delay);
  return {
    title: 'loop bomb', bpm: 125, ticks: 6,
    samples: [{ name: 'lead', synth: { wave: 'square', volume: 40 } }],
    patterns: [{ rows: 1, channels: [{ 0: { note: 'C-5', instrument: 0, fx: 'B00' } }] }, { rows, channels }],
    order: [0, 1],
  };
}

const SID_DETUNE = { sid: { speed: 5 }, samples: [{ name: 'lead', sid: { adsr: [0, 9, 9, 4], wave: ['pulse'] }, detune: 1e30 }],
  patterns: [{ rows: 8, channels: [{ 0: { note: 'C-5', instrument: 0 } }] }], order: [0] };

const small = () => ({
  title: 'small', bpm: 125, ticks: 6, samples: [{ name: 'lead', synth: { wave: 'square' } }],
  patterns: [{ rows: 16, channels: [{ 0: { note: 'C-5', instrument: 0 }, 4: { note: 'E-5' }, 8: { note: 'G-5' }, 12: { note: '^^' } }] }],
  order: [0, 0],
});

test('a song whose export walk explodes behind a jump back is refused fast, in bounded memory', () => {
  const r = midiInChild(loopBomb());
  assert.ok(r.result, `the child finished (status ${r.status}, signal ${r.signal}, ${r.ms} ms): ${r.stderr.slice(-400)}`);
  assert.equal(r.result.ok, false);
  assert.match(r.result.error, /MIDI export/);
  assert.ok(r.ms < 15000, `refused in ${r.ms} ms`);
});

test('the hosted CLI reports the refusal under exports.mid and still builds', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cozy-midi-bounds-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'bomb.json'), out = path.join(dir, 'out');
  fs.writeFileSync(file, JSON.stringify(loopBomb()));
  const r = spawnSync(process.execPath, [HEAP, CLI, file, '--out', out, '--emit', 'mid'], { encoding: 'utf8', timeout: 90000 });
  assert.equal(r.signal, null, `not killed: ${r.stderr.slice(-400)}`);
  assert.equal(r.status, 0, r.stderr);
  const report = JSON.parse(fs.readFileSync(path.join(out, 'report.json'), 'utf8'));
  assert.equal(report.ok, true);
  assert.equal(report.exports.mid.ok, false);
  assert.match(report.exports.mid.reasons.join('\n'), /MIDI export/);
  assert.ok(!fs.existsSync(path.join(out, 'song.mid')));
});

test('the hosted CLI holds the walk to the policy\'s music length', (t) => {
  // Behind the jump back: 64 rows at speed 31, looped 16 times: about 635 s walked, which admission never counts.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cozy-midi-bounds-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const song = {
    title: 'long loop', bpm: 125, ticks: 6, samples: [{ name: 'lead', synth: { wave: 'square' } }],
    patterns: [{ rows: 1, channels: [{ 0: { note: 'C-5', instrument: 0, fx: 'B00' } }] },
      { rows: 64, channels: [{ 0: { note: 'E-5', instrument: 0, fx: 'SB0' }, 63: { fx: 'SBF' } }, { 0: { fx: 'A1F' } }] }],
    order: [0, 1],
  };
  assert.ok(songToMidi(song).report.seconds > 600, 'the default budget walks it');
  const file = path.join(dir, 'long.json'), out = path.join(dir, 'out');
  fs.writeFileSync(file, JSON.stringify(song));
  const r = spawnSync(process.execPath, [HEAP, CLI, file, '--out', out, '--emit', 'mid'], { encoding: 'utf8', timeout: 90000 });
  assert.equal(r.status, 0, r.stderr);
  const report = JSON.parse(fs.readFileSync(path.join(out, 'report.json'), 'utf8'));
  assert.equal(report.exports.mid.ok, false);
  assert.match(report.exports.mid.reasons.join('\n'), /MIDI export walks more than 360 seconds/);
});

test('a SID instrument\'s detune is ignored and reported, however large', () => {
  const r = midiInChild(SID_DETUNE, {}, 4000);
  assert.ok(r.result, `the child finished (status ${r.status}, signal ${r.signal}, ${r.ms} ms)`);
  assert.equal(r.result.ok, true, r.result.error);
  const { report } = r.result;
  assert.deepEqual(report.tracks.map((t) => [t.notes, t.transpose]), [[1, 0]]);
  assert.ok(report.dropped.some((d) => d.code === 'sid-tuning'), JSON.stringify(report.dropped));
});

test('an IT sample tuned past MIDI\'s whole range is refused, not folded forever', () => {
  for (const detune of [1e30, -1e30, 13000]) {
    const song = small();
    song.samples[0].detune = detune;
    const r = midiInChild(song, {}, 4000);
    assert.ok(r.result, `detune ${detune}: the child finished (status ${r.status}, signal ${r.signal})`);
    assert.equal(r.result.ok, false, `detune ${detune}`);
    assert.match(r.result.error, /samples\[0\].*tuning/);
  }
});

test('tuning within range still folds out-of-range notes by octaves', () => {
  const song = small();
  song.samples[0].detune = 6000; // +60 semitones: G-5 lands on 127, C-5 and E-5 inside, nothing past
  song.patterns[0].channels[0][8] = { note: 'B-9' };
  const { report } = songToMidi(song);
  assert.equal(report.tracks[0].transpose, 60);
  assert.ok(report.approximated.some((d) => d.code === 'range'));
});

test('the budgets are options: seconds, channel ticks, events and bytes', () => {
  assert.doesNotThrow(() => songToMidi(small()));
  assert.throws(() => songToMidi(small(), { maxSeconds: 2 }), /MIDI export.*2 seconds/);
  assert.throws(() => songToMidi(small(), { maxWork: 100 }), /MIDI export.*100 channel ticks/);
  assert.throws(() => songToMidi(small(), { maxEvents: 5 }), /MIDI export.*5 events/);
  assert.throws(() => songToMidi(small(), { maxBytes: 64 }), /MIDI export.*64 bytes/);
  const { report } = songToMidi(small(), { maxSeconds: 60, maxWork: 1000, maxEvents: 100, maxBytes: 4096 });
  assert.ok(report.bytes <= 4096);
  for (const bad of [0, -1, NaN, '10'])
    assert.throws(() => songToMidi(small(), { maxEvents: bad }), /maxEvents/);
});

test('a song exactly at the seconds budget is not refused for rounding', () => {
  // 2,352 rows at 98 BPM, speed 6: 360 s exactly, which admission accepts; summed row by row the float lands just above.
  const song = { title: 'edge', bpm: 98, ticks: 6, samples: [{ name: 'lead', synth: { wave: 'square' } }],
    patterns: [{ rows: 48, channels: [{ 0: { note: 'C-5', instrument: 0 }, 24: { note: 'G-5' } }] }], order: Array(49).fill(0) };
  const admitted = analyzeSongCore(song, { maxSeconds: POLICY.maxAudioSeconds });
  assert.deepEqual(admitted.errors, []);
  assert.equal(admitted.metrics.seconds, POLICY.maxAudioSeconds);
  const { report } = songToMidi(song, { maxSeconds: POLICY.maxAudioSeconds });
  assert.equal(report.seconds, POLICY.maxAudioSeconds);
  // One row more is past it.
  song.order.push(0);
  assert.throws(() => songToMidi(song, { maxSeconds: POLICY.maxAudioSeconds }), /MIDI export walks more than 360 seconds/);
});

test('a song exactly at the channel-tick budget is not refused', () => {
  const song = small(), work = 2 * 16 * 6 * 1; // two orders of 16 rows at speed 6 on one channel
  assert.doesNotThrow(() => songToMidi(song, { maxWork: work }));
  assert.throws(() => songToMidi(song, { maxWork: work - 1 }), /channel ticks/);
});
