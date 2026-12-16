// Regressions from the 2026-11-10 audit of the SID toolchain (findings S2-S8).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { compileSid } from '../tools/sid-compile.js';
import { readDriver } from '../tools/json2sid.js';
import { frequencyTable, noteNumber } from '../tools/sid-data.js';
import { loadCrsid, loadTune, playFrames, playSfx } from '../tools/sid-run.js';
import { analyzeSongCore } from '../tools/analysis-core.js';
import { admitSong } from '../tools/hosted/admit.js';

const driver = readDriver();
// A song by name: songs/<name>.json, or a test fixture in tests/fixtures/.
const load = (name) => JSON.parse(fs.readFileSync([`../songs/${name}.json`, `./fixtures/${name}.json`]
  .map((p) => new URL(p, import.meta.url)).find((u) => fs.existsSync(u)), 'utf8'));

test('an image that runs into the I/O area at $D000 is refused; one crossing $A000 warns', () => {
  const song = load('sid_hedgerow_reel'); // $F20 bytes
  assert.throws(() => compileSid(song, { driver, org: 0xc800 }), /\$D000/);
  assert.throws(() => compileSid(song, { driver, org: 0xd000 }), /\$D000/);
  const under = compileSid(song, { driver, org: 0x9800 });
  assert.match([...under.warnings.keys()].join('\n'), /\$A000/);
  for (const org of [0x1000, 0xa000, 0xe000]) {
    assert.doesNotMatch([...compileSid(song, { driver, org }).warnings.keys()].join('\n'), /\$A000|\$D000/, `org $${org.toString(16)}`);
  }
});

const FREQ = (() => { const t = frequencyTable(); return t.lo.map((lo, i) => lo | (t.hi[i] << 8)); })();
const freqOf = (name) => FREQ[noteNumber(name) - 12];
const PAL_FPS = 985248 / 19656;
const freq0 = (frame) => frame.regs[0] | (frame.regs[1] << 8);
// One voice, a pulse with sustain; `rows` and `ch0` the first channel's cells.
const oneVoice = (rows, ch0, extra = {}) => ({
  title: 'audit', bpm: 125, ticks: 6, sid: {}, order: [0], ...extra,
  samples: [{ name: 'pulse', sid: { adsr: [0, 0, 15, 0], wave: ['pulse'], pulse: { width: 2048 } } }],
  patterns: [{ rows, channels: [ch0, {}, {}] }],
});
async function play(song, frames) {
  const r = compileSid(song, { driver });
  const w = await loadCrsid();
  loadTune(w, r.psid);
  return { r, frames: playFrames(w, r.org, frames) };
}

test('sid.speed overrides A and T: the compiler emits no speed command and the analysis agrees', async () => {
  const song = oneVoice(64, { 0: { note: 'C-5', instrument: 0, fx: 'AFF' }, 4: { note: 'D-5', fx: 'T20' } });
  song.sid.speed = 2;
  const { r, frames } = await play(song, 12);
  const data = r.prg.slice(2 + r.symbols.get('vars_end') - r.org);
  assert.ok(![...data].some((b, i) => b === 0xb6 && i < data.length - 2 && data[i + 1] === 255), 'no speed command');
  assert.deepEqual(r.stats.speed, [2, 2]);
  assert.match([...r.warnings.keys()].join('\n'), /sid\.speed/);
  // Row 4 at 2 frames a row starts at frame 8.
  assert.notEqual(freq0(frames[7]), freqOf('D-5'));
  assert.equal(freq0(frames[8]), freqOf('D-5'));
  const seconds = analyzeSongCore(song).metrics.seconds;
  assert.ok(Math.abs(seconds - (64 * 2) / PAL_FPS) < 0.005, `analysis ${seconds} s`);
});

test('a song without bpm compiles at 120 BPM, as the analysis and the IT writer assume', async () => {
  // 12 ticks at 120 BPM is 12.5 frames a row: 13 (at 125 BPM it would be 12).
  const song = oneVoice(8, { 0: { note: 'C-5', instrument: 0 }, 1: { note: 'D-5' } });
  delete song.bpm;
  song.ticks = 12;
  const { r, frames } = await play(song, 14);
  assert.deepEqual(r.stats.speed, [13, 13]);
  assert.match([...r.warnings.keys()].join('\n'), /12 ticks at 120 BPM/);
  assert.notEqual(freq0(frames[12]), freqOf('D-5'));
  assert.equal(freq0(frames[13]), freqOf('D-5'));
  const seconds = analyzeSongCore(song).metrics.seconds;
  assert.ok(Math.abs(seconds - (8 * 13) / PAL_FPS) < 0.005, `analysis ${seconds} s`);
});

test('a downward pulse sweep with min below 256 turns at the bottom without wrapping', async () => {
  const song = oneVoice(32, { 0: { note: 'C-4', instrument: 0 } });
  song.samples[0].sid.pulse = { width: 0x400, speed: -64, min: 0x80, max: 0x800 };
  const { r, frames } = await play(song, 32 * 6);
  const pw = frames.map((f) => f.regs[2] | ((f.regs[3] & 15) << 8));
  assert.ok(pw.every((w) => w < 0x900), `widths up to $${Math.max(...pw).toString(16)}`);
  assert.ok(Math.min(...pw) < 0x100, `turns at $${Math.min(...pw).toString(16)}`);
  assert.ok(pw.slice(30).some((w, i) => w > pw[30 + i - 1]), 'comes back up');
  assert.equal(r.warnings.size, 0);
  // A sweep starting under $100 turns safely when its first step stays at or above 0 ...
  const widths = async (pulse) => {
    song.samples[0].sid.pulse = pulse;
    const p = await play(song, 4);
    return { warned: [...p.r.warnings.keys()].some((m) => /wraps/.test(m)), pw: p.frames.map((f) => f.regs[2] | ((f.regs[3] & 15) << 8)) };
  };
  for (const pulse of [{ width: 0x40, speed: -16, min: 0, max: 0x800 }, { width: 0x10, speed: -16 }]) {
    const safe = await widths(pulse);
    assert.equal(safe.warned, false, JSON.stringify(pulse));
    assert.deepEqual(safe.pw, [0, 1, 2, 3].map((i) => pulse.width - 16 + 16 * i), JSON.stringify(pulse));
  }
  // ... and wraps to $Fxx for a frame when it goes below 0: only then does the compiler warn.
  const wrap = await widths({ width: 0x08, speed: -16 });
  assert.equal(wrap.warned, true);
  assert.deepEqual(wrap.pw, [0xff8, 0x008, 0x018, 0x028]);
});

test('rows are fetched on tick max(1, speed - max(1, hardRestart)), as FORMAT.md says', async () => {
  for (const [hardRestart, speed, tick] of [[0, 6, 5], [1, 6, 5], [2, 6, 4], [3, 6, 3], [3, 3, 1], [0, 2, 1], [2, 2, 1]]) {
    const song = oneVoice(4, { 0: { note: 'C-5', instrument: 0 } });
    Object.assign(song.sid, { hardRestart, speed });
    const r = compileSid(song, { driver });
    const w = await loadCrsid();
    loadTune(w, r.psid);
    assert.equal(w.crsid_peek(r.symbols.get('ftick')), tick, `hardRestart ${hardRestart}, speed ${speed}`);
  }
});

const gate0 = (frame) => frame.regs[4] & 1;
const G00 = (from, to) => Object.fromEntries([...Array(to - from)].map((_, i) => [from + i, { fx: 'G00' }]));

test('a bare G after a plain note has nowhere to slide: the note holds', async () => {
  const song = oneVoice(16, { 0: { note: 'C-5', instrument: 0 }, ...G00(3, 16), 2: { fx: 'G20' } });
  const { frames } = await play(song, 16 * 6);
  assert.deepEqual([...new Set(frames.map(freq0))], [freqOf('C-5')]);
  // After a portamento that arrived, a new plain note is the target too: a bare G leaves it.
  const after = oneVoice(16, { 0: { note: 'C-5', instrument: 0 }, 1: { note: 'E-5', fx: 'GFF' }, 4: { note: 'D-5' }, 5: { fx: 'G20' }, ...G00(6, 16) });
  const b = await play(after, 16 * 6);
  assert.deepEqual([...new Set(b.frames.slice(24).map(freq0))], [freqOf('D-5')]);
});

test('a bare G after a portamento cut short slides on to its target', async () => {
  const song = oneVoice(16, { 0: { note: 'C-4', instrument: 0 }, 1: { note: 'C-6', fx: 'G04' }, 4: { fx: 'G04' }, ...G00(5, 16) });
  const { frames } = await play(song, 16 * 6);
  const f = frames.map(freq0);
  assert.deepEqual(f.slice(13, 24), Array(11).fill(f[12]), 'holds on rows 2-3');
  assert.ok(f[30] > f[23] && f.every((x, i) => i === 0 || x >= f[i - 1]), 'rises again, never falls');
});

test('a voice whose first note carries G plays it', async () => {
  const song = oneVoice(8, { 0: { note: 'C-5', instrument: 0, fx: 'G10' }, 1: { fx: 'G00' }, 4: { note: 'E-5', fx: 'G10' }, ...G00(5, 8) });
  const { frames } = await play(song, 8 * 6);
  assert.equal(gate0(frames[0]), 1);
  assert.equal(freq0(frames[0]), freqOf('C-5'));
  assert.equal(frames[0].regs[5], 0x00);
  assert.equal(frames[0].regs[6], 0xf0);
  assert.deepEqual([...new Set(frames.slice(0, 24).map(freq0))], [freqOf('C-5')]);
  // Its later G note is legato: no hard restart, and it arrives.
  assert.ok(frames.slice(20, 48).every((x) => gate0(x) === 1));
  assert.equal(freq0(frames[47]), freqOf('E-5'));
  // A G note on a voice that started from a section restart plays too.
  const sect = oneVoice(4, { 0: { note: 'C-5', instrument: 0, fx: 'G10' } });
  sect.order = [0, 0];
  sect.sid.sections = { again: 1 };
  const r = compileSid(sect, { driver });
  const w = await loadCrsid();
  loadTune(w, r.psid);
  playFrames(w, r.org, 30);
  w.crsid_poke(r.org + 13, r.sections.again + 1);
  const again = playFrames(w, r.org, 2);
  assert.equal(gate0(again[0]), 1);
  assert.equal(freq0(again[0]), freqOf('C-5'));
});

test('a G note on voice 3 right after a sound effect gives it back plays', async () => {
  // Music voice 2 plays C-4; an effect takes SID voice 3 at frame 2 and gives it back silent by
  // frame 9; row 4's D-5 GFF (frame 24) then starts the voice instead of sliding a silent one.
  const song = oneVoice(8, {}, { sid: { sfx: [{ name: 'blip', instrument: 0, note: 'C-6', frames: 2, tail: 1 }] } });
  song.patterns[0].channels[2] = { 0: { note: 'C-4', instrument: 0 }, 4: { note: 'D-5', fx: 'GFF' }, ...G00(5, 8) };
  const r = compileSid(song, { driver });
  const w = await loadCrsid();
  loadTune(w, r.psid);
  const before = playFrames(w, r.org, 2);
  playSfx(w, r.org, 0);
  const after = [...before, ...playFrames(w, r.org, 46)];
  const v3 = (f) => ({ gate: after[f].regs[18] & 1, freq: after[f].regs[14] | (after[f].regs[15] << 8) });
  assert.deepEqual(v3(1), { gate: 1, freq: freqOf('C-4') });
  assert.equal(v3(4).freq, freqOf('C-6'), 'the effect has the voice');
  assert.equal(v3(20).gate, 0, 'given back silent');
  for (const f of [24, 30, 45]) assert.deepEqual(v3(f), { gate: 1, freq: freqOf('D-5') }, `frame ${f}`);
});

test('the analysed length takes speed and tempo only from rows playback reaches', async () => {
  // Order 0 breaks on row 0, so its A01 on row 1 never plays: the tune loops after 1 + 64 rows of
  // 6 frames (7.78 s). The duration still counts the order list once (72 rows, the hosted
  // contract), now all at speed 6 (8.62 s, not 2.95 s), so the SID render covers the tune.
  const song = oneVoice(8, { 0: { note: 'C-5', instrument: 0, fx: 'C00' }, 1: { fx: 'A01' } });
  song.patterns.push({ rows: 64, channels: [{ 0: { note: 'D-5' } }, {}, {}] });
  song.order = [0, 1];
  const r = compileSid(song, { driver });
  const w = await loadCrsid();
  loadTune(w, r.psid);
  playFrames(w, r.org, 65 * 6);
  assert.deepEqual([w.crsid_peek(r.org + 11), w.crsid_peek(r.org + 12)], [1, 63]);
  playFrames(w, r.org, 1);
  assert.deepEqual([w.crsid_peek(r.org + 11), w.crsid_peek(r.org + 12)], [0, 0], 'loops after 65 rows');
  const { seconds, rows } = analyzeSongCore(song).metrics;
  assert.ok(Math.abs(seconds - (72 * 6) / PAL_FPS) < 0.005, `analysis ${seconds} s`);
  assert.ok(seconds >= (65 * 6) / PAL_FPS);
  assert.equal(rows, 72);
  // A forward B passes over order 1: its A01 does not count; order 2 (reached) still sets speed.
  const jump = oneVoice(4, { 0: { note: 'C-5', instrument: 0, fx: 'B02' } });
  jump.patterns.push({ rows: 4, channels: [{ 0: { fx: 'A01' } }, {}, {}] }, { rows: 16, channels: [{ 0: { note: 'D-5' } }, {}, {}] });
  jump.order = [0, 1, 2];
  assert.ok(Math.abs(analyzeSongCore(jump).metrics.seconds - (24 * 6) / PAL_FPS) < 0.005);
  jump.patterns[2].channels[0][0].fx = 'A03';
  assert.ok(Math.abs(analyzeSongCore(jump).metrics.seconds - (8 * 6 + 16 * 3) / PAL_FPS) < 0.005);
  // IT songs alike, and an IT C enters the next order at its row: an A before that row is skipped.
  const it = { title: 'it', bpm: 125, ticks: 6, order: [0, 1], samples: [{ name: 'lead', synth: { wave: 'square' } }],
    patterns: [{ rows: 8, channels: [{ 0: { note: 'C-5', instrument: 0, fx: 'C02' }, 1: { fx: 'A01' } }] },
      { rows: 64, channels: [{ 0: { note: 'D-5', instrument: 0, fx: 'A01' } }] }] };
  assert.equal(analyzeSongCore(it).metrics.seconds, +(72 * 6 * 2.5 / 125).toFixed(3));
  it.patterns[1].channels[0][2] = { fx: 'A03' };
  assert.equal(analyzeSongCore(it).metrics.seconds, +((10 * 6 + 62 * 3) * 2.5 / 125).toFixed(3));
});

test('the analysed length ignores a SID B to no such order, as the compiler does', async () => {
  // The compiler drops B09 (one order) with a warning, so the A40 on row 1 plays: the tune loops
  // after 6 + 15 x 64 frames (19.27 s), not 16 x 6 (1.92 s), and the analysis must say so.
  const song = oneVoice(16, { 0: { note: 'C-5', instrument: 0, fx: 'B09' }, 1: { fx: 'A40' } });
  const r = compileSid(song, { driver });
  assert.match([...r.warnings.keys()].join('\n'), /B09: no such order/);
  const w = await loadCrsid();
  loadTune(w, r.psid);
  playFrames(w, r.org, 6 + 15 * 64); // row 15's last frame (the first frame plays row 0)
  assert.deepEqual([w.crsid_peek(r.org + 11), w.crsid_peek(r.org + 12)], [0, 15]);
  playFrames(w, r.org, 1);
  assert.deepEqual([w.crsid_peek(r.org + 11), w.crsid_peek(r.org + 12)], [0, 0], 'loops after 6 + 15 x 64 frames');
  const { seconds } = analyzeSongCore(song).metrics;
  assert.ok(Math.abs(seconds - (6 + 15 * 64) / PAL_FPS) < 0.005, `analysis ${seconds} s`);
  assert.ok(Math.abs(admitSong(song).seconds - (6 + 15 * 64) / PAL_FPS) < 0.005, 'admission alike');
  // An IT song is unchanged: its out-of-range B leaves the pattern, so the A40 does not count.
  const it = { title: 'it', bpm: 125, ticks: 6, order: [0], samples: [{ name: 'lead', synth: { wave: 'square' } }],
    patterns: [{ rows: 16, channels: [{ 0: { note: 'C-5', instrument: 0, fx: 'B09' }, 1: { fx: 'A40' } }] }] };
  assert.equal(analyzeSongCore(it).metrics.seconds, +(16 * 6 * 2.5 / 125).toFixed(3));
});

test('with sid.speed, admission and the analysis ignore A and T as the compiler does', async () => {
  // 8 x 256 rows at 2 frames: 4096 frames, 81.7 s. Counting AFF would make 522,240 analysis ticks.
  const song = oneVoice(256, { 0: { note: 'C-5', instrument: 0, fx: 'AFF' }, 128: { note: 'G-4', fx: 'T40' } });
  song.sid.speed = 2;
  song.order = Array(8).fill(0);
  const admission = admitSong(song);
  assert.deepEqual(admission.errors, []);
  assert.ok(Math.abs(admission.seconds - 4096 / PAL_FPS) < 0.005, `admitted ${admission.seconds} s`);
  // The driver is back at order 0 after exactly 4096 frames.
  const r = compileSid(song, { driver });
  const w = await loadCrsid();
  loadTune(w, r.psid);
  playFrames(w, r.org, 4096);
  assert.equal(w.crsid_peek(r.org + 11), 15); // the last driver order: each 256-row pattern is two (254 + 2)
  playFrames(w, r.org, 1);
  assert.deepEqual([w.crsid_peek(r.org + 11), w.crsid_peek(r.org + 12)], [0, 0]);
});

test('the analysis plays a SID song without its S effects, as the compiler and the driver do', async () => {
  // The compiler drops every S effect ("effect S is not supported"): SD6 plays its note on row 0's
  // first tick (the analysis used to skip it as a delay past the row), SC1 cuts nothing, S80 does nothing.
  const song = oneVoice(8, { 0: { note: 'C-5', instrument: 0, fx: 'SD6' }, 2: { fx: 'SC1' }, 3: { fx: 'S80' }, 6: { note: 'E-5' } });
  const { r, frames } = await play(song, 8 * 6);
  assert.match([...r.warnings.keys()].join('\n'), /effect S is not supported/);
  assert.equal(freq0(frames[0]), freqOf('C-5'), 'the note starts on row 0');
  assert.ok(frames.slice(0, 6 * 6 - 2).every((f) => gate0(f) === 1 && freq0(f) === freqOf('C-5')), 'held to the next note, not cut');
  const note = 'O0 r0: ch0: SD6 and every other S effect play as if absent: the SID compiler drops S effects ' +
    '(json2sid warns "effect S is not supported"), so a note delay (SDx) plays on the row\'s first tick and a note cut (SCx) cuts nothing';
  for (const report of [analyzeSongCore(song), admitSong(song).report]) {
    assert.deepEqual(report.warnings.filter((w) => ['delay', 'cut', 'sample'].includes(w.code)), [], JSON.stringify(report.warnings));
    assert.ok(!report.limitations.some((l) => /^Effect S/.test(l)), JSON.stringify(report.limitations));
    assert.deepEqual(report.notes, [note]);
  }
  const { timeline } = analyzeSongCore(song, { trace: true });
  assert.deepEqual(timeline.slice(0, 6).map((t) => t.voices[0]?.semi), Array(6).fill(60), 'C-5 sounds from row 0 to row 5');
  // An IT song keeps IT's rules: SD6 never plays, S80 is not simulated, and nothing is noted.
  const it = { ...song, samples: [{ name: 'lead', synth: { wave: 'square' } }] };
  delete it.sid;
  const itReport = analyzeSongCore(it);
  assert.ok(itReport.warnings.some((w) => w.code === 'delay'));
  assert.ok(itReport.limitations.includes('Effect S is not simulated (pitch, volume or flow may differ).'));
  assert.deepEqual(itReport.notes, []);
});

test('in a SID song an SCx does not answer a voice ringing into an adaptive section', () => {
  const ring = (sid) => ({ title: 'adaptive', bpm: 125, ticks: 6, order: [0, 1], ...(sid ? { sid: {} } : {}),
    samples: [sid ? { name: 'pulse', sid: { adsr: [0, 0, 15, 0], wave: ['pulse'], pulse: { width: 2048 } } } : { name: 'lead', synth: { wave: 'square' } }],
    patterns: [{ rows: 4, channels: [{ 0: { note: 'C-5', instrument: 0 } }, {}, {}] }, { rows: 4, channels: [{ 0: { fx: 'SC0' } }, {}, {}] }],
    adaptive: { layers: [], sections: { a: [0, 0], b: [1, 1] } } });
  assert.deepEqual(analyzeSongCore(ring(false)).errors, []);
  assert.ok(!analyzeSongCore(ring(false)).notes.some((n) => /section "b"/.test(n)));
  assert.deepEqual(analyzeSongCore(ring(true)).errors, []);
  assert.ok(analyzeSongCore(ring(true)).notes.some((n) => /section "b" starts at O1: its first row has no note or cut on channel 0/.test(n)));
});

// Rows 1-4 of oneVoice's held C-5 (row 0) carry `cell`; E-5 follows on row 6.
const under = (cell) => oneVoice(8, { 0: { note: 'C-5', instrument: 0 }, ...(cell ? { 1: cell, 2: cell, 3: cell, 4: cell } : {}), 6: { note: 'E-5' } });
const asIt = (song) => { const it = { ...song, samples: [{ name: 'lead', synth: { wave: 'square' } }] }; delete it.sid; return it; };

test('the analysis plays a SID song without the effects and volume commands its compiler drops', async () => {
  // json2sid writes nothing for these (the PSID is the song's without them) and warns; the driver
  // holds the note. The analysis plays those rows as if the cell were absent, with one note, where it
  // used to fade the note out (D, a volume-column slide, a lone vNN) or call it not simulated. `it`:
  // what the IT analysis still does with the cell (IT songs are unchanged).
  const fade = 'fades', same = 'same';
  const cases = [
    { cell: { fx: 'D0F' }, warning: 'effect D is not supported', so: ', so a volume slide (Dxy) leaves the note at its level', it: fade },
    { cell: { fx: 'Q01' }, warning: 'effect Q is not supported', so: '', it: 'Effect Q is not simulated (pitch, volume or flow may differ).' },
    { cell: { fx: 'K0F' }, warning: 'effect K is not supported', so: '', it: 'Effect K is not simulated (pitch, volume or flow may differ).' },
    { cell: { fx: 'X40' }, warning: 'effect X is not supported', so: '', it: same },
    { cell: { fx: 'T05' }, warning: 'T0x/T1x tempo slides are not supported', so: ', so the tempo holds',
      it: 'Tempo slides are not simulated; timing after T00..T1F is approximate.', kind: 'tempo slide (T00..T1F)', kinds: 'tempo slides' },
    { cell: { fx: 'EF1' }, warning: 'fine slides are not supported', so: ', so the pitch holds',
      it: 'Effect E is not simulated (pitch, volume or flow may differ).', kind: 'fine slide (EEx, EFx, FEx, FFx)', kinds: 'fine slides' },
    { cell: { fx: 'FE2' }, warning: 'fine slides are not supported', so: ', so the pitch holds',
      it: 'Effect F is not simulated (pitch, volume or flow may differ).', kind: 'fine slide (EEx, EFx, FEx, FFx)', kinds: 'fine slides' },
    { cell: { vol: 'd9' }, warning: 'volume column dxx is not supported', so: ', so a volume slide leaves the note at its level', it: fade },
    { cell: { vol: 'b5' }, warning: 'volume column bxx is not supported', so: ', so a volume slide leaves the note at its level', it: fade },
    { cell: { vol: 'e5' }, warning: 'volume column exx is not supported', so: ', so the pitch holds', it: 'Volume effect e is not simulated.' },
    { cell: { vol: 'h5' }, warning: 'volume column hxx is not supported', so: '', it: 'Volume effect h is not simulated.' },
    { cell: { vol: 'p32' }, warning: 'volume column pxx is not supported', so: '', it: same },
    { cell: { vol: 'v0' }, warning: 'volume changes without a note are not supported', so: ', so the note playing keeps its sustain level', it: fade },
  ];
  const bare = under(null);
  const bareR = compileSid(bare, { driver });
  const traced = (song) => ({ ...analyzeSongCore(song, { trace: true }), notes: [] });
  for (const { cell, warning, so, it, kind, kinds } of cases) {
    const shown = cell.fx ?? cell.vol, what = JSON.stringify(cell);
    const song = under(cell);
    const { r, frames } = await play(song, 8 * 6);
    assert.ok([...r.warnings.keys()].some((k) => k.includes(warning)), `${what}: ${[...r.warnings.keys()]}`);
    assert.deepEqual(r.psid, bareR.psid, `${what}: json2sid writes nothing for it`);
    assert.ok(frames.slice(0, 6 * 6 - 2).every((f) => gate0(f) === 1 && freq0(f) === freqOf('C-5') && f.regs[6] === 0xf0), `${what}: the driver holds the note`);
    // as if absent: the trace, warnings, limitations and length are the bare song's
    assert.deepEqual(traced(song), traced(bare), what);
    const L = shown[0];
    const subject = cell.vol?.[0] === 'v' ? `${shown} on a row without a note and every other such volume play as if absent: the SID compiler drops them`
      : cell.vol ? `${shown} and every other ${L}xx in the volume column play as if absent: the SID compiler drops them`
      : `${shown} and every other ${kind ?? `${L} effect`} play as if absent: the SID compiler drops ${kinds ?? `${L} effects`}`;
    const note = `O0 r1: ch0: ${subject} (json2sid warns "${warning}")${so}`;
    for (const report of [analyzeSongCore(song), admitSong(song).report]) assert.deepEqual(report.notes, [note], what);
    // IT keeps IT's rules
    const itR = traced(asIt(song)), itBare = traced(asIt(bare));
    assert.deepEqual(analyzeSongCore(asIt(song)).notes, [], what);
    if (it === same) assert.deepEqual(itR, itBare, what);
    else if (it === fade) assert.ok(itR.timeline[4].voices[0].volume < itBare.timeline[4].voices[0].volume, what);
    else assert.ok(itR.limitations.includes(it) && !itBare.limitations.includes(it), `${what}: ${itR.limitations}`);
  }
});

test('a SID volume-column gxx supplies no portamento: alone its note starts plain, beside a G the cell is that G', async () => {
  // C-5 decays over 0.75 s; E-5 g5 on row 4 gets its hard restart and a new envelope (the analysis
  // used to take it as a portamento that keeps the old note's remaining 0.27 s).
  const song = oneVoice(16, { 0: { note: 'C-5', instrument: 0 }, 4: { note: 'E-5', vol: 'g5' } });
  song.samples[0].sid.adsr = [0, 9, 0, 0];
  const plain = structuredClone(song);
  delete plain.patterns[0].channels[0][4].vol;
  const { r, frames } = await play(song, 16 * 6);
  assert.ok([...r.warnings.keys()].some((k) => k.includes('volume column gxx is not supported')));
  assert.deepEqual(r.psid, compileSid(plain, { driver }).psid);
  assert.deepEqual(frames.slice(21, 25).map(gate0), [1, 0, 0, 1], 'hard restart, then the note');
  assert.equal(freq0(frames[24]), freqOf('E-5'));
  assert.deepEqual(traced(song), traced(plain));
  assert.ok(traced(song).timeline[9].voices[0], 'E-5 still sounds 0.6 s in');
  const gNote = 'O0 r4: ch0: g5 and every other gxx in the volume column play as if absent: the SID compiler drops them ' +
    '(json2sid warns "volume column gxx is not supported"), so gxx supplies no portamento request';
  assert.deepEqual(analyzeSongCore(song).notes, [gNote]);
  // An IT song keeps IT's rules: a portamento, not simulated.
  assert.ok(analyzeSongCore(asIt(song)).limitations.includes('Volume effect g is not simulated.'));
  assert.deepEqual(analyzeSongCore(asIt(song)).notes, []);
  // With a G in the effect column the cell is still that G: legato, no hard restart; after a key
  // off it stays silent. The note claims nothing about the rest of the cell.
  for (const [name, ch0, gate] of [['held', {}, 1], ['key off', { 2: { note: '==' } }, 0]]) {
    const legato = oneVoice(16, { 0: { note: 'C-5', instrument: 0 }, ...ch0, 4: { note: 'E-5', fx: 'G10', vol: 'g5' } });
    const bareG = structuredClone(legato);
    delete bareG.patterns[0].channels[0][4].vol;
    const p = await play(legato, 16 * 6);
    assert.deepEqual(p.r.psid, compileSid(bareG, { driver }).psid, name);
    assert.ok(p.frames.slice(13, 94).every((f) => gate0(f) === gate), `${name}: the gate stays ${gate}`);
    if (gate) assert.equal(freq0(p.frames[90]), freqOf('E-5'), 'slid there');
    assert.deepEqual(traced(legato), traced(bareG), name);
    assert.deepEqual(traced(legato).timeline.slice(4, 8).map((t) => t.voices[0]?.semi ?? null), gate ? [64, 64, 64, 64] : [null, null, null, null], name);
    assert.deepEqual(analyzeSongCore(legato).notes, [gNote], name);
  }
});

test('a SID vNN is its own note\'s sustain level: v0 plays the attack and decay, the next note its instrument\'s', async () => {
  const song = oneVoice(8, { 0: { note: 'C-5', instrument: 0, vol: 'v0' }, 4: { note: 'E-5' } });
  song.samples[0].sid.adsr = [0, 2, 15, 0];
  const { frames } = await play(song, 8 * 6);
  assert.deepEqual([gate0(frames[0]), frames[0].regs[5], frames[0].regs[6]], [1, 0x02, 0x00], 'row 0: gated, sustain 0');
  assert.deepEqual([gate0(frames[24]), frames[24].regs[5], frames[24].regs[6], freq0(frames[24])], [1, 0x02, 0xf0, freqOf('E-5')], 'row 4: the instrument\'s sustain');
  const { timeline } = analyzeSongCore(song, { trace: true });
  assert.deepEqual(timeline.slice(0, 8).map((t) => t.pitched), [1, 0, 0, 0, 1, 1, 1, 1], 'C-5 sounds its 50 ms decay; E-5 is held');
  assert.equal(timeline[4].voices[0].volume, 64);
  // An IT song keeps IT's channel volume: v0 silences both notes.
  assert.deepEqual(analyzeSongCore(asIt(song), { trace: true }).timeline.map((t) => t.pitched), Array(8).fill(0));
});

test('a SID G note on a voice that has played is legato: after a key off, a cut or a decay it stays silent', async () => {
  // The driver slides the voice's note without starting it (sid/driver.s apply_voice): no hard
  // restart, no gate, so a voice that went quiet stays quiet. Only a voice's first note plays with G.
  const variants = [
    { name: 'key off', ch0: { 2: { note: '==' } }, adsr: [0, 0, 15, 0], gate: 0 },
    { name: 'cut', ch0: { 2: { note: '^^' } }, adsr: [0, 0, 15, 0], gate: 0 },
    { name: 'decay', ch0: {}, adsr: [0, 2, 0, 0], gate: 1 },
  ];
  for (const { name, ch0, adsr, gate } of variants) {
    const song = oneVoice(8, { 0: { note: 'C-5', instrument: 0 }, ...ch0, 4: { note: 'E-5', fx: 'G10' } });
    song.samples[0].sid.adsr = adsr;
    const { frames } = await play(song, 8 * 6);
    // (to frame 46, where the hard restart for the loop back to row 0 begins)
    assert.ok(frames.slice(13, 46).every((f) => gate0(f) === gate), `${name}: the gate stays ${gate} through the G note`);
    assert.ok(freq0(frames[45]) === freqOf('E-5'), `${name}: the voice slid there`);
    const { timeline } = analyzeSongCore(song, { trace: true });
    assert.deepEqual(timeline.slice(4, 8).map((t) => t.voices[0]), [null, null, null, null], name);
    // An IT song is unchanged: its analysis plays the G note.
    assert.ok(analyzeSongCore(asIt(song), { trace: true }).timeline[4].voices[0], `IT, ${name}`);
  }
  const first = oneVoice(4, { 2: { note: 'C-5', instrument: 0, fx: 'G10' } });
  const { frames } = await play(first, 4 * 6);
  assert.deepEqual([gate0(frames[12]), freq0(frames[12])], [1, freqOf('C-5')]);
  assert.deepEqual(analyzeSongCore(first, { trace: true }).timeline.slice(0, 4).map((t) => t.voices[0]?.semi ?? null), [null, null, 60, 60]);
});

// The held-note warning a 64-row C-5 gets at row 17 (oneVoice's pulse sustains).
const unattended = (report) => report.warnings.filter((w) => w.code === 'sustain').map((w) => `${w.row}: ${w.message}`);

test('the A, T and B cells the SID compiler drops play as if absent, so they do not tend a held note', async () => {
  // Under sid.speed every A and T is ignored; T00..T1F is dropped; a B to no such order (with no C
  // beside it) is dropped. They used to reset the held note's unattended count, so a cell every
  // eight rows hid the warning from lint and admission.
  const cases = [
    { fx: 'A01', speed: 6, warning: 'A01 is ignored: sid.speed sets 6 frames per row',
      note: 'A01 and every other A and T effect play as if absent: with sid.speed the SID compiler drops them (json2sid warns "A01 is ignored: sid.speed sets 6 frames per row"), so every row lasts 6 frames' },
    { fx: 'T20', speed: 6, warning: 'T20 is ignored: sid.speed sets 6 frames per row',
      note: 'T20 and every other A and T effect play as if absent: with sid.speed the SID compiler drops them (json2sid warns "T20 is ignored: sid.speed sets 6 frames per row"), so every row lasts 6 frames' },
    { fx: 'T05', warning: 'T0x/T1x tempo slides are not supported',
      note: 'T05 and every other tempo slide (T00..T1F) play as if absent: the SID compiler drops tempo slides (json2sid warns "T0x/T1x tempo slides are not supported"), so the tempo holds' },
    { fx: 'BFF', warning: 'BFF: no such order',
      note: 'BFF and every other B to no such order play as if absent: the SID compiler drops them (json2sid warns "BFF: no such order"), so playback goes on to the next row' },
  ];
  for (const { fx, speed, warning, note } of cases) {
    const make = (cell) => {
      const s = held64(cell);
      if (speed) s.sid.speed = speed;
      return s;
    };
    const song = make({ fx }), bare = make(null);
    const r = compileSid(song, { driver });
    assert.ok([...r.warnings.keys()].some((k) => k.includes(warning)), `${fx}: ${[...r.warnings.keys()]}`);
    assert.deepEqual(r.psid, compileSid(bare, { driver }).psid, `${fx}: json2sid writes nothing for it`);
    assert.deepEqual(traced(song), traced(bare), fx);
    for (const report of [analyzeSongCore(song), admitSong(song).report]) {
      assert.deepEqual(unattended(report), ['17: ch0: held SID note unattended for more than 16 rows'], fx);
      assert.deepEqual(report.notes, [`O0 r8: ch0: ${note}`], fx);
    }
  }
  // The driver holds the note through the B rows: the voice's registers are the bare song's.
  const regs = async (s) => (await play(s, 64 * 6)).frames.map((f) => f.regs.slice(0, 7).join());
  assert.deepEqual(await regs(held64({ fx: 'BFF' })), await regs(held64(null)));
});
// A 64-row held C-5 with `cell` every eight rows from row 8; analysis reports without their notes.
const EVERY8 = [8, 16, 24, 32, 40, 48, 56];
const held64 = (cell) => oneVoice(64, { 0: { note: 'C-5', instrument: 0 }, ...(cell ? Object.fromEntries(EVERY8.map((r) => [r, cell])) : {}) });
const traced = (s) => ({ ...analyzeSongCore(s, { trace: true }), notes: [] });

test('a second A or T, or a second B or C, on a SID row is combined into the row\'s command, not dropped', async () => {
  // The compiler takes a row's speed from every A and T and its jump from every B and C (the
  // rightmost B wins), and writes the result on the first channel with one: the second cell gets
  // no bytes of its own but changes what plays. The analysis reads it and notes nothing.
  const rowFrames = async (song, frames) => { // frames per row, from the driver's cur_row
    const r = compileSid(song, { driver });
    const w = await loadCrsid();
    loadTune(w, r.psid);
    const at = [];
    for (let f = 0; f < frames; f++) { playFrames(w, r.org, 1); at.push(`${w.crsid_peek(r.org + 11)}:${w.crsid_peek(r.org + 12)}`); }
    return at;
  };
  const lengths = (at) => { const n = []; at.forEach((x, i) => { if (i === 0 || x !== at[i - 1]) n.push(1); else n[n.length - 1]++; }); return n.slice(0, -1); };
  // T96 on channel 0 and A04 on channel 1 (a game loop's row): 4 ticks at 150 BPM, 4+3 frames
  // with funktempo; without the A04, 6 ticks at 150 BPM, 5 frames.
  const speed = (a04) => {
    const s = oneVoice(8, { 0: { note: 'C-5', instrument: 0, fx: 'T96' } }, { sid: { funktempo: true } });
    if (a04) s.patterns[0].channels[1] = { 0: { fx: 'A04' } };
    return s;
  };
  assert.deepEqual(lengths(await rowFrames(speed(true), 40)).slice(0, 6), [4, 3, 4, 3, 4, 3]);
  assert.deepEqual(lengths(await rowFrames(speed(false), 40)).slice(0, 6), [5, 5, 5, 5, 5, 5]);
  assert.notEqual(analyzeSongCore(speed(true)).metrics.seconds, analyzeSongCore(speed(false)).metrics.seconds);
  assert.deepEqual(traced(speed(true)).timeline.slice(0, 8).map((t) => t.speed), Array(8).fill(4));
  // C00 on channel 0 and B02 on channel 1: playback goes to order 2; without the B02, to order 1.
  const flow = (b02) => {
    const s = oneVoice(4, { 0: { note: 'C-5', instrument: 0, fx: 'C00' } });
    s.patterns.push({ rows: 4, channels: [{ 0: { note: 'D-5' } }, {}, {}] }, { rows: 4, channels: [{ 0: { note: 'E-5' } }, {}, {}] });
    s.order = [0, 1, 2];
    if (b02) s.patterns[0].channels[1] = { 0: { fx: 'B02' } };
    return s;
  };
  assert.equal((await rowFrames(flow(true), 8))[7], '2:0');
  assert.equal((await rowFrames(flow(false), 8))[7], '1:0');
  assert.deepEqual(traced(flow(true)).timeline.slice(0, 2).map((t) => t.order), [0, 2]);
  assert.deepEqual(traced(flow(false)).timeline.slice(0, 2).map((t) => t.order), [0, 1]);
  for (const song of [speed(true), flow(true), load('sid_hedgerow_reel')])
    for (const report of [analyzeSongCore(song), admitSong(song).report]) assert.deepEqual(report.notes, [], song.title);
});
