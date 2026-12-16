import test from 'node:test';
import assert from 'node:assert/strict';
import { compileSid } from '../tools/sid-compile.js';
import { readDriver } from '../tools/json2sid.js';
import { frequencyTable, noteNumber } from '../tools/sid-data.js';
import { loadCrsid, loadTune, playFrames, playSfx, cycleStats, renderWav } from '../tools/sid-run.js';
import { validateSong } from '../tools/validate-song.js';

const driver = readDriver();
const FREQ = (() => { const t = frequencyTable(); return t.lo.map((lo, i) => lo | (t.hi[i] << 8)); })();
const freqOf = (name) => FREQ[noteNumber(name) - 12];
const voice = (regs, v) => {
  const b = 7 * v;
  return { freq: regs[b] | (regs[b + 1] << 8), pw: regs[b + 2] | ((regs[b + 3] & 15) << 8), ctrl: regs[b + 4], ad: regs[b + 5], sr: regs[b + 6] };
};

// 16 rows at 6 frames per row: row r starts at frame 6r.
const song = () => ({
  title: 'test', bpm: 125, ticks: 6,
  sid: { model: '8580', sfx: [{ name: 'zap', instrument: 2, note: 'C-6', frames: 3, tail: 2 }] },
  samples: [
    { name: 'bass', sid: { adsr: [0, 9, 8, 4], wave: [['pulse']], pulse: { width: 1024, speed: 24, min: 512, max: 3072 } } },
    { name: 'lead', sid: { adsr: [1, 8, 10, 6], wave: [['saw']], filter: { mode: 'low', resonance: 10, cutoff: 400, speed: 2, max: 1600 } } },
    { name: 'drum', sid: { adsr: [0, 8, 0, 0], wave: [['noise', 'C-7'], ['pulse', -12], ['noise', 'A-6']], pulse: { width: 2048 } } },
  ],
  order: [0, 1],
  patterns: [
    { rows: 16, channels: [
      { 0: { note: 'C-3', instrument: 0 }, 4: { note: 'C-3' }, 8: { note: 'G-2', vol: 'v32' }, 12: { note: '==' } },
      { 0: { note: 'E-5', instrument: 1, fx: 'J37' }, 1: { fx: 'J00' }, 4: { note: 'G-5', fx: 'G08' }, 5: { fx: 'G00' },
        6: { fx: 'G00' }, 7: { fx: 'G00' }, 8: { note: 'C-5', fx: 'H44' }, 9: { fx: 'H00' } },
      { 0: { note: 'C-5', instrument: 2 } },
    ] },
    { rows: 4, channels: [{ 0: { note: 'A-2', instrument: 0 } }, {}, { 2: { fx: 'B00' } }] },
  ],
});

async function run(s, frames, org = 0x1000) {
  const result = compileSid(s, { driver, org });
  const w = await loadCrsid();
  loadTune(w, result.psid);
  return { w, result, frames: playFrames(w, org, frames) };
}

test('writes a PSID v2 header the players accept', () => {
  const { psid, prg } = compileSid(song(), { driver });
  const v = new DataView(psid.buffer);
  assert.equal(String.fromCharCode(...psid.slice(0, 4)), 'PSID');
  assert.equal(v.getUint16(4), 2);
  assert.equal(v.getUint16(0x0a), 0x1000);
  assert.equal(v.getUint16(0x0c), 0x1003);
  assert.equal(v.getUint16(0x76), 0x24);                   // PAL, 8580
  assert.deepEqual([...psid.slice(0x7c, 0x7e)], [0x00, 0x10]);
  assert.deepEqual([...prg.slice(0, 2)], [0x00, 0x10]);
  assert.deepEqual([...prg.slice(2, 5)], [0x4c, ...psid.slice(0x7f, 0x81)]); // jmp init
});

test('plays notes, hard restarts, arpeggio, portamento, vibrato and key off', async () => {
  const { frames } = await run(song(), 100);
  const v0 = (f) => voice(frames[f].regs, 0), v1 = (f) => voice(frames[f].regs, 1);
  assert.equal(v0(0).freq, freqOf('C-3'));
  assert.equal(v0(0).ctrl, 0x41);
  assert.equal(v0(0).ad, 0x09);
  // Hard restart: the two frames before row 4's note have the gate off and ADSR 0.
  for (const f of [22, 23]) assert.deepEqual([v0(f).ctrl, v0(f).ad, v0(f).sr], [0x40, 0, 0]);
  assert.equal(v0(24).ctrl, 0x41);
  assert.equal(v0(24).pw, 1024 + 24);                       // pulse restarts with the note, sweeping from
  assert.equal(v0(25).pw, 1024 + 2 * 24);                   // its first frame
  // Arpeggio J37 over rows 0-1: note, +3, +7.
  assert.deepEqual([0, 1, 2, 3, 6].map((f) => v1(f).freq), ['E-5', 'G-5', 'B-5', 'E-5', 'E-5'].map(freqOf));
  // Portamento from E-5 to G-5 (rows 4-7): rises without restarting, and arrives.
  assert.equal(v1(22).ctrl & 1, 1);
  assert.ok(v1(25).freq > freqOf('E-5') && v1(25).freq < freqOf('G-5'));
  assert.equal(v1(47).freq, freqOf('G-5'));
  // Vibrato around C-5: stays within a semitone, crosses the note both ways.
  const vib = [...Array(12)].map((_, i) => v1(48 + i).freq - freqOf('C-5'));
  assert.ok(Math.max(...vib) > 0 && Math.min(...vib) < 0, vib.join());
  assert.ok(Math.max(...vib.map(Math.abs)) < freqOf('C#5') - freqOf('C-5'));
  // Volume column v32 on row 8: sustain 8 of 15.
  assert.equal(v0(48).sr >> 4, 8);
  // Key off on row 12.
  assert.equal(v0(72).ctrl & 1, 0);
  // Drum wavetable: noise at C-7, pulse an octave under the note, noise at A-6, then hold.
  const v2 = (f) => voice(frames[f].regs, 2);
  assert.deepEqual([0, 1, 2, 5].map((f) => [v2(f).ctrl, v2(f).freq]),
    [[0x81, freqOf('C-7')], [0x41, freqOf('C-4')], [0x81, freqOf('A-6')], [0x81, freqOf('A-6')]]);
  // Filter: lead's low-pass on voice 2 only, cutoff sweeping up.
  assert.equal(frames[0].regs[23], 0xa2);
  assert.equal(frames[0].regs[24], 0x1f);
  assert.equal(frames[1].regs[22] - frames[0].regs[22], 2);
});

test('follows the order list, jumps and loops', async () => {
  const { w, frames } = await run(song(), 16 * 6 + 3 * 6 + 1);
  // Order 1 starts at frame 96 with A-2; its row 2 jumps back to order 0.
  assert.equal(voice(frames[96].regs, 0).freq, freqOf('A-2'));
  assert.equal(voice(frames[114].regs, 0).freq, freqOf('C-3'));
  assert.equal(w.crsid_peek(0x100b), 0);                    // cur_order
  assert.equal(w.crsid_peek(0x100c), 0);                    // cur_row
});

test('funktempo: a fractional speed alternates long and short rows', async () => {
  // 4 ticks at 150 BPM is 3.33 frames a row: two rows take round(6.67) = 7 frames, 4 then 3.
  const s = song();
  s.sid.funktempo = true;
  s.patterns[0].channels[0] = Object.fromEntries([...Array(8)].map((_, r) => [r, { note: r % 2 ? 'D-3' : 'C-3', instrument: 0 }]));
  s.patterns[0].channels[0][0].fx = 'A04';
  s.patterns[0].channels[1] = { 0: { fx: 'T96' } };
  const starts = async () => {
    const { frames, result } = await run(s, 30);
    const at = [];
    for (let f = 1; f < 30; f++) if (voice(frames[f].regs, 0).freq !== voice(frames[f - 1].regs, 0).freq) at.push(f);
    return { at, warnings: [...result.warnings.keys()].join('\n') };
  };
  let r = await starts();
  assert.deepEqual(r.at, [4, 7, 11, 14, 18, 21, 25]);
  assert.match(r.warnings, /3\.33 frames per row; plays as 4\+3 \(143 BPM\)/);
  // Without it, the same song rounds every row to 3 frames.
  delete s.sid.funktempo;
  r = await starts();
  assert.deepEqual(r.at, [3, 6, 9, 12, 15, 18, 21]);
  assert.match(r.warnings, /plays at 3 \(167 BPM\)/);
});

test('funktempo keeps row parity across a long pattern split into chunks', async () => {
  const s = song();
  Object.assign(s, { bpm: 150, ticks: 4, order: [0] });
  s.sid.funktempo = true;
  s.patterns = [{ rows: 258, channels: [Object.fromEntries([...Array(258)].map((_, r) => [r, { note: r % 2 ? 'D-3' : 'C-3', instrument: 0 }])), {}, {}] }];
  const { frames, result } = await run(s, 129 * 7 + 1);
  assert.deepEqual(result.orderMap, [0]);
  assert.equal(result.stats.orders, 2);
  // Pattern row r starts at frame 7 * (r >> 1) + 4 * (r & 1), past the split as before it.
  for (const r of [252, 253, 254, 255, 256, 257]) {
    const f = 7 * (r >> 1) + 4 * (r & 1);
    assert.equal(voice(frames[f].regs, 0).freq, freqOf(r % 2 ? 'D-3' : 'C-3'), `row ${r}`);
    assert.equal(voice(frames[f - 1].regs, 0).freq, freqOf(r % 2 ? 'C-3' : 'D-3'), `row ${r - 1}`);
  }
});

test('speeds stay within the driver byte', () => {
  // 94 ticks at 46 BPM is 255.4 frames a row; with funktempo two rows would be 511.
  const s = song();
  Object.assign(s, { bpm: 46, ticks: 94 });
  for (const funktempo of [false, true]) {
    s.sid.funktempo = funktempo;
    const { defines, stats } = compileSid(s, { driver });
    assert.deepEqual([defines.SPEED, defines.SPEED_ODD, stats.speed], [255, 255, [255, 255]]);
  }
});

test('starts from any order (the player restarts init with start_order set)', async () => {
  const { w, result } = await run(song(), 5);
  w.crsid_poke(result.org + 9, 1);
  w.crsid_restart();
  const [f] = playFrames(w, result.org, 1);
  assert.equal(voice(f.regs, 0).freq, freqOf('A-2'));
  assert.equal(w.crsid_peek(result.org + 11), 1);
});

test('restart moves to another section on the next play', async () => {
  const { w, result } = await run(song(), 20);
  w.crsid_poke(result.org + 13, 1 + 1);            // order 1, while playing
  const [f] = playFrames(w, result.org, 1);
  assert.equal(voice(f.regs, 0).freq, freqOf('A-2'));
  assert.equal(w.crsid_peek(result.org + 11), 1);
  assert.equal(w.crsid_peek(result.org + 13), 0);
});

test('an effect asked for in the same frame as a restart still plays', async () => {
  // A game kills the last monster (an effect) and starts a section on one tick.
  const { w, result } = await run(song(), 10);
  playSfx(w, result.org, 0);
  w.crsid_poke(result.org + 13, 1 + 1);
  const f = playFrames(w, result.org, 3).map((x) => voice(x.regs, 2));
  assert.equal(w.crsid_peek(result.org + 11), 1);                    // the section started
  assert.deepEqual([f[1].ctrl, f[1].freq], [0x81, freqOf('C-7')]);   // and the effect played
});

test('a sound effect borrows voice 3 and gives it back silent', async () => {
  const { w, result } = await run(song(), 10);
  playSfx(w, result.org, 0);
  const f = playFrames(w, result.org, 12).map((x) => voice(x.regs, 2));
  assert.deepEqual([f[0].ctrl & 1, f[0].ad, f[0].sr], [0, 0, 0]);   // restart frame
  assert.deepEqual([f[1].ctrl, f[1].freq], [0x81, freqOf('C-7')]);   // the drum wavetable
  assert.deepEqual([f[2].ctrl, f[2].freq], [0x41, freqOf('C-5')]);   // -12 from the effect's C-6
  assert.equal(f[4].ctrl & 1, 0);                                    // gate off after 3 frames
  assert.equal(f[8].ctrl, 0);                                        // music voice back, silent
});

test('mute silences a voice', async () => {
  const { w, result } = await run(song(), 2);
  w.crsid_poke(result.org + 10, 0b010);
  const [f] = playFrames(w, result.org, 1);
  assert.equal(voice(f.regs, 1).ctrl, 0x08);
  assert.equal(voice(f.regs, 0).ctrl, 0x41);
});

test('the play routine stays cheap', async () => {
  const { frames } = await run(song(), 500);
  const s = cycleStats(frames);
  assert.ok(s.max < 2200, `worst frame ${s.max} cycles`);
  assert.ok(s.avg < 900, `average ${s.avg} cycles`);
});

test('reports what does not carry over', () => {
  const s = song();
  s.patterns[0].channels[2][4] = { fx: 'D0F' };
  s.patterns[0].channels[2][5] = { fx: 'EF1' };
  s.bpm = 132;
  const { warnings } = compileSid(s, { driver });
  const text = [...warnings.keys()].join('\n');
  assert.match(text, /effect D is not supported/);
  assert.match(text, /fine slides/);
  assert.match(text, /5\.68 frames per row; plays at 6/);
});

test('validation keeps SID songs and IT songs apart', () => {
  assert.match(validateSong(song()).join('\n'), /sid instruments play only through tools\/json2sid.js/);
  assert.deepEqual(validateSong(song(), { sid: true }), []);
  const wide = song();
  wide.patterns[0].channels.push({});
  assert.match(validateSong(wide, { sid: true }).join('\n'), /3 voices; this song has 4 channels/);
  const bad = song();
  bad.samples[0].sid.wave = [['square']];
  assert.match(validateSong(bad, { sid: true }).join('\n'), /unknown waveform "square"/);
});

// One instrument per voice, rows of 6 frames; `patterns` are [rows, [ch0, ch1, ch2]] pairs.
const flowSong = (order, patterns) => ({
  title: 'flow', bpm: 125, ticks: 6, sid: {},
  samples: [
    { name: 'pulse', sid: { adsr: [0, 0, 15, 0], wave: [['pulse']], pulse: { width: 2048 } } },
    { name: 'saw', sid: { adsr: [0, 0, 15, 0], wave: [['saw']], transpose: 12 } },
  ],
  order, patterns: patterns.map(([rows, channels]) => ({ rows, channels })),
});

test('effect memory and instruments follow playback, not the written order', async () => {
  // Order 0 jumps over order 1 (a transposed saw with F40) to order 2's bare D-4 F00.
  const s = flowSong([0, 1, 2], [
    [2, [{ 0: { note: 'C-5', instrument: 0 }, 1: { fx: 'B02' } }, {}, {}]],
    [2, [{ 0: { note: 'C-5', instrument: 1, fx: 'F40' } }, {}, {}]],
    [4, [{ 0: { note: 'D-4', fx: 'F00' } }, {}, {}]],
  ]);
  const { frames } = await run(s, 12 + 6);
  const v = voice(frames[12].regs, 0);
  assert.deepEqual([v.ctrl, v.freq], [0x41, freqOf('D-4')]);       // pulse, untransposed
  assert.equal(voice(frames[17].regs, 0).freq, freqOf('D-4'));      // F00 with no memory: no slide
});

test('an order reached in two different states is reported', () => {
  // Order 2 (a bare J00) is reached from order 0 (J37, jumping) and from section s (J47).
  const s = flowSong([0, 1, 2], [
    [2, [{ 0: { note: 'C-5', instrument: 0, fx: 'J37' }, 1: { fx: 'B02' } }, {}, {}]],
    [1, [{ 0: { note: 'C-5', instrument: 0, fx: 'J47' } }, {}, {}]],
    [2, [{ 0: { note: 'C-5', fx: 'J00' } }, {}, {}]],
  ]);
  s.sid.sections = { s: 1 };
  const { warnings } = compileSid(s, { driver });
  assert.match([...warnings.keys()].join('\n'), /order 2 plays differently after order 1/);
});

test('jumps reach driver orders past 127', async () => {
  const s = flowSong([...Array(130)].map((_, i) => (i === 0 ? 0 : 1)), [
    [1, [{ 0: { note: 'C-5', instrument: 0, fx: 'B80' } }, {}, {}]],
    [1, [{}, {}, {}]],
  ]);
  const { w, result } = await run(s, 8);
  assert.equal(w.crsid_peek(result.org + 11), 128);
});

test('flow on one row resolves as in IT: the rightmost B wins, B with C goes to the B', async () => {
  for (const [a, b] of [['C00', 'B02'], ['B01', 'B02'], ['B02', 'C00']]) {
    const s = flowSong([0, 1, 2], [
      [2, [{ 0: { note: 'C-5', instrument: 0, fx: a } }, { 0: { fx: b } }, {}]],
      [4, [{ 0: { note: 'D-5' } }, {}, {}]],
      [4, [{ 0: { note: 'E-5' } }, {}, {}]],
    ]);
    const { w, result } = await run(s, 8);
    assert.equal(w.crsid_peek(result.org + 11), 2, `${a} ${b}`);
  }
});

test('a wide portamento rises all the way, and slides stop at the ends of the range', async () => {
  const porta = flowSong([0], [[64, [{ 0: { note: 'C-4', instrument: 0 }, 1: { note: 'C-8', fx: 'GFF' },
    ...Object.fromEntries([...Array(62)].map((_, i) => [i + 2, { fx: 'G00' }])) }, {}, {}]]]);
  let { frames } = await run(porta, 64 * 6);
  const f = frames.slice(6).map((x) => voice(x.regs, 0).freq);
  assert.ok(f.every((x, i) => i === 0 || x >= f[i - 1]), 'never falls');
  assert.equal(f[f.length - 1], freqOf('C-8'));
  const down = flowSong([0], [[16, [{ 0: { note: 'C-1', instrument: 0, fx: 'E80' },
    ...Object.fromEntries([...Array(15)].map((_, i) => [i + 1, { fx: 'E00' }])) }, {}, {}]]]);
  ({ frames } = await run(down, 96));
  const g = frames.map((x) => voice(x.regs, 0).freq);
  assert.ok(g.every((x, i) => i === 0 || x <= g[i - 1]), 'never wraps upward');
  assert.equal(g[95], 0);
  const up = flowSong([0], [[64, [{ 0: { note: 'B-7', instrument: 0, fx: 'FDF' },
    ...Object.fromEntries([...Array(63)].map((_, i) => [i + 1, { fx: 'F00' }])) }, {}, {}]]]);
  ({ frames } = await run(up, 64 * 6));
  const h = frames.map((x) => voice(x.regs, 0).freq);
  // The slide moves at most $7fff from its note (a signed 16-bit offset), and holds there.
  assert.ok(h.every((x, i) => i === 0 || x >= h[i - 1]), 'never wraps downward');
  assert.equal(h[h.length - 1], Math.min(0xffff, freqOf('B-7') + 0x7fff));
  const fall = flowSong([0], [[64, [{ 0: { note: 'C-8', instrument: 0, fx: 'E80' },
    ...Object.fromEntries([...Array(63)].map((_, i) => [i + 1, { fx: 'E00' }])) }, {}, {}]]]);
  ({ frames } = await run(fall, 64 * 6));
  assert.equal(voice(frames[64 * 6 - 1].regs, 0).freq, freqOf('C-8') - 0x7fff);
});

test('a wide portamento cut short holds where it got to', async () => {
  // C-4 to B-8 is more than $7fff away; at 20 frames a row, row 1's GFF gets most of the way.
  const s = flowSong([0], [[4, [{ 0: { note: 'C-4', instrument: 0 }, 1: { note: 'B-8', fx: 'GFF' } }, {}, {}]]]);
  s.sid.speed = 20;
  const { frames } = await run(s, 80);
  const f = frames.map((x) => voice(x.regs, 0).freq);
  assert.ok(f[39] - freqOf('C-4') > 0x7fff, `reached ${f[39]}`);
  assert.deepEqual(f.slice(40, 79), Array(39).fill(f[39]));
});

test('a vibrato that changes under a running one starts over at its new speed', async () => {
  const s = flowSong([0], [[16, [{ 0: { note: 'C-5', instrument: 0, fx: 'H44' }, 1: { fx: 'H00' }, 2: { fx: 'H84' },
    ...Object.fromEntries([...Array(13)].map((_, i) => [i + 3, { fx: 'H00' }])) }, {}, {}]]]);
  const { frames } = await run(s, 96);
  // After row 2 (frame 12), H84's quarter period is 2 frames: the offset turns every 4 frames.
  const off = frames.slice(12, 40).map((x) => voice(x.regs, 0).freq - freqOf('C-5'));
  const turns = off.map((x, i) => (i > 0 && i < off.length - 1 && Math.sign(x - off[i - 1]) !== Math.sign(off[i + 1] - x) ? i : null)).filter((i) => i !== null);
  assert.ok(turns.length >= 6, `turns at ${turns}`);
  assert.ok(turns.slice(1).every((t, i) => t - turns[i] === 4), `turns at ${turns}`);
});

test('reports IT settings the SID cannot carry: gains, a volume on a portamento note', () => {
  const s = flowSong([0], [[2, [{ 0: { note: 'C-5', instrument: 0 }, 1: { note: 'D-5', fx: 'G10', vol: 'v00' } }, {}, {}]]]);
  s.mixvol = 0;
  s.samples[0].volume = 0;
  const text = [...compileSid(s, { driver }).warnings.keys()].join('\n');
  assert.match(text, /mixvol 0 is not carried over/);
  assert.match(text, /pulse: volume 0 is not carried over/);
  assert.match(text, /volume on a G portamento note is ignored/);
});

test('rejects a pulse speed that cannot turn round and an effect with no frames', () => {
  const s = song();
  s.samples[0].sid.pulse.speed = -128;
  s.sid.sfx[0].frames = 0;
  const errors = validateSong(s, { sid: true }).join('\n');
  assert.match(errors, /pulse.speed must be -127..127/);
  assert.match(errors, /frames 1..255/);
});

test('a carried pulse sweep keeps the limits it started with', async () => {
  const s = flowSong([0], [[32, [{ 0: { note: 'C-3', instrument: 0 }, 4: { note: 'D-3', instrument: 2 },
    8: { note: 'C-5', instrument: 3 }, 12: { note: 'E-3', instrument: 2 } }, {}, {}]]]);
  s.samples[0].sid.pulse = { width: 0x400, speed: -40, min: 0x300, max: 0x800 };
  s.samples.push({ name: 'carry', sid: { adsr: [0, 0, 15, 0], wave: ['pulse'], pulse: 'carry' } },
    { name: 'hat', sid: { adsr: [0, 0, 15, 0], wave: ['noise'] } });
  const { frames, result } = await run(s, 32 * 6);
  assert.equal(result.warnings.size, 0);
  const pw = frames.map((f) => voice(f.regs, 0).pw);
  assert.ok(pw.every((w) => w >= 0x200 && w < 0x900), `widths ${Math.min(...pw).toString(16)}..${Math.max(...pw).toString(16)}`);
  assert.ok(new Set(pw.slice(30)).size > 10, 'still sweeping');
});

test('a difference passed on through an order that plays the same is still reported', () => {
  // Order 0 and section s (order 1) pick different instruments, then both go through the empty
  // order 2 to order 3's bare note.
  const s = flowSong([0, 1, 2, 3], [
    [2, [{ 0: { note: 'C-5', instrument: 0 }, 1: { fx: 'B02' } }, {}, {}]],
    [1, [{ 0: { note: 'C-5', instrument: 1 } }, {}, {}]],
    [1, [{}, {}, {}]],
    [1, [{ 0: { note: 'D-5' } }, {}, {}]],
  ]);
  s.sid.sections = { s: 1 };
  assert.match([...compileSid(s, { driver }).warnings.keys()].join('\n'), /order 3 plays differently after order 2/);
});

test('rows after a jump do not make an order look different', () => {
  // Order 2 jumps on row 0; its row 1 (a bare J00) never plays, whatever J memory arrives.
  const s = flowSong([0, 1, 2, 3], [
    [2, [{ 0: { note: 'C-5', instrument: 0, fx: 'J47' }, 1: { fx: 'B02' } }, {}, {}]],
    [1, [{ 0: { note: 'C-5', instrument: 0 } }, {}, {}]],
    [2, [{ 0: { note: 'C-5', instrument: 0 } }, { 0: { fx: 'B03' } }, {}].map((ch, c) => (c ? ch : { ...ch, 1: { fx: 'J00' } }))],
    [1, [{ 0: { note: 'D-5', instrument: 0 } }, {}, {}]],
  ]);
  s.sid.sections = { s: 1 };
  assert.doesNotMatch([...compileSid(s, { driver }).warnings.keys()].join('\n'), /plays differently/);
});

test('a WAV render takes the model asked for, also from an order', async () => {
  const s = song();
  const { psid, org } = compileSid(s, { driver });
  const w = await loadCrsid();
  const render = (model, order) => renderWav(w, psid, org, { seconds: 0.5, order, model });
  for (const order of [null, 0]) assert.notDeepEqual(render(6581, order), render(8580, order), `order ${order}`);
});

test('A and T on one row compile to one speed command', () => {
  const s = flowSong([0], [[2, [{ 0: { note: 'C-5', instrument: 0, fx: 'A04' } }, { 0: { fx: 'T96' } }, {}]]]);
  s.sid.funktempo = true;
  const { symbols, psid, org } = compileSid(s, { driver });
  const data = psid.slice(0x7e + symbols.get('vars_end') - org);
  const speeds = [...data].map((b, i) => (b === 0xb6 && data[i + 1] === 4 && data[i + 2] === 3 ? i : null)).filter((i) => i !== null);
  assert.equal(speeds.length, 1);
});

test('a carried filter sweeps on across notes, and only the voice playing it is routed', async () => {
  const s = flowSong([0], [[16, [{ 0: { note: 'C-3', instrument: 2 }, 4: { note: 'D-3', instrument: 3 }, 8: { note: 'E-3', instrument: 3 } }, {}, {}]]]);
  s.samples.push({ name: 'filtered', sid: { adsr: [0, 0, 15, 0], wave: ['saw'], filter: { mode: 'low', cutoff: 256, speed: 1, max: 2047 } } },
    { name: 'carry', sid: { adsr: [0, 0, 15, 0], wave: ['saw'], filter: 'carry' } });
  const { frames } = await run(s, 70);
  const cut = frames.map((f) => f.regs[22]);
  assert.ok(cut.slice(1).every((c, i) => c === cut[i] + 1), `cutoff ${cut.slice(20, 30)}`); // no restart at frames 24, 48
  assert.ok(frames.every((f) => (f.regs[23] & 7) === 1));
});

test('hardRestartAdsr "keep" drops only the gate before a note', async () => {
  const s = flowSong([0], [[4, [{ 0: { note: 'C-4', instrument: 0 }, 2: { note: 'D-4' } }, {}, {}]]]);
  s.samples[0].sid.adsr = [1, 2, 9, 4];
  s.sid.hardRestartAdsr = 'keep';
  const { frames } = await run(s, 14);
  // Row 2's note starts at frame 12: frames 10-11 have the gate off and the instrument's ADSR.
  for (const f of [10, 11]) assert.deepEqual([voice(frames[f].regs, 0).ctrl & 1, voice(frames[f].regs, 0).ad, voice(frames[f].regs, 0).sr], [0, 0x12, 0x94]);
  assert.equal(voice(frames[12].regs, 0).ctrl & 1, 1);
  s.sid.hardRestartAdsr = [0, 0];
  const again = (await run(s, 14)).frames;
  assert.deepEqual([voice(again[11].regs, 0).ad, voice(again[11].regs, 0).sr], [0, 0]);
});
