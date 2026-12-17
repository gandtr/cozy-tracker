// The tracker page opens an Impulse Tracker module for editing by converting it to a song in the
// page (player/module-edit.js over tools/it2json-core.js): demos convert, edit and compile back
// with only the edited cell changed; an untouched conversion compiles back to the module; the
// report, the size rule, hostile files, other formats, loads that overlap a conversion, the
// worker client and the core's browser-safety.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { builtinModules } from 'node:module';
import { fileURLToPath } from 'node:url';
import { trackerPage, flushTasks, pageSong, plain, deferred } from './tracker-page-harness.js';
import { parseIt, itToSong, songText, MAX_SAMPLE_FRAMES } from '../tools/it2json-core.js';
import { songFileText } from '../player/tracker.js';
import { MAX_SONG_JSON_BYTES } from '../player/read-bounded.js';
import { PUBLIC_MAX_SAMPLE_BYTES16 } from '../player/compile.js';
import {
  moduleKind, planItEdit, handleConvertMessage, createModuleConverter, reportLines, MAX_REPORT_ITEMS,
  VALUE_BYTES_ESTIMATE,
} from '../player/module-edit.js';

const ROOT = fileURLToPath(new URL('../', import.meta.url));
const DEMOS = path.join(ROOT, 'demos');
const LIMITS = { jsonLimit: MAX_SONG_JSON_BYTES, sampleBudget: PUBLIC_MAX_SAMPLE_BYTES16 };
const demo = (name) => new Uint8Array(fs.readFileSync(path.join(DEMOS, name)));
const arrayBuffer = (bytes) => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);

async function until(cond, what = 'condition') {
  for (let i = 0; i < 400; i++) {
    if (cond()) return;
    await flushTasks();
  }
  assert.fail(`timed out waiting for ${what}`);
}

// Open `bytes` as `url` and convert it through the page: ✎ edit, then the convert button.
async function openModule(t, url, bytes) {
  t.serve(url, arrayBuffer(bytes));
  await t.load(url);
  assert.ok(t.state().grid === null && !t.tracker.doc, `${url} is open as a module`);
}
async function convert(t) {
  t.$('edit').onclick();
  assert.equal(t.$('convert').hidden, false, t.$('meta').textContent);
  assert.equal(t.$('convertGo').hidden, false, t.$('convertText').textContent);
  t.$('convertGo').onclick();
  await until(() => !t.state().converting && (t.tracker.doc || t.$('convert').hidden === false && t.$('convertGo').hidden), 'the conversion');
}
async function downloadIt(t) {
  const n = t.downloads.length;
  t.$('dlIt').onclick();
  await until(() => t.downloads.length > n, 'the .it download');
  const d = t.downloads.at(-1);
  return { name: d.name, bytes: new Uint8Array(await d.blob.arrayBuffer()) };
}

// Every pattern cell of a module, decoded: "pattern:row:channel" -> the cell's fields.
function cells(bytes) {
  const it = parseIt(bytes), out = new Map();
  it.patterns.forEach((p, pi) => {
    for (const c of p.cells) out.set(`${pi}:${c.row}:${c.ch}`, JSON.stringify({ ...c, row: undefined, ch: undefined }));
  });
  return { it, out };
}
function differingCells(a, b) {
  const keys = new Set([...a.keys(), ...b.keys()]);
  return [...keys].filter((k) => a.get(k) !== b.get(k));
}
const samplePcm = (it) => it.samples.map((s) => s.channels.map((c) => [...c]));

// A small IT module from parts (samples as stored bytes, patterns packed), as a tracker writes one.
function buildIt({ title = 'fixture', flags = 0x49, gv = 128, sep = 128, orders = [0, 255], samples = [], patterns = [] }) {
  const head = 0xC0 + orders.length + 4 * (samples.length + patterns.length);
  let pos = head;
  const smpAt = samples.map(() => { const p = pos; pos += 0x50; return p; });
  const patAt = patterns.map((p) => { if (!p) return 0; const at = pos; pos += 8 + p.data.length; return at; });
  const dataAt = samples.map((s) => { const p = pos; pos += s.data.length; return p; });
  const b = Buffer.alloc(pos);
  b.write('IMPM', 0); b.write(title, 4, 'latin1');
  b.writeUInt16LE(orders.length, 0x20); b.writeUInt16LE(0, 0x22);
  b.writeUInt16LE(samples.length, 0x24); b.writeUInt16LE(patterns.length, 0x26);
  b.writeUInt16LE(0x5131, 0x28); b.writeUInt16LE(0x214, 0x2A); b.writeUInt16LE(flags, 0x2C);
  b.writeUInt8(gv, 0x30); b.writeUInt8(48, 0x31); b.writeUInt8(6, 0x32); b.writeUInt8(125, 0x33); b.writeUInt8(sep, 0x34);
  for (let c = 0; c < 64; c++) { b[0x40 + c] = 32; b[0x80 + c] = 64; }
  b.set(orders, 0xC0);
  let t = 0xC0 + orders.length;
  for (const p of [...smpAt, ...patAt]) { b.writeUInt32LE(p, t); t += 4; }
  samples.forEach((s, i) => {
    const o = smpAt[i];
    b.write('IMPS', o); b.write(s.name ?? '', o + 0x14, 'latin1');
    b[o + 0x11] = s.gvl ?? 64; b[o + 0x12] = s.flags; b[o + 0x13] = 64; b[o + 0x2E] = s.cvt ?? 1; b[o + 0x2F] = 32;
    b.writeUInt32LE(s.length, o + 0x30);
    b.writeUInt32LE(8363, o + 0x3C);
    b.writeUInt32LE(s.data.length ? dataAt[i] : 0, o + 0x48);
    b.set(s.data, dataAt[i]);
  });
  patterns.forEach((p, i) => {
    if (!p) return;
    b.writeUInt16LE(p.data.length, patAt[i]); b.writeUInt16LE(p.rows, patAt[i] + 2);
    b.set(p.data, patAt[i] + 8);
  });
  return new Uint8Array(b);
}
// A note on channel 1, row 0 (sample 1), and one on channel 2, row 2.
const twoNotes = { rows: 4, data: Uint8Array.of(0x81, 0x03, 60, 1, 0x82, 0x03, 67, 1, 0, 0, 0x81, 0x01, 255, 0, 0) };
// 8-bit unsigned data (cvt 0): what an old tracker saves, converted to 16-bit signed.
const rampSample = (frames = 64) => ({ name: 'ramp', flags: 0x11, cvt: 0, length: frames, data: Uint8Array.from({ length: frames }, (_, i) => (i * 4) & 0xFF) });

// --- converting the demos -------------------------------------------------------------------

test('an untouched conversion of every demo compiles back to the module', async () => {
  const t = trackerPage({ search: '?muted=1' });
  const files = fs.readdirSync(DEMOS).filter((f) => f.endsWith('.it')).sort();
  assert.ok(files.length >= 30);
  for (const file of files) {
    const a = demo(file);
    await openModule(t, `../demos/${file}`, a);
    await convert(t);
    assert.ok(t.tracker.doc, `${file}: ${t.$('meta').textContent} ${t.$('convertText').textContent}`);
    assert.equal(t.state().editMode, true, file);
    assert.equal(t.tracker.doc.dirty, false, `${file}: a conversion is not an edit`);
    const { bytes: b, name } = await downloadIt(t);
    assert.match(name, /\.it$/);
    const items = [...t.$('reportList').children].map((li) => li.textContent);
    if (Buffer.compare(Buffer.from(a), Buffer.from(b)) === 0) { assert.deepEqual(items, [], file); continue; }
    // Modules from an older writer: the edit-history flag without its block, and LF in the message.
    assert.deepEqual(items, ['edit history flag (no history stored) cleared'], file);
    assert.equal(a.length, b.length, `${file}: length`);
    const it = parseIt(a), msg = [it.header.msgOffset, it.header.msgOffset + it.header.msgLength];
    for (let i = 0; i < a.length; i++) {
      if (a[i] === b[i]) continue;
      assert.ok((i === 0x2E && a[i] === (b[i] | 0x02)) || (i >= msg[0] && i < msg[1] && a[i] === 0x0A && b[i] === 0x0D),
        `${file}: byte 0x${i.toString(16)} differs`);
    }
    assert.deepEqual(cells(b).out, cells(a).out, `${file}: patterns`);
  }
});

test('a converted demo takes an edited note: only that cell differs, and undo and ⬇ json work as for any song', async () => {
  const t = trackerPage({ search: '?muted=1' });
  for (const file of ['lantern_walk.it', 'night_bus.it', 'armada_at_daybreak.it']) {
    const original = demo(file);
    await openModule(t, `../demos/${file}`, original);
    await convert(t);
    const doc = t.tracker.doc;
    assert.ok(doc, file);
    const pattern = doc.json.order[0];
    const before = doc.json.patterns[pattern].channels[0][0];
    const key = before?.note === 'C-5' ? 'q' : 'z'; // a note that differs from the one there
    await t.key(key);
    assert.equal(doc.dirty, true);
    assert.equal(doc.json.patterns[pattern].channels[0][0].note, key === 'q' ? 'C-6' : 'C-5');
    const { bytes: edited } = await downloadIt(t);
    const a = cells(original), b = cells(edited);
    assert.deepEqual(differingCells(a.out, b.out), [`${pattern}:0:0`], file);
    assert.deepEqual(b.it.orders, a.it.orders, `${file}: orders`);
    assert.deepEqual(samplePcm(b.it), samplePcm(a.it), `${file}: samples`);

    await t.key('z', 'KeyZ', { ctrlKey: true }); // undo
    const copy = (v) => (v === undefined ? undefined : plain(v));
    assert.deepEqual(copy(doc.json.patterns[pattern].channels[0][0]), copy(before));
    await t.key('z', 'KeyZ', { ctrlKey: true, shiftKey: true }); // redo
    t.$('dlJson').onclick();
    const saved = t.downloads.at(-1);
    assert.equal(saved.name, file.replace(/\.it$/, '.json'));
    const text = await saved.blob.text();
    assert.equal(text, songFileText(doc.json));
    assert.ok(Buffer.byteLength(text) <= MAX_SONG_JSON_BYTES, `${file}: the saved song reopens`);
    assert.equal(doc.dirty, false, 'saved');
  }
});

test('the largest demo converts within the page limit, and the estimate is close to the song', () => {
  const sizes = fs.readdirSync(DEMOS).filter((f) => f.endsWith('.it')).map((f) => [f, fs.statSync(path.join(DEMOS, f)).size]);
  const [largest] = sizes.sort((x, y) => y[1] - x[1])[0];
  const bytes = demo(largest);
  const plan = planItEdit(bytes, LIMITS);
  assert.equal(plan.ok, true, plan.reason);
  const r = handleConvertMessage({ id: 1, op: 'convert', bytes, options: LIMITS });
  assert.equal(r.ok, true, r.errors?.join());
  assert.equal(r.jsonBytes, Buffer.byteLength(songFileText(r.song)));
  assert.ok(r.jsonBytes < MAX_SONG_JSON_BYTES, `${largest}: ${r.jsonBytes} bytes`);
  assert.ok(Math.abs(plan.estimate - r.jsonBytes) < 0.1 * r.jsonBytes, `estimate ${plan.estimate}, song ${r.jsonBytes}`);
});

// --- modules another tracker wrote ------------------------------------------------------------

test('a module another tracker wrote converts with its report shown, and plays back the same decoded', async () => {
  const t = trackerPage({ search: '?muted=1' });
  const it = buildIt({ gv: 100, sep: 64, samples: [rampSample()], patterns: [twoNotes] });
  await openModule(t, 'old.it', it);
  assert.match(t.$('meta').textContent, /✎ edit to convert it/);
  t.$('edit').onclick();
  assert.match(t.$('convertText').textContent, /old\.it plays as it is\. Convert it to a song you can edit\?/);
  assert.match(t.$('convertText').textContent, /Playback stops and mute and solo reset/);
  assert.equal(t.document.activeElement, t.$('convertGo'), 'focus moves to the offer');
  t.$('convertGo').onclick();
  assert.match(t.$('convertText').textContent, /converting old\.it/);
  await until(() => t.tracker.doc, 'the song');

  // The report: above the editor, focused, every item listed.
  const report = t.$('report');
  assert.equal(report.hidden, false);
  assert.equal(t.document.activeElement, report, 'the report has focus before editing begins');
  const items = [...t.$('reportList').children].map((li) => li.textContent);
  const expected = [...itToSong(it).warnings].map(([m, n]) => `${n > 1 ? `${n} x ` : ''}${m}`);
  assert.deepEqual(items, expected);
  assert.ok(items.some((s) => /global volume 100 dropped/.test(s)) && items.some((s) => /pan separation 64/.test(s)), items.join('\n'));
  assert.match(t.$('reportHead').textContent, new RegExp(`old\\.it is now an editable song\\. ${items.length} things`));
  assert.match(t.$('reportHead').textContent, /saves without them/);
  assert.equal(t.$('convert').hidden, true);
  assert.equal(t.state().editMode, true);

  // Escape dismisses it, and focus goes to the pattern view.
  report.dispatch('keydown', { key: 'Escape' });
  assert.equal(report.hidden, true);
  assert.equal(t.document.activeElement, t.$('pat'));

  // Decoded equality: the same cells, orders and 16-bit sample data (the 8-bit unsigned data widened).
  const { bytes: back } = await downloadIt(t);
  assert.deepEqual(cells(back).out, cells(it).out);
  assert.deepEqual(parseIt(back).orders, parseIt(it).orders);
  assert.deepEqual(samplePcm(parseIt(back)), samplePcm(parseIt(it)));
});

test('the report notice has a dismiss button, a label, and a bounded list', async () => {
  const source = fs.readFileSync(path.join(ROOT, 'player/tracker.js'), 'utf8');
  assert.match(source, /data-ct="report" role="region" aria-label="[^"]+" tabindex="-1"/);
  assert.match(source, /data-ct="reportClose"\s+aria-label="dismiss the conversion report"/);
  assert.match(source, /data-ct="convert" role="region" aria-label="[^"]+"/);
  const t = trackerPage({ search: '?muted=1' });
  await openModule(t, 'clean.it', demo('lantern_walk.it'));
  await convert(t);
  assert.match(t.$('reportHead').textContent, /everything in the module carried over/);
  assert.equal(t.$('reportList').hidden, true);
  t.$('reportClose').onclick();
  assert.equal(t.$('report').hidden, true);
  assert.equal(t.document.activeElement, t.$('pat'));
  const many = Array.from({ length: MAX_REPORT_ITEMS + 5 }, (_, i) => `item ${i}`);
  assert.deepEqual(reportLines(many).slice(-2), [`item ${MAX_REPORT_ITEMS - 1}`, '… and 5 more']);
});

// --- the size rule ----------------------------------------------------------------------------

test('a module whose song could not be saved and reopened is not converted, with the numbers', async () => {
  // 2.2 million 8-bit frames: a 2.2 MB module whose song is at least 16.8 MiB.
  const frames = 2_200_000;
  const big = buildIt({ samples: [{ name: 'long', flags: 0x01, length: frames, data: new Uint8Array(frames) }], patterns: [twoNotes] });
  const t = trackerPage({ search: '?muted=1' });
  await openModule(t, 'big.it', big);
  t.$('edit').onclick();
  const text = t.$('convertText').textContent;
  assert.match(text, /^big\.it not converted: as a song it would be at least 16\.78 MiB of JSON \(2200000 sample values at no fewer than 8 bytes each\)/);
  assert.match(text, /over the 16 MiB a song file can have here, so it could not be saved and opened again/);
  assert.equal(t.$('convertGo').hidden, true);
  assert.equal(t.$('convertCancel').textContent, 'close');
  assert.equal(t.document.activeElement, t.$('convertCancel'));
  assert.equal(t.conversions.length, 0, 'nothing was converted');
  t.$('convertCancel').onclick();
  assert.equal(t.$('convert').hidden, true);
  assert.equal(t.tracker.doc, null);

  // The page's limit is the one it reopens songs with (a smaller one here).
  const small = trackerPage({ search: '?muted=1', jsonLimit: 64 * 1024 });
  await openModule(small, 'mid.it', buildIt({ samples: [{ ...rampSample(10_000) }], patterns: [twoNotes] }));
  small.$('edit').onclick();
  assert.match(small.$('convertText').textContent, /at least 0\.08 MiB of JSON \(10000 sample values.*over the 0\.06 MiB/);

  // The compiler's budget is checked too.
  const plan = planItEdit(big, { jsonLimit: 1e9, sampleBudget: 1_000_000 });
  assert.match(plan.reason, /4400000 bytes of sample data as 16-bit PCM are over the 1000000 bytes the page's compiler builds/);
});

// Silent 8-bit samples: every value is a "0", the fewest bytes one can take.
const silentModule = (frames) => buildIt({ samples: [{ name: 'quiet', flags: 0x01, length: frames, data: new Uint8Array(frames) }], patterns: [twoNotes] });

test('a module whose estimate is over the limit but whose song fits converts, the estimate shown as one', async () => {
  // 1.3 million values: estimated at about 17.4 MiB, the song is under 10 MiB.
  const quiet = silentModule(1_300_000);
  const plan = planItEdit(quiet, LIMITS);
  assert.ok(plan.ok && plan.estimate > MAX_SONG_JSON_BYTES && plan.minimum <= MAX_SONG_JSON_BYTES, JSON.stringify(plan));
  const t = trackerPage({ search: '?muted=1' });
  await openModule(t, 'quiet.it', quiet);
  t.$('edit').onclick();
  const text = t.$('convertText').textContent;
  assert.match(text, /an estimated 17\.4 MiB/);
  assert.match(text, /The estimate is over the 16 MiB a song file can have here: the conversion measures the song/);
  assert.equal(t.$('convertGo').hidden, false);
  t.$('convertGo').onclick();
  await until(() => t.tracker.doc, 'the song');
  assert.ok(Buffer.byteLength(songFileText(t.tracker.doc.json)) < MAX_SONG_JSON_BYTES);
});

test('both sides of the size boundary: refused up front, offered, refused by the measurement, converted', async () => {
  const frames = 20_000, quiet = silentModule(frames);
  const minimum = frames * 8;
  const exact = handleConvertMessage({ id: 1, op: 'convert', bytes: quiet, options: { jsonLimit: 1e9, sampleBudget: 1e9 } }).jsonBytes;
  assert.ok(exact - 1 > minimum, `${exact} > ${minimum}`);
  const open = async (jsonLimit) => {
    const t = trackerPage({ search: '?muted=1', jsonLimit });
    await openModule(t, 'edge.it', quiet);
    await t.play(); // the module plays, with channel 1 muted
    t.mousedown(t.$('pat'), { clientX: 379, clientY: 10 });
    assert.deepEqual(plain(t.state().mutes), [true, false]);
    t.$('edit').onclick();
    return t;
  };
  // The least the song can be, one byte over the limit: refused from the headers.
  let t = await open(minimum - 1);
  assert.equal(t.$('convertGo').hidden, true);
  assert.match(t.$('convertText').textContent, /not converted: as a song it would be at least/);
  assert.equal(t.conversions.length, 0);
  // Exactly at the limit: offered.
  t = await open(minimum);
  assert.equal(t.$('convertGo').hidden, false);
  // Offered, but the song is one byte over: the worker refuses with the numbers, and the module
  // stays open, playing, with its mutes.
  t = await open(exact - 1);
  const engine = t.engines[0], calls = engine.calls.length;
  t.$('convertGo').onclick();
  await until(() => !t.state().converting, 'the reply');
  assert.match(t.$('convertText').textContent, new RegExp(`^edge\\.it not converted: the song came to [\\d.]+ MiB of JSON \\(${exact} bytes\\), over the`));
  assert.equal(t.tracker.doc, null);
  assert.equal(t.state().playing, true);
  assert.deepEqual(engine.calls.slice(calls).filter((c) => c === 'stop' || c === 'pause'), []);
  assert.deepEqual(plain(t.state().mutes), [true, false]);
  // At exactly its size: converted.
  t = await open(exact);
  t.$('convertGo').onclick();
  await until(() => t.tracker.doc, 'the song');
  assert.equal(Buffer.byteLength(songFileText(t.tracker.doc.json)), exact);
});

test('Cancel stops a conversion at every stage before the song opens, and does nothing after', async () => {
  const setup = async () => {
    const t = trackerPage({ search: '?muted=1' });
    await openModule(t, 'c.it', demo('lantern_walk.it'));
    await t.play();
    t.mousedown(t.$('pat'), { clientX: 379, clientY: 10 });
    const before = { grid: t.state().grid, mutes: t.state().mutes, calls: t.engines[0].calls.length };
    t.$('edit').onclick();
    return { t, before };
  };
  const unchanged = (t, before, what) => {
    assert.equal(t.tracker.doc, null, `${what}: no song opened`);
    assert.equal(t.state().editMode, false, what);
    assert.equal(t.state().converting, false, what);
    assert.equal(t.state().playing, true, `${what}: the module still plays`);
    assert.deepEqual(t.engines[0].calls.slice(before.calls).filter((c) => c === 'stop' || c === 'pause'), [], what);
    assert.equal(t.state().grid, before.grid, `${what}: the module's pattern view`);
    assert.deepEqual(t.state().mutes, before.mutes, `${what}: mutes`);
    assert.equal(t.$('convert').hidden, true, what);
    assert.equal(t.$('report').hidden, true, what);
    assert.match(t.$('meta').textContent, /conversion of c\.it cancelled/, what);
  };

  // Before the worker replies.
  let { t, before } = await setup();
  t.holdConversions(true);
  t.$('convertGo').onclick();
  t.$('convertCancel').onclick();
  assert.equal(t.conversions[0].cancelled, true);
  t.conversions[0].release();
  await t.settled();
  unchanged(t, before, 'before the reply');

  // After the reply, while the song compiles in the preview worker.
  ({ t, before } = await setup());
  t.holdCompiles(true);
  t.$('convertGo').onclick();
  await until(() => t.compileRequests.length === 1, 'the compile');
  assert.equal(t.state().converting, true, 'still cancellable');
  assert.equal(t.$('convert').hidden, false);
  assert.equal(t.$('convertCancel').hidden, undefined, 'Cancel is still offered');
  t.$('convertCancel').onclick();
  t.compileRequests[0].release();
  await t.settled();
  unchanged(t, before, 'during the compile');

  // After the song opened: the panel and its Cancel are gone, and Cancel would change nothing.
  ({ t } = await setup());
  t.$('convertGo').onclick();
  await until(() => t.tracker.doc, 'the song');
  assert.equal(t.$('convert').hidden, true);
  assert.equal(t.state().converting, false);
  const doc = t.tracker.doc;
  t.$('convertCancel').onclick();
  await t.settled();
  assert.equal(t.tracker.doc, doc);
  assert.equal(t.state().editMode, true);
});

test('the worker measures the song it made and refuses one the estimate let through', () => {
  // Random 16-bit data takes a little over 14 bytes a value: a limit between estimate and song.
  const frames = 100_000, data = new Uint8Array(frames * 2);
  let x = 12345;
  for (let i = 0; i < data.length; i++) { x = (x * 1103515245 + 12345) >>> 0; data[i] = x >>> 24; }
  const it = buildIt({ samples: [{ name: 'noise', flags: 0x03, length: frames, data }], patterns: [twoNotes] });
  const plan = planItEdit(it, LIMITS);
  const r = handleConvertMessage({ id: 1, op: 'convert', bytes: it, options: LIMITS });
  assert.ok(r.ok && r.jsonBytes > plan.estimate, `estimate ${plan.estimate}, song ${r.jsonBytes}`);
  const jsonLimit = Math.floor((plan.estimate + r.jsonBytes) / 2);
  assert.equal(planItEdit(it, { ...LIMITS, jsonLimit }).ok, true);
  const refused = handleConvertMessage({ id: 2, op: 'convert', bytes: it, options: { ...LIMITS, jsonLimit } });
  assert.equal(refused.ok, false);
  assert.match(refused.errors[0], new RegExp(`^not converted: the song came to [\\d.]+ MiB of JSON \\(${r.jsonBytes} bytes\\), over the`));
  assert.equal(VALUE_BYTES_ESTIMATE, 14);
});

// --- hostile and truncated modules --------------------------------------------------------------

test('truncated and hostile modules end in a readable message, never an exception or a long wait', async () => {
  const good = buildIt({ samples: [rampSample()], patterns: [twoNotes] });
  const huge = (flags, data) => buildIt({ samples: [{ name: 'huge', flags, length: 0xFFFFFFFF, data }], patterns: [{ rows: 1, data: Uint8Array.of(0) }] });
  // Twenty samples sharing one 1 MiB block: each fits the file, together past the frame budget.
  const shared = Buffer.from(buildIt({ patterns: [{ rows: 1, data: Uint8Array.of(0) }],
    samples: Array.from({ length: 20 }, () => ({ name: 'shared', flags: 0x09, length: (1 << 23) - (1 << 16), data: new Uint8Array(0) }))
      .concat([{ name: 'data', flags: 0, length: 0, data: new Uint8Array(1 << 20) }]) }));
  const smpTable = 0xC0 + 2, dataAt = shared.readUInt32LE(shared.readUInt32LE(smpTable + 4 * 20) + 0x48);
  for (let i = 0; i < 20; i++) shared.writeUInt32LE(dataAt, shared.readUInt32LE(smpTable + 4 * i) + 0x48);
  // A hundred patterns pointing at one block of 60,000 one-byte cells.
  const cellsBomb = Buffer.from(buildIt({ patterns: [{ rows: 1024, data: new Uint8Array(60000).fill(1) }, ...Array(99).fill(null)] }));
  const patTable = 0xC0 + 2;
  for (let i = 1; i < 100; i++) cellsBomb.writeUInt32LE(cellsBomb.readUInt32LE(patTable), patTable + 4 * i);
  // Pattern data that only the full decode reads: a channel marker naming no channel.
  const badCells = buildIt({ samples: [rampSample()], patterns: [{ rows: 1, data: Uint8Array.of(0x80, 0x01, 60, 0) }] });
  // Compressed sample data with an invalid bit width.
  const badCompressed = buildIt({ samples: [{ name: 'bad', flags: 0x09, length: 16, data: Uint8Array.of(4, 0, 0xFF, 0xFF, 0xFF, 0xFF) }], patterns: [twoNotes] });

  const cases = [
    ['header cut short', good.subarray(0, 100), /^short\.it cannot be converted: truncated IT file: header/, 'offer'],
    ['data cut short', good.subarray(0, good.length - 10), /cannot be converted: sample 1: data runs past the end of the file/, 'offer'],
    ['compressed length past the file', huge(0x09, Uint8Array.of(4, 0, 0, 0, 0, 0)), /compressed frames cannot fit/, 'offer'],
    ['uncompressed length past the file', huge(0x01, new Uint8Array(16)), /runs past the end/, 'offer'],
    ['shared sample data', new Uint8Array(shared), /samples declare \d+ frames; at most \d+ are decoded/, 'offer'],
    ['shared pattern data', new Uint8Array(cellsBomb), /cells; at most \d+ are decoded/, 'offer'],
    ['not an IT module at all', new TextEncoder().encode('MThd' + '\0'.repeat(300)), /not an Impulse Tracker module/, 'offer'],
    ['a bad channel marker', badCells, /^short\.it cannot be converted: pattern 0 row 0: channel marker 0x80 names no channel/, 'worker'],
    ['bad compressed data', badCompressed, /^short\.it cannot be converted: sample 1: (invalid compressed bit width|compressed block ends early)/, 'worker'],
  ];
  for (const [what, bytes, re, where] of cases) {
    const t = trackerPage({ search: '?muted=1' });
    await openModule(t, 'short.it', bytes);
    const started = performance.now();
    t.$('edit').onclick();
    if (where === 'worker') {
      assert.equal(t.$('convertGo').hidden, false, `${what}: the headers pass`);
      t.$('convertGo').onclick();
      await until(() => !t.state().converting && t.$('convertGo').hidden, `${what}: the reply`);
      assert.match(t.$('meta').textContent, re, what);
    } else assert.equal(t.conversions.length, 0, `${what}: refused from the headers`);
    assert.ok(performance.now() - started < 1000, `${what}: answered at once`);
    assert.match(t.$('convertText').textContent, re, what);
    assert.equal(t.$('convertCancel').textContent, 'close');
    assert.equal(t.tracker.doc, null, `${what}: the module stays open`);
    assert.doesNotMatch(t.$('meta').textContent, /^error/, what);
  }
  assert.ok(20 * ((1 << 23) - (1 << 16)) > MAX_SAMPLE_FRAMES);
});

test('the worker decodes no more sample frames than a song within the limit could hold', () => {
  const frames = 3000;
  const it = buildIt({ samples: [rampSample(frames)], patterns: [twoNotes] });
  const plan = planItEdit(it, { jsonLimit: 8 * 2999, sampleBudget: 1e9 });
  assert.equal(plan.maxFrames, 2999);
  assert.throws(() => itToSong(it, { maxSampleFrames: plan.maxFrames }), /samples declare 3000 frames; at most 2999 are decoded/);
  assert.equal(itToSong(it, { maxSampleFrames: MAX_SAMPLE_FRAMES * 4 }).song.samples[0].channels[0].length, frames, 'a caller can only lower the limit');
});

// --- other formats -----------------------------------------------------------------------------

test('MOD, XM, S3M and SID modules play only, and Edit says so by name', async () => {
  const mod = new Uint8Array(2048); mod.set(new TextEncoder().encode('M.K.'), 1080);
  const xm = new Uint8Array(400); xm.set(new TextEncoder().encode('Extended Module: tune'), 0);
  const s3m = new Uint8Array(400); s3m.set(new TextEncoder().encode('SCRM'), 0x2C);
  const sid = new Uint8Array(400); sid.set(new TextEncoder().encode('PSID'), 0);
  for (const [file, bytes, label] of [['a.mod', mod, /ProTracker \(\.mod\)/], ['b.xm', xm, /FastTracker II \(\.xm\)/],
    ['c.s3m', s3m, /Scream Tracker 3 \(\.s3m\)/], ['d.sid', sid, /C64 SID \(\.sid\)/], ['e.bin', new Uint8Array(400), /a format the converter does not read/]]) {
    const t = trackerPage({ search: '?muted=1' });
    await openModule(t, file, bytes);
    assert.doesNotMatch(t.$('meta').textContent, /convert/, `${file}: no offer when it loads`);
    t.$('edit').onclick();
    const text = t.$('meta').textContent;
    assert.match(text, label, file);
    assert.match(text, /plays here but does not open for editing: only Impulse Tracker \(\.it\) modules convert to an editable song/, file);
    assert.doesNotMatch(text, /tools\/|2json|converter for/, `${file}: names no converter that does not exist`);
    assert.equal(t.$('convert').hidden, true);
    assert.equal(t.state().editMode, false);
    assert.equal(t.conversions.length, 0);
  }
  assert.equal(moduleKind(new Uint8Array(10), 'x.it').kind, 'it', 'a .it name tries, and the converter says why not');
});

// --- loads and conversions that overlap ----------------------------------------------------------

test('a load that arrives while a conversion is pending wins, and the conversion is stopped', async () => {
  const t = trackerPage({ search: '?muted=1' });
  t.holdConversions(true);
  await openModule(t, 'a.it', demo('lantern_walk.it'));
  t.$('edit').onclick();
  t.$('convertGo').onclick();
  assert.equal(t.state().converting, true);
  t.$('edit').onclick(); // pressed again: it is converting, the offer stays as it is
  assert.equal(t.conversions.length, 1);
  assert.equal(t.document.activeElement, t.$('convertCancel'));

  // A song load supersedes it: the worker is stopped, its late reply changes nothing.
  t.serve('b.json', pageSong('B'));
  await t.load('b.json');
  assert.equal(t.conversions[0].cancelled, true);
  assert.equal(t.state().converting, false);
  assert.equal(t.$('convert').hidden, true);
  assert.equal(t.tracker.doc.json.title, 'B');
  t.conversions[0].release();
  await t.settled();
  assert.equal(t.tracker.doc.json.title, 'B');
  assert.equal(t.$('report').hidden, true);

  // A module load supersedes it too.
  await openModule(t, 'c.it', demo('lantern_walk.it'));
  t.$('edit').onclick();
  t.$('convertGo').onclick();
  await openModule(t, 'd.it', demo('night_bus.it'));
  assert.equal(t.conversions[1].cancelled, true);
  assert.match(t.$('meta').textContent, /^d\.it loaded/);

  // Cancel stops a conversion and leaves the module open.
  await openModule(t, 'e.it', demo('lantern_walk.it'));
  t.$('edit').onclick();
  t.$('convertGo').onclick();
  t.$('convertCancel').onclick();
  await t.settled();
  assert.equal(t.conversions.at(-1).cancelled, true);
  assert.equal(t.tracker.doc, null);
  assert.match(t.$('meta').textContent, /conversion of e\.it cancelled/);
});

test('a conversion started while a song load is in flight supersedes that load', async () => {
  const slow = deferred();
  const t = trackerPage({ search: '?muted=1', routes: { 'slow.json': { pending: slow } } });
  await openModule(t, 'n.it', demo('night_bus.it'));
  t.$('url').value = 'slow.json';
  t.$('loadUrl').onclick(); // still downloading
  await t.settled();
  t.$('edit').onclick();
  t.$('convertGo').onclick();
  await until(() => t.tracker.doc, 'the converted song');
  const title = parseIt(demo('night_bus.it')).header.title;
  assert.equal(t.tracker.doc.json.title, title);
  slow.resolve(pageSong('slow'));
  await t.settled();
  assert.equal(t.tracker.doc.json.title, title, 'the older load arrived late and was dropped');
  assert.equal(t.state().editMode, true);
});

test('an edited song is not replaced by a conversion of a module loaded after it without asking', async () => {
  // Loading a module over an edited song asks first (the page's confirmDiscard), as before; once
  // the module is open there is no song left for its conversion to replace.
  const t = trackerPage({ search: '?muted=1', confirmAnswer: false });
  t.serve('a.json', pageSong('A'));
  await t.load('a.json');
  t.$('edit').onclick();
  await t.key('z');
  assert.equal(t.tracker.doc.dirty, true);
  t.serve('m.it', arrayBuffer(demo('lantern_walk.it')));
  t.$('url').value = 'm.it';
  t.$('loadUrl').onclick();
  await t.settled();
  assert.deepEqual(t.confirms, ['Discard unsaved edits?']);
  assert.equal(t.tracker.doc.json.title, 'A', 'declined: the edited song stays');
});

// --- keyboard ------------------------------------------------------------------------------------

test('the offer is keyboard operable: Space on a keyboard-focused button is the button\'s own', async () => {
  const t = trackerPage({ search: '?muted=1' });
  await openModule(t, 'k.it', demo('lantern_walk.it'));
  t.$('edit').onclick();
  const go = t.$('convertGo');
  assert.equal(t.document.activeElement, go);
  go.focusVisible = true;
  await t.key(' ', 'Space', { target: go });
  assert.equal(t.state().started, false, 'Space did not start playback');
  go.onclick(); // what the browser does for Space or Enter on a focused button
  await until(() => t.tracker.doc, 'the song');
  // Tab from the pattern view still leaves the grid past the last track.
  t.$('reportClose').onclick();
  const pat = t.$('pat');
  const nCh = t.state().grid.channels.length;
  for (let i = 0; i < nCh - 1; i++) await t.key('Tab', 'Tab', { target: pat });
  assert.equal(t.state().cursor.ch, nCh - 1);
  let prevented = false;
  await t.key('Tab', 'Tab', { target: pat, preventDefault() { prevented = true; } });
  assert.equal(prevented, false, 'Tab past the last track is the browser\'s');
});

// --- the worker client and the worker ------------------------------------------------------------

class FakeWorker {
  static made = [];
  constructor(url, options) { this.url = String(url); this.options = options; this.terminated = false; this.posted = []; FakeWorker.made.push(this); }
  postMessage(msg, transfer) {
    this.posted.push({ msg, transfer });
    if (this.mode === 'silent') return;
    setImmediate(() => {
      if (this.terminated) return;
      if (this.mode === 'crash') this.onerror?.({ message: 'out of memory', preventDefault() {} });
      else this.onmessage?.({ data: structuredClone(handleConvertMessage(msg)) });
    });
  }
  terminate() { this.terminated = true; }
}

test('the converter client gives each conversion its own worker and always answers', async () => {
  const bytes = demo('lantern_walk.it');
  const make = (mode) => (url, options) => { const w = new FakeWorker(url, options); w.mode = mode; return w; };
  const c = createModuleConverter({ createWorker: make('ok'), timeoutMs: 200 });
  const job = c.convert(bytes.buffer.slice(0), LIMITS);
  const w = FakeWorker.made.at(-1);
  assert.match(w.url, /player\/convert-worker\.js$/);
  assert.deepEqual(w.options, { type: 'module' });
  assert.equal(w.posted[0].transfer[0], w.posted[0].msg.bytes.buffer, 'a copy of the bytes is transferred');
  const r = await job.promise;
  assert.equal(r.ok, true);
  assert.equal(r.song.title, parseIt(bytes).header.title);
  assert.equal(w.terminated, true, 'the worker is stopped after its reply');

  assert.match((await createModuleConverter({ createWorker: make('silent'), timeoutMs: 30 }).convert(bytes, LIMITS).promise).errors[0],
    /took longer than 0\.03 s and was stopped/);
  assert.equal(FakeWorker.made.at(-1).terminated, true);
  assert.match((await createModuleConverter({ createWorker: make('crash') }).convert(bytes, LIMITS).promise).errors[0],
    /the converter failed: out of memory/);
  assert.match((await createModuleConverter({ createWorker: () => { throw new Error('no workers'); } }).convert(bytes, LIMITS).promise).errors[0],
    /could not start: no workers/);
  const held = createModuleConverter({ createWorker: make('silent'), timeoutMs: 10_000 });
  const a = held.convert(bytes, LIMITS), b = held.convert(bytes, LIMITS);
  a.cancel();
  assert.deepEqual(await a.promise, { id: 1, ok: false, errors: ['conversion cancelled'], cancelled: true });
  held.dispose();
  assert.equal((await b.promise).cancelled, true);
  assert.ok(FakeWorker.made.slice(-2).every((x) => x.terminated));
  assert.equal(handleConvertMessage({ id: 3, op: 'bogus' }).errors[0], 'unknown converter op: bogus');
});

test('the worker file answers the protocol', async () => {
  const replies = [];
  globalThis.self = { postMessage: (m) => replies.push(m) };
  try {
    await import('../player/convert-worker.js');
    globalThis.self.onmessage({ data: { id: 7, op: 'convert', bytes: demo('lantern_walk.it'), options: LIMITS } });
    globalThis.self.onmessage({ data: { id: 8, op: 'convert', bytes: new Uint8Array(10), options: LIMITS } });
  } finally { delete globalThis.self; }
  assert.equal(replies[0].id, 7);
  assert.equal(replies[0].ok, true);
  assert.equal(songText(replies[0].song).length > 0, true);
  assert.deepEqual([replies[1].id, replies[1].ok], [8, false]);
  assert.match(replies[1].errors[0], /^cannot be converted: truncated IT file/);
});

// --- browser-safety ------------------------------------------------------------------------------

test('the converter core and the page modules that run it import nothing Node-only', () => {
  const builtins = [...new Set(builtinModules.map((m) => m.replace(/^node:/, '')))];
  const NODE_ONLY = new RegExp(`^(?:node:|(?:${builtins.map((m) => m.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&')).join('|')})(?:/|$))`);
  const IMPORT = /\b(?:(?:import|export)\s+(?:[\w*{}\s,$]+?\s+from\s+)?|import\s*\(\s*)['"]([^'"]+)['"]/g;
  const seen = new Set(), problems = [];
  const visit = (rel) => {
    if (seen.has(rel) || /^(?:player\/)?vendor\//.test(rel)) return;
    seen.add(rel);
    const source = fs.readFileSync(path.join(ROOT, rel), 'utf8');
    if (/\bBuffer\./.test(source) || /\bBuffer\b/.test(source.replace(/\/\/.*$|\/\*[\s\S]*?\*\//gm, ''))) problems.push(`${rel}: uses Buffer`);
    if (/\bprocess\./.test(source)) problems.push(`${rel}: uses process`);
    for (const [, spec] of source.matchAll(IMPORT)) {
      if (NODE_ONLY.test(spec)) { problems.push(`${rel}: imports ${spec}`); continue; }
      if (!spec.startsWith('.')) continue;
      const target = path.posix.normalize(path.posix.join(path.posix.dirname(rel), spec));
      assert.ok(fs.existsSync(path.join(ROOT, target)), `${rel}: ${spec} does not exist`);
      visit(target);
    }
  };
  for (const rel of ['tools/it2json-core.js', 'player/module-edit.js', 'player/convert-worker.js']) visit(rel);
  assert.ok(seen.has('tools/validate-song.js'));
  assert.ok(!seen.has('tools/it2json.js') && !seen.has('tools/cli.js'), 'the CLI stays out');
  assert.deepEqual(problems, []);
});
