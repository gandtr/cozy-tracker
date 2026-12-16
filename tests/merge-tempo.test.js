// Merging stateful tempo maps: each section of a merged module must play at the tempo, speed
// and level its source has there. Synthesized sources are merged, then the merged module and
// the sources are rendered silently with libopenmpt and compared row by row (its position
// report gives each row's order, row, duration, tempo and speed; the RMS of a held sine gives
// the global volume).
import test from 'node:test';
import assert from 'node:assert/strict';
import { mergeSongs, sourceEntryStates } from '../tools/merge.js';
import { resolveSample } from '../tools/resolve-sample.js';
import itwriter from '../vendor/itwriter/index.js';
import factory from '../player/vendor/chiptune3/libopenmpt.worklet.js';

const lib = await factory();
const RATE = 48000, CHUNK = 16;
const sine = { name: 'sine', synth: { wave: 'sine' } };
const held = { note: 'C-5', instrument: 0, vol: 'v64' };
const itBytes = (s) => new Uint8Array(itwriter({ ...s, samples: s.samples.map(resolveSample) }));

// Every row playback visits, in order: { o, row, sec, tempo, speed, rms }. `repeat` is
// libopenmpt's repeat count (0 plays once, stopping where the song starts to repeat itself).
function trace(song, repeat = 0) {
  const bytes = itBytes(song);
  const p = lib._malloc(bytes.length);
  lib.HEAPU8.set(bytes, p);
  const m = lib._openmpt_module_create_from_memory(p, bytes.length, 0, 0, 0);
  lib._free(p);
  lib._openmpt_module_set_repeat_count(m, repeat);
  const l = lib._malloc(CHUNK * 4), r = lib._malloc(CHUNK * 4), rows = [];
  let cur = null;
  for (let n; (n = lib._openmpt_module_read_float_stereo(m, RATE, CHUNK, l, r));) {
    const o = lib._openmpt_module_get_current_order(m), row = lib._openmpt_module_get_current_row(m);
    if (!cur || cur.o !== o || cur.row !== row) rows.push(cur = { o, row, frames: 0, sq: 0 });
    cur.tempo = lib._openmpt_module_get_current_tempo(m);
    cur.speed = lib._openmpt_module_get_current_speed(m);
    for (let i = 0; i < n; i++) cur.sq += lib.HEAPF32[l / 4 + i] ** 2 + lib.HEAPF32[r / 4 + i] ** 2;
    cur.frames += n;
  }
  lib._free(l); lib._free(r);
  lib._openmpt_module_destroy(m);
  // The last visit is the tail rendered after playback ends: drop it.
  return rows.slice(0, -1).map((x) => ({ o: x.o, row: x.row, sec: x.frames / RATE, tempo: x.tempo, speed: x.speed, rms: Math.sqrt(x.sq / (2 * x.frames)) }));
}

// The merged visits to orders [base, base + count), from the first such visit while they last,
// must be the source's visits row for row: same order and row, duration within a render chunk,
// same tempo and speed; and each pass through an order entry must have the source's level.
function assertPlaysLike(source, merged, base, label) {
  const count = source.order.length;
  let want = trace(source);
  const all = trace(merged);
  const start = all.findIndex((v) => v.o >= base && v.o < base + count);
  let end = all.findIndex((v, i) => i > start && !(v.o >= base && v.o < base + count));
  if (end < 0) end = all.length;
  const got = all.slice(start, end);
  // libopenmpt can play a source whose pattern loops it took for new rows round again from its
  // start; the merged module goes on to the next song there instead.
  const wrap = want[got.length];
  if (wrap?.o === 0 && wrap.row === 0 && want[got.length - 1].o === count - 1) want = want.slice(0, got.length);
  assert.equal(got.length, want.length, `${label}: ${got.length} rows played, the source plays ${want.length}`);
  want.forEach((w, i) => {
    const g = got[i], at = `${label} order ${w.o} row ${w.row}`;
    assert.deepEqual([g.o - base, g.row], [w.o, w.row], `${at}: merged playback is at order ${g.o - base} row ${g.row}`);
    assert.equal(g.tempo, w.tempo, `${at}: tempo`);
    assert.equal(g.speed, w.speed, `${at}: speed`);
    assert.ok(Math.abs(g.sec - w.sec) <= 1.5 * CHUNK / RATE, `${at}: ${g.sec.toFixed(4)} s, source ${w.sec.toFixed(4)} s`);
  });
  // Level over each pass through an order entry (a row's level would hinge on which render
  // chunk the row boundary falls in).
  const passes = (visits) => visits.reduce((list, v, i) => {
    if (!i || v.o !== visits[i - 1].o) list.push({ o: v.o, sq: 0, sec: 0 });
    list.at(-1).sq += v.rms ** 2 * v.sec;
    list.at(-1).sec += v.sec;
    return list;
  }, []).map((x) => ({ o: x.o, rms: Math.sqrt(x.sq / x.sec) }));
  const [gp, wp] = [passes(got), passes(want)];
  wp.forEach((w, i) => assert.ok(Math.abs(gp[i].rms - w.rms) <= 0.02 * w.rms,
    `${label} pass ${i} through order ${w.o}: RMS ${gp[i].rms.toFixed(4)}, source ${w.rms.toFixed(4)}`));
  return { got, all, start };
}

const fxCells = (map) => Object.fromEntries(Object.entries(map).map(([r, fx]) => [r, { fx }]));
const pattern = (rows, fx) => ({ rows, channels: [{ 0: held, [rows - 1]: { note: '^^' } }, fxCells(fx)] });

// A: tempo slides, a global-volume slide and a speed change, all carried into the next pattern;
// pattern 0 plays again at order 2 in the state order 1 leaves.
const songA = {
  title: 'A', bpm: 125, ticks: 6, mixvol: 48, samples: [sine], order: [0, 1, 0],
  patterns: [
    pattern(16, { 4: 'T02', 5: 'T00', 8: 'W03', 9: 'W00', 12: 'A04' }),
    pattern(16, { 8: 'T14', 10: 'WF2' }),
  ],
  adaptive: { layers: [], sections: { open: [0, 1], again: [2, 2] } },
};
// B: starts at a lower level and slides up, changes speed, slides tempo down and sets it back
// before looping its second pattern.
const songB = {
  title: 'B', bpm: 140, ticks: 5, mixvol: 48, samples: [sine], order: [0, 1],
  patterns: [
    pattern(16, { 0: 'V60', 4: 'W10', 5: 'W00', 6: 'W00', 8: 'A03' }),
    { rows: 16, channels: [{ 0: held, 15: { note: '^^' } }, fxCells({ 4: 'T01', 5: 'T00', 6: 'T00', 7: 'T00', 15: 'B01' }), { 15: { fx: 'T8C' } }] },
  ],
  adaptive: { layers: [], sections: { rise: [0, 0], loop: [1, 1] } },
};
// The bridge ramps from the state A leaves to the state B's first entry is stamped with.
const bridge = (ctx) => {
  const ch = Array.from({ length: ctx.totalCh }, () => ({}));
  const [cT, cS, cV] = ctx.ctrl;
  ch[ctx.chA(0)][0] = { note: '^^' };
  ch[ctx.chB(0)][0] = held;
  ch[ctx.chB(0)][15] = { note: '^^' };
  ch[cT][0] = { fx: 'T' + ctx.hex2(ctx.aEnd.bpm) };
  ch[cS][0] = { fx: 'A' + ctx.hex2(ctx.aEnd.ticks) };
  ch[cV][0] = { fx: 'V' + ctx.hex2(ctx.aEnd.gv) };
  ch[cT][8] = { fx: 'T' + ctx.hex2(ctx.bStart.bpm) };
  ch[cS][8] = { fx: 'A' + ctx.hex2(ctx.bStart.ticks) };
  ch[cV][8] = { fx: 'V' + ctx.hex2(ctx.bStart.gv) };
  return { patterns: [{ name: 'bridge', rows: 16, channels: ch }] };
};
const stampOf = (merged, p) => merged.patterns[p].channels.slice(-3).map((c) => c[0]?.fx ?? null);

test('the simulated source state matches libopenmpt at every order entry', () => {
  const { arrivals, exit } = sourceEntryStates(songA);
  // 125 - 2 rows x 5 ticks x 2 = 105; speed 4 from row 12; 128 - 2 x 5 x 3 = 98
  assert.deepEqual(arrivals.map((a) => a.map((x) => x.state)), [
    [{ bpm: 125, ticks: 6, gv: 128 }], [{ bpm: 105, ticks: 4, gv: 98 }], [{ bpm: 117, ticks: 4, gv: 96 }]]);
  const rows = trace(songA);
  for (const [o, [{ state }]] of arrivals.entries()) {
    const first = rows.find((v) => v.o === o && v.row === 0);
    assert.deepEqual([first.tempo, first.speed], [state.bpm, state.ticks], `order ${o}`);
  }
  // pattern 0 again, at speed 4: 117 - 2 rows x 3 ticks x 2 = 105; 96 - 2 x 3 x 3 = 78
  assert.deepEqual(exit, { bpm: 105, ticks: 4, gv: 78 });
});

test('merged sections play at their sources\' tempo, speed and level, and the bridge sits where the order list puts it', () => {
  const merged = mergeSongs(songA, songB, { bridge, onWarning: (m) => assert.fail(m) });
  // A's pattern 0 is entered in two states: its second entry plays a copy with its own stamp.
  assert.deepEqual(merged.order, [0, 1, 2, 3, 4, 5]);
  assert.deepEqual(stampOf(merged, 0), ['T7D', 'A06', 'V80']);
  assert.deepEqual(stampOf(merged, 1), ['T69', 'A04', 'V62']);
  assert.deepEqual(stampOf(merged, 2), ['T75', 'A04', 'V60']);
  assert.deepEqual(stampOf(merged, 4), ['T8C', 'A05', 'V60']);
  assert.deepEqual(merged.adaptive.sections, { 'a:open': [0, 1], 'a:again': [2, 2], bridge: [3, 3], 'b:rise': [4, 4], 'b:loop': [5, 5] });

  const a = assertPlaysLike(songA, merged, 0, 'A');
  assertPlaysLike(songB, merged, 4, 'B');

  // The bridge follows A's last row and runs 16 rows into B's first.
  const visits = a.all.map((v) => v.o).filter((o, i, all) => o !== all[i - 1]);
  assert.deepEqual(visits, [0, 1, 2, 3, 4, 5]);
  const sourceSeconds = trace(songA).reduce((t, v) => t + v.sec, 0);
  const bridgeAt = a.all.findIndex((v) => v.o === 3);
  const mergedSeconds = a.all.slice(0, bridgeAt).reduce((t, v) => t + v.sec, 0);
  assert.ok(Math.abs(mergedSeconds - sourceSeconds) < 2 * CHUNK / RATE, `bridge starts at ${mergedSeconds.toFixed(3)} s; A lasts ${sourceSeconds.toFixed(3)} s`);
  const br = a.all.filter((v) => v.o === 3);
  assert.deepEqual(br.map((v) => v.row), [...Array(16).keys()]);
  assert.deepEqual([br[0].tempo, br[0].speed, br[8].tempo, br[8].speed], [105, 4, 140, 5]);
});

test('jumps, breaks, pattern loops and row delays are followed into the right entry state', () => {
  // order 0: a pattern loop sliding tempo down, then a row delay under a slide, a break into
  // row 4 of order 1; order 1 jumps to order 2 at row 0; pattern 2 ends the song.
  const flow = {
    title: 'flow', bpm: 150, ticks: 4, mixvol: 48, samples: [sine], order: [0, 1, 2],
    patterns: [
      { rows: 16, channels: [{ 0: held }, fxCells({ 2: 'SB0', 3: 'T03', 4: 'SB2', 6: 'W04', 9: 'C04' }), fxCells({ 6: 'SE2', 8: 'S63' }), fxCells({ 8: 'T13' })] },
      { rows: 12, channels: [{ 0: held }, fxCells({ 6: 'A03', 8: 'B02' })] },
      { rows: 8, channels: [{ 0: held, 7: { note: '^^' } }, fxCells({ 2: 'WF8' })] },
    ],
  };
  const { arrivals } = sourceEntryStates(flow);
  assert.deepEqual(arrivals[1], [], 'order 1 is only entered at row 4');
  // 150 - 3 passes x 3 ticks x 3 = 123, + (3 + 3) x 3 = 141; 128 - 3 passes x 3 ticks x 4 = 92
  assert.deepEqual(arrivals[2].map((x) => x.state), [{ bpm: 141, ticks: 3, gv: 92 }]);
  const quiet = mergeSongs(flow, { ...flow, title: 'flow 2' }, { onWarning: () => {} });
  assertPlaysLike(flow, quiet, 0, 'A');
  assertPlaysLike(flow, quiet, 3, 'B');
});

test('an entry reached in different states is refused, or resolved as asked with a warning', () => {
  // The loop slides the tempo down on every pass: order 0 never settles.
  const drift = {
    title: 'drift', bpm: 125, ticks: 6, mixvol: 48, samples: [sine], order: [0, 1],
    patterns: [pattern(8, { 2: 'A03' }), { rows: 8, channels: [{ 0: held }, fxCells({ 4: 'T01', 7: 'B00' })] }],
  };
  assert.throws(() => mergeSongs(drift, plain), /A order 0 \(pattern 0\) is entered in \d+ different states: T125 A6 V128 at the start; T123 A3 V128 after order 1.*onStateConflict/);

  const warnings = [];
  const first = mergeSongs(drift, plain, { onStateConflict: 'first', onWarning: (m) => warnings.push(m) });
  assert.deepEqual(stampOf(first, 0), ['T7D', 'A06', 'V80']);
  assert.match(warnings.join('\n'), /A order 0 .*'first'/);

  warnings.length = 0;
  const omit = mergeSongs(drift, plain, { onStateConflict: 'omit', onWarning: (m) => warnings.push(m) });
  assert.deepEqual(stampOf(omit, 0), [null, null, 'V80'], 'tempo and speed differ between paths: unstamped');
  assert.match(warnings.join('\n'), /A order 0 .*'omit'/);
  // With them unstamped, the merged loop plays its second pass like the source's.
  const want = trace(drift, 1), got = trace(omit, 1).filter((v) => v.o < 2);
  assert.deepEqual(got.map((v) => [v.o, v.row, v.tempo, v.speed]), want.map((v) => [v.o, v.row, v.tempo, v.speed]));

  assert.throws(() => mergeSongs(drift, plain, { onStateConflict: 'last' }), /onStateConflict/);
});

const plain = { title: 'plain', samples: [sine], order: [0], patterns: [{ rows: 4, channels: [{}] }] };
const noWarnings = { onWarning: (m) => assert.fail(m) };

test('a row delay under a slide on an entry row is refused, judged by the remembered commands', () => {
  // Each pattern's effect channels: a list of { row: fx } maps.
  const delayed = (fx0, fx1) => ({ title: 'd', bpm: 125, ticks: 6, mixvol: 48, samples: [sine], order: [0, 1],
    patterns: [{ rows: 4, channels: [{ 0: held }, ...fx0.map(fxCells)] }, { rows: 4, channels: [{ 0: held, 3: { note: '^^' } }, ...fx1.map(fxCells)] }] });
  assert.throws(() => mergeSongs(delayed([], [{ 0: 'SE2' }, { 0: 'W02' }]), plain), /A order 1 \(pattern 1\) repeats a tempo or global-volume slide under a row delay/);
  // W00 with nothing to recall slides nothing: SE2 only lengthens the row, and the merge plays like the source.
  const idle = delayed([{ 0: 'SE2' }, { 0: 'W00' }], []);
  assertPlaysLike(idle, mergeSongs(idle, plain, noWarnings), 0, 'A');
  // W00 recalling an earlier W02 does slide.
  assert.throws(() => mergeSongs(delayed([{}, { 1: 'W02' }], [{ 0: 'SE2' }, { 0: 'W00' }]), plain), /A order 1 .*row delay/);
  // S00 recalls the channel's last S command: an earlier SE1 makes a row-zero S00 a row delay.
  const recall = { ...delayed([], []), patterns: [
    { rows: 4, channels: [{ 0: held }, fxCells({ 1: 'SE1' })] },
    { rows: 4, channels: [{ 0: held }, fxCells({ 0: 'S00' }), fxCells({ 0: 'T01' })] }] };
  assert.throws(() => mergeSongs(recall, plain), /A order 1 .*row delay/);
});

test('S00 recalls the channel\'s last S command: a remembered row delay lengthens a slide', () => {
  // SE1 on order 0, then S00 under T01 on order 1 row 1: two passes of five ticks reach order 2 at 115.
  const song = { title: 's', bpm: 125, ticks: 6, mixvol: 48, samples: [sine], order: [0, 1, 2], patterns: [
    { rows: 4, channels: [{ 0: held }, fxCells({ 1: 'SE1' })] },
    { rows: 4, channels: [{ 0: held }, fxCells({ 1: 'S00' }), fxCells({ 1: 'T01' })] },
    pattern(4, {})] };
  const merged = mergeSongs(song, plain, noWarnings);
  assert.deepEqual(stampOf(merged, 2), ['T73', 'A06', 'V80']);
  assertPlaysLike(song, merged, 0, 'A');
});

test('a jump cancels a pattern loop in an earlier channel, and a loop cancels a jump in an earlier one', () => {
  // SB0 on row 1; on row 2 SB1 and T01, and B01 after or before the loop's channel.
  const song = (jumpFirst) => {
    const loop = fxCells({ 1: 'SB0', 2: 'SB1' }), slide = fxCells({ 2: 'T01' }), jump = fxCells({ 2: 'B01' });
    return { title: 'j', bpm: 125, ticks: 6, mixvol: 48, samples: [sine], order: [0, 1], patterns: [
      { rows: 4, channels: [{ 0: held }, ...(jumpFirst ? [jump, loop, slide] : [loop, slide, jump])] }, pattern(4, {})] };
  };
  const jumps = song(false), loops = song(true);
  assert.deepEqual(sourceEntryStates(jumps).arrivals[1].map((a) => a.state.bpm), [120], 'the jump wins: one slide');
  assert.deepEqual(sourceEntryStates(loops).arrivals[1].map((a) => a.state.bpm), [115], 'the loop wins: row 2 twice');
  for (const s of [jumps, loops]) assertPlaysLike(s, mergeSongs(s, plain, noWarnings), 0, 'A');
});

test('a pattern loop back to row 0 is refused only where it changes the state the stamp resets', () => {
  const looping = (fx) => ({ title: 'l', samples: [sine], order: [0], patterns: [{ rows: 4, channels: [{ 0: held }, fxCells(fx)] }] });
  assert.throws(() => mergeSongs(looping({ 1: 'T01', 3: 'SB1' }), plain), /A order 0 \(pattern 0\) loops back to row 0 \(SBx\) in another state \(T115 A6 V128\)/);
  const steady = mergeSongs(looping({ 1: 'A03', 2: 'A06', 3: 'SB1' }), plain);
  assert.deepEqual(stampOf(steady, 0), ['T78', 'A06', 'V80']);
});

test('entries the order list never reaches take the straight-through state, with a warning', () => {
  // order 1 loops on itself, so order 2 is reached only by an adaptive jump.
  const song = {
    title: 's', bpm: 125, ticks: 6, samples: [sine], order: [0, 1, 2],
    patterns: [pattern(4, { 1: 'A03' }), { rows: 4, channels: [{}, fxCells({ 3: 'B01' })] }, pattern(4, {})],
  };
  const warnings = [];
  const merged = mergeSongs(song, plain, { onWarning: (m) => warnings.push(m) });
  assert.deepEqual(stampOf(merged, 2), ['T7D', 'A03', 'V80']);
  assert.match(warnings.join('\n'), /A order 2 is never entered at row 0/);
  assert.equal(warnings.length, 1);
});
