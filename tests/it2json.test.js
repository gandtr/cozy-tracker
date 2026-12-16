// tools/it2json.js: IT modules back to song JSON. Songs and demos make the round trip
// json -> it -> json -> it; a hand-built fixture covers what itwriter never writes
// (mask memory, 8-bit, unsigned, compressed and stereo samples, +++/---, instruments).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { spawnSync } from 'child_process';
import { fileURLToPath } from 'url';
import itwriter from '../vendor/itwriter/index.js';
import { resolveSample } from '../tools/resolve-sample.js';
import { validateSong } from '../tools/validate-song.js';
import { AUDITION_MODULES, auditionModule } from '../tools/sound-library.js';
import { itToSong, parseIt, itDecompress, unpackPattern, songText, pcmFloat, pcmFloat32, writerInt16, MAX_SAMPLE_FRAMES } from '../tools/it2json.js';
import { renderModule } from '../tools/render-core.js';
import libopenmptFactory from '../player/vendor/chiptune3/libopenmpt.worklet.js';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const build = (song) => new Uint8Array(itwriter({ ...song, samples: song.samples.map(resolveSample) }));
const reimport = (bytes, opts) => build(JSON.parse(songText(itToSong(bytes, opts).song)));

// libopenmpt's view of a module: orders and every pattern cell's six commands.
const lib = await libopenmptFactory();
function decode(bytes) {
  const p = lib._malloc(bytes.length);
  lib.HEAPU8.set(bytes, p);
  const mod = lib._openmpt_module_create_from_memory(p, bytes.length, 0, 0, 0);
  lib._free(p);
  assert.ok(mod, 'libopenmpt loads the module');
  const nCh = lib._openmpt_module_get_num_channels(mod);
  const out = { channels: nCh, samples: lib._openmpt_module_get_num_samples(mod), order: [], patterns: [],
    duration: lib._openmpt_module_get_duration_seconds(mod) };
  for (let i = 0; i < lib._openmpt_module_get_num_orders(mod); i++) out.order.push(lib._openmpt_module_get_order_pattern(mod, i));
  for (let q = 0; q < lib._openmpt_module_get_num_patterns(mod); q++) {
    const rows = lib._openmpt_module_get_pattern_num_rows(mod, q), cells = [];
    for (let r = 0; r < rows; r++) for (let c = 0; c < nCh; c++) for (let k = 0; k < 6; k++)
      cells.push(lib._openmpt_module_get_pattern_row_channel_command(mod, q, r, c, k));
    out.patterns.push(`${rows}:${cells.join(',')}`);
  }
  lib._openmpt_module_destroy(mod);
  return out;
}
// The 16-bit sample data as the parser reads it: PCM, which libopenmpt's API does not expose.
const samplePcm = (bytes) => parseIt(bytes).samples.map((s) => s.channels.map((c) => [...c]));
async function sameRender(a, b, seconds, what, { whole = false } = {}) {
  const [ra, rb] = [await renderModule(a, { maxFrames: 48000 * seconds }), await renderModule(b, { maxFrames: 48000 * seconds })];
  assert.equal(ra.frames, rb.frames, `${what}: rendered length`);
  if (whole) assert.ok(!ra.truncated && !rb.truncated, `${what}: rendered to the end within ${seconds} s`);
  for (let i = 0; i < ra.frames; i++) {
    if (ra.left[i] !== rb.left[i] || ra.right[i] !== rb.right[i]) assert.fail(`${what}: render differs at frame ${i}`);
  }
  return ra;
}

test('every song that builds to IT comes back byte-identical (json -> it -> json -> it)', () => {
  // The songs in songs/ and the sound library's audition modules (every preset, one pattern each).
  const songs = fs.readdirSync(path.join(ROOT, 'songs')).filter((f) => f.endsWith('.json')).sort()
    .map((file) => [file, JSON.parse(fs.readFileSync(path.join(ROOT, 'songs', file), 'utf8'))]);
  for (const m of AUDITION_MODULES) songs.push([m.song, auditionModule(m.song)]);
  assert.ok(songs.length >= 5, `only ${songs.length} songs`);
  for (const [file, song] of songs) {
    assert.deepEqual(validateSong(song), [], file);
    const a = build(song);
    const b = reimport(a);
    if (Buffer.compare(Buffer.from(a), Buffer.from(b)) !== 0) {
      let i = 0;
      while (a[i] === b[i]) i++;
      assert.fail(`${file}: rebuilt module differs from byte 0x${i.toString(16)}`);
    }
  }
});

// Modules from an older itwriter set header bit 1 (edit history) without the block and kept
// LF line breaks in the message; the current writer clears the bit and writes CR. Those
// two details are the only bytes allowed to change, and libopenmpt must decode both alike.
test('the prebuilt demos import and decode the same as the originals', async () => {
  const dir = path.join(ROOT, 'demos');
  for (const file of fs.readdirSync(dir).filter((f) => f.endsWith('.it')).sort()) {
    const a = new Uint8Array(fs.readFileSync(path.join(dir, file)));
    const mFile = path.join(dir, file.replace(/\.it$/, '.cozy.json'));
    const manifest = fs.existsSync(mFile) ? JSON.parse(fs.readFileSync(mFile, 'utf8')) : undefined;
    const { song, warnings } = itToSong(a, { manifest });
    assert.deepEqual(validateSong(song), [], file);
    if (manifest) assert.deepEqual(song.adaptive, manifest, `${file}: adaptive manifest`);
    const b = build(JSON.parse(songText(song)));
    if (Buffer.compare(Buffer.from(a), Buffer.from(b)) === 0) { assert.equal(warnings.size, 0, `${file}: ${[...warnings.keys()]}`); continue; }
    assert.equal(a.length, b.length, `${file}: length`);
    const it = parseIt(a);
    const msg = [it.header.msgOffset, it.header.msgOffset + it.header.msgLength];
    for (let i = 0; i < a.length; i++) {
      if (a[i] === b[i]) continue;
      const allowed = (i === 0x2E && a[i] === (b[i] | 0x02)) || (i >= msg[0] && i < msg[1] && a[i] === 0x0A && b[i] === 0x0D);
      assert.ok(allowed, `${file}: byte 0x${i.toString(16)} differs (${a[i]} -> ${b[i]})`);
    }
    assert.deepEqual([...warnings.keys()], ['edit history flag (no history stored) cleared'], file);
    assert.deepEqual(decode(b), decode(a), `${file}: libopenmpt decode`);
    assert.deepEqual(samplePcm(b), samplePcm(a), `${file}: sample PCM`);
    await sameRender(a, b, 4, file);
  }
});

// --- a hand-built IT module ------------------------------------------------

/** Write an IT module from parts; patterns are given packed, samples as stored bytes. */
function buildIt({ title = 'fixture', flags = 0x49, special = 0, gv = 128, mv = 48, speed = 6, tempo = 125, sep = 128,
  pan = {}, vol = {}, orders, instruments = [], samples = [], patterns = [], cwt = 0x5131, message = '' }) {
  const head = 0xC0 + orders.length + 4 * (instruments.length + samples.length + patterns.length);
  let pos = head + message.length;
  const insAt = instruments.map(() => { const p = pos; pos += 0x22A; return p; });
  const smpAt = samples.map(() => { const p = pos; pos += 0x50; return p; });
  const patAt = patterns.map((p) => { if (!p) return 0; const at = pos; pos += 8 + p.data.length; return at; });
  const dataAt = samples.map((s) => { const p = pos; pos += s.data.length; return p; });
  const b = Buffer.alloc(pos);
  b.write('IMPM', 0); b.write(title, 4, 'latin1');
  b.writeUInt16LE(orders.length, 0x20); b.writeUInt16LE(instruments.length, 0x22);
  b.writeUInt16LE(samples.length, 0x24); b.writeUInt16LE(patterns.length, 0x26);
  b.writeUInt16LE(cwt, 0x28); b.writeUInt16LE(0x214, 0x2A); b.writeUInt16LE(flags, 0x2C);
  b.writeUInt16LE(special | (message ? 1 : 0), 0x2E);
  b.writeUInt8(gv, 0x30); b.writeUInt8(mv, 0x31); b.writeUInt8(speed, 0x32); b.writeUInt8(tempo, 0x33); b.writeUInt8(sep, 0x34);
  b.writeUInt16LE(message.length, 0x36); b.writeUInt32LE(message ? head : 0, 0x38);
  for (let c = 0; c < 64; c++) { b[0x40 + c] = pan[c] ?? 32; b[0x80 + c] = vol[c] ?? 64; }
  b.set(orders, 0xC0);
  let t = 0xC0 + orders.length;
  for (const p of [...insAt, ...smpAt, ...patAt]) { b.writeUInt32LE(p, t); t += 4; }
  b.write(message, head, 'latin1');
  instruments.forEach((ins, i) => {
    const o = insAt[i];
    b.write('IMPI', o); b.write(ins.name ?? '', o + 0x20, 'latin1');
    b[o + 0x11] = ins.nna ?? 0; b[o + 0x12] = ins.dct ?? 0; b[o + 0x13] = ins.dca ?? 0;
    b.writeUInt16LE(ins.fadeout ?? 0, o + 0x14); b.writeInt8(ins.pps ?? 0, o + 0x16); b[o + 0x17] = 60;
    b[o + 0x18] = ins.gbv ?? 128; b[o + 0x19] = ins.dfp ?? 0xA0; // default pan off
    b[o + 0x1A] = ins.rv ?? 0; b[o + 0x1B] = ins.rp ?? 0;
    b[o + 0x3A] = ins.ifc ?? 0; b[o + 0x3B] = ins.ifr ?? 0; b[o + 0x3C] = ins.mch ?? 0;
    for (let k = 0; k < 120; k++) { const [n, s] = ins.keyboard(k); b[o + 0x40 + 2 * k] = n; b[o + 0x41 + 2 * k] = s; }
    // envelopes: { flags, points: [[tick, value]], loop: [a, b], sus: [a, b], count? }
    for (const [key, at] of [['vol', 0x130], ['pan', 0x182], ['pitch', 0x1D4]]) {
      const e = ins.env?.[key];
      if (!e) continue;
      b[o + at] = e.flags; b[o + at + 1] = e.count ?? e.points.length;
      [b[o + at + 2], b[o + at + 3]] = e.loop ?? [0, 0]; [b[o + at + 4], b[o + at + 5]] = e.sus ?? [0, 0];
      e.points.forEach(([tick, value], n) => { b.writeInt8(value, o + at + 6 + 3 * n); b.writeUInt16LE(tick, o + at + 7 + 3 * n); });
    }
  });
  samples.forEach((s, i) => {
    const o = smpAt[i];
    b.write('IMPS', o); b.write(s.filename ?? '', o + 4, 'latin1');
    b[o + 0x11] = s.gvl ?? 64; b[o + 0x12] = s.flags; b[o + 0x13] = s.vol ?? 64;
    b.write(s.name ?? '', o + 0x14, 'latin1');
    b[o + 0x2E] = s.cvt ?? 1; b[o + 0x2F] = s.dfp ?? 32;
    b.writeUInt32LE(s.length, o + 0x30);
    b.writeUInt32LE(s.loop?.[0] ?? 0, o + 0x34); b.writeUInt32LE(s.loop?.[1] ?? 0, o + 0x38);
    b.writeUInt32LE(s.c5 ?? 8363, o + 0x3C);
    b.writeUInt32LE(s.sus?.[0] ?? 0, o + 0x40); b.writeUInt32LE(s.sus?.[1] ?? 0, o + 0x44);
    b.writeUInt32LE(s.data.length ? dataAt[i] : 0, o + 0x48);
    (s.vib ?? [0, 0, 0, 0]).forEach((v, k) => { b[o + 0x4C + k] = v; });
    b.set(s.data, dataAt[i]);
  });
  patterns.forEach((p, i) => {
    if (!p) return;
    b.writeUInt16LE(p.data.length, patAt[i]); b.writeUInt16LE(p.rows, patAt[i] + 2);
    b.set(p.data, patAt[i] + 8);
  });
  return new Uint8Array(b);
}

/**
 * An IT214/IT215 compressor, independent of the decoder: it changes the bit width
 * whenever a value does not fit (or a much narrower one would), so all three width-
 * change codes and the reserved-code rules are exercised.
 */
function itCompress(values, is16, doubleDelta) {
  const top = is16 ? 17 : 9, bits = is16 ? 16 : 8, blockFrames = is16 ? 0x4000 : 0x8000;
  const wrap = (x) => (is16 ? (x << 16) >> 16 : (x << 24) >> 24);
  const out = [];
  for (let start = 0; start < values.length; start += blockFrames) {
    const block = values.slice(start, start + blockFrames);
    const bytes = [];
    let acc = 0, nbits = 0;
    const put = (v, w) => {
      for (let i = 0; i < w; i++) {
        acc |= ((v >> i) & 1) << nbits;
        if (++nbits === 8) { bytes.push(acc); acc = 0; nbits = 0; }
      }
    };
    const reserved = (code, w) => {
      if (w < 7) return code === 1 << (w - 1);
      if (w < top) { const border = ((is16 ? 0xFFFF : 0xFF) >> (top - w)) - (is16 ? 8 : 4); return code > border && code <= border + (is16 ? 16 : 8); }
      return code >= 1 << (top - 1);
    };
    const codeFor = (d, w) => { // the code for delta d at width w, or null
      if (w >= top) return d & ((1 << bits) - 1);
      if (w < bits && (d < -(1 << (w - 1)) || d >= 1 << (w - 1))) return null;
      const code = d & ((1 << w) - 1);
      return reserved(code, w) ? null : code;
    };
    const setWidth = (from, to) => {
      const x = to < from ? to : to - 1;
      if (from < 7) { put(1 << (from - 1), from); put(x - 1, is16 ? 4 : 3); }
      else if (from < top) put(((is16 ? 0xFFFF : 0xFF) >> (top - from)) - (is16 ? 8 : 4) + x, from);
      else put((1 << (top - 1)) | (to - 1), top);
    };
    let w = top, d1 = 0, d2 = 0;
    for (const v of block) {
      // the value the decoder adds: the first or second difference
      const n1 = wrap(v - d2), delta = doubleDelta ? wrap(n1 - d1) : wrap(v - d1);
      let need = 1;
      while (codeFor(delta, need) === null) need++;
      if (codeFor(delta, w) === null || need < w - 2) { setWidth(w, need); w = need; }
      put(codeFor(delta, w), w);
      if (doubleDelta) { d1 = n1; d2 = v; } else d1 = v;
    }
    if (nbits) bytes.push(acc);
    out.push(bytes.length & 0xFF, bytes.length >> 8, ...bytes);
  }
  return Uint8Array.from(out);
}

// Test waveforms: smooth stretches (narrow codes) with jumps (wide codes).
const wave8 = Array.from({ length: 3000 }, (_, i) => Math.round(90 * Math.sin(i / 7) + (i % 500 < 3 ? 120 : 0) * (i % 2 ? 1 : -1)) | 0)
  .map((v) => Math.max(-128, Math.min(127, v)));
const wave16 = Array.from({ length: 20000 }, (_, i) => Math.round(20000 * Math.sin(i / 13) + 9000 * Math.sin(i / 3.1)) + (i % 997 === 0 ? -30000 : 0))
  .map((v) => Math.max(-32768, Math.min(32767, v)));
const le16 = (vals) => { const b = Buffer.alloc(vals.length * 2); vals.forEach((v, i) => b.writeInt16LE(v, i * 2)); return b; };

test('IT214 and IT215 compressed samples decompress exactly', () => {
  for (const doubleDelta of [false, true]) {
    for (const [vals, is16] of [[wave8, false], [wave16, true], [Array.from({ length: 70000 }, (_, i) => (i * 37) % 251 - 125), false]]) {
      const packed = itCompress(vals, is16, doubleDelta);
      const [pcm, end] = itDecompress(packed, 0, vals.length, is16, doubleDelta);
      assert.equal(end, packed.length);
      assert.deepEqual([...pcm], vals.map((v) => (is16 ? v : v * 256)), `${is16 ? 16 : 8}-bit ${doubleDelta ? 'IT215' : 'IT214'}`);
    }
  }
});

test('float PCM written to the JSON and to float WAVs returns the same 16-bit values', () => {
  for (let v = -32768; v <= 32767; v++) {
    assert.equal(writerInt16(pcmFloat(v)), v);
    assert.equal(writerInt16(pcmFloat32(v)), v);
  }
  assert.ok(String(pcmFloat(12345)).length <= 10, 'the floats stay short');
});

// A module whose every feature the song format holds exactly: libopenmpt must play the
// original and the rebuilt module identically.
function losslessFixture() {
  const pcm = [wave8.slice(0, 1000), wave8.slice(500, 1500).map((v) => v + 128)];
  const stereo = [wave16.slice(0, 2000), wave16.slice(4000, 6000)];
  const samples = [
    { name: 'signed 8 pingpong', flags: 0x01 | 0x10 | 0x40, length: 1000, loop: [100, 900], vol: 48, data: Int8Array.from(pcm[0]) },
    { name: 'unsigned 8 sustain', filename: 'UNS.RAW', flags: 0x01 | 0x20, cvt: 0, length: 1000, sus: [200, 800], c5: 16000, data: Uint8Array.from(pcm[1]) },
    { name: 'stereo 16', flags: 0x01 | 0x02 | 0x04 | 0x10, length: 2000, loop: [0, 2000], data: Buffer.concat([le16(stereo[0]), le16(stereo[1])]) },
    { name: 'it214 8-bit', flags: 0x01 | 0x08 | 0x10, length: 3000, loop: [1000, 3000], data: itCompress(wave8, false, false) },
    { name: 'it215 16-bit', flags: 0x01 | 0x02 | 0x08, cvt: 0x05, length: 20000, data: itCompress(wave16, true, true) },
  ];
  // Pattern 0 uses mask memory: a bare channel byte reuses the last mask, mask bits 4-7 the last values.
  const p0 = [
    0x81, 0x0F, 60, 1, 40, 8, 0x44, 0x82, 0x03, 48, 2, 0,                 // row 0
    0x01, 62, 1, 38, 8, 0x44, 0,                                          // row 1: ch0 reuses mask 0x0F
    0x81, 0xF0, 0x83, 0x07, 72, 3, 128 + 10, 0,                            // row 2: ch0 all last values; ch2 pan p10
    0x82, 0x0B, 50, 4, 8, 0x00, 0x84, 0x03, 36, 5, 0,                      // row 3: ch1 note+ins+fx H00
    0x83, 0x01, 255, 0x81, 0x0C, 70, 4, 0x03, 0,                           // row 4: note off; vol fine slide + D03
    0x82, 0x01, 254, 0x84, 0x08, 19, 0x81, 0,                              // row 5: note cut; S81
    0, 0,
  ];
    // Pattern 1: tone portamento in the volume column, a speed change, then a break before the B00.
  const p1 = [0x81, 0x07, 67, 1, 200, 0x82, 0x0B, 55, 2, 1, 3, 0, 0x83, 0x0C, 194, 3, 0x00, 0, 0, 0x81, 0x08, 2, 0x00, 0];
  const x256 = (vals) => vals.map((v) => v * 256);
  return {
    // the 16-bit PCM each sample must decode to
    expected: [[x256(pcm[0])], [x256(pcm[1].map((v) => v - 128))], stereo, [x256(wave8)], [wave16]],
    title: 'lossless fixture', speed: 4, tempo: 140, mv: 64, samples,
    orders: [0, 1, 0, 255],
    patterns: [{ rows: 8, data: Uint8Array.from(p0) }, { rows: 4, data: Uint8Array.from(p1) }],
    message: 'line one\rline two',
  };
}

test('a hand-built module with mask memory, 8-bit, unsigned, stereo and compressed samples plays the same after import', async () => {
  const fixture = losslessFixture();
  const original = buildIt(fixture);
  const { song, warnings } = itToSong(original);
  assert.deepEqual(validateSong(song), []);
  assert.equal(song.title, 'lossless fixture');
  assert.equal(song.message, 'line one\nline two');
  assert.deepEqual([song.bpm, song.ticks, song.mixvol], [140, 4, 64]);
  assert.deepEqual(song.order, [0, 1, 0]);
  const ch = song.patterns[0].channels;
  assert.deepEqual(ch[0][0], { note: 'C-5', instrument: 0, vol: 'v40', fx: 'H44' });
  assert.deepEqual(ch[0][1], { note: 'D-5', instrument: 0, vol: 'v38', fx: 'H44' });
  assert.deepEqual(ch[0][2], { note: 'D-5', instrument: 0, vol: 'v38', fx: 'H44' }, 'mask bits 4-7 repeat the last values');
  assert.deepEqual(ch[2][2], { note: 'C-6', instrument: 2, vol: 'p10' });
  assert.deepEqual(ch[1][3], { note: 'D-4', instrument: 3, fx: 'H00' });
  assert.deepEqual(ch[2][4], { note: '==' });
  assert.deepEqual(ch[0][4], { vol: 'a5', fx: 'D03' });
  assert.deepEqual(ch[1][5], { note: '^^' });
  assert.deepEqual(ch[3][5], { fx: 'S81' });
  assert.deepEqual(song.patterns[1].channels[0][0], { note: 'G-5', instrument: 0, vol: 'g7' });
  assert.deepEqual(song.patterns[1].channels[2][1], { vol: 'g1', fx: 'C00' });
  assert.deepEqual(song.samples[0].loop, { start: 100, end: 900, pingpong: true });
  assert.deepEqual(song.samples[1].susloop, { start: 200, end: 800 });
  assert.equal(song.samples[1].filename, 'UNS.RAW');
  assert.equal(song.samples[1].samplerate, 16000);
  assert.equal(song.samples[0].volume, 48);
  assert.equal(song.samples[2].channels.length, 2);
  // The fixture's samples have names and no DOS filename; the writer fills one in from the name.
  for (const w of warnings.keys()) assert.match(w, /8-bit data widened|unsigned data converted|compressed data decompressed|tracker id|empty DOS filename/, w);

  const rebuilt = build(JSON.parse(songText(song)));
  assert.deepEqual(decode(rebuilt), decode(original), 'libopenmpt decodes the same patterns and orders');
  assert.deepEqual(song.samples.map((s) => s.channels.map((c) => c.map(writerInt16))), fixture.expected, 'imported PCM');
  assert.deepEqual(samplePcm(rebuilt), fixture.expected, 'rebuilt PCM');
  const r = await sameRender(original, rebuilt, 20, 'lossless fixture', { whole: true });
  assert.ok(r.stats.peak > 0.05, 'the fixture is audible');
  assert.deepEqual(reimport(rebuilt), rebuilt, 'the imported module is a fixed point');
});

test('what the song format cannot hold is reported, and orders and jumps are renumbered', () => {
  const fx = losslessFixture();
  const it = buildIt({
    ...fx, gv: 100, sep: 64, flags: 0x41, pan: { 1: 0, 2: 100, 3: 32 + 0x80, 9: 0 }, vol: { 3: 32 },
    orders: [0, 254, 1, 0, 255, 1, 255],
    samples: [
      { ...fx.samples[0], gvl: 32, dfp: 0x80 | 10, vib: [4, 8, 0, 2] },
      { name: '', filename: '', flags: 0, length: 0, data: new Uint8Array(0) },
      ...fx.samples.slice(1),
    ],
    patterns: [
      { rows: 4, data: Uint8Array.from([0x81, 0x09, 246, 2, 0x03, 0, 0x81, 0x0C, 125, 27, 0x10, 0, 0x81, 0x08, 0, 0x05, 0, 0x81, 0x02, 0, 0x84, 0x03, 60, 1, 0]) },
      null, // an empty pattern pointer: 64 empty rows
    ],
  });
  const { song, warnings } = itToSong(it);
  const keys = [...warnings.keys()];
  const has = (re) => assert.ok(keys.some((k) => re.test(k)), `expected a warning matching ${re} in\n${keys.join('\n')}`);
  has(/global volume 100 dropped/);
  has(/pan separation 64/);
  has(/Amiga slides/);
  has(/channel 2 surround pan written centred/);
  has(/channel 3 muted/);
  assert.ok(!keys.some((k) => /channel [019]/.test(k)), 'pans the song holds and unused channels are not reported');
  assert.deepEqual(song.channelpan, [32, 0, 32, 32, 32, 32, 32, 32, 32, 0], 'an unused channel\'s pan is kept too');
  assert.deepEqual(song.channelvol, [64, 64, 64, 32]);
  has(/sample 1: sample global volume 32 baked/);
  has(/sample 1: default pan 10 dropped/);
  has(/sample 1: auto-vibrato/);
  has(/note fade dropped/);
  has(/volume column byte 125/);
  has(/effect 27 beyond Z/);
  has(/effect parameter without an effect/);
  has(/instrument 0 in a cell/);
  has(/1 order entries after ---/);
  has(/1 \+\+\+ order entries dropped/);
  assert.deepEqual(song.order, [0, 1, 0]);
  assert.deepEqual(song.patterns[0].channels[0][0], { fx: 'B02' }, 'B03 pointed past the +++ entry');
  assert.deepEqual(song.patterns[1], { rows: 64, channels: [{}, {}, {}, {}] });
  assert.deepEqual(song.samples[1], { name: '', samplerate: 8363, channels: [[0]] }, 'the empty slot keeps its number');
  const raw = parseIt(it).samples[0].channels[0];
  assert.equal(writerInt16(song.samples[0].channels[0][10]), Math.round(raw[10] / 2));
  assert.deepEqual(validateSong(song), []);
});

test('instrument mode collapses instruments to the samples their keyboards play', () => {
  const fx = losslessFixture();
  const it = buildIt({
    ...fx, flags: 0x49 | 0x04, orders: [0, 255],
    instruments: [
      { name: 'split', keyboard: (k) => (k < 60 ? [k, 1] : [k - 12, 3]) },
      { name: 'enveloped', nna: 2, env: { vol: { flags: 1, points: [[0, 64], [10, 0]] } }, keyboard: (k) => [k, 2] },
    ],
    patterns: [{ rows: 6, data: Uint8Array.from([
      0x81, 0x03, 48, 1, 0,             // C-4 instrument 1 -> sample 1
      0x81, 0x01, 64, 0,                // E-5, no instrument: the keyboard switches to sample 3, an octave down
      0x81, 0x01, 65, 0,                // F-5: still sample 3, no instrument needed
      0x81, 0x02, 1, 0,                 // instrument alone: mapped through the last note
      0x81, 0x03, 50, 2, 0,             // instrument 2
      0x82, 0x01, 60, 0,                // a note before any instrument in channel 1
    ]) }],
  });
  const { song, warnings } = itToSong(it);
  const ch0 = song.patterns[0].channels[0];
  assert.deepEqual(ch0[0], { note: 'C-4', instrument: 0 });
  assert.deepEqual(ch0[1], { note: 'E-4', instrument: 2 });
  assert.deepEqual(ch0[2], { note: 'F-4' });
  assert.deepEqual(ch0[3], { instrument: 2 });
  assert.deepEqual(ch0[4], { note: 'D-4', instrument: 1 });
  assert.deepEqual(song.patterns[0].channels[1][5], { note: 'C-5' });
  const keys = [...warnings.keys()].join('\n');
  assert.match(keys, /keyboards that transpose or split across samples collapsed/);
  assert.ok(!/instrument 2/.test(keys), keys);
  assert.deepEqual(song.samples[1].instrument, { volenv: { points: [[0, 64], [10, 0]] }, nna: 'off' }, 'settings go to the sample the keyboard plays');
  assert.equal(song.samples[0].instrument, undefined);
  assert.match(keys, /sample number added where an instrument's keyboard switches sample/);
  assert.match(keys, /note before any instrument/);
  assert.deepEqual(validateSong(song), []);
});

// itwriter's layout (one instrument per sample, every note) numbered differently: the cells are
// renumbered to samples, every setting the song format holds comes back, and libopenmpt plays
// the rebuilt module exactly as the original.
test('an instrument-mode module with envelopes and NNA plays the same after import', async () => {
  const fx = losslessFixture();
  const it = buildIt({
    ...fx, flags: 0x49 | 0x04, orders: [0, 255], speed: 3,
    instruments: [
      { name: 'swell', keyboard: (k) => [k, 2], nna: 1, fadeout: 32,
        env: { vol: { flags: 1 | 4, points: [[0, 0], [4, 64], [20, 40], [40, 0]], sus: [2, 2] } } },
      { name: 'wander', keyboard: (k) => [k, 4], nna: 3, dct: 1, dca: 2,
        env: { pan: { flags: 1 | 2, points: [[0, -20], [8, 20], [16, -20]], loop: [0, 2] }, pitch: { flags: 1 | 0x80, points: [[0, 32], [10, -8]] } } },
      { name: 'drop', keyboard: (k) => [k, 1], nna: 2, dct: 2, dca: 1, env: { pitch: { flags: 1, points: [[0, 24], [6, 0]] } } },
    ],
    patterns: [{ rows: 16, data: Uint8Array.from([
      0x81, 0x03, 60, 1, 0x82, 0x03, 48, 2, 0, 0,             // rows 0-1
      0x81, 0x01, 64, 0x83, 0x03, 72, 3, 0, 0,                // rows 2-3: a bare note on a continue instrument
      0x81, 0x01, 255, 0x82, 0x01, 50, 0, 0,                  // rows 4-5: note off releases the sustain
      0x82, 0x03, 50, 2, 0, 0,                                // rows 6-7: a duplicate note
      0x83, 0x01, 74, 0x81, 0x03, 62, 1, 0, 0, 0, 0,          // rows 8-11
      0x81, 0x01, 255, 0x82, 0x01, 255, 0, 0, 0, 0,           // rows 12-15
    ]) }],
  });
  const { song, warnings } = itToSong(it);
  assert.deepEqual(validateSong(song), []);
  // The fixture's samples have names and no DOS filename; the writer fills one in from the name.
  for (const w of warnings.keys()) assert.match(w, /8-bit data widened|unsigned data converted|compressed data decompressed|tracker id|empty DOS filename/, w);
  assert.deepEqual(song.samples[1].instrument, { volenv: { points: [[0, 0], [4, 64], [20, 40], [40, 0]], sustain: [2, 2] }, nna: 'continue', fadeout: 32 });
  assert.deepEqual(song.samples[3].instrument, { panenv: { points: [[0, -20], [8, 20], [16, -20]], loop: [0, 2] },
    pitchenv: { points: [[0, 32], [10, -8]], filter: true }, nna: 'fade', dct: 'note', dca: 'fade' });
  assert.deepEqual(song.samples[0].instrument, { pitchenv: { points: [[0, 24], [6, 0]] }, nna: 'off', dct: 'sample', dca: 'off' });
  const ch = song.patterns[0].channels;
  assert.deepEqual([ch[0][0], ch[1][0], ch[0][2], ch[2][2]], [{ note: 'C-5', instrument: 1 }, { note: 'C-4', instrument: 3 }, { note: 'E-5' }, { note: 'C-6', instrument: 0 }],
    'instrument numbers become sample numbers');

  const rebuilt = build(JSON.parse(songText(song)));
  const r = await sameRender(it, rebuilt, 20, 'instrument-mode fixture', { whole: true });
  assert.ok(r.stats.peak > 0.05);
  assert.deepEqual(reimport(rebuilt), rebuilt, 'the imported module is a fixed point');
  // The settings matter: without them the module plays differently.
  const plain = JSON.parse(songText(song));
  for (const smp of plain.samples) delete smp.instrument;
  const p = await renderModule(build(plain), { maxFrames: r.frames });
  assert.ok(p.left.some((v, i) => v !== r.left[i]), 'envelopes and NNA change the render');
});

test('instrument settings the song format cannot hold are reported', () => {
  const fx = losslessFixture();
  const env = (flags, points, more = {}) => ({ flags, points, ...more });
  const { song, warnings } = itToSong(buildIt({
    ...fx, flags: 0x49 | 0x04, orders: [0, 255], patterns: [{ rows: 1, data: Uint8Array.of(0x81, 0x03, 60, 1, 0) }],
    instruments: [
      { keyboard: (k) => [k, 1], gbv: 100, dfp: 20, rv: 10, pps: 5, ifc: 0x80 | 64, mch: 2, fadeout: 600,
        env: { vol: env(1, [[0, 50]]), pan: env(1, [[0, 0], [5, 4], [5, 8]]), pitch: env(1 | 2, [[0, 40], [4, -40]], { loop: [1, 3] }) } },
      { keyboard: (k) => [k, 1], nna: 1 },  // the same sample, other settings
      { keyboard: (k) => [k, 2], env: { vol: env(0, [[0, 10], [3, 20]]) } }, // a disabled envelope
      { keyboard: (k) => [k, 2] },          // the same sample and settings as instrument 3
      { keyboard: (k) => [k, 3], env: { vol: env(1 | 8, [[0, 64], [20, 0]]), pan: env(1 | 2 | 8, [[0, -8], [6, 8]], { loop: [0, 1] }) } },
    ],
  }));
  const keys = [...warnings.keys()].join('\n');
  assert.match(keys, /instrument 1: global volume 100, default pan 20, random volume\/pan, pitch-pan separation, initial filter, MIDI output dropped/);
  assert.match(keys, /instrument 1: fadeout 600 lowered to 256/);
  assert.match(keys, /instrument 1 volenv: one point written as two/);
  assert.match(keys, /instrument 1 panenv: ticks not rising/);
  assert.match(keys, /instrument 1 pitchenv: values beyond -32..32 clamped/);
  assert.match(keys, /instrument 1 pitchenv: loop \[1, 3\] outside its 2 points dropped/);
  assert.match(keys, /instrument 2: merged with instrument 1, which also plays sample 1; its settings dropped, the first kept/);
  assert.match(keys, /instrument 4: merged with instrument 3, which also plays sample 2 \(same settings; duplicate checks and NNA now see one instrument\)/);
  assert.ok(!/instrument 3/.test(keys.replace(/merged with instrument 3/, '')), 'a disabled envelope is not reported');
  assert.match(keys, /instrument 5 volenv: envelope carry dropped/);
  assert.match(keys, /instrument 5 panenv: envelope carry dropped/);
  assert.deepEqual(song.samples[2].instrument, { volenv: { points: [[0, 64], [20, 0]] }, panenv: { points: [[0, -8], [6, 8]], loop: [0, 1] } });
  assert.deepEqual(song.samples[0].instrument, { volenv: { points: [[0, 50], [1, 50]] }, pitchenv: { points: [[0, 32], [4, -32]] }, fadeout: 256 });
  assert.equal(song.samples[1].instrument, undefined);
  assert.deepEqual(validateSong(song), []);
  // With no settings anywhere, the module stays in instrument mode through an empty object.
  const bare = itToSong(buildIt({ ...fx, flags: 0x4D, orders: [0, 255], patterns: [onePattern],
    instruments: [{ keyboard: (k) => [k, 1] }] })).song;
  assert.deepEqual(bare.samples[0].instrument, {});
  assert.equal(new DataView(build(bare).buffer).getUint16(0x2C, true) & 4, 4);
});

test('truncated and foreign files are refused', () => {
  const it = buildIt(losslessFixture());
  assert.throws(() => parseIt(it.subarray(0, 100)), /truncated IT file/);
  assert.throws(() => parseIt(Buffer.from('MThd' + '\0'.repeat(300))), /not an Impulse Tracker module/);
  assert.throws(() => parseIt(it.subarray(0, it.length - 10)), /past the end|ends early/);
});

// --- hostile modules: refused before anything large is allocated or decoded ---

const onePattern = { rows: 1, data: Uint8Array.of(0) };
const timed = (fn) => { const t = performance.now(); fn(); return performance.now() - t; };

test('sample lengths are checked against the file and a frame budget before decoding', () => {
  const huge = (flags, data) => buildIt({ orders: [0, 255], patterns: [onePattern], samples: [{ name: 'huge', flags, length: 0xFFFFFFFF, data }] });
  for (const [what, it, re] of [
    ['compressed', huge(0x09, Uint8Array.of(4, 0, 0, 0, 0, 0)), /compressed frames cannot fit/],
    ['uncompressed', huge(0x01, new Uint8Array(16)), /runs past the end/],
  ]) assert.ok(timed(() => assert.throws(() => parseIt(it), re)) < 500, `${what}: refused at once`);
  assert.throws(() => itDecompress(new Uint8Array(6), 0, 0xFFFFFFFF, false, false), /cannot fit/);

  // Twenty samples sharing one 1 MiB block of data: each fits, all of them exceed the budget.
  const shared = new Uint8Array(1 << 20);
  const it = buildIt({ orders: [0, 255], patterns: [onePattern],
    samples: Array.from({ length: 20 }, () => ({ name: 'shared', flags: 0x09, length: (1 << 23) - (1 << 16), data: new Uint8Array(0) })).concat([{ name: 'data', flags: 0, length: 0, data: shared }]) });
  const b = Buffer.from(it), smpTable = 0xC0 + 2;
  const dataAt = b.readUInt32LE(b.readUInt32LE(smpTable + 4 * 20) + 0x48);
  for (let i = 0; i < 20; i++) b.writeUInt32LE(dataAt, b.readUInt32LE(smpTable + 4 * i) + 0x48);
  assert.ok(20 * ((1 << 23) - (1 << 16)) > MAX_SAMPLE_FRAMES);
  assert.ok(timed(() => assert.throws(() => parseIt(b), /frames; at most/)) < 500);
});

test('pattern counts, rows and shared packed data are bounded before decoding', () => {
  assert.throws(() => parseIt(buildIt({ orders: [0, 255], samples: [], patterns: Array(300).fill(onePattern) })), /300 patterns: the song format holds 254/);
  assert.throws(() => parseIt(buildIt({ orders: [0, 255], samples: [], patterns: [{ rows: 2000, data: Uint8Array.of(0) }] })), /2000 rows/);
  // A hundred patterns pointing at one block of 60,000 one-byte cells: 6 million cells.
  const it = buildIt({ orders: [0, 255], samples: [], patterns: [{ rows: 1024, data: new Uint8Array(60000).fill(1) }, ...Array(99).fill(null)] });
  const b = Buffer.from(it), patTable = 0xC0 + 2;
  for (let i = 1; i < 100; i++) b.writeUInt32LE(b.readUInt32LE(patTable), patTable + 4 * i);
  assert.ok(timed(() => assert.throws(() => parseIt(b), /cells; at most/)) < 500);
  // One-row patterns repeating one channel's entry: each row still holds 60,000 cells.
  const rep = Buffer.from(buildIt({ orders: [0, 255], samples: [], patterns: [{ rows: 1, data: new Uint8Array(60000).fill(1) }, ...Array(71).fill(null)] }));
  for (let i = 1; i < 72; i++) rep.writeUInt32LE(rep.readUInt32LE(patTable), patTable + 4 * i);
  assert.ok(72 * 60000 > 1 << 22);
  assert.ok(timed(() => assert.throws(() => parseIt(rep), /cells; at most/)) < 500);
  // Trailing empty pattern slots do not count.
  assert.equal(parseIt(buildIt({ orders: [0, 255], samples: [], patterns: [onePattern, ...Array(400).fill(null)] })).patterns.length, 1);
});

test('channels past 64 are refused, not folded onto channel 1', () => {
  assert.throws(() => unpackPattern(Uint8Array.of(0x80 | 65, 0x01, 60, 0), 1), /channel 65; IT holds 64/);
  assert.throws(() => unpackPattern(Uint8Array.of(65, 0), 1), /channel 65/);
  assert.deepEqual(unpackPattern(Uint8Array.of(0x80 | 64, 0x01, 60, 0), 1), [{ row: 0, ch: 63, note: 60 }]);
});

test('byte-delta samples decode as libopenmpt plays them, and unsupported conversions are refused', async () => {
  const smp = (flags, cvt, length, data) => buildIt({ orders: [0, 255], samples: [{ name: 'd', flags, cvt, length, data }],
    patterns: [{ rows: 16, data: Uint8Array.of(0x81, 0x03, 60, 1, 0, ...Array(15).fill(0)) }] });
  const pcm = (it) => [...parseIt(it).samples[0].channels[0]];
  const warned = (it) => [...itToSong(it).warnings.keys()].join('\n');
  assert.deepEqual(pcm(smp(0x03, 0x09, 3, new Uint8Array(6).fill(1))), [513, 1027, 1541], '16-bit: the running sum is over bytes');
  assert.match(warned(smp(0x03, 0x09, 3, new Uint8Array(6).fill(1))), /byte-delta data decoded/);
  // OpenMPT applies the byte delta to 16-bit samples only.
  assert.deepEqual(pcm(smp(0x01, 0x09, 3, new Uint8Array(3).fill(1))), [256, 256, 256]);
  assert.match(warned(smp(0x01, 0x09, 3, new Uint8Array(3).fill(1))), /byte-delta flag ignored on 8-bit data/);
  assert.deepEqual(pcm(smp(0x01, 0x05, 3, new Uint8Array(3).fill(1))), [256, 512, 768], 'word delta, 8-bit');
  assert.deepEqual(pcm(smp(0x01, 0x0D, 3, new Uint8Array(3).fill(1))), [256, 512, 768], 'word delta with the ignored byte flag');

  // libopenmpt renders each original as its import: a 16-bit byte-delta wave and an 8-bit one with the flag.
  const word = le16(wave16.slice(0, 4000));
  const deltas = Uint8Array.from(word, (v, i) => (v - (i ? word[i - 1] : 0)) & 0xFF);
  for (const [what, it] of [
    ['16-bit byte delta', smp(0x03, 0x09, 4000, deltas)],
    ['8-bit with the byte-delta flag', smp(0x01, 0x09, 3000, Int8Array.from(wave8))],
  ]) {
    const back = reimport(it);
    assert.deepEqual(decode(back), decode(it), what);
    await sameRender(it, back, 10, what, { whole: true });
  }
  assert.deepEqual(pcm(smp(0x03, 0x09, 4000, deltas)), wave16.slice(0, 4000));

  assert.throws(() => parseIt(smp(0x01, 0x11, 3, new Uint8Array(3))), /TX-Wave/);
  assert.throws(() => parseIt(smp(0x03, 0x0D, 3, new Uint8Array(6))), /both delta/);
  assert.throws(() => parseIt(smp(0x09, 0x09, 3, new Uint8Array(8))), /compressed data with conversion flags/);
});

test('compressed data far into a large file decodes at the right bit offsets', () => {
  // A view of a file of 512 MiB + n bytes whose compressed block sits at the end; only the block exists.
  const block = itCompress(wave8.slice(0, 2000), false, false), base = 2 ** 29;
  const file = new Proxy({}, { get: (_, k) => (k === 'length' ? base + block.length : block[Number(k) - base]) });
  const [pcm, end] = itDecompress(file, base, 2000, false, false);
  assert.equal(end, base + block.length);
  assert.deepEqual([...pcm], wave8.slice(0, 2000).map((v) => v * 256));
});

test('the CLI writes JSON, WAV samples and the adaptive manifest, and refuses to overwrite its input', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cozy-it2json-'));
  const run = (...args) => spawnSync(process.execPath, [path.join(ROOT, 'tools/it2json.js'), ...args], { cwd: ROOT, encoding: 'utf8' });
  try {
    assert.equal(run().status, 1);
    const it = path.join(dir, 'kite.it');
    fs.copyFileSync(path.join(ROOT, 'demos/copper_kite.it'), it);
    const refused = run(it, it);
    assert.equal(refused.status, 1);
    assert.match(refused.stderr, /refusing to overwrite the input/);

    // Raw samples in the JSON, then WAVs beside it: both build the same module.
    const json = path.join(dir, 'kite.json');
    const r = run(it, json);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /everything carried over/);
    const rebuild = (src) => {
      const out = path.join(dir, `${path.basename(src)}.it`);
      const b = spawnSync(process.execPath, [path.join(ROOT, 'tools/json2it.js'), src, out], { cwd: ROOT, encoding: 'utf8' });
      assert.equal(b.status, 0, b.stderr);
      return fs.readFileSync(out);
    };
    assert.deepEqual(rebuild(json), fs.readFileSync(it));
    const wavJson = path.join(dir, 'kite-wav.json');
    const w = run(it, wavJson, '--samples-dir', path.join(dir, 'samples'));
    assert.equal(w.status, 0, w.stderr);
    const song = JSON.parse(fs.readFileSync(wavJson, 'utf8'));
    assert.ok(song.samples.every((s) => s.file && !s.channels), 'samples refer to WAV files');
    assert.ok(fs.existsSync(path.join(dir, 'samples', '01.wav')));
    assert.deepEqual(rebuild(wavJson), fs.readFileSync(it));

    // A manifest beside the module comes back as `adaptive`, and json2it writes it again.
    const nb = path.join(dir, 'night.it');
    fs.copyFileSync(path.join(ROOT, 'demos/night_bus.it'), nb);
    fs.copyFileSync(path.join(ROOT, 'demos/night_bus.cozy.json'), path.join(dir, 'night.cozy.json'));
    const nr = run(nb, path.join(dir, 'night.json'));
    assert.equal(nr.status, 0, nr.stderr);
    assert.match(nr.stdout, /adaptive manifest from/);
    rebuild(path.join(dir, 'night.json'));
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, 'night.json.cozy.json'), 'utf8')),
      JSON.parse(fs.readFileSync(path.join(ROOT, 'demos/night_bus.cozy.json'), 'utf8')));
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('the CLI refuses to write over its inputs through symlinks, hard links, case aliases and sample files', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cozy-it2json-alias-'));
  const run = (...args) => spawnSync(process.execPath, [path.join(ROOT, 'tools/it2json.js'), ...args], { cwd: ROOT, encoding: 'utf8' });
  try {
    const it = path.join(dir, 'kite.it'), original = fs.readFileSync(path.join(ROOT, 'demos/copper_kite.it'));
    fs.writeFileSync(it, original);
    const refused = (args, re, what) => {
      const r = run(...args);
      assert.equal(r.status, 1, `${what}: ${r.stdout}`);
      assert.match(r.stderr, re, what);
      assert.deepEqual(fs.readFileSync(it), original, `${what}: the input is intact`);
    };
    fs.symlinkSync(it, path.join(dir, 'link.json'));
    refused([it, path.join(dir, 'link.json')], /refusing to overwrite the input/, 'symlink');
    fs.linkSync(it, path.join(dir, 'hard.json'));
    refused([it, path.join(dir, 'hard.json')], /refusing to overwrite the input/, 'hard link');
    fs.symlinkSync('kite.it', path.join(dir, 'relative.json'));
    refused([it, path.join(dir, 'relative.json')], /refusing to overwrite the input/, 'relative symlink');
    fs.symlinkSync(dir, path.join(dir, 'again'));
    refused([it, path.join(dir, 'again', 'kite.it')], /refusing to overwrite the input/, 'through a linked directory');
    if (fs.existsSync(path.join(dir, 'KITE.IT'))) refused([it, path.join(dir, 'KITE.IT')], /refusing to overwrite the input/, 'case alias');

    // A sample WAV that is the input, or the output JSON itself; nothing is written.
    const sdir = path.join(dir, 'samples');
    fs.mkdirSync(sdir);
    fs.symlinkSync(it, path.join(sdir, '01.wav'));
    refused([it, path.join(dir, 'out.json'), '--samples-dir', sdir], /refusing to overwrite the input .* with .*01\.wav/, 'sample over the input');
    assert.ok(!fs.existsSync(path.join(dir, 'out.json')), 'no output written before the refusal');
    refused([it, path.join(dir, 'other', '01.WAV'), '--samples-dir', path.join(dir, 'other')], /are the same file/, 'output JSON is a sample');
    assert.ok(!fs.existsSync(path.join(dir, 'other')), 'no sample directory created before the refusal');

    // The manifest beside the module is an input too.
    fs.writeFileSync(path.join(dir, 'kite.cozy.json'), JSON.stringify({ layers: [], sections: { all: [0, 0] } }));
    const manifest = fs.readFileSync(path.join(dir, 'kite.cozy.json'));
    const r = run(it, path.join(dir, 'kite.cozy.json'));
    assert.equal(r.status, 1);
    assert.match(r.stderr, /refusing to overwrite the input .*kite\.cozy\.json/);
    assert.deepEqual(fs.readFileSync(path.join(dir, 'kite.cozy.json')), manifest);
    // ... whatever it holds: an existing sidecar is protected by existing.
    for (const junk of ['null', 'false', '0', '""', '[]']) {
      fs.writeFileSync(path.join(dir, 'kite.cozy.json'), junk);
      const j = run(it, path.join(dir, 'kite.cozy.json'));
      assert.equal(j.status, 1, junk);
      assert.match(j.stderr, /refusing to overwrite the input .*kite\.cozy\.json/, junk);
      assert.equal(fs.readFileSync(path.join(dir, 'kite.cozy.json'), 'utf8'), junk);
    }
    const ok = run(it, path.join(dir, 'kite-out.json'));
    assert.equal(ok.status, 0, ok.stderr);
    assert.match(ok.stderr, /ignoring .*kite\.cozy\.json: not an adaptive manifest/);
    assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'kite-out.json'), 'utf8')).adaptive, undefined);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
