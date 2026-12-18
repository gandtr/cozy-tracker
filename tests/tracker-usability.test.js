// The tracker page's usability fixes, through the page harness: a module opened by URL shows its
// patterns before ▶, the pattern view keeps a minimum height, the volume column reads the same in
// the grid and the vol box, the level meters fall after ■ or ⏸, the length on the info line says
// what it is and follows edits, and the song box and the address bar name the song that is open.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { trackerPage, pageSong, plain } from './tracker-page-harness.js';
import { itToSong } from '../tools/it2json-core.js';
import { gridFromSong } from '../player/pattern-grid.js';
import { compileSong } from '../player/compile.js';
import { renderTimeline } from '../tools/listen-render.js';

const demoBytes = (name) => fs.readFileSync(new URL(`../demos/${name}`, import.meta.url));
const demoBuffer = (name) => { const b = demoBytes(name); return b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength); };
const rows = (pattern) => Array.from({ length: pattern.rows.length }, (_, r) => [...pattern.rows[r]]);
const texts = (t) => t.drawn.map((d) => d.text);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function editing(song, options) {
  const t = trackerPage(options);
  t.serve('s.json', song);
  await t.load('s.json');
  t.$('edit').onclick();
  assert.equal(t.state().editMode, true);
  return t;
}

// ---------- 1. a module opened by URL shows its patterns before ▶ ----------

test('an .it module opened by ?song= shows its first pattern, orders, track names, title and message without playing', async () => {
  const url = '../demos/lantern_walk.it';
  const t = trackerPage({ search: `?song=${url}&muted=1`, routes: { [url]: { body: demoBuffer('lantern_walk.it') } }, modulePatterns: true });
  await t.settled();
  assert.equal(t.engines.length, 0, 'no audio engine: loading never plays');
  // The first order's pattern shows first; the rest of the preview is a task of its own.
  assert.equal(t.state().grid.patterns[0].rows.length, 64);
  assert.equal(t.$('order').children.length, 1, 'only the first order until the rest is read');
  await t.runTimers();
  const { grid } = t.state();
  assert.ok(grid, 'the pattern grid is there before ▶');
  assert.deepEqual(plain(grid.channels), ['lead', 'bass', 'harmony', 'drums']);
  assert.deepEqual(plain(grid.orders.map((o) => o.pat)), [0, 1, 2, 3]);
  assert.equal(t.$('order').children.length, 4, 'the order strip');
  assert.equal(t.$('title').textContent, '· Lantern Walk');
  const meta = t.$('meta').textContent;
  assert.match(meta, /^lantern_walk\.it loaded — press ▶ to play, or ✎ edit to convert it/);
  assert.match(meta, /Impulse Tracker · 4ch · 4 patterns · 4 orders · length shows once ▶ plays/);
  assert.match(meta, /Original composition study/, 'the module\'s message');
  // The cells libopenmpt's worklet formats for this module (read in a browser), row for row.
  assert.deepEqual(rows(grid.patterns[0]).slice(0, 3).map((r) => r.join('|')), [
    '... ..p1C ...|G-3 02v28 X80|B-4 03v11 J38|C-5 04v20 X80',
    '... .. .. ...|... ..v1A ...|... ..v0B J38|... .. .. ...',
    'D-6 01v24 ...|... .. .. ...|^^^ .. .. ...|C-5 06v08 ...',
  ]);
  t.frame();
  assert.ok(texts(t).includes('G-3'), 'the grid draws the first pattern\'s notes');
});

test('the patterns an .it module shows at load are the song the converter reads from it', async () => {
  for (const name of ['lantern_walk.it', 'night_bus.it', 'iron_lantern.it', 'siege_to_night.it']) {
    const t = trackerPage({ modulePatterns: true });
    t.serve(name, demoBuffer(name));
    await t.load(name);
    await t.runTimers();
    const expected = gridFromSong(itToSong(demoBytes(name)).song);
    const { grid } = t.state();
    assert.ok(grid, name);
    assert.deepEqual(plain(grid.channels), plain(expected.channels), `${name}: tracks`);
    assert.deepEqual(plain(grid.orders.map((o) => o.pat)), plain(expected.orders.map((o) => o.pat)), `${name}: orders`);
    assert.equal(grid.patterns.length, expected.patterns.length, `${name}: patterns`);
    grid.patterns.forEach((p, i) => assert.deepEqual(rows(p), rows(expected.patterns[i]), `${name}: pattern ${i}`));
  }
});

test('the engine\'s grid replaces the loaded one on ▶; mute and solo set before ▶ stay', async () => {
  const song = { channels: ['lead', 'bass', 'harmony', 'drums'], orders: [{ pat: 0 }], patterns: [{ rows: [['', '', '', '']] }] };
  const t = trackerPage({ modulePatterns: true, engineMeta: { title: 'Lantern Walk', tracker: 'itwriter', dur: 32.5, song } });
  t.serve('a.it', demoBuffer('lantern_walk.it'));
  await t.load('a.it');
  // M on track 1 in the header (the harness's view is 800 px wide: four tracks of 189.5 px)
  t.mousedown(t.$('pat'), { clientX: 34 + 189.5 + 6 + 189.5 - 40, clientY: 10 });
  assert.deepEqual(plain(t.state().mutes), [false, true, false, false]);
  await t.play(); // the engine reports libopenmpt's grid of the module
  t.engines[0].fire('onMetadata', { title: 'Lantern Walk', tracker: 'itwriter', dur: 32.5, song }); // and again on a replay
  assert.equal(t.state().grid.patterns[0].rows.length, 1, 'libopenmpt\'s grid');
  assert.deepEqual(plain(t.state().mutes), [false, true, false, false]);
  assert.deepEqual(t.engines[0].muteCalls.slice(-4).map(([c, on]) => [c, on]), [[0, false], [1, true], [2, false], [3, false]]);
});

test('a module the page cannot read says ▶ shows its patterns instead of leaving blank areas', async () => {
  const mod = new Uint8Array(2048); mod.set(new TextEncoder().encode('M.K.'), 1080);
  const t = trackerPage({ modulePatterns: true });
  t.serve('a.mod', mod.buffer);
  await t.load('a.mod');
  assert.equal(t.state().grid, null);
  assert.match(t.$('meta').textContent, /^a\.mod loaded — press ▶ to play; its patterns show once it plays$/);
  t.frame();
  assert.ok(texts(t).includes('press ▶ to see the patterns'), 'the pattern view says so');
  // An .it file the reader refuses falls back the same way (libopenmpt may still play it).
  t.serve('cut.it', new Uint8Array(demoBytes('lantern_walk.it').subarray(0, 300)).buffer); // a copy: Buffer#slice shares
  await t.load('cut.it');
  assert.equal(t.state().grid, null);
  assert.match(t.$('meta').textContent, /its patterns show once it plays/);
});

// A minimal IT module, assembled by hand: `order` bytes, and patterns of { rows, data } (packed).
function buildIt(order, patterns) {
  const ordNum = order.length;
  let size = 0xC0 + ordNum + 4 * patterns.length;
  const pointers = patterns.map((p) => { const at = size; size += 8 + p.data.length; return at; });
  const b = new Uint8Array(size), v = new DataView(b.buffer);
  b.set(new TextEncoder().encode('IMPMBig'), 0);
  v.setUint16(0x20, ordNum, true); v.setUint16(0x26, patterns.length, true); v.setUint16(0x28, 0x214, true); v.setUint16(0x2A, 0x214, true);
  b[0x30] = 128; b[0x31] = 48; b[0x32] = 6; b[0x33] = 125;
  b.set(order, 0xC0);
  pointers.forEach((at, i) => {
    v.setUint32(0xC0 + ordNum + 4 * i, at, true);
    v.setUint16(at, patterns[i].data.length, true); v.setUint16(at + 2, patterns[i].rows, true);
    b.set(patterns[i].data, at + 8);
  });
  return b;
}
// One 1,024-row pattern with a note in each of 64 channels on row 0.
const wide = () => { const row0 = []; for (let c = 0; c < 64; c++) row0.push((c + 1) | 0x80, 1, 60); return Uint8Array.from([...row0, ...new Array(1024).fill(0)]); };

test('a 67 KB .it of 65,534 orders of one 1,024-row, 64-channel pattern opens at once with its first pattern', async () => {
  const it = buildIt([...new Array(65534).fill(0), 255], [{ rows: 1024, data: wide() }]);
  assert.ok(it.length < 68 * 1024, `${it.length} bytes`);
  const url = 'big.it';
  const t = trackerPage({ search: `?song=${url}`, routes: { [url]: { body: it.buffer } }, modulePatterns: true });
  const started = performance.now();
  await t.settled();
  await t.runTimers();
  t.frame();
  const ms = performance.now() - started;
  assert.ok(ms < 250, `${ms.toFixed(0)} ms (the quadratic loop walk took 6.1 s)`);
  const { grid } = t.state();
  assert.equal(grid.patterns[0].rows.length, 1024, 'the first pattern shows');
  assert.equal(grid.channels.length, 64);
  assert.equal(grid.patterns[0].rows[0][63], 'C-5 .. .. ...');
  assert.equal(t.$('order').children.length, 1, 'no 65,534-entry order strip before ▶');
  assert.match(t.$('meta').textContent, /too large to preview before playing/);
  assert.match(t.$('meta').textContent, /1 patterns · 65534 orders · length not estimated: it shows once ▶ plays/);
  assert.equal(t.engines.length, 0);
});

test('a module over the preview\'s pattern bytes shows its first pattern and the note, and decodes no more', async () => {
  // Five distinct patterns of about 64 KiB each (325 KB > PREVIEW.cells): a full first row, then
  // one byte a cell repeating it.
  const full = () => {
    const bytes = [];
    for (let c = 0; c < 64; c++) bytes.push((c + 1) | 0x80, 0x0F, 60, 1, 32, 1, 6);
    bytes.push(0);
    for (let c = 0; c < 64; c++) bytes.push((c + 1) | 0x80, 0xF0);
    bytes.push(0);
    for (let r = 2; r < 1024 && bytes.length < 65000; r++) { for (let c = 0; c < 62; c++) bytes.push(c + 1); bytes.push(0); }
    return Uint8Array.from(bytes);
  };
  const it = buildIt([0, 1, 2, 3, 4, 255], Array.from({ length: 5 }, () => ({ rows: 1024, data: full() })));
  const t = trackerPage({ modulePatterns: true });
  t.serve('heavy.it', it.buffer);
  const started = performance.now();
  await t.load('heavy.it');
  await t.runTimers();
  const ms = performance.now() - started;
  assert.ok(ms < 250, `${ms.toFixed(0)} ms`);
  const { grid } = t.state();
  assert.equal(grid.patterns[0].rows[5][0], 'C-5 01v20 A06', 'the first pattern, decoded (cell text in hex, drawn v32)');
  assert.equal(grid.patterns[1].rows[5][0], '... .. .. ...', 'the others wait for ▶');
  assert.equal(t.$('order').children.length, 1);
  assert.match(t.$('meta').textContent, /too large to preview before playing \(over 4096 orders or 262144 bytes of patterns\)/);
  assert.match(t.$('meta').textContent, /length not estimated/);
});

test('a song of 65,534 orders of one 1,024-row pattern says its length is not estimated, and edits stay quick', async () => {
  const channels = Array.from({ length: 64 }, () => ({ 0: { note: 'C-5', instrument: 0 } }));
  const song = { title: 'big', samples: [{ name: 's', synth: { wave: 'square' } }], patterns: [{ rows: 1024, channels }], order: new Array(65534).fill(0) };
  const t = trackerPage({ search: '?muted=1' });
  assert.equal(await t.tracker.load(song), true);
  assert.match(t.$('meta').textContent, /65534 orders · length not estimated: over 1048576 rows to walk/);
  t.$('edit').onclick();
  const started = performance.now();
  t.$('cellFx').value = 'B00'; // a jump: the length is looked at again (loop walk, row count)
  t.$('cellFx').onchange();
  const ms = performance.now() - started;
  assert.ok(ms < 100, `${ms.toFixed(0)} ms`);
  assert.match(t.$('meta').textContent, /loops forever: order 0 jumps back to order 0/);
});

// ---------- 2. the pattern view keeps a usable minimum height ----------

test('the pattern view keeps at least 16 rows; the panels scroll instead of squeezing it', () => {
  const t = trackerPage();
  const html = t.document.getElementById('tracker').html;
  const css = /<style>([\s\S]*?)<\/style>/.exec(html)[1];
  const min = /\.ct \[data-ct=patwrap\] \{[^}]*min-height: (\d+)px/.exec(css);
  assert.ok(min, 'the pattern view has a minimum height');
  assert.ok(+min[1] >= 34 + 16 * 17, `${min[1]} px: the header and 16 rows of 17 px`);
  assert.match(css, /\.ct \[data-ct=patwrap\] \{[^}]*flex: 1 1 0/, 'it takes what the panels leave');
  assert.match(css, /\.ct > \* \{ flex-shrink: 0; \}/, 'the panels keep their height');
  assert.match(/\.ct \{[^}]*\}/.exec(css)[0], /overflow-y: auto/, 'the tracker scrolls when they do not fit');
  // The rule reaches the pattern view: it is a child of the tracker's root, as the panels are.
  const root = html.slice(html.indexOf('data-ct="root"'));
  const depth = (at) => (root.slice(0, at).match(/<div\b/g) || []).length - (root.slice(0, at).match(/<\/div>/g) || []).length;
  assert.equal(depth(root.indexOf('data-ct="patwrap"')), 1, 'patwrap sits directly in the root (its own <div is counted)');
  assert.equal(depth(root.indexOf('data-ct="structBar"')), 1, 'as the edit panels do');
});

// ---------- 3. the volume column reads the same in the grid and the box ----------

test('the grid and the vol box show the volume column in decimal, as the song saves it; fx in hex in both', async () => {
  const song = pageSong('V', [8]);
  song.patterns[0].channels[0] = { 0: { note: 'C-5', instrument: 0, vol: 'v36', fx: 'J37' }, 1: { vol: 'p28' } };
  const t = await editing(song);
  assert.equal(t.state().grid.patterns[0].rows[0][0], 'C-5 01v24 J37', 'the grid\'s cell text is libopenmpt\'s (hex)');
  t.frame();
  assert.ok(texts(t).includes('v36') && !texts(t).includes('v24'), 'the grid draws v36');
  assert.ok(texts(t).includes('p28') && !texts(t).includes('p1C'), 'and p28');
  assert.ok(texts(t).includes('J37'));
  assert.equal(t.$('cellVol').value, 'v36', 'the box shows what the grid shows');
  assert.equal(t.$('cellFx').value, 'J37');
  await t.key('ArrowDown', 'ArrowDown');
  assert.equal(t.$('cellVol').value, 'p28');
  // Typed in the box, read back the same in the grid; the song keeps the format's decimal.
  t.$('cellVol').value = 'v40';
  t.$('cellVol').onchange();
  assert.deepEqual(plain(t.tracker.doc.json.patterns[0].channels[0][1]), { vol: 'v40' });
  t.drawn.length = 0;
  t.frame();
  assert.ok(texts(t).includes('v40') && !texts(t).includes('v28'), 'v40 in the box draws v40, not its hex');
  const box = /<input [^>]*data-ct="cellVol"[^>]*>/.exec(t.document.getElementById('tracker').html)[0];
  assert.match(box, /aria-label="cell volume, decimal"/, 'the box says its notation');
  assert.match(box, /title="volume column in decimal, as the grid shows it and the song saves it/);
});

test('a module\'s grid draws its volume column in decimal too', async () => {
  const t = trackerPage({ modulePatterns: true });
  t.serve('a.it', demoBuffer('lantern_walk.it'));
  await t.load('a.it');
  t.frame();
  assert.ok(texts(t).includes('p28'), 'p1C (hex) is drawn p28');
  assert.ok(texts(t).includes('v40') && texts(t).includes('v36'), 'v28 and v24 are drawn v40 and v36');
  assert.ok(!texts(t).includes('p1C') && !texts(t).includes('v28'));
});

// ---------- 4. the level meters fall when playback stops or pauses ----------

async function metering() {
  const t = trackerPage({ search: '?muted=1' });
  const song = pageSong('M', [16]);
  t.serve('m.json', song);
  await t.load('m.json');
  await t.play();
  const level = () => t.engines[0].fire('onProgress', { pos: 0.1, order: 0, row: 1, pattern: 0, vu: [{ left: 0.8, right: 0.8 }] });
  level();
  t.frame();
  assert.ok(t.state().meters[0] > 0.5, 'the meter shows the level while it plays');
  return { t, level };
}

test('after ■ the level meters fall to zero', async () => {
  const { t } = await metering();
  t.$('stop').onclick();
  t.frame(60); // about a second of frames
  assert.deepEqual(plain(t.state().meters), [0]);
});

test('after ⏸ the level meters fall to zero, and rise again on resume', async () => {
  const { t, level } = await metering();
  t.$('pause').onclick();
  assert.equal(t.state().playing, false);
  t.frame(60);
  assert.deepEqual(plain(t.state().meters), [0]);
  t.$('pause').onclick(); // resume
  level();
  t.frame();
  assert.ok(t.state().meters[0] > 0.5);
});

test('levels the engine stopped reporting do not hold the meters up', async () => {
  const { t } = await metering();
  await sleep(300); // longer than a level stays live
  t.frame(60);
  assert.deepEqual(plain(t.state().meters), [0]);
});

// ---------- 5. the length on the info line ----------

const lengthOf = (t) => /orders · (.*)$/m.exec(t.$('meta').textContent)?.[1];

test('a song\'s length is its labelled estimate and follows order, pattern and tempo edits', async () => {
  const t = await editing(pageSong('L', [64, 64])); // 6 ticks a row at 120 BPM: 8 s a pattern
  assert.equal(lengthOf(t), '~0:16 estimated length');
  t.$('ordAdd').onclick();
  assert.equal(lengthOf(t), '~0:24 estimated length', 'an order slot more');
  t.$('ordDel').onclick();
  assert.equal(lengthOf(t), '~0:16 estimated length', 'and one less');
  t.$('patRows').focus();
  t.$('patRows').value = '32';
  t.$('patRows').onchange();
  assert.equal(lengthOf(t), '~0:12 estimated length', 'a shorter pattern');
  t.$('songBpm').value = '240';
  t.$('songBpm').onchange();
  assert.equal(lengthOf(t), '~0:06 estimated length', 'a faster tempo');
  t.tracker.doc.undo();
  assert.equal(lengthOf(t), '~0:12 estimated length', 'undo too');
  // An engine's figure for the module does not replace the song's own.
  await t.play();
  t.engines[0].fire('onMetadata', { title: 'L', tracker: 'itwriter', dur: 99, song: { channels: [''], orders: [], patterns: [] } });
  assert.equal(lengthOf(t), '~0:12 estimated length');
  assert.equal(t.$('seek').max, 99, 'the seek bar runs over what the engine plays');
  t.$('ordAdd').onclick();
  assert.equal(t.$('seek').max, 16, 'an edit: the engine\'s figure is not this version\'s');
});

test('a song whose flow jumps back says it loops instead of a time, and a cell edit can change that', async () => {
  const song = pageSong('J', [64, 64]);
  song.patterns[1].channels[0] = { 63: { fx: 'B00' } };
  const t = await editing(song);
  assert.equal(lengthOf(t), 'loops forever: order 1 jumps back to order 0');
  await t.key('=', 'Equal'); // order 1
  await t.key('End', 'End');
  t.$('cellFx').value = '';
  t.$('cellFx').onchange();
  assert.equal(lengthOf(t), '~0:16 estimated length', 'without the jump');
  t.$('cellFx').value = 'B01';
  t.$('cellFx').onchange();
  assert.equal(lengthOf(t), 'loops forever: order 1 jumps back to order 1');
  t.$('cellFx').value = 'C10';
  t.$('cellFx').onchange();
  assert.equal(lengthOf(t), '~0:16 estimated length', 'a break goes on to the next order');
});

// The page's verdict on a song's flow, checked against libopenmpt: the song is compiled with one
// more order (a sentinel pattern) after its order list, and libopenmpt plays it once; a song that
// ends reaches the sentinel, one that loops forever comes back to a row it played first.
const flowSong = (patterns, order) => ({ title: 'flow', bpm: 120, ticks: 6, samples: [{ name: 'sq', synth: { wave: 'square' } }],
  patterns: patterns.map((channels) => ({ rows: 8, channels })), order });
const N = { note: 'C-5', instrument: 0 };
const FLOW_CASES = [
  ['B and C on one row, to a later row of the same order: ends', flowSong([[{ 0: N, 1: { fx: 'B00' } }, { 1: { fx: 'C04' } }]], [0]), '~0:01 estimated length'],
  ['B alone, back to the same order: endless', flowSong([[{ 0: N, 1: { fx: 'B00' } }]], [0]), 'loops forever: order 0 jumps back to order 0'],
  ['two orders jumping to each other: endless', flowSong([[{ 0: N, 7: { fx: 'B01' } }], [{ 0: N, 7: { fx: 'B00' } }]], [0, 1]), 'loops forever: order 1 jumps back to order 0'],
  ['a jump forward: ends', flowSong([[{ 0: N, 3: { fx: 'B02' } }], [{ 0: N }], [{ 0: N }]], [0, 1, 2]), '~0:03 estimated length'],
  ['a break only: ends', flowSong([[{ 0: N, 3: { fx: 'C02' } }], [{ 0: N }]], [0, 1]), '~0:02 estimated length'],
  ['a pattern loop (SBx) in a song that ends: ends', flowSong([[{ 0: N, 1: { fx: 'SB0' }, 3: { fx: 'SB2' } }], [{ 0: N }]], [0, 1]), '~0:02 estimated length'],
  ['a pattern loop (SBx) in a song that jumps back: endless', flowSong([[{ 0: N, 1: { fx: 'SB0' }, 3: { fx: 'SB2' } }], [{ 0: N, 7: { fx: 'B00' } }]], [0, 1]), 'loops forever: order 1 jumps back to order 0'],
  ['B and C back to a row played before: endless', flowSong([[{ 0: N, 5: { fx: 'B00' } }, { 5: { fx: 'C02' } }]], [0]), 'loops forever: order 0 jumps back to order 0, row 2'],
  ['B and C back to an earlier order\'s last row, then on again: endless', flowSong([[{ 0: N }], [{ 0: N, 2: { fx: 'B00' } }, { 2: { fx: 'C07' } }]], [0, 1]), 'loops forever: order 1 jumps back to order 0, row 7'],
];

test('a jump back that enters an order at a row not played from before can end: the length shows, not a loop', async () => {
  const t = trackerPage({ search: '?muted=1' });
  await t.tracker.load(FLOW_CASES[0][1], { name: 'f.json' });
  assert.equal(lengthOf(t), '~0:01 estimated length');
  assert.doesNotMatch(t.$('meta').textContent, /loops forever/);
});

test('the page says a song loops exactly when libopenmpt never reaches the end of its order list', async () => {
  for (const [name, song, text] of FLOW_CASES) {
    const t = trackerPage({ search: '?muted=1' });
    await t.tracker.load(structuredClone(song), { name: 'f.json' });
    assert.equal(lengthOf(t), text, name);
    const probe = structuredClone(song);
    probe.patterns.push({ rows: 8, channels: [{ 0: N }] });
    probe.order.push(probe.patterns.length - 1);
    const r = await compileSong(probe, { mode: 'public' });
    assert.ok(r.ok, `${name}: ${r.errors}`);
    const played = await renderTimeline(new Uint8Array(r.it), { maxSeconds: 30 });
    assert.equal(played.truncated, false, name);
    const ends = [...played.rows.keys()].some((k) => k.startsWith(`${song.order.length}:`));
    assert.equal(ends, !text.startsWith('loops forever'), `${name}: libopenmpt ${ends ? 'reaches the end' : 'loops'}`);
  }
});

test('the longest flow walk within the row limit, a position a row, stays quick', async () => {
  // Every row of a 256-row pattern breaks into the next order one row further on (row 255 to
  // row 0), and the last of 4,095 orders jumps back to order 0 the same way: each pass enters
  // every order one row earlier than the last, so playback comes back to where it began only
  // after 256 passes, 1,048,320 positions of one row each (the song is 1,048,320 rows, within
  // PREVIEW.rows).
  const next = (r) => 'C' + ((r + 1) % 256).toString(16).toUpperCase().padStart(2, '0');
  const diagonal = {}, back = {}, breaks = {};
  for (let r = 0; r < 256; r++) { diagonal[r] = { fx: next(r) }; back[r] = { fx: 'B00' }; breaks[r] = { fx: next(r) }; }
  const song = { title: 'walk', samples: [{ name: 's', synth: { wave: 'square' } }],
    patterns: [{ rows: 256, channels: [diagonal] }, { rows: 256, channels: [back, breaks] }], order: [...new Array(4094).fill(0), 1] };
  const t = trackerPage({ search: '?muted=1' });
  const started = performance.now();
  assert.equal(await t.tracker.load(song), true);
  const ms = performance.now() - started;
  assert.match(lengthOf(t), /^loops forever: order 4094 jumps back to order 0(, row \d+)?$/);
  assert.ok(ms < 2000, `${ms.toFixed(0)} ms`);
});

test('a module\'s length is the engine\'s once it plays; a module that jumps back says so', async () => {
  const t = trackerPage({ modulePatterns: true });
  t.serve('a.it', demoBuffer('lantern_walk.it'));
  await t.load('a.it');
  assert.equal(lengthOf(t), 'length shows once ▶ plays');
  await t.play();
  t.engines[0].fire('onMetadata', { title: 'Lantern Walk', tracker: 'itwriter', dur: 32.5, song: { channels: ['a', 'b', 'c', 'd'], orders: [{ pat: 0 }], patterns: [{ rows: [['', '', '', '']] }] } });
  assert.equal(lengthOf(t), '0:32 long');
  assert.equal(t.$('seek').max, 32.5);

  const iron = trackerPage({ modulePatterns: true });
  iron.serve('iron.it', demoBuffer('iron_lantern.it'));
  await iron.load('iron.it');
  await iron.runTimers();
  assert.equal(lengthOf(iron), 'loops forever: order 8 jumps back to order 1', 'from its patterns, before ▶');
  await iron.play();
  iron.engines[0].fire('onMetadata', { title: 'Iron Lantern', tracker: 'itwriter', dur: 43.2, song: { channels: [''], orders: [{ pat: 0 }], patterns: [{ rows: [['']] }] } });
  assert.equal(lengthOf(iron), '0:43 to the jump, then it loops: order 8 jumps back to order 1');
});

test('Iron Lantern converted to a song says it loops, before and after it plays', async () => {
  const t = trackerPage({ modulePatterns: true, search: '?muted=1' });
  await t.tracker.load(itToSong(demoBytes('iron_lantern.it')).song, { name: 'iron_lantern.json' });
  assert.equal(lengthOf(t), 'loops forever: order 8 jumps back to order 1');
  await t.play();
  t.engines[0].fire('onMetadata', { title: 'Iron Lantern', tracker: 'itwriter', dur: 43.2, song: {} });
  assert.equal(lengthOf(t), 'loops forever: order 8 jumps back to order 1');
});

// ---------- 6. the song box and the address bar ----------

test('a URL that loads goes into ?song=; the box keeps it', async () => {
  const t = trackerPage({ search: '?muted=1' });
  t.serve('../songs/b.json', pageSong('B'));
  await t.load('../songs/b.json');
  assert.equal(t.tracker.doc.json.title, 'B');
  assert.deepEqual(t.replaced, ['/player/?muted=1&song=../songs/b.json']);
  assert.equal(t.$('url').value, '../songs/b.json');
  // ▶ with nothing loaded loads the box: that is a URL load too.
  const p = trackerPage();
  p.serve('../songs/lantern_walk.json', pageSong('LW'));
  await p.play();
  assert.equal(p.tracker.doc.json.title, 'LW');
  assert.deepEqual(p.replaced, ['/player/?song=../songs/lantern_walk.json']);
});

test('a failed load puts the box back to the open song and leaves the address bar', async () => {
  const t = trackerPage();
  t.serve('a.json', pageSong('A'));
  await t.load('a.json');
  await t.load('missing.json'); // 404
  assert.match(t.$('meta').textContent, /HTTP 404/);
  assert.equal(t.tracker.doc.json.title, 'A');
  assert.equal(t.$('url').value, 'a.json');
  assert.deepEqual(t.replaced, ['/player/?song=a.json']);
  // With nothing open yet, a failed load keeps what was typed, to correct it.
  const empty = trackerPage();
  await empty.load('typo.json');
  assert.equal(empty.$('url').value, 'typo.json');
  assert.deepEqual(empty.replaced, []);
});

test('declining "discard unsaved edits?" puts the box back to the song that is open', async () => {
  const t = trackerPage({ confirmAnswer: false });
  t.serve('a.json', pageSong('A'));
  t.serve('b.json', pageSong('B'));
  await t.load('a.json');
  t.tracker.doc.setCell(0, 0, 0, { note: 'C-5', instrument: 0 });
  await t.load('b.json');
  assert.equal(t.confirms.length, 1);
  assert.equal(t.tracker.doc.json.title, 'A');
  assert.equal(t.$('url').value, 'a.json', 'not the URL that was not loaded');
  assert.deepEqual(t.replaced, ['/player/?song=a.json']);
});

test('a dropped or picked file takes ?song= out of the address bar, keeps the other parameters, and empties the box', async () => {
  const t = trackerPage({ search: '?muted=1' });
  t.serve('a.json', pageSong('A'));
  await t.load('a.json');
  assert.deepEqual(t.replaced, ['/player/?muted=1&song=a.json']);
  const bytes = new TextEncoder().encode(JSON.stringify(pageSong('F')));
  const file = { name: 'f.json', size: bytes.length, arrayBuffer: async () => bytes.buffer };
  await t.windowEvent('drop', { dataTransfer: { files: [file] } });
  await t.settled();
  assert.equal(t.tracker.doc.json.title, 'F');
  assert.equal(t.replaced.at(-1), '/player/?muted=1', 'a reload or a shared link does not open A for F; the file name is not a URL');
  assert.equal(t.$('url').value, '', 'the box names no URL the open song did not come from');
  const g = { name: 'g.json', size: bytes.length, arrayBuffer: async () => new TextEncoder().encode(JSON.stringify(pageSong('G'))).buffer };
  await t.$('file').onchange({ target: { files: [g] } });
  await t.settled();
  assert.equal(t.tracker.doc.json.title, 'G');
  assert.equal(t.replaced.at(-1), '/player/?muted=1');
  assert.ok(!t.replaced.some((u) => /[fg]\.json/.test(u)));
  // Opened from a deep link, the same: and with no other parameter, the address has no query.
  const deep = trackerPage({ search: '?song=a.json', routes: { 'a.json': { body: pageSong('A') } } });
  await deep.settled();
  assert.equal(deep.tracker.doc.json.title, 'A');
  await deep.$('file').onchange({ target: { files: [file] } });
  await deep.settled();
  assert.equal(deep.tracker.doc.json.title, 'F');
  assert.equal(deep.replaced.at(-1), '/player/');
  // A local file that fails to open leaves the address bar and the box as they were.
  const bad = { name: 'bad.json', size: 3, arrayBuffer: async () => new TextEncoder().encode('{x').buffer };
  await t.load('a.json');
  const before = t.replaced.length;
  await t.$('file').onchange({ target: { files: [bad] } });
  await t.settled();
  assert.equal(t.tracker.doc.json.title, 'A');
  assert.equal(t.replaced.length, before);
  assert.equal(t.$('url').value, 'a.json');
});

test('under cozy-preview, a local file takes ?song= out of the address too; saving it asks for a new file', async () => {
  const saves = [];
  const handler = (url, init = {}) => {
    if (url === '/__cozy/hello') return new Response(JSON.stringify({ preview: 1, prefix: '/project/', workspace: 'project' }));
    if (init.method === 'PUT') { saves.push(url); return new Response('{}', { status: 201, headers: { ETag: '"n"' } }); }
    if (url === '/project/songs/walk.json') return new Response(JSON.stringify(pageSong('W')), { headers: { ETag: '"w"' } });
    return new Response('not found', { status: 404 });
  };
  const t = trackerPage({ search: '?muted=1&song=/project/songs/walk.json', preview: true, handler, promptAnswer: 'songs/f.json' });
  await t.settled();
  assert.equal(t.tracker.doc.json.title, 'W');
  const bytes = new TextEncoder().encode(JSON.stringify(pageSong('F')));
  await t.$('file').onchange({ target: { files: [{ name: 'f.json', size: bytes.length, arrayBuffer: async () => bytes.buffer }] } });
  await t.settled();
  assert.equal(t.tracker.doc.json.title, 'F');
  assert.equal(t.replaced.at(-1), '/player/?muted=1');
  t.document.getElementById('previewSave').onclick();
  await t.settled();
  assert.equal(t.prompts.length, 1, 'not saved over walk.json: a new file is asked for');
  assert.deepEqual(saves, ['/project/songs/f.json']);
  assert.equal(t.replaced.at(-1), '/player/?muted=1&song=/project/songs/f.json', 'the file it was saved to');
});

test('song JSON and modules are told apart by the URL\'s path: a query, a fragment or upper case do not change it', async () => {
  const t = trackerPage({ search: '?muted=1' });
  for (const [url, title] of [['a.json?v=1', 'A'], ['../songs/B.JSON', 'B'], ['c.json#top', 'C'], ['d.json?x=y.it', 'D'], ['e%20f.json?v=2#x', 'EF']]) {
    t.serve(url, pageSong(title));
    await t.load(url);
    assert.equal(t.tracker.doc?.json.title, title, `${url}: an editable song`);
    assert.equal(t.$('url').value, url);
    assert.doesNotMatch(t.$('meta').textContent, /press ▶ to play/, url);
  }
  // A module stays a module whatever its query says.
  const m = trackerPage();
  m.serve('x.it?format=.json', new Uint8Array(demoBytes('lantern_walk.it')).buffer);
  await m.load('x.it?format=.json');
  assert.equal(m.tracker.doc, null);
  assert.match(m.$('meta').textContent, /^x\.it loaded — press ▶ to play/);
});

test('a .cozy.json build manifest is not opened as a song: the page says what it is', async () => {
  const t = trackerPage({ search: '?muted=1' });
  t.serve('a.json', pageSong('A'));
  await t.load('a.json');
  t.serve('../build/walk.cozy.json', { layers: [], sections: {} });
  await t.load('../build/walk.cozy.json');
  assert.equal(t.tracker.doc.json.title, 'A', 'the open song stays');
  assert.match(t.$('meta').textContent, /walk\.cozy\.json is a build manifest, not a song/);
  assert.ok(!t.fetched.includes('../build/walk.cozy.json'), 'not even fetched');
  assert.equal(t.$('url').value, 'a.json');
  const bytes = new TextEncoder().encode('{}');
  await t.$('file').onchange({ target: { files: [{ name: 'Walk.COZY.JSON', size: 2, arrayBuffer: async () => bytes.buffer }] } });
  await t.settled();
  assert.equal(t.tracker.doc.json.title, 'A');
  assert.match(t.$('meta').textContent, /Walk\.COZY\.JSON is a build manifest, not a song/);
});
