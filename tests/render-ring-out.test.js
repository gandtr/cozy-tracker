import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { buildHosted } from '../tools/hosted/build.js';
import { renderModule, RenderError } from '../tools/render-core.js';

const ROOT_DIR = fileURLToPath(new URL('../', import.meta.url));
const sine = { name: 'tone', synth: { wave: 'sine' } };
// Two channels, a note held from row 0 to the end; channel 1 plays a fresh note on the last row, so the
// last row carries a trigger of its own. 16 rows: the song is 16 * ticks * 2.5 / bpm seconds long.
const song = ({ bpm = 125, ticks = 6, rows = 16 } = {}) => ({
  title: 'ring', bpm, ticks, samples: [sine], order: [0],
  patterns: [{ rows, channels: [{ 0: { note: 'C-5', instrument: 0 } }, { [rows - 1]: { note: 'E-5', instrument: 0 } }] }],
});
const itOf = async (s) => (await buildHosted(s, { render: false })).it;
const loudest = (buf, from, to) => { let p = 0; for (let i = from; i < to; i++) p = Math.max(p, Math.abs(buf[i])); return p; };
const render = (it, opts) => renderModule(it, { maxFrames: 48000 * 600, ...opts });

test('fade stays libopenmpt\'s own end: the song plus a tenth of a second, endFrame the musical end', async () => {
  for (const rate of [48000, 44100, 22050, 8000]) {
    const it = await itOf(song());
    const r = await render(it, { rate });
    assert.equal(r.truncated, false);
    assert.equal(r.stats.tailFrames, 0);
    assert.equal(r.frames, r.stats.endFrame + Math.floor(rate / 10), `${rate} Hz`);
  }
  const r = await render(await itOf(song({ bpm: 125, ticks: 6, rows: 16 })), { rate: 48000, end: 'fade' });
  assert.equal(r.frames, 48000 * 2.02, 'a 1.92 s song renders 2.02 s today');
  assert.equal(r.stats.endFrame, 48000 * 1.92);
});

test('ring-out: the musical end is the same frame as fade, the audio before it identical, and the tail rings', async () => {
  for (const [rate, s] of [[48000, song()], [44100, song({ bpm: 133, ticks: 5 })], [22050, song({ bpm: 97, ticks: 7 })], [8000, song()]]) {
    const it = await itOf(s);
    const fade = await render(it, { rate });
    const ring = await render(it, { rate, end: 'ring-out', tailSeconds: 1.5 });
    const tail = Math.round(1.5 * rate), fadeFrames = Math.round(rate * 0.01);
    assert.equal(ring.stats.endFrame, fade.stats.endFrame, `${rate} Hz end frame`);
    assert.equal(ring.stats.tailFrames, tail);
    assert.equal(ring.frames, ring.stats.endFrame + tail + fadeFrames, 'end + tail + the 10 ms fade');
    assert.equal(ring.truncated, false);
    assert.equal(ring.timedOut, false);
    const E = ring.stats.endFrame;
    assert.deepEqual(ring.left.subarray(0, E), fade.left.subarray(0, E), `${rate} Hz: the song itself is unchanged`);
    assert.deepEqual(ring.right.subarray(0, E), fade.right.subarray(0, E));
    // The held notes keep sounding through the whole tail, level with the last row of the song.
    const before = loudest(ring.left, E - 2000, E), after = loudest(ring.left, E + 100, E + tail);
    assert.ok(before > 0.05, 'the song ends on a note');
    assert.ok(after > before * 0.8, `tail ${after} vs end ${before}`);
    for (const from of [E, E + (tail >> 1), E + tail - 500]) assert.ok(loudest(ring.left, from, from + 400) > 0.05, `sound at ${from}`);
    // The fade: a linear ramp to exact silence over the last 10 ms.
    assert.equal(Math.abs(ring.left[ring.frames - 1]), 0);
    assert.equal(Math.abs(ring.right[ring.frames - 1]), 0);
    const ramp = loudest(ring.left, ring.frames - fadeFrames, ring.frames - (fadeFrames >> 1));
    const open = loudest(ring.left, E + tail - fadeFrames, E + tail);
    assert.ok(ramp > 0 && loudest(ring.left, ring.frames - (fadeFrames >> 2), ring.frames) < open * 0.3, 'it ramps down');
    assert.ok(fade.frames <= E + Math.floor(rate / 10), 'fade renders nothing past its own 100 ms fade');
  }
});

test('ring-out: tailSeconds 0 is the song plus the 10 ms fade', async () => {
  const it = await itOf(song());
  const r = await render(it, { end: 'ring-out', tailSeconds: 0 });
  assert.equal(r.stats.tailFrames, 0);
  assert.equal(r.frames, r.stats.endFrame + 480);
});

test('ring-out: the tail holds the last row; the song does not start over (row 0 is a louder, different note)', async () => {
  const rows = 16, rate = 48000;
  const s = { title: 'nowrap', bpm: 125, ticks: 6, samples: [sine], order: [0],
    patterns: [{ rows, channels: [{ 0: { note: 'C-6', instrument: 0, vol: 'v64' }, [rows - 1]: { note: 'C-5', instrument: 0, vol: 'v16' } }] }] };
  const it = await itOf(s);
  const r = await render(it, { rate, end: 'ring-out', tailSeconds: 6 });
  const E = r.stats.endFrame, level = loudest(r.left, E - 2000, E);
  assert.ok(level > 0.01);
  assert.equal(loudest(r.left, 0, 1000) > 2.5 * level, true, 'row 0 really is louder');
  // C-5 is 523 Hz: no sample step can exceed the sine's own slope; a restart at C-6 v64 or a phase reset would.
  const slope = 2 * Math.PI * 523.25 / rate * level * 1.15;
  let steepest = 0, tailPeak = 0;
  for (let i = E; i < E + 6 * rate; i++) {
    steepest = Math.max(steepest, Math.abs(r.left[i] - r.left[i - 1]));
    tailPeak = Math.max(tailPeak, Math.abs(r.left[i]));
  }
  assert.ok(tailPeak <= level * 1.1, `tail peak ${tailPeak} vs level ${level}: no louder onset`);
  assert.ok(steepest <= slope, `steepest step ${steepest} vs sine slope ${slope}: no phase jump in the 6 s tail`);
  assert.ok(tailPeak > level * 0.9, 'and it still sounds at the end');
  assert.deepEqual(r.stats.heldEffects, []);
});

test('ring-out: the held note runs on across the end without a restart (no phase jump at endFrame)', async () => {
  const it = await itOf(song());
  const r = await render(it, { end: 'ring-out', tailSeconds: 1, solo: [0] });
  const E = r.stats.endFrame, peak = loudest(r.left, E - 2000, E);
  let step = 0;
  for (let i = E - 50; i < E + 50; i++) step = Math.max(step, Math.abs(r.left[i] - r.left[i - 1]));
  assert.ok(peak > 0.05 && step < 0.12 * peak, `step ${step} of peak ${peak}`);
});

test('ring-out: solo and mute still apply to the tail', async () => {
  const it = await itOf(song());
  const both = await render(it, { end: 'ring-out', tailSeconds: 1 });
  const solo = await render(it, { end: 'ring-out', tailSeconds: 1, solo: [0] });
  const muted = await render(it, { end: 'ring-out', tailSeconds: 1, mute: [0, 1] });
  assert.equal(solo.stats.endFrame, both.stats.endFrame);
  const E = both.stats.endFrame;
  assert.ok(loudest(solo.left, E + 100, E + 4000) > 0.02);
  assert.ok(loudest(solo.left, E + 100, E + 4000) < loudest(both.left, E + 100, E + 4000));
  assert.equal(loudest(muted.left, E, muted.frames), 0);
});

test('ring-out: a song that loops back with Bxx ends where libopenmpt ends it, and rings from there', async () => {
  const rows = 8;
  const s = { title: 'loop', bpm: 125, ticks: 6, samples: [sine], order: [0, 1],
    patterns: [{ rows, channels: [{ 0: { note: 'C-5', instrument: 0 } }] }, { rows, channels: [{ 0: { note: 'G-5', instrument: 0 }, [rows - 1]: { fx: 'B00' } }] }] };
  const it = await itOf(s);
  const fade = await render(it, { rate: 44100 });
  const ring = await render(it, { rate: 44100, end: 'ring-out', tailSeconds: 1 });
  assert.equal(ring.stats.endFrame, fade.stats.endFrame);
  const E = ring.stats.endFrame;
  assert.ok(Math.abs(E / 44100 - 16 * 6 * 2.5 / 125) < 0.1, `end ${E / 44100} s`);
  assert.ok(loudest(ring.left, E + 100, E + 44100) > 0.05);
});

test('ring-out: the frame cap and the deadline still apply', async (t) => {
  const it = await itOf(song());
  const full = await render(it, { end: 'ring-out', tailSeconds: 2 });
  const E = full.stats.endFrame;
  // The cap lands inside the song: truncated, no musical end known, nothing past the cap.
  const early = await renderModule(it, { rate: 48000, maxFrames: E - 1000, end: 'ring-out', tailSeconds: 2 });
  assert.equal(early.truncated, true);
  assert.equal(early.frames, E - 1000);
  assert.equal(early.stats.endFrame, null);
  assert.equal(early.stats.tailFrames, 0);
  // The cap lands inside the tail: the song is whole, the tail cut, and it is reported as truncated.
  const cut = await renderModule(it, { rate: 48000, maxFrames: E + 5000, end: 'ring-out', tailSeconds: 2 });
  assert.equal(cut.truncated, true);
  assert.equal(cut.frames, E + 5000);
  assert.equal(cut.stats.endFrame, E);
  assert.equal(cut.stats.tailFrames, 5000);
  assert.deepEqual(cut.left.subarray(0, E + 5000), full.left.subarray(0, E + 5000), 'the same audio as far as it goes');
  assert.equal(cut.left.buffer.byteLength, 4 * (E + 5000), 'allocated once at maxFrames');
  // A cap exactly at the end of the song leaves no room for a tail.
  const exact = await renderModule(it, { rate: 48000, maxFrames: E, end: 'ring-out', tailSeconds: 1 });
  assert.equal(exact.truncated, true);
  assert.equal(exact.frames, E);
  assert.equal(exact.stats.tailFrames, 0);
  // A tail that fits whole is not truncated even at the exact cap.
  const whole = await renderModule(it, { rate: 48000, maxFrames: E + 48000 + 480, end: 'ring-out', tailSeconds: 1 });
  assert.equal(whole.truncated, false);
  assert.equal(whole.frames, E + 48000 + 480);
  const timed = await render(it, { end: 'ring-out', tailSeconds: 2, deadlineMs: 0 });
  assert.equal(timed.timedOut, true);
  assert.equal(timed.stats.endFrame, null);
  assert.equal(timed.stats.tailFrames, 0);
  // A deadline that falls in the tail pass keeps the end it found and the tail it got (a clock that ticks once a call).
  let ticks = 0;
  const clock = t.mock.method(performance, 'now', () => ticks++);
  const late = await render(it, { end: 'ring-out', tailSeconds: 2, deadlineMs: 250 });
  clock.mock.restore();
  assert.equal(late.timedOut, true);
  assert.equal(late.stats.endFrame, E);
  assert.ok(late.stats.tailFrames > 0 && late.stats.tailFrames < 2 * 48000, `tail ${late.stats.tailFrames}`);
  assert.equal(late.frames, E + late.stats.tailFrames, 'no final fade on a cut render');
});

test('renderModule refuses an unknown end and a bad tail', async () => {
  const it = await itOf(song());
  for (const end of ['loop', '', null, 3]) {
    await assert.rejects(render(it, { end }), (e) => e instanceof RenderError && e.code === 'end', String(end));
  }
  for (const tailSeconds of [-1, NaN, Infinity, '2', null]) {
    await assert.rejects(render(it, { end: 'ring-out', tailSeconds }), (e) => e instanceof RenderError && e.code === 'tail', String(tailSeconds));
  }
  const noTail = await render(it, { end: 'ring-out' });
  assert.equal(noTail.stats.tailFrames, 0, 'tailSeconds defaults to 0');
  assert.equal((await render(it, { end: 'fade', tailSeconds: 3 })).stats.tailFrames, 0, 'fade ignores the tail');
});

test('render.js: --end ring-out --tail renders the tail, and refuses a tail without ring-out', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cozy-ring-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'ring.it');
  fs.writeFileSync(file, await itOf(song()));
  const cli = (...args) => spawnSync(process.execPath, [path.join(ROOT_DIR, 'tools/render.js'), file, ...args], { encoding: 'utf8', timeout: 30000 });
  const fade = cli('--stats-only');
  assert.equal(fade.status, 0, fade.stderr);
  assert.match(fade.stdout, /2\.02s @ 48000Hz, 96960 frames/);
  const ring = cli('--stats-only', '--end', 'ring-out', '--tail', '2');
  assert.equal(ring.status, 0, ring.stderr);
  assert.match(ring.stdout, /3\.93s @ 48000Hz, 188640 frames/, '1.92 + 2 + 0.01');
  assert.match(ring.stdout, /ring-out: the song ends at frame 92160 \(1\.920 s\), then 2\.000 s of tail/);
  const wav = path.join(dir, 'out.wav');
  assert.equal(cli(wav, '--end', 'ring-out', '--tail', '1').status, 0);
  assert.equal(fs.statSync(wav).size, 44 + (92160 + 48000 + 480) * 4);
  for (const args of [['--tail', '2'], ['--end', 'loop'], ['--end', 'ring-out', '--tail', '-1'], ['--end', 'ring-out', '--tail', 'x']]) {
    const bad = cli('--stats-only', ...args);
    assert.equal(bad.status, 1, args.join(' '));
    assert.match(bad.stderr, /--end|--tail/);
  }
});

test('ring-out works on a built demo whose song ends on its own order list', async () => {
  const it = new Uint8Array(fs.readFileSync(path.join(ROOT_DIR, 'demos/pixel_rain.it')));
  const fade = await render(it, { rate: 22050 });
  const ring = await render(it, { rate: 22050, end: 'ring-out', tailSeconds: 2 });
  assert.equal(ring.stats.endFrame, fade.stats.endFrame);
  assert.equal(ring.frames, fade.stats.endFrame + 2 * 22050 + Math.round(22050 * 0.01));
  assert.deepEqual(ring.left.subarray(0, ring.stats.endFrame), fade.left.subarray(0, ring.stats.endFrame));
});

// ---- the held row's per-tick effects ----
const kick = { name: 'kick', synth: { wave: 'kick', seconds: 0.15 } };
const lastRow = (cells, { samples = [sine], rows = 8, bpm = 125, ticks = 6 } = {}) => ({
  title: 'held', bpm, ticks, samples, order: [0],
  patterns: [{ rows, channels: cells.map((cell) => ({ 0: { note: 'C-5', instrument: 0, vol: 'v32' }, [rows - 1]: cell })) }],
});
const heldOf = async (cells, opts) => (await render(await itOf(lastRow(cells, opts)), { end: 'ring-out', tailSeconds: 0.05 })).stats.heldEffects;

test('ring-out reports the last row\'s per-tick effects, and pins what they do to the tail', async () => {
  // A retrigger on a one-shot re-fires it every tick for the whole tail: deliberately not a clean ring-out.
  const oneShot = { samples: [kick] };
  const plain = await render(await itOf(lastRow([{ note: 'C-5', instrument: 0 }], oneShot)), { end: 'ring-out', tailSeconds: 2 });
  const retrig = await render(await itOf(lastRow([{ note: 'C-5', instrument: 0, fx: 'Q02' }], oneShot)), { end: 'ring-out', tailSeconds: 2 });
  const E = plain.stats.endFrame;
  assert.deepEqual(plain.stats.heldEffects, []);
  assert.deepEqual(retrig.stats.heldEffects, [{ channel: 0, column: 'fx', effect: 'Q02' }]);
  assert.ok(loudest(plain.left, E + 48000, E + 96000) < 1e-3, 'a one-shot dies in a clean tail');
  assert.ok(loudest(retrig.left, E + 48000, E + 96000) > 0.02, 'Q02 keeps re-firing it: the pinned bad case');
});

test('heldEffects names every per-tick effect and leaves tick-0 effects out', async () => {
  const running = ['D04', 'D40', 'D00', 'K04', 'L04', 'E10', 'F10', 'E00', 'G10', 'H48', 'U48', 'I13', 'J37', 'Q02', 'R48', 'T10', 'Y48', 'P40', 'N40', 'W40'];
  const found = await heldOf(running.map((fx) => ({ fx })));
  assert.deepEqual(found.map((h) => [h.channel, h.column, h.effect]), running.map((fx, channel) => [channel, 'fx', fx]));
  const vols = ['c03', 'd03', 'e03', 'f03', 'g03', 'h03'];
  assert.deepEqual((await heldOf(vols.map((vol) => ({ vol })))).map((h) => [h.channel, h.column, h.effect]), vols.map((vol, channel) => [channel, 'vol', vol]));
  const quiet = ['D1F', 'DF1', 'EF1', 'EE1', 'FF1', 'FE1', 'T20', 'T78', 'A03', 'SC2', 'SD2', 'SE2', 'X80', 'V40', 'B00', 'C00'];
  assert.deepEqual(await heldOf(quiet.map((fx) => ({ fx }))), [], quiet.join(' '));
  assert.deepEqual(await heldOf(['a03', 'b03', 'v10', 'p20'].map((vol) => ({ vol }))), []);
});

test('heldEffects skips silenced channels, is null for fade, and the CLI warns', async (t) => {
  const s = lastRow([{ fx: 'Q02' }, { fx: 'J37' }]);
  const it = await itOf(s);
  const solo = await render(it, { end: 'ring-out', tailSeconds: 0.05, solo: [1] });
  assert.deepEqual(solo.stats.heldEffects, [{ channel: 1, column: 'fx', effect: 'J37' }]);
  assert.deepEqual((await render(it, { end: 'ring-out', tailSeconds: 0.05, mute: [0, 1] })).stats.heldEffects, []);
  // a global per-tick effect acts on every channel: reported from a silenced one too
  const global = await itOf(lastRow([{ fx: 'W04' }, { fx: 'T10' }, { fx: 'J37' }]));
  assert.deepEqual((await render(global, { end: 'ring-out', tailSeconds: 0.05, solo: [2] })).stats.heldEffects,
    [{ channel: 0, column: 'fx', effect: 'W04' }, { channel: 1, column: 'fx', effect: 'T10' }, { channel: 2, column: 'fx', effect: 'J37' }]);
  assert.equal((await render(it)).stats.heldEffects, null);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cozy-held-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'held.it');
  fs.writeFileSync(file, it);
  const cli = spawnSync(process.execPath, [path.join(ROOT_DIR, 'tools/render.js'), file, '--stats-only', '--end', 'ring-out', '--tail', '0.2'], { encoding: 'utf8', timeout: 30000 });
  assert.equal(cli.status, 0, cli.stderr);
  assert.match(cli.stderr, /per-tick effects that keep running.*Q02 on channel 0, J37 on channel 1/);
  const clean = spawnSync(process.execPath, [path.join(ROOT_DIR, 'tools/render.js'), file, '--stats-only'], { encoding: 'utf8', timeout: 30000 });
  assert.doesNotMatch(clean.stderr, /per-tick/);
});

test('a tail longer than the hold lasts is refused, not cut short silently', async () => {
  // 255 BPM, 6 ticks: a tick is 9.8 ms, so 65535 ticks hold for about 640 s.
  const it = await itOf(lastRow([{}], { bpm: 255, rows: 4 }));
  const ok = await renderModule(it, { rate: 8000, maxFrames: 8000 * 1000, end: 'ring-out', tailSeconds: 600 });
  assert.equal(ok.stats.tailFrames, 600 * 8000);
  await assert.rejects(renderModule(it, { rate: 8000, maxFrames: 8000 * 1000, end: 'ring-out', tailSeconds: 700 }),
    (e) => e instanceof RenderError && e.code === 'tail' && /held for about 6\d\d s/.test(e.message));
  // A cap below the hold is no reason to refuse: only the frames that will be rendered count.
  const capped = await renderModule(it, { rate: 8000, maxFrames: 8000 * 100, end: 'ring-out', tailSeconds: 700 });
  assert.equal(capped.truncated, true);
});
