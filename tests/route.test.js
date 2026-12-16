import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import itwriter from '../vendor/itwriter/index.js';
import libopenmptFactory from '../player/vendor/chiptune3/libopenmpt.worklet.js';
import { resolveSample } from '../tools/resolve-sample.js';
import { renderRoute, renderLoop, validateRecipe, ringOutCheck, withEmptyRows, loopErrors } from '../tools/hosted/route.js';
import { buildHosted } from '../tools/hosted/build.js';
import { POLICY } from '../tools/hosted/policy.js';
import { RenderError } from '../tools/render-core.js';

const RATE = 48000;
const ROW = 6 * Math.floor(RATE * 2.5 / 125); // speed 6, tempo 125: 5760 frames, 0.12 s
const ORDER = 8 * ROW; // 8 rows a pattern: 0.96 s
const FADE = RATE / 100; // ring-out's final 10 ms fade

// A synthesized adaptive song: channel 0 (the bed, hard left) and channel 1 (the top layer, hard
// right) play a note on row 0 of every pattern, so the left channel of the render is channel 0 and
// the right channel is channel 1. Sections intro [0], a [1, 2] (the loop), b [3], c [4]; c is the
// last order and falls off the end of the order list. `lastRow` is a cell for channel 0's row 7 of
// pattern `lastPattern` (c's last row by default; 2 is a's), `extra` more channel-1 cells there.
const tone = { name: 'tone', synth: { wave: 'sine' } };
const pluck = { name: 'pluck', synth: { wave: 'pluck' } };
const notes = ['C-4', 'E-4', 'G-4', 'A-4', 'D-4'];
const adaptiveSong = ({ lastRow = {}, lastPattern = 4, extra = {}, samples = [tone, tone] } = {}) => ({
  title: 'route', bpm: 125, ticks: 6, samples, channelpan: [0, 64],
  patterns: notes.map((note, p) => ({ rows: 8, channels: [
    { 0: { note, instrument: 0 }, ...(p === lastPattern ? { 7: lastRow } : {}) },
    { 0: { note: note.replace('4', '5'), instrument: 1 }, ...(p === lastPattern ? extra : {}) },
  ] })),
  order: [0, 1, 2, 3, 4],
  adaptive: {
    layers: [{ name: 'bed', channels: [0], above: 0 }, { name: 'top', channels: [1], above: 0.5 }],
    sections: { intro: [0, 0], a: [1, 2], b: [3, 3], c: [4, 4] },
    loop: 'a',
  },
});
const compile = (song) => new Uint8Array(itwriter({ ...song, samples: song.samples.map(resolveSample) }));
const manifest = (song) => song.adaptive;
const route = (steps, ending = 'loop-seam', tailSeconds) => ({ steps: steps.map(([section, repeats, intensity = 1]) => ({ section, repeats, intensity })),
  ending, ...(tailSeconds === undefined ? {} : { tailSeconds }) });
const opts = { rate: RATE, maxFrames: RATE * 60 };
const rms = (buf, from, to) => { let s = 0; for (let i = from; i < to; i++) s += buf[i] * buf[i]; return Math.sqrt(s / Math.max(1, to - from)); };
const loudest = (buf, from, to) => { let p = 0; for (let i = from; i < to; i++) p = Math.max(p, Math.abs(buf[i])); return p; };

const openmpt = await libopenmptFactory();
// A plain libopenmpt instance: seek to `order` row 0, then read `frames` frames naturally.
function plainRender(bytes, order, frames) {
  const p = openmpt._malloc(bytes.length);
  openmpt.HEAPU8.set(bytes, p);
  const mod = openmpt._openmpt_module_create_from_memory2(p, bytes.length, 0, 0, 0, 0, 0, 0, 0);
  openmpt._free(p);
  openmpt._openmpt_module_set_repeat_count(mod, -1);
  openmpt._openmpt_module_set_position_order_row(mod, order, 0);
  const left = new Float32Array(frames), right = new Float32Array(frames), l = openmpt._malloc(4 * 128), r = openmpt._malloc(4 * 128);
  for (let f = 0; f < frames;) {
    const n = openmpt._openmpt_module_read_float_stereo(mod, RATE, Math.min(128, frames - f), l, r);
    left.set(openmpt.HEAPF32.subarray(l / 4, l / 4 + n), f);
    right.set(openmpt.HEAPF32.subarray(r / 4, r / 4 + n), f);
    f += n;
  }
  openmpt._free(l); openmpt._free(r);
  openmpt._openmpt_module_destroy(mod);
  return { left, right };
}

test('a route plays each step its repeats, switching on order ends, and loop-seam loops a pass that follows its own section', async () => {
  const song = adaptiveSong();
  const r = await renderRoute(compile(song), manifest(song), route([['a', 2], ['b', 1], ['c', 1]]), opts);
  assert.equal(r.truncated, false);
  assert.equal(r.timedOut, false);
  // a is two orders long; b and c one each. Every section after the first is a seek (a loops by
  // seeking back, b and c are not where the module goes next), on its row's exact first frame.
  // c plays once in the route, so the file adds a second pass of it as the loop.
  assert.deepEqual(r.stats.switches, [{ section: 'a', frame: 0 }, { section: 'a', frame: 2 * ORDER },
    { section: 'b', frame: 4 * ORDER }, { section: 'c', frame: 5 * ORDER }, { section: 'c', frame: 6 * ORDER }]);
  assert.equal(r.stats.exact, true);
  assert.deepEqual(r.stats.loop, { startFrame: 6 * ORDER, endFrame: 7 * ORDER });
  assert.equal(r.stats.endFrame, 7 * ORDER);
  assert.equal(r.frames, 7 * ORDER, 'the file ends exactly at the loop point');
  assert.equal(r.left.length, r.frames);
  assert.equal(r.stats.tailFrames, 0);
  assert.equal(r.stats.tailPath, null);
  // A last step that repeats its section already loops its own last pass: no pass is added.
  const twice = await renderRoute(compile(song), manifest(song), route([['b', 1], ['c', 2]]), opts);
  assert.deepEqual(twice.stats.loop, { startFrame: 2 * ORDER, endFrame: 3 * ORDER });
});

test('intensity mutes every layer whose `above` is over it, from the step\'s first frame', async () => {
  const song = adaptiveSong();
  const r = await renderRoute(compile(song), manifest(song), route([['a', 1, 1], ['b', 1, 0.2], ['c', 1, 0.5], ['a', 1, 0.49]]), opts);
  const at = Object.fromEntries(r.stats.switches.map((s, i) => [i, s.frame]));
  assert.deepEqual(Object.values(at), [0, 2 * ORDER, 3 * ORDER, 4 * ORDER, 6 * ORDER]); // the last: the loop pass
  // Per channel: left is channel 0 (bed, above 0), right is channel 1 (top, above 0.5).
  const span = (i) => [at[i] + 200, (at[i + 1] ?? r.stats.endFrame) - 200]; // clear of the boundary ramps
  const bed = [0, 1, 2, 3].map((i) => rms(r.left, ...span(i)));
  const top = [0, 1, 2, 3].map((i) => rms(r.right, ...span(i)));
  for (const v of bed) assert.ok(v > 0.05, `the bed sounds at every intensity (${bed})`);
  assert.ok(top[0] > 0.05, `top at intensity 1 (${top})`);
  assert.ok(top[1] < 1e-4, `top muted at 0.2 (${top})`);
  assert.ok(top[2] > 0.05, `top at 0.5: above 0.5 is not over 0.5 (${top})`);
  assert.ok(top[3] < 1e-4, `top muted at 0.49 (${top})`);
  // The mute takes effect on the step's first frame: nothing of the top layer after it.
  assert.ok(loudest(r.right, at[1] + 64, at[1] + 2000) < 1e-4, 'muted from the switch frame on');
  assert.ok(loudest(r.right, at[1] - 400, at[1]) > 0.05, 'and sounding up to it');
});

test('ring-out holds the last row: its tail is the module going on into empty rows, then a 10 ms fade', async () => {
  // A plucked note on the last order: the tail is its natural decay.
  const song = adaptiveSong({ samples: [pluck, pluck] });
  const bytes = compile(song);
  const tail = 0.5, tailFrames = tail * RATE;
  const r = await renderRoute(bytes, manifest(song), route([['c', 1]], 'ring-out', tail), opts);
  assert.equal(r.stats.tailPath, 'hold');
  assert.deepEqual(r.stats.heldRow, { order: 4, row: 7 });
  assert.equal(r.stats.endFrame, ORDER);
  assert.equal(r.stats.tailFrames, tailFrames);
  assert.equal(r.frames, ORDER + tailFrames + FADE);
  assert.deepEqual(r.stats.heldEffects, []);
  assert.equal(r.stats.loop, undefined);
  // The same song with an empty pattern after the last order, played on into it by libopenmpt itself.
  const extended = adaptiveSong({ samples: [pluck, pluck] });
  extended.patterns.push({ rows: 64, channels: [{}, {}] });
  extended.order.push(5);
  const plain = plainRender(compile(extended), 4, ORDER + tailFrames);
  let worst = 0;
  for (let i = 0; i < ORDER + tailFrames; i++) worst = Math.max(worst, Math.abs(r.left[i] - plain.left[i]), Math.abs(r.right[i] - plain.right[i]));
  assert.ok(worst < 1e-6, `the held row renders what empty rows render (worst ${worst})`);
  assert.ok(loudest(r.left, ORDER, ORDER + 4800) > 0.01, 'the tail rings');
  assert.ok(loudest(r.left, r.frames - 4, r.frames) < loudest(r.left, ORDER, ORDER + 4800) / 50, 'and fades to silence');
});

test('ring-out reports the last row\'s per-tick effects, which keep running in the hold', async () => {
  const song = adaptiveSong({ lastRow: { fx: 'Q02' } });
  const r = await renderRoute(compile(song), manifest(song), route([['c', 1]], 'ring-out', 0.2), opts);
  assert.deepEqual(r.stats.heldEffects, [{ channel: 0, column: 'fx', effect: 'Q02' }]);
  // A muted layer's effects are not heard, so they are not reported.
  const quiet = adaptiveSong({ lastRow: { fx: 'Q02' } });
  quiet.adaptive.layers[0].above = 0.9;
  const m = await renderRoute(compile(quiet), manifest(quiet), route([['c', 1, 0.5]], 'ring-out', 0.2), opts);
  assert.deepEqual(m.stats.heldEffects, []);
  // But a global volume slide on a muted channel fades the channels that sound: reported.
  const slide = adaptiveSong({ lastPattern: 2, extra: { 7: { fx: 'W04' } } });
  const w = await renderRoute(compile(slide), manifest(slide), route([['a', 1, 0.2]], 'fade'), opts);
  assert.deepEqual(w.stats.heldEffects, [{ channel: 1, column: 'fx', effect: 'W04' }]);
});

test('buildHosted refuses a ring-out held over a global volume slide on a muted channel, which would fade the tail out', async () => {
  const slide = adaptiveSong({ lastPattern: 2, extra: { 7: { fx: 'W04' } } });
  const recipe = { id: 'route-v1', rate: 48000, steps: [{ section: 'a', repeats: 1, intensity: 0.2 }], ending: 'ring-out', tailSeconds: 1 };
  const b = await buildHosted(slide, { recipe });
  assert.equal(b.ok, false);
  assert.equal(b.it, null, 'before building');
  assert.match(b.errors.join('\n'), /ring-out: .*W04 on channel 1 \(global: it acts on every channel\)/);
});

test('fade ends the route with a tenth of a second of the held last row, faded out', async () => {
  const song = adaptiveSong();
  const r = await renderRoute(compile(song), manifest(song), route([['a', 1], ['c', 1]], 'fade'), opts);
  assert.equal(r.stats.endFrame, 3 * ORDER);
  assert.equal(r.frames, 3 * ORDER + RATE / 10);
  assert.equal(r.stats.tailFrames, 0);
  assert.ok(loudest(r.left, r.frames - 4, r.frames) < 0.005, 'faded to silence');
  assert.ok(loudest(r.left, 3 * ORDER, 3 * ORDER + 200) > 0.05, 'from the music\'s level');
});

test('renderLoop plays the intro once and the loop section twice, the loop on the second pass', async () => {
  const song = adaptiveSong();
  const r = await renderLoop(compile(song), manifest(song), opts);
  // The intro, a's first pass, then a's second pass, which is the loop.
  assert.deepEqual(r.loop, { startFrame: 3 * ORDER, endFrame: 5 * ORDER });
  assert.equal(r.frames, 5 * ORDER);
  assert.equal(r.truncated, false);
  // No intro: the loop section starts the file.
  const noIntro = adaptiveSong();
  noIntro.adaptive.loop = 'intro';
  const n = await renderLoop(compile(noIntro), manifest(noIntro), opts);
  assert.deepEqual(n.loop, { startFrame: ORDER, endFrame: 2 * ORDER });
  await assert.rejects(renderLoop(compile(song), { ...manifest(song), loop: undefined }, opts), (e) => e instanceof RenderError && e.code === 'route');
});

test('a route stops at maxFrames and at its deadline', async () => {
  const song = adaptiveSong();
  const long = await renderRoute(compile(song), manifest(song), route([['a', 8], ['b', 8]]), { rate: RATE, maxFrames: 3 * ORDER });
  assert.equal(long.truncated, true);
  assert.equal(long.frames, 3 * ORDER);
  assert.equal(long.stats.endFrame, null);
  const late = await renderRoute(compile(song), manifest(song), route([['a', 8]]), { rate: RATE, maxFrames: RATE * 60, deadline: 0 });
  assert.equal(late.timedOut, true);
});

test('renderRoute refuses a route the manifest cannot play', async () => {
  const song = adaptiveSong(), bytes = compile(song);
  for (const bad of [route([]), route([['nope', 1]]), route([['a', 0]]), route([['a', 1, 1.5]]), route([['a', 1]], 'stop'),
    route([['a', 1]], 'ring-out', -1), route([['toString', 1]])]) {
    await assert.rejects(renderRoute(bytes, manifest(song), bad, opts), (e) => e instanceof RenderError && e.code === 'route', JSON.stringify(bad));
  }
});

test('validateRecipe holds recipes to the policy\'s bounds', () => {
  const m = manifest(adaptiveSong());
  const ok = { id: 'route-v1', rate: 48000, steps: [{ section: 'a', repeats: 1, intensity: 0.5 }], ending: 'ring-out', tailSeconds: 8 };
  assert.deepEqual(validateRecipe(ok, m), []);
  assert.deepEqual(validateRecipe({ id: 'default-v1' }, null), []);
  assert.deepEqual(validateRecipe({ id: 'loop-v1', rate: 48000 }, m), []);
  const step = { section: 'a', repeats: 1, intensity: 1 };
  const bad = {
    'unknown id': { id: 'route-v2' },
    'not an object': 'route-v1',
    'extra key': { ...ok, gain: 2 },
    'default with keys': { id: 'default-v1', rate: 48000 },
    'rate': { ...ok, rate: 44100 },
    'no steps': { ...ok, steps: [] },
    '17 steps': { ...ok, steps: Array(17).fill(step) },
    'repeats 0': { ...ok, steps: [{ ...step, repeats: 0 }] },
    'repeats 9': { ...ok, steps: [{ ...step, repeats: 9 }] },
    'repeats 1.5': { ...ok, steps: [{ ...step, repeats: 1.5 }] },
    'intensity -0.1': { ...ok, steps: [{ ...step, intensity: -0.1 }] },
    'intensity 1.1': { ...ok, steps: [{ ...step, intensity: 1.1 }] },
    'intensity NaN': { ...ok, steps: [{ ...step, intensity: NaN }] },
    'unknown section': { ...ok, steps: [{ ...step, section: 'z' }] },
    'inherited section': { ...ok, steps: [{ ...step, section: '__proto__' }] },
    'step extra key': { ...ok, steps: [{ ...step, via: 'b' }] },
    'ending': { ...ok, ending: 'loop' },
    'tail 9': { ...ok, tailSeconds: 9 },
    'tail -1': { ...ok, tailSeconds: -1 },
    'tail with fade': { ...ok, ending: 'fade', tailSeconds: 0 },
    'tail with loop-seam': { ...ok, ending: 'loop-seam', tailSeconds: 2 },
    'loop rate': { id: 'loop-v1', rate: 22050 },
    'loop extra': { id: 'loop-v1', rate: 48000, steps: [] },
  };
  for (const [name, recipe] of Object.entries(bad)) assert.notDeepEqual(validateRecipe(recipe, m), [], name);
  assert.match(validateRecipe(ok, null).join('\n'), /adaptive/);
  assert.match(validateRecipe({ id: 'loop-v1', rate: 48000 }, { ...m, loop: undefined }).join('\n'), /loop/);
  assert.match(validateRecipe({ ...ok, steps: Array(17).fill(step) }, m).join('\n'), /16/);
  const { recipes, ...v2 } = POLICY;
  assert.match(validateRecipe(ok, m, { ...v2, version: 2 }).join('\n'), /policy version 2 has no recipe bounds/);
});

test('POLICY v3 carries the recipe bounds', () => {
  assert.equal(POLICY.version, 3);
  assert.deepEqual(POLICY.recipes, { ids: ['default-v1', 'route-v1', 'loop-v1'], rate: 48000, maxSteps: 16, maxRepeats: 8,
    endings: ['fade', 'ring-out', 'loop-seam'], maxTailSeconds: 8 });
  assert.ok(Object.isFrozen(POLICY.recipes) && Object.isFrozen(POLICY.recipes.ids) && Object.isFrozen(POLICY.recipes.endings));
});

// ---------- the hosted build's recipes ----------

test('buildHosted returns the manifest, and default-v1 builds exactly what no recipe builds', async () => {
  const song = adaptiveSong();
  const plain = await buildHosted(song);
  const named = await buildHosted(song, { recipe: { id: 'default-v1' } });
  assert.deepEqual(plain.errors, []);
  assert.deepEqual(named.errors, []);
  assert.deepEqual(named.it, plain.it);
  assert.deepEqual(named.render.left, plain.render.left);
  assert.equal(named.render.frames, plain.render.frames);
  assert.deepEqual(plain.manifest, { layers: song.adaptive.layers, sections: song.adaptive.sections, loop: 'a' });
  const { adaptive, ...flat } = song;
  assert.equal((await buildHosted(flat, { render: false })).manifest, null);
});

test('buildHosted renders a route-v1 recipe on the runtime\'s boundaries', async () => {
  const song = adaptiveSong();
  const recipe = { id: 'route-v1', rate: 48000, steps: [{ section: 'a', repeats: 2, intensity: 1 }, { section: 'c', repeats: 1, intensity: 0.2 }], ending: 'loop-seam' };
  const b = await buildHosted(song, { recipe });
  assert.deepEqual(b.errors, []);
  assert.equal(b.ok, true);
  const direct = await renderRoute(b.it, b.manifest, recipe, opts);
  assert.deepEqual(b.render.switches, direct.stats.switches);
  assert.deepEqual(b.render.loop, direct.stats.loop);
  assert.equal(b.render.frames, 6 * ORDER); // a twice, c, and c again as the loop
  assert.deepEqual(b.render.left, direct.left);
});

test('ringOutCheck: a route ending the order list without a jump plays on into empty rows', () => {
  const ending = route([['a', 1], ['c', 1]], 'ring-out', 1);
  // Even a retrigger on the last row is fine there: it stops on the next, empty, row.
  const q = adaptiveSong({ lastRow: { fx: 'Q02' } });
  assert.deepEqual(ringOutCheck(q, manifest(q), ending), { ok: true, path: 'empty-rows', blocking: [], notes: [], lastRow: { order: 4, row: 7 } });
  // A jump on that row, a section ending mid-song, or an earlier pass wrapping from the last order
  // into a section at order 0 (the appended rows would make that wrap a seek) hold the last row.
  const jump = adaptiveSong({ lastRow: { fx: 'B00' } });
  assert.equal(ringOutCheck(jump, manifest(jump), ending).path, 'hold');
  assert.equal(ringOutCheck(q, manifest(q), route([['b', 1]], 'ring-out', 1)).path, 'hold');
  const whole = { ...manifest(q), sections: { all: [0, 4] } };
  assert.equal(ringOutCheck(q, whole, route([['all', 2]], 'ring-out', 1)).path, 'hold');
  assert.equal(ringOutCheck(q, whole, route([['all', 1]], 'ring-out', 1)).path, 'empty-rows');
});

test('ringOutCheck: a held row may keep a vibrato with a note, and refuses an arpeggio on a sounding channel', () => {
  const ending = route([['a', 1]], 'ring-out', 1); // a ends mid-song, on pattern 2's row 7: held
  // A lead with vibrato on the held note.
  const vibrato = adaptiveSong({ lastPattern: 2, lastRow: { fx: 'H32' }, extra: { 7: { vol: 'h04' } } });
  const v = ringOutCheck(vibrato, manifest(vibrato), ending);
  assert.equal(v.ok, true);
  assert.equal(v.path, 'hold');
  assert.deepEqual(v.blocking, []);
  assert.deepEqual(v.lastRow, { order: 2, row: 7 });
  assert.equal(v.notes.length, 2);
  assert.match(v.notes[0], /H32 on channel 0 keeps its vibrato/);
  assert.match(v.notes[1], /h04 on channel 1/);
  // An arpeggio (and a slide) would stutter and run away through the tail: refused, named.
  const arp = adaptiveSong({ lastPattern: 2, lastRow: { fx: 'J37' }, extra: { 7: { vol: 'd05' } } });
  const j = ringOutCheck(arp, manifest(arp), ending);
  assert.equal(j.ok, false);
  assert.deepEqual(j.blocking, [{ channel: 0, effect: 'J37' }, { channel: 1, effect: 'd05' }]);
  // Not on a channel that no longer sounds: muted by the last step's intensity, or cut in the pass.
  assert.deepEqual(ringOutCheck(arp, manifest(arp), route([['a', 1, 0.2]], 'ring-out', 1)).blocking, [{ channel: 0, effect: 'J37' }]);
  const cut = adaptiveSong({ lastPattern: 2, lastRow: { fx: 'J37' }, extra: { 4: { note: '^^' }, 7: { fx: 'J37' } } });
  assert.deepEqual(ringOutCheck(cut, manifest(cut), ending).blocking, [{ channel: 0, effect: 'J37' }]);
  // A cut counts only with nothing after it that could bring the note back:
  // v00 is no cut, and a later volume, instrument or slide up revives a cut note.
  const ch1 = (extra) => { const t = adaptiveSong({ lastPattern: 2, extra }); return ringOutCheck(t, manifest(t), ending).blocking; };
  const j37 = [{ channel: 1, effect: 'J37' }];
  assert.deepEqual(ch1({ 2: { vol: 'v00' }, 4: { vol: 'v64' }, 7: { fx: 'J37' } }), j37, 'v00, then v64');
  assert.deepEqual(ch1({ 2: { vol: 'v00' }, 4: { instrument: 1 }, 7: { fx: 'J37' } }), j37, 'v00, then a bare instrument');
  assert.deepEqual(ch1({ 2: { vol: 'v00' }, 7: { fx: 'D40' } }), [{ channel: 1, effect: 'D40' }], 'v00, then a slide up');
  assert.deepEqual(ch1({ 2: { note: '^^' }, 4: { vol: 'v64' }, 7: { fx: 'J37' } }), j37, 'a cut, then a volume');
  assert.deepEqual(ch1({ 2: { note: '^^' }, 7: { fx: 'J37' } }), [], 'a cut with nothing after it');
  assert.deepEqual(ch1({ 2: { fx: 'SC2' }, 7: { fx: 'J37' } }), [], 'an SC2 at speed 6 fires');
  assert.deepEqual(ch1({ 2: { fx: 'SC9' }, 7: { fx: 'J37' } }), j37, 'an SC9 at speed 6 never fires');
  assert.deepEqual(ch1({ 2: { note: '^^' }, 5: { fx: 'V20' }, 7: { fx: 'J37' } }), j37, 'a global volume change');
  // A global per-tick effect (a global volume slide W, a tempo slide T0x/T1x) acts on every channel:
  // it blocks from a muted or cut channel too.
  const global = (fx, extra = {}) => adaptiveSong({ lastPattern: 2, extra: { ...extra, 7: { fx } } });
  for (const fx of ['W04', 'W40', 'T10', 'T05']) {
    const muted = global(fx);
    assert.deepEqual(ringOutCheck(muted, manifest(muted), route([['a', 1, 0.2]], 'ring-out', 1)).blocking, [{ channel: 1, effect: fx }], `${fx} muted`);
    const silenced = global(fx, { 2: { note: '^^' } });
    assert.deepEqual(ringOutCheck(silenced, manifest(silenced), ending).blocking, [{ channel: 1, effect: fx }], `${fx} cut`);
  }
  assert.deepEqual(ringOutCheck(global('WF1'), manifest(global('WF1')), route([['a', 1, 0.2]], 'ring-out', 1)).blocking, [], 'a fine global slide is tick 0 only');
  // A fine slide acts on tick 0 only: not per tick, nothing to report.
  const fine = adaptiveSong({ lastPattern: 2, lastRow: { fx: 'DF1' } });
  assert.deepEqual(ringOutCheck(fine, manifest(fine), ending), { ok: true, path: 'hold', blocking: [], notes: [], lastRow: { order: 2, row: 7 } });
});

test('ringOutCheck refuses a ring-out it cannot follow, and judges by the caller\'s policy', async () => {
  // a's first order jumps back to itself: its pass never ends.
  const endless = adaptiveSong();
  endless.patterns[1].channels[1][7] = { fx: 'B01' };
  const c = ringOutCheck(endless, manifest(endless), route([['a', 1]], 'ring-out', 1));
  assert.equal(c.ok, false);
  assert.match(c.notes.join('\n'), /cannot be followed/);
  const b = await buildHosted(endless, { recipe: { id: 'route-v1', rate: 48000, steps: [{ section: 'a', repeats: 1, intensity: 1 }], ending: 'ring-out', tailSeconds: 1 } });
  assert.equal(b.ok, false);
  assert.match(b.errors.join('\n'), /cannot be followed/);
  // Bounds come from the policy given.
  const song = adaptiveSong(), long = route([['a', 1], ['b', 1], ['c', 1]], 'ring-out', 1);
  assert.equal(ringOutCheck(song, manifest(song), long).ok, true);
  const policy = { ...POLICY, recipes: { ...POLICY.recipes, maxSteps: 2 } };
  assert.match(ringOutCheck(song, manifest(song), long, { policy }).notes.join('\n'), /1 to 2 steps/);
});

test('ringOutCheck finds the row the renderer holds, for every section of the adaptive demos', async () => {
  const cases = ['siege_to_night', 'siege_engine', 'night_bus'].map((name) => [
    JSON.parse(fs.readFileSync(new URL(`./fixtures/${name}.json`, import.meta.url), 'utf8')),
    new Uint8Array(fs.readFileSync(new URL(`../demos/${name}.it`, import.meta.url)))]);
  for (const [song, bytes] of cases) {
    for (const section of Object.keys(song.adaptive.sections)) {
      const r = route([[section, 1]], 'ring-out', 0);
      const check = ringOutCheck(song, song.adaptive, r);
      const held = await renderRoute(bytes, song.adaptive, r, { rate: RATE, maxFrames: RATE * 120 });
      assert.deepEqual(check.lastRow, held.stats.heldRow, `${song.title}: ${section}`);
    }
  }
});

test('a hosted ring-out on the empty-rows path renders the route exactly, then a true release', async () => {
  // The route ends on c, the order list's last order, whose last row retriggers its plucked note.
  const song = adaptiveSong({ samples: [pluck, pluck], lastRow: { fx: 'Q02' } });
  const recipe = { id: 'route-v1', rate: 48000, steps: [{ section: 'a', repeats: 1, intensity: 1 }, { section: 'c', repeats: 1, intensity: 1 }], ending: 'ring-out', tailSeconds: 1 };
  const b = await buildHosted(song, { recipe });
  assert.deepEqual(b.errors, []);
  assert.equal(b.render.tailPath, 'empty-rows');
  assert.deepEqual(b.render.heldEffects, [], 'the tail plays empty rows');
  assert.equal(b.render.endFrame, 3 * ORDER);
  assert.equal(b.render.frames, 3 * ORDER + RATE + FADE);
  assert.deepEqual(b.render.switches, [{ section: 'a', frame: 0 }, { section: 'c', frame: 2 * ORDER }]);
  // The module with the empty rows appended plays the route exactly as the module itself does.
  const held = await renderRoute(b.it, b.manifest, recipe, opts);
  assert.equal(held.stats.tailPath, 'hold');
  for (let i = 0; i < 3 * ORDER; i++) if (b.render.left[i] !== held.left[i] || b.render.right[i] !== held.right[i]) assert.fail(`the prefix differs at frame ${i}`);
  // The release: held, the retrigger keeps re-firing the pluck; on empty rows it decays.
  const early = [3 * ORDER, 3 * ORDER + RATE / 4], late = [3 * ORDER + RATE / 2, 3 * ORDER + RATE];
  assert.ok(rms(b.render.left, ...late) < rms(held.left, ...late) / 2, `${rms(b.render.left, ...late)} vs held ${rms(held.left, ...late)}`);
  assert.ok(rms(b.render.left, ...late) < rms(b.render.left, ...early) / 2, 'the pluck decays');
  assert.ok(loudest(b.render.left, 3 * ORDER, 3 * ORDER + 4800) > 0.01, 'and it rings');
  // withEmptyRows leaves everything before its orders as it was.
  const { song: extended, from } = withEmptyRows(song, 8);
  assert.equal(from, 5);
  assert.deepEqual(extended.order.slice(0, 5), song.order);
  assert.deepEqual(extended.patterns.slice(0, 5), song.patterns);
  assert.ok(extended.patterns.slice(5).every((p) => p.channels.length === 0));
  assert.ok(extended.patterns.slice(5).reduce((n, p) => n + p.rows, 0) * 0.12 >= 8);
});

test('withEmptyRows times a song without bpm or ticks at IT\'s defaults, 120 BPM and speed 6', () => {
  const appended = (s) => { const { song: e, from } = withEmptyRows(s, 8); return e.patterns.slice(from).reduce((n, p) => n + p.rows, 0); };
  const bare = { patterns: [{ rows: 4, channels: [{}] }], order: [0] };
  // A row is speed x 2.5 / bpm seconds: 8 s is 64 rows at 120 BPM and speed 6, and one row more.
  assert.equal(appended(bare), 65);
  assert.equal(appended({ ...bare, ticks: 3 }), 129);
  assert.equal(appended({ ...bare, bpm: 125 }), 68);
  assert.equal(appended({ ...bare, bpm: 120, ticks: 6 }), appended(bare));
});

test('a hosted ring-out that holds the last row allows a vibrato, with a note, and refuses an arpeggio, named', async () => {
  const recipe = { id: 'route-v1', rate: 48000, steps: [{ section: 'a', repeats: 1, intensity: 1 }], ending: 'ring-out', tailSeconds: 1 };
  const v = await buildHosted(adaptiveSong({ samples: [pluck, pluck], lastPattern: 2, lastRow: { fx: 'H32' } }), { recipe });
  assert.deepEqual(v.errors, []);
  assert.equal(v.render.tailPath, 'hold');
  assert.deepEqual(v.render.heldEffects, [{ channel: 0, column: 'fx', effect: 'H32' }]);
  assert.match(v.render.notes.join('\n'), /H32 on channel 0/);
  const j = await buildHosted(adaptiveSong({ lastPattern: 2, lastRow: { fx: 'J37' } }), { recipe });
  assert.equal(j.ok, false);
  assert.equal(j.it, null, 'refused before building');
  assert.match(j.errors.join('\n'), /ring-out: .*J37 on channel 0/);
  // fade holds the same row for a tenth of a second: not refused.
  const f = await buildHosted(adaptiveSong({ lastPattern: 2, lastRow: { fx: 'J37' } }), { recipe: { ...recipe, ending: 'fade', tailSeconds: undefined } });
  assert.deepEqual(f.errors, []);
});

test('buildHosted renders a loop-v1 recipe with its loop points', async () => {
  const b = await buildHosted(adaptiveSong(), { recipe: { id: 'loop-v1', rate: 48000 } });
  assert.deepEqual(b.errors, []);
  assert.deepEqual(b.render.loop, { startFrame: 3 * ORDER, endFrame: 5 * ORDER });
  assert.equal(b.render.frames, 5 * ORDER);
});

test('buildHosted refuses, before building, a seamless loop whose intro loops by itself and never ends', async () => {
  // The loop section is c (order 4); a [1, 2] jumps back to order 1 at its end, so the intro
  // [0, 3] never reaches c: refused before rendering, not after a render of the whole ceiling.
  // (A jump back on the intro's own last order ends it: the runtime seeks to the loop section.)
  const looping = adaptiveSong({ lastPattern: 2, lastRow: { fx: 'B01' } });
  looping.adaptive.loop = 'c';
  const begun = performance.now();
  const r = await buildHosted(looping, { recipe: { id: 'loop-v1', rate: 48000 } });
  assert.equal(r.ok, false);
  assert.equal(r.it, null, 'refused before building');
  assert.equal(r.render, null);
  assert.match(r.errors.join('\n'), /recipe loop-v1: the orders before the loop section c \(0 to 3\) never end/);
  assert.ok(performance.now() - begun < 5000, 'no render');
  assert.match(loopErrors(looping, looping.adaptive).join('\n'), /never end/);
  // An intro that jumps forward, out of itself, ends: it plays once.
  const forward = adaptiveSong({ lastPattern: 1, lastRow: { fx: 'B03' } });
  forward.adaptive.loop = 'b';
  assert.deepEqual(loopErrors(forward, forward.adaptive), []);
  // The loop section's own jump back is how a section loops: allowed.
  const self = adaptiveSong({ lastPattern: 2, lastRow: { fx: 'B01' } });
  assert.deepEqual(loopErrors(self, self.adaptive), []);
  const own = adaptiveSong({ lastPattern: 2, lastRow: { fx: 'B01' } });
  own.adaptive.loop = 'b'; // the intro [0, 2] ends on its last order's jump
  assert.deepEqual(loopErrors(own, own.adaptive), []);
  assert.deepEqual(loopErrors(adaptiveSong(), adaptiveSong().adaptive), []);
});

// A loop whose voices keep changing from pass to pass (a review's case): a sine retriggered on row 0
// with a new note action of fade and the slowest fadeout, so every pass adds a voice still fading.
const nnaLoop = () => ({
  title: 'nna', bpm: 125, ticks: 6,
  samples: [{ name: 'tone', synth: { wave: 'sine' }, instrument: { nna: 'fade', fadeout: 1 } }],
  patterns: [{ rows: 8, channels: [{ 0: { note: 'C#4', instrument: 0 }, 7: { fx: 'B00' } }] }],
  order: [0], adaptive: { layers: [], sections: { loop: [0, 0] }, loop: 'loop' },
});
// An intro voice released into a slow fadeout still sounds at the second pass's start, not the third's.
const lateLoop = (fadeout) => ({
  title: 'late', bpm: 125, ticks: 6, channelpan: [0, 64],
  samples: [tone, { name: 'pad', synth: { wave: 'triangle' }, instrument: { fadeout } }],
  patterns: [
    { rows: 8, channels: [{ 0: { note: 'C-4', instrument: 0 } }, { 0: { note: 'G-4', instrument: 1 }, 1: { note: '==' } }] },
    { rows: 8, channels: [{ 0: { note: 'E-4', instrument: 0 }, 7: { fx: 'B01' } }, {}] },
  ],
  order: [0, 1], adaptive: { layers: [], sections: { intro: [0, 0], loop: [1, 1] }, loop: 'loop' },
});

test('a seamless loop is checked against the module\'s own next pass: a later pass when an earlier one still changes, refused when none settles', async () => {
  const late = await buildHosted(lateLoop(8), { recipe: { id: 'loop-v1', rate: 48000 } });
  assert.deepEqual(late.errors, []);
  assert.deepEqual(late.render.loop, { startFrame: 3 * ORDER, endFrame: 4 * ORDER }, 'the third pass: the intro voice has faded by its start');
  assert.equal(late.render.frames, 4 * ORDER);
  const settled = await buildHosted(lateLoop(16), { recipe: { id: 'loop-v1', rate: 48000 } });
  assert.deepEqual(settled.render.loop, { startFrame: 2 * ORDER, endFrame: 3 * ORDER }, 'the second pass when it already matches');
  // the wrap of the chosen pass is the module's continuation: the file's last frames lead into its loop start
  const bytes = compile(lateLoop(8));
  const ahead = await renderRoute(bytes, manifest(lateLoop(8)), route([['intro', 1], ['loop', 5]], 'fade'), opts);
  for (let i = 0; i < 4800; i++) assert.ok(Math.abs(late.render.left[3 * ORDER + i] - ahead.left[4 * ORDER + i]) <= 2 ** -12, `frame ${i}`);

  const nna = await buildHosted(nnaLoop(), { recipe: { id: 'loop-v1', rate: 48000 } });
  assert.equal(nna.ok, false);
  assert.match(nna.errors.join('\n'), /render: the loop does not repeat seamlessly: .*section loop.*voices carried across the seam/);
  const seam = await buildHosted(nnaLoop(), { recipe: { id: 'route-v1', rate: 48000, steps: [{ section: 'loop', repeats: 2, intensity: 1 }], ending: 'loop-seam' } });
  assert.equal(seam.ok, false, 'a loop-seam route ending too');
  assert.match(seam.errors.join('\n'), /does not repeat seamlessly/);
  await assert.rejects(renderLoop(compile(nnaLoop()), manifest(nnaLoop()), opts), (e) => e instanceof RenderError && e.code === 'seam');
});

test('buildHosted judges a route by its musical length, so a tail past the ceiling is not refused', async () => {
  const policy = { ...POLICY, maxAudioSeconds: 5 }; // the song itself plays 4.8 s
  const steps = (repeats) => [{ section: 'a', repeats, intensity: 1 }];
  // a is 1.92 s: two passes are 3.84 s of music, then an 8 s tail.
  const ok = await buildHosted(adaptiveSong({ samples: [pluck, pluck] }), { policy, recipe: { id: 'route-v1', rate: 48000, steps: steps(2), ending: 'ring-out', tailSeconds: 8 } });
  assert.deepEqual(ok.errors, []);
  assert.equal(ok.render.frames, 2 * 2 * ORDER + 8 * RATE + FADE);
  // Three passes are 5.76 s: over the ceiling, refused for their length.
  const long = await buildHosted(adaptiveSong(), { policy, recipe: { id: 'route-v1', rate: 48000, steps: steps(3), ending: 'fade' } });
  assert.equal(long.ok, false);
  assert.match(long.errors.join('\n'), /route plays 5\.76 seconds, longer than 5 seconds/);
  // One that has not ended within the frames the build renders (the ceiling + 2 s) says so too.
  const endless = await buildHosted(adaptiveSong(), { policy, recipe: { id: 'route-v1', rate: 48000, steps: [{ section: 'a', repeats: 8, intensity: 1 }, { section: 'b', repeats: 8, intensity: 1 }], ending: 'loop-seam' } });
  assert.equal(endless.ok, false);
  assert.equal(endless.render.truncated, true);
  assert.equal(endless.render.frames, 7 * RATE);
  assert.match(endless.errors.join('\n'), /route plays longer than 5 seconds/);
});

test('buildHosted refuses a bad recipe before building, and recipes on songs without a manifest', async () => {
  const bad = await buildHosted(adaptiveSong(), { recipe: { id: 'route-v1', rate: 48000, steps: [], ending: 'fade' } });
  assert.equal(bad.ok, false);
  assert.equal(bad.it, null);
  assert.match(bad.errors.join('\n'), /recipe/);
  const { adaptive, ...flat } = adaptiveSong();
  const none = await buildHosted(flat, { recipe: { id: 'loop-v1', rate: 48000 } });
  assert.equal(none.ok, false);
  assert.match(none.errors.join('\n'), /adaptive/);
  const rate = await buildHosted(adaptiveSong(), { rate: 44100, recipe: { id: 'loop-v1', rate: 48000 } });
  assert.equal(rate.ok, false);
  assert.match(rate.errors.join('\n'), /rate/);
});
