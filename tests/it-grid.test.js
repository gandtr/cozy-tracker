// player/it-grid.js reads an IT module's patterns without the audio engine. Its cells must be the
// ones libopenmpt reports (the engine's grid replaces it once the song plays), so every demo
// module on the site is compared with libopenmpt, cell for cell.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { gridFromIt, isIt } from '../player/it-grid.js';
import { loadLib } from '../tools/render-core.js';

const DEMOS = fileURLToPath(new URL('../demos/', import.meta.url));
const modules = readdirSync(DEMOS).filter((f) => f.endsWith('.it')).sort();

/** The grid as chiptune3's worklet builds it (getSong). */
async function libGrid(bytes) {
  const lib = await loadLib();
  const filePtr = lib._malloc(bytes.length);
  lib.HEAPU8.set(bytes, filePtr);
  const mod = lib._openmpt_module_create_from_memory(filePtr, bytes.length, 0, 0, 0);
  lib._free(filePtr);
  assert.ok(mod, 'libopenmpt loads the module');
  const take = (ptr) => { const s = lib.UTF8ToString(ptr); lib._openmpt_free_string(ptr); return s; };
  try {
    const channels = [];
    for (let c = 0, n = lib._openmpt_module_get_num_channels(mod); c < n; c++) channels.push(take(lib._openmpt_module_get_channel_name(mod, c)));
    const orders = [];
    for (let i = 0, n = lib._openmpt_module_get_num_orders(mod); i < n; i++) orders.push(lib._openmpt_module_get_order_pattern(mod, i));
    const patterns = [];
    for (let p = 0, n = lib._openmpt_module_get_num_patterns(mod); p < n; p++) {
      const rows = [];
      for (let r = 0, count = lib._openmpt_module_get_pattern_num_rows(mod, p); r < count; r++) {
        rows.push(channels.map((_, c) => take(lib._openmpt_module_format_pattern_row_channel(mod, p, r, c, 13, 1))));
      }
      patterns.push({ name: take(lib._openmpt_module_get_pattern_name(mod, p)), rows });
    }
    return { channels, orders, patterns };
  } finally {
    lib._openmpt_module_destroy(mod);
  }
}

test('the demo modules read the same as libopenmpt: channels, orders, pattern names and every cell', async () => {
  assert.ok(modules.length >= 20, 'the demos are there');
  let cells = 0;
  for (const file of modules) {
    const bytes = new Uint8Array(readFileSync(DEMOS + file));
    const ours = gridFromIt(bytes), theirs = await libGrid(bytes);
    assert.ok(ours, `${file} is read`);
    assert.deepEqual(ours.channels, theirs.channels, `${file}: channel names`);
    assert.deepEqual(ours.orders.map((o) => o.pat), theirs.orders, `${file}: orders`);
    assert.equal(ours.patterns.length, theirs.patterns.length, `${file}: pattern count`);
    theirs.patterns.forEach((p, i) => {
      assert.equal(ours.patterns[i].name, p.name, `${file}: pattern ${i} name`);
      assert.deepEqual(ours.patterns[i].rows, p.rows, `${file}: pattern ${i}`);
      cells += p.rows.length * theirs.channels.length;
    });
  }
  assert.ok(cells > 100_000, `compared ${cells} cells`);
});

/** A module with one pattern on channel 1: a row for each [note, instrument, volume, effect, parameter]. */
function oneChannel(rows) {
  const packed = [];
  for (const [note, ins, vol, fx, param] of rows) packed.push(0x81, 0x0F, note, ins, vol, fx, param, 0);
  const head = new Uint8Array(0xC0 + 2 + 4 + 8 + packed.length);
  const view = new DataView(head.buffer);
  head.set([0x49, 0x4D, 0x50, 0x4D]);            // IMPM
  head.set([...'grid test'].map((c) => c.charCodeAt(0)), 4);
  view.setUint16(0x20, 2, true);                 // two orders: 0, ---
  view.setUint16(0x26, 1, true);                 // one pattern
  view.setUint16(0x28, 0x0214, true);            // made with IT 2.14
  view.setUint16(0x2A, 0x0214, true);
  view.setUint16(0x2C, 0x09, true);              // stereo, linear slides
  head[0x30] = 128; head[0x31] = 48; head[0x32] = 6; head[0x33] = 125; head[0x34] = 128;
  head.fill(32, 0x40, 0x80); head.fill(64, 0x80, 0xC0);
  head.set([0, 255], 0xC0);
  const pat = 0xC0 + 2 + 4;
  view.setUint32(0xC2, pat, true);
  view.setUint16(pat, packed.length, true);
  view.setUint16(pat + 2, rows.length, true);
  head.set(packed, pat + 8);
  return head;
}

test('special notes, the volume column and effects are written as libopenmpt writes them', async () => {
  const head = oneChannel([
    [255, 0, 0xC1, 26, 0x7F],        // === with a volume-column portamento (193) and Z7F
    [254, 1, 64, 1, 0x06],           // ^^^ instrument 1, v40, A06
    [246, 0x1F, 128 + 32, 19, 0xB2], // ~~~ instrument 31, p20, SB2
    [60, 99, 85 + 3, 0, 0x55],       // C-5 instrument 99, c03, a parameter without an effect
  ]);
  const ours = gridFromIt(head), theirs = await libGrid(head);
  assert.equal(ours.title, 'grid test');
  assert.deepEqual(ours.orders.map((o) => o.pat), theirs.orders);
  assert.deepEqual(ours.patterns[0].rows, theirs.patterns[0].rows);
  assert.deepEqual(ours.patterns[0].rows.map((r) => r[0]), ['=== ..g00 Z7F', '^^^ 01v40 A06', '~~~ 1Fp20 SB2', 'C-5 63c03  55']);
});

test('every byte value of each column reads as libopenmpt reads it', async () => {
  const columns = {
    note: (n) => [n, 1, 255, 0, 0],
    instrument: (n) => [60, n, 255, 0, 0],
    volume: (n) => [60, 1, n, 0, 0],
    effect: (n) => [60, 1, 255, n, 0x12],
    'effect without a parameter': (n) => [60, 1, 255, n, 0],
  };
  for (const [name, row] of Object.entries(columns)) {
    for (const from of [0, 128]) {
      const bytes = oneChannel(Array.from({ length: 128 }, (_, i) => row(from + i)));
      assert.deepEqual(gridFromIt(bytes).patterns[0].rows, (await libGrid(bytes)).patterns[0].rows, `${name} ${from}..${from + 127}`);
    }
  }
});

test('what is not an IT module, or is cut short, gives null or blank cells, never a throw', () => {
  assert.equal(gridFromIt(new Uint8Array(0)), null);
  assert.equal(gridFromIt(new TextEncoder().encode('{"title":"a song"}')), null);
  assert.equal(isIt(new Uint8Array(0xC0)), false);
  const bytes = new Uint8Array(readFileSync(DEMOS + modules[0]));
  assert.equal(isIt(bytes), true);
  assert.equal(gridFromIt(bytes.subarray(0, 0xC4)), null, 'the tables do not fit');
  // Cut anywhere after the tables: a grid whose rows read without throwing.
  for (const at of [0x400, 0x1000, bytes.length >> 1, bytes.length - 1]) {
    const g = gridFromIt(bytes.subarray(0, at));
    assert.ok(g, `cut at ${at}`);
    for (const p of g.patterns) assert.equal(p.rows.every((r) => r.length === g.channels.length && r.every((c) => c.length === 13)), true);
  }
  // Tables of any size the header can name are read without a throw, and many pointers to one
  // large block are refused before the block is read once for each.
  const table = (ins, smp, pat, pointer = 0, block = 0) => {
    const b = new Uint8Array(0xC0 + 4 * (ins + smp + pat) + block);
    const v = new DataView(b.buffer);
    b.set([0x49, 0x4D, 0x50, 0x4D]);
    v.setUint16(0x22, ins, true); v.setUint16(0x24, smp, true); v.setUint16(0x26, pat, true);
    if (pointer) for (let i = 0; i < pat; i++) v.setUint32(0xC0 + 4 * (ins + smp + i), pointer, true);
    return { b, v };
  };
  assert.equal(gridFromIt(table(50000, 50000, 50000).b).patterns.length, 50000);
  const at = 0xC0 + 4 * 65535, shared = table(0, 0, 65535, at, 8 + 65535);
  shared.v.setUint16(at, 65535, true); shared.v.setUint16(at + 2, 1024, true);
  shared.b.fill(1, at + 8);
  const began = performance.now();
  assert.equal(gridFromIt(shared.b), null);
  assert.ok(performance.now() - began < 1000, 'refused without reading the block 65,535 times');

  // Packed data that ends inside a cell, and a channel byte with nothing after it.
  for (const cutBy of [1, 3, 7]) {
    const short = oneChannel([[60, 1, 64, 1, 2], [62, 1, 64, 1, 2]]);
    const g = gridFromIt(short.subarray(0, short.length - cutBy));
    assert.equal(g.patterns[0].rows.length, 2);
    assert.equal(g.patterns[0].rows[0][0], 'C-5 01v40 A02');
  }
});
