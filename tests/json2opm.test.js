// The X68000 exporter (tools/json2opm.js, tools/opm-compile.js; docs/x68k-export.md): the HBO1 file's header and
// streams, patches, effects played per tick, the loop and the end, --orders, --reserve, and what it refuses.
// tests/opm-render.test.js plays the result on the engine.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { noteHz, opmPitch, kcKf, pitchHz, timerB, tickRate, attenuation, encodePatch, carriers,
  checkPatch, toVopm, fromVopm } from '../tools/opm.js';
import { PRESETS } from '../tools/opm-patches.js';
import { encode, decode, resample, LIMIT } from '../tools/adpcm.js';
import { compileOpm, serialize, report, ordersDocument } from '../tools/opm-compile.js';
import { validateSong } from '../tools/validate-song.js';

const ROOT = fileURLToPath(new URL('../', import.meta.url));
const CLI = path.join(ROOT, 'tools/json2opm.js');
const FIXTURE = path.join(ROOT, 'tests/fixtures/x68k_paper_kite.json');
const cents = (a, b) => 1200 * Math.log2(a / b);
const lead = { name: 'lead', synth: { wave: 'square' }, x68k: { opm: 'pulse-lead' } };
const bass = { name: 'bass', synth: { wave: 'saw' }, x68k: { opm: 'saw-bass' } };
const kick = { name: 'kick', samplerate: 8000, channels: [Array.from({ length: 400 }, (_, i) => Math.sin(i / 4) * (1 - i / 400))],
  x68k: { adpcm: { rate: 15625, priority: 2 } } };
const hat = { name: 'hat', samplerate: 8000, channels: [Array.from({ length: 200 }, (_, i) => (i % 7) / 7 - 0.5)],
  x68k: { adpcm: { rate: 15625, priority: 1 } } };
const song = (channels, extra = {}) => ({ bpm: 125, ticks: 6, samples: [lead, bass, kick, hat],
  patterns: [{ rows: 16, channels }], order: [0], ...extra });
const pattern = (rows, channels) => ({ rows, channels });
const leadNotes = (fx) => [{ 0: { note: 'C-5', instrument: 0 }, 2: { note: 'E-5', instrument: 0 }, 3: fx ? { fx } : {} }];
const warned = (r, re) => [...r.warnings.keys()].some((w) => re.test(w));
const be32 = (b, at) => new DataView(b.buffer, b.byteOffset).getUint32(at);
const be16 = (b, at) => new DataView(b.buffer, b.byteOffset).getUint16(at);

// a stream's bytes, up to and with its end
function stream(b, i) {
  const out = [];
  for (let k = be32(b, 22 + 4 * i); ; k++) { out.push(b[k]); if (b[k] === 0xff && isEnd(out)) return out; }
}
// whether the last byte of `bytes` is an event code (not an argument or a wait): walks from the start
function isEnd(bytes) {
  const ARGS = { 0x80: 2, 0x81: 2, 0x83: 1, 0x84: 1, 0x85: 1, 0x86: 1, 0x87: 1, 0x89: 4 };
  let k = 0;
  while (k < bytes.length - 1) k += 1 + (ARGS[bytes[k]] ?? 0);
  return k === bytes.length - 1;
}
// a stream's events as [tick, code, value] (pitch codes: the 16-bit pitch; $89: its four bytes), up to the end
function events(b, i) {
  const ARGS = { 0x80: 2, 0x81: 2, 0x82: 0, 0x83: 1, 0x84: 1, 0x85: 1, 0x86: 1, 0x87: 1, 0x88: 0, 0x89: 4, 0xfe: 0 };
  const out = [];
  let k = be32(b, 22 + 4 * i), t = 0;
  for (;;) {
    const c = b[k++];
    if (c < 0x80) { t += c + 1; continue; }
    if (c === 0xff) return out;
    const n = ARGS[c];
    assert.notEqual(n, undefined, `unknown code $${c.toString(16)}`);
    out.push([t, c, n === 2 ? b[k] << 8 | b[k + 1] : n === 4 ? [...b.subarray(k, k + 4)] : n ? b[k] : null]);
    k += n;
  }
}
const of = (ev, code) => ev.filter((e) => e[1] === code);

// ---------- the chip ----------
test('pitch: notes land within a cent at the X68000 4 MHz clock', () => {
  for (const n of ['C-2', 'A-3', 'C-5', 'A-5', 'E-7']) {
    const p = opmPitch(noteHz(n));
    assert.ok(Math.abs(cents(pitchHz(p), noteHz(n))) < 1, `${n}: ${pitchHz(p).toFixed(2)} Hz for ${noteHz(n).toFixed(2)}`);
  }
  assert.equal(noteHz('A-5'), 440);
  assert.throws(() => noteHz('H-5'), /not a note/);
  // key code A4 ($4A) is 440 Hz at Yamaha's 3.58 MHz; at 4 MHz 440 Hz is 192.3 cents lower: G4 ($48) + 5/64
  const { kc, kf } = kcKf(opmPitch(440));
  assert.equal(kc, 0x48, 'G4 key code');
  assert.equal(kf >> 2, 5, '+5/64 semitone');
});

test('timer B: NB for IT tick rates (bpm x 2 / 5) at 4 MHz', () => {
  assert.equal(timerB(tickRate(125)).nb, 178);                   // 50 Hz: 1024 x 78 / 4 MHz = 19.97 ms
  const t = timerB(tickRate(168));
  assert.equal(t.nb, 198);
  assert.ok(Math.abs(t.rate / tickRate(168) - 1) < 0.003);
  assert.throws(() => timerB(10), /outside timer B's range/);
});

test('patches: 28 bytes, FL/CON, carriers by algorithm, rows in register order', () => {
  const b = encodePatch('saw-bass');
  assert.ok(b instanceof Uint8Array && !Buffer.isBuffer(b));
  assert.equal(b.length, 28);
  assert.equal(b[0], 6 << 3 | 4);
  assert.equal(b[2], 0b1100, 'algorithm 4: C1 and C2 sound');
  assert.equal(b[4 + 4 + 0], 24, '$60 row, M1: TL 24');
  assert.deepEqual([0, 3, 4, 5, 7].map(carriers), [0b1000, 0b1000, 0b1100, 0b1110, 0b1111]);
  // every register field in its place: DT1/MUL, TL, KS/AR, AMS-EN/D1R, DT2/D2R, D1L/RR of C2
  const full = { con: 3, fl: 5, pms: 6, ams: 2, ops: [{}, {}, {}, { dt1: 7, mul: 15, tl: 99, ks: 3, ar: 30, ame: 1, d1r: 29, dt2: 2, d2r: 28, d1l: 14, rr: 13 }] };
  const f = encodePatch(full);
  assert.deepEqual([f[0], f[1], f[2], f[3]], [5 << 3 | 3, 6 << 4 | 2, 0b1000, 0]);
  assert.deepEqual([0, 1, 2, 3, 4, 5].map((row) => f[4 + 4 * row + 3]), [0x7f, 99, 0xde, 0x9d, 0x9c, 0xed]);
  assert.equal(f[4], 1, 'an operator left out: MUL 1, the rest 0');
  assert.throws(() => encodePatch({ con: 8, ops: [{}, {}, {}, {}] }), /con must be an integer 0\.\.7/);
  assert.throws(() => encodePatch({ con: 0, ops: [{}, {}, {}] }), /four operators/);
  assert.throws(() => encodePatch({ con: 0, ops: [{}, {}, {}, { tl: 128 }] }), /ops\[3\]\.tl must be an integer 0\.\.127/);
  assert.throws(() => encodePatch('no-such-patch'), /no OPM preset "no-such-patch" \(saw-bass, /);
  assert.throws(() => encodePatch('constructor'), /no OPM preset/);
  assert.throws(() => encodePatch(7), /preset's name or a patch object/);
  for (const name of Object.keys(PRESETS)) assert.equal(encodePatch(name).length, 28, name);
});

test('volume: attenuation in 0.75 dB steps', () => {
  assert.equal(attenuation(64), 0);
  assert.equal(attenuation(32), 8);                              // -6.02 dB
  assert.equal(attenuation(0), 127);
});

test('ADPCM (experimental): low nibble first, the 10-bit range kept, a sine survives the round trip, $08 at the end', () => {
  const sine = Array.from({ length: 2000 }, (_, i) => Math.sin(2 * Math.PI * i / 50));
  const bytes = encode(sine), back = decode(bytes);
  assert.ok(bytes instanceof Uint8Array && !Buffer.isBuffer(bytes));
  assert.deepEqual([...bytes.subarray(-16)], Array(16).fill(0x08));
  assert.ok(back.every((v) => v >= -LIMIT - 1 && v <= LIMIT));
  const ref = sine.map((v) => v * 0.9 * LIMIT), err = ref.reduce((a, v, i) => a + (v - back[i]) ** 2, 0);
  const snr = 10 * Math.log10(ref.reduce((a, v) => a + v * v, 0) / err);
  assert.ok(snr > 15, `SNR ${snr.toFixed(1)} dB`);
  assert.ok(decode([0x0f])[0] < 0 && decode([0xf0])[0] > 0, 'the low nibble plays first (15: down)');
  assert.equal(resample([0, 1], 1, 2).length, 4);
});

test('.opm (VOPM): named operator lines land on M1 M2 C1 C2, and a bank round-trips', () => {
  // VOPM writes M1, C1, M2, C2; each operator here has its own MUL so a swap shows
  const text = `@:7 known
LFO: 0 0 0 0 0
CH: 64 5 4 0 0 120 0
M1: 31 2 3 4 5 10 1 1 3 0 0
C1: 30 2 3 4 5 20 0 3 0 1 128
M2: 29 2 3 4 5 30 0 2 0 0 0
C2: 28 2 3 4 5 40 2 4 7 0 0
`;
  const [{ name, patch }] = fromVopm(text);
  assert.equal(name, 'known');
  assert.deepEqual([patch.con, patch.fl], [4, 5]);
  assert.deepEqual(patch.ops.map((o) => o.mul), [1, 2, 3, 4], 'M1 M2 C1 C2');
  assert.deepEqual(patch.ops.map((o) => o.ar), [31, 29, 30, 28]);
  assert.deepEqual([patch.ops[2].ame, patch.ops[2].dt2, patch.ops[3].dt1, patch.ops[3].ks], [1, 1, 7, 2]);
  assert.deepEqual([...encodePatch(patch).subarray(4, 8)], [0x31, 0x02, 0x03, 0x74], '$40 row: DT1/MUL in register order');

  const bank = ['saw-bass', 'pulse-lead', 'organ'].map((n) => ({ name: n, patch: checkPatch(n) }));
  assert.deepEqual(fromVopm(toVopm(bank)), bank);
  assert.match(toVopm(bank), /^M1:.*\nC1:.*\nM2:.*\nC2:/m, 'VOPM line order');
  assert.throws(() => fromVopm('@:0 x\nCH: 64 0 4 0 0 120 0\nM1: 31 0 0 7 0 0 0 1 0 0 0\n'), /incomplete/);
});

// ---------- the file ----------
test('streams: waits, the loop mark before its tick, the end after the last wait', () => {
  const s = serialize([[0, 0x82], [130, 0x83, 5]], 200, 6);
  assert.ok(s instanceof Uint8Array);
  assert.deepEqual([...s], [0x82, 5, 0xfe, 123, 0x83, 5, 69, 0xff]);   // waits of 6, 124 and 70 ticks
  assert.deepEqual([...serialize([[0, 0x82]], 300, null)], [0x82, 127, 127, 43, 0xff], 'no loop mark; a wait holds 128 ticks');
  assert.deepEqual([...serialize([[4, 0x82], [9, 0x82]], 8, 0)], [0xfe, 3, 0x82, 3, 0xff], 'an event at or after the end is dropped');
});

test('header: magic, version, flags, counts, the first tempo and offsets that lie in the file in order', () => {
  const r = compileOpm(song([
    { 0: { note: 'A-5', instrument: 0 } }, { 0: { note: 'E-3', instrument: 1 } }, { 0: { note: 'C-5', instrument: 2 } },
  ]));
  const b = r.hbo;
  assert.ok(b instanceof Uint8Array && !Buffer.isBuffer(b), 'plain bytes, for a browser too');
  assert.equal(String.fromCharCode(...b.subarray(0, 4)), 'HBO1');
  assert.equal(be16(b, 4), 1, 'version 1');
  assert.equal(be16(b, 6), 1, 'bit 0: the song loops');
  assert.deepEqual([b[8], b[9], b[10], b[11], b[12], b[13]], [2, 1, 2, 2, 178, 0], 'FM channels, ADPCM, patches, ADPCM samples (the hat nothing plays too), timer B');
  const nStreams = 1 + b[8] + b[9], patchAt = be32(b, 14), tableAt = be32(b, 18);
  assert.equal(r.streams, nStreams);
  assert.equal(patchAt, 22 + 4 * nStreams, 'the patches follow the stream table');
  assert.equal(tableAt, patchAt + 28 * b[10], '28 bytes a patch, then the ADPCM table');
  assert.deepEqual([...b.subarray(patchAt, patchAt + 28)], [...encodePatch('pulse-lead')]);
  assert.deepEqual([...b.subarray(patchAt + 28, patchAt + 56)], [...encodePatch('saw-bass')]);
  const offs = Array.from({ length: nStreams }, (_, i) => be32(b, 22 + 4 * i));
  assert.equal(offs[0], tableAt + 12 * b[11], 'the streams follow the 12-byte ADPCM entries');
  let end = offs[0];
  offs.forEach((o, i) => {
    assert.equal(o, end, `stream ${i} starts where the one before ends`);
    const s = stream(b, i);
    assert.equal(s.at(-1), 0xff);
    end = o + s.length;
  });
  const dataAt = be32(b, tableAt), dataLen = be32(b, tableAt + 4);
  assert.equal(dataAt, end + (end & 1), 'ADPCM data on a word');
  assert.deepEqual([b[tableAt + 8], b[tableAt + 9]], [2, 2], 'rate code 2 (15,625 Hz), priority 2');
  assert.deepEqual([...b.subarray(dataAt + dataLen - 16, dataAt + dataLen)], Array(16).fill(0x08));
  const hatAt = be32(b, tableAt + 12), hatLen = be32(b, tableAt + 16);
  assert.equal(hatAt, dataAt + dataLen + (dataLen & 1), 'the next sample on a word');
  assert.deepEqual([b[tableAt + 20], b[tableAt + 21]], [2, 1]);
  assert.equal(b.length, hatAt + hatLen + (hatLen & 1), 'the file ends on a word');
  assert.equal(b.length % 2, 0);
});

test('a song: patches, notes, volumes, cuts and ADPCM drums', () => {
  const r = compileOpm(song([
    { 0: { note: 'A-5', instrument: 0, vol: 'v32', fx: 'X10' }, 4: { note: '^^' } },
    { 0: { note: 'E-3', instrument: 1 }, 8: { note: '==' } },
    { 0: { note: 'C-5', instrument: 2 }, 2: { note: 'C-5', instrument: 3 } },
    { 0: { note: 'C-5', instrument: 3 } },
  ]));
  const b = r.hbo;
  assert.deepEqual([b[8], b[9], b[10], b[11], b[12]], [2, 1, 2, 2, 178]);
  assert.equal(r.ticks, 97, '96 and one silent tick first: two channels load a patch on the first tick (hbo-stagger.js)');
  const p = opmPitch(440);
  assert.deepEqual(stream(b, 1).slice(0, 11), [0, 0xfe, 0x85, 0x40, 0x84, 0, 0x83, 8, 0x80, p >> 8, p & 255],
    'the silent tick, the loop mark (the song loops to its start), pan, patch, volume, note');
  assert.deepEqual(stream(b, 1).slice(11, 15), [23, 0x83, 127, 0x82], 'four rows later: a cut');
  assert.deepEqual(stream(b, 2).slice(0, 4), [0x84, 1, 0, 0xfe], 'the bass\'s patch in the silent tick, before the loop mark');
  assert.deepEqual(of(events(b, 2), 0x82).map((e) => e[0]), [49], 'a key off eight rows on');
  const pcm = stream(b, 3);
  assert.deepEqual(pcm.slice(2, 4), [0x87, 0], 'the kick wins the first tick (priority 2 over the hat)');
  assert.deepEqual(pcm.slice(4, 7), [11, 0x87, 1], 'the hat two rows on: the kick has ended');
  assert.ok(warned(r, /same tick/));
  assert.ok(warned(r, /hard/));
  assert.match(report(r), /^\d+ bytes: 2 FM channels \+ ADPCM, 2 patches, 2 ADPCM samples, 97 ticks \(1\.9 s\), loop at 1, timer B \$b2 \(50\.08 Hz\)\nnot carried over/);
});

test('samples that share a patch share one table entry; a sample nothing plays needs no x68k', () => {
  const plain = { name: 'pc only', synth: { wave: 'sine' } };
  const r = compileOpm({ ...song([{ 0: { note: 'C-5', instrument: 0 }, 4: { note: 'C-5', instrument: 1 } }]),
    samples: [lead, { ...lead, name: 'lead again' }, plain] });
  assert.equal(r.patches, 1);
  assert.deepEqual(of(events(r.hbo, 1), 0x84).map((e) => e[2]), [0], 'one load: the second sample is the same patch');
});

// ---------- effects ----------
test('effects: J, H, E/F (normal, fine, extra fine), G and Q as per-tick pitch and note events', () => {
  const at = (r) => 6 * r, P = (n) => opmPitch(noteHz(n));
  const r = compileOpm(song([{
    0: { note: 'C-5', instrument: 0, fx: 'J47' }, 1: { fx: 'J00' },
    2: { note: 'C-5', instrument: 0, fx: 'H4F' },
    3: { note: 'C-5', instrument: 0, fx: 'F08' }, 4: { fx: 'FF4' }, 5: { fx: 'FE8' }, 6: { fx: 'E00' },
    7: { note: 'C-5', instrument: 0 }, 8: { note: 'E-5', fx: 'G10' }, 9: { fx: 'G00' },
    10: { note: 'C-5', instrument: 0, vol: 'v64', fx: 'Q42' }, 11: { fx: 'Q42' }, 12: { note: '^^' },
  }]));
  const ev = events(r.hbo, 1), pitchAt = (t) => ev.filter((e) => e[0] === t && (e[1] === 0x80 || e[1] === 0x81)).at(-1)?.[2];
  const c5 = P('C-5');
  // J47 then J00 (recalled): note, +4, +7 each row from the row's tick 0
  assert.deepEqual([0, 1, 2, 3, 4, 5, 6, 7, 8].map((t) => pitchAt(t) - c5), [0, 256, 448, 0, 256, 448, 0, 256, 448]);
  // H4F: 16 of 256 a tick, from tick 0; peak 15/16 semitone (60 units)
  const vib = [1, 2, 3, 4].map((k) => pitchAt(at(2) + k - 1) - c5);
  assert.deepEqual(vib, [1, 2, 3, 4].map((k) => Math.round(60 * Math.sin(2 * Math.PI * 16 * k / 256))));
  assert.equal(pitchAt(at(3)), c5, 'a new note: the vibrato is gone');
  // F08: 8/16 semitone (32 units) on ticks 1-5; FF4: +16 on tick 0; FE8: +8 on tick 0; E00 recalls FE8 (memory shared): -8
  assert.deepEqual([1, 5].map((k) => pitchAt(at(3) + k) - c5), [32, 160]);
  assert.equal(pitchAt(at(4)) - c5, 176);
  assert.equal(pitchAt(at(5)) - c5, 184);
  assert.equal(pitchAt(at(6)) - c5, 176);
  // G10 to E-5 (256 units up) without a new key on: 64 units a tick from tick 1, there by tick 4; G00 goes no further
  assert.ok(!ev.some((e) => e[0] === at(8) && e[1] === 0x80), 'the glide note is not played anew');
  assert.deepEqual([1, 4].map((k) => pitchAt(at(8) + k) - c5), [64, 256]);
  assert.equal(P('E-5') - c5, 256);
  assert.ok(!ev.some((e) => e[0] > at(8) + 4 && e[0] < at(10) && e[1] === 0x81), 'at the target: no more pitch events');
  // Q42: retrigger every 2 ticks, through the next Q row, 8 quieter each time; the note restarts the count
  const notes = ev.filter((e) => e[1] === 0x80 && e[0] >= at(10) && e[0] < at(12)).map((e) => e[0] - at(10));
  assert.deepEqual(notes, [0, 2, 4, 6, 8, 10]);
  const vols = ev.filter((e) => e[1] === 0x83 && e[0] > at(10) && e[0] < at(12)).map((e) => e[2]);
  assert.deepEqual(vols, [56, 48, 40, 32, 24].map(attenuation));
  assert.ok(!warned(r, /not carried/), [...r.warnings.keys()].join('; '));
});

test('effects: Q retriggers ADPCM drums; pitch effects on drums are reported', () => {
  const r = compileOpm(song([{ 0: { note: 'C-5', instrument: 2, fx: 'Q03' }, 1: { fx: 'Q03' }, 2: { fx: 'J47' } }]));
  assert.equal(r.fm, 0, 'drums alone: no FM stream');
  assert.deepEqual(of(events(r.hbo, 1), 0x87).map((e) => e[0]), [0, 3, 6, 9]);
  assert.ok(warned(r, /pitch effects on ADPCM/));
});

test('effects the format has no event for are counted in the report and dropped', () => {
  const r = compileOpm(song([{ 0: { note: 'C-5', instrument: 0, vol: 'p32', fx: 'D04' }, 1: { fx: 'D04' }, 2: { fx: 'SB1' }, 3: { fx: 'T10' } }],
    { channelpan: [16] }));
  assert.equal(r.warnings.get('effect D (not carried)'), 2);
  assert.equal(r.warnings.get('effect SB (not carried)'), 1);
  assert.ok(warned(r, /volume column p \(only vNN\)/));
  assert.ok(warned(r, /tempo slides/));
  assert.ok(warned(r, /^channelpan/));
  assert.match(report(r), /not carried over \/ approximated:\n(?: {2}\d+ x .+\n?)+$/);
  assert.deepEqual(events(r.hbo, 1).map((e) => e[1]), [0xfe, 0x84, 0x83, 0x80], 'the note itself plays');
});

test('speed (Axx) becomes waits and tempo (Txx) a timer B value in the control stream', () => {
  const r = compileOpm({ bpm: 125, ticks: 6, samples: [lead], order: [0], patterns: [pattern(8, [{
    0: { note: 'C-5', instrument: 0 }, 2: { note: 'D-5', fx: 'A03' }, 4: { note: 'E-5', fx: 'T96' }, 6: { note: 'F-5' } }])] });
  assert.deepEqual(of(events(r.hbo, 1), 0x80).map((e) => e[0]), [0, 12, 18, 24], 'rows of 6 ticks, then of 3');
  assert.equal(r.ticks, 30);
  assert.deepEqual(events(r.hbo, 0), [[0, 0xfe, null], [0, 0x86, 178], [18, 0x86, 191]],
    'the loop\'s tempo (125: the song ends at 150), then 150 BPM = 60 Hz: NB 191');
  assert.equal(r.nb, 178, 'the header holds the first tempo');
  assert.ok(Math.abs(r.seconds - (18 / 50.08 + 12 / 60.1)) < 0.01, `${r.seconds} s`);
});

// ---------- the loop and the end ----------
test('loop: the last order wraps to the first, and every stream marks tick 0', () => {
  const r = compileOpm({ bpm: 125, ticks: 6, samples: [lead], order: [0, 1],
    patterns: [pattern(4, leadNotes()), pattern(4, leadNotes())] });
  assert.equal(be16(r.hbo, 6), 1);
  assert.equal(r.loopTick, 0);
  for (let i = 0; i < r.streams; i++) assert.deepEqual(of(events(r.hbo, i), 0xfe), [[0, 0xfe, null]], `stream ${i}`);
});

test('loop: a jump back (Bxx) loops to the order it names, a break (Cxx) to its row', () => {
  const r = compileOpm({ bpm: 125, ticks: 6, samples: [lead], order: [0, 1, 2],
    patterns: [pattern(4, leadNotes()), pattern(4, leadNotes()), pattern(4, leadNotes('B01'))] });
  assert.equal(r.loopTick, 24, 'order 1 starts at tick 24');
  assert.equal(r.ticks, 72);
  for (let i = 0; i < r.streams; i++) assert.deepEqual(of(events(r.hbo, i), 0xfe).map((e) => e[0]), [24], `stream ${i}`);
  const notes = of(events(r.hbo, 1), 0x80).map((e) => e[0]);
  assert.deepEqual(notes, [0, 12, 24, 36, 48, 60]);
  // B01 with C02 on the same row: order 1 is entered at row 2, a path entry of its own
  const c = compileOpm({ bpm: 125, ticks: 6, samples: [lead], order: [0, 1],
    patterns: [pattern(4, leadNotes()), pattern(4, [{ 0: { note: 'C-5', instrument: 0 }, 3: { fx: 'B01' } }, { 3: { fx: 'C02' } }])] });
  assert.deepEqual(c.orders, [{ order: 0, row: 0, tick: 0 }, { order: 1, row: 0, tick: 24 }, { order: 1, row: 2, tick: 48 }]);
  assert.equal(c.loopTick, 48);
  assert.equal(c.ticks, 60);
});

test('loop: the jump back finds the tempo the loop point was first played at', () => {
  const r = compileOpm({ bpm: 125, ticks: 6, samples: [lead], order: [0, 1],
    patterns: [pattern(4, leadNotes()), pattern(4, [{ 0: { note: 'C-5', instrument: 0, fx: 'T96' } }])] });
  assert.deepEqual(events(r.hbo, 0), [[0, 0xfe, null], [0, 0x86, 178], [24, 0x86, 191]]);
  const same = compileOpm({ bpm: 125, ticks: 6, samples: [lead], order: [0, 1],
    patterns: [pattern(4, leadNotes()), pattern(4, leadNotes())] });
  assert.deepEqual(events(same.hbo, 0), [[0, 0xfe, null]], 'one tempo: nothing to restate');
});

test('end: a jump past the order list ends the song, as in IT: no loop flag, no loop mark', () => {
  const r = compileOpm({ bpm: 125, ticks: 6, samples: [lead], order: [0, 1],
    patterns: [pattern(4, leadNotes()), pattern(4, leadNotes('B02'))] });
  assert.equal(be16(r.hbo, 6), 0);
  assert.equal(r.loopTick, null);
  assert.equal(r.ticks, 48);
  for (let i = 0; i < r.streams; i++) {
    assert.deepEqual(of(events(r.hbo, i), 0xfe), [], `stream ${i}`);
    assert.equal(stream(r.hbo, i).at(-1), 0xff);
  }
  assert.match(report(r), /48 ticks \(1\.0 s\), plays once, timer B/);
  // the rightmost jump on the row decides, as in IT
  const back = compileOpm({ bpm: 125, ticks: 6, samples: [lead], order: [0],
    patterns: [pattern(4, [{ 0: { note: 'C-5', instrument: 0 }, 3: { fx: 'B05' } }, { 3: { fx: 'B00' } }])] });
  assert.equal(back.loopTick, 0);
});

test('end: x68kLoop false plays any song once; a value that is not true or false is refused', () => {
  const s = { bpm: 125, ticks: 6, samples: [lead], order: [0], patterns: [pattern(4, leadNotes())] };
  assert.equal(compileOpm(s).loopTick, 0);
  const once = compileOpm({ ...s, x68kLoop: false });
  assert.equal(be16(once.hbo, 6), 0);
  assert.equal(once.loopTick, null);
  assert.deepEqual(of(events(once.hbo, 1), 0xfe), []);
  assert.equal(compileOpm({ ...s, x68kLoop: true }).loopTick, 0);
  assert.throws(() => compileOpm({ ...s, x68kLoop: 'no' }), /x68kLoop must be true or false/);
});

// ---------- --orders ----------
test('orders: a two-order song with speed 6 and 4 rows a pattern lists ticks 0 and 24', () => {
  const r = compileOpm({ bpm: 125, ticks: 6, samples: [lead], order: [0, 1],
    patterns: [pattern(4, leadNotes()), pattern(4, leadNotes())] });
  assert.deepEqual(r.orders, [{ order: 0, row: 0, tick: 0 }, { order: 1, row: 0, tick: 24 }]);
  assert.equal(r.ticks, 48);
  assert.deepEqual(ordersDocument(r), { ticks: 48, loop: 0, streams: 2, channels: [1], orders: r.orders });
});

test('orders: a Bxx jump back to order 0 ends the path (loop tick 0)', () => {
  const r = compileOpm({ bpm: 125, ticks: 6, samples: [lead], order: [0, 1, 2],
    patterns: [pattern(4, leadNotes()), pattern(4, leadNotes('B00')), pattern(4, leadNotes())] });
  assert.deepEqual(r.orders.map((o) => [o.order, o.tick]), [[0, 0], [1, 24]], 'order 2 is never played');
  assert.equal(r.loopTick, 0);
});

test('orders: the ticks are the streams\' ticks, after the silent ticks a song starts with for its patches', () => {
  const two = [{ 0: { note: 'C-5', instrument: 0 } }, { 0: { note: 'C-3', instrument: 1 } }];
  const r = compileOpm({ bpm: 125, ticks: 6, samples: [lead, bass], order: [0, 1],
    patterns: [pattern(4, two), pattern(4, two)] });
  assert.equal(r.staggered.preroll, 1, 'two channels load a patch on the first tick');
  assert.deepEqual(r.orders.map((o) => o.tick), [1, 25]);
  assert.equal(r.loopTick, 1);
});

test('orders: the channel map gives each channel its stream; a channel that plays nothing has none', () => {
  // channel 0's only note is in a pattern no order plays; channel 1 sets its instrument on a row of its own, then
  // plays a note without one
  const s = { bpm: 125, ticks: 6, samples: [lead, bass], order: [0],
    patterns: [pattern(4, [{}, { 0: { instrument: 1 }, 1: { note: 'C-3' } }]), pattern(4, [{ 0: { note: 'C-5', instrument: 0 } }, {}])] };
  const r = compileOpm(s);
  assert.equal(r.fm, 1);
  assert.deepEqual(r.channels, [null, 1]);
  assert.deepEqual(of(events(r.hbo, 1), 0x84), [[6, 0x84, 1]], 'the note plays the instrument the row before set: the bass');
  // the ADPCM stream comes after the FM ones, every ADPCM channel on it; a channel of song-wide effects plays nothing
  const d = compileOpm({ bpm: 125, ticks: 6, samples: [lead, kick, hat], order: [0], patterns: [pattern(4, [
    { 0: { note: 'C-5', instrument: 1 } }, { 0: { note: 'C-5', instrument: 0 } }, { 2: { note: 'C-5', instrument: 2 } }, { 3: { fx: 'A04' } }])] });
  assert.deepEqual(d.channels, [2, 1, 2, null]);
});

// ---------- the channel budget ----------
const wide = (n) => ({ bpm: 125, ticks: 6, samples: [lead], order: [0],
  patterns: [pattern(4, Array.from({ length: n }, (_, c) => ({ [c % 4]: { note: 'C-5', instrument: 0 } })))] });

test('reserve: eight FM channels by default; --reserve N leaves the last N to the program', () => {
  const eight = compileOpm(wide(8));
  assert.equal(eight.hbo[8], 8);
  assert.equal(eight.streams, 9);
  assert.equal(compileOpm(wide(7), { reserve: 1 }).hbo[8], 7);
  assert.equal(compileOpm(wide(6), { reserve: 2 }).hbo[8], 6);
  assert.throws(() => compileOpm(wide(9)), /9 FM channels; the YM2151 has 8: arrange for at most 8/);
  assert.throws(() => compileOpm(wide(8), { reserve: 1 }), /8 FM channels; with 1 reserved the YM2151 has 7: arrange for at most 7/);
  assert.throws(() => compileOpm(wide(7), { reserve: 2 }), /arrange for at most 6/);
  assert.throws(() => compileOpm(wide(1), { reserve: 3 }), /reserve must be an integer 0\.\.2/);
  assert.match(report(compileOpm(wide(6), { reserve: 2 })), /6 FM channels \(2 reserved\)/);
  // reserving changes the limit, not the bytes
  assert.deepEqual(compileOpm(wide(6), { reserve: 2 }).hbo, compileOpm(wide(6)).hbo);
});

// ---------- the x68k field and the song's settings ----------
test('x68k extras: chorus detunes the carriers, am and pm set the LFO\'s reach', () => {
  const patchOf = (x68k) => {
    const r = compileOpm({ bpm: 125, ticks: 6, samples: [{ name: 's', synth: { wave: 'sine' }, x68k }], order: [0],
      patterns: [pattern(4, [{ 0: { note: 'C-5', instrument: 0 } }])] });
    return r.hbo.subarray(be32(r.hbo, 14), be32(r.hbo, 14) + 28);
  };
  assert.deepEqual([...patchOf({ opm: 'organ' })], [...encodePatch('organ')]);
  assert.deepEqual([...patchOf({ opm: 'organ', chorus: true }).subarray(4, 8)], [0x31, 0x72, 0x34, 0x78], 'DT1 3, 7, 3, 7 on four carriers');
  const am = patchOf({ opm: 'saw-bass', am: 2 });
  assert.equal(am[1], 0x02, 'AMS 2');
  assert.deepEqual([...am.subarray(16, 20)], [0x86, 0x84, 8, 3], 'AMS-EN on the modulators M1 and M2 only');
  assert.equal(patchOf({ opm: 'saw-bass', pm: 3 })[1], 0x30, 'PMS 3');
  for (const [x68k, message] of [[{ opm: 'organ', chorus: 1 }, /chorus must be true or false/], [{ opm: 'organ', am: 4 }, /x68k\.am must be an integer 0\.\.3/],
    [{ opm: 'organ', pm: 8 }, /x68k\.pm must be an integer 0\.\.7/]]) assert.throws(() => patchOf(x68k), message);
});

test('x68k note, sweep, gate and att: a drum\'s own pitch, its pitch drop, its length and its level', () => {
  const drum = (x68k) => ({ name: 'drum', synth: { wave: 'kick' }, x68k });
  const r = compileOpm({ bpm: 125, ticks: 6, order: [0], x68kAtt: 4,
    samples: [drum({ opm: 'kick', note: 'C-3', sweep: [12, 4] }), drum({ opm: 'hat', note: 'C-7', gate: 3, att: -3 }), drum({ opm: 'snare', att: -9 })],
    patterns: [pattern(8, [{ 0: { note: 'C-5', instrument: 0 }, 2: { note: 'C-5', instrument: 1 }, 4: { note: 'C-5', instrument: 2, vol: 'v32' } }])] });
  const ev = events(r.hbo, 1), c3 = opmPitch(noteHz('C-3'));
  assert.deepEqual(ev.filter((e) => e[0] < 6 && (e[1] === 0x80 || e[1] === 0x81)).map((e) => [e[0], e[1], e[2] - c3]),
    [[0, 0x80, 768], [1, 0x81, 432], [2, 0x81, 192], [3, 0x81, 48], [4, 0x81, 0]], 'C-5 plays C-3, from an octave above, steeply first');
  assert.deepEqual(ev.filter((e) => e[0] >= 12 && e[0] < 24 && e[1] !== 0x84), [[12, 0x83, 1], [12, 0x80, opmPitch(noteHz('C-7'))], [15, 0x82, null]],
    'the hat: the song\'s 4 steps and its own -3, at C-7, keyed off 3 ticks on');
  assert.deepEqual(of(ev, 0x83).map((e) => e[2]), [4, 1, 3], 'v32 is 8 steps, with 4 and -9: 3; never below 0');
  for (const [x68k, message] of [[{ opm: 'kick', note: 'C3' }, /x68k\.note must be a note/], [{ opm: 'kick', gate: 0 }, /x68k\.gate must be ticks/],
    [{ opm: 'kick', sweep: [12] }, /x68k\.sweep must be \[semitones, ticks\]/], [{ opm: 'kick', att: 1.5 }, /x68k\.att must be an integer/]])
    assert.throws(() => compileOpm({ bpm: 125, ticks: 6, order: [0], samples: [drum(x68k)], patterns: [pattern(4, [{ 0: { note: 'C-5', instrument: 0 } }])] }), message);
});

test('song settings: x68kAtt lowers every channel, x68kPan sets how far off centre is a side, x68kLfo makes version 2', () => {
  const s = (extra) => ({ bpm: 125, ticks: 6, samples: [lead], order: [0], ...extra,
    patterns: [pattern(4, [{ 0: { note: 'C-5', instrument: 0, fx: 'X60' }, 1: { fx: 'X00' }, 2: { fx: 'XFF' }, 3: { fx: 'X80' } }])] });
  const pans = (r) => of(events(r.hbo, 1), 0x85).map((e) => e[2]);
  assert.deepEqual(pans(compileOpm(s())), [0xc0, 0x40, 0x80, 0xc0], 'only hard pans leave the centre');
  assert.deepEqual(pans(compileOpm(s({ x68kPan: 0x20 }))), [0x40, 0x80, 0xc0], 'X60 is 32 off centre: left now');
  assert.deepEqual(of(events(compileOpm(s({ x68kAtt: 10 })).hbo, 1), 0x83).map((e) => e[2]), [10]);
  const plain = compileOpm(s()), lfo = compileOpm(s({ x68kLfo: { lfrq: 196, amd: 64, pmd: 3, wave: 2 } }));
  assert.equal(be16(plain.hbo, 4), 1);
  assert.equal(be16(lfo.hbo, 4), 2, 'version 2: the song sets the LFO');
  assert.deepEqual(events(lfo.hbo, 0), [[0, 0xfe, null], [0, 0x89, [196, 64, 3, 2]]]);
  for (const [extra, message] of [[{ x68kAtt: 'loud' }, /x68kAtt must be an integer/], [{ x68kPan: 0 }, /x68kPan must be an integer 1\.\.128/],
    [{ x68kLfo: 3 }, /x68kLfo must be an object/], [{ x68kLfo: { lfrq: 256 } }, /x68kLfo\.lfrq must be an integer 0\.\.255/]])
    assert.throws(() => compileOpm(s(extra)), message);
});

test('the validator takes the fields the exporter reads, and still refuses what it refused', () => {
  const s = { bpm: 125, ticks: 6, order: [0], x68kAtt: 4, x68kPan: 36, x68kLfo: { lfrq: 196, amd: 64, pmd: 3, wave: 2 }, x68kLoop: false,
    samples: [{ name: 'lead', synth: { wave: 'square' }, x68k: { opm: 'pulse-lead', chorus: true, am: 2, att: -3 } },
      { name: 'kick', synth: { wave: 'kick' }, x68k: { adpcm: { rate: 15625, priority: 1 } } }],
    patterns: [pattern(4, [{ 0: { note: 'C-5', instrument: 0 } }, { 0: { note: 'C-5', instrument: 1 } }])] };
  assert.deepEqual(validateSong(s), []);
  assert.equal(compileOpm(s).fm, 1);
  // an x68k field does not stand in for the sample itself
  assert.match(validateSong({ ...s, samples: [{ name: 'lead', x68k: { opm: 'pulse-lead' } }] })[0], /choose exactly one of synth, file/);
  assert.throws(() => compileOpm({ ...s, samples: [{ name: 'lead', x68k: { opm: 'pulse-lead' } }] }), /Invalid song:\nsamples\[0\]/);
});

// ---------- what it refuses ----------
test('songs the X68000 cannot play are refused with a message that says where', () => {
  const one = (channels, extra = {}) => ({ bpm: 125, ticks: 6, samples: [lead, bass, kick], order: [0], patterns: [pattern(8, channels)], ...extra });
  const plain = { name: 'plain', synth: { wave: 'sine' } };
  const long = { ...kick, channels: [Array.from({ length: 70000 }, (_, i) => Math.sin(i))] };
  const sid = { title: 's', sid: {}, samples: [{ name: 'i', sid: { adsr: [0, 0, 15, 0], wave: ['pulse'] } }], order: [0], patterns: [pattern(4, [{ 0: { note: 'C-5', instrument: 0 } }])] };
  for (const [what, bad, message] of [
    ['FM and ADPCM on one channel', one([{ 0: { note: 'C-5', instrument: 0 }, 4: { note: 'C-5', instrument: 2 } }]), /order 0 row 4 channel 0: channel 0 plays both FM and ADPCM samples; split it/],
    ['no x68k at all', { ...one([{ 0: { note: 'C-5', instrument: 0 } }]), samples: [plain] }, /no sample has an x68k field/],
    ['a played sample without x68k', { ...one([{}, { 2: { note: 'C-5', instrument: 1 } }]), samples: [lead, plain] }, /order 0 row 2 channel 1: sample 1 \(plain\) has no x68k\.opm or x68k\.adpcm/],
    ['a note before an instrument', one([{ 1: { note: 'C-5' } }]), /order 0 row 1 channel 0: a note before the channel has an instrument/],
    ['nothing to play', one([{ 0: { fx: 'A03' } }]), /no notes to play/],
    ['too much ADPCM', { ...one([{ 0: { note: 'C-5', instrument: 1 } }]), samples: [lead, long] }, /samples\[1\] \(kick\): \d+ bytes of ADPCM; one DMA transfer holds 65,535/],
    ['a note below the chip', one([{ 0: { note: 'C-0', instrument: 0 } }]), /order 0 row 0 channel 0: C-0 \(sample 0\) is outside the OPM's eight octaves/],
    ['a tempo timer B cannot time', one([{ 0: { note: 'C-5', instrument: 0 } }], { bpm: 32 }), /tick rate 12\.80 Hz is outside timer B's range/],
    ['x68k that is not an object', { ...one([{ 0: { note: 'C-5', instrument: 0 } }]), samples: [{ ...lead, x68k: 'pulse-lead' }] }, /samples\[0\] \(lead\): x68k must be an object/],
    ['both opm and adpcm', { ...one([{ 0: { note: 'C-5', instrument: 0 } }]), samples: [{ ...lead, x68k: { opm: 'organ', adpcm: {} } }] }, /exactly one of opm and adpcm/],
    ['neither', { ...one([{ 0: { note: 'C-5', instrument: 0 } }]), samples: [{ ...lead, x68k: {} }] }, /exactly one of opm and adpcm/],
    ['an ADPCM rate the chip has not', { ...one([{ 0: { note: 'C-5', instrument: 0 } }]), samples: [{ ...kick, x68k: { adpcm: { rate: 22050 } } }] }, /ADPCM rate 22050: use 7812, 10416 or 15625 Hz/],
    ['a SID song', sid, /sid instruments play only through tools\/json2sid\.js/],
    ['not a song', { samples: 3 }, /Invalid song/],
  ]) {
    assert.throws(() => compileOpm(bad), (e) => { assert.ok(e instanceof Error && !(e instanceof TypeError), `${what}: ${e.stack}`); assert.match(e.message, message, what); return true; });
  }
});

test('an ADPCM sample read from a file needs the command\'s resolver; a synth sample does not', () => {
  const s = (sample) => ({ bpm: 125, ticks: 6, samples: [sample], order: [0], patterns: [pattern(4, [{ 0: { note: 'C-5', instrument: 0 } }])] });
  const file = { name: 'clap', file: 'samples/clap.wav', x68k: { adpcm: {} } };
  assert.throws(() => compileOpm(s(file)), /samples\[0\] \(clap\): an ADPCM sample read from a file needs a sample resolver/);
  const tone = { name: 'clap', samplerate: 15625, channels: [Array.from({ length: 100 }, (_, i) => Math.sin(i))] };
  const viaResolver = compileOpm(s(file), { resolveSample: () => tone });
  assert.equal(viaResolver.samples, 1);
  assert.equal(be32(viaResolver.hbo, be32(viaResolver.hbo, 18) + 4), 50 + 16, '100 samples: 50 bytes and the 16 of the tail');
  const synth = compileOpm(s({ name: 'kick', synth: { wave: 'kick' }, x68k: { adpcm: { rate: 7812 } } }));
  assert.equal(synth.hbo[be32(synth.hbo, 18) + 8], 0, 'rate code 0: 7,812 Hz');
});

// ---------- the command ----------
const run = (args, opts = {}) => spawnSync(process.execPath, [CLI, ...args], { encoding: 'utf8', ...opts });
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'cozy-json2opm-'));

test('the fixture song exports: four FM channels that loop, with nothing dropped', () => {
  const r = compileOpm(JSON.parse(fs.readFileSync(FIXTURE, 'utf8')));
  assert.deepEqual([r.fm, r.pcm, r.patches, r.reserve], [4, false, 6, 0]);
  assert.equal(r.loopTick, r.staggered.preroll, 'it loops to its first row');
  assert.deepEqual([...r.warnings.keys()], ['3 silent ticks at the start for the first patches']);
  assert.ok(Math.abs(r.seconds - 64 * 6 / 52.79) < 0.1, `${r.seconds} s`);
});

test('json2opm writes the file and a report, to build/ under the working directory by default', () => {
  const dir = tmp();
  try {
    const r = run([FIXTURE], { cwd: dir });
    assert.equal(r.status, 0, r.stderr);
    const out = path.join(fs.realpathSync(dir), 'build', 'x68k_paper_kite.hbo');
    assert.equal(r.stdout.split('\n')[0], out);
    assert.match(r.stdout, /bytes: 4 FM channels, 6 patches, 0 ADPCM samples, 387 ticks \(7\.3 s\), loop at 3, timer B \$b6 \(52\.79 Hz\)/);
    assert.deepEqual(new Uint8Array(fs.readFileSync(out)), compileOpm(JSON.parse(fs.readFileSync(FIXTURE, 'utf8'))).hbo);
    assert.deepEqual(fs.readdirSync(path.join(dir, 'build')), ['x68k_paper_kite.hbo']);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('json2opm --orders: the .hbo is byte-identical with and without it', () => {
  const dir = tmp();
  try {
    const songFile = path.join(dir, 'two.json');
    fs.writeFileSync(songFile, JSON.stringify({ title: 'two', bpm: 125, ticks: 6, samples: [lead], order: [0, 1],
      patterns: [pattern(4, leadNotes()), pattern(4, leadNotes())] }));
    assert.equal(run([songFile, path.join(dir, 'a.hbo')]).status, 0);
    assert.equal(run([songFile, path.join(dir, 'b.hbo'), '--orders', path.join(dir, 'sub', 'b.orders.json')]).status, 0);
    assert.deepEqual(fs.readFileSync(path.join(dir, 'b.hbo')), fs.readFileSync(path.join(dir, 'a.hbo')));
    const want = { ticks: 48, loop: 0, streams: 2, channels: [1],
      orders: [{ order: 0, row: 0, tick: 0 }, { order: 1, row: 0, tick: 24 }] };
    assert.equal(fs.readFileSync(path.join(dir, 'sub', 'b.orders.json'), 'utf8'), JSON.stringify(want, null, 2) + '\n', 'two-space JSON, keys in that order');
    assert.ok(!fs.existsSync(path.join(dir, 'a.orders.json')));
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('json2opm --reserve: a song too wide for what is left fails with the count, and writes nothing', () => {
  const dir = tmp();
  try {
    const songFile = path.join(dir, 'wide.json');
    fs.writeFileSync(songFile, JSON.stringify(wide(7)));
    const ok = run([songFile, path.join(dir, 'seven.hbo'), '--reserve', '1']);
    assert.equal(ok.status, 0, ok.stderr);
    assert.match(ok.stdout, /7 FM channels \(1 reserved\)/);
    const r = run([songFile, path.join(dir, 'six.hbo'), '--reserve', '2']);
    assert.equal(r.status, 1);
    assert.equal(r.stderr, '7 FM channels; with 2 reserved the YM2151 has 6: arrange for at most 6\n');
    assert.ok(!fs.existsSync(path.join(dir, 'six.hbo')));
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('json2opm fails with one line, not a stack trace, on a song it cannot export or read', () => {
  const dir = tmp();
  try {
    const out = path.join(dir, 'x.hbo');
    const cases = [
      [[path.join(ROOT, 'songs', 'demo.json'), out], /^no sample has an x68k field: /],
      [[path.join(ROOT, 'tests', 'fixtures', 'sid_hedgerow_reel.json'), out], /^Invalid song:\nsamples\[0\]: sid instruments play only through/],
      [[path.join(dir, 'missing.json'), out], /^ENOENT: no such file or directory/],
      [[FIXTURE, FIXTURE], /^refusing to overwrite the input /],
      [[FIXTURE, out, '--orders', out], /^refusing to write .* they are the same file/],
    ];
    fs.writeFileSync(path.join(dir, 'broken.json'), '{ "samples": [');
    cases.push([[path.join(dir, 'broken.json'), out], /JSON/]);
    for (const [args, message] of cases) {
      const r = run(args);
      assert.equal(r.status, 1, `${args.join(' ')}: ${r.stdout}`);
      assert.match(r.stderr, message);
      assert.doesNotMatch(r.stderr, /\n\s+at .+:\d+:\d+/, 'no stack trace');
      assert.ok(!fs.existsSync(out), 'nothing written');
    }
    assert.equal(JSON.parse(fs.readFileSync(FIXTURE, 'utf8')).title, 'Paper Kite (X68000)', 'the fixture is untouched');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
