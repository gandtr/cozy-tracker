import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { CozyAdaptive } from '../player/cozy-adaptive.js';
import { SectionScheduler, SectionRenderer, libopenmptRows } from '../player/adaptive-sections.js';
import libopenmptFactory from '../player/vendor/chiptune3/libopenmpt.worklet.js';
import itwriter from '../vendor/itwriter/index.js';
import { resolveSample } from '../tools/resolve-sample.js';
import { readWav } from '../tools/wav.js';
import { mergeSongs } from '../tools/merge.js';
import { report as sidReport } from '../tools/sid-compile.js';
import { CHUNK_ROWS } from '../tools/sid-tracks.js';
import { EMPTY_CELL, gridFromSong, updateGridCell } from '../player/pattern-grid.js';
import { TrackerDoc } from '../player/tracker-doc.js';
import { resolvePreviewSample, compileSong, prgFromPsid, hostedAdmission, handlePreviewMessage, previewTransfer } from '../player/compile.js';
import { createPreviewCompiler as createWorkerPreviewCompiler } from '../player/preview-client.js';
import { POLICY } from '../tools/hosted/policy.js';
import { renderRoute, renderLoop } from '../tools/hosted/route.js';
import { readBounded, readSongJson, tooLarge, MAX_SONG_JSON_BYTES, MAX_MODULE_BYTES } from '../player/read-bounded.js';
import { sidFile } from '../player/module-kind.js';
import { gainFromPos, posFromGain, VOLUME_DEFAULT_POS } from '../player/volume-taper.js';
import * as cellEdit from '../player/cell-edit.js';
import { channelColor } from '../player/mcp-app/theme.js';

// ---------- CozyAdaptive (main thread): plans out, section reports in ----------

function adaptive(sections, loop) {
  const plans = [];
  const player = {
    onProgress(cb) { this.progress = cb; },
    onSection(cb) { this.started = cb; },
    setSections(plan) { plans.push(plan); },
  };
  const music = new CozyAdaptive(player, { sections, loop });
  music.playing = true;
  music._jump(loop);
  return { music, player, plans };
}

test('CozyAdaptive hands transitions to the worklet and follows the sections it starts', () => {
  const sections = { explore: [0, 3], bridge: [4, 4], combat: [5, 6] };
  const { music, player, plans } = adaptive(sections, 'explore');
  assert.deepEqual(plans, [{ sections, queue: [], next: false, jump: 'explore' }]);
  const heard = [];
  music.onSection((name) => heard.push(name));
  music.transitionTo('combat', { via: 'bridge' });
  assert.deepEqual(plans.at(-1), { sections, queue: ['bridge', 'combat'], next: true });
  assert.equal(music.section, 'explore', 'nothing changes until the worklet reaches the boundary');
  player.started({ section: 'bridge', order: 4, row: 0, frame: 17, seeked: true, exact: true });
  assert.equal(music.section, 'bridge');
  music.transitionTo('explore', { now: true });
  assert.deepEqual(plans.at(-1), { sections, queue: [], next: false, jump: 'explore' });
  music.transitionTo('combat', { via: 'bridge', now: true });
  assert.deepEqual(plans.at(-1), { sections, queue: ['combat'], next: false, jump: 'bridge' });
  music.player.pause = () => {};
  music.pause();
  music.transitionTo('combat');
  assert.deepEqual(plans.at(-1), { sections, queue: [], next: false, jump: 'combat' }, 'paused: jump at once');
  assert.deepEqual(heard, ['bridge', 'explore', 'bridge', 'combat']);
});

// ---------- adaptive sections: the worklet's boundary logic (player/adaptive-sections.js) ----------

// A position stream for SectionScheduler: patterns of `rows` rows, no effects unless given.
function scheduler(sections, loop, { rows = 64, rowInfo } = {}) {
  const s = new SectionScheduler(rowInfo ?? ((_o, r) => ({ last: r === rows - 1, jump: false, loop: 0, irregular: false })));
  const seek = s.plan({ sections, jump: loop });
  const seeks = [[seek.order, seek.row]];
  const observe = (order, r) => {
    const start = s.observe(order, r);
    if (start?.seek) seeks.push([start.seek.order, start.seek.row]);
    return start?.section ?? null;
  };
  // The module plays on to `row` of `order` (every row in between, when it stays in the
  // order); returns the section that starts there, if any.
  const row = (order, r = 0) => {
    for (let k = s.pos.row + 1; s.pos.order === order && k < r; k++) assert.equal(observe(order, k), null);
    return observe(order, r);
  };
  const lastRow = (order) => row(order, rows - 1);
  return { s, seeks, row, lastRow, queue: (queue, next = true) => s.plan({ queue, next }) };
}

test('a queued transition starts at the next pattern, before the source section ends', () => {
  const { s, row, lastRow, queue, seeks } = scheduler({ explore: [0, 3], combat: [4, 5] }, 'explore');
  row(0, 1);
  queue(['combat']);
  lastRow(0);
  assert.equal(s.section, 'explore');
  assert.equal(row(1), 'combat');
  assert.deepEqual(seeks.at(-1), [4, 0]);
});

test('a multi-pattern bridge plays all of its orders before the destination', () => {
  const { s, row, lastRow, queue } = scheduler({ explore: [0, 3], bridge: [4, 5], combat: [6, 7] }, 'explore');
  queue(['bridge', 'combat']);
  lastRow(0);
  assert.equal(row(1), 'bridge');
  lastRow(4);
  assert.equal(row(5), null);
  lastRow(5);
  assert.equal(row(6), 'combat');
  assert.equal(s.section, 'combat');
});

test('transitions remain possible when the source covers the complete order list', () => {
  const { row, lastRow, queue } = scheduler({ whole: [0, 2], destination: [1, 2] }, 'whole');
  lastRow(2);
  queue(['destination']);
  assert.equal(row(0), 'destination');
});

test('the row reset at a single-order module loop is a transition boundary', () => {
  const { row, lastRow, queue } = scheduler({ whole: [0, 0], destination: [0, 0] }, 'whole');
  lastRow(0);
  queue(['destination']);
  assert.equal(row(0), 'destination');
});

test('a bridge ending at the module end advances on the natural wrap', () => {
  const { s, row, lastRow, seeks } = scheduler({ start: [0, 0], destination: [1, 1], bridge: [2, 3] }, 'start');
  s.plan({ queue: ['destination'], jump: 'bridge' });
  lastRow(2);
  row(3);
  lastRow(3);
  assert.equal(row(0), 'destination');
  assert.deepEqual(seeks.at(-1), [1, 0]);
});

test('sections still loop when no transition is queued', () => {
  const { s, row, lastRow, seeks } = scheduler({ loop: [1, 2] }, 'loop');
  lastRow(1);
  row(2);
  lastRow(2);
  assert.equal(row(3), 'loop');
  assert.equal(s.section, 'loop');
  assert.deepEqual(seeks, [[1, 0], [1, 0]]);
});

test('a section the module loops itself (Bxx) is not re-seeked', () => {
  const { row, lastRow, seeks } = scheduler({ loop: [1, 2] }, 'loop');
  row(2);
  lastRow(2);
  assert.equal(row(1, 0), 'loop');
  assert.deepEqual(seeks, [[1, 0]]);
});

test('a bridge that jumps into its destination is adopted without a seek', () => {
  const { s, row, queue, seeks } = scheduler({ explore: [0, 1], combat: [2, 3], bridge: [4, 4] }, 'explore');
  queue(['bridge', 'combat']);
  row(0, 63);
  assert.equal(row(1), 'bridge');
  assert.deepEqual(seeks.at(-1), [4, 0]);
  row(4, 31);
  assert.equal(row(2, 0), 'combat');
  row(2, 63);
  row(3);
  row(3, 63);
  assert.equal(row(2, 0), 'combat'); // and then loops natively too
  assert.equal(s.section, 'combat');
  assert.equal(seeks.length, 2);
});

test('pattern loops back to row zero are not order ends; the pass that leaves the loop is', () => {
  // Order 0: SB0 on row 0, SB1 on row 3 (loops once), SB2 on the last row 7 (loops twice).
  const loops = { 3: 1, 7: 2 };
  const rowInfo = (_o, r) => ({ last: r === 7, jump: false, loop: loops[r] ?? 0, irregular: false });
  const { s, row, queue } = scheduler({ a: [0, 0], b: [1, 1] }, 'a', { rows: 8, rowInfo });
  queue(['b']);
  const pass = (from, to) => { for (let r = from; r <= to; r++) assert.equal(row(0, r), null, `row ${r}`); };
  pass(1, 3); assert.equal(row(0, 0), null, 'SB1 jumps back once'); pass(1, 3);
  pass(4, 7); // fell out of the row-3 loop
  assert.equal(row(0, 0), null, 'SB2: first jump back');
  pass(1, 7); assert.equal(row(0, 0), null, 'SB2: second jump back');
  pass(1, 7);
  assert.equal(row(0, 0), 'b', 'the third pass through row 7 ends the order (here a song wrap)');
  assert.equal(s.section, 'b');
});

// A two-instance libopenmpt for SectionRenderer: every order plays one `rows`-row pattern whose
// rows last speed x floor(rate * 2.5 / tempo) frames (or `rowLength(order, row)`), and each
// rendered frame carries its order and row (order * 100 + row) so tests see exactly what played.
function fakeOpenmpt({ orders, rows = 4, speed = 1, tempo = 240, rate = 48000, jumps = {}, rowLength } = {}) {
  const HEAPF32 = new Float32Array(1 << 16);
  let next = 16;
  const modules = new Map();
  const tick = Math.floor(rate * 2.5 / tempo);
  const lengthOf = (o, r) => rowLength?.(o, r) ?? speed * tick;
  const lib = {
    HEAPF32,
    _malloc(n) { const p = next; next += n; return p; },
    _free() {},
    create() {
      const id = modules.size + 1;
      modules.set(id, { order: 0, row: 0, at: 0, fresh: true, played: 0 });
      return id;
    },
    _openmpt_module_read_float_stereo(id, _rate, n, left, right) {
      const m = modules.get(id);
      for (let i = 0; i < n; i++) {
        if (m.fresh) m.fresh = false;
        else if (m.at === lengthOf(m.order, m.row)) {
          const to = jumps[m.order]?.[m.row];
          if (to !== undefined) [m.order, m.row] = [to, 0];
          else if (m.row + 1 < rows) m.row++;
          else [m.order, m.row] = [(m.order + 1) % orders, 0];
          m.at = 0;
        }
        HEAPF32[left / 4 + i] = HEAPF32[right / 4 + i] = m.order * 100 + m.row;
        m.at++;
        m.played++;
      }
      return n;
    },
    _openmpt_module_get_current_order: (id) => modules.get(id).order,
    _openmpt_module_get_current_row: (id) => modules.get(id).row,
    _openmpt_module_get_current_speed: () => speed,
    _openmpt_module_get_current_tempo2: () => tempo,
    // Like libopenmpt: the song time of the last seek target plus the frames read since.
    _openmpt_module_get_position_seconds: (id) => modules.get(id).played / rate,
    _openmpt_module_set_position_order_row(id, order, row) {
      Object.assign(modules.get(id), { order, row, at: 0, fresh: true, played: (order * rows + row) * speed * tick });
    },
  };
  const rowInfo = (o, r) => ({ last: r === rows - 1, jump: jumps[o]?.[r] !== undefined, loop: 0,
    irregular: !!rowLength && rowLength(o, r) !== undefined });
  return { lib, rowInfo, rate, modules };
}

// Renders through SectionRenderer in 128-frame quanta; `at` maps a frame to a plan to post
// before the quantum that starts there. Returns the tags of every frame and the section starts.
function renderSectionsFake(fake, { sections, loop, frames, at = {} }) {
  const { lib, rowInfo, rate } = fake;
  const mod = lib.create(), probe = lib.create();
  const scheduler = new SectionScheduler(rowInfo);
  const renderer = new SectionRenderer(lib, mod, probe, scheduler, rate);
  const seek = scheduler.plan({ sections, jump: loop });
  renderer.seek(seek.order, seek.row);
  const left = lib._malloc(4 * 128), right = lib._malloc(4 * 128);
  const tags = [], started = [];
  for (let f = 0; f < frames; f += 128) {
    if (at[f]) scheduler.plan(at[f]);
    const r = renderer.render(left, right, 128);
    assert.equal(r.frames, 128);
    for (const s of r.started) started.push({ ...s, frame: f + s.frame });
    tags.push(...lib.HEAPF32.subarray(left / 4, left / 4 + 128));
    // the probe stays on the same row as the audible module
    assert.deepEqual([fake.modules.get(probe).order, fake.modules.get(probe).row],
      [fake.modules.get(mod).order, fake.modules.get(mod).row], `probe in step at frame ${f + 128}`);
  }
  return { tags, started };
}

// [order, row, frames] for every run of frames that played the same row.
function playedRows(tags) {
  const runs = [];
  for (const t of tags) {
    const last = runs.at(-1);
    if (last && last[0] * 100 + last[1] === t) last[2]++;
    else runs.push([Math.floor(t / 100), t % 100, 1]);
  }
  return runs;
}

// Every row plays whole (500 frames here) except the last one rendered; returns the orders.
function wholeRows(tags, length = 500) {
  const runs = playedRows(tags);
  runs.slice(0, -1).forEach(([o, r, n]) => assert.equal(n, length, `order ${o} row ${r} played ${n} frames`));
  const orders = [];
  for (const [o, r] of runs) if (r === 0) orders.push(o);
  return orders;
}

test('a transition queued mid-order starts on the frame where that order ends', () => {
  const fake = fakeOpenmpt({ orders: 8 });
  const sections = { a: [0, 1], b: [4, 5] };
  const { tags, started } = renderSectionsFake(fake, { sections, loop: 'a', frames: 128 * 60,
    at: { 640: { sections, queue: ['b'], next: true } } });
  assert.deepEqual(started.map(s => [s.section, s.frame, s.seeked, s.exact]),
    [['b', 2000, true, true], ['b', 6000, true, true]]);
  assert.deepEqual(wholeRows(tags), [0, 4, 5, 4]);
  assert.equal(tags[1999], 3);   // order 0, last row
  assert.equal(tags[2000], 400); // order 4, row 0
});

test('a transition queued in the last quantum before a boundary lands on that boundary or the next', () => {
  const fake = () => fakeOpenmpt({ orders: 8 });
  const sections = { a: [0, 1], b: [4, 5] };
  // Order 0 ends at frame 2000, inside the quantum [1920, 2048).
  const before = renderSectionsFake(fake(), { sections, loop: 'a', frames: 128 * 40,
    at: { 1920: { sections, queue: ['b'], next: true } } });
  assert.deepEqual(before.started.map(s => s.frame), [2000]);
  assert.deepEqual(wholeRows(before.tags), [0, 4, 5]);
  // Posted one quantum later, after order 0 ended: order 1 is the next boundary.
  const after = renderSectionsFake(fake(), { sections, loop: 'a', frames: 128 * 40,
    at: { 2048: { sections, queue: ['b'], next: true } } });
  assert.deepEqual(after.started.map(s => s.frame), [4000]);
  assert.deepEqual(wholeRows(after.tags), [0, 1, 4]);
});

test('sections loop, routes play through, and module jumps are adopted, all on whole rows', () => {
  // Order 6 (the bridge) jumps to order 2 from its last row; order 3 jumps back to 2.
  const fake = fakeOpenmpt({ orders: 8, jumps: { 6: { 3: 2 }, 3: { 3: 2 } } });
  const sections = { a: [0, 1], b: [2, 3], bridge: [6, 6] };
  const { tags, started } = renderSectionsFake(fake, { sections, loop: 'a', frames: 128 * 160,
    at: { 4480: { sections, queue: ['bridge', 'b'], next: true } } });
  assert.deepEqual(wholeRows(tags), [0, 1, 0, 6, 2, 3, 2, 3, 2, 3, 2]);
  assert.deepEqual(started.map(s => [s.section, s.frame, s.seeked]), [['a', 4000, true], ['bridge', 6000, true],
    ['b', 8000, false], ['b', 12000, false], ['b', 16000, false], ['b', 20000, false]]);
  assert.ok(started.every(s => s.exact));
});

test('rows the clock cannot time still switch exactly', () => {
  // Order 0's rows run long (row delays the clock skips, and one it does not know about).
  const rowLength = (o, r) => (o === 0 ? 700 + 31 * r : undefined);
  const lengths = { 0: 700, 1: 731, 2: 762, 3: 793 };
  for (const flagged of [true, false]) {
    const fake = fakeOpenmpt({ orders: 8, rowLength });
    if (!flagged) fake.rowInfo = (o, r) => ({ last: r === 3, jump: false, loop: 0, irregular: false });
    const sections = { a: [0, 0], b: [4, 4] };
    const { tags, started } = renderSectionsFake(fake, { sections, loop: 'a', frames: 128 * 40,
      at: { 256: { sections, queue: ['b'], next: true } } });
    const runs = playedRows(tags);
    assert.deepEqual(runs.slice(0, 5).map(([o, r, n]) => [o, r, n]),
      [[0, 0, lengths[0]], [0, 1, lengths[1]], [0, 2, lengths[2]], [0, 3, lengths[3]], [4, 0, 500]], `flagged ${flagged}`);
    assert.deepEqual(started.map(s => [s.section, s.frame, s.exact]), [['b', 2986, true], ['b', 4986, true]]);
  }
});

// ---------- adaptive sections with the real libopenmpt build ----------

const openmpt = await libopenmptFactory();
const sine = { name: 'sine', synth: { wave: 'sine' } };
const fixtureIt = (patterns) => new Uint8Array(itwriter({ bpm: 125, ticks: 6, samples: [resolveSample(sine)],
  patterns, order: patterns.map((_, i) => i) }));

function openModule(bytes, { mute = false } = {}) {
  const p = openmpt._malloc(bytes.length);
  openmpt.HEAPU8.set(bytes, p);
  const ext = openmpt._openmpt_module_ext_create_from_memory(p, bytes.length, 0, 0, 0, 0, 0, 0, 0);
  openmpt._free(p);
  const mod = openmpt._openmpt_module_ext_get_module(ext);
  if (mute) {
    const label = new TextEncoder().encode('interactive\0');
    const name = openmpt._malloc(label.length), iface = openmpt._malloc(64);
    openmpt.HEAPU8.set(label, name);
    assert.ok(openmpt._openmpt_module_ext_get_interface(ext, name, iface, 64));
    const setMute = openmpt.wasmTable.get(new DataView(openmpt.HEAPU8.buffer, iface, 64).getUint32(40, true));
    for (let c = 0; c < openmpt._openmpt_module_get_num_channels(mod); c++) setMute(ext, c, 1);
    openmpt._free(name); openmpt._free(iface);
  }
  openmpt._openmpt_module_set_repeat_count(mod, -1);
  return { ext, mod, close: () => openmpt._openmpt_module_ext_destroy(ext) };
}

test('row facts come from libopenmpt pattern data in any module format', () => {
  const bytes = fixtureIt([{ rows: 8, channels: [
    { 0: { fx: 'SB0' }, 1: { fx: 'B01' }, 2: { fx: 'C00' }, 3: { fx: 'SB2' }, 4: { fx: 'SE1' }, 5: { fx: 'S62' }, 6: { fx: 'T05' }, 7: { fx: 'T90' } },
    { 6: { fx: 'A04' } }] }]);
  const m = openModule(bytes);
  const info = libopenmptRows(openmpt, m.mod);
  assert.deepEqual([0, 1, 2, 3, 4, 5, 6, 7].map(r => info(0, r)), [
    { last: false, jump: false, loop: 0, irregular: false },
    { last: false, jump: true, loop: 0, irregular: false },
    { last: false, jump: true, loop: 0, irregular: false },
    { last: false, jump: false, loop: 2, irregular: false },
    { last: false, jump: false, loop: 0, irregular: true },
    { last: false, jump: false, loop: 0, irregular: true },
    { last: false, jump: false, loop: 0, irregular: true },
    { last: true, jump: false, loop: 0, irregular: false },
  ]);
  m.close();
});

function ctl(mod, key, value) {
  const enc = (str) => { const b = new TextEncoder().encode(str + '\0'), p = openmpt._malloc(b.length); openmpt.HEAPU8.set(b, p); return p; };
  const [k, v] = [enc(key), enc(value)];
  openmpt._openmpt_module_ctl_set(mod, k, v);
  openmpt._free(k); openmpt._free(v);
}

// The reference for boundary timing, independent of SectionRenderer: a plain libopenmpt instance
// stepped one frame at a time. `ops` maps a frame to a function run on the module before that
// frame is rendered. Returns [frame, order, row] for each frame that starts a row.
function referenceRows(bytes, frames, ops = {}) {
  const m = openModule(bytes), l = openmpt._malloc(4), r = openmpt._malloc(4), starts = [];
  let prev = null;
  for (let f = 0; f < frames; f++) {
    ops[f]?.(m.mod);
    openmpt._openmpt_module_read_float_stereo(m.mod, 48000, 1, l, r);
    const order = openmpt._openmpt_module_get_current_order(m.mod), row = openmpt._openmpt_module_get_current_row(m.mod);
    if (!prev || prev.order !== order || prev.row !== row || ops[f]) starts.push([f, order, row]);
    prev = { order, row };
  }
  openmpt._free(l); openmpt._free(r);
  m.close();
  return starts;
}
const firstFrameOf = (rows, order) => rows.find(([, o, r]) => o === order && r === 0)?.[0];

// Renders `bytes` through SectionRenderer (the worklet's renderer) with a muted probe. `seeks`
// maps a frame to an [order, row] to seek to before it; `probeTempo` misconfigures the probe, and
// `probeSeeks` moves the probe alone, `probeReads` (frame → frames) plays it ahead alone.
function renderFixture(bytes, { sections, loop, plans = {}, seeks = {}, seconds, probeTempo, probeSeeks = {}, probeReads = {} }) {
  const RATE = 48000, a = openModule(bytes), probe = openModule(bytes, { mute: true });
  if (probeTempo) ctl(probe.mod, 'play.tempo_factor', String(probeTempo));
  const scheduler = new SectionScheduler(libopenmptRows(openmpt, a.mod), openmpt._openmpt_module_get_num_orders(a.mod));
  const renderer = new SectionRenderer(openmpt, a.mod, probe.mod, scheduler, RATE);
  const seek = scheduler.plan({ sections, jump: loop });
  renderer.seek(seek.order, seek.row);
  const left = openmpt._malloc(4 * 128), right = openmpt._malloc(4 * 128), started = [];
  for (let f = 0; f < RATE * seconds; f += 128) {
    const jump = plans[f] && scheduler.plan(plans[f]);
    if (jump) renderer.seek(jump.order, jump.row);
    if (seeks[f]) renderer.seek(...seeks[f]);
    if (probeSeeks[f]) openmpt._openmpt_module_set_position_order_row(probe.mod, ...probeSeeks[f]);
    if (probeReads[f]) {
      const l = openmpt._malloc(4 * probeReads[f]), r = openmpt._malloc(4 * probeReads[f]);
      assert.equal(openmpt._openmpt_module_read_float_stereo(probe.mod, RATE, probeReads[f], l, r), probeReads[f]);
      openmpt._free(l); openmpt._free(r);
    }
    for (const s of renderer.render(left, right, 128).started) started.push({ ...s, frame: f + s.frame });
  }
  renderer.dispose();
  openmpt._free(left); openmpt._free(right);
  a.close(); probe.close();
  return started;
}

// Plays `bytes` through the worklet processor itself (real libopenmpt), adaptively. `at` maps a
// frame to the messages to post before the quantum that starts there.
function workletRun(bytes, { frames, at = {} }) {
  const { processor } = worklet({ api: openmpt });
  const messages = [];
  processor.port.postMessage = (m) => messages.push(m);
  const send = ([cmd, val]) => processor.handleMessage_({ data: { cmd, val } });
  send(['playAdaptive', bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength)]);
  const out = new Float32Array(frames), L = new Float32Array(128), R = new Float32Array(128), trace = [];
  for (let f = 0; f < frames; f += 128) {
    (at[f] ?? []).forEach(send);
    messages.length = 0;
    L.fill(0);
    processor.process([], [[L, R]], {});
    out.set(L.subarray(0, Math.min(128, frames - f)), f);
    for (const m of messages) if (m.cmd === 'section') trace.push({ ...m, frame: f + m.frame });
    const pos = messages.find(m => m.cmd === 'pos');
    if (pos) trace.push({ cmd: 'pos', order: pos.order, row: pos.row, frame: f + 128 });
  }
  processor.stop();
  return { out, trace, started: trace.filter(t => t.cmd === 'section') };
}

const ROW = 6 * Math.floor(48000 * 2.5 / 125); // speed 6, tempo 125
const noteRows = (note) => ({ rows: 8, channels: [{ 0: { note, instrument: 0 } }] });
const brief = (started) => started.map(s => [s.section, s.frame / ROW, s.exact]);

test('a transition waits for pattern loops to finish, in the real libopenmpt', () => {
  // Pattern 0 loops rows 0-3 once (12 rows); pattern 1 loops all 8 rows once (16 rows).
  const bytes = fixtureIt([
    { rows: 8, channels: [{ 0: { note: 'C-5', instrument: 0, fx: 'SB0' }, 3: { fx: 'SB1' } }] },
    { rows: 8, channels: [{ 0: { note: 'E-5', instrument: 0, fx: 'SB0' }, 7: { fx: 'SB1' } }] },
    noteRows('G-5'),
  ]);
  const sections = { mid: [0, 0], whole: [1, 1], end: [2, 2] };
  const toEnd = { 0: { queue: ['end'], next: true } };
  assert.deepEqual(brief(renderFixture(bytes, { sections, loop: 'mid', plans: toEnd, seconds: 2 })), [['end', 12, true]]);
  assert.deepEqual(brief(renderFixture(bytes, { sections, loop: 'whole', plans: toEnd, seconds: 2.5 })), [['end', 16, true]]);
  assert.deepEqual(brief(renderFixture(bytes, { sections, loop: 'whole', seconds: 4 })),
    [['whole', 16, true], ['whole', 32, true]], 'a section restarts after its loops, not inside them');
});

test('an S00 that recalls SB1 is a pattern loop, not an order end', () => {
  // SB0 on row 0, SB1 on row 3, S00 on row 7: libopenmpt repeats rows 4-7 (IT sets the loop start
  // after a finished loop), so the order lasts 16 rows.
  const bytes = fixtureIt([
    { rows: 8, channels: [{ 0: { note: 'C-5', instrument: 0, fx: 'SB0' }, 3: { fx: 'SB1' }, 7: { fx: 'S00' } }] },
    noteRows('G-5'),
  ]);
  const m = openModule(bytes);
  const info = libopenmptRows(openmpt, m.mod);
  assert.deepEqual([info(0, 7).recall, info(0, 7).loop], [[0], 0], 'the recall is resolved from what played');
  const scheduler = new SectionScheduler(info);
  scheduler.moved({ order: 0, row: 4 });
  assert.equal(scheduler.info(0, 7).loop, 1);
  m.close();
  const reference = firstFrameOf(referenceRows(bytes, ROW * 20), 1);
  assert.equal(reference, 16 * ROW);
  const sections = { mid: [0, 0], end: [1, 1] };
  assert.deepEqual(renderFixture(bytes, { sections, loop: 'mid', plans: { 0: { queue: ['end'], next: true } }, seconds: 2.5 })
    .map(s => [s.section, s.frame, s.exact]), [['end', reference, true]]);
});

test('a seek restarts pattern-loop counting, as it does in libopenmpt', () => {
  const bytes = fixtureIt([
    { rows: 8, channels: [{ 0: { note: 'C-5', instrument: 0, fx: 'SB0' }, 3: { fx: 'SB1' } }] },
    noteRows('G-5'),
  ]);
  // Back to row 0 on row 5, after the loop was taken once: libopenmpt takes it again.
  const back = 5 * ROW;
  const reference = firstFrameOf(referenceRows(bytes, ROW * 20, { [back]: (mod) => openmpt._openmpt_module_set_position_order_row(mod, 0, 0) }), 1);
  assert.equal(reference, back + 12 * ROW);
  const sections = { whole: [0, 0], end: [1, 1] };
  assert.deepEqual(renderFixture(bytes, { sections, loop: 'whole', plans: { 0: { queue: ['end'], next: true } },
    seeks: { [back]: [0, 0] }, seconds: 3 }).map(s => [s.section, s.frame, s.exact]), [['end', reference, true]]);
});

test('a tempo factor set before the first section reaches the probe, and the boundary follows it', () => {
  const bytes = fixtureIt([noteRows('C-5'), noteRows('E-5'), noteRows('G-5')]);
  const sections = { a: [0, 0], b: [1, 1], c: [2, 2] };
  const plan = (val) => ['adaptive', { sections, queue: [], next: false, ...val }];
  const reference = firstFrameOf(referenceRows(bytes, ROW * 10, { 0: (mod) => ctl(mod, 'play.tempo_factor', '2') }), 1);
  assert.equal(reference, 4 * ROW);
  const { started } = workletRun(bytes, { frames: ROW * 6, at: {
    0: [['setTempo', 2], plan({ jump: 'a' })], 1280: [plan({ queue: ['c'], next: true })] } });
  assert.deepEqual(started.map(s => [s.section, s.order, s.frame, s.exact]), [['c', 2, reference, true]]);
});

test('a tempo change inside the last row of an order moves the boundary with it', () => {
  const bytes = fixtureIt([noteRows('C-5'), noteRows('E-5'), noteRows('G-5')]);
  const sections = { a: [0, 0], b: [1, 1], c: [2, 2] };
  const plan = (val) => ['adaptive', { sections, queue: [], next: false, ...val }];
  for (const factor of [2, 0.75]) {
    const change = 7 * ROW + 128 * 10; // inside row 7, the last of order 0
    const reference = firstFrameOf(referenceRows(bytes, ROW * 12, { [change]: (mod) => ctl(mod, 'play.tempo_factor', String(factor)) }), 1);
    assert.ok(reference > 7 * ROW && reference !== 8 * ROW, `factor ${factor}: ${reference}`);
    const { started } = workletRun(bytes, { frames: ROW * 10, at: {
      0: [plan({ jump: 'a' }), plan({ queue: ['c'], next: true })], [change]: [['setTempo', factor]] } });
    assert.deepEqual(started.map(s => [s.section, s.frame, s.exact]), [['c', reference, true]], `factor ${factor}`);
  }
});

// A late change: after the boundary, by at most one quantum, and not reported as exact. A probe
// set up differently stays out of step, so no later change is exact either; a probe that was
// only moved is back in step after the late change's seek.
function assertLate(started, section, boundary, label, { stays = true } = {}) {
  assert.equal(started[0]?.section, section, label);
  assert.equal(started[0].exact, false, `${label}: not reported as exact`);
  if (stays) assert.ok(started.every(s => !s.exact), `${label}: no later change reported as exact`);
  else assert.ok(started.slice(1).every(s => s.exact), `${label}: exact again after the seek`);
  assert.ok(started[0].frame > boundary && started[0].frame <= boundary + 128, `${label}: late by at most a quantum (${started[0].frame}, boundary ${boundary})`);
}

test('a probe that stops following the module is not trusted: changes are late and say so', () => {
  const bytes = fixtureIt([noteRows('C-5'), noteRows('E-5'), noteRows('G-5')]);
  const sections = { a: [0, 0], b: [1, 1], c: [2, 2] };
  const plans = { 1280: { queue: ['c'], next: true } };
  assertLate(renderFixture(bytes, { sections, loop: 'a', plans, seconds: 1.5, probeTempo: 2 }), 'c', 8 * ROW, 'probe at 2x');
  assertLate(renderFixture(bytes, { sections, loop: 'a', plans, seconds: 1.5, probeTempo: 0.5 }), 'c', 8 * ROW, 'probe at 0.5x');
});

test('a diverged probe is caught before its prediction is acted on, with or without a seek', () => {
  // One-row patterns: every row end is an order end. Order 0's row has a row delay (SE1), so it
  // lasts two rows and the renderer steps the probe through it.
  const oneRow = (note, fx) => ({ rows: 1, channels: [{ 0: { note, instrument: 0, ...(fx && { fx }) } }] });
  const delayed = fixtureIt([oneRow('C-5', 'SE1'), oneRow('E-5'), oneRow('G-5')]);
  const plain = fixtureIt([oneRow('C-5'), oneRow('E-5'), oneRow('G-5')]);
  const sections = { a: [0, 0], b: [1, 1], c: [2, 2] };
  const plans = { 0: { queue: ['c'], next: true } };
  const delayedEnd = firstFrameOf(referenceRows(delayed, ROW * 4), 1);
  assert.equal(delayedEnd, 2 * ROW);
  // A faster probe finds a row start before the module's: the seek it calls for must not happen.
  assertLate(renderFixture(delayed, { sections, loop: 'a', plans, seconds: 0.5, probeTempo: 2 }), 'c', delayedEnd, 'faster probe, row delay');
  // A slower probe misses the module's row start: the module's own change must be seen.
  assertLate(renderFixture(plain, { sections, loop: 'a', plans, seconds: 0.5, probeTempo: 0.5 }), 'c', ROW, 'slower probe');
  // Same settings, but the probe was moved back alone, mid-row: it is behind the module.
  for (const bytes of [plain, delayed]) {
    const end = firstFrameOf(referenceRows(bytes, ROW * 4), 1);
    assertLate(renderFixture(bytes, { sections, loop: 'a', plans, seconds: 0.5, probeSeeks: { 2560: [0, 0] } }), 'c', end,
      bytes === plain ? 'probe moved back' : 'probe moved back, row delay', { stays: false });
    // Played ahead alone inside the row: same row, speed and tempo, but 1,280 frames further on.
    assert.equal(referenceRows(bytes, 2560 + 1280).at(-1)[1], 0, 'still order 0 after the probe reads ahead');
    assertLate(renderFixture(bytes, { sections, loop: 'a', plans, seconds: 0.5, probeReads: { 2560: 1280 } }), 'c', end,
      bytes === plain ? 'probe ahead in the row' : 'probe ahead in the row, row delay', { stays: false });
  }
});

test('S00 recalls the S command that played, through jumps and after seeks', () => {
  // Order 0 loops rows 0-3 (SB1), then B02 skips order 1 (SE1). Order 2's S00 recalls SB1 when
  // played through the jump or reached by a seek (libopenmpt replays the song from its start), and
  // SE1 when order 1 played on into it.
  const bytes = fixtureIt([
    { rows: 8, channels: [{ 0: { note: 'C-5', instrument: 0, fx: 'SB0' }, 3: { fx: 'SB1' } }, { 7: { fx: 'B02' } }] },
    { rows: 8, channels: [{ 0: { note: 'D-5', instrument: 0, fx: 'SE1' } }, {}] },
    { rows: 8, channels: [{ 0: { note: 'E-5', instrument: 0 }, 7: { fx: 'S00' } }, {}] },
    noteRows('G-5'),
  ]);
  const seek = (o, r) => (mod) => openmpt._openmpt_module_set_position_order_row(mod, o, r);
  const cases = [
    ['through the jump', { a: [0, 2], end: [3, 3] }, 'a', { [13 * ROW]: { queue: ['end'], next: true } }, {}, 24 * ROW],
    ['after order 1', { b: [1, 2], end: [3, 3] }, 'b', { 0: { queue: ['end'] } }, { 0: seek(1, 0) }, 18 * ROW],
    ['seeked after order 1', { b: [1, 1], c: [2, 2], end: [3, 3] }, 'b', { [3 * ROW]: { jump: 'c', queue: ['end'], next: true } },
      { 0: seek(1, 0), [3 * ROW]: seek(2, 0) }, 15 * ROW],
  ];
  for (const [label, sections, loop, plans, ops, expected] of cases) {
    const reference = firstFrameOf(referenceRows(bytes, ROW * 30, ops), 3);
    if (expected) assert.equal(reference, expected, `${label}: reference`);
    const started = renderFixture(bytes, { sections, loop, plans, seconds: 3.5 }).filter(s => s.section === 'end');
    assert.deepEqual(started.slice(0, 1).map(s => [s.frame, s.exact]), [[reference, true]], label);
  }
});

test('adaptive playback is silent until a plan starts a section', () => {
  const bytes = fixtureIt([noteRows('C-5')]);
  const { out, trace } = workletRun(bytes, { frames: 128 * 20, at: {
    [128 * 10]: [['adaptive', { sections: { a: [0, 0] }, jump: 'a' }]] } });
  assert.ok(out.subarray(0, 128 * 10).every(v => v === 0));
  assert.ok(out.subarray(128 * 10).some(v => v !== 0));
  assert.equal(trace.find(t => t.cmd === 'pos').frame, 128 * 11, 'no position reports before the section starts');
});

// Frames order `order` plays from its row 0, and where the module goes next, measured with a
// plain libopenmpt instance: chunked reads find the chunk where the module leaves the order,
// then a second pass steps through that chunk one frame at a time.
function orderLength(mod, order) {
  const N = 256, l = openmpt._malloc(4 * N), r = openmpt._malloc(4 * N);
  const read = (n) => openmpt._openmpt_module_read_float_stereo(mod, 48000, n, l, r);
  const pos = () => ({ order: openmpt._openmpt_module_get_current_order(mod), row: openmpt._openmpt_module_get_current_row(mod) });
  const left = (p, row) => p.order !== order || p.row < row;
  try {
    openmpt._openmpt_module_set_position_order_row(mod, order, 0);
    read(1);
    let done = 1, row = 0;
    for (;;) {
      read(N);
      if (left(pos(), row)) break;
      row = pos().row;
      done += N;
    }
    openmpt._openmpt_module_set_position_order_row(mod, order, 0);
    for (let f = 0; f < done; f += N) read(Math.min(N, done - f));
    row = pos().row;
    for (let frames = done; ; frames++) {
      read(1);
      if (left(pos(), row)) return { frames, to: pos() };
      row = pos().row;
    }
  } finally { openmpt._free(l); openmpt._free(r); }
}

test('offline: the worklet renders the merged demo with exact section changes and no stray rows', () => {
  const RATE = 48000;
  const bytes = fs.readFileSync(new URL('../demos/siege_to_night.it', import.meta.url));
  const { sections } = JSON.parse(fs.readFileSync(new URL('../demos/siege_to_night.cozy.json', import.meta.url), 'utf8'));
  const plan = (val) => ['adaptive', { sections, queue: [], next: false, ...val }];
  // Requests land mid-order, then cross back through the other bridge.
  const requests = [{ frame: 128 * 2737, queue: ['bridge', 'nb:groove'] }, { frame: 128 * 15038, queue: ['siege:bridge', 'siege:explore'] }];
  const frames = RATE * 64;
  const at = { 0: [plan({ jump: 'siege:explore' })] };
  for (const q of requests) at[q.frame] = [plan({ queue: q.queue, next: true })];
  const { out, trace, started } = workletRun(bytes, { frames, at });

  // The expected section starts, from order lengths measured on a plain libopenmpt instance and
  // the plan rules: a queued section starts at the first order end after its request; otherwise
  // a section starts again when its last order ends or the module leaves it.
  const m = openModule(bytes), lengths = new Map();
  const measure = (o) => { if (!lengths.has(o)) lengths.set(o, orderLength(m.mod, o)); return lengths.get(o); };
  const expected = [];
  let section = 'siege:explore', order = sections[section][0], frame = 0, queue = [], next = false, request = 0;
  for (;;) {
    const { frames: length, to } = measure(order);
    frame += length;
    if (frame >= frames) break;
    while (request < requests.length && requests[request].frame <= frame) { queue = [...requests[request++].queue]; next = true; }
    const [first, last] = sections[section];
    let target = null;
    if (next) { target = queue.shift(); next = false; }
    else if (order === last || to.order < first || to.order > last) target = queue.shift() ?? section;
    if (target) {
      section = target;
      order = sections[target][0];
      expected.push({ section, order, frame, seeked: !(to.order === order && to.row === 0) });
    } else {
      assert.equal(to.row, 0, `order ${order} goes to row 0 of the next`);
      order = to.order;
    }
  }
  m.close();
  assert.deepEqual(expected.map(e => [e.section, e.order]), [['bridge', 21], ['nb:groove', 24], ['nb:groove', 24],
    ['siege:bridge', 9], ['siege:explore', 7], ['siege:explore', 7]]);
  assert.deepEqual(started.map(s => [s.section, s.order, s.frame, s.seeked, s.exact]),
    expected.map(e => [e.section, e.order, e.frame, e.seeked, true]), 'every section starts on its measured boundary frame');

  // Between starts, the module only ever reports orders of the section that is playing.
  section = 'siege:explore';
  for (const t of trace) {
    if (t.cmd === 'section') { section = t.section; continue; }
    const [first, last] = sections[section];
    assert.ok(t.order >= first && t.order <= last, `${section} [${first}, ${last}] reached order ${t.order} at frame ${t.frame}`);
  }

  // The oracle seeks before rendering each expected boundary frame, so it never processes a row
  // of the order the module would have played next. Same audio means none of those rows leaked in.
  const o = openModule(bytes);
  ctl(o.mod, 'render.resampler.emulate_amiga', '1');
  ctl(o.mod, 'render.resampler.emulate_amiga_type', 'a1200');
  openmpt._openmpt_module_set_render_param(o.mod, 2, 100);
  openmpt._openmpt_module_set_render_param(o.mod, 3, 0);
  const seeks = [{ frame: 0, order: sections['siege:explore'][0] }, ...expected.filter(e => e.seeked)];
  const oracle = new Float32Array(frames), l = openmpt._malloc(4 * 128), r = openmpt._malloc(4 * 128);
  for (let f = 0, i = 0; f < frames;) {
    if (i < seeks.length && seeks[i].frame === f) openmpt._openmpt_module_set_position_order_row(o.mod, seeks[i++].order, 0);
    const n = openmpt._openmpt_module_read_float_stereo(o.mod, RATE, Math.min(128, frames - f, (seeks[i]?.frame ?? frames) - f), l, r);
    oracle.set(openmpt.HEAPF32.subarray(l / 4, l / 4 + n), f);
    f += n;
  }
  openmpt._free(l); openmpt._free(r);
  o.close();
  let worst = 0, worstAt = -1;
  for (let i = 0; i < frames; i++) { const d = Math.abs(out[i] - oracle[i]); if (d > worst) [worst, worstAt] = [d, i]; }
  assert.ok(worst < 1e-5, `differs from the oracle by ${worst} at frame ${worstAt}`);
});

// The hosted route and loop renderers (tools/hosted/route.js) drive the same SectionRenderer: the
// same plan posted to the worklet must start every section on the same frame, with the same audio.
const demo = (name) => ({
  bytes: new Uint8Array(fs.readFileSync(new URL(`../demos/${name}.it`, import.meta.url))),
  manifest: JSON.parse(fs.readFileSync(new URL(`../demos/${name}.cozy.json`, import.meta.url), 'utf8')),
});
const siegeToNight = () => demo('siege_to_night');
const maxDiff = (a, b, n, from = 0, at = 0) => { let d = 0; for (let i = 0; i < n; i++) d = Math.max(d, Math.abs(a[from + i] - b[at + i])); return d; };
// The worklet plan for a seamless loop: the orders before the loop section once, then the section.
const loopPlan = (manifest) => {
  const [first, last] = manifest.sections[manifest.loop];
  return first > 0 ? { sections: { intro: [0, first - 1], loop: [first, last] }, jump: 'intro', queue: ['loop'], next: false }
    : { sections: { loop: [first, last] }, jump: 'loop', queue: [], next: false };
};

test('a route renders its section changes on the frames the worklet makes them, and ends at the loop point', async () => {
  const { bytes, manifest } = siegeToNight();
  const steps = [['siege:explore', 2], ['siege:bridge', 1], ['siege:combat', 1]];
  const route = (intensities) => ({ ending: 'loop-seam', steps: steps.map(([section, repeats], i) => ({ section, repeats, intensity: intensities[i] })) });
  const r = await renderRoute(bytes, manifest, route([1, 1, 1]), { rate: 48000, maxFrames: 48000 * 120 });
  assert.equal(r.stats.exact, true);

  // The web runtime's plan for the same route: start the first section, then queue the rest.
  const plan = { sections: manifest.sections, jump: 'siege:explore', queue: ['siege:explore', 'siege:bridge', 'siege:combat'], next: false };
  const { out, started } = workletRun(bytes, { frames: r.frames + 48000, at: { 0: [['adaptive', plan]] } });
  assert.deepEqual(started.slice(0, 5).map(s => [s.section, s.exact]),
    [['siege:explore', true], ['siege:bridge', true], ['siege:combat', true], ['siege:combat', true], ['siege:combat', true]]);
  // combat plays once in the route, so the file loops a second pass of it.
  assert.deepEqual(r.stats.switches, [{ section: 'siege:explore', frame: 0 }, ...started.slice(0, 4).map(s => ({ section: s.section, frame: s.frame }))]);
  // loop-seam: the file ends on the frame the worklet starts the last section again.
  assert.deepEqual(r.stats.loop, { startFrame: started[3].frame, endFrame: started[4].frame });
  assert.equal(r.frames, started[4].frame);
  const diff = maxDiff(r.left, out, r.frames);
  assert.ok(diff < 1e-6, `the route's audio is the worklet's (differs by ${diff})`);

  // Layers muted per step do not move a boundary.
  const muted = await renderRoute(bytes, manifest, route([1, 0.5, 0.2]), { rate: 48000, maxFrames: 48000 * 120 });
  assert.deepEqual(muted.stats.switches, r.stats.switches);
  assert.equal(muted.frames, r.frames);
});

test('a seamless loop is the intro and two passes of the loop section, cut where the worklet starts it again', async () => {
  const { bytes, manifest } = siegeToNight();
  const r = await renderLoop(bytes, manifest, { rate: 48000, maxFrames: 48000 * 120 });
  const { out, started } = workletRun(bytes, { frames: r.frames + 48000, at: { 0: [['adaptive', loopPlan(manifest)]] } });
  const first = manifest.sections[manifest.loop][0];
  assert.deepEqual(started.slice(0, 3).map(s => [s.section, s.order, s.seeked, s.exact]),
    [['loop', first, false, true], ['loop', first, true, true], ['loop', first, true, true]]);
  assert.deepEqual(r.loop, { startFrame: started[1].frame, endFrame: started[2].frame });
  assert.equal(r.frames, started[2].frame);
  const diff = maxDiff(r.left, out, r.frames);
  assert.ok(diff < 1e-6, `the loop's audio is the worklet's (differs by ${diff})`);
});

// The seam. Played as a loop, the file goes on from startFrame after endFrame; the
// module goes on into its next pass. The two must be the same frames: the loop pass follows a
// pass of its own section, so the module plays it again from the same state (the same seek
// rebuilding the same channels, or the module's own jump back carrying the same voices over).
// Measured: they are identical to the bit over the whole pass on Siege -> Night, Night Bus and
// Siege Engine; 1e-6 leaves room only for float rounding. The section's first pass, which
// follows the intro or the song's first seek instead, is no loop: it differs by 0.08-0.10 there.
test('a seamless loop wraps into exactly what the module plays after it, for a second', async () => {
  for (const [name, { bytes, manifest }] of ['siege_to_night', 'siege_engine', 'night_bus'].map((n) => [n, demo(n)])) {
    const r = await renderLoop(bytes, manifest, { rate: 48000, maxFrames: 48000 * 120 });
    const { out, started } = workletRun(bytes, { frames: r.frames + 48000, at: { 0: [['adaptive', loopPlan(manifest)]] } });
    const { startFrame, endFrame } = r.loop;
    assert.equal(endFrame, r.frames);
    assert.ok(endFrame - startFrame > 48000, `${name}: a pass is longer than the second compared`);
    const wrap = maxDiff(r.left, out, 48000, startFrame, endFrame);
    assert.ok(wrap < 1e-6, `${name}: after the wrap the file differs from the module's continuation by ${wrap}`);
    assert.equal(maxDiff(r.left, out, endFrame), 0, `${name}: the file is the worklet's audio`);
    // The test can fail: looping the first pass instead would not match.
    const at = started.findIndex(s => s.frame === startFrame), pass1 = at > 0 ? started[at - 1].frame : 0;
    assert.ok(maxDiff(out, out, 48000, pass1, endFrame) > 0.01, `${name}: the first pass is not the loop`);
  }
});

test('browser sample resolution respects explicit synth volume, tuning and sustain-loop overrides', async () => {
  const def = { synth: { wave: 'square', volume: 40 }, volume: 8, c5speed: 5000, susloop: { start: 0, end: 4 }, detune: 12 };
  const sample = await resolvePreviewSample(def, { mode: 'public', fetchBase: 'http://localhost/', cache: new Map() });
  assert.equal(sample.volume, 8);
  assert.equal(sample.c5speed, Math.round(5000 * 2 ** (12 / 1200)));
  assert.deepEqual(sample.susloop, def.susloop);
});

function worklet({ invalidModule = false, extra = {}, api: realApi } = {}) {
  let source = fs.readFileSync(new URL('../player/vendor/chiptune3/chiptune3.worklet.js', import.meta.url), 'utf8');
  // Run the actual processor methods with a fake WASM allocator and browser port.
  source = source.replace(/import libopenmptPromise from [^\n]+/, '').replace(/import \{ SectionScheduler[^\n]+/, '')
    .replace(/libopenmptPromise\(\)[\s\S]*?\.catch\(e => console.error\(e\)\)/, '');
  const allocations = new Set();
  const invalidFrees = [];
  let next = 128;
  const api = realApi ?? {
    HEAPU8: new Uint8Array(65536),
    _malloc(size) { const ptr = next; next += size; allocations.add(ptr); return ptr; },
    _free(ptr) { if (!allocations.delete(ptr)) invalidFrees.push(ptr); },
    _openmpt_module_ext_create_from_memory() { return invalidModule ? 0 : 77; },
    _openmpt_module_ext_get_module() { return 78; },
    _openmpt_module_ext_destroy() {},
    _openmpt_module_get_num_channels() { return 1; },
    _openmpt_module_set_repeat_count() {},
    _openmpt_module_set_render_param() {},
    ...extra,
  };
  let Processor;
  const context = vm.createContext({
    api, console, sampleRate: 48000, SectionScheduler, SectionRenderer, libopenmptRows,
    AudioWorkletProcessor: class { constructor() { this.port = { postMessage() {} }; } },
    registerProcessor(_name, cls) { Processor = cls; },
  });
  vm.runInContext(source + ';libopenmpt = api;', context);
  const processor = new Processor();
  processor.meta = () => {};
  return { processor, allocations, invalidFrees, api };
}

test('loading, replacing and stopping modules releases all WASM sample buffers', () => {
  const { processor, allocations, invalidFrees } = worklet();
  processor.play(new ArrayBuffer(1000));
  assert.equal(allocations.size, 2, 'only the two output buffers stay allocated after module creation');
  processor.play(new ArrayBuffer(2000));
  assert.equal(allocations.size, 2);
  processor.stop();
  processor.stop();
  assert.equal(allocations.size, 0);
  assert.deepEqual(invalidFrees, []);
});

test('adaptive playback prepares its probe before any audio, and releases it with the module', () => {
  let live = 0, created = 0;
  const { processor, allocations, invalidFrees } = worklet({ extra: {
    _openmpt_module_ext_create_from_memory() { live++; return 70 + ++created; },
    _openmpt_module_ext_destroy() { live--; },
    _openmpt_module_get_num_orders: () => 4,
    _openmpt_module_get_order_pattern: () => 0,
    _openmpt_module_get_pattern_num_rows: () => 0,
    _openmpt_module_get_pattern_row_channel_command: () => 0,
    _openmpt_module_set_position_order_row() {},
  } });
  const send = (cmd, val) => processor.handleMessage_({ data: { cmd, val } });
  send('play', new ArrayBuffer(1000));
  send('adaptive', { sections: { a: [0, 1] }, jump: 'a' });
  assert.equal(live, 1, 'a module played without sections brings up no probe, and ignores plans');
  send('playAdaptive', new ArrayBuffer(1000));
  assert.equal(live, 2, 'the probe is decoded with the module, before the worklet renders either');
  assert.equal(allocations.size, 4, 'output and probe scratch buffers');
  send('adaptive', { sections: { a: [0, 1] }, jump: 'a' });
  send('adaptive', { sections: { a: [0, 1] }, jump: 'a' });
  assert.equal(live, 2, 'plans decode nothing');
  send('play', new ArrayBuffer(2000));
  assert.equal(live, 1);
  assert.equal(allocations.size, 2);
  processor.stop();
  assert.equal(live, 0);
  assert.equal(allocations.size, 0);
  assert.deepEqual(invalidFrees, []);
});

test('an invalid module releases its temporary input allocation', () => {
  const { processor, allocations, invalidFrees } = worklet({ invalidModule: true });
  processor.play(new ArrayBuffer(1000));
  processor.stop();
  assert.equal(allocations.size, 0);
  assert.deepEqual(invalidFrees, []);
});

function mergeSource(overrides = {}) {
  return { title: 'fixture', samples: [{ synth: { wave: 'square' } }],
    patterns: [{ rows: 32, channels: [{}] }], order: [0], ...overrides };
}

test('merging relocates B jumps by order offset, including the authored bridge', () => {
  const a = mergeSource({ order: [0, 0, 0], patterns: [{ rows: 32, channels: [{ 3: { fx: 'B01' } }] }] });
  const b = mergeSource({ order: [0, 0], patterns: [{ rows: 32, channels: [{ 7: { fx: 'B01', instrument: 0 } }] }] });
  const merged = mergeSongs(a, b, { bridge: () => ({ patterns: [{ rows: 32, channels: [{ 8: { fx: 'B04' } }] }] }) });
  assert.equal(merged.patterns[0].channels[0][3].fx, 'B01');
  assert.equal(merged.patterns[1].channels[0][8].fx, 'B04', 'bridge coordinates already use the merged space');
  assert.equal(merged.patterns[2].channels[1][7].fx, 'B05', 'B order 1 becomes merged order 5, not pattern 3');
  assert.equal(b.patterns[0].channels[0][7].fx, 'B01', 'the source is unchanged');
});

test('merge defaults match the writer and reach both stamps and bridge helpers', () => {
  let context;
  const merged = mergeSongs(mergeSource(), mergeSource({ mixvol: 96 }), {
    bridge(ctx) { context = ctx; return { patterns: [] }; },
  });
  assert.equal(merged.bpm, 120);
  assert.equal(merged.ticks, 6);
  assert.equal(merged.mixvol, 96);
  assert.equal(merged.patterns[0].channels[2][0].fx, 'T78');
  assert.equal(merged.patterns[0].channels[3][0].fx, 'A06');
  assert.equal(merged.patterns[0].channels[4][0].fx, 'V40');
  assert.equal(context.aBpm, 120);
  assert.equal(context.bTicks, 6);
  assert.equal(mergeSongs(mergeSource(), mergeSource()).mixvol, 48);
});

test('merge rejects jumps outside local A/B orders and the absolute bridge order list', () => {
  const bad = mergeSource({ patterns: [{ rows: 32, channels: [{ 0: { fx: 'B01' } }] }] });
  assert.throws(() => mergeSongs(bad, mergeSource()), /A.*jump.*outside/i);
  assert.throws(() => mergeSongs(mergeSource(), bad), /B.*jump.*outside/i);
  assert.throws(() => mergeSongs(mergeSource(), mergeSource(), {
    bridge: () => ({ patterns: [{ rows: 32, channels: [{ 0: { fx: 'B03' } }] }] }),
  }), /bridge.*jump.*outside/i);
});

test('merge rejects channel, pattern, sample and relocated jump byte overflows', () => {
  const wide = mergeSource({ patterns: [{ rows: 32, channels: Array.from({ length: 31 }, () => ({})) }] });
  assert.throws(() => mergeSongs(wide, wide), /64 channels/i);
  const manyPatterns = mergeSource({ patterns: Array.from({ length: 128 }, () => ({ rows: 32, channels: [{}] })) });
  assert.throws(() => mergeSongs(manyPatterns, manyPatterns), /254 patterns/i);
  const samples = Array.from({ length: 128 }, (_, i) => ({ name: 'a' + i, synth: { wave: 'square' } }));
  assert.throws(() => mergeSongs(mergeSource({ samples }), mergeSource({ samples: samples.map(s => ({ ...s, name: 'b' + s.name })) })), /255 samples/i);
  const longA = mergeSource({ order: Array(256).fill(0) });
  const loopingB = mergeSource({ patterns: [{ rows: 32, channels: [{ 1: { fx: 'B00' } }] }] });
  assert.throws(() => mergeSongs(longA, loopingB), /jump.*255/i);
  assert.throws(() => mergeSongs(mergeSource(), mergeSource(), {
    bridge: ctx => ({ patterns: [{ rows: 32, channels: Array.from({ length: ctx.totalCh + 1 }, () => ({})) }] }),
  }), /bridge.*channels/i);
});

test('merge permits the largest encodable jump and keeps zero mix volume silent', () => {
  const a = mergeSource({ order: Array(255).fill(0), mixvol: 0 });
  const b = mergeSource({ mixvol: 0, patterns: [{ rows: 32, channels: [{ 1: { fx: 'B00' } }] }] });
  const merged = mergeSongs(a, b);
  assert.equal(merged.patterns[1].channels[1][1].fx, 'BFF');
  assert.equal(merged.mixvol, 0);
  assert.equal(merged.patterns[0].channels[4][0].fx, 'V00');
  assert.equal(merged.patterns[1].channels[4][0].fx, 'V00');
  assert.throws(() => mergeSongs(mergeSource(), mergeSource(), {
    bridge(ctx) { ctx.chB(1); return { patterns: [] }; },
  }), /bridge B channel.*outside/);
});

function deferred() {
  let resolve, reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}
const flushTasks = () => new Promise(resolve => setImmediate(resolve));

function jukebox({ manualInitialization = false } = {}) {
  const nodes = new Map(), fetches = new Map(), instances = [], cancelledFrames = [];
  const gradient = { addColorStop() {} };
  const drawing = new Proxy({}, { get: (_target, key) => key.startsWith('create') ? () => gradient : () => {} });
  const node = () => ({
    children: [], style: {}, dataset: {}, textContent: '', width: 0, height: 0,
    classList: { toggle() {} }, addEventListener() {}, setAttribute() {}, removeAttribute() {},
    appendChild(child) { this.children.push(child); },
    querySelector() { return node(); },
    getBoundingClientRect() { return { width: 10, height: 10 }; },
    getContext() { return drawing; },
  });
  const container = { querySelector(selector) { if (!nodes.has(selector)) nodes.set(selector, node()); return nodes.get(selector); }, querySelectorAll() { return []; } };
  class Player {
    constructor() {
      instances.push(this); this.plays = [];
      this.context = { state: 'running', createAnalyser: () => ({ fftSize: 8, frequencyBinCount: 4, disconnect() {} }),
        resume: async () => {}, close: async () => { this.closed = true; } };
      this.gain = { connect() {}, disconnect() {} };
    }
    onInitialized(cb) { this.initialize = cb; if (!manualInitialization) queueMicrotask(cb); }
    onMetadata(cb) { this.metadata = cb; }
    onProgress(cb) { this.progress = cb; }
    onEnded(cb) { this.ended = cb; }
    onError(cb) { this.error = cb; }
    play(buffer) { this.plays.push(buffer); }
    stop() {}
    pause() {}
    unpause() {}
  }
  class AudioContext { get audioWorklet() { return {}; } }
  const context = vm.createContext({
    ChiptuneJsPlayer: Player, window: { isSecureContext: true, AudioContext }, console,
    document: { getElementById: () => ({}), createElement: () => node(), head: { appendChild() {} } },
    devicePixelRatio: 1, addEventListener() {}, removeEventListener() {},
    requestAnimationFrame: () => 1, cancelAnimationFrame: id => cancelledFrames.push(id),
    fetch(url) { const request = deferred(); fetches.set(url, request); return request.promise; },
  });
  const source = fs.readFileSync(new URL('../listen/jukebox.js', import.meta.url), 'utf8')
    .replace(/import \{ ChiptuneJsPlayer \} from [^\n]+/, '')
    .replace(/import \{ createBackgroundAudio \} from [^\n]+/, 'const createBackgroundAudio = () => globalThis.backgroundAudio?.() ?? null;').replace('export function mountJukebox', 'function mountJukebox');
  vm.runInContext(source, context);
  const mounted = context.mountJukebox(container, { base: '/' });
  const finish = (file, bytes) => fetches.get('/' + file).resolve({ ok: true, arrayBuffer: async () => bytes });
  return { mounted, nodes, fetches, instances, finish, cancelledFrames };
}

test('jukebox keeps the latest selection when an older download completes last', async () => {
  const { mounted, instances, finish, nodes } = jukebox();
  const first = mounted.playTrack(0); await flushTasks();
  const second = mounted.playTrack(1); await flushTasks();
  finish('cobalt_glider.it', 'second'); await second;
  finish('iron_lantern.it', 'first'); await first;
  assert.deepEqual(instances[0].plays, ['second']);
  assert.equal(nodes.get('.jb-title').textContent, 'Cobalt Glider');
});

test('stopping or disposing the jukebox invalidates pending loads', async () => {
  for (const operation of ['stopAll', 'dispose']) {
    const { mounted, instances, finish } = jukebox();
    const pending = mounted.playTrack(0); await flushTasks();
    await mounted[operation]();
    finish('iron_lantern.it', 'obsolete'); await pending;
    assert.equal(mounted.state, 'stopped');
    assert.deepEqual(instances[0].plays, []);
  }
});

test('rapid selection during player initialization waits for the same ready player', async () => {
  const { mounted, instances, fetches, finish } = jukebox({ manualInitialization: true });
  const first = mounted.playTrack(0); await flushTasks();
  const second = mounted.playTrack(1); await flushTasks();
  assert.equal(fetches.size, 0);
  instances[0].initialize(); await flushTasks();
  assert.equal(fetches.size, 1);
  finish('cobalt_glider.it', 'second'); await Promise.all([first, second]);
  assert.deepEqual(instances[0].plays, ['second']);
});

test('jukebox reports a failed latest download and permits retry', async () => {
  const { mounted, fetches, finish, instances, nodes } = jukebox();
  const failed = mounted.playTrack(0); await flushTasks();
  fetches.get('/iron_lantern.it').resolve({ ok: false, status: 404 }); await failed;
  assert.equal(mounted.state, 'stopped');
  assert.match(nodes.get('.jb-title').textContent, /404/);
  const retry = mounted.playTrack(0); await flushTasks();
  finish('iron_lantern.it', 'retry'); await retry;
  assert.deepEqual(instances[0].plays, ['retry']);
});

test('jukebox disposal during buffer decoding closes audio and prevents later restart', async () => {
  const { mounted, fetches, instances, cancelledFrames } = jukebox();
  const buffer = deferred();
  const pending = mounted.playTrack(0); await flushTasks();
  fetches.get('/iron_lantern.it').resolve({ ok: true, arrayBuffer: () => buffer.promise });
  await flushTasks();
  await mounted.dispose();
  buffer.resolve('obsolete'); await pending;
  await mounted.playTrack(1);
  assert.equal(instances[0].closed, true);
  assert.deepEqual(instances[0].plays, []);
  assert.deepEqual(cancelledFrames, [1]);
  assert.equal(fetches.size, 1);
});

function fakeChiptune({ init = true, meta = true, error = null } = {}) {
  const handlers = {};
  const on = (name) => (cb) => { (handlers[name] ??= []).push(cb); };
  const fire = (name, v) => (handlers[name] ?? []).forEach((cb) => cb(v));
  const player = {
    calls: [], closed: 0,
    context: { state: 'running', close() { player.closed++; this.state = 'closed'; return Promise.resolve(); } },
    onInitialized: on('onInitialized'), onMetadata: on('onMetadata'),
    onProgress: on('onProgress'), onError: on('onError'), onSection: on('onSection'),
    playAdaptive() { player.calls.push('playAdaptive'); if (error) queueMicrotask(() => fire('onError', { type: error })); else if (meta) queueMicrotask(() => fire('onMetadata', {})); },
    stop() { player.calls.push('stop'); },
    setSections(plan) { player.calls.push(['plan', plan]); },
    setChannelMute() {},
  };
  if (init) queueMicrotask(() => fire('onInitialized'));
  return player;
}

async function withFetch(routes, fn) {
  const saved = globalThis.fetch;
  globalThis.fetch = async (url) => {
    const body = routes[url];
    if (body === undefined) return { ok: false, status: 404 };
    return { ok: true, status: 200, json: async () => body, arrayBuffer: async () => new ArrayBuffer(8) };
  };
  try { return await fn(); } finally { globalThis.fetch = saved; }
}

const MANIFEST = { sections: { a: [0, 1], b: [2, 2] }, loop: 'a', layers: [{ name: 'x', channels: [0], above: 0 }] };

test('adaptive create starts the loop section once the module is ready', async () => {
  const player = fakeChiptune();
  const music = await withFetch({ 'm.it': 'buf', 'm.json': MANIFEST }, () =>
    CozyAdaptive.create('m.it', 'm.json', { createPlayer: () => player }));
  assert.equal(music.section, 'a');
  assert.deepEqual(player.calls.slice(0, 2), ['playAdaptive', ['plan', { sections: MANIFEST.sections, queue: [], next: false, jump: 'a' }]]);
  music.dispose();
  assert.equal(player.closed, 1);
});

test('adaptive create rejects and closes audio on missing files, bad manifests, load errors and timeouts', async () => {
  const cases = [
    [{ 'm.json': MANIFEST }, {}, /m\.it: HTTP 404/],
    [{ 'm.it': 'buf', 'm.json': { sections: { a: [2, 1] } } }, {}, /section a must be/],
    [{ 'm.it': 'buf', 'm.json': { sections: { a: [0, 1] }, loop: 'z' } }, {}, /unknown section: z/],
    [{ 'm.it': 'buf', 'm.json': MANIFEST }, { error: 'ptr' }, /module failed to load \(ptr\)/],
    [{ 'm.it': 'buf', 'm.json': MANIFEST }, { init: false }, /audio worklet did not load within 20 ms/],
    [{ 'm.it': 'buf', 'm.json': MANIFEST }, { meta: false }, /module did not load within 20 ms/],
  ];
  for (const [routes, behaviour, expected] of cases) {
    const player = fakeChiptune(behaviour);
    await assert.rejects(withFetch(routes, () =>
      CozyAdaptive.create('m.it', 'm.json', { createPlayer: () => player, timeout: 20 })), expected);
    assert.equal(player.closed, 1, String(expected));
  }
});

test('a disposed adaptive player ignores late progress and section reports', () => {
  const { music, player, plans } = adaptive({ loop: [1, 2], other: [3, 3] }, 'loop');
  const heard = [];
  music.onProgress((d) => heard.push(d)).onSection((name) => heard.push(name));
  music.player.stop = () => {};
  music.dispose();
  player.progress({ order: 3, row: 0 });
  player.started({ section: 'other', order: 3, row: 0 });
  assert.equal(music.section, 'loop');
  assert.deepEqual(heard, []);
  assert.equal(plans.length, 1);
});

function stackAndStrings() {
  const strings = new Set();
  let sp = 60000, nextString = 30000;
  const str = () => { const ptr = nextString++; strings.add(ptr); return ptr; };
  return {
    strings,
    extra: {
      HEAP8: new Int8Array(65536),
      stackSave: () => sp,
      stackRestore(v) { sp = v; },
      stackAlloc(n) { sp -= n; return sp; },
      _openmpt_module_ctl_set() {},
      _openmpt_module_ext_get_interface() { return 0; },
      UTF8ToString: () => 'x',
      _openmpt_free_string(ptr) { assert.ok(strings.delete(ptr), `double or foreign free ${ptr}`); },
      _openmpt_module_get_duration_seconds: () => 10,
      _openmpt_module_get_metadata_keys: str,
      _openmpt_module_get_metadata: str,
      _openmpt_module_get_num_subsongs: () => 1,
      _openmpt_module_get_subsong_name: str,
      _openmpt_module_get_channel_name: str,
      _openmpt_module_get_num_instruments: () => 1,
      _openmpt_module_get_instrument_name: str,
      _openmpt_module_get_num_samples: () => 2,
      _openmpt_module_get_sample_name: str,
      _openmpt_module_get_num_orders: () => 2,
      _openmpt_module_get_order_name: str,
      _openmpt_module_get_order_pattern: () => 0,
      _openmpt_module_get_num_patterns: () => 1,
      _openmpt_module_get_pattern_name: str,
      _openmpt_module_get_pattern_num_rows: () => 2,
      _openmpt_module_format_pattern_row_channel: str,
    },
    get sp() { return sp; },
  };
}

test('tempo and pitch changes do not consume the WASM stack', () => {
  const env = stackAndStrings();
  const { processor } = worklet({ extra: env.extra });
  processor.play(new ArrayBuffer(100));
  const before = env.sp;
  for (let i = 0; i < 5000; i++) {
    processor.handleMessage_({ data: { cmd: i % 2 ? 'setTempo' : 'setPitch', val: 1 + i / 1e4 } });
  }
  assert.equal(env.sp, before);
});

test('module metadata frees every string libopenmpt returns', () => {
  const env = stackAndStrings();
  const { processor } = worklet({ extra: env.extra });
  processor.play(new ArrayBuffer(100));
  processor.getMeta();
  assert.equal(env.strings.size, 0);
});

test('a finished module reports its end once', () => {
  const posted = [];
  const { processor } = worklet({ extra: { _openmpt_module_read_float_stereo: () => 0 } });
  processor.play(new ArrayBuffer(100));
  processor.port.postMessage = (m) => posted.push(m.cmd);
  const out = [[new Float32Array(128), new Float32Array(128)]];
  for (let i = 0; i < 10; i++) processor.process([], out, {});
  assert.deepEqual(posted, ['end']);
});

test('jukebox recovers when the audio engine fails to start', async () => {
  const { mounted, instances, finish } = jukebox({ manualInitialization: true });
  const failed = mounted.playTrack(0); await flushTasks();
  instances[0].error({ type: 'Init' }); await failed;
  assert.equal(mounted.state, 'stopped');
  assert.equal(instances[0].closed, true);
  const retry = mounted.playTrack(0); await flushTasks();
  instances[1].initialize(); await flushTasks();
  finish('iron_lantern.it', 'retry'); await retry;
  assert.deepEqual(instances[1].plays, ['retry']);
});

test('jukebox stops and reports a module the engine cannot read', async () => {
  const { mounted, instances, finish, nodes } = jukebox();
  const pending = mounted.playTrack(2); await flushTasks();
  finish('midnight_ferry.it', 'junk'); await pending;
  assert.equal(mounted.state, 'playing');
  instances[0].error({ type: 'ptr' });
  assert.equal(mounted.state, 'stopped');
  assert.match(nodes.get('.jb-title').textContent, /could not play Midnight Ferry \(ptr\)/);
});

test('adaptive create aborts a stalled download at the one deadline and closes audio', async () => {
  const player = fakeChiptune();
  const signals = [];
  const saved = globalThis.fetch;
  globalThis.fetch = (url, { signal } = {}) => {
    signals.push(signal);
    return new Promise((_, reject) => signal?.addEventListener('abort', () => reject(new Error('aborted'))));
  };
  try {
    await assert.rejects(CozyAdaptive.create('m.it', MANIFEST, { createPlayer: () => player, timeout: 20 }),
      /m\.it did not load within 20 ms/);
  } finally { globalThis.fetch = saved; }
  assert.equal(signals.length, 1);
  assert.equal(signals[0].aborted, true);
  assert.equal(player.closed, 1);
});

test('adaptive create failing before the worklet starts leaves no waiter to reject later', async () => {
  const unhandled = [];
  const onUnhandled = (e) => unhandled.push(e);
  process.on('unhandledRejection', onUnhandled);
  try {
    const player = fakeChiptune({ init: false });
    await assert.rejects(withFetch({ 'm.json': MANIFEST }, () =>
      CozyAdaptive.create('m.it', 'm.json', { createPlayer: () => player, timeout: 20 })), /m\.it: HTTP 404/);
    await new Promise((resolve) => setTimeout(resolve, 60)); // past the old per-waiter timeout
  } finally { process.off('unhandledRejection', onUnhandled); }
  assert.deepEqual(unhandled, []);
});

// ---------- the landing page's adaptive demos (index.html) ----------
let landingSource = null;
function landingDemos() {
  const nodes = new Map(), handlers = new Map(), creates = [];
  const node = () => ({ style: {}, textContent: '', innerHTML: '', disabled: false, listeners: {},
    addEventListener(type, fn) { this.listeners[type] = fn; }, click() { return this.listeners.click?.(); } });
  const $ = (id) => { if (!nodes.has(id)) nodes.set(id, node()); return nodes.get(id); };
  const secButtons = ['explore', 'combat', 'boss'].map((sec) => Object.assign(node(), { dataset: { sec } }));
  class FakeAdaptive {
    static create(module, manifest, { intensity } = {}) {
      const request = deferred();
      const music = new FakeAdaptive(module, intensity);
      creates.push({ module, music, resolve: () => request.resolve(music), reject: (e) => request.reject(e) });
      return request.promise;
    }
    constructor(module, intensity) {
      this.module = module; this.disposed = false; this.intensity = intensity; this.section = 'explore';
      this.drivenAfterDispose = 0;
      this.player = { context: { createAnalyser: () => ({ fftSize: 0, getFloatTimeDomainData() {} }) }, gain: { connect() {} } };
    }
    dispose() { this.disposed = true; }
    transitionTo(sec) { if (this.disposed) this.drivenAfterDispose++; this.section = sec; }
    setIntensity(v) { if (this.disposed) this.drivenAfterDispose++; this.intensity = v; }
    onSection() {} onProgress() {} activeLayers() { return []; }
  }
  const jukeboxStops = [];
  let jukeboxOn = false;
  const window = { cozyJukebox: { stopAll: () => { jukeboxStops.push(1); jukeboxOn = false; } } };
  const context = vm.createContext({
    CozyAdaptive: FakeAdaptive, window, devicePixelRatio: 1,
    document: { getElementById: $, querySelectorAll: (sel) => (sel === '[data-sec]' ? secButtons : []) },
    addEventListener(type, fn) { handlers.set(type, fn); },
    requestAnimationFrame: () => 1, cancelAnimationFrame() {},
  });
  if (!landingSource) {
    const html = fs.readFileSync(new URL('../index.html', import.meta.url), 'utf8');
    const start = html.indexOf("import { CozyAdaptive } from './player/cozy-adaptive.js';");
    landingSource = html.slice(start, html.indexOf('</script>', start)).replace(/^\s*import [^\n]+/, '');
  }
  vm.runInContext(landingSource, context);
  const sounding = () => creates.filter((c) => c.settled && !c.music.disposed).map((c) => c.module);
  const settle = async (c, ok = true) => { c.settled = ok; ok ? c.resolve() : c.reject(new Error('nope')); await flushTasks(); };
  return {
    $, creates, settle, sounding, jukeboxStops,
    jukeboxPlay: () => { jukeboxOn = true; handlers.get('cozy:jukebox-play')(); },
    get jukeboxOn() { return jukeboxOn; },
    current: () => vm.runInContext('music', context), // the page's own reference to the playing demo
    section: (sec) => secButtons.find((b) => b.dataset.sec === sec).click(),
    intensity: (v) => $('dIntensity').listeners.input?.({ target: { value: String(v) } }),
  };
}

test('restarting the adaptive demo while a load is pending leaves only the latest playing', async () => {
  const page = landingDemos();
  page.$('dStart').click();
  page.$('dStart').click();
  await page.settle(page.creates[1]);
  await page.settle(page.creates[0]); // the obsolete one resolves last
  assert.deepEqual(page.sounding(), ['demos/iron_lantern.it']);
  assert.equal(page.$('dControls').style.display, 'block');
  assert.equal(page.jukeboxStops.length, 2);
});

const demoIdle = (page) => {
  assert.equal(page.$('dControls').style.display, 'none');
  assert.equal(page.$('dStart').disabled, false);
  assert.equal(page.current(), null);
};

test('a superseded demo load does not drop the page\'s reference to the newer one', async () => {
  const page = landingDemos();
  page.$('dStart').click();
  page.jukeboxPlay();
  page.$('dStart').click();
  await page.settle(page.creates[1]);
  await page.settle(page.creates[0]); // the obsolete one resolves last
  assert.equal(page.current(), page.creates[1].music);
  page.$('dStop').click();
  assert.deepEqual(page.sounding(), []);
  demoIdle(page);
});

// Every interleaving of up to three overlapping demo loads: starts (S), the fake creations
// resolving (+) or rejecting (-) in every order, and at most one interruption anywhere:
// the jukebox starting (J), the demo's Stop (X), or the section and intensity controls (C).
function demoInterleavings() {
  const permutations = (xs) => xs.length < 2 ? [xs]
    : xs.flatMap((x, i) => permutations([...xs.slice(0, i), ...xs.slice(i + 1)]).map((p) => [x, ...p]));
  const merges = (starts, settles, started = 0) => {
    if (!starts.length && !settles.length) return [[]];
    const out = [];
    if (starts.length) {
      for (const rest of merges(starts.slice(1), settles, started + 1)) out.push([starts[0], ...rest]);
    }
    if (settles.length && settles[0].k < started) {
      for (const rest of merges(starts, settles.slice(1), started)) out.push([settles[0], ...rest]);
    }
    return out;
  };
  const words = [];
  for (let n = 1; n <= 3; n++) {
    const starts = Array.from({ length: n }, (_, k) => ({ op: 'S', k }));
    for (const order of permutations([...starts.keys()])) {
      for (let outcomes = 0; outcomes < 1 << n; outcomes++) {
        const settles = order.map((k) => ({ op: 'R', k, ok: !(outcomes >> k & 1) }));
        for (const base of merges(starts, settles)) {
          words.push(base);
          for (let at = 0; at <= base.length; at++) {
            for (const op of ['J', 'X', 'C']) words.push([...base.slice(0, at), { op }, ...base.slice(at)]);
          }
        }
      }
    }
  }
  return words;
}
const wordLabel = (word) => word.map((a) => a.op === 'S' ? `S${a.k}` : a.op === 'R' ? `${a.ok ? '+' : '-'}${a.k}` : a.op).join(' ');

test('every interleaving of demo loads, the jukebox and Stop leaves at most one source and a working Stop', async () => {
  const words = demoInterleavings();
  const failures = [];
  for (const word of words) {
    const page = landingDemos();
    const made = []; // start k -> the creation it made, if any (a start while playing is ignored)
    let lastCreate = null, lastCancel = -1;
    const check = (cond, what) => { if (!cond) throw new Error(what); };
    try {
      for (const [i, a] of word.entries()) {
        if (a.op === 'S') {
          const before = page.creates.length;
          page.$('dStart').click();
          if (page.creates.length > before) { made[a.k] = page.creates[before]; lastCreate = { c: made[a.k], at: i }; }
        } else if (a.op === 'R') {
          if (made[a.k]) await page.settle(made[a.k], a.ok);
        } else if (a.op === 'J') { page.jukeboxPlay(); lastCancel = i; }
        else if (a.op === 'X') { page.$('dStop').click(); lastCancel = i; }
        else { page.section('combat'); page.intensity(0.3); }
        const playing = page.sounding();
        check(playing.length + (page.jukeboxOn ? 1 : 0) <= 1, `two sources after step ${i}`);
        check(page.creates.every((c) => !c.settled || c.music.disposed || c.music === page.current()),
          `a sounding demo the page no longer holds after step ${i}`);
        check(page.creates.every((c) => c.music.drivenAfterDispose === 0), `controls drove a disposed demo after step ${i}`);
      }
      const current = page.current();
      const winner = lastCreate && lastCreate.at > lastCancel && lastCreate.c.settled ? lastCreate.c : null;
      check(current === (winner?.music ?? null), 'the page holds the wrong demo');
      check(page.creates.filter((c) => c.settled && !c.music.disposed).length === (winner ? 1 : 0), 'wrong demo sounding');
      check(page.$('dControls').style.display === (winner ? 'block' : 'none'), 'controls do not match playback');
      page.$('dStop').click();
      check(page.sounding().length === 0, 'something sounds after Stop');
      check(page.current() === null, 'the page still holds a demo after Stop');
      check(page.$('dControls').style.display === 'none', 'controls still shown after Stop');
      check(page.$('dStart').disabled === false, 'Start still disabled after Stop');
    } catch (e) {
      failures.push(`${wordLabel(word)}: ${e.message}`);
    }
  }
  assert.equal(words.length, 2852); // 1 + 3 + 15 start/settle orders × outcomes × interruption slots
  assert.deepEqual(failures.slice(0, 10), [], `${failures.length} of ${words.length} interleavings failed`);
});

test('the jukebox starting cancels a pending adaptive demo', async () => {
  const page = landingDemos();
  page.$('dStart').click();
  page.jukeboxPlay();
  await page.settle(page.creates[0]);
  assert.deepEqual(page.sounding(), []);
  assert.equal(page.$('dStart').disabled, false);
  assert.equal(page.$('dState').textContent, '');
  page.$('dStart').click(); // a later failure of an obsolete load is not reported either
  page.jukeboxPlay();
  await page.settle(page.creates[1], false);
  assert.equal(page.$('dState').textContent, '');
});

// ---------- SID engine (player/sid-worklet.js, player/sid-player.js) ----------
function sidWorklet({ fileMax = 100 } = {}) {
  const posted = [];
  let Processor;
  const exports = {
    memory: { buffer: new ArrayBuffer(65536) },
    crsid_init: () => 1, crsid_file_max: () => fileMax, crsid_file: () => 0, crsid_load: () => 0,
    crsid_poke() {}, crsid_restart() {}, crsid_set_model() {}, crsid_call() {},
    crsid_render: () => 1024, crsid_peek: () => 0, crsid_env: () => 255,
  };
  const context = vm.createContext({
    sampleRate: 48000, Int16Array, Uint8Array,
    WebAssembly: { Module: class {}, Instance: class { constructor() { this.exports = exports; } } },
    AudioWorkletProcessor: class { constructor() { this.port = { postMessage: (m) => posted.push(m) }; } },
    registerProcessor(_name, cls) { Processor = cls; },
  });
  vm.runInContext(fs.readFileSync(new URL('../player/sid-worklet.js', import.meta.url), 'utf8'), context);
  return { processor: new Processor({ processorOptions: { wasm: null } }), posted };
}

test('a SID file the worklet rejects stops the tune it replaces and answers the load', () => {
  const { processor, posted } = sidWorklet();
  processor.command({ cmd: 'load', val: { psid: new Uint8Array(50), org: 0x1000 } });
  assert.equal(processor.playing, true);
  assert.deepEqual(plain(posted.splice(0)), [{ cmd: 'loaded' }]);
  processor.command({ cmd: 'load', val: { psid: new Uint8Array(500), org: 0x1000 } });
  assert.equal(processor.playing, false);
  assert.deepEqual(plain(posted), [{ cmd: 'err', val: 'too large', load: true }]);
  const out = [[new Float32Array(128).fill(1), new Float32Array(128).fill(1)]];
  processor.process([], out);
  assert.ok(out[0][0].every((v) => v === 0), 'silence after a rejected replacement');
  processor.command({ cmd: 'order', val: { order: 2 } });
  assert.equal(processor.playing, false, 'nothing left to seek in');
});

function sidPlayer() {
  const posted = [];
  class AudioWorkletNode { constructor() { this.port = { postMessage: (m) => posted.push(m) }; } connect() {} }
  class AudioContext {
    constructor() { this.destination = {}; this.audioWorklet = { addModule: async () => {} }; }
    createGain() { return { gain: { value: 1 }, connect() {} }; }
  }
  const context = vm.createContext({
    AudioContext, AudioWorkletNode, URL, console, CHUNK_ROWS,
    fetch: async () => ({ arrayBuffer: async () => new ArrayBuffer(0) }),
  });
  const source = fs.readFileSync(new URL('../player/sid-player.js', import.meta.url), 'utf8')
    .replace(/^import [^\n]+/m, '').replace(/import\.meta\.url/g, "'http://localhost/player/sid-player.js'")
    .replace('export class SidPlayer', 'class SidPlayer');
  vm.runInContext(source + ';globalThis.SidPlayer = SidPlayer;', context);
  const player = new context.SidPlayer();
  const events = [];
  for (const name of ['onMetadata', 'onProgress', 'onError']) player[name]((v) => events.push([name, v]));
  return { player, posted, events };
}

test('SidPlayer announces a tune once the worklet accepted it, and reports stereo VU levels', async () => {
  const { player, posted, events } = sidPlayer();
  await flushTasks(); // worklet initialization
  player.play({ psid: new Uint8Array(4), org: 0x1000, meta: { title: 'A' }, orderMap: [0] });
  assert.equal(posted.at(-1).cmd, 'load');
  player.message({ cmd: 'pos', pos: 1, order: 0, row: 3, vu: [1, 0, 0] }); // from the previous tune
  assert.deepEqual(events, []);
  player.message({ cmd: 'loaded' });
  player.message({ cmd: 'pos', pos: 0, order: 0, row: 1, vu: [0.5, 0, 1] });
  assert.deepEqual(events.map(([name]) => name), ['onMetadata', 'onProgress']);
  assert.equal(events[0][1].title, 'A');
  assert.deepEqual(plain(events[1][1].vu), [{ left: 0.5, right: 0.5 }, { left: 0, right: 0 }, { left: 1, right: 1 }]);
  events.length = 0;
  player.play({ psid: new Uint8Array(4), org: null, meta: { title: 'too big' } });
  player.message({ cmd: 'err', val: 'too large', load: true });
  assert.deepEqual(plain(events), [['onError', { type: 'too large', load: true }]]);
});

// ---------- the tracker page (player/index.html over player/tracker.js) with fake audio engines ----------
// What libopenmpt would report for an IT song: the pattern view's empty cells.
const displayMeta = (j) => ({ title: j.title, song: {
  channels: j.patterns[0].channels.map((_, c) => `ch ${c}`), orders: j.order.map((pat) => ({ pat })),
  patterns: j.patterns.map((p) => ({ rows: Array.from({ length: p.rows }, () => p.channels.map(() => '')) })) } });
const moduleMeta = { title: 'Module', tracker: 'Impulse Tracker', song: { channels: ['a', 'b'], orders: [{ pat: 0 }], patterns: [{ rows: [['C-5 01 .. ...', '']] }] } };
// routes: what the server answers before the page script runs ({ body } or { pending }).
function trackerPage({ confirmAnswer = true, search = '', routes: initialRoutes = {}, jsonLimit = MAX_SONG_JSON_BYTES, moduleLimit = MAX_MODULE_BYTES, policy } = {}) {
  const elements = new Map(), listeners = new Map(), engines = [], confirms = [], downloads = [], fetched = [], sources = [];
  const routes = new Map(Object.entries(initialRoutes));
  const gradient = { addColorStop() {} };
  // A 2D context that counts its drawing calls and keeps fillText's strings.
  const draws = { calls: 0, texts: [] };
  const drawing = new Proxy({}, { get: (target, key) => key in target ? target[key]
    : key === 'measureText' ? () => ({ width: 7 }) : String(key).startsWith('create') ? () => gradient
    : (...args) => { draws.calls++; if (key === 'fillText') draws.texts.push(args[0]); } });
  const canvases = [], frames = [];
  class Node {
    constructor(tag = 'div') { this.tagName = tag.toUpperCase(); this.children = []; this.style = {}; this.value = ''; this.textContent = ''; this.title = ''; this.classes = new Set(); }
    get classList() {
      const c = this.classes;
      return { toggle(name, on = !c.has(name)) { on ? c.add(name) : c.delete(name); }, add(name) { c.add(name); }, contains: (name) => c.has(name) };
    }
    // The tracker's markup: every data-ct element becomes a node querySelector finds.
    set innerHTML(v) {
      this.children = []; this.html = v; this.parts = new Map();
      for (const [, tag, name] of v.matchAll(/<(\w+)\b[^>]*?\bdata-ct="([\w-]+)"/g)) this.parts.set(name, new Node(tag));
    }
    querySelector(sel) { const m = /data-ct="([\w-]+)"/.exec(sel); return (m && this.parts?.get(m[1])) ?? null; }
    contains(node) { return node === this || [...(this.parts?.values() ?? [])].some((part) => part.contains(node)) || this.children.includes(node); }
    appendChild(child) { this.children.push(child); }
    append(child) { this.children.push(child); }
    addEventListener() {}
    setAttribute(name, v) { (this.attrs ??= {})[name] = String(v); }
    getAttribute(name) { return this.attrs?.[name] ?? null; }
    matches(sel) { return sel === ':focus-visible' && !!this.focusVisible; } // set by a test: focus reached from the keyboard
    getBoundingClientRect() { return { width: 800, height: 400, left: 0, top: 0 }; }
    getContext() { return drawing; }
    click() { if (this.download) downloads.push(this.download); }
  }
  const pageEl = (id) => { if (!elements.has(id)) elements.set(id, new Node()); return elements.get(id); };
  const body = new Node('body');
  pageEl('url').value = '../songs/lantern_walk.json'; // the song box's value in the markup
  const $ = (id) => pageEl('tracker').parts?.get(id) ?? pageEl(id); // tracker parts, else the page's own
  class Engine {
    constructor(kind) {
      this.kind = kind; this.handlers = []; this.plays = []; this.calls = []; this.autoMeta = true;
      const param = () => ({ value: 1, setValueAtTime() {}, linearRampToValueAtTime() {}, cancelScheduledValues() {} });
      this.context = { state: 'running', currentTime: 0, resume: async () => {}, suspend: async () => {}, close: async () => {},
        createAnalyser: () => ({ fftSize: 0, getFloatTimeDomainData() {} }),
        // note auditions: buffer sources are counted (started, cut) in `sources`
        createBuffer: (n, length) => ({ length, duration: length / 22050, copyToChannel() {} }),
        createGain: () => ({ gain: param(), connect() {}, disconnect() {} }),
        createBufferSource: () => {
          const src = { playbackRate: param(), started: false, cut: false, connect() {}, start() { src.started = true; }, stop(at) { if (at === undefined) src.cut = true; } };
          sources.push(src);
          return src;
        } };
      this.gain = { connect() {} };
      engines.push(this);
      queueMicrotask(() => this.fire('onInitialized'));
    }
    fire(name, v) { for (const [n, fn] of this.handlers) if (n === name) fn(v); }
    onInitialized(fn) { this.handlers.push(['onInitialized', fn]); }
    onError(fn) { this.handlers.push(['onError', fn]); }
    onMetadata(fn) { this.handlers.push(['onMetadata', fn]); }
    onProgress(fn) { this.handlers.push(['onProgress', fn]); }
    play(module) {
      this.plays.push(module);
      this.calls.push('play');
      const meta = module.meta ?? (page.tracker.doc ? displayMeta(page.tracker.doc.json) : moduleMeta);
      if (this.autoMeta) queueMicrotask(() => this.fire('onMetadata', meta));
    }
    stop() { this.calls.push('stop'); }
    pause() {} unpause() {}
    setOrderRow(o, r) { this.calls.push(['seek', o, r]); }
    setChannelMute() {}
    setVol(v) { this.calls.push(['vol', v]); }
    setTempo(v) { this.calls.push(['tempo', v]); }
    setPitch(v) { this.calls.push(['pitch', v]); }
  }
  const fetch = async (url) => {
    fetched.push(url);
    if (url.startsWith('http://localhost/sid/')) // the SID driver, as the site serves it
      return { ok: true, status: 200, text: async () => fs.readFileSync(new URL('../sid/' + url.slice(21), import.meta.url), 'utf8') };
    const route = routes.get(url);
    if (!route) return { ok: false, status: 404 };
    const body = route.pending ? await route.pending.promise : route.body;
    // A real Response, so the page's bounded reader (player/read-bounded.js) reads the body.
    if (body instanceof Response) return body;
    return new Response(body instanceof ArrayBuffer ? body : JSON.stringify(body));
  };
  // The preview worker, run in this realm: the request copies the JSON when it is posted.
  // `policy` stands in for a stricter admission policy. Admission checks answer at once unless
  // held; a held check waits for its release().
  const admits = [];
  let holdAdmits = false, failAdmits = false;
  const createPreviewCompiler = () => ({
    compile(j, o) { const json = structuredClone(j); return compileSong(json, { policy, ...o, fetch }); },
    sample(d, o) { return resolvePreviewSample(structuredClone(d), { ...o, fetch }); },
    admit(j, o) {
      const json = structuredClone(j), check = () => hostedAdmission(json, { policy, ...o });
      if (failAdmits) { admits.push({ json }); return Promise.reject(new Error('preview admit timed out after 10000 ms')); }
      if (!holdAdmits) { admits.push({ json }); return Promise.resolve(check()); }
      const pending = deferred();
      admits.push({ json, release: () => pending.resolve(check()) });
      return pending.promise;
    },
    dispose() {},
  });
  // Timers wait for runTimers() (the admission check's debounce among them).
  const timers = new Map();
  let nextTimer = 1;
  const context = vm.createContext({
    ChiptuneJsPlayer: class extends Engine { constructor() { super('it'); } },
    // Like the real SidPlayer, it keeps a queue of its own under `loads`: the page must not
    // reuse that name on the engine.
    SidPlayer: class extends Engine {
      constructor() { super('sid'); this.loads = []; }
      play(module) { this.loads.push(module); super.play(module); }
    },
    readWav, sidReport, prgFromPsid, TrackerDoc, gridFromSong, updateGridCell, createPreviewCompiler, sidFile,
    gainFromPos, posFromGain, VOLUME_DEFAULT_POS, channelColor, ...cellEdit,
    readBounded, readSongJson: (r) => readSongJson(r, jsonLimit), tooLarge, MAX_SONG_JSON_BYTES: jsonLimit, MAX_MODULE_BYTES: moduleLimit,
    window: { isSecureContext: true, AudioContext: class { get audioWorklet() { return {}; } } },
    document: { getElementById: pageEl, createElement: (tag) => { const n = new Node(tag); if (tag === 'canvas') canvases.push(n); return n; }, body, documentElement: new Node('html') },
    location: { origin: 'http://localhost', search, host: 'localhost', pathname: '/player/' },
    addEventListener(type, fn) { listeners.set(type, [...(listeners.get(type) ?? []), fn]); },
    removeEventListener(type, fn) { listeners.set(type, (listeners.get(type) ?? []).filter((f) => f !== fn)); },
    requestAnimationFrame: (fn) => frames.push(fn), cancelAnimationFrame() {}, devicePixelRatio: 1,
    setTimeout: (fn) => { timers.set(nextTimer, fn); return nextTimer++; }, clearTimeout: (id) => { timers.delete(id); },
    confirm: (text) => { confirms.push(text); return confirmAnswer; },
    fetch, URL, URLSearchParams, Blob, TextDecoder, console, queueMicrotask, structuredClone,
  });
  const strip = (source) => source.replace(/^import [^\n]+$/gm, '');
  const component = strip(fs.readFileSync(new URL('../player/tracker.js', import.meta.url), 'utf8')).replace(/^export /gm, '');
  const html = fs.readFileSync(new URL('../player/index.html', import.meta.url), 'utf8');
  const start = html.indexOf('<script type="module">') + '<script type="module">'.length;
  const source = strip(html.slice(start, html.indexOf('</script>', start)));
  const page = vm.runInContext(`"use strict";
    const mountTracker = (() => { ${component}; return mountTracker; })();
    ${source}
    ;({ tracker, mountTracker })`, context);
  const key = async (k, code = 'Key' + k.toUpperCase(), mods = {}) =>
    Promise.all((listeners.get('keydown') ?? []).map((fn) => fn({ key: k, code, target: body, preventDefault() {}, ...mods })));
  const settled = async () => { for (let i = 0; i < 5; i++) await flushTasks(); };
  const serve = (url, body) => routes.set(url, { body });
  const serveLater = (url) => { const pending = deferred(); routes.set(url, { pending }); return pending; };
  const load = async (url) => { $('url').value = url; $('loadUrl').onclick(); await settled(); };
  const play = async () => { $('play').onclick(); await settled(); };
  const state = () => page.tracker.state;
  const mount = (options) => { const el = new Node(); return { tracker: page.mountTracker(el, options), $: (name) => el.parts.get(name) }; };
  const runTimers = async () => { const due = [...timers.values()]; timers.clear(); for (const fn of due) fn(); await settled(); };
  const holdAdmissions = (on) => { holdAdmits = on; };
  const failAdmissions = (on) => { failAdmits = on; };
  // One animation frame of every mounted tracker, with what it drew.
  const drawFrame = () => {
    draws.calls = 0; draws.texts = [];
    for (const fn of frames.splice(0)) fn();
    return { calls: draws.calls, texts: [...draws.texts] };
  };
  return { tracker: page.tracker, state, $, key, engines, serve, serveLater, load, play, settled, confirms, downloads, mount, fetched,
    admits, holdAdmissions, failAdmissions, runTimers, drawFrame, canvases, sources };
}

const plain = (v) => JSON.parse(JSON.stringify(v)); // objects made in a VM have its prototypes
const pageSong = (title, rows = [8]) => ({ title, samples: [{ name: 'sq', synth: { wave: 'square' } }],
  patterns: rows.map((n) => ({ rows: n, channels: [{}] })), order: rows.map((_, i) => i) });

test('tracker preview (Space) keeps edits unsaved until the JSON is downloaded', async () => {
  const t = trackerPage({ confirmAnswer: false });
  t.serve('a.json', pageSong('A'));
  await t.load('a.json');
  await t.play();
  assert.equal(t.engines[0].plays.length, 1, '▶ played the module compiled on load');
  t.$('edit').onclick();
  await t.key('z');
  assert.deepEqual([t.tracker.doc.dirty, t.state().stale], [true, true]);
  await t.key(' ', 'Space'); // playing and not stale would only pause
  await t.settled();
  assert.equal(t.engines[0].plays.length, 2, 'Space recompiled the edit');
  assert.deepEqual([t.tracker.doc.dirty, t.state().stale], [true, false], 'compiling never clears dirty');
  t.serve('b.json', pageSong('B'));
  await t.load('b.json');
  assert.deepEqual(plain(t.confirms), ['Discard unsaved edits?']);
  assert.equal(t.tracker.doc.json.title, 'A', 'declining keeps the edits');
  t.$('dlJson').onclick();
  assert.deepEqual(plain(t.downloads), ['a.json']);
  assert.equal(t.tracker.doc.dirty, false);
});

test('tracker loading never starts audio; ▶ plays what was loaded', async () => {
  const t = trackerPage();
  t.serve('a.json', pageSong('A'));
  await t.load('a.json');
  assert.equal(t.tracker.doc.json.title, 'A');
  assert.equal(t.engines.length, 0, 'loading a JSON song creates no audio engine');
  assert.equal(t.state().stale, false, 'the load compiled the song');
  assert.match(t.$('meta').textContent, /1ch · 1 patterns · 1 orders/);
  const mod = new ArrayBuffer(16);
  t.serve('m.it', mod);
  await t.load('m.it');
  assert.equal(t.engines.length, 0, 'loading a module creates no audio engine');
  assert.equal(t.tracker.doc, null);
  assert.match(t.$('meta').textContent, /m\.it loaded — press ▶ to play/);
  assert.equal(t.state().grid, null, 'a module shows its patterns once the worklet has it');
  await t.play();
  assert.deepEqual(t.engines.map((e) => e.kind), ['it']);
  assert.deepEqual(new Uint8Array(t.engines[0].plays[0]), new Uint8Array(mod), 'the bytes served');
  assert.equal(t.$('title').textContent, '· Module');
  assert.deepEqual(plain(t.state().grid.channels), ['a', 'b']);

  const m = trackerPage({ search: '?muted=1' });
  m.serve('a.json', pageSong('A'));
  await m.load('a.json');
  await m.play();
  assert.deepEqual(plain(m.engines[0].calls.slice(0, 2)), [['vol', 0], ['vol', 0]], 'muted: volume 0 before anything plays');
  assert.ok(m.engines[0].calls.every((c) => c[0] !== 'vol' || c[1] === 0));
  m.$('vol').oninput(); // the slider cannot unmute
  assert.ok(m.engines[0].calls.every((c) => c[0] !== 'vol' || c[1] === 0));
});

test('tracker tempo and pitch reset to ×1 with ↺ or a double-click, before and during playback', async () => {
  const t = trackerPage({ search: '?muted=1' });
  const html = t.$('tracker').html;
  for (const name of ['tempo', 'pitch'])
    assert.match(html, new RegExp(`<button\\s+class="reset" data-ct="${name}Reset" aria-label="reset ${name} to normal"`), `${name}: a labelled reset button`);
  // before anything plays: the slider moves back, and no engine is created for it
  t.$('tempo').value = '1.5'; t.$('tempo').oninput();
  t.$('tempoReset').onclick();
  assert.equal(t.$('tempo').value, 1);
  t.$('pitch').value = '0.75'; t.$('pitch').oninput();
  t.$('pitch').ondblclick();
  assert.equal(t.$('pitch').value, 1);
  assert.equal(t.engines.length, 0);

  t.serve('a.json', pageSong('A'));
  await t.load('a.json');
  await t.play();
  const engine = t.engines[0];
  const factors = () => plain(engine.calls.filter((c) => c[0] === 'tempo' || c[0] === 'pitch'));
  t.$('tempo').value = '1.5'; t.$('tempo').oninput();
  assert.equal(t.$('tempo').title, 'tempo ×1.5 (double-click resets)');
  t.$('tempoReset').onclick();
  t.$('tempo').value = '0.5'; t.$('tempo').oninput();
  t.$('tempo').ondblclick();
  t.$('pitch').value = '2'; t.$('pitch').oninput();
  t.$('pitchReset').onclick();
  t.$('pitch').value = '0.55'; t.$('pitch').oninput();
  t.$('pitch').ondblclick();
  assert.deepEqual(factors(), [['tempo', 1.5], ['tempo', 1], ['tempo', 0.5], ['tempo', 1],
    ['pitch', 2], ['pitch', 1], ['pitch', 0.55], ['pitch', 1]]);
  assert.deepEqual([t.$('tempo').value, t.$('pitch').value], [1, 1]);
  assert.equal(t.$('pitch').title, 'pitch ×1 (double-click resets)');

  // Space on a keyboard-focused ↺ is the button's own (the browser clicks it), not play/pause;
  // on one focused by a mouse click it still pauses.
  const reset = t.$('tempoReset');
  reset.classList.add('reset'); // the fake markup keeps data-ct names only
  assert.equal(t.state().playing, true);
  reset.focusVisible = true;
  let prevented = false;
  await t.key(' ', 'Space', { target: reset, preventDefault() { prevented = true; } });
  assert.deepEqual([prevented, t.state().playing], [false, true], 'left to the button');
  reset.focusVisible = false;
  await t.key(' ', 'Space', { target: reset });
  assert.equal(t.state().playing, false, 'after a mouse click Space still pauses');
});

test('a hosted tracker has the same resets; its volume slider follows the audio taper', async () => {
  const t = trackerPage();
  const h = t.mount({ mode: 'hosted' });
  assert.equal(await h.tracker.load(pageSong('H')), true);
  await h.tracker.play();
  await t.settled();
  const engine = t.engines.at(-1);
  h.$('tempo').value = '1.25'; h.$('tempo').oninput();
  h.$('tempoReset').onclick();
  h.$('pitch').value = '1.5'; h.$('pitch').oninput();
  h.$('pitch').ondblclick();
  assert.deepEqual(plain(engine.calls.filter((c) => c[0] === 'tempo' || c[0] === 'pitch')),
    [['tempo', 1.25], ['tempo', 1], ['pitch', 1.5], ['pitch', 1]]);

  // the slider speaks in positions, the engine and setVolume() in gain
  const vols = () => plain(engine.calls.filter((c) => c[0] === 'vol').map((c) => c[1]));
  const before = vols().length;
  for (const pos of ['0', '0.5', String(VOLUME_DEFAULT_POS), '1']) { h.$('vol').value = pos; h.$('vol').oninput(); }
  assert.deepEqual(vols().slice(before), [0, gainFromPos(0.5), 1, 1.5]);
  assert.ok(Math.abs(vols().at(-3) - 0.1994) < 1e-3, 'half travel is about -14 dB');
  assert.equal(h.$('vol').getAttribute('aria-valuetext'), '150%');
  h.tracker.setVolume(1);
  assert.equal(h.$('vol').value, VOLUME_DEFAULT_POS, 'setVolume(1) puts the slider where it starts');
  assert.equal(h.$('vol').getAttribute('aria-valuetext'), '100%');
  h.tracker.setVolume(0.5);
  assert.equal(vols().at(-1), 0.5, 'setVolume still takes a gain, exactly');
  assert.equal(h.$('vol').value, posFromGain(0.5));
  // A real range input snaps that position (0.6857) to its 0.01 grid; touching the slider then
  // gives the gain of the step it shows, within one step of what was set.
  h.$('vol').value = String(Math.round(posFromGain(0.5) * 100) / 100);
  h.$('vol').oninput();
  assert.ok(Math.abs(vols().at(-1) - 0.5) < gainFromPos(0.69) - gainFromPos(0.68), `${vols().at(-1)}`);
  assert.match(t.$('tracker').html ?? '', /data-ct="vol" aria-label="volume" aria-valuetext="100%" min="0" max="1" step="0\.01" value="0\.87"/);
  h.tracker.destroy();
});

test('the tracker page opens with nothing loaded unless ?song= names one', async () => {
  const t = trackerPage();
  await t.settled();
  assert.deepEqual(plain(t.fetched), []);
  assert.equal(t.tracker.doc, null);
  assert.equal(t.engines.length, 0);
});

test('tracker ▶ with nothing loaded loads the song box, then plays', async () => {
  const t = trackerPage({ search: '?muted=1' });
  t.serve('../songs/lantern_walk.json', pageSong('Box'));
  await t.play();
  assert.equal(t.tracker.doc.json.title, 'Box');
  assert.equal(t.engines[0].plays.length, 1);
  assert.equal(t.state().playing, true);
  assert.ok(t.engines[0].calls.every((c) => c[0] !== 'vol' || c[1] === 0), 'muted');
});

test('tracker ▶ during a pending ?song= load waits for it and plays it; a new Load supersedes both', async () => {
  const pending = deferred();
  const t = trackerPage({ search: '?muted=1&song=s.json', routes: { 's.json': { pending } } });
  await t.play(); // the deep-linked song is still downloading
  assert.equal(t.engines.length, 0);
  pending.resolve(pageSong('S'));
  await t.settled();
  assert.equal(t.tracker.doc.json.title, 'S', 'the load was not cancelled');
  assert.equal(t.engines[0].plays.length, 1);
  assert.equal(t.state().playing, true);
  assert.deepEqual(plain(t.engines[0].calls.slice(0, 2)), [['vol', 0], ['vol', 0]], 'muted before it played');

  const later = deferred();
  const u = trackerPage({ search: '?song=a.json', routes: { 'a.json': { pending: later } } });
  await u.play(); // waits for a.json
  u.serve('b.json', pageSong('B'));
  await u.load('b.json'); // an explicit Load replaces a.json and the waiting ▶
  later.resolve(pageSong('A'));
  await u.settled();
  assert.equal(u.tracker.doc.json.title, 'B');
  assert.equal(u.engines.length, 0, 'loading never starts audio');
});

test('tracker loads: the newest request wins; ■ cancels a waiting ▶ but never the load', async () => {
  const t = trackerPage();
  const slow = t.serveLater('slow.json');
  t.serve('fast.json', pageSong('fast'));
  await t.load('slow.json');
  await t.load('fast.json');
  slow.resolve(pageSong('slow'));
  await t.settled();
  assert.equal(t.tracker.doc.json.title, 'fast');
  const pending = t.serveLater('later.json');
  await t.load('later.json');
  await t.play(); // waits for the load
  t.$('stop').onclick();
  pending.resolve(pageSong('later'));
  await t.settled();
  assert.equal(t.tracker.doc.json.title, 'later', 'a deep link then ■ still shows the song');
  assert.equal(t.engines.length, 0, 'the ▶ that waited for it was cancelled');
  assert.equal(t.state().started, false);
  await t.play();
  assert.deepEqual([t.engines.length, t.state().started], [1, true], 'the next ▶ plays it');
});

test('tracker ignores late events from a replaced engine and a replaced module', async () => {
  const t = trackerPage();
  t.serve('a.json', pageSong('A'));
  await t.load('a.json');
  await t.play();
  const it = t.engines[0];
  const psid = new Uint8Array(0x80); psid.set([0x50, 0x53, 0x49, 0x44]); // "PSID"
  psid.set([...'Tune'].map((c) => c.charCodeAt(0)), 0x16);
  t.$('file').onchange({ target: { files: [{ name: 'tune.sid', arrayBuffer: async () => psid.buffer }] } });
  await t.settled();
  assert.equal(t.engines.length, 1, 'loading the SID file starts nothing');
  assert.equal(t.$('title').textContent, '· Tune');
  await t.play();
  assert.equal(t.state().player.kind, 'sid');
  assert.equal(t.$('title').textContent, '· Tune');
  it.fire('onMetadata', { title: 'late IT', song: { channels: ['x'], patterns: [], orders: [] } });
  it.fire('onProgress', { pos: 9, order: 4, row: 2, pattern: 0 });
  it.fire('onError', { type: 'Process' });
  assert.equal(t.$('title').textContent, '· Tune');
  assert.deepEqual(plain(t.state().grid.channels), []);
  assert.doesNotMatch(t.$('meta').textContent, /error/);

  const t2 = trackerPage();
  t2.serve('a.json', pageSong('A'));
  await t2.load('a.json');
  await t2.play();
  const engine = t2.engines[0];
  engine.autoMeta = false;
  t2.serve('b.json', pageSong('B'));
  await t2.load('b.json');
  await t2.play(); // B's metadata is still on its way
  t2.serve('c.json', pageSong('C'));
  await t2.load('c.json');
  engine.fire('onMetadata', { title: 'B', tracker: 'stale B', song: {} }); // of a module that was replaced
  assert.doesNotMatch(t2.$('meta').textContent, /stale B/, 'metadata of a module loaded over');
  await t2.play();
  t2.serve('d.json', pageSong('D'));
  await t2.load('d.json');
  await t2.play();
  engine.fire('onMetadata', { title: 'C', tracker: 'stale C', song: {} });
  engine.fire('onProgress', { pos: 3, order: 0, row: 5, pattern: 0 });
  assert.doesNotMatch(t2.$('meta').textContent, /stale C/, 'metadata of a superseded play');
  assert.notEqual(t2.$('pos').textContent.includes('row 05'), true, 'progress of the module being replaced');
  engine.fire('onMetadata', { ...displayMeta(t2.tracker.doc.json), tracker: 'fresh D', dur: 42 });
  assert.match(t2.$('meta').textContent, /^fresh D · 1ch .* ~0:01 estimated length/, 'a song keeps its estimate (the engine times its seek bar)');
  assert.equal(t2.$('title').textContent, '· D');
});

test('tracker clamps a cursor kept from a longer pattern before entering a note', async () => {
  const t = trackerPage();
  t.serve('a.json', pageSong('A', [64, 4]));
  await t.load('a.json');
  t.$('edit').onclick();
  await t.key('ArrowUp'); // row 63 of the 64-row pattern
  assert.equal(t.state().cursor.row, 63);
  await t.play();
  t.engines[0].fire('onProgress', { pos: 1, order: 1, row: 0, pattern: 1 }); // playback moves the view
  await t.key('z');
  const ch = t.tracker.doc.json.patterns[1].channels[0];
  assert.deepEqual(plain(Object.keys(ch)), ['3']);
  assert.match(t.state().grid.patterns[1].rows[3][0], /^C-5/);
  assert.equal(t.tracker.doc.json.patterns[0].channels[0][63], undefined);
});

test('tracker validates IT songs like the CLI before compiling them', async () => {
  const t = trackerPage();
  const bad = pageSong('bad', [4]);
  bad.patterns[0].channels[0][4] = { note: 'C-5', instrument: 0 };
  t.serve('bad.json', bad);
  await t.load('bad.json');
  assert.match(t.$('meta').textContent, /Invalid song[\s\S]*row 4: row outside pattern/);
  assert.equal(t.engines.length, 0);
  assert.equal(t.tracker.doc, null);
});

test('tracker keys enter a note off with a and a note cut with 1', async () => {
  const t = trackerPage();
  t.serve('a.json', pageSong('A'));
  await t.load('a.json');
  t.$('edit').onclick();
  await t.key('a');
  await t.key('1', 'Digit1');
  assert.deepEqual(plain(t.tracker.doc.json.patterns[0].channels[0]), { 0: { note: '==' }, 1: { note: '^^' } });
  assert.match(t.state().grid.patterns[0].rows[1][0], /^\^\^\^/);
});

test('tracker undo and redo with Ctrl+Z and Shift+Ctrl+Z; Ctrl+S saves', async () => {
  const t = trackerPage();
  t.serve('a.json', pageSong('A'));
  await t.load('a.json');
  t.$('edit').onclick();
  await t.key('z');
  assert.match(t.state().grid.patterns[0].rows[0][0], /^C-5 01v30/);
  assert.equal(t.tracker.doc.dirty, true);
  await t.key('z', 'KeyZ', { ctrlKey: true });
  assert.equal(t.state().grid.patterns[0].rows[0][0], EMPTY_CELL);
  assert.deepEqual(plain(t.tracker.doc.json.patterns[0].channels[0]), {});
  assert.equal(t.tracker.doc.dirty, false, 'undone back to the loaded song');
  await t.key('Z', 'KeyZ', { metaKey: true, shiftKey: true });
  assert.match(t.state().grid.patterns[0].rows[0][0], /^C-5 01v30/);
  assert.equal(t.tracker.doc.dirty, true);
  await t.key('s', 'KeyS', { ctrlKey: true });
  assert.deepEqual(plain(t.downloads), ['a.json'], 'the public page saves by downloading');
  assert.equal(t.tracker.doc.dirty, false);
  assert.equal(t.engines.length, 1, 'only the audition made an engine');
  assert.equal(t.engines[0].plays.length, 0);
});

test('stop() cuts a sounding note preview and voids one still preparing; a load does too', async () => {
  const t = trackerPage();
  t.serve('a.json', pageSong('A'));
  await t.load('a.json');
  t.$('edit').onclick();
  await t.key('z');
  await t.settled();
  assert.equal(t.sources.length, 1, 'the entered note was previewed');
  assert.equal(t.sources[0].started, true);
  t.tracker.stop();
  assert.equal(t.sources[0].cut, true, 'stop() cuts the sounding preview');
  // a preview still on its way (its sample not resolved yet) never starts after stop()
  t.$('edit').onclick(); t.$('edit').onclick(); // edit mode stays on
  t.key('x');
  t.tracker.stop();
  await t.settled();
  assert.equal(t.sources.length, 1, 'no preview started after stop()');
  // a load cuts a sounding preview of the song it replaces
  await t.key('c');
  await t.settled();
  assert.equal(t.sources.length, 2);
  assert.equal(t.sources[1].cut, false);
  t.serve('b.json', pageSong('B'));
  await t.load('b.json');
  assert.equal(t.tracker.doc.json.title, 'B');
  assert.equal(t.sources[1].cut, true, 'the load cut the old song\'s preview');
});

test('tracker loads a SID song silently with its SID bar and voice names', async () => {
  const t = trackerPage();
  const song = JSON.parse(fs.readFileSync(new URL('./fixtures/sid_hedgerow_reel.json', import.meta.url), 'utf8'));
  delete song.channelnames;
  t.serve('reel.json', song);
  await t.load('reel.json');
  assert.equal(t.engines.length, 0);
  assert.ok(t.$('sidBar').classList.contains('show'));
  assert.equal(t.$('dlSid').disabled, false);
  assert.equal(t.$('dlIt').disabled, true);
  assert.deepEqual(plain(t.state().grid.channels), ['voice 1', 'voice 2', 'voice 3']);
  assert.match(t.$('meta').textContent, /^SID 6581 · 3ch/);
  assert.match(t.$('sidStats').textContent, /\S/);
  t.$('dlPrg').onclick();
  await t.settled();
  assert.deepEqual(plain(t.downloads), [song.title.replace(/\W+/g, '_') + '.prg']);
  await t.play();
  assert.equal(t.engines[0].kind, 'sid');
  assert.ok(t.engines[0].plays[0].psid instanceof Uint8Array);
});

test('one hosted tracker opens song after song, each with its own assets; a refused song keeps the last ones', async () => {
  const t = trackerPage();
  const h = hostedRepair(t, { assets: {} });
  const bigSong = (title) => ({ ...pageSong(title), samples: [{ name: 'big', asset: 'big' }] });
  const big = { big: { frames: 5_000_000, channels: 1, samplerate: 44100, sha256: '00' } }; // no bytes: never decoded
  assert.equal(await h.tracker.load(pageSong('First')), true);
  assert.equal(h.tracker.state.admission.ok, true);
  // the next song brings its own entries: its admission judges the asset it names by them
  assert.equal(await h.tracker.load(bigSong('Second'), { assets: big }), true, 'opens for repair');
  assert.equal(h.tracker.doc.json.title, 'Second');
  assert.match(h.tracker.state.admission.errors.join('\n'), /sample data is 10000000 bytes/);
  // a refused song leaves the song and the entries it was shown with
  assert.equal(await h.tracker.load({ ...pageSong('Bad'), patterns: 'none' }, { assets: {} }), false);
  assert.equal(h.tracker.doc.json.title, 'Second');
  h.tracker.doc.setCell(0, 0, 0, { note: 'C-5', instrument: 0 });
  await t.runTimers();
  assert.match(h.tracker.state.admission.errors.join('\n'), /sample data is 10000000 bytes/, 'still judged with the entries it loaded with');
  // without `assets` a load keeps the current entries
  assert.equal(await h.tracker.load(bigSong('Third')), true);
  assert.match(h.tracker.state.admission.errors.join('\n'), /sample data is 10000000 bytes/);
  h.tracker.destroy();
});

test('a hosted tracker admits songs like the studio and saves through onSaveRequest', async () => {
  const t = trackerPage();
  const saves = [], dirt = [];
  const h = t.mount({ mode: 'hosted', onSaveRequest: (json) => saves.push(json), onDirtyChange: (d) => dirt.push(d) });
  assert.equal(h.$('instPath').hidden, true, 'no file samples in hosted mode');
  for (const b of ['dlJson', 'dlIt', 'dlSid', 'dlPrg']) assert.equal(h.$(b).hidden, true, `${b}: downloads come from the server`);
  assert.equal(await h.tracker.load({ ...pageSong('X'), patterns: 'none' }), false, 'not song JSON: refused');
  assert.match(h.$('meta').textContent, /^error: samples, patterns and order must be arrays/);
  assert.equal(h.tracker.doc, null);
  assert.equal(await h.tracker.load(pageSong('H')), true);
  h.tracker.doc.setCell(0, 0, 0, { note: 'C-5', instrument: 0 });
  assert.deepEqual(dirt, [true]);
  h.$('dlJson').onclick();
  assert.equal(h.tracker.doc.dirty, true, 'a download is not a hosted save');
  h.tracker.doc.setCell(0, 1, 0, { note: 'D-5', instrument: 0 });
  await t.key('s', 'KeyS', { ctrlKey: true, target: h.$('pat') });
  await t.settled();
  assert.equal(saves.length, 1);
  assert.deepEqual(plain(saves[0].patterns[0].channels[0]), { 0: { note: 'C-5', instrument: 0 }, 1: { note: 'D-5', instrument: 0 } });
  saves[0].title = 'changed';
  assert.equal(h.tracker.doc.json.title, 'H', 'onSaveRequest gets a copy');
  h.tracker.doc.markSaved();
  assert.deepEqual(dirt, [true, false]);
  assert.equal(t.engines.length, 0);
  h.tracker.destroy();
});

test('a hosted save marks the version it saved, not an edit made while it was in flight', async () => {
  const t = trackerPage();
  const saves = [], dirt = [];
  const h = t.mount({ mode: 'hosted', onSaveRequest: (json, ctx) => saves.push({ json, ctx }), onDirtyChange: (d) => dirt.push(d) });
  assert.equal(await h.tracker.load(pageSong('H')), true);
  h.tracker.doc.setCell(0, 0, 0, { note: 'C-5', instrument: 0 });
  await t.key('s', 'KeyS', { ctrlKey: true, target: h.$('pat') });
  await t.settled();
  assert.equal(saves.length, 1);
  assert.equal(typeof saves[0].ctx?.markSaved, 'function');
  h.tracker.doc.setCell(0, 1, 0, { note: 'D-5', instrument: 0 }); // lands before the save completes
  saves[0].ctx.markSaved();
  assert.equal(h.tracker.doc.dirty, true, 'the later edit is still unsaved');
  assert.deepEqual(dirt, [true]);
  h.tracker.doc.undo();
  assert.equal(h.tracker.doc.dirty, false, 'undo returns to the saved version');
  assert.deepEqual(dirt, [true, false]);
  h.tracker.destroy();
});

test('tracker keys reach only the tracker that has focus; the public page also takes unfocused keys', async () => {
  const t = trackerPage();
  t.serve('a.json', pageSong('A'));
  await t.load('a.json');
  const h = t.mount({ mode: 'hosted' });
  assert.equal(await h.tracker.load(pageSong('H')), true);
  h.$('edit').onclick();
  t.$('edit').onclick();
  await t.key('z', 'KeyZ', { target: h.$('pat') });
  assert.equal(h.tracker.doc.json.patterns[0].channels[0][0]?.note, 'C-5', 'the focused tracker took the note');
  assert.equal(t.tracker.doc.dirty, false, 'the page tracker did not');
  await t.key('z'); // nothing focused: the public page (globalKeys) only
  assert.equal(t.tracker.doc.json.patterns[0].channels[0][0]?.note, 'C-5');
  assert.equal(h.tracker.doc.json.patterns[0].channels[0][1], undefined, 'the hosted tracker ignores unfocused keys');
  await t.key('z', 'KeyZ', { ctrlKey: true, target: h.$('pat') });
  assert.deepEqual([h.tracker.doc.dirty, t.tracker.doc.dirty], [false, true], 'undo went to the focused tracker');
  h.tracker.destroy();
  await t.key('z', 'KeyZ', { ctrlKey: true });
  assert.equal(t.tracker.doc.dirty, false, 'the page tracker still has its keys after the other one went');
});

test('a hosted tracker asks the host for exports', async () => {
  const t = trackerPage();
  const requests = [];
  const h = t.mount({ mode: 'hosted', onExportRequest: (r) => requests.push(r) });
  for (const b of ['dlJson', 'dlIt', 'dlSid', 'dlPrg']) assert.equal(h.$(b).hidden, undefined, `${b} shows with a host callback`);
  assert.equal(await h.tracker.load(pageSong('H')), true);
  h.tracker.doc.setCell(0, 0, 0, { note: 'C-5', instrument: 0 });
  h.$('dlIt').onclick();
  h.$('dlSid').onclick(); // disabled for an IT song
  h.$('dlJson').onclick();
  await t.settled();
  assert.deepEqual(plain(requests.map(({ json, ...r }) => r)), [
    { format: 'it', version: h.tracker.doc.version, dirty: true }, { format: 'json', version: h.tracker.doc.version, dirty: true }]);
  assert.equal(requests[0].json.patterns[0].channels[0][0].note, 'C-5');
  requests[0].json.title = 'changed';
  assert.equal(h.tracker.doc.json.title, 'H', 'the host gets a copy');
  assert.deepEqual(t.downloads, [], 'nothing is downloaded in the page');
  assert.equal(h.tracker.doc.dirty, true, 'an export is not a save');
  h.tracker.destroy();
});

// A song the stricter policy (one sample) refuses; removing the second sample repairs it.
const twoSampleSong = (title) => ({ ...pageSong(title), samples: [{ name: 'sq', synth: { wave: 'square' } }, { name: 'tri', synth: { wave: 'triangle' } }] });
const strict = { ...POLICY, maxSamples: 1 };
function hostedRepair(t, options = {}) {
  const saves = [], exports = [], changes = [];
  const h = t.mount({ mode: 'hosted', onSaveRequest: (json) => saves.push(json), onExportRequest: (r) => exports.push(r),
    onAdmissionChange: (a) => changes.push(plain(a)), ...options });
  return { ...h, saves, exports, changes };
}

const refusal = 'samples: 2 samples (limit 1)';
const admitted = (ok, checking = false) => ({ ok, errors: ok ? [] : [refusal], checking });

test('a hosted draft that fails admission opens for repair with its errors shown', async () => {
  const t = trackerPage({ policy: strict });
  const h = hostedRepair(t);
  assert.equal(await h.tracker.load(twoSampleSong('Old draft')), true, 'it opens');
  assert.deepEqual(plain(h.tracker.state.admission), admitted(false));
  assert.deepEqual(h.changes, [admitted(false)]);
  assert.equal(h.$('admission').hidden, false);
  assert.match(h.$('admission').textContent, /preview, save and export.*\n• samples: 2 samples \(limit 1\)/);
  assert.equal(h.tracker.state.grid.patterns.length, 1, 'the pattern view shows it');
  assert.equal(h.tracker.doc.json.title, 'Old draft');
  h.$('edit').onclick();
  await t.key('z', 'KeyZ', { target: h.$('pat') });
  assert.equal(h.tracker.doc.json.patterns[0].channels[0][0]?.note, 'C-5', 'editing works');
  // A file sample is song JSON too: it opens, listed among the errors.
  const fileSong = { ...pageSong('F'), samples: [{ name: 'kick', file: 'library/samples/kick.wav' }] };
  assert.equal(await h.tracker.load(fileSong), true);
  assert.match(h.tracker.state.admission.errors.join('\n'), /samples\[0\]: hosted songs use synth or asset samples/);
  // Not song JSON at all: refused, and the open song stays.
  assert.equal(await h.tracker.load({ title: 'x', samples: [], patterns: [{ rows: 'many' }], order: [0] }), false);
  assert.equal(h.tracker.doc.json.title, 'F');
  assert.match(h.$('meta').textContent, /^error: /);
  // A song that passes opens as before, and the panel goes.
  assert.equal(await h.tracker.load(pageSong('Fine')), true);
  assert.deepEqual(plain(h.tracker.state.admission), admitted(true));
  assert.equal(h.$('admission').hidden, true);
  assert.deepEqual(h.changes.at(-1), admitted(true));
  h.tracker.destroy();
});

test('a refused song as large as validation allows draws only the visible rows and channels', async () => {
  const t = trackerPage();
  const h = hostedRepair(t);
  const channels = Array.from({ length: 64 }, (_, c) => c === 63 ? { 1023: { note: 'C-5', instrument: 0 } } : {});
  const wide = { title: 'Wide', samples: [{ name: 'sq', synth: { wave: 'square' } }], patterns: [{ rows: 1024, channels }], order: [0] };
  assert.equal(await h.tracker.load(wide), true);
  assert.match(h.tracker.state.admission.errors.join('\n'), /1024 rows \(limit 256\)/);
  const first = t.drawFrame();
  assert.ok(first.texts.includes('00') && first.calls < 1500, `the top of the pattern (${first.calls} calls)`);
  h.$('edit').onclick();
  await t.key('End', 'End', { target: h.$('pat') });
  await t.key('ArrowLeft', 'ArrowLeft', { target: h.$('pat') }); // wraps to the last channel
  assert.deepEqual(plain(h.tracker.state.cursor), { row: 1023, ch: 63 });
  const last = t.drawFrame();
  assert.ok(last.texts.includes('1023') && last.texts.includes('C-5'), 'the last row and channel are drawn');
  assert.ok(last.calls < 1500, `a frame draws what is on screen (${last.calls} calls)`);
  assert.deepEqual(t.canvases, [], 'no off-screen canvas');
  const built = Object.keys(h.tracker.state.grid.patterns[0].rows).length;
  assert.ok(built < 80, `grid rows are built as they are drawn (${built} of 1024)`);
  h.tracker.destroy();
});

test('note preview refuses an asset over the sample size limit before decoding it', async () => {
  const t = trackerPage();
  const assets = { big: { frames: 5_000_000, channels: 1, samplerate: 44100, sha256: '00' } }; // no bytes: never decoded
  const h = hostedRepair(t, { assets });
  assert.equal(await h.tracker.load({ ...pageSong('Big'), samples: [{ name: 'big', asset: 'big' }] }), true, 'opens for repair');
  assert.match(h.tracker.state.admission.errors.join('\n'), /sample data is 10000000 bytes/);
  h.$('edit').onclick();
  await t.key('z', 'KeyZ', { target: h.$('pat') });
  await t.settled();
  assert.equal(h.$('meta').textContent, 'note preview: asset "big" is 10000000 bytes as 16-bit PCM (limit 8388608)');
  await assert.rejects(resolvePreviewSample({ asset: 'big' }, { mode: 'hosted', assets }), /10000000 bytes as 16-bit PCM/);
  await assert.rejects(resolvePreviewSample({ asset: 'big' }, { mode: 'hosted', assets: { big: { ...assets.big, frames: 1000 } } }),
    /has no bytes to resolve/, 'an asset within the limit goes on to the resolver');
  h.tracker.destroy();
});

test('a hosted song that fails admission refuses ▶, save and export with the reason until an edit fixes it', async () => {
  const t = trackerPage({ policy: strict });
  const h = hostedRepair(t);
  await h.tracker.load(twoSampleSong('Draft'));
  await h.tracker.play();
  await t.key(' ', 'Space', { target: h.$('pat') });
  await t.settled();
  assert.equal(t.engines.length, 0, 'nothing plays');
  assert.match(h.$('meta').textContent, /^preview waits until the song passes the studio's checks: samples: 2 samples \(limit 1\)/);
  await t.key('s', 'KeyS', { ctrlKey: true, target: h.$('pat') });
  await t.settled();
  assert.deepEqual(h.saves, []);
  assert.match(h.$('meta').textContent, /^save waits until the song passes the studio's checks: samples: 2 samples/);
  h.$('dlJson').onclick();
  h.$('dlIt').onclick();
  await t.settled();
  assert.deepEqual(h.exports, []);
  assert.match(h.$('meta').textContent, /^export waits until the song passes the studio's checks/);
  assert.equal(t.admits.length, 0, 'the load judged this version');

  // An edit that does not fix it: re-checked once edits pause, still refused.
  h.tracker.doc.setCell(0, 0, 0, { note: 'C-5', instrument: 1 });
  assert.deepEqual(plain(h.tracker.state.admission), admitted(false, true), 'checking until the debounce runs');
  assert.match(h.$('admission').textContent, /checking your edit/);
  await t.runTimers();
  assert.equal(t.admits.length, 1);
  assert.deepEqual(h.changes, [admitted(false), admitted(false, true), admitted(false)]);
  await t.key('s', 'KeyS', { ctrlKey: true, target: h.$('pat') });
  await t.settled();
  assert.deepEqual(h.saves, []);
  assert.equal(t.admits.length, 1, 'a checked version is not checked again');

  // Two quick edits fix it; a save right away checks the newest version at once and goes ahead.
  h.tracker.doc.setCell(0, 0, 0, { note: 'C-5', instrument: 0 });
  h.tracker.doc.removeSample(1);
  await t.key('s', 'KeyS', { ctrlKey: true, target: h.$('pat') });
  await t.settled();
  assert.equal(t.admits.length, 2);
  assert.equal(h.saves.length, 1);
  assert.equal(h.saves[0].samples.length, 1);
  await t.runTimers();
  assert.equal(t.admits.length, 2, 'the debounced check was not needed');
  assert.deepEqual(plain(h.tracker.state.admission), admitted(true));
  assert.deepEqual(h.changes.at(-1), admitted(true));
  assert.equal(h.$('admission').hidden, true);
  await h.tracker.play();
  assert.equal(t.engines.length, 1);
  assert.equal(t.engines[0].plays.length, 1, '▶ plays the repaired song');
  h.$('dlJson').onclick();
  await t.settled();
  assert.deepEqual(h.exports.map((r) => r.format), ['json']);

  // An edit that breaks it again blocks once its check says so; undo repairs it.
  h.tracker.doc.addSample({ name: 'saw', synth: { wave: 'saw' } });
  await t.runTimers();
  assert.equal(h.tracker.state.admission.ok, false);
  h.tracker.stop();
  await h.tracker.play();
  assert.equal(t.engines[0].plays.length, 1, 'the broken edit is not previewed');
  h.tracker.doc.undo();
  await t.runTimers();
  assert.equal(h.tracker.state.admission.ok, true);
  h.tracker.destroy();
});

test('an edit that breaks a passing song is checked before save or export hands it on', async () => {
  const t = trackerPage({ policy: strict });
  const h = hostedRepair(t);
  await h.tracker.load(pageSong('Passing'));
  h.tracker.doc.addSample({ name: 'saw', synth: { wave: 'saw' } }); // two samples: refused
  await t.key('s', 'KeyS', { ctrlKey: true, target: h.$('pat') }); // before the debounce
  h.$('dlJson').onclick();
  await t.settled();
  assert.deepEqual([h.saves, h.exports], [[], []], 'the invalid snapshot never reaches the host');
  assert.equal(t.admits.length, 1, 'save and export share one check');
  assert.match(h.$('meta').textContent, /^export waits .*samples: 2 samples/);
  assert.deepEqual(plain(h.tracker.state.admission), admitted(false));
  h.tracker.doc.undo();
  h.$('dlJson').onclick();
  await t.settled();
  assert.equal(h.exports.length, 1);
  assert.equal(h.exports[0].json.samples.length, 1);
  h.tracker.destroy();
});

test("a save or export waiting for its check is cancelled when another song loads", async () => {
  const t = trackerPage({ policy: strict });
  const h = hostedRepair(t);
  await h.tracker.load(pageSong('A'));
  h.tracker.doc.setCell(0, 0, 0, { note: 'C-5', instrument: 0 }); // a version not checked yet
  t.holdAdmissions(true);
  const songB = deferred();
  const loading = h.tracker.load(songB.promise); // B is loading
  await t.key('s', 'KeyS', { ctrlKey: true, target: h.$('pat') }); // save and export A meanwhile
  h.$('dlJson').onclick();
  await t.settled();
  assert.equal(t.admits.length, 1, "A's check is in flight");
  songB.resolve(pageSong('B'));
  assert.equal(await loading, true, 'B loads before A is answered');
  assert.equal(h.tracker.doc.json.title, 'B');
  t.admits[0].release(); // A passes, too late
  await t.settled();
  assert.deepEqual([h.saves, h.exports], [[], []], "A's snapshot never reaches a host now showing B");
  assert.doesNotMatch(h.$('meta').textContent, /waits|error/);
  // B's own save goes ahead.
  t.holdAdmissions(false);
  await t.key('s', 'KeyS', { ctrlKey: true, target: h.$('pat') });
  await t.settled();
  assert.deepEqual(h.saves.map((j) => j.title), ['B']);
  h.tracker.destroy();
});

test('a check that fails to run refuses save and export, and is tried again', async () => {
  const t = trackerPage({ policy: strict });
  const h = hostedRepair(t);
  await h.tracker.load(pageSong('Passing'));
  h.tracker.doc.setCell(0, 0, 0, { note: 'C-5', instrument: 0 });
  t.failAdmissions(true);
  await t.runTimers();
  const failed = 'checking the song failed: preview admit timed out after 10000 ms';
  assert.deepEqual(plain(h.tracker.state.admission), { ok: false, errors: [failed], checking: false });
  assert.deepEqual(h.changes.at(-1), { ok: false, errors: [failed], checking: false });
  await t.key('s', 'KeyS', { ctrlKey: true, target: h.$('pat') });
  h.$('dlJson').onclick();
  await t.settled();
  assert.deepEqual([h.saves, h.exports], [[], []], 'the earlier success no longer counts');
  assert.match(h.$('meta').textContent, /^export waits .*checking the song failed/);
  t.failAdmissions(false);
  await t.key('s', 'KeyS', { ctrlKey: true, target: h.$('pat') });
  await t.settled();
  assert.equal(h.saves.length, 1, 'the next save checks again');
  assert.deepEqual(plain(h.tracker.state.admission), admitted(true));
  h.tracker.destroy();
});

test("a newer edit's admission result wins over an older edit's", async () => {
  const t = trackerPage({ policy: strict });
  const h = hostedRepair(t);
  await h.tracker.load(twoSampleSong('Draft'));
  t.holdAdmissions(true);
  h.tracker.doc.setCell(0, 0, 0, { note: 'C-5', instrument: 1 }); // still two samples
  await t.runTimers();
  h.tracker.doc.removeSample(1); // the fix
  await t.runTimers();
  assert.equal(t.admits.length, 2, 'both checks are in flight');
  assert.equal(t.admits[1].json.samples.length, 1, 'each check has its own snapshot');
  t.admits[0].release(); // the older check answers first: dropped
  await t.settled();
  assert.deepEqual(plain(h.tracker.state.admission), admitted(false, true));
  t.admits[1].release();
  await t.settled();
  assert.deepEqual(plain(h.tracker.state.admission), admitted(true));
  // Older last: the newer answer stands.
  h.tracker.doc.addSample({ name: 'saw', synth: { wave: 'saw' } }); // broken
  await t.runTimers();
  h.tracker.doc.undo(); // fixed
  await t.runTimers();
  t.admits[3].release();
  await t.settled();
  t.admits[2].release();
  await t.settled();
  assert.deepEqual(plain(h.tracker.state.admission), admitted(true));
  // A load supersedes a check in flight.
  h.tracker.doc.addSample({ name: 'saw', synth: { wave: 'saw' } });
  await t.runTimers();
  t.holdAdmissions(false);
  await h.tracker.load(pageSong('Next'));
  t.admits[4].release();
  await t.settled();
  assert.deepEqual(plain(h.tracker.state.admission), admitted(true));
  assert.equal(h.tracker.doc.json.title, 'Next');
  assert.deepEqual(h.changes, [admitted(false), admitted(false, true), admitted(true), admitted(true, true), admitted(true),
    admitted(true, true), admitted(true)], 'every ok, errors and checking change, and none from a dropped check');
  h.tracker.destroy();
});

test('the public tracker has no admission state and never checks', async () => {
  const t = trackerPage({ policy: strict });
  t.serve('a.json', twoSampleSong('A'));
  await t.load('a.json');
  assert.equal(t.state().admission, null);
  assert.equal(t.$('admission').hidden, true);
  t.tracker.doc.setCell(0, 0, 0, { note: 'C-5', instrument: 0 });
  await t.runTimers();
  assert.equal(t.admits.length, 0);
  await t.play();
  assert.equal(t.engines[0].plays.length, 1);
});

test('the preview worker answers admission checks and says whether a refused song can be shown', async () => {
  const policy = strict;
  const refused = await handlePreviewMessage({ id: 1, op: 'admit', json: twoSampleSong('A'), options: { mode: 'hosted', policy } });
  assert.deepEqual(refused, { id: 1, ok: false, errors: ['samples: 2 samples (limit 1)'], showable: true });
  const broken = await handlePreviewMessage({ id: 2, op: 'admit', json: { patterns: 1 }, options: { mode: 'hosted', policy } });
  assert.deepEqual([broken.ok, broken.showable], [false, false]);
  const fine = await handlePreviewMessage({ id: 3, op: 'admit', json: pageSong('B'), options: { mode: 'hosted' } });
  assert.deepEqual(fine, { id: 3, ok: true, errors: [], showable: true });
  const compiled = await compileSong(twoSampleSong('A'), { mode: 'hosted', policy });
  assert.deepEqual(compiled.admission, { ok: false, errors: ['samples: 2 samples (limit 1)'], showable: true });
  // Through a worker: the page side's admit().
  const posted = [];
  const createWorker = () => ({
    postMessage(msg) {
      posted.push(msg.op);
      handlePreviewMessage(structuredClone(msg)).then((res) => this.onmessage?.({ data: structuredClone(res, { transfer: previewTransfer(res) }) }));
    },
    terminate() {},
  });
  const preview = createWorkerPreviewCompiler({ createWorker, workerUrl: 'http://localhost/w.js' });
  assert.deepEqual(await preview.admit(twoSampleSong('A'), { mode: 'hosted', policy }), { ok: false, errors: ['samples: 2 samples (limit 1)'], showable: true });
  const c = await preview.compile(twoSampleSong('A'), { mode: 'hosted', policy });
  assert.deepEqual(c.admission, { ok: false, errors: ['samples: 2 samples (limit 1)'], showable: true });
  assert.deepEqual(posted, ['admit', 'compile']);
  preview.dispose();
});

test('tracker shows an IT JSON song\'s estimated duration, also after the engine reports one', async () => {
  const t = trackerPage();
  t.serve('a.json', pageSong('A', [64]));
  await t.load('a.json');
  assert.match(t.$('meta').textContent, / · ~0:08 estimated length$/m, '64 rows at speed 6 and 120 BPM');
  await t.play();
  assert.match(t.$('meta').textContent, / · ~0:08 estimated length$/m, 'an engine without a duration keeps the estimate');
  t.engines[0].fire('onMetadata', { ...displayMeta(t.tracker.doc.json), dur: 15.5 });
  assert.match(t.$('meta').textContent, / · ~0:08 estimated length$/m, 'the song\'s figure is the document\'s');
  assert.equal(t.$('seek').max, 15.5, 'the seek bar runs over the engine\'s length');
});

test('the public page reads a linked song up to a byte limit', async () => {
  // A stream that never ends: the reader must stop once it passes the limit.
  let pulled = 0, cancelled = false;
  const endless = () => new Response(new ReadableStream({
    pull(c) { pulled++; c.enqueue(new Uint8Array(1000)); },
    cancel() { cancelled = true; },
  }));
  await assert.rejects(readBounded(endless(), 10_000, 'song JSON'), /song JSON is larger than/);
  assert.ok(cancelled && pulled <= 12, `cancelled after ${pulled} chunks`);
  // A declared length over the limit refuses before reading.
  const big = new Response('x'.repeat(10), { headers: { 'content-length': '20000' } });
  await assert.rejects(readBounded(big, 10_000), /larger than/);
  assert.deepEqual(await readBounded(new Response('abc'), 3), new TextEncoder().encode('abc'));
  assert.deepEqual(await readSongJson(new Response('{"bpm":125}'), 11), { bpm: 125 });
  await assert.rejects(readSongJson(new Response('{"bpm":125}'), 10), /larger than/);
  // The count is of bytes received, whatever Content-Length claims.
  await assert.rejects(readBounded(new Response('123456', { headers: { 'content-length': '2' } }), 5), /larger than/);
  assert.equal((await readBounded(new Response(null, { status: 204 }), 5)).length, 0);
  await assert.rejects(readBounded(new Response(new ReadableStream({ start(c) { c.error(new Error('connection lost')); } })), 5), /connection lost/);
});

test('tracker page refuses a linked song over the JSON limit and keeps the open one', async () => {
  const t = trackerPage({ jsonLimit: 2000 });
  t.serve('a.json', pageSong('A'));
  await t.load('a.json');
  t.serve('big.json', { ...pageSong('Big'), comment: 'x'.repeat(4000) });
  await t.load('big.json');
  assert.match(t.$('meta').textContent, /song JSON is larger than/);
  assert.equal(t.tracker.doc.json.title, 'A', 'the open song stays');

  const m = trackerPage({ moduleLimit: 64 });
  m.serve('a.json', pageSong('A'));
  await m.load('a.json');
  m.serve('big.it', new Response(new Uint8Array(65)));
  await m.load('big.it');
  assert.match(m.$('meta').textContent, /module is larger than/);
  m.serve('broken.json', new Response(new ReadableStream({ start(c) { c.error(new Error('connection lost')); } })));
  await m.load('broken.json');
  assert.match(m.$('meta').textContent, /connection lost/);
  // A picked file over the limit is refused by its size, before it is read.
  let read = false;
  m.$('file').onchange({ target: { files: [{ name: 'big.it', size: 65, arrayBuffer() { read = true; return new ArrayBuffer(65); } }] } });
  await m.settled();
  assert.equal(read, false);
  assert.match(m.$('meta').textContent, /big\.it is larger than/);
  assert.equal(m.tracker.doc.json.title, 'A');
  assert.equal(m.engines.length, 0);
});
