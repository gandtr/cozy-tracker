// The adaptive contract between the compiler (tools/hosted/adaptive.js, the hosted build) and the
// runtimes (player/cozy-adaptive.js, player/adaptive-sections.js and the route renderer that
// shares it): what one emits, the others play.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { manifestOf, validateAdaptive } from '../tools/hosted/adaptive.js';
import { buildHosted } from '../tools/hosted/build.js';
import { renderRoute } from '../tools/hosted/route.js';
import { CozyAdaptive } from '../player/cozy-adaptive.js';
import { SectionScheduler, SectionRenderer, libopenmptRows } from '../player/adaptive-sections.js';
import libopenmptFactory from '../player/vendor/chiptune3/libopenmpt.worklet.js';

const RATE = 48000;
const ROW = 6 * Math.floor(RATE * 2.5 / 125); // speed 6, tempo 125: 5760 frames
const note = { instrument: 0, note: 'C-5' };
const square = { synth: { wave: 'square' } };

// ---------- an adaptive block without sections: one whole-song section ----------

// A minimal stand-in for ChiptuneJsPlayer: loads at once and reports `orders` orders.
function fakePlayer(orders) {
  const handlers = {}, plans = [];
  return {
    plans,
    onInitialized(cb) { cb(); },
    onMetadata(cb) { handlers.metadata = cb; },
    onProgress() {},
    onSection() {},
    onError() {},
    playAdaptive() { handlers.metadata?.({ totalOrders: orders }); },
    setSections(plan) { plans.push(plan); },
    setChannelMute() {},
    stop() {},
  };
}

async function createWith(manifest, orders) {
  const saved = globalThis.fetch;
  globalThis.fetch = async () => ({ ok: true, status: 200, arrayBuffer: async () => new ArrayBuffer(8) });
  try {
    const player = fakePlayer(orders);
    const music = await CozyAdaptive.create('song.it', manifest, { createPlayer: () => player });
    return { music, player };
  } finally {
    globalThis.fetch = saved;
  }
}

test('sections: {} emits one whole-song section, "song", that the web runtime plays', async () => {
  const one = { bpm: 125, samples: [square], patterns: [{ rows: 4, channels: [{ 0: note }] }], order: [0], adaptive: { sections: {} } };
  const built = await buildHosted(one, { render: false });
  assert.equal(built.ok, true, JSON.stringify(built.errors));
  assert.deepEqual(built.manifest, { layers: [], sections: { song: [0, 0] }, loop: 'song' });
  const { music, player } = await createWith(built.manifest, 1);
  assert.equal(music.section, 'song');
  assert.deepEqual(player.plans[0], { sections: { song: [0, 0] }, queue: [], next: false, jump: 'song' });
  music.dispose();

  // Layers over a song that just loops: the section covers the whole order list.
  const layered = { bpm: 125, samples: [square], patterns: [{ rows: 4, channels: [{ 0: note }, { 0: note }] }], order: [0, 0, 0],
    adaptive: { layers: [{ name: 'top', channels: [1], above: 0.5 }], sections: {}, game: 1 } };
  assert.deepEqual(validateAdaptive(layered), []);
  assert.deepEqual(manifestOf(layered), { layers: [{ name: 'top', channels: [1], above: 0.5 }], sections: { song: [0, 2] }, loop: 'song', game: 1 });
  assert.deepEqual(layered.adaptive.sections, {}, 'the song itself is not changed');
});

test('a loop naming a section is still refused when there are no sections', () => {
  const s = { bpm: 125, samples: [square], patterns: [{ rows: 4, channels: [{ 0: note }] }], order: [0], adaptive: { sections: {}, loop: 'song' } };
  assert.ok(validateAdaptive(s).some((e) => /adaptive\.loop/.test(e)));
});

// ---------- a one-row section that jumps to itself ----------

// Section a is one row that jumps to itself (B00); b follows. `rowsA` 2 puts the jump on row 1.
const selfLoop = (rowsA = 1) => ({ bpm: 125, samples: [square],
  patterns: [{ rows: rowsA, channels: [rowsA === 1 ? { 0: { ...note, fx: 'B00' } } : { 0: note, 1: { fx: 'B00' } }] }, { rows: 2, channels: [{ 0: note }] }],
  order: [0, 1], adaptive: { sections: { a: [0, 0], b: [1, 1] } } });
const aThenB = { id: 'route-v1', rate: RATE, steps: ['a', 'b'].map((section) => ({ section, intensity: 1, repeats: 1 })), ending: 'fade' };

test('renderRoute hands a one-row self-jumping section over at its row end', async () => {
  for (const [rowsA, at] of [[1, ROW], [2, 2 * ROW]]) {
    const built = await buildHosted(selfLoop(rowsA), { render: false });
    assert.equal(built.ok, true, JSON.stringify(built.errors));
    const r = await renderRoute(built.it, built.manifest, aThenB, { rate: RATE, maxFrames: RATE });
    assert.deepEqual(r.stats.switches, [{ section: 'a', frame: 0 }, { section: 'b', frame: at }], `${rowsA} row(s)`);
    assert.equal(r.stats.endFrame, at + 2 * ROW);
    assert.equal(r.stats.exact, true);
    assert.equal(r.truncated, false);
  }
  // Played twice, the one-row section restarts on its own row end, then b starts.
  const built = await buildHosted(selfLoop(1), { render: false });
  const twice = await renderRoute(built.it, built.manifest, { ...aThenB, steps: [{ section: 'a', intensity: 1, repeats: 3 }, { section: 'b', intensity: 1, repeats: 1 }] },
    { rate: RATE, maxFrames: RATE });
  assert.deepEqual(twice.stats.switches.map((s) => [s.section, s.frame / ROW]), [['a', 0], ['a', 1], ['a', 2], ['b', 3]]);
});

const openmpt = await libopenmptFactory();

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
  return { mod, close: () => openmpt._openmpt_module_ext_destroy(ext) };
}

// SectionRenderer over the real libopenmpt in 128-frame quanta, as the worklet renders; `plans`
// maps a frame to a plan posted before that quantum.
function renderSections(bytes, { sections, loop, plans = {}, seconds }) {
  const a = openModule(bytes), probe = openModule(bytes, { mute: true });
  const scheduler = new SectionScheduler(libopenmptRows(openmpt, a.mod), openmpt._openmpt_module_get_num_orders(a.mod));
  const renderer = new SectionRenderer(openmpt, a.mod, probe.mod, scheduler, RATE);
  const seek = scheduler.plan({ sections, jump: loop });
  renderer.seek(seek.order, seek.row);
  const left = openmpt._malloc(4 * 128), right = openmpt._malloc(4 * 128), started = [];
  for (let f = 0; f < RATE * seconds; f += 128) {
    const jump = plans[f] && scheduler.plan(plans[f]);
    if (jump) renderer.seek(jump.order, jump.row);
    for (const s of renderer.render(left, right, 128).started) started.push({ ...s, frame: f + s.frame });
  }
  renderer.dispose();
  openmpt._free(left); openmpt._free(right);
  a.close(); probe.close();
  return started;
}

// The libopenmpt worklet processor itself (real libopenmpt), playing `bytes` adaptively; `at`
// maps a frame to the messages posted before the quantum that starts there.
function workletRun(bytes, { frames, at = {} }) {
  let source = fs.readFileSync(new URL('../player/vendor/chiptune3/chiptune3.worklet.js', import.meta.url), 'utf8');
  source = source.replace(/import libopenmptPromise from [^\n]+/, '').replace(/import \{ SectionScheduler[^\n]+/, '')
    .replace(/libopenmptPromise\(\)[\s\S]*?\.catch\(e => console\.error\(e\)\)/, '');
  let Processor;
  const context = vm.createContext({
    api: openmpt, console, sampleRate: RATE, SectionScheduler, SectionRenderer, libopenmptRows,
    AudioWorkletProcessor: class { constructor() { this.port = { postMessage() {} }; } },
    registerProcessor(_name, cls) { Processor = cls; },
  });
  vm.runInContext(source + ';libopenmpt = api;', context);
  const processor = new Processor();
  processor.meta = () => {};
  const messages = [], started = [];
  processor.port.postMessage = (m) => messages.push(m);
  const send = ([cmd, val]) => processor.handleMessage_({ data: { cmd, val } });
  send(['playAdaptive', bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength)]);
  const L = new Float32Array(128), R = new Float32Array(128);
  for (let f = 0; f < frames; f += 128) {
    (at[f] ?? []).forEach(send);
    messages.length = 0;
    processor.process([], [[L, R]], {});
    for (const m of messages) if (m.cmd === 'section') started.push({ ...m, frame: f + m.frame });
  }
  processor.stop();
  return started;
}

const brief = (started) => started.map((s) => [s.section, s.frame / ROW, s.order, s.row, s.seeked, s.exact]);

test('the section scheduler sees a one-row self-jump restart its row, in the real libopenmpt', async () => {
  const bytes = (await buildHosted(selfLoop(1), { render: false })).it;
  const sections = { a: [0, 0], b: [1, 1] };
  // Left alone, a restarts itself on every row end, adopted without a seek.
  assert.deepEqual(brief(renderSections(bytes, { sections, loop: 'a', seconds: 3.5 * ROW / RATE })),
    [['a', 1, 0, 0, false, true], ['a', 2, 0, 0, false, true], ['a', 3, 0, 0, false, true]]);
  // A queued b starts on the row end after the request (requested mid-row, and in the last quantum before the end).
  for (const [plan, at] of [[64 * 128, 2], [Math.floor((ROW - 1) / 128) * 128, 1]]) {
    const started = renderSections(bytes, { sections, loop: 'a', plans: { [plan]: { sections, queue: ['b'], next: true } }, seconds: 3.5 * ROW / RATE });
    assert.deepEqual(brief(started).find(([s]) => s === 'b'), ['b', at, 1, 0, true, true], `plan at ${plan}`);
  }
  // Through the worklet processor: the same exact start, reported to the main thread.
  const posted = workletRun(bytes, { frames: 4 * ROW, at: {
    0: [['adaptive', { sections, queue: [], next: false, jump: 'a' }]],
    [64 * 128]: [['adaptive', { sections, queue: ['b'], next: true }]],
  } });
  assert.deepEqual(brief(posted), [['a', 1, 0, 0, false, true], ['b', 2, 1, 0, true, true]]);
});

test('a later row that jumps to itself (B C to its own row) ends its order too', async () => {
  // Row 1 jumps to row 1 of the same order (B00 C01): it repeats until a section change.
  const s = { bpm: 125, samples: [square],
    patterns: [{ rows: 2, channels: [{ 0: note, 1: { fx: 'B00' } }, { 1: { fx: 'C01' } }] }, { rows: 2, channels: [{ 0: note }] }],
    order: [0, 1], adaptive: { sections: { a: [0, 0], b: [1, 1] } } };
  const bytes = (await buildHosted(s, { render: false })).it;
  const sections = { a: [0, 0], b: [1, 1] };
  const started = renderSections(bytes, { sections, loop: 'a', plans: { 0: { sections, queue: ['b'], next: true } }, seconds: 4 * ROW / RATE });
  assert.deepEqual(brief(started), [['b', 2, 1, 0, true, true]], 'b starts when row 1 restarts itself');
});

test('row facts say which rows restart at their own position', async () => {
  const m = openModule((await buildHosted(selfLoop(1), { render: false })).it);
  const info = libopenmptRows(openmpt, m.mod);
  assert.deepEqual([[0, 0], [1, 0], [1, 1]].map(([o, r]) => info.restarts(o, r)), [true, false, false]);
  m.close();
  const two = openModule((await buildHosted(selfLoop(2), { render: false })).it);
  assert.equal(libopenmptRows(openmpt, two.mod).restarts(0, 1), false, 'B00 on row 1 goes to row 0: the position changes');
  two.close();
  // A one-row, one-order song wraps to itself with no jump: layers over the whole song.
  const tiny = { bpm: 125, samples: [square], patterns: [{ rows: 1, channels: [{ 0: note }] }], order: [0], adaptive: { sections: {} } };
  const built = await buildHosted(tiny, { render: false });
  const w = openModule(built.it);
  assert.equal(libopenmptRows(openmpt, w.mod).restarts(0, 0), true);
  w.close();
  assert.deepEqual(brief(renderSections(built.it, { sections: built.manifest.sections, loop: 'song', seconds: 2.5 * ROW / RATE })),
    [['song', 1, 0, 0, false, true], ['song', 2, 0, 0, false, true]]);
});

// Section a is pattern 0 (`channels`), b a two-row pattern after it.
const twoSections = (rows, channels) => ({ bpm: 125, samples: [square],
  patterns: [{ rows, channels }, { rows: 2, channels: [{ 0: note }] }], order: [0, 1], adaptive: { sections: { a: [0, 0], b: [1, 1] } } });

test('self-jumping rows hand over where libopenmpt restarts them: clamped breaks, loops beside jumps, after untimed rows', async () => {
  const cases = [
    // B00 C01 on a one-row pattern: the break row is past the pattern, so libopenmpt goes to row 0.
    ['break past the pattern', twoSections(1, [{ 0: { ...note, fx: 'B00' } }, { 0: { fx: 'C01' } }]), 1],
    // SB0 on row 0; SBF, B00, C01 on row 1: the jump cancels the loop beside it, so row 1 restarts at once.
    ['jump after a loop', twoSections(2, [{ 0: { ...note, fx: 'SB0' }, 1: { fx: 'SBF' } }, { 1: { fx: 'B00' } }, { 1: { fx: 'C01' } }]), 2],
    // B00, C01, SB2: the loop goes back twice first (rows 0-1 three times), then row 1 restarts.
    ['loop after a jump', twoSections(2, [{ 0: { ...note, fx: 'SB0' }, 1: { fx: 'B00' } }, { 1: { fx: 'C01' } }, { 1: { fx: 'SB2' } }]), 6],
    // SE1 on row 0 (two rows long, untimed), then row 1 restarts itself (B00 C01).
    ['after an untimed row', twoSections(2, [{ 0: { ...note, fx: 'SE1' }, 1: { fx: 'B00' } }, { 1: { fx: 'C01' } }]), 3],
  ];
  for (const [name, song, rows] of cases) {
    const built = await buildHosted(song, { render: false });
    assert.equal(built.ok, true, `${name}: ${JSON.stringify(built.errors)}`);
    const r = await renderRoute(built.it, built.manifest, aThenB, { rate: RATE, maxFrames: 2 * RATE });
    assert.deepEqual(r.stats.switches, [{ section: 'a', frame: 0 }, { section: 'b', frame: rows * ROW }], name);
    assert.equal(r.stats.exact, true, name);
    const sections = built.manifest.sections;
    const started = renderSections(built.it, { sections, loop: 'a', plans: { 0: { sections, queue: ['b'], next: true } }, seconds: (rows + 0.5) * ROW / RATE });
    assert.deepEqual(brief(started), [['b', rows, 1, 0, true, true]], name);
  }
});
