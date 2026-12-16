import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { POLICY } from '../tools/hosted/policy.js';
import { admitSong } from '../tools/hosted/admit.js';
import { describeAsset, sha256Hex } from '../tools/hosted/assets.js';
import { resolveHostedSample, resolveHostedSamples } from '../tools/hosted/resolve.js';
import { applySampleDef } from '../tools/sample-overrides.js';
import { resolveSample } from '../tools/resolve-sample.js';
import { analyzeSongCore } from '../tools/analysis-core.js';
import { validateSong } from '../tools/validate-song.js';
import { AUDITION_MODULES, auditionModule } from '../tools/sound-library.js';

// A song by name: songs/<name>.json, or a test fixture in tests/fixtures/.
const load = (name) => JSON.parse(fs.readFileSync([`../songs/${name}.json`, `./fixtures/${name}.json`]
  .map((p) => new URL(p, import.meta.url)).find((u) => fs.existsSync(u)), 'utf8'));
const sine = { name: 'tone', synth: { wave: 'sine' } };
const song = ({ samples = [sine], patterns = [{ rows: 4, channels: [{ 0: { note: 'C-5', instrument: 0 }, 3: { note: '^^' } }] }], order = [0], ...rest } = {}) =>
  ({ title: 'test', bpm: 125, ticks: 6, samples, patterns, order, ...rest });
const asset = (frames, channels = 1, samplerate = 22050) => ({ sha256: 'a'.repeat(64), frames, channels, samplerate });
const timed = (fn) => { const t = performance.now(); const r = fn(); return [r, performance.now() - t]; };

test('admitSong accepts the sound library and lantern walk', () => {
  // the sound library's audition is split so each module fits the policy (tools/sound-library.js AUDITION_MODULES)
  for (const [name, s] of [...AUDITION_MODULES.map((m) => [m.song, auditionModule(m.song)]), ['lantern_walk', load('lantern_walk')]]) {
    const r = admitSong(s);
    assert.deepEqual(r.errors, [], name);
    assert.equal(r.ok, true, name);
    assert.equal(r.policyVersion, 3);
    assert.ok(r.allocation.bytes16 > 0 && r.allocation.bytes16 <= POLICY.maxSampleBytes16, name);
    assert.ok(r.seconds > 0 && r.seconds <= POLICY.maxAudioSeconds, name);
    assert.ok(Array.isArray(r.report.warnings) && Array.isArray(r.report.limitations), name);
  }
});

test('admitSong refuses file, raw and buffer samples', () => {
  for (const sample of [{ file: 'library/x.wav' }, { channels: [[0, 0.5, 0]], samplerate: 8000 }, { buffer: 'x' }]) {
    const r = admitSong(song({ samples: [sample] }));
    assert.equal(r.ok, false);
    assert.match(r.errors.join('\n'), /hosted songs use synth or asset samples/);
  }
});

test('admitSong refuses an unknown asset id', () => {
  const s = song({ samples: [{ name: 'x', asset: 'nope' }] });
  assert.match(admitSong(s).errors.join('\n'), /unknown asset/);
  assert.match(admitSong(s, { assets: { other: asset(100) } }).errors.join('\n'), /unknown asset/);
  // Inherited keys are not assets.
  assert.match(admitSong(song({ samples: [{ asset: 'toString' }] })).errors.join('\n'), /unknown asset/);
});

test('admitSong accepts the SID fixture and refuses a SID song with a synth sample or 4 channels', () => {
  for (const name of ['sid_hedgerow_reel']) {
    const r = admitSong(load(name));
    assert.deepEqual(r.errors, [], name);
    assert.equal(r.ok, true, name);
    assert.equal(r.allocation.bytes16, 0, name);
    assert.ok(r.seconds > 0, name);
  }
  const synthSample = load('sid_hedgerow_reel');
  synthSample.samples[0] = { name: 'tone', synth: { wave: 'sine' } };
  const a = admitSong(synthSample);
  assert.equal(a.ok, false);
  assert.match(a.errors.join('\n'), /SID songs use sid instruments/);
  // The 3-voice limit itself is validate-sid's (it refuses first); admission's channel rule
  // still applies to SID songs under a tighter policy.
  const narrow = admitSong(load('sid_hedgerow_reel'), { policy: { ...POLICY, maxChannels: 2 } });
  assert.equal(narrow.ok, false);
  assert.match(narrow.errors.join('\n'), /channels: 3 channels \(limit 2\)/);
  const wide = load('sid_hedgerow_reel');
  wide.patterns[0].channels.push({});
  const b = admitSong(wide);
  assert.equal(b.ok, false);
  assert.match(b.errors.join('\n'), /3 voices|channels/);
});

test('admitSong refuses huge synthesis before synthesizing', () => {
  const big = { synth: { wave: 'ensemble', cycle: 1024, periods: 2048, source: 'saw' } };
  const [r, ms] = timed(() => admitSong(song({ samples: [big, big, big] })));
  assert.equal(r.ok, false);
  assert.match(r.errors.join('\n'), /sample data/);
  assert.ok(ms < 200, `took ${ms} ms`);
});

test('admitSong refuses bad legacy synth specs and non-finite allocation', () => {
  // validateSong already refuses these; admission must not accept them either way.
  for (const synth of [{ wave: 'noise', seconds: -1 }, { wave: 'sine', cycle: NaN }]) {
    const r = admitSong(song({ samples: [{ synth }] }));
    assert.equal(r.ok, false, JSON.stringify(synth));
  }
  // Valid by the legacy checks, but its allocation is Infinity frames.
  const r = admitSong(song({ samples: [{ synth: { wave: 'noise', seconds: 1e308 } }] }));
  assert.equal(r.ok, false);
  assert.match(r.errors.join('\n'), /sample data/);
});

test('admitSong enforces structural limits', () => {
  const one = (r) => { assert.equal(r.ok, false); assert.equal(r.errors.length, 1, r.errors.join('\n')); return r.errors[0]; };
  const empty = (channels) => ({ rows: 4, channels: Array.from({ length: channels }, () => ({})) });
  assert.match(one(admitSong(song({ patterns: Array.from({ length: 129 }, () => empty(1)) }))), /patterns/);
  assert.match(one(admitSong(song({ patterns: [empty(33)] }))), /channels/);
  assert.match(one(admitSong(song({ patterns: [{ rows: 257, channels: [{}] }] }))), /rows/);
  assert.match(one(admitSong(song({ samples: Array.from({ length: 65 }, () => sine) }))), /samples/);
});

test('admitSong measures asset allocation from metadata', () => {
  const s = song({ samples: [{ name: 'take', asset: 'take' }] });
  const big = admitSong(s, { assets: { take: asset(5_000_000) } });
  assert.equal(big.ok, false);
  assert.match(big.errors.join('\n'), /sample data/);
  const small = admitSong(s, { assets: { take: asset(1_000) } });
  assert.deepEqual(small.errors, []);
  assert.equal(small.allocation.bytes16, 2_000);
  const stereo = admitSong(s, { assets: { take: asset(1_000, 2) } });
  assert.equal(stereo.allocation.bytes16, 4_000);
});

test('admitSong bounds analysis work up front', () => {
  const s = song({ patterns: [{ rows: 64, channels: [{ 0: { note: 'C-5', instrument: 0, fx: 'AFF' } }] }],
    order: Array.from({ length: 65_000 }, () => 0) });
  const [r, ms] = timed(() => admitSong(s));
  assert.equal(r.ok, false);
  assert.match(r.errors.join('\n'), /too long to analyze/);
  assert.equal(r.report, null);
  assert.ok(ms < 200, `took ${ms} ms`);
  // Rows within the timeline limit, but rows x the largest speed is past the tick budget.
  const slow = song({ patterns: [{ rows: 256, channels: [{ 0: { note: 'C-5', instrument: 0, fx: 'AFF' }, 1: { note: '^^' } }] }],
    order: Array.from({ length: 10 }, () => 0) });
  assert.match(admitSong(slow).errors.join('\n'), /too long to analyze/);
});

// The review's repro: 32 channels, odd channels a semitone then a whole tone from even ones,
// so every tick of every row clashes on hundreds of channel pairs.
const clashing = (speed) => {
  const notes = ['C-5', 'C#5', 'D-5'];
  const channels = Array.from({ length: 32 }, (_, c) => {
    const ch = {};
    for (let r = 0; r < 256; r++) ch[r] = { note: notes[(c % 2) * (1 + (r % 2))], instrument: 0 };
    return ch;
  });
  return song({ bpm: 255, ticks: speed, patterns: [{ rows: 256, channels }], order: Array.from({ length: 64 }, () => 0) });
};

// Admission of the clash-heavy song runs in a child whose old space is capped, so its peak live
// heap must fit inside the cap: V8 collects before it gives up, so this does not depend on when
// the collector happened to run (the old heapUsed delta did, and failed under load). The child
// also collects before and after the call and reports what the call kept. Without the warning cap
// the call needs well over 1 GB and dies of OOM in under a second; with it, it needs about 45 MB
// and keeps about 1 MB.
// The child's environment is the parent's without NODE_* variables: NODE_OPTIONS could raise the
// cap (Node 24's --max-old-space-size-percentage wins over --max-old-space-size) or preload code.
// Before admitting anything the child checks what it runs under: no NODE_* variable and exactly
// the test's flags (so nothing else can set its heap), and a heap_size_limit in ADMIT_LIMIT,
// which it reports. That limit is the old space plus the young generation, and the young
// generation depends on the machine (Node 24.18: 192 MB more on 64-bit macOS and Linux, about
// 3 MB in a 512 MiB cgroup), with no documented maximum. So the check is what the cap guarantees:
// at least the cap, and far below an uncapped or raised heap (a 4 GB default here, 4096 asked for).
const ADMIT_HEAP_MB = 128;
const ADMIT_FLAGS = [`--max-old-space-size=${ADMIT_HEAP_MB}`, '--expose-gc', '--input-type=module'];
const ADMIT_LIMIT = [ADMIT_HEAP_MB * 2 ** 20, 2 ** 30]; // heap_size_limit bytes: [cap, 1 GB)
const childEnv = (env) => Object.fromEntries(Object.entries(env).filter(([k]) => !k.startsWith('NODE_')));
const admitInChild = (song, env = process.env) => {
  const admit = new URL('../tools/hosted/admit.js', import.meta.url).href;
  const code = `import fs from 'node:fs'; import v8 from 'node:v8'; import { admitSong } from ${JSON.stringify(admit)};
    const refuse = (why) => { process.stderr.write('Error: ' + why + '\\n'); process.exit(3); };
    const nodeVars = Object.keys(process.env).filter((k) => k.startsWith('NODE_'));
    if (nodeVars.length) refuse('the admission child inherited ' + nodeVars.join(', '));
    if (JSON.stringify(process.execArgv.slice(0, -2)) !== ${JSON.stringify(JSON.stringify(ADMIT_FLAGS))})
      refuse('the admission child runs with ' + JSON.stringify(process.execArgv.slice(0, -2)));
    const limit = v8.getHeapStatistics().heap_size_limit;
    if (!(limit >= ${ADMIT_LIMIT[0]} && limit < ${ADMIT_LIMIT[1]})) refuse('heap limit ' + limit + ' bytes is not the ${ADMIT_HEAP_MB} MB cap');
    const song = JSON.parse(fs.readFileSync(0, 'utf8'));
    gc(); const before = process.memoryUsage().heapUsed;
    const r = admitSong(song);
    gc(); const kept = process.memoryUsage().heapUsed - before;
    process.stdout.write(JSON.stringify({ ok: r.ok, errors: r.errors, warnings: r.report?.warnings.length,
      limitations: r.report?.limitations, kept, limit }));`;
  const child = spawnSync(process.execPath, [...ADMIT_FLAGS, '-e', code], { input: JSON.stringify(song), encoding: 'utf8', timeout: 120_000, env: childEnv(env) });
  // A spawn failure (ENOMEM, EAGAIN) leaves no stderr; a child that exits early can also make
  // the stdin write fail (EPIPE): every part of the reason is reported.
  if (child.error || child.status !== 0) {
    const stderr = child.stderr ?? '';
    assert.fail(`admission in ${ADMIT_HEAP_MB} MB failed (${child.error ? `${child.error.code ?? 'error'}: ${child.error.message}, ` : ''}` +
      `status ${child.status}, signal ${child.signal ?? 'none'}): ${stderr.match(/^.*(FATAL|Error).*$/m)?.[0] ?? stderr.slice(0, 300)}`);
  }
  const r = JSON.parse(child.stdout);
  assert.ok(r.limit >= ADMIT_LIMIT[0] && r.limit < ADMIT_LIMIT[1], `heap limit ${r.limit}`);
  return r;
};

test('the admission child runs under its own heap cap whatever NODE_OPTIONS says', (t) => {
  // Heap-raising options and a preload that would not load, in the parent's environment.
  const hostile = `--max-old-space-size-percentage=50 --max-old-space-size=4096 --require ${JSON.stringify(path.join(os.tmpdir(), 'no-such-preload.cjs'))}`;
  const r = admitInChild(song(), { ...process.env, NODE_OPTIONS: hostile });
  assert.deepEqual(r.errors, []);
  assert.equal(r.ok, true);
  assert.ok(r.limit >= ADMIT_LIMIT[0] && r.limit < ADMIT_LIMIT[1], `heap limit ${r.limit}`);
  // For the record only: what the percentage does to a child that keeps NODE_OPTIONS depends on
  // the machine's memory (in a 512 MiB container 50% is about the cap itself).
  const raised = spawnSync(process.execPath, [ADMIT_FLAGS[0], '-p', 'require("v8").getHeapStatistics().heap_size_limit'],
    { encoding: 'utf8', env: { ...process.env, NODE_OPTIONS: '--max-old-space-size-percentage=50' } });
  t.diagnostic(`admission child: heap limit ${Math.round(r.limit / 2 ** 20)} MB; a child keeping NODE_OPTIONS=--max-old-space-size-percentage=50: ` +
    (raised.status === 0 ? `${Math.round(Number(raised.stdout) / 2 ** 20)} MB` : `did not run (${(raised.stderr ?? '').trim().split('\n')[0]})`));
});

test('admitSong keeps clash-heavy analysis small', () => {
  const r = admitInChild(clashing(1));
  assert.deepEqual(r.errors, []);
  assert.equal(r.ok, true);
  assert.ok(r.warnings <= POLICY.maxAnalysisWarnings, `${r.warnings} warnings`);
  assert.ok(r.limitations.includes(`warnings truncated after ${POLICY.maxAnalysisWarnings}`));
  assert.ok(r.kept < 16e6, `admission kept ${Math.round(r.kept / 1e6)} MB after a collection`);
  const [slow, ms] = timed(() => admitSong(clashing(30)));
  assert.equal(slow.ok, false);
  assert.match(slow.errors.join('\n'), /too long to analyze/);
  assert.equal(slow.report, null);
  assert.ok(ms < 2000, `took ${ms} ms`);
});

test('admitSong refuses a song whose memory estimate exceeds the policy', () => {
  const r = admitSong(load('lantern_walk'), { policy: { ...POLICY, maxMemoryBytes: 1_000_000 } });
  assert.equal(r.ok, false);
  assert.match(r.errors.join('\n'), /memory/);
});

test('admitSong refuses an oversized JSON and a song past the audio limit', () => {
  const big = admitSong(song({ message: 'x'.repeat(100) }), { policy: { ...POLICY, maxJsonBytes: 100 } });
  assert.equal(big.ok, false);
  assert.match(big.errors.join('\n'), /bytes/);
  const long = admitSong(load('lantern_walk'), { policy: { ...POLICY, maxAudioSeconds: 5 } });
  assert.equal(long.ok, false);
  assert.match(long.errors.join('\n'), /seconds/);
});

test('POLICY is frozen policy v3', () => {
  assert.equal(POLICY.version, 3);
  assert.equal(POLICY.maxSampleBytes16, 8_388_608);
  assert.equal(POLICY.maxSidBytes, 32_768);
  assert.equal(POLICY.maxAnalysisWork, 4_000_000);
  assert.equal(POLICY.maxAnalysisWarnings, 1_000);
  assert.ok(Object.isFrozen(POLICY));
  assert.throws(() => { 'use strict'; POLICY.maxPatterns = 1000; });
});

test('analyzeSongCore stops past maxTicks', () => {
  const s = song({ patterns: [{ rows: 64, channels: [{ 0: { note: 'C-5', instrument: 0 }, 1: { note: '^^' } }] }], order: [0, 0] });
  const r = analyzeSongCore(s, { maxTicks: 100 });
  assert.match(r.errors.join('\n'), /analysis exceeded 100 ticks/);
  assert.deepEqual(analyzeSongCore(s, { maxTicks: 64 * 2 * 6 }).errors, []);
});

test('analyzeSongCore stops past maxSeconds', () => {
  // 4 orders of 64 rows at speed 6 and 125 bpm: 0.12 s a row, 30.72 s in all.
  const s = song({ patterns: [{ rows: 64, channels: [{ 0: { note: 'C-5', instrument: 0 }, 1: { note: '^^' } }] }], order: [0, 0, 0, 0] });
  assert.match(analyzeSongCore(s, { maxSeconds: 10 }).errors.join('\n'), /analysis exceeded 10 seconds/);
  const whole = analyzeSongCore(s, { maxSeconds: 31 });
  assert.deepEqual(whole.errors, []);
  assert.equal(whole.metrics.seconds, 30.72);
});

test('analyzeSongCore stops recording warnings past maxWarnings', () => {
  const clash = { rows: 8, channels: [{ 0: { note: 'C-5', instrument: 0 }, 4: { note: 'C-5' } }, { 0: { note: 'C#5', instrument: 0 }, 4: { note: 'D-5' } }] };
  const s = song({ patterns: [clash], order: [0, 0, 0] });
  const all = analyzeSongCore(s);
  assert.ok(all.warnings.length > 2, `${all.warnings.length} warnings`);
  assert.ok(!all.limitations.some((l) => /truncated/.test(l)));
  const capped = analyzeSongCore(s, { maxWarnings: 2 });
  assert.deepEqual(capped.warnings, all.warnings.slice(0, 2));
  assert.ok(capped.limitations.includes('warnings truncated after 2'));
});

test('analyzeSongCore takes sample lengths from sampleMeta', () => {
  // A 0.1 s one-shot cannot ring past the song end; an unknown length (no meta) could.
  const s = song({ samples: [{ asset: 'x' }], patterns: [{ rows: 4, channels: [{ 0: { note: 'C-5', instrument: 0 } }] }] });
  const shot = analyzeSongCore(s, { sampleMeta: () => ({ frames: 2205, samplerate: 22050 }), trace: true });
  assert.equal(shot.timeline.at(-1).voices[0], null);
  const unknown = analyzeSongCore(s, { trace: true });
  assert.notEqual(unknown.timeline.at(-1).voices[0], null);
});

test('validateSong accepts loop "cycle" on an asset sample', () => {
  assert.deepEqual(validateSong(song({ samples: [{ asset: 'take', loop: 'cycle' }] })), []);
  assert.match(validateSong(song({ samples: [{ synth: { wave: 'sine' }, loop: 'cycle' }] })).join('\n'), /invalid loop/);
  assert.match(validateSong(song({ samples: [{ asset: '' }] })).join('\n'), /asset/);
  assert.match(validateSong(song({ samples: [{ asset: 'a', synth: { wave: 'sine' } }] })).join('\n'), /exactly one of .*asset/);
});

test('describeAsset reads a WAV', async () => {
  const frames = 100, samplerate = 22050;
  const wav = new Uint8Array(44 + frames * 2), view = new DataView(wav.buffer);
  const text = (off, s) => [...s].forEach((c, i) => view.setUint8(off + i, c.charCodeAt(0)));
  text(0, 'RIFF'); view.setUint32(4, 36 + frames * 2, true); text(8, 'WAVE');
  text(12, 'fmt '); view.setUint32(16, 16, true); view.setUint16(20, 1, true); view.setUint16(22, 1, true);
  view.setUint32(24, samplerate, true); view.setUint32(28, samplerate * 2, true); view.setUint16(32, 2, true); view.setUint16(34, 16, true);
  text(36, 'data'); view.setUint32(40, frames * 2, true);
  for (let i = 0; i < frames; i++) view.setInt16(44 + i * 2, Math.round(Math.sin(i / 4) * 12000), true);
  const d = await describeAsset(wav);
  assert.deepEqual({ frames: d.frames, channels: d.channels, samplerate: d.samplerate, byteSize: d.byteSize },
    { frames, channels: 1, samplerate, byteSize: wav.byteLength });
  assert.match(d.sha256, /^[0-9a-f]{64}$/);
  assert.equal(d.sha256, crypto.createHash('sha256').update(wav).digest('hex'));
  await assert.rejects(describeAsset(new Uint8Array(10)), /WAV/);
});

const wavBytes = (frames, samplerate = 22050) => {
  const wav = new Uint8Array(44 + frames * 2), view = new DataView(wav.buffer);
  const text = (off, s) => [...s].forEach((c, i) => view.setUint8(off + i, c.charCodeAt(0)));
  text(0, 'RIFF'); view.setUint32(4, 36 + frames * 2, true); text(8, 'WAVE');
  text(12, 'fmt '); view.setUint32(16, 16, true); view.setUint16(20, 1, true); view.setUint16(22, 1, true);
  view.setUint32(24, samplerate, true); view.setUint32(28, samplerate * 2, true); view.setUint16(32, 2, true); view.setUint16(34, 16, true);
  text(36, 'data'); view.setUint32(40, frames * 2, true);
  for (let i = 0; i < frames; i++) view.setInt16(44 + i * 2, Math.round(Math.sin(i / 4) * 12000), true);
  return wav;
};
const assetMap = async (bytes, id = 'take') => ({ [id]: { ...(await describeAsset(bytes)), bytes } });

test('resolveHostedSamples matches resolveSample for synth songs', async () => {
  const lantern = load('lantern_walk');
  const hosted = await resolveHostedSamples(lantern, {});
  const local = lantern.samples.map(resolveSample);
  assert.equal(hosted.length, local.length);
  hosted.forEach((h, i) => {
    assert.deepEqual(h.channels, local[i].channels, `sample ${i} channels`);
    assert.deepEqual(h.loop, local[i].loop, `sample ${i} loop`);
    assert.equal(h.c5speed, local[i].c5speed, `sample ${i} c5speed`);
    assert.deepEqual(h, local[i], `sample ${i}`);
  });
});

test('a synth sample keeps an explicit loop override', async () => {
  const def = { name: 'x', synth: { wave: 'sine' }, loop: { start: 0, end: 128 } };
  assert.deepEqual(resolveSample(def).loop, { start: 0, end: 128 });
  assert.deepEqual((await resolveHostedSample(def, {})).loop, { start: 0, end: 128 });
});

test('applySampleDef applies loop, then volume, c5speed, susloop, then detune', () => {
  const s = applySampleDef({ samplerate: 8000, channels: [[0, 1]] }, { name: 'n', volume: 40, c5speed: 12000, susloop: { start: 0, end: 1 }, detune: 1200 });
  assert.deepEqual({ name: s.name, volume: s.volume, c5speed: s.c5speed, susloop: s.susloop }, { name: 'n', volume: 40, c5speed: 24000, susloop: { start: 0, end: 1 } });
});

test('resolveHostedSamples decodes a verified asset', async () => {
  const bytes = wavBytes(200);
  const assets = await assetMap(bytes);
  const [s] = await resolveHostedSamples(song({ samples: [{ name: 'take', asset: 'take', loop: 'cycle', volume: 50 }] }), assets);
  assert.equal(s.name, 'take');
  assert.equal(s.samplerate, 22050);
  assert.equal(s.channels.length, 1);
  assert.equal(s.channels[0].length, 200);
  assert.deepEqual(s.loop, { start: 0, end: 200 });
  assert.equal(s.c5speed, Math.round(200 * 261.6256));
  assert.equal(s.volume, 50);
  const [plain] = await resolveHostedSamples(song({ samples: [{ asset: 'take', detune: 1200 }] }), assets);
  assert.equal(plain.c5speed, 44100);
  assert.equal(plain.loop, undefined);
});

test('resolveHostedSamples refuses tampered asset bytes', async () => {
  const bytes = wavBytes(200);
  const assets = await assetMap(bytes);
  const tampered = bytes.slice();
  tampered[60] ^= 1;
  await assert.rejects(resolveHostedSamples(song({ samples: [{ asset: 'take' }] }), { take: { ...assets.take, bytes: tampered } }), /sha256/);
  await assert.rejects(resolveHostedSamples(song({ samples: [{ asset: 'take' }] }), { take: { ...assets.take, bytes: undefined } }), /bytes/);
  await assert.rejects(resolveHostedSamples(song({ samples: [{ asset: 'nope' }] }), assets), /unknown asset/);
  assert.equal(await sha256Hex(bytes), assets.take.sha256);
});

test('resolveHostedSample refuses loops outside the decoded asset', async () => {
  const assets = await assetMap(wavBytes(200));
  const ok = await resolveHostedSample({ asset: 'take', loop: { start: 10, end: 200 }, susloop: { start: 0, end: 50 } }, assets);
  assert.deepEqual(ok.loop, { start: 10, end: 200 });
  for (const bad of [{ loop: { start: 0, end: 201 } }, { loop: { start: 200 } }, { loop: { start: 300, end: 400 } },
    { susloop: { start: 0, end: 201 } }, { susloop: { start: 5, end: 5 } }]) {
    await assert.rejects(resolveHostedSample({ asset: 'take', ...bad }, assets), /exceeds|outside|asset/i, JSON.stringify(bad));
  }
});

test('resolveHostedSample refuses an asset whose entry does not describe its bytes', async () => {
  const assets = await assetMap(wavBytes(200));
  for (const lie of [{ frames: 100 }, { frames: 201 }, { channels: 2 }, { samplerate: 44100 }]) {
    await assert.rejects(resolveHostedSample({ asset: 'take' }, { take: { ...assets.take, ...lie } }),
      /asset "take" .*does not match its entry/, JSON.stringify(lie));
  }
});

test('buildHosted refuses a long WAV registered as a short one', async () => {
  // Admission sizes the asset from its entry (1,000 frames); the bytes hold 6,000,000 frames,
  // which as 16-bit PCM is over maxSampleBytes16.
  const assets = await assetMap(wavBytes(6_000_000));
  assert.ok(6_000_000 * 2 > POLICY.maxSampleBytes16);
  const s = song({ samples: [{ name: 'take', asset: 'take' }] });
  const r = await buildHosted(s, { assets: { take: { ...assets.take, frames: 1_000 } }, render: false });
  assert.equal(r.ok, false);
  assert.equal(r.it, null);
  assert.match(r.errors.join('\n'), /samples: asset "take" .*does not match its entry/);
});

test('resolveHostedSample refuses file, raw and sid samples', async () => {
  for (const def of [{ file: 'library/x.wav' }, { channels: [[0]], samplerate: 8000 }, { sid: {} }]) {
    await assert.rejects(resolveHostedSample(def, {}), /hosted/);
  }
});

test('resolveSample refuses asset samples', () => {
  assert.throws(() => resolveSample({ name: 'a', asset: 'take' }), /hosted resolver/);
});

// ---- Bounded rendering, buildHosted and its CLI ----
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { buildHosted } from '../tools/hosted/build.js';
import { renderModule, RenderError, setLibopenmptFactory } from '../tools/render-core.js';
import { loadCrsid, renderSidPcm, renderSid } from '../tools/sid-run.js';
import { readDriver } from '../tools/json2sid.js';
import { compileSid, psidFile } from '../tools/sid-compile.js';
import { assemble } from '../tools/asm6502.js';

const ROOT_DIR = fileURLToPath(new URL('../', import.meta.url));
const tmpDir = (t, prefix = 'cozy-hosted-') => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
};
const dbfs = (v) => 20 * Math.log10(v || 1e-9);
const sidOptions = { sidDriver: readDriver(), renderSid };

test('buildHosted builds lantern walk', async () => {
  const r = await buildHosted(load('lantern_walk'));
  assert.deepEqual(r.errors, []);
  assert.equal(r.ok, true);
  assert.ok(r.it instanceof Uint8Array && r.it.length > 0);
  const db = dbfs(r.render.peak);
  assert.ok(db > -12 && db < 0, `peak ${db} dBFS`);
  assert.equal(r.render.truncated, false);
  assert.equal(r.render.timedOut, false);
  assert.ok(Array.isArray(r.lint.warnings) && Array.isArray(r.lint.limitations));
  assert.equal(r.admission.ok, true);
});

test('buildHosted stops a render that runs past the ceiling', async () => {
  const held = { 0: { note: 'C-5', instrument: 0, fx: 'T0F' } };
  for (let row = 1; row < 64; row++) held[row] = { fx: 'T0F' };
  const s = song({ ticks: 3, bpm: 125, patterns: [{ rows: 64, channels: [held] }] });
  const policy = { ...POLICY, maxAudioSeconds: 4 };
  const admitted = admitSong(s, { policy });
  assert.deepEqual(admitted.errors, []);
  assert.equal(admitted.ok, true);
  assert.equal(admitted.seconds, 3.84);
  const r = await buildHosted(s, { policy });
  assert.equal(r.ok, false);
  assert.equal(r.render.truncated, true);
  assert.equal(r.render.frames, 6 * 48000);
  assert.match(r.errors.join('\n'), /longer than/);
  assert.doesNotMatch(r.errors.join('\n'), /took longer than/);
});

test('buildHosted rejects silence', async () => {
  const s = song({ patterns: [{ rows: 4, channels: [{ 0: { note: 'C-5', instrument: 0, vol: 'v00' }, 3: { note: '^^' } }] }] });
  const r = await buildHosted(s);
  assert.equal(r.ok, false);
  assert.match(r.errors.join('\n'), /silent/);
});

test('renderModule retries a libopenmpt load that failed', async (t) => {
  t.after(() => setLibopenmptFactory());
  const it = (await buildHosted(song(), { render: false })).it;
  let calls = 0;
  setLibopenmptFactory(async () => { calls++; throw new Error('no wasm here'); });
  for (let i = 0; i < 2; i++) {
    await assert.rejects(renderModule(it, { rate: 8000, maxFrames: 8000 }),
      (e) => e instanceof RenderError && e.code === 'init' && /no wasm here/.test(e.message));
  }
  assert.equal(calls, 2, 'the rejected load is not cached');
  setLibopenmptFactory(); // the real build again
  const r = await renderModule(it, { rate: 8000, maxFrames: 8000 * 10 });
  assert.ok(r.frames > 0);
});

test('renderModule refuses a rate outside 8000-192000 and buildHosted refuses a rate outside the policy', async (t) => {
  const it = (await buildHosted(song(), { render: false })).it;
  assert.ok(it.length > 0);
  for (const rate of [4000, 200000, 44100.5, NaN]) {
    await assert.rejects(renderModule(it, { rate, maxFrames: 48000 }), (e) => e instanceof RenderError && e.code === 'rate', String(rate));
  }
  await assert.rejects(renderModule(it, { rate: 48000 }), (e) => e instanceof RenderError && e.code === 'maxFrames');
  const ok = await renderModule(it, { rate: 8000, maxFrames: 8000 * 10 });
  assert.ok(ok.frames > 0 && ok.frames < 8000 * 10);
  assert.equal(ok.left.length, ok.frames);
  assert.equal(ok.right.length, ok.frames);
  const r = await buildHosted(song(), { rate: 32000 });
  assert.equal(r.ok, false);
  assert.match(r.errors.join('\n'), /rate/);
  const dir = tmpDir(t, 'cozy-rate-');
  const file = path.join(dir, 'tiny.it');
  fs.writeFileSync(file, it);
  const cli = spawnSync(process.execPath, [path.join(ROOT_DIR, 'tools/render.js'), file, '--stats-only', '--rate', '32000'], { encoding: 'utf8', timeout: 20000 });
  assert.equal(cli.status, 0, cli.stderr);
  assert.match(cli.stdout, /@ 32000Hz/);
});

test('renderModule stops at its deadline and leaves the arrays at maxFrames', async () => {
  const it = (await buildHosted(load('lantern_walk'), { render: false })).it;
  const r = await renderModule(it, { rate: 48000, maxFrames: 48000 * 60, deadlineMs: 0 });
  assert.equal(r.timedOut, true);
  assert.ok(r.frames < 48000 * 60);
  assert.equal(r.left.buffer.byteLength, 4 * 48000 * 60, 'allocated once at maxFrames');
});

const hostedCli = path.join(ROOT_DIR, 'tools/hosted-build-cli.js');

test('the CLI refuses an asset whose file does not match its manifest hash', async (t) => {
  const dir = tmpDir(t);
  const bytes = wavBytes(2000);
  fs.mkdirSync(path.join(dir, 'assets'));
  fs.writeFileSync(path.join(dir, 'assets', 'take.wav'), bytes);
  const songFile = path.join(dir, 'song.json');
  fs.writeFileSync(songFile, JSON.stringify(song({ samples: [{ name: 'take', asset: 'take', loop: 'cycle' }] })));
  const manifest = (sha256) => fs.writeFileSync(path.join(dir, 'assets', 'assets.json'), JSON.stringify({ take: { sha256, file: 'take.wav' } }));
  const run = (out) => spawnSync(process.execPath, [hostedCli, songFile, '--assets', path.join(dir, 'assets'), '--out', path.join(dir, out)], { encoding: 'utf8', timeout: 60000 });

  manifest('0'.repeat(64));
  const bad = run('bad');
  assert.notEqual(bad.status, 0);
  assert.match(bad.stderr, /sha256|hash/i);
  assert.equal(fs.existsSync(path.join(dir, 'bad', 'song.it')), false);

  manifest(await sha256Hex(bytes));
  const good = run('good');
  assert.equal(good.status, 0, good.stderr);
  for (const f of ['song.it', 'song.wav', 'lint.json', 'report.json']) assert.ok(fs.existsSync(path.join(dir, 'good', f)), f);
  const report = JSON.parse(fs.readFileSync(path.join(dir, 'good', 'report.json'), 'utf8'));
  assert.equal(report.ok, true);
  assert.deepEqual(report.errors, []);
  assert.equal(report.admission.ok, true);
  assert.ok(report.stats.peak > 0);
  assert.equal(readWavHeaderRate(fs.readFileSync(path.join(dir, 'good', 'song.wav'))), 48000);

  // A manifest file may not leave the asset directory.
  fs.writeFileSync(path.join(dir, 'assets', 'assets.json'), JSON.stringify({ take: { sha256: await sha256Hex(bytes), file: '../song.json' } }));
  const escape = run('escape');
  assert.notEqual(escape.status, 0);
  assert.match(escape.stderr, /outside/);
});
const readWavHeaderRate = (b) => b.readUInt32LE(24);

test('the CLI renders a recipe, with assets, and reports the route in report.json', async (t) => {
  const dir = tmpDir(t);
  const bytes = wavBytes(2000);
  fs.mkdirSync(path.join(dir, 'assets'));
  fs.writeFileSync(path.join(dir, 'assets', 'take.wav'), bytes);
  fs.writeFileSync(path.join(dir, 'assets', 'assets.json'), JSON.stringify({ take: { sha256: await sha256Hex(bytes), file: 'take.wav' } }));
  // Two one-pattern sections; b is the order list's last with no jump, so a ring-out flows into empty rows.
  const cell = (note) => ({ 0: { note, instrument: 0 }, 3: { note: '^^' } });
  const songFile = path.join(dir, 'song.json');
  fs.writeFileSync(songFile, JSON.stringify(song({ samples: [{ name: 'take', asset: 'take', loop: 'cycle' }],
    patterns: [{ rows: 4, channels: [cell('C-5')] }, { rows: 4, channels: [cell('G-5')] }], order: [0, 1],
    adaptive: { layers: [{ name: 'bed', channels: [0], above: 0 }], sections: { a: [0, 0], b: [1, 1] }, loop: 'a' } })));
  const run = (out, recipe) => spawnSync(process.execPath, [hostedCli, songFile, '--assets', path.join(dir, 'assets'), '--out', path.join(dir, out), '--recipe', recipe],
    { encoding: 'utf8', timeout: 60000 });
  const recipe = { id: 'route-v1', steps: [{ section: 'a', repeats: 1, intensity: 1 }, { section: 'b', repeats: 1, intensity: 0.5 }], ending: 'ring-out', tailSeconds: 1 };

  const good = run('route', JSON.stringify(recipe));
  assert.equal(good.status, 0, good.stderr);
  const report = JSON.parse(fs.readFileSync(path.join(dir, 'route', 'report.json'), 'utf8'));
  assert.equal(report.ok, true);
  assert.deepEqual(report.recipe, { ...recipe, rate: 48000 }, 'the rate defaults to --rate');
  assert.deepEqual(report.stats.switches.map((s) => s.section), ['a', 'b']);
  assert.equal(report.stats.switches[0].frame, 0);
  assert.ok(report.stats.switches[1].frame > 0);
  assert.equal(report.stats.tailPath, 'empty-rows');
  assert.ok(report.stats.tailFrames > 0);
  assert.ok(fs.existsSync(path.join(dir, 'route', 'song.wav')), 'the route render is the wav');

  const loop = run('loop', '{"id":"loop-v1"}');
  assert.equal(loop.status, 0, loop.stderr);
  const looped = JSON.parse(fs.readFileSync(path.join(dir, 'loop', 'report.json'), 'utf8'));
  assert.ok(looped.stats.loop.endFrame > looped.stats.loop.startFrame);

  const unknown = run('unknown', JSON.stringify({ ...recipe, steps: [{ section: 'c', repeats: 1, intensity: 1 }] }));
  assert.notEqual(unknown.status, 0);
  assert.match(unknown.stderr, /c/);
  for (const bad of ['{', '[]', '{"steps":[]}']) {
    const r = run('bad', bad);
    assert.notEqual(r.status, 0, bad);
    assert.match(r.stderr, /--recipe/, bad);
  }
});

test('buildHosted builds a SID song', async (t) => {
  const dir = tmpDir(t);
  const ref = path.join(dir, 'ref.sid');
  const j = spawnSync(process.execPath, [path.join(ROOT_DIR, 'tools/json2sid.js'), path.join(ROOT_DIR, 'tests/fixtures/sid_hedgerow_reel.json'), ref], { encoding: 'utf8' });
  assert.equal(j.status, 0, j.stderr);
  const r = await buildHosted(load('sid_hedgerow_reel'), sidOptions);
  assert.deepEqual(r.errors, []);
  assert.equal(r.ok, true);
  assert.equal(r.it, undefined);
  assert.deepEqual(Buffer.from(r.sid), fs.readFileSync(ref));
  const db = dbfs(r.render.peak);
  assert.ok(db > -20 && db < 0, `peak ${db} dBFS`);
  assert.equal(r.render.railHits, 0);
  assert.equal(r.render.rate, 48000);
  assert.equal(r.render.frames, Math.round(Math.min(r.admission.seconds + 2, POLICY.maxAudioSeconds + 2) * 48000));
  assert.ok(Array.isArray(r.lint.warnings));
  // The SID path needs its driver; the renderer only when rendering.
  assert.match((await buildHosted(load('sid_hedgerow_reel'))).errors.join('\n'), /sidDriver/);
  const unrendered = await buildHosted(load('sid_hedgerow_reel'), { sidDriver: readDriver(), render: false });
  assert.equal(unrendered.ok, true);
  assert.equal(unrendered.render, null);
  assert.match((await buildHosted(load('sid_hedgerow_reel'), { ...sidOptions, model: '6582' })).errors.join('\n'), /model/);
});

test('buildHosted refuses oversized SID data', async () => {
  const r = await buildHosted(load('sid_hedgerow_reel'), { ...sidOptions, policy: { ...POLICY, maxSidBytes: 256 } });
  assert.equal(r.ok, false);
  assert.match(r.errors.join('\n'), /SID data/);
  assert.equal(r.render, null);
});

test('buildHosted reports what the SID compiler warns about in its lint', async () => {
  // 150 BPM at 4 ticks is 3.33 frames a row; D, S and Q have no driver effect; C-0 and B-9 are
  // outside the driver's notes; B09 names no order. json2sid prints all of these.
  const song = {
    title: 'warned', bpm: 150, ticks: 4, sid: {}, order: [0],
    samples: [{ name: 'lead', sid: { adsr: [0, 0, 15, 0], wave: ['saw'] } }],
    patterns: [{ rows: 8, channels: [
      { 0: { note: 'C-0', instrument: 0, fx: 'D0F' }, 2: { note: 'B-9', fx: 'SD2' }, 4: { note: 'C-5', fx: 'Q03' }, 6: { fx: 'B09' } }, {}, {},
    ] }],
  };
  const compiled = compileSid(song, { driver: readDriver() });
  assert.ok(compiled.warnings.size >= 5, [...compiled.warnings.keys()].join('\n'));
  const r = await buildHosted(song, { sidDriver: readDriver(), render: false });
  assert.deepEqual(r.errors, []);
  const messages = r.lint.warnings.map((w) => w.message);
  for (const [m, n] of compiled.warnings) {
    assert.ok(r.lint.warnings.some((w) => w.code === 'sid-compile' && w.message === m && w.count === n), `missing: ${m}`);
  }
  assert.ok(messages.some((m) => /plays at 3 \(167 BPM\)/.test(m)), messages.join('\n'));
  // The admission report keeps its own warnings: the lint is a copy.
  assert.ok(!r.admission.report.warnings.some((w) => w.code === 'sid-compile'));
});

const hedgerow = () => compileSid(load('sid_hedgerow_reel'), { driver: readDriver() });

test('renderSidPcm honours rate and deadline', async () => {
  const { psid, org } = hedgerow();
  const w = await loadCrsid();
  const r = renderSidPcm(w, psid, org, { seconds: 2.5, rate: 22050 });
  assert.equal(r.frames, Math.round(2.5 * 22050));
  assert.equal(r.left.length, r.frames);
  assert.equal(r.timedOut, false);
  // The same tune at 44.1 kHz has the same length in seconds.
  assert.equal(renderSidPcm(w, psid, org, { seconds: 2.5, rate: 44100 }).frames, Math.round(2.5 * 44100));
  const slow = renderSidPcm(w, psid, org, { seconds: 60, rate: 48000, deadlineMs: 1 });
  assert.equal(slow.timedOut, true);
  assert.ok(slow.frames < 60 * 48000);
  assert.throws(() => renderSidPcm(w, psid, org, { seconds: 1, rate: 32000 }), /rate/);
});

test('buildHosted reports a SID render timeout', async () => {
  const r = await buildHosted(load('sid_hedgerow_reel'), { ...sidOptions, policy: { ...POLICY, maxRenderWallMs: 1 } });
  assert.equal(r.ok, false);
  assert.equal(r.render.timedOut, true);
  assert.match(r.errors.join('\n'), /took longer than/);
});

// All three voices on one sawtooth at full volume, through the low- and band-pass filter with
// the resonance up and the cutoff low: the sum rings past the output range and cRSID clamps.
// (One voice alone peaks near -0.8 dBFS in cRSID at any filter setting: it never reaches the rails.)
const voice = (v) => {
  const r = (n) => `$${(0xd400 + 7 * v + n).toString(16)}`;
  return `        lda #$10\n        sta ${r(1)}\n        lda #$08\n        sta ${r(3)}\n        lda #$f0\n        sta ${r(6)}\n        lda #$21\n        sta ${r(4)}\n`;
};
const RAIL_TUNE = `
        .org $1000
        jmp init
        jmp play
init:   ldx #$18
        lda #0
@clr:   sta $d400,x
        dex
        bpl @clr
${[0, 1, 2].map(voice).join('')}
        lda #$08
        sta $d416
        lda #$f7
        sta $d417
        lda #$3f
        sta $d418
play:   rts
`;

test('renderSidPcm counts rail hits', async () => {
  const w = await loadCrsid();
  const loud = psidFile(new Uint8Array(assemble(RAIL_TUNE).bytes), 0x1000, {});
  const rail = renderSidPcm(w, loud, 0x1000, { seconds: 1, rate: 44100 });
  assert.ok(rail.railHits > 0, `${rail.railHits} rail hits`);
  const { psid, org } = hedgerow();
  assert.equal(renderSidPcm(w, psid, org, { seconds: 20, rate: 48000 }).railHits, 0);
});

// ---- Preview compile and sample resolution (player/compile.js, worker, client) ----
import { compileSong, resolvePreviewSample, handlePreviewMessage, previewTransfer, prgFromPsid, estimateSeconds } from '../player/compile.js';
import { createPreviewCompiler } from '../player/preview-client.js';
import { DRIVER_FILES } from '../tools/sid-compile.js';

// The site as public mode sees it: the repo at http://localhost/, with a log of fetched URLs.
const siteFetch = (log = []) => Object.assign(async (url) => {
  const u = new URL(url);
  log.push(u.href);
  const file = path.join(ROOT_DIR, decodeURIComponent(u.pathname));
  if (u.origin !== 'http://localhost' || !fs.existsSync(file)) return { ok: false, status: 404 };
  const bytes = fs.readFileSync(file);
  return { ok: true, status: 200, text: async () => bytes.toString('utf8'),
    arrayBuffer: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.length) };
}, { log });
const publicOptions = (fetch = siteFetch()) => ({ mode: 'public', fetchBase: 'http://localhost/', fetch });
const cliBytes = (t, tool, song, ext) => {
  const out = path.join(tmpDir(t, 'cozy-preview-'), `out.${ext}`);
  const file = [path.join(ROOT_DIR, 'songs', `${song}.json`), path.join(ROOT_DIR, 'tests', 'fixtures', `${song}.json`)].find((f) => fs.existsSync(f));
  const r = spawnSync(process.execPath, [path.join(ROOT_DIR, 'tools', tool), file, out], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  return new Uint8Array(fs.readFileSync(out));
};

test('compileSong in public mode builds lantern walk byte-equal to json2it', async (t) => {
  const r = await compileSong(load('lantern_walk'), publicOptions());
  assert.deepEqual(r.errors, []);
  assert.equal(r.ok, true);
  assert.equal(r.sid, null);
  assert.ok(r.it instanceof Uint8Array);
  assert.deepEqual(r.it, cliBytes(t, 'json2it.js', 'lantern_walk', 'it'));
});

test('compileSong in hosted mode admits and builds lantern walk', async () => {
  const r = await compileSong(load('lantern_walk'), { mode: 'hosted' });
  assert.deepEqual(r.errors, []);
  assert.equal(r.ok, true);
  const built = await buildHosted(load('lantern_walk'), { render: false });
  assert.deepEqual(r.it, built.it, 'the same module the hosted build makes');
});

test('compileSong in hosted mode refuses a file sample with the admission error', async () => {
  const s = load('lantern_walk');
  s.samples[0] = { name: 'x', file: 'library/samples/x.wav' };
  const r = await compileSong(s, { mode: 'hosted' });
  assert.equal(r.ok, false);
  assert.equal(r.it, null);
  assert.match(r.errors.join('\n'), /samples\[0\]: hosted songs use synth or asset samples/);
});

test('compileSong in public mode builds a SID song byte-equal to json2sid, with compileSid\'s fields', async (t) => {
  const fetch = siteFetch();
  const r = await compileSong(load('sid_hedgerow_reel'), publicOptions(fetch));
  assert.deepEqual(r.errors, []);
  assert.equal(r.ok, true);
  assert.equal(r.it, null);
  assert.deepEqual(r.sid.psid, cliBytes(t, 'json2sid.js', 'sid_hedgerow_reel', 'sid'));
  const driver = DRIVER_FILES.map((f) => fs.readFileSync(path.join(ROOT_DIR, 'sid', f), 'utf8')).join('\n');
  const ref = compileSid(load('sid_hedgerow_reel'), { driver });
  assert.deepEqual(Object.keys(r.sid).sort(), ['orderMap', 'org', 'psid', 'stats', 'warnings']);
  assert.equal(r.sid.org, ref.org);
  assert.deepEqual(r.sid.orderMap, ref.orderMap);
  assert.deepEqual(r.sid.stats, ref.stats);
  assert.deepEqual(r.sid.warnings, ref.warnings);
  assert.deepEqual(prgFromPsid(r.sid.psid), ref.prg, 'the .prg the player downloads');
  assert.deepEqual(fetch.log, DRIVER_FILES.map((f) => `http://localhost/sid/${f}`), 'the driver comes from /sid/');
});

test('compileSong in hosted mode builds a SID song from options.sidDriver, and needs it', async () => {
  const fetch = siteFetch();
  const r = await compileSong(load('sid_hedgerow_reel'), { mode: 'hosted', sidDriver: readDriver(), fetch });
  assert.deepEqual(r.errors, []);
  assert.deepEqual(r.sid.psid, compileSid(load('sid_hedgerow_reel'), { driver: readDriver() }).psid);
  assert.deepEqual(fetch.log, [], 'hosted mode fetches nothing');
  const missing = await compileSong(load('sid_hedgerow_reel'), { mode: 'hosted' });
  assert.equal(missing.ok, false);
  assert.match(missing.errors.join('\n'), /options\.sidDriver/);
  const synthSample = load('sid_hedgerow_reel');
  synthSample.samples[0] = { name: 'tone', synth: { wave: 'sine' } };
  assert.match((await compileSong(synthSample, { mode: 'hosted', sidDriver: readDriver() })).errors.join('\n'), /SID songs use sid instruments/);
});

test('the worker protocol keeps every field through a structured clone', async () => {
  const ctx = { cache: new Map() };
  const sidReply = await handlePreviewMessage({ id: 7, op: 'compile', json: load('sid_hedgerow_reel'), options: { mode: 'hosted', sidDriver: readDriver() } }, ctx);
  const ref = compileSid(load('sid_hedgerow_reel'), { driver: readDriver() });
  const transfer = previewTransfer(sidReply);
  assert.deepEqual(transfer, [sidReply.sid.psid.buffer]);
  const sid = structuredClone(sidReply, { transfer });
  assert.equal(sidReply.sid.psid.byteLength, 0, 'the PSID buffer was transferred');
  assert.deepEqual([sid.id, sid.ok, sid.errors, sid.it], [7, true, [], undefined]);
  assert.deepEqual(sid.sid, { psid: ref.psid, org: ref.org, orderMap: ref.orderMap, stats: ref.stats, warnings: ref.warnings });
  assert.ok(sid.sid.warnings instanceof Map);

  const itReply = await handlePreviewMessage({ id: 8, op: 'compile', json: load('lantern_walk'), options: { mode: 'hosted' } }, ctx);
  const it = structuredClone(itReply, { transfer: previewTransfer(itReply) });
  assert.deepEqual([it.id, it.ok, it.sid], [8, true, undefined]);
  assert.deepEqual(it.it, (await compileSong(load('lantern_walk'), { mode: 'hosted' })).it);

  const def = { name: 'sq', synth: { wave: 'square' }, volume: 30 };
  const sampleReply = await handlePreviewMessage({ id: 9, op: 'sample', def, options: { mode: 'hosted' } }, ctx);
  const sample = structuredClone(sampleReply, { transfer: previewTransfer(sampleReply) });
  assert.equal(sample.ok, true);
  assert.deepEqual({ ...sample.sample, channels: sample.sample.channels.map((c) => [...c]) },
    { ...resolveSample(def), channels: resolveSample(def).channels.map((c) => [...c]) });

  const bad = await handlePreviewMessage({ id: 10, op: 'sample', def: { file: 'x.wav' }, options: { mode: 'hosted' } }, ctx);
  assert.deepEqual([bad.id, bad.ok], [10, false]);
  assert.match(bad.errors.join('\n'), /hosted songs use synth or asset samples/);
  const unknown = await handlePreviewMessage({ id: 11, op: 'play', options: {} }, ctx);
  assert.match(unknown.errors.join('\n'), /unknown preview op/);
});

test('compileSong in public mode reports an unreachable file sample like the player', async () => {
  const s = load('lantern_walk');
  s.samples[1] = { name: 'gone', file: 'library/samples/missing.wav' };
  const r = await compileSong(s, publicOptions());
  assert.equal(r.ok, false);
  assert.equal(r.it, null);
  assert.deepEqual(r.errors, ['fetch failed: library/samples/missing.wav']);
});

test('resolvePreviewSample in public mode reads same-site files and refuses other hosts', async () => {
  const wav = wavBytes(300);
  const fetch = async (url) => (String(url) === 'http://localhost/take.wav'
    ? { ok: true, arrayBuffer: async () => wav.buffer.slice(0) } : { ok: false, status: 404 });
  const opts = { mode: 'public', fetchBase: 'http://localhost/', fetch };
  const s = await resolvePreviewSample({ file: '/take.wav', loop: 'cycle', volume: 20 }, opts);
  assert.equal(s.name, 'take.wav');
  assert.equal(s.channels[0].length, 300);
  assert.deepEqual(s.loop, { start: 0, end: 300 });
  assert.equal(s.c5speed, Math.round(300 * 261.6256));
  assert.equal(s.volume, 20);
  await assert.rejects(resolvePreviewSample({ file: 'https://example.com/x.wav' }, opts), /sample outside this site: https:\/\/example\.com\/x\.wav/);
  const raw = await resolvePreviewSample({ name: 'raw', samplerate: 8000, channels: [[0, 0.5]] }, opts);
  assert.deepEqual(raw.channels, [[0, 0.5]]);
  const cache = new Map();
  const a = await resolvePreviewSample({ synth: { wave: 'sine' } }, { ...opts, cache });
  assert.equal(await resolvePreviewSample({ synth: { wave: 'sine' } }, { ...opts, cache }), a, 'the cache returns the resolved sample');
});

test('resolvePreviewSample in hosted mode refuses a huge ensemble before synthesizing', async () => {
  const big = { synth: { wave: 'ensemble', cycle: 1024, periods: 2048, source: 'saw' } };
  const policy = { ...POLICY, maxSampleBytes16: 1_000_000 };
  const t0 = performance.now();
  await assert.rejects(resolvePreviewSample(big, { mode: 'hosted', policy }), /4194304 bytes as 16-bit PCM \(limit 1000000\)/);
  assert.ok(performance.now() - t0 < 200, 'refused without synthesizing');
  await assert.rejects(resolvePreviewSample({ synth: { wave: 'noise', seconds: 1e308 } }, { mode: 'hosted' }), /16-bit PCM/);
  await assert.rejects(resolvePreviewSample({ file: 'library/x.wav' }, { mode: 'hosted' }), /hosted songs use synth or asset samples/);
  const assets = await assetMap(wavBytes(200));
  assert.equal((await resolvePreviewSample({ asset: 'take' }, { mode: 'hosted', assets })).channels[0].length, 200);
});

// A Worker stand-in that answers through the real protocol handler, in this process.
function loopbackWorkers({ silent = false, failPosts = 0 } = {}) {
  const workers = [];
  class LoopbackWorker {
    constructor(url, options) { Object.assign(this, { url, options, terminated: false, posted: [] }); workers.push(this); }
    postMessage(msg) {
      if (failPosts > 0) { failPosts--; throw new DOMException('function could not be cloned', 'DataCloneError'); }
      this.posted.push(msg);
      if (silent) return;
      handlePreviewMessage(structuredClone(msg), { cache: new Map() }).then((res) => {
        if (!this.terminated) this.onmessage?.({ data: structuredClone(res, { transfer: previewTransfer(res) }) });
      });
    }
    terminate() { this.terminated = true; }
  }
  return { workers, createWorker: (url, options) => new LoopbackWorker(url, options) };
}

test('createPreviewCompiler compiles and resolves samples through a module worker', async () => {
  const { workers, createWorker } = loopbackWorkers();
  const preview = createPreviewCompiler({ workerUrl: 'http://localhost/player/preview-worker.js', createWorker });
  assert.equal(workers.length, 0, 'the worker starts on first use');
  const r = await preview.compile(load('lantern_walk'), { mode: 'hosted' });
  assert.equal(r.ok, true);
  assert.deepEqual(r.it, (await compileSong(load('lantern_walk'), { mode: 'hosted' })).it);
  const s = await preview.compile(load('sid_hedgerow_reel'), { mode: 'hosted', sidDriver: readDriver() });
  assert.equal(s.sid.org, 0x1000);
  const refused = await preview.compile(song({ samples: [{ file: 'x.wav' }] }), { mode: 'hosted' });
  assert.equal(refused.ok, false);
  assert.match(refused.errors.join('\n'), /hosted songs use synth or asset samples/);
  const sample = await preview.sample({ synth: { wave: 'square' } }, { mode: 'hosted' });
  assert.equal(sample.channels.length, 1);
  await assert.rejects(preview.sample({ file: 'x.wav' }, { mode: 'hosted' }), /hosted songs use synth or asset samples/);
  assert.equal(workers.length, 1, 'one worker serves every request');
  assert.deepEqual([workers[0].url, workers[0].options], ['http://localhost/player/preview-worker.js', { type: 'module' }]);
  assert.deepEqual(workers[0].posted.map((m) => [m.op, typeof m.id]), [['compile', 'number'], ['compile', 'number'], ['compile', 'number'], ['sample', 'number'], ['sample', 'number']]);
  preview.dispose();
  assert.equal(workers[0].terminated, true);
});

test('createPreviewCompiler terminates a worker that runs past the timeout and starts a fresh one', async () => {
  const silent = loopbackWorkers({ silent: true });
  const preview = createPreviewCompiler({ timeoutMs: 30, createWorker: silent.createWorker });
  const first = preview.compile(load('lantern_walk'), { mode: 'hosted' });
  const second = preview.sample({ synth: { wave: 'sine' } }, { mode: 'hosted' });
  await assert.rejects(first, /preview compile timed out/);
  assert.equal(silent.workers[0].terminated, true);
  // The request waiting behind it goes to a fresh worker, on its own clock.
  await assert.rejects(second, /preview sample timed out/);
  assert.equal(silent.workers.length, 2);
  assert.equal(silent.workers[1].terminated, true);
  const third = preview.compile(load('lantern_walk'), { mode: 'hosted' });
  assert.equal(silent.workers.length, 3, 'the next call starts a fresh worker');
  assert.equal(silent.workers[2].terminated, false);
  await assert.rejects(third, /timed out/);

  // A worker that fails to load or throws rejects what it holds; the next call restarts it.
  const { workers, createWorker } = loopbackWorkers({ silent: true });
  const broken = createPreviewCompiler({ createWorker });
  const pending = broken.compile(load('lantern_walk'), { mode: 'hosted' });
  workers[0].onerror({ message: 'SyntaxError: bad module' });
  await assert.rejects(pending, /preview worker failed: SyntaxError: bad module/);
  assert.equal(workers[0].terminated, true);
  void broken.compile(load('lantern_walk'), { mode: 'hosted' }).catch(() => {});
  assert.equal(workers.length, 2);
  broken.dispose();
});

test('createPreviewCompiler: a request that cannot be posted rejects alone and leaves the worker running', async () => {
  const { workers, createWorker } = loopbackWorkers({ failPosts: 1 });
  const preview = createPreviewCompiler({ timeoutMs: 40, createWorker });
  const bad = preview.compile(load('lantern_walk'), { mode: 'hosted', fetch: () => {} });
  const good = preview.sample({ synth: { wave: 'sine' } }, { mode: 'hosted' });
  await assert.rejects(bad, (e) => e.name === 'DataCloneError' && /could not be cloned/.test(e.message));
  assert.equal((await good).channels.length, 1, 'a concurrent request still succeeds');
  await new Promise((resolve) => setTimeout(resolve, 80)); // past timeoutMs
  assert.equal(workers.length, 1);
  assert.equal(workers[0].terminated, false, 'no stale timer terminated the worker');
  assert.equal((await preview.compile(load('lantern_walk'), { mode: 'hosted' })).ok, true, 'a later request succeeds');
  assert.equal(workers.length, 1);
  preview.dispose();
});

// ---- milestone 2 carry-overs ----
test('compileSong in public mode bounds synthesized sample data before synthesizing', async () => {
  // A ?song= URL can name any JSON: a legacy noise of 10,000 seconds would be 441 MB of PCM.
  const t0 = performance.now();
  const huge = await compileSong(song({ samples: [{ name: 'n', synth: { wave: 'noise', seconds: 10_000 } }] }), publicOptions());
  assert.equal(huge.ok, false);
  assert.match(huge.errors.join('\n'), /^samples\[0\]: sample data is 441000000 bytes as 16-bit PCM \(limit 67108864\)/);
  assert.ok(performance.now() - t0 < 200, 'refused without synthesizing');
  // The bound counts the whole song, not one sample at a time.
  const two = song({ samples: [{ name: 'a', synth: { wave: 'noise', seconds: 10 } }, { name: 'b', synth: { wave: 'noise', seconds: 10 } }] });
  const total = await compileSong(two, { ...publicOptions(), maxSampleBytes16: 600_000 });
  assert.match(total.errors.join('\n'), /^samples: 882000 bytes of sample data as 16-bit PCM \(limit 600000 in the public player\)/);
  await assert.rejects(resolvePreviewSample({ synth: { wave: 'noise', seconds: 1e308 } }, publicOptions()), /16-bit PCM/);
  assert.equal((await compileSong(auditionModule('sound_library'), publicOptions())).ok, true, 'the sound library audition still compiles');
});

test('compileSong estimates an IT song\'s duration; SID songs and refused songs have none', async () => {
  const pub = await compileSong(load('lantern_walk'), publicOptions());
  const expected = analyzeSongCore(load('lantern_walk')).metrics.seconds;
  assert.ok(expected > 10);
  assert.equal(pub.seconds, expected);
  // Songs with B and C jumps too: lint follows them, the duration stays the order list.
  for (const [name, s] of [['sound_library', auditionModule('sound_library')], ...['night_bus', 'siege_engine', 'siege_to_night'].map((n) => [n, load(n)])])
    assert.ok(Math.abs(estimateSeconds(s) - analyzeSongCore(s).metrics.seconds) < 0.01, `${name}: the analysis's timing`);
  // A long, wide song: the estimate is quick where the full analysis is not.
  const channels = Array.from({ length: 64 }, (_, i) => ({ 0: { note: i % 2 ? 'C#5' : 'C-5', instrument: 0 } }));
  const t0 = performance.now();
  const long = await compileSong(song({ patterns: [{ rows: 64, channels }], order: Array(1000).fill(0) }), publicOptions());
  assert.equal(long.ok, true);
  assert.equal(long.seconds, 64_000 * 6 * 2.5 / 125); // song() plays at 125 BPM
  assert.ok(performance.now() - t0 < 2000, `took ${performance.now() - t0} ms`);
  const hosted = await compileSong(load('lantern_walk'), { mode: 'hosted' });
  assert.equal(hosted.seconds, expected, 'hosted mode reports admission\'s figure');
  const sid = await compileSong(load('sid_hedgerow_reel'), publicOptions());
  assert.equal(sid.ok, true);
  assert.equal(sid.seconds, analyzeSongCore(load('sid_hedgerow_reel')).metrics.seconds, 'a SID song is timed as the analysis times it');
  const refused = await compileSong(song({ samples: [{ file: 'x.wav' }] }), { mode: 'hosted' });
  assert.equal(refused.seconds, null);
  const reply = await handlePreviewMessage({ id: 1, op: 'compile', json: load('lantern_walk'), options: publicOptions() }, { cache: new Map() });
  assert.equal(reply.seconds, expected, 'the worker reply carries it');
});

test('estimateSeconds times SID songs as the analysis does: whole PAL frames, and sid.speed ignores A and T', () => {
  const PAL_FPS = 985248 / 19656;
  // The estimate sums rows, the analysis ticks: both round to milliseconds.
  const same = (s, label) => {
    const a = analyzeSongCore(s), e = estimateSeconds(s);
    assert.deepEqual(a.errors, [], label);
    assert.ok(Math.abs(e - a.metrics.seconds) <= 0.001 + 1e-9, `${label}: estimate ${e} s, analysis ${a.metrics.seconds} s`);
    return e;
  };
  const near = (actual, expected, label) => assert.ok(Math.abs(actual - expected) < 0.002, `${label}: ${actual} s, expected ${expected} s`);
  const voice = (rows, ch0, extra = {}) => ({
    title: 'sid', bpm: 125, ticks: 6, sid: {}, order: [0], ...extra,
    samples: [{ name: 'pulse', sid: { adsr: [0, 0, 15, 0], wave: ['pulse'], pulse: { width: 2048 } } }],
    patterns: [{ rows, channels: [ch0, {}, {}] }],
  });
  // sid.speed: 2 frames a row whatever A and T say.
  const fixed = voice(64, { 0: { note: 'C-5', instrument: 0, fx: 'AFF' }, 4: { note: 'D-5', fx: 'T20' } });
  fixed.sid.speed = 2;
  near(same(fixed, 'sid.speed'), 64 * 2 / PAL_FPS, 'sid.speed');
  // Without it A and T set the frames a row: speed 3 at 125 BPM is 3 frames, at 150 BPM 2.5, rounded to 3.
  const fx = voice(32, { 0: { note: 'C-5', instrument: 0, fx: 'A03' }, 16: { fx: 'T96' } });
  near(same(fx, 'A and T'), 32 * 3 / PAL_FPS, 'A and T');
  // funktempo: speed 4 at 150 BPM plays 4+3 frames.
  const funk = voice(16, { 0: { note: 'C-5', instrument: 0 } }, { bpm: 150, ticks: 4, sid: { funktempo: true } });
  near(same(funk, 'funktempo'), 8 * 7 / PAL_FPS, 'funktempo');
  // No bpm: 120, so 12 ticks are 12.5 frames, played as 13.
  const bare = voice(8, { 0: { note: 'C-5', instrument: 0 } }, { ticks: 12 });
  delete bare.bpm;
  near(same(bare, 'no bpm'), 8 * 13 / PAL_FPS, 'no bpm');
  // A forward B passes over order 1: its A01 does not count; order 2's A03 does.
  const jump = voice(4, { 0: { note: 'C-5', instrument: 0, fx: 'B02' } });
  jump.patterns.push({ rows: 4, channels: [{ 0: { fx: 'A01' } }, {}, {}] }, { rows: 16, channels: [{ 0: { note: 'D-5', fx: 'A03' } }, {}, {}] });
  jump.order = [0, 1, 2];
  near(same(jump, 'B'), (8 * 6 + 16 * 3) / PAL_FPS, 'B');
  // The compiler drops a SID B to no such order, so the A40 after it plays.
  near(same(voice(16, { 0: { note: 'C-5', instrument: 0, fx: 'B09' }, 1: { fx: 'A40' } }), 'B past the end'), (6 + 15 * 64) / PAL_FPS, 'B past the end');
  // IT songs: a C enters the next order at its row, so an A before that row is skipped.
  const it = { title: 'it', bpm: 125, ticks: 6, order: [0, 1], samples: [{ name: 'lead', synth: { wave: 'square' } }],
    patterns: [{ rows: 8, channels: [{ 0: { note: 'C-5', instrument: 0, fx: 'C02' }, 1: { fx: 'A01' } }] },
      { rows: 64, channels: [{ 0: { note: 'D-5', instrument: 0, fx: 'A01' } }] }] };
  it.patterns[1].channels[0][2] = { fx: 'A03' };
  assert.equal(same(it, 'IT C'), +((10 * 6 + 62 * 3) * 2.5 / 125).toFixed(3));
  // The SID fixture, a whole tune.
  same(load('sid_hedgerow_reel'), 'sid_hedgerow_reel');
});

test('resolveHostedSample refuses a loop outside a synthesized sample', async () => {
  const def = { name: 'x', synth: { wave: 'sine' }, loop: { start: 0, end: 100_000 } };
  await assert.rejects(resolveHostedSample(def, {}), /loop 0\.\.100000 lies outside the synthesized sample \(256 frames\)/);
  await assert.rejects(resolveHostedSample({ ...def, loop: undefined, susloop: { start: 300, end: 200 } }, {}), /susloop 300\.\.200 lies outside/);
});

test('a disposed preview compiler stays disposed', async () => {
  const { workers, createWorker } = loopbackWorkers();
  const preview = createPreviewCompiler({ createWorker });
  assert.equal((await preview.compile(load('lantern_walk'), { mode: 'hosted' })).ok, true);
  preview.dispose();
  await assert.rejects(preview.compile(load('lantern_walk'), { mode: 'hosted' }), /disposed/);
  await assert.rejects(preview.sample({ synth: { wave: 'sine' } }, { mode: 'hosted' }), /disposed/);
  assert.equal(workers.length, 1, 'no new worker after dispose');
});

test('the CLI refuses an asset that is a symlink out of the asset directory', async (t) => {
  const dir = tmpDir(t);
  const bytes = wavBytes(2000);
  fs.mkdirSync(path.join(dir, 'assets'));
  fs.writeFileSync(path.join(dir, 'outside.wav'), bytes);
  fs.symlinkSync(path.join(dir, 'outside.wav'), path.join(dir, 'assets', 'take.wav'));
  fs.writeFileSync(path.join(dir, 'assets', 'assets.json'), JSON.stringify({ take: { sha256: await sha256Hex(bytes), file: 'take.wav' } }));
  const songFile = path.join(dir, 'song.json');
  fs.writeFileSync(songFile, JSON.stringify(song({ samples: [{ name: 'take', asset: 'take', loop: 'cycle' }] })));
  const r = spawnSync(process.execPath, [hostedCli, songFile, '--assets', path.join(dir, 'assets'), '--out', path.join(dir, 'out')], { encoding: 'utf8', timeout: 60000 });
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /take\.wav is outside/);
  assert.equal(fs.existsSync(path.join(dir, 'out', 'song.it')), false);
});
