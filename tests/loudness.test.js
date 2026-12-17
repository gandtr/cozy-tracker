// tools/loudness.js against ITU-R BS.1770-5 and the EBU's minimum-requirements tests (Tech 3341
// Table 1 for loudness and true peak, Tech 3342 Table 1 for loudness range). The EBU's WAV files
// are not in the repository: each signal is synthesized here from its description in the table.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import itwriter from '../vendor/itwriter/index.js';
import { resolveSample } from '../tools/resolve-sample.js';
import { renderModule } from '../tools/render-core.js';
import {
  measureLoudness, LoudnessMeter, kWeighting, STAGE1_48K, STAGE2_48K, TRUE_PEAK_PHASES,
  gatedLoudness, loudnessRange, compareCues, median,
} from '../tools/loudness.js';

const ROOT = fileURLToPath(new URL('../', import.meta.url));
const LOUDNESS_CLI = path.join(ROOT, 'tools', 'loudness.js');
const RENDER_CLI = path.join(ROOT, 'tools', 'render.js');

// Stereo (or mono) 1 kHz sine segments: [[seconds, dBFS peak per channel, or null for silence], ...],
// one continuous phase across segments, the same signal in phase on both channels.
function tones(segments, { rate = 48000, channels = 2, freq = 1000 } = {}) {
  const n = segments.reduce((s, [sec]) => s + Math.round(sec * rate), 0);
  const x = new Float32Array(n);
  let i = 0;
  for (const [sec, dbfs] of segments) {
    const amp = dbfs === null ? 0 : 10 ** (dbfs / 20);
    for (const end = i + Math.round(sec * rate); i < end; i++) x[i] = amp * Math.sin((2 * Math.PI * freq * i) / rate);
  }
  return Array.from({ length: channels }, () => x);
}

const near = (actual, expected, tolerance, what) =>
  assert.ok(Math.abs(actual - expected) <= tolerance, `${what}: expected ${expected} ±${tolerance}, measured ${actual}`);

test('the 48 kHz K-weighting is BS.1770-5 Tables 1 and 2, and every rate keeps its shape', () => {
  const [s1, s2] = kWeighting(48000);
  for (const [got, want] of [[s1, STAGE1_48K], [s2, STAGE2_48K]]) {
    for (let i = 0; i < 3; i++) near(got.b[i], want.b[i], 1e-12, `b${i}`);
    for (let i = 0; i < 2; i++) near(got.a[i], want.a[i], 1e-12, `a${i + 1}`);
  }
  // The 4× true-peak interpolator: each phase passes DC at about unity (the Annex's own rounding).
  for (const phase of TRUE_PEAK_PHASES) near(phase.reduce((a, b) => a + b, 0), 1, 0.03, 'phase DC gain');
  assert.throws(() => kWeighting(7999), /sample rate/);
});

test('Tech 3341 cases 1 and 2: a 1 kHz stereo sine at −23 and −33 dBFS reads −23.0 and −33.0 LUFS', () => {
  for (const level of [-23, -33]) {
    const r = measureLoudness(tones([[20, level]]), 48000);
    for (const key of ['integrated', 'momentaryMax', 'shortTermMax']) near(r[key], level, 0.1, `${level} dBFS ${key}`);
    assert.equal(r.status, 'ok');
    near(r.seconds, 20, 1e-9, 'seconds');
    assert.equal(r.blocks, 197); // floor((20 − 0.4) / 0.1) + 1, eq. (3)
    near(r.range, 0, 0.1, 'a steady tone has no loudness range');
  }
  near(measureLoudness(tones([[20, -40]]), 48000).integrated, -40, 0.1, '−40 dBFS');
});

test('Tech 3341 cases 3 to 5: the gates', () => {
  // Case 3: 10 s at −36, 60 s at −23, 10 s at −36 dBFS; expected I = −23.0 ±0.1 LUFS.
  // 80 s gives floor((80 − 0.4)/0.1) + 1 = 797 blocks, all above −70 LUFS. In power relative to
  // the −23 tone (P = 1; −36 dBFS is 10^−1.3 = 0.0501): 597 blocks lie wholly in the −23 tone, 194
  // wholly in the −36 ones, and 3 straddle each edge with 3/4, 1/2 and 1/4 of the −23 tone.
  // Absolute-gated mean = (597 + 2·(0.75 + 0.5 + 0.25) + 2·0.0501·(0.25 + 0.5 + 0.75) + 194·0.0501) / 797
  //                     = (597 + 3 + 0.150 + 9.72) / 797 = 0.765, i.e. −23 − 1.16 = −24.16 LUFS;
  // relative gate −34.16 LUFS. The −36 blocks fall below it; the six edge blocks (−24.2, −25.8 and
  // −28.3 LUFS) do not. Gated mean = (597 + 3 + 0.150) / 603 = 0.9953 → −23 − 0.02 = −23.02 LUFS.
  const c3 = measureLoudness(tones([[10, -36], [60, -23], [10, -36]]), 48000);
  near(c3.integrated, -23, 0.1, 'case 3');
  assert.equal(c3.blocks, 797);
  assert.equal(c3.gatedBlocks, 603);

  // Case 4: case 3 with 10 s at −72 dBFS before and after; expected −23.0 ±0.1 LUFS. A −72 dBFS
  // tone reads −72 LUFS, under the absolute gate; a block with even 1/4 of −36 in it reads above
  // −43, so it passes the absolute gate but not the relative one (now about −34.2 LUFS), and the
  // gated blocks are case 3's 603 again.
  const c4 = measureLoudness(tones([[10, -72], [10, -36], [60, -23], [10, -36], [10, -72]]), 48000);
  near(c4.integrated, -23, 0.1, 'case 4');
  assert.equal(c4.gatedBlocks, 603);
  near(c4.integrated, c3.integrated, 1e-9, 'case 4 gates out exactly what case 3 does');

  // Case 5: 20 s at −26, 20.1 s at −20, 20 s at −26 dBFS; expected −23.0 ±0.1 LUFS. The −26 tone is
  // 6 LU under the −20 one and the relative gate sits about 10 LU under the mean, so every block
  // counts and the result is the mean power: 40 s × 10^−2.6 + 20.1 s × 10^−2.0
  // = 0.10048 + 0.20100 = 0.30148, against 60.1 s × 10^−2.3 = 0.30122 for a steady −23: +0.004 LU.
  const c5 = measureLoudness(tones([[20, -26], [20.1, -20], [20, -26]]), 48000);
  near(c5.integrated, -23, 0.1, 'case 5');
  assert.equal(c5.gatedBlocks, c5.blocks);
});

test('Tech 3341 cases 9, 10, 12 and 13: short-term and momentary windows', () => {
  const repeat = (segments, n) => Array.from({ length: n }, () => segments).flat();
  // 9: (1.34 s at −20, 1.66 s at −30) × 5: every 3 s window holds the same energy, −23 LUFS.
  near(measureLoudness(tones(repeat([[1.34, -20], [1.66, -30]], 5)), 48000).shortTermMax, -23, 0.1, 'case 9');
  // 12: (0.18 s at −20, 0.22 s at −30) × 25, the same for the 400 ms window.
  near(measureLoudness(tones(repeat([[0.18, -20], [0.22, -30]], 25)), 48000).momentaryMax, -23, 0.1, 'case 12');
  // 10 and 13 (file-based): a tone that fills one window exactly, after i·0.15 s (i·20 ms) of silence.
  for (let i = 0; i < 20; i += 3) {
    near(measureLoudness(tones([[i * 0.15, null], [3, -23], [1, null]]), 48000).shortTermMax, -23, 0.1, `case 10, i = ${i}`);
    near(measureLoudness(tones([[i * 0.02, null], [0.4, -23], [1, null]]), 48000).momentaryMax, -23, 0.1, `case 13, i = ${i}`);
  }
});

test('other sample rates read the same as 48 kHz', () => {
  // From 16 kHz up the 1 kHz tone reads within 0.1 LU; docs/loudness.md gives the drift below that.
  for (const rate of [16000, 22050, 32000, 44100, 96000]) {
    const r = measureLoudness(tones([[5, -23]], { rate }), rate);
    near(r.integrated, -23, 0.1, `${rate} Hz integrated`);
    near(r.seconds, 5, 1e-9, `${rate} Hz seconds`);
  }
  near(measureLoudness(tones([[5, -23]], { rate: 44100 }), 44100).integrated,
    measureLoudness(tones([[5, -23]]), 48000).integrated, 0.01, '44.1 kHz against 48 kHz');
});

test('mono is one channel of weight 1.0: 3.01 LU under the same signal on both stereo channels', () => {
  const mono = measureLoudness(tones([[5, -23]], { channels: 1 }), 48000);
  const stereo = measureLoudness(tones([[5, -23]]), 48000);
  near(stereo.integrated - mono.integrated, 10 * Math.log10(2), 1e-6, 'stereo − mono');
  // One loud channel and one silent: the same as mono.
  const [l] = tones([[5, -23]], { channels: 1 });
  near(measureLoudness([l, new Float32Array(l.length)], 48000).integrated, mono.integrated, 1e-9, 'left only');
  assert.throws(() => measureLoudness([l, l, l], 48000), /1 \(mono\) or 2 \(stereo\)/);
});

test('Tech 3341 cases 15 to 19: true peak with inter-sample overs', () => {
  // A sine at a fraction of the rate, 1 s with 10 ms fades; expected max true peak +0.2/−0.4 dBTP.
  const sine = (fraction, amp, degrees, rate = 48000) => {
    const x = new Float32Array(rate), fade = Math.round(0.01 * rate);
    for (let i = 0; i < rate; i++)
      x[i] = Math.min(1, i / fade, (rate - 1 - i) / fade) * amp * Math.sin(2 * Math.PI * fraction * i + (degrees * Math.PI) / 180);
    return [x, x];
  };
  for (const [what, fraction, amp, degrees, expected] of [
    ['15: fs/4, 0.50 FFS, 0°', 1 / 4, 0.5, 0, -6], ['16: fs/4, 0.50 FFS, 45°', 1 / 4, 0.5, 45, -6],
    ['17: fs/6, 0.50 FFS, 60°', 1 / 6, 0.5, 60, -6], ['18: fs/8, 0.50 FFS, 67.5°', 1 / 8, 0.5, 67.5, -6],
    ['19: fs/4, 1.41 FFS, 45°', 1 / 4, 1.41, 45, 3],
  ]) {
    const r = measureLoudness(sine(fraction, amp, degrees), 48000);
    assert.ok(r.truePeak <= expected + 0.2 && r.truePeak >= expected - 0.4, `case ${what}: ${r.truePeak} dBTP`);
  }
  // At fs/4 and 45° every sample sits at amp·cos 45°: the samples read 3 dB under the waveform.
  const r = measureLoudness(sine(1 / 4, 0.5, 45), 48000);
  near(r.samplePeak, 20 * Math.log10(0.5 * Math.SQRT1_2), 0.01, 'sample peak');
  near(r.truePeak - r.samplePeak, 3.01, 0.2, 'the inter-sample over');
  // The same at 44.1 kHz.
  near(measureLoudness(sine(1 / 4, 0.5, 45, 44100), 44100).truePeak, -6, 0.3, '44.1 kHz');
});

test('true peak sees the waveform past the last sample and before the first', (t) => {
  const pad = (x, before, after) => { const y = new Float32Array(before + x.length + after); y.set(x, before); return y; };
  const tp = (x) => measureLoudness([x, x], 48000).truePeak;
  // Two samples at 0.85 FS after silence, then the end: the samples read −1.41 dBFS, the waveform
  // between them and after them rises over full scale (+0.49 dBTP with this filter). The interpolator
  // runs 11 samples behind, so its delay line has to be flushed with the silence that follows.
  const ending = pad(new Float32Array([0.85, 0.85]), 100, 0);
  assert.ok(tp(ending) > 0.4, `the ending: ${tp(ending)} dBTP`);
  assert.equal(tp(ending), tp(pad(ending, 0, 12)), 'the same with 12 silent samples after it');
  // The mirror image: a signal that begins at 0.85, against silence before it.
  const start = pad(new Float32Array([0.85, 0.85]), 0, 100);
  assert.ok(tp(start) > 0.4, `the start: ${tp(start)} dBTP`);
  assert.equal(tp(start), tp(pad(start, 12, 0)), 'the same with 12 silent samples before it');
  // Asking for a result does not disturb the meter: fed on, it ends where one call ends.
  const meter = new LoudnessMeter(48000, 1);
  meter.push([ending.subarray(0, 101)]);
  meter.result();
  meter.push([ending.subarray(101)]);
  assert.equal(meter.result().truePeak, measureLoudness([ending], 48000).truePeak);
  // The Tech 3341 true-peak signals: silence before or after changes nothing.
  for (const [fraction, amp, degrees] of [[1 / 4, 0.5, 0], [1 / 4, 0.5, 45], [1 / 6, 0.5, 60], [1 / 8, 0.5, 67.5], [1 / 4, 1.41, 45]]) {
    const x = new Float32Array(4800).map((_, i) => Math.min(1, i / 480, (4799 - i) / 480) * amp * Math.sin(2 * Math.PI * fraction * i + (degrees * Math.PI) / 180));
    for (const [before, after] of [[0, 12], [12, 0], [0, 1000], [1000, 1000]])
      assert.equal(tp(pad(x, before, after)), tp(x), `fs·${fraction}, ${degrees}°, ${before} before, ${after} after`);
  }
  // Through the CLI: the reviewer's ending as a 16-bit PCM WAV.
  const { write, run } = cliFixture(t);
  const file = write('ending.wav', wav16([ending, ending], 48000));
  const report = JSON.parse(run([file, '--json']).stdout);
  assert.ok(report.cues[0].truePeak > 0.4 && report.cues[0].samplePeak < -1.4, JSON.stringify(report.cues[0]));
});

test('Tech 3342 cases 1 to 4: loudness range', () => {
  for (const [levels, expected] of [[[-20, -30], 10], [[-20, -15], 5], [[-40, -20], 20], [[-50, -35, -20, -35, -50], 15]]) {
    const r = measureLoudness(tones(levels.map((l) => [20, l])), 48000);
    near(r.range, expected, 1, `tones at ${levels.join(', ')} dBFS`);
  }
  // The functions on their own: gates and percentiles.
  assert.equal(loudnessRange([]), null);
  assert.deepEqual(gatedLoudness([]), { integrated: -Infinity, gated: 0 });
});

test('silence, very short input and input under 3 s', () => {
  const silent = measureLoudness([new Float32Array(48000), new Float32Array(48000)], 48000);
  assert.equal(silent.status, 'silent');
  assert.equal(silent.integrated, -Infinity);
  assert.equal(silent.truePeak, -Infinity);
  assert.equal(silent.range, null);
  assert.equal(silent.gatedBlocks, 0);
  assert.equal(silent.blocks, 7);

  for (const frames of [0, 1, 19199]) { // under 400 ms: no gating block
    const r = measureLoudness(tones([[frames / 48000, -20]]), 48000);
    assert.equal(r.status, 'short', `${frames} frames`);
    assert.equal(r.integrated, -Infinity);
    assert.equal(r.momentaryMax, -Infinity);
    assert.equal(r.blocks, 0);
  }
  const block = measureLoudness(tones([[0.4, -20]]), 48000); // exactly one block
  assert.equal(block.status, 'ok');
  assert.equal(block.blocks, 1);
  assert.equal(block.shortTermMax, -Infinity);
  assert.equal(block.range, null);
  near(block.integrated, -20, 0.2, 'one block');

  // A tone at −80 dBFS is real signal but under the −70 LUFS gate.
  assert.equal(measureLoudness(tones([[2, -80]]), 48000).status, 'silent');
  assert.throws(() => measureLoudness([new Float32Array([0, NaN])], 48000), /finite/);
  assert.throws(() => measureLoudness([new Float32Array(4), new Float32Array(5)], 48000), /same number/);
  assert.throws(() => measureLoudness([new Float32Array(4)], 4000), /sample rate/);
});

test('fed in uneven pieces, the meter gives what one call gives', () => {
  const [l] = tones([[0.5, -30], [4, -18], [1.2, -26]], { channels: 1 });
  const r = new Float32Array(l.length).map((_, i) => l[i] * 0.5);
  const whole = measureLoudness([l, r], 48000);
  const meter = new LoudnessMeter(48000, 2);
  for (let at = 0, step = 1; at < l.length; at += step, step = (step * 7 + 3) % 9001 + 1)
    meter.push([l.subarray(at, at + step), r.subarray(at, at + step)]);
  const pieces = meter.result();
  for (const key of Object.keys(whole)) {
    if (typeof whole[key] === 'number') near(pieces[key], whole[key], 1e-9, key);
    else assert.equal(pieces[key], whole[key], key);
  }
});

test('compareCues measures distance from the median or a target and flags outliers', () => {
  assert.equal(median([3, 1, 2]), 2);
  assert.equal(median([4, 1, 2, 3]), 2.5);
  const cue = (name, integrated, status = 'ok') => ({ name, integrated, status, seconds: 1, shortTermMax: integrated, truePeak: -1 });
  const set = [cue('a', -16), cue('b', -18), cue('c', -23), cue('d', -Infinity, 'silent')];
  const byMedian = compareCues(set);
  assert.deepEqual(byMedian.reference, { kind: 'median', value: -18 });
  assert.deepEqual(byMedian.cues.map((c) => c.delta), [2, 0, -5, null]);
  assert.deepEqual(byMedian.outliers, ['c', 'd']); // c is 5 LU off; d cannot be measured
  const byTarget = compareCues(set, { target: -16, tolerance: 2.5 });
  assert.deepEqual(byTarget.cues.map((c) => c.gain), [-0, 2, 7, null]);
  assert.deepEqual(byTarget.outliers, ['c', 'd']);
});

// ---- the command line ------------------------------------------------------------------------

// A one-pattern song: a held sine note at volume `vol` for `rows` rows at 125 BPM, speed 6 (0.12 s a row).
function sineSong(vol, rows = 32) {
  return new Uint8Array(itwriter({
    title: `sine ${vol}`, bpm: 125, ticks: 6,
    samples: [resolveSample({ name: 'sine', synth: { wave: 'sine' } })],
    patterns: [{ rows, channels: [{ 0: { note: 'C-5', instrument: 0, vol: `v${vol}` }, [rows - 1]: { note: '^^' } }] }],
    order: [0],
  }));
}

function cliFixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cozy-loudness-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const write = (name, bytes) => { const file = path.join(dir, name); fs.writeFileSync(file, bytes); return file; };
  const run = (args) => spawnSync(process.execPath, [LOUDNESS_CLI, ...args], { cwd: dir, encoding: 'utf8', timeout: 30000 });
  return { dir, write, run };
}

// A 16-bit stereo WAV of the given channels.
function wav16([l, r], rate) {
  const b = Buffer.alloc(44 + l.length * 4);
  b.write('RIFF', 0); b.writeUInt32LE(36 + l.length * 4, 4); b.write('WAVE', 8);
  b.write('fmt ', 12); b.writeUInt32LE(16, 16); b.writeUInt16LE(1, 20); b.writeUInt16LE(2, 22);
  b.writeUInt32LE(rate, 24); b.writeUInt32LE(rate * 4, 28); b.writeUInt16LE(4, 32); b.writeUInt16LE(16, 34);
  b.write('data', 36); b.writeUInt32LE(l.length * 4, 40);
  for (let i = 0; i < l.length; i++) { b.writeInt16LE(Math.round(l[i] * 32767), 44 + 4 * i); b.writeInt16LE(Math.round(r[i] * 32767), 46 + 4 * i); }
  return b;
}

test('the cue table: modules rendered, a WAV read, the quiet cue flagged, exit 1', async (t) => {
  const { write, run } = cliFixture(t);
  const loud = write('loud.it', sineSong(64)), mid = write('mid.it', sineSong(48)), quiet = write('quiet.it', sineSong(16));
  const tone = write('tone.wav', wav16(tones([[4, -20]], { rate: 44100 }), 44100));
  const r = run([loud, mid, quiet, tone, '--json']);
  assert.equal(r.status, 1, r.stderr);
  const report = JSON.parse(r.stdout);
  const by = Object.fromEntries(report.cues.map((c) => [path.basename(c.name), c]));
  // v16 is a quarter of v64's amplitude: 12 dB, and so 12 LU, under it.
  near(by['loud.it'].integrated - by['quiet.it'].integrated, 20 * Math.log10(4), 0.2, 'v64 against v16');
  near(by['loud.it'].integrated - by['mid.it'].integrated, 20 * Math.log10(64 / 48), 0.2, 'v64 against v48');
  near(by['tone.wav'].integrated, -20, 0.1, 'the WAV, at its own 44.1 kHz rate');
  assert.equal(report.reference.kind, 'median');
  assert.deepEqual(report.outliers, report.cues.filter((c) => Math.abs(c.delta) > 2).map((c) => c.name));
  assert.ok(report.outliers.includes(quiet) && !report.outliers.includes(mid), report.outliers.join(', '));
  for (const c of report.cues) assert.ok(c.seconds > 3 && Number.isFinite(c.truePeak), c.name);

  // The text table names each cue once and marks the outliers.
  const text = run([loud, mid, quiet]);
  assert.equal(text.status, 1);
  assert.match(text.stdout, /^cue +seconds +integrated LUFS +short-term max LUFS +true peak dBTP +vs median LU$/m);
  assert.match(text.stdout, new RegExp(`quiet\\.it .*OUTLIER$`, 'm'));
  assert.match(text.stdout, /median: -?\d+\.\d LUFS; tolerance ±2 LU/);

  // A target: the distance from it and the gain that would reach it; a wide tolerance passes.
  const target = run([loud, mid, '--target', '-23', '--tolerance', '30', '--json']);
  assert.equal(target.status, 0, target.stderr);
  const t2 = JSON.parse(target.stdout);
  assert.deepEqual(t2.reference, { kind: 'target', value: -23 });
  for (const c of t2.cues) near(c.gain, -23 - c.integrated, 1e-9, `${c.name} gain`);
  assert.deepEqual(t2.outliers, []);
  assert.match(run([loud, '--target', '-23']).stdout, /vs target LU +gain dB/);
});

test('demo modules compare without outliers at a generous tolerance, and the CLI agrees with the module', async (t) => {
  const { run } = cliFixture(t);
  const demos = ['lantern_walk', 'pixel_rain'].map((d) => path.join(ROOT, 'demos', `${d}.it`));
  const r = run([...demos, '--json', '--tolerance', '20']);
  assert.equal(r.status, 0, r.stderr);
  const report = JSON.parse(r.stdout);
  const rendered = await renderModule(new Uint8Array(fs.readFileSync(demos[0])), { rate: 48000, maxFrames: 48000 * 1800 });
  const direct = measureLoudness([rendered.left, rendered.right], 48000);
  near(report.cues[0].integrated, direct.integrated, 1e-9, 'lantern_walk');
  for (const c of report.cues) {
    assert.equal(c.status, 'ok', c.name);
    assert.ok(c.integrated < -6 && c.integrated > -40, `${c.name}: ${c.integrated} LUFS`);
    assert.ok(c.truePeak >= c.samplePeak, `${c.name}: true peak at or above the sample peak`);
  }
});

test('the cue CLI refuses what it does not take, and a silent cue is an outlier', (t) => {
  const { dir, write, run } = cliFixture(t);
  for (const [args, message] of [[[], /give one or more cues/], [['--bogus', 'a.it'], /Unknown option '--bogus'/],
    [['a.it', '--tolerance', '-1'], /--tolerance takes a number of LU/], [['a.it', '--target', 'loud'], /--target takes a number/],
    [['a.it', '--tolerance', 'wide'], /--tolerance takes a number/], [['a.it', '--rate', 'fast'], /--rate takes a number/],
    [['a.it', '--rate', '4000'], /--rate must be/], [['a.it', '--rate', '44100.5'], /--rate must be/],
    [['a.it', '--target'], /argument missing/]]) {
    const r = run(args);
    assert.equal(r.status, 1, `${args.join(' ')}: ${r.stderr}`);
    assert.match(r.stderr, message);
    assert.match(r.stderr, /Usage: node tools\/loudness\.js/);
  }
  const missing = run([path.join(dir, 'missing.it')]);
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /no such file/);
  assert.match(missing.stdout, /none \(no cue could be measured\)/);
  const silent = write('silent.wav', wav16([new Float32Array(48000), new Float32Array(48000)], 48000));
  const r = run([silent]);
  assert.equal(r.status, 1);
  assert.match(r.stdout, /silent\.wav .*-inf .*silent$/m);
  const json = JSON.parse(run([silent, '--json']).stdout);
  assert.equal(json.cues[0].integrated, null, 'JSON has no −Infinity: null');
});

test('render.js keeps its stats line and adds the loudness line after it', async (t) => {
  const { write } = cliFixture(t);
  const file = write('tone.it', sineSong(64, 48));
  const r = spawnSync(process.execPath, [RENDER_CLI, file, '--stats-only'], { encoding: 'utf8', timeout: 30000 });
  assert.equal(r.status, 0, r.stderr);
  // The first two lines, byte for byte as before the loudness line existed.
  const { frames, stats: { peak, rms, clipped }, left, right } = await renderModule(sineSong(64, 48), { rate: 48000, maxFrames: 48000 * 1800 });
  const db = (v) => (20 * Math.log10(v || 1e-9)).toFixed(1);
  const lines = r.stdout.split('\n');
  assert.equal(lines[0], `${file}: ${(frames / 48000).toFixed(2)}s @ 48000Hz, ${frames} frames`);
  assert.equal(lines[1], `peak ${peak.toFixed(3)} (${db(peak)} dBFS), rms ${rms.toFixed(4)} (${db(rms)} dBFS), clipped samples: ${clipped}`);
  const m = measureLoudness([left, right], 48000);
  assert.equal(lines[2], `loudness: integrated ${m.integrated.toFixed(1)} LUFS, short-term max ${m.shortTermMax.toFixed(1)} LUFS, true peak ${m.truePeak.toFixed(1)} dBTP`);
  const skipped = spawnSync(process.execPath, [RENDER_CLI, file, '--stats-only', '--no-loudness'], { encoding: 'utf8', timeout: 30000 });
  assert.equal(skipped.stdout, lines.slice(0, 2).join('\n') + '\n', '--no-loudness prints what render printed before');
  // Under 3 s: no short-term window, said so.
  const short = spawnSync(process.execPath, [RENDER_CLI, write('short.it', sineSong(64, 8)), '--stats-only'], { encoding: 'utf8', timeout: 30000 });
  assert.match(short.stdout, /^loudness: integrated -?\d+\.\d LUFS, short-term max -inf LUFS \(under 3 s\), true peak -?\d+\.\d dBTP$/m);
});

test('the cue CLI writes all of a JSON report larger than a pipe buffer before it exits', (t) => {
  const { write, run } = cliFixture(t);
  const bytes = sineSong(64, 4);
  const files = Array.from({ length: 200 }, (_, i) => write(`cue${String(i).padStart(3, '0')}.it`, bytes));
  const r = run([...files, '--json', '--rate', '8000']);
  assert.ok(Buffer.byteLength(r.stdout) > 65536, `${Buffer.byteLength(r.stdout)} bytes: more than 64 KiB`);
  const report = JSON.parse(r.stdout); // throws on a report cut short
  assert.equal(report.cues.length, 200);
  assert.equal(r.status, 0, 'the same cue 200 times: no outlier');
});

test('the cue CLI measures the rest when a cue cannot be: missing, not audio, empty, three channels, given twice', (t) => {
  const { dir, write, run } = cliFixture(t);
  const good = write('good.it', sineSong(64)), other = write('other.it', sineSong(48));
  const notAudio = write('notes.txt', 'not audio at all');
  const empty = write('empty.it', '');
  const header = wav16([new Float32Array(0), new Float32Array(0)], 48000); // a WAV with 0 frames
  const zeroFrames = write('zero.wav', header);
  const three = Buffer.from(header); three.writeUInt16LE(3, 22); three.writeUInt16LE(6, 32); three.writeUInt32LE(48000 * 6, 28);
  const threeChannels = write('three.wav', three);
  const missing = path.join(dir, 'missing.it');
  const r = run([good, missing, notAudio, empty, zeroFrames, threeChannels, other, good, '--json']);
  assert.equal(r.status, 1, r.stderr);
  const report = JSON.parse(r.stdout);
  const by = Object.fromEntries(report.cues.map((c) => [path.basename(c.name), c]));
  assert.deepEqual(Object.keys(by), ['good.it', 'missing.it', 'notes.txt', 'empty.it', 'zero.wav', 'three.wav', 'other.it'], 'good.it once');
  assert.match(r.stderr, /good\.it: the same file as .*good\.it; measured once/);
  assert.equal(by['good.it'].status, 'ok');
  assert.equal(by['other.it'].status, 'ok');
  near(by['good.it'].delta - by['other.it'].delta, 20 * Math.log10(64 / 48), 0.2, 'the good cues against each other');
  for (const [name, why] of [['missing.it', /no such file/], ['notes.txt', /libopenmpt could not load it/],
    ['empty.it', /empty/], ['three.wav', /WAV: .*1 or 2 channels/]]) {
    assert.equal(by[name].status, 'error', name);
    assert.match(by[name].error, why, name);
    assert.equal(by[name].integrated, null, name);
  }
  assert.equal(by['zero.wav'].status, 'short');
  assert.deepEqual(report.outliers.map((f) => path.basename(f)).sort(), ['empty.it', 'missing.it', 'notes.txt', 'three.wav', 'zero.wav']);
  // The text table still lists every cue.
  const text = run([good, missing, other]);
  assert.equal(text.status, 1);
  assert.match(text.stdout, /missing\.it +n\/a .*not measured: no such file$/m);
  assert.match(text.stdout, /other\.it +\d+\.\d\d/);
});
