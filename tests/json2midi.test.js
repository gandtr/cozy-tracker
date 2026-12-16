// tools/json2midi.js: the Standard MIDI File it writes, read back by a strict reader written here
// (no running status, every length exact), and its note onsets checked against the analysis trace.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { songToMidi, reportText } from '../tools/json2midi.js';
import { analyzeSongCore } from '../tools/analysis-core.js';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const NAMES = ['C-', 'C#', 'D-', 'D#', 'E-', 'F-', 'F#', 'G-', 'G#', 'A-', 'A#', 'B-'];
const semi = (n) => NAMES.indexOf(n.slice(0, 2)) + 12 * Number(n[2]);
const isNote = (n) => typeof n === 'string' && /^[A-G][-#][0-9]$/.test(n);

/**
 * A strict SMF reader: { format, ppq, tracks: [{ name, events: [{ tick, type, ... }] }] }. Refuses a
 * bad chunk id or length, a truncated or over-long quantity, running status, a track without
 * End-of-Track as its last event, and trailing bytes.
 */
function readSmf(bytes) {
  const b = Buffer.from(bytes);
  assert.equal(b.toString('latin1', 0, 4), 'MThd');
  assert.equal(b.readUInt32BE(4), 6);
  const format = b.readUInt16BE(8), ntrks = b.readUInt16BE(10), ppq = b.readUInt16BE(12);
  assert.ok(!(ppq & 0x8000), 'a PPQ division');
  let at = 14;
  const tracks = [];
  for (let n = 0; n < ntrks; n++) {
    assert.equal(b.toString('latin1', at, at + 4), 'MTrk', `chunk ${n} at ${at}`);
    const end = at + 8 + b.readUInt32BE(at + 4);
    assert.ok(end <= b.length, 'chunk inside the file');
    at += 8;
    const vlq = () => { let v = 0; for (let i = 0; i < 4; i++) { const x = b[at++]; v = v * 128 + (x & 0x7f); if (!(x & 0x80)) return v; } assert.fail('quantity longer than four bytes'); };
    const events = [];
    let tick = 0, name = null, ended = false;
    while (at < end) {
      assert.ok(!ended, 'nothing after End-of-Track');
      tick += vlq();
      const status = b[at++];
      assert.ok(status & 0x80, `a status byte at ${at - 1} (no running status)`);
      if (status === 0xff) {
        const type = b[at++], len = vlq(), data = b.subarray(at, at + len);
        at += len;
        assert.ok(at <= end, 'meta inside its chunk');
        if (type === 0x2f) { assert.equal(len, 0); ended = true; events.push({ tick, type: 'end' }); }
        else if (type === 0x03) { name = data.toString('utf8'); events.push({ tick, type: 'name', text: name }); }
        else if (type === 0x06) events.push({ tick, type: 'marker', text: data.toString('utf8') });
        else if (type === 0x51) { assert.equal(len, 3); events.push({ tick, type: 'tempo', us: data.readUIntBE(0, 3) }); }
        else if (type === 0x58) { assert.equal(len, 4); events.push({ tick, type: 'meter', num: data[0], den: 2 ** data[1] }); }
        else assert.fail(`unexpected meta ${type.toString(16)}`);
      } else {
        const kind = status & 0xf0, channel = status & 15;
        if (kind === 0x90 || kind === 0x80) {
          const key = b[at++], vel = b[at++];
          assert.ok(key < 128 && vel < 128, 'data bytes');
          events.push({ tick, type: kind === 0x90 && vel > 0 ? 'on' : 'off', channel, key, velocity: vel });
        } else if (kind === 0xc0) { const program = b[at++]; assert.ok(program < 128); events.push({ tick, type: 'program', channel, program }); }
        else assert.fail(`unexpected status ${status.toString(16)}`);
      }
    }
    assert.ok(ended && at === end, `chunk ${n} ends with End-of-Track at its declared length`);
    tracks.push({ name, events });
  }
  assert.equal(at, b.length, 'no trailing bytes');
  return { format, ppq, tracks };
}

/** Seconds at a MIDI tick, through the conductor track's tempo map. */
function clock(smf) {
  const tempos = smf.tracks[0].events.filter((e) => e.type === 'tempo');
  assert.equal(tempos[0].tick, 0, 'a tempo at tick 0');
  return (tick) => {
    let s = 0;
    for (let i = 0; i < tempos.length && tempos[i].tick < tick; i++) {
      const until = Math.min(tick, tempos[i + 1]?.tick ?? Infinity);
      s += (until - tempos[i].tick) * tempos[i].us / 1e6 / smf.ppq;
    }
    return s;
  };
}
/** Every note of a parsed file: { track, name, channel, key, velocity, tick, off } (offs paired first in, first out). */
function notesOf(smf, report) {
  const notes = [];
  smf.tracks.forEach((t, track) => {
    const open = new Map();
    for (const e of t.events) {
      const k = `${e.channel}:${e.key}`;
      if (e.type === 'on') { const n = { track, name: t.name, channel: e.channel, key: e.key, velocity: e.velocity, tick: e.tick, off: null, instrument: report?.tracks[track - 1].instrument }; notes.push(n); (open.get(k) ?? open.set(k, []).get(k)).push(n); }
      else if (e.type === 'off') { const n = open.get(k)?.shift(); assert.ok(n, `an off for ${t.name} key ${e.key} at ${e.tick} ends a note`); n.off = e.tick; }
    }
    for (const list of open.values()) assert.equal(list.length, 0, `${t.name}: every note ends`);
  });
  for (const n of notes) assert.ok(n.off > n.tick, 'a note lasts at least a tick');
  return notes;
}

/**
 * Note onsets from the analysis trace of a song the walk plays straight through: [{ seconds, key,
 * instrument }]. A row starts where the trace's clock left the row before it; an SDx note starts x
 * ticks in. `from`, `to`: the trace rows to read, and the seconds are from the first of them.
 */
function traceOnsets(song, timeline, from = 0, to = timeline.length) {
  const t0 = from ? timeline[from - 1].seconds : 0, out = [];
  const sample = [];
  // the instrument each channel holds when the rows begin: the last one set before them
  for (let i = 0; i < from; i++) song.patterns[timeline[i].pattern].channels.forEach((ch, c) => { if (ch[timeline[i].row]?.instrument !== undefined) sample[c] = ch[timeline[i].row].instrument; });
  for (let i = from; i < to; i++) {
    const r = timeline[i], start = (i ? timeline[i - 1].seconds : 0) - t0, tickSeconds = (r.seconds - (i ? timeline[i - 1].seconds : 0)) / r.speed;
    song.patterns[r.pattern].channels.forEach((ch, c) => {
      const ev = ch[r.row];
      if (!ev) return;
      const delay = /^SD/i.test(ev.fx ?? '') ? (parseInt(ev.fx.slice(2), 16) || 1) : 0;
      if (delay >= r.speed) return;
      if (ev.instrument !== undefined) sample[c] = ev.instrument;
      if (isNote(ev.note)) {
        // (the trace shows a voice at its row's end: a short drum hit has gone by then)
        if (r.voices[c] && !delay) assert.equal(r.voices[c].semi, semi(ev.note) + (song.samples[sample[c]].sid?.transpose ?? 0), `the trace sounds ${ev.note} on channel ${c}`);
        out.push({ seconds: start + delay * tickSeconds, key: semi(ev.note), instrument: sample[c], tickSeconds });
      }
    });
  }
  return out;
}
/**
 * Each expected onset has its own MIDI note on its instrument's track within `within` seconds (default: one
 * tracker tick), on the written key for a pitched instrument (a drum's key is its General MIDI one).
 */
function assertOnsets(expected, actual, what, within) {
  assert.equal(actual.length, expected.length, `${what}: ${expected.length} notes`);
  const left = [...actual];
  for (const e of expected) {
    const mine = (n) => n.instrument === e.instrument && (n.channel === 9 || n.key === e.key);
    const i = left.findIndex((n) => mine(n) && Math.abs(n.seconds - e.seconds) <= (within ?? e.tickSeconds) + 1e-6);
    assert.ok(i >= 0, `${what}: instrument ${e.instrument} key ${e.key} at ${e.seconds.toFixed(4)} s (within ${(within ?? e.tickSeconds).toFixed(4)} s); nearest of its own: ` +
      `${left.filter(mine).map((n) => n.seconds.toFixed(4)).slice(0, 4).join(', ')}`);
    left.splice(i, 1);
  }
}

const sq = { name: 'lead', synth: { wave: 'square' } };
const bass = { name: 'bass', synth: { wave: 'triangle' } };
const KIT = [
  { name: 'kick', synth: { preset: 'kick.punch' } }, { name: 'snare', synth: { preset: 'snare.tight' } },
  { name: 'hat', synth: { preset: 'hat.closed' } }, { name: 'open hat', synth: { preset: 'hat.open' } },
  { name: 'clap', synth: { preset: 'clap' } }, { name: 'tom', synth: { preset: 'tom.round' } },
  { name: 'cymbal', synth: { preset: 'cymbal.crash' } }, { name: 'shaker', synth: { preset: 'shaker' } },
];
const pat = (channels, rows = 16) => ({ rows, channels });
const song = (patterns, extra = {}) => ({ title: 'test', bpm: 120, ticks: 6, samples: [sq, bass], order: patterns.map((_, i) => i), patterns, ...extra });
const export_ = (s, opts) => { const m = songToMidi(s, opts); return { ...m, smf: readSmf(m.bytes) }; };
const codes = (list) => list.map((d) => d.code);

test('a format 1 file: a conductor track, then one named track per instrument, not per channel', () => {
  // the lead plays on channels 0 and 2, the bass on channel 1; channel 0 also plays the bass once
  const s = song([pat([
    { 0: { note: 'C-5', instrument: 0 }, 8: { note: 'G-4', instrument: 1 } },
    { 0: { note: 'C-4', instrument: 1 }, 4: { note: 'E-4' } },
    { 2: { note: 'E-5', instrument: 0 }, 6: { note: '^^' } },
  ])]);
  const { smf, report, bytes } = export_(s);
  assert.equal(smf.format, 1);
  assert.equal(smf.ppq, 480);
  assert.deepEqual(smf.tracks.map((t) => t.name), ['test', 'lead', 'bass']);
  assert.equal(report.bytes, bytes.length);
  const notes = notesOf(smf);
  assert.deepEqual(notes.filter((n) => n.name === 'lead').map((n) => [n.tick, n.key, n.off]), [[0, 60, 960], [240, 64, 720]]);
  // the bass: C-4 until E-4 on its channel, E-4 to the end, and G-4 on the lead's channel from row 8
  assert.deepEqual(notes.filter((n) => n.name === 'bass').map((n) => [n.tick, n.key, n.off]), [[0, 48, 480], [480, 52, 1920], [960, 55, 1920]]);
  // one MIDI channel and one program per pitched track, neither on channel 10
  const programs = smf.tracks.slice(1).map((t) => t.events.find((e) => e.type === 'program'));
  assert.deepEqual(programs.map((p) => p.channel), [0, 1]);
  assert.deepEqual(report.tracks.map((t) => [t.track, t.name, t.instrument, t.channel, t.drums, t.notes, t.program]),
    [[1, 'lead', 0, 1, false, 2, programs[0].program], [2, 'bass', 1, 2, false, 3, programs[1].program]]);
  // every track ends where the song does
  for (const t of smf.tracks) assert.equal(t.events.at(-1).tick, 1920);
  assert.match(reportText({ report }), /format 1, 3 tracks, 480 ppq, 4 rows per beat, 4 beats, 2\.00 s, tempo 120/);
});

test('an instrument that plays nothing gets no track and is listed', () => {
  const { smf, report } = export_(song([pat([{ 0: { note: 'C-5', instrument: 0 } }])]));
  assert.deepEqual(smf.tracks.map((t) => t.name), ['test', 'lead']);
  assert.deepEqual(report.unused, ['bass']);
});

test('drums go to channel 10 on the General MIDI key their preset or name gives', () => {
  const hits = Object.fromEntries(KIT.map((_, i) => [i * 2, { note: 'C-5', instrument: i }]));
  const s = song([pat([hits, { 0: { note: 'C-5', instrument: 8 } }], 32)], { samples: [...KIT, sq] });
  const { smf, report } = export_(s);
  const notes = notesOf(smf);
  const drum = (name) => notes.filter((n) => n.name === name).map((n) => [n.channel, n.key]);
  assert.deepEqual(KIT.map((k) => drum(k.name)), [[[9, 36]], [[9, 38]], [[9, 42]], [[9, 46]], [[9, 39]], [[9, 45]], [[9, 49]], [[9, 70]]]);
  assert.deepEqual(drum('lead'), [[0, 60]], 'the pitched lead stays off channel 10');
  for (const t of smf.tracks.slice(1, 9)) assert.ok(!t.events.some((e) => e.type === 'program'), 'no program change on the drum channel');
  assert.deepEqual(report.tracks.filter((t) => t.drums).map((t) => [t.channel, t.key, t.guessed]),
    [[10, 'Bass Drum 1', false], [10, 'Acoustic Snare', false], [10, 'Closed Hi-Hat', false], [10, 'Open Hi-Hat', false], [10, 'Hand Clap', false],
      [10, 'Tom', false], [10, 'Crash Cymbal 1', false], [10, 'Maracas', false]]);
  assert.ok(!codes(report.approximated).includes('drum-key'));
});

test('drum names decide before the wave, toms take their key from the note, and an unknown one is reported', () => {
  const samples = [
    { name: 'clock tick', synth: { wave: 'kick' } },            // a tick built from the kick wave is not a kick
    { name: 'floor tom', synth: { preset: 'tom.round' } },
    { name: 'thing', synth: { wave: 'noise' }, role: 'percussion' },
    { name: 'noise', synth: { wave: 'noise' }, role: 'pitched' }, // the role overrides the name
    { name: 'timpani', synth: { preset: 'perc.timpani' } },      // tuned percussion keeps its notes
    { name: 'ride', synth: { wave: 'noise' } },
  ];
  const s = song([pat([{ 0: { note: 'C-5', instrument: 0 }, 2: { note: 'G-4', instrument: 1 }, 4: { note: 'C-5', instrument: 1 }, 6: { note: 'C-6', instrument: 1 },
    8: { note: 'C-5', instrument: 2 }, 10: { note: 'D-5', instrument: 3 }, 12: { note: 'A-3', instrument: 4 }, 14: { note: 'C-5', instrument: 5 } }])], { samples });
  const { smf, report } = export_(s);
  const notes = notesOf(smf);
  assert.deepEqual(notes.map((n) => [n.name, n.channel, n.key]), [['clock tick', 9, 76], ['floor tom', 9, 43], ['floor tom', 9, 45], ['floor tom', 9, 50],
    ['thing', 9, 42], ['noise', 0, 62], ['timpani', 1, 45], ['ride', 9, 51]]);
  assert.equal(smf.tracks.find((t) => t.name === 'timpani').events.find((e) => e.type === 'program').program, 47);
  const guess = report.approximated.find((d) => d.code === 'drum-key');
  assert.equal(guess.count, 2, 'the tick and the unnamed noise are guesses');
  assert.deepEqual(report.tracks.filter((t) => t.guessed).map((t) => t.name), ['clock tick', 'thing']);
});

test('the tempo map: bpm and speed set the tempo of a row a fixed share of a beat', () => {
  const one = (extra, opts) => export_(song([pat([{ 0: { note: 'C-5', instrument: 0 }, 4: { note: 'D-5' } }])], extra), opts);
  const tempo = (m) => m.smf.tracks[0].events.filter((e) => e.type === 'tempo').map((e) => [e.tick, e.us]);
  // speed 6: four rows a beat, the tempo is the song's bpm
  let m = one({});
  assert.deepEqual(tempo(m), [[0, 500000]]);
  assert.equal(m.report.rowsPerBeat, 4);
  assert.equal(notesOf(m.smf)[1].tick, 480, 'row 4 is one beat in');
  assert.deepEqual(m.smf.tracks[0].events.find((e) => e.type === 'meter'), { tick: 0, type: 'meter', num: 4, den: 4 });
  // speed 3 at the same bpm: eight rows a beat, the same tempo
  m = one({ ticks: 3 });
  assert.deepEqual([tempo(m), m.report.rowsPerBeat, notesOf(m.smf)[1].tick], [[[0, 500000]], 8, 240]);
  // speed 5 is no whole share of a beat: four rows a beat at the tempo that makes them last 5 ticks (144 bpm)
  m = one({ ticks: 5 });
  assert.deepEqual([tempo(m), m.report.rowsPerBeat, m.report.tempo.initial], [[[0, Math.round(4 * 5 * 2.5e6 / 120)]], 4, 144]);
  assert.ok(Math.abs(m.report.seconds - 16 * 5 * 2.5 / 120) < 1e-4);
  // the grid and the meter can be chosen
  m = one({}, { ppq: 96, rowsPerBeat: 2, meter: [6, 8] });
  assert.deepEqual([m.smf.ppq, tempo(m), notesOf(m.smf)[1].tick], [96, [[0, 250000]], 192]);
  assert.deepEqual(m.smf.tracks[0].events.find((e) => e.type === 'meter'), { tick: 0, type: 'meter', num: 6, den: 8 });
  assert.throws(() => songToMidi(song([pat([{}])]), { rowsPerBeat: 7 }), /rowsPerBeat 7/);
  assert.throws(() => songToMidi(song([pat([{}])]), { ppq: 10 }), /ppq 10/);
  assert.throws(() => songToMidi(song([pat([{}])]), { meter: [4, 3] }), /meter/);
  assert.throws(() => songToMidi({ samples: [] }), /Invalid song/);
});

test('a song with tempo and speed changes: tempo events on their rows, onsets within a tick of the analysis trace', () => {
  // 120 bpm speed 6; T96 (150 bpm) on row 8; A03 on row 16 of the second pattern; TA0, A06 later; a delayed note and drums
  const lead = {}, low = {}, drums = {};
  for (let r = 0; r < 32; r += 2) lead[r] = { note: NAMES[r % 12] + 5, ...(r === 0 ? { instrument: 0 } : {}) };
  for (let r = 0; r < 32; r += 4) low[r] = { note: 'C-4', ...(r === 0 ? { instrument: 1 } : {}) };
  for (let r = 0; r < 32; r += 4) drums[r] = { note: 'C-5', instrument: 2 };
  for (let r = 2; r < 32; r += 4) drums[r] = { note: 'C-5', instrument: 3, fx: 'SD2' };
  const p0 = pat([{ ...lead }, { ...low, 8: { ...low[8], fx: 'T96' } }, drums], 32);
  const p1 = pat([{ ...lead, 16: { ...lead[16], fx: 'A03' } }, { ...low, 24: { ...low[24], fx: 'TA0' } }, { ...drums, 28: { ...drums[28], fx: 'A06' } }], 32);
  const s = song([p0, p1], { samples: [sq, bass, KIT[0], KIT[2]] });
  const { smf, report } = export_(s);
  const row = 120;
  assert.deepEqual(smf.tracks[0].events.filter((e) => e.type === 'tempo').map((e) => [e.tick, e.us]), [
    [0, 500000],                          // 120 bpm, speed 6
    [8 * row, 400000],                    // T96: 150 bpm
    [(32 + 16) * row, 200000],            // A03: rows half as long
    [(32 + 24) * row, 187500],            // TA0: 160 bpm at speed 3
    [(32 + 28) * row, 375000],            // A06: 160 bpm at speed 6
  ]);
  assert.deepEqual(report.tempo, { initial: 120, changes: 4, slowest: 120, fastest: 320 });
  const a = analyzeSongCore(s, { trace: true });
  assert.deepEqual(a.errors, []);
  assert.equal(a.timeline.length, 64, 'the trace plays the two patterns straight through');
  assert.ok(Math.abs(report.seconds - a.metrics.seconds) < 1e-3, `${report.seconds} s against the analysis' ${a.metrics.seconds} s`);
  const at = clock(smf);
  assert.ok(Math.abs(at(smf.tracks[0].events.at(-1).tick) - a.timeline.at(-1).seconds) < 1e-4, 'the file ends where the trace does');
  const expected = traceOnsets(s, a.timeline), actual = notesOf(smf, report).map((n) => ({ ...n, seconds: at(n.tick) }));
  assert.equal(expected.length, 32 + 16 + 16 + 16);
  assertOnsets(expected, actual, 'tempo song');
  // tighter than a tick here: every onset is on a row or a whole tick of one (the tempo is whole microseconds a beat)
  assertOnsets(expected, actual, 'tempo song, exactly', 1e-4);
  // the delayed hat is two ticks into its row: a third of a row at speed 6
  assert.equal(notesOf(smf).find((n) => n.name === 'hat').tick, 2 * row + 40);
});

test('a tempo slide is one tempo per row that keeps the row\'s length, and is reported', () => {
  // T12 on row 2 at speed 6: ticks at 120, 122, 124, 126, 128, 130 bpm
  const s = song([pat([{ 0: { note: 'C-5', instrument: 0 }, 2: { fx: 'T12' }, 3: { note: 'D-5' } }], 4)]);
  const { smf, report } = export_(s);
  const seconds = [120, 122, 124, 126, 128, 130].reduce((n, bpm) => n + 2.5 / bpm, 0);
  const tempos = smf.tracks[0].events.filter((e) => e.type === 'tempo');
  assert.deepEqual(tempos.map((e) => e.tick), [0, 240, 360]);
  assert.equal(tempos[1].us, Math.round(seconds * 4e6));
  assert.equal(tempos[2].us, Math.round(4 * 6 * 2.5e6 / 130), 'the tempo the slide reached holds');
  assert.ok(Math.abs(clock(smf)(360) - (2 * 6 * 2.5 / 120 + seconds)) < 1e-5);
  assert.deepEqual(report.approximated.find((d) => d.code === 'tempo-slide').first, { order: 0, row: 2, channel: null });
});

const adaptive = () => {
  // four sections; each loops on itself with a jump back, as a game plays them; "combat" is two orders and has its own
  // tempo, so the outro sets its tempo again: a game can enter a section from any other, and the file plays them in order
  const bar = (root, extra = {}) => pat([
    { 0: { note: `${root}5`, instrument: 0 }, 4: { note: `${root}5` }, 8: { note: `${root}6` }, 12: { note: '^^' } },
    { 0: { note: `${root}3`, instrument: 1 }, 8: { note: `${root}4` }, ...extra },
    { 0: { note: 'C-5', instrument: 2 }, 4: { note: 'C-5', instrument: 3 }, 8: { note: 'C-5', instrument: 2 }, 12: { note: 'C-5', instrument: 3 } },
  ]);
  return song([bar('C-'), bar('D-', { 15: { fx: 'B01' } }), bar('E-', { 0: { note: 'E-3', instrument: 1, fx: 'T8C' } }), bar('F-', { 15: { fx: 'B02' } }),
    bar('G-', { 0: { note: 'G-3', instrument: 1, fx: 'T78' }, 15: { fx: 'B04' } })], {
    samples: [sq, bass, KIT[0], KIT[1]],
    adaptive: { layers: [{ name: 'drums', channels: [2], above: 0.5 }], sections: { intro: [0, 0], explore: [1, 1], combat: [2, 3], outro: [4, 4] }, loop: 'explore' },
  });
};

test('an adaptive song: a marker at every section, each section written once, onsets within a tick of the trace', () => {
  const s = adaptive();
  const { smf, report } = export_(s);
  const row = 120, markers = smf.tracks[0].events.filter((e) => e.type === 'marker');
  assert.deepEqual(markers.map((m) => [m.text, m.tick]), [['intro', 0], ['explore', 16 * row], ['combat', 32 * row], ['outro', 64 * row]]);
  assert.deepEqual(report.markers.map((m) => [m.name, m.order, m.tick, m.beat, m.loop ?? false]),
    [['intro', 0, 0, 0, false], ['explore', 1, 1920, 4, true], ['combat', 2, 3840, 8, false], ['outro', 4, 7680, 16, false]]);
  // the jumps back are not followed, and say so: the file is the five orders, once
  assert.equal(smf.tracks[0].events.at(-1).tick, 80 * row);
  assert.equal(report.rows, 80);
  const jump = report.dropped.find((d) => d.code === 'jump');
  assert.deepEqual([jump.count, jump.first], [3, { order: 1, row: 15, channel: null }]);
  // combat's tempo (T8C: 140 bpm) starts at its marker
  assert.deepEqual(smf.tracks[0].events.filter((e) => e.type === 'tempo').map((e) => [e.tick, e.us]), [[0, 500000], [32 * row, Math.round(60e6 / 140)], [64 * row, 500000]]);
  const at = clock(smf), notes = notesOf(smf, report).map((n) => ({ ...n, seconds: at(n.tick) }));
  assert.ok(Math.abs(report.markers[3].seconds - at(markers[3].tick)) < 1e-4);

  // The analysis walks each section from its start (a game enters there): the trace rows of a section, from its first.
  const a = analyzeSongCore(s, { trace: true });
  assert.deepEqual(a.errors, []);
  const sections = Object.entries(s.adaptive.sections);
  sections.forEach(([name, [first, last]], k) => {
    const from = a.timeline.findIndex((r) => r.order === first && r.row === 0);
    let to = from;
    while (to < a.timeline.length && !a.timeline[to].seam && a.timeline[to].order >= first && a.timeline[to].order <= last
      && (to === from || a.timeline[to].order * 1000 + a.timeline[to].row > a.timeline[to - 1].order * 1000 + a.timeline[to - 1].row)) to++;
    assert.equal(to - from, (last - first + 1) * 16, `the trace plays ${name} through once`);
    const t0 = at(markers[k].tick), t1 = k + 1 < markers.length ? markers[k + 1].tick : Infinity;
    const expected = traceOnsets(s, a.timeline, from, to);
    const actual = notes.filter((n) => n.tick >= markers[k].tick && n.tick < t1).map((n) => ({ ...n, seconds: n.seconds - t0 }));
    assert.equal(expected.length, (last - first + 1) * 9);
    assertOnsets(expected, actual, name);
  });
});

test('the shipped adaptive songs: markers are the sections, in order, and the length is the analysis\' order list', () => {
  for (const name of ['night_bus', 'siege_engine', 'siege_to_night']) {
    const s = JSON.parse(fs.readFileSync(path.join(ROOT, 'tests', 'fixtures', `${name}.json`), 'utf8'));
    const { smf, report } = export_(s);          // no sample files read: lengths of file samples are not needed for onsets
    const sections = Object.entries(s.adaptive.sections).sort((a, b) => a[1][0] - b[1][0]);
    assert.deepEqual(smf.tracks[0].events.filter((e) => e.type === 'marker').map((e) => e.text), sections.map(([n]) => n), name);
    assert.deepEqual(report.markers.map((m) => m.order), sections.map(([, r]) => r[0]));
    assert.equal(report.markers.filter((m) => m.loop).map((m) => m.name).join(), s.adaptive.loop ?? '');
    const a = analyzeSongCore(s);
    assert.ok(Math.abs(a.metrics.seconds - report.seconds) < 0.01, `${name}: ${report.seconds} s against ${a.metrics.seconds} s`);
    assert.ok(Math.abs(clock(smf)(smf.tracks[0].events.at(-1).tick) - report.seconds) < 0.01, `${name}: the tempo map adds up to the song`);
    const used = new Set(s.order.flatMap((p) => s.patterns[p].channels.flatMap((ch) => Object.values(ch).map((e) => e.instrument).filter((i) => i !== undefined))));
    assert.ok(smf.tracks.length - 1 <= used.size && smf.tracks.length > 1, `${name}: at most one track per instrument used`);
    assert.equal(new Set(report.tracks.map((t) => t.instrument)).size, report.tracks.length, 'no instrument has two tracks');
    notesOf(smf);
  }
});

test('every checked-in song exports to a file the strict reader takes, one track per instrument that plays', () => {
  const files = ['songs', 'tests/fixtures'].flatMap((d) => fs.readdirSync(path.join(ROOT, d)).filter((f) => f.endsWith('.json')).map((f) => path.join(d, f)));
  let n = 0;
  for (const f of files) {
    const s = JSON.parse(fs.readFileSync(path.join(ROOT, f), 'utf8'));
    if (!Array.isArray(s?.patterns)) continue;   // other JSON, not a song
    const { smf, report } = export_(s);          // no sample file is read
    const notes = notesOf(smf, report);
    assert.equal(smf.tracks.length, report.tracks.length + 1, f);
    assert.deepEqual(smf.tracks.slice(1).map((t) => t.name), report.tracks.map((t) => t.name), f);
    assert.equal(notes.length, report.tracks.reduce((sum, t) => sum + t.notes, 0), f);
    for (const t of report.tracks) assert.ok(t.drums ? t.channel === 10 : t.channel !== 10 && t.channel >= 1 && t.channel <= 16, `${f}: ${t.name} on channel ${t.channel}`);
    assert.ok(Math.abs(analyzeSongCore(s).metrics.seconds - report.seconds) < 0.01, `${f}: as long as the analysis' order list`);
    n++;
  }
  assert.ok(n >= 6, `${n} songs`);
});

test('notes end at the next note, a cut, a key off the sample answers to, volume 0 or the end of a one-shot', () => {
  const samples = [sq, { name: 'pad', synth: { wave: 'saw' }, susloop: { start: 0, end: 256 } }, KIT[0]];
  const s = song([pat([
    { 0: { note: 'C-5', instrument: 0 }, 2: { note: 'D-5' }, 4: { note: '^^' }, 6: { note: 'E-5', fx: 'SC3' }, 8: { note: 'F-5' }, 10: { vol: 'v00' }, 12: { note: 'G-5', vol: 'v32' }, 13: { note: '==' } },
    { 0: { note: 'C-4', instrument: 1 }, 3: { note: '==' }, 8: { note: 'D-4', instrument: 1, vol: 'v48' }, 9: { fx: 'D0F' }, 10: { fx: 'D0F' }, 11: { fx: 'D0F' }, 12: { fx: 'D0F' } },
    { 0: { note: 'C-5', instrument: 2 } },
  ])], { samples });
  const { smf, report } = export_(s);
  const notes = notesOf(smf), row = 120, tick = 20;
  const lead = notes.filter((n) => n.name === 'lead').map((n) => [n.key, n.tick / row, (n.off - n.tick) / tick, n.velocity]);
  assert.deepEqual(lead, [
    [60, 0, 12, 127],      // until the next note
    [62, 2, 12, 127],      // until ^^
    [64, 6, 3, 127],       // SC3: three ticks
    [65, 8, 12, 127],      // until v00
    [67, 12, 24, 64],      // == does not stop a plain sample: to the end of the song, at v32's velocity
  ]);
  const pad = notes.filter((n) => n.name === 'pad').map((n) => [n.key, n.tick / row, (n.off - n.tick) / tick, n.velocity]);
  // == releases a sustain loop; D0F takes 48 down by 15 on every tick: 33, 18, 3, then 0 on row 9's fourth tick
  assert.deepEqual(pad, [[48, 0, 18, 127], [50, 8, 6 + 3, 95]]);
  // the kick is a 0.24 s one-shot: 0.24 / (2.5 / 120) = 11.52 ticks, so it ends after its twelfth
  const [kick] = notes.filter((n) => n.name === 'kick');
  assert.deepEqual([kick.tick, kick.off], [0, 12 * tick]);
  assert.deepEqual(codes(report.dropped).sort(), ['keyoff', 'volume']);
  assert.equal(report.dropped.find((d) => d.code === 'volume').count, 1, 'row 9\'s slide, once (rows 10-12 slide a note that has ended)');
  assert.deepEqual(codes(report.approximated).sort(), ['held', 'program']);
});

test('note delays and retriggers land on their ticks; pattern loops and row delays are played out', () => {
  const s = song([pat([
    { 0: { note: 'C-5', instrument: 0 }, 1: { note: 'D-5', fx: 'SD3' }, 2: { note: 'E-5', fx: 'SD9' }, 3: { note: 'F-5', fx: 'Q02' } },
    { 3: { fx: 'SB1' }, 5: { fx: 'SE2' } },
  ], 8)]);
  const { smf, report } = export_(s);
  const row = 120, tick = 20;
  // rows 0-3 play twice (SB1), row 5 lasts three rows (SE2): 4 + 4 + 1 + 3 + 2 rows
  assert.equal(smf.tracks[0].events.at(-1).tick, 14 * row);
  assert.equal(report.rows, 12);
  assert.ok(Math.abs(report.seconds - 14 * 6 * 2.5 / 120) < 1e-4);
  assert.deepEqual(smf.tracks[0].events.filter((e) => e.type === 'tempo').length, 1, 'a row delay is a longer row, not a tempo');
  const pass = (r0) => [[60, r0], [62, r0 + row + 3 * tick], [65, r0 + 3 * row], [65, r0 + 3 * row + 2 * tick], [65, r0 + 3 * row + 4 * tick]];
  assert.deepEqual(notesOf(smf).map((n) => [n.key, n.tick]), [...pass(0), ...pass(4 * row)]);
  assert.deepEqual(report.approximated.find((d) => d.code === 'retrigger'), { code: 'retrigger', message: 'retriggers (Qxy): written as repeated notes at one velocity', count: 4, first: { order: 0, row: 3, channel: 0 } });
  assert.deepEqual(report.dropped.find((d) => d.code === 'late-delay').first, { order: 0, row: 2, channel: 0 });
});

test('the report names what MIDI notes cannot carry: dropped and approximated, counted, with the first place', () => {
  const samples = [{ ...sq, detune: 30 }, { name: 'env', synth: { wave: 'saw' }, instrument: { fadeout: 64 } }];
  const s = song([pat([
    { 0: { note: 'C-5', instrument: 0, fx: 'O10' }, 1: { fx: 'J37' }, 2: { fx: 'E04' }, 3: { fx: 'H42' }, 4: { note: 'G-5', fx: 'G10' }, 5: { fx: 'X40' }, 6: { vol: 'p32' }, 7: { fx: 'S91' },
      8: { fx: 'V30' }, 9: { fx: 'M20' }, 10: { fx: 'Z01' }, 11: { fx: 'R42' }, 12: { fx: 'I22' }, 13: { fx: 'J37' }, 15: { fx: 'B00' } },
    { 0: { note: 'C-4' }, 1: { note: 'C-9', instrument: 1, vol: 'v00' }, 2: { note: 'C-4', vol: 'v40' } },
  ])], { samples, channelpan: [16, 48] });
  const { report } = export_(s);
  const dropped = Object.fromEntries(report.dropped.map((d) => [d.code, d]));
  assert.deepEqual(Object.keys(dropped).sort(), ['arpeggio', 'channel-volume', 'detune', 'global-volume', 'it-instrument', 'jump', 'macro', 'mix', 'no-sample', 'pan',
    'pitch-slide', 'sample-offset', 'silent-note', 'sound-control', 'tremolo', 'tremor', 'vibrato']);
  assert.deepEqual([dropped['sample-offset'].count, dropped['sample-offset'].first], [1, { order: 0, row: 0, channel: 0 }]);
  assert.equal(dropped['sample-offset'].message, 'sample offsets (Oxx): the note starts from the top of its sample');
  assert.deepEqual([dropped.arpeggio.count, dropped.arpeggio.first.row], [2, 1]);
  assert.equal(dropped.pan.count, 2, 'X40 and the volume column\'s p32');
  assert.deepEqual(dropped['no-sample'].first, { order: 0, row: 0, channel: 1 });
  assert.equal(dropped.detune.first.instrument, 0);
  for (const d of [...report.dropped, ...report.approximated]) {
    assert.ok(typeof d.message === 'string' && d.message.length > 10 && Number.isInteger(d.count) && d.count >= 1, JSON.stringify(d));
    assert.deepEqual(Object.keys(d.first).filter((k) => k !== 'instrument').sort(), ['channel', 'order', 'row']);
  }
  assert.deepEqual(codes(report.approximated).sort(), ['held', 'portamento', 'program']);
  // as text, for the command line
  const text = reportText({ report });
  assert.match(text, /^dropped:$/m);
  assert.match(text, / {2}1 x sample offsets \(Oxx\): the note starts from the top of its sample \(first: order 0 row 0 channel 1\)/);
  assert.match(text, /^approximated:$/m);
  assert.equal(JSON.stringify(JSON.parse(JSON.stringify(report))), JSON.stringify(report), 'the report is plain JSON');
});

test('a SID song: rows last whole PAL frames, key offs end notes, and the SID-only features are reported', () => {
  const s = JSON.parse(fs.readFileSync(path.join(ROOT, 'tests', 'fixtures', 'sid_hedgerow_reel.json'), 'utf8'));
  const { smf, report } = export_(s);
  assert.ok(report.tracks.length >= 1 && report.tracks.every((t) => t.notes > 0));
  assert.ok(codes(report.dropped).includes('sid-instrument'));
  const a = analyzeSongCore(s, { trace: true });
  assert.deepEqual(a.errors, []);
  assert.ok(Math.abs(a.metrics.seconds - report.seconds) < 0.01, `${report.seconds} s against the analysis' ${a.metrics.seconds} s`);
  // the first order, which the trace plays from the start: every note within a row's tick
  const rows = s.patterns[s.order[0]].rows;
  assert.ok(a.timeline.slice(0, rows).every((r, i) => r.order === 0 && r.row === i), 'the trace starts with order 0');
  const at = clock(smf), end = at(rows * smf.ppq / report.rowsPerBeat);
  assert.ok(Math.abs(end - a.timeline[rows - 1].seconds) < 1e-3, 'order 0 lasts what the trace says');
  const starts = new Set(a.timeline.slice(0, rows).map((r, i) => (i ? a.timeline[i - 1].seconds : 0).toFixed(3)));
  const first = notesOf(smf).filter((n) => n.tick < rows * smf.ppq / report.rowsPerBeat);
  assert.ok(first.length > 0);
  for (const n of first) assert.ok(starts.has(at(n.tick).toFixed(3)), `a note at ${at(n.tick).toFixed(3)} s starts on a row of the trace`);
});

test('a SID song plays what the SID compiler keeps: no note delay, no cut, no volume slide; a key off ends the note', () => {
  const s = {
    title: 'sid', bpm: 150, ticks: 4, sid: { sections: { a: 0, b: 1 } }, order: [0, 0],
    samples: [{ name: 'lead', sid: { adsr: [0, 0, 15, 0], wave: ['saw'] } }, { name: 'snare', sid: { adsr: [0, 6, 0, 0], wave: [['noise', 'C-6'], ['noise', 'C-5']] } }],
    patterns: [{ rows: 8, channels: [
      { 0: { note: 'C-4', instrument: 0, fx: 'SD2' }, 1: { fx: 'D0F' }, 2: { fx: 'SC1' }, 4: { note: '==' }, 6: { note: 'E-4', vol: 'v32' } },
      { 2: { note: 'C-5', instrument: 1 } }, {},
    ] }],
  };
  const { smf, report } = export_(s);
  const row = smf.ppq / report.rowsPerBeat;
  // SD2 delays nothing, D0F and SC1 end nothing: C-4 sounds from its row to the key off; the snare is a drum
  assert.deepEqual(notesOf(smf).filter((n) => n.name === 'lead').map((n) => [n.key, n.tick / row, n.off / row, n.velocity]),
    [[48, 0, 4, 127], [52, 6, 8, 64], [48, 8, 12, 127], [52, 14, 16, 64]]);
  assert.deepEqual(notesOf(smf).filter((n) => n.name === 'snare').map((n) => [n.channel, n.key, n.tick / row]), [[9, 38, 2], [9, 38, 10]]);
  assert.deepEqual(smf.tracks[0].events.filter((e) => e.type === 'marker').map((e) => [e.text, e.tick / row]), [['a', 0], ['b', 8]]);
  // a row is whole PAL frames: speed 4 at 150 bpm is round(4 * 125 / 150) = 3 frames
  const frames = 3 / (985248 / 19656);
  assert.ok(Math.abs(report.seconds - 16 * frames) < 1e-3, `${report.seconds} s`);
  assert.ok(Math.abs(analyzeSongCore(s).metrics.seconds - report.seconds) < 1e-3);
  assert.deepEqual(codes(report.dropped), ['sid-instrument']);
  assert.throws(() => songToMidi(song([pat([{ 0: { fx: 'SEF' } }], 1024)], { order: Array(400).fill(0) }), { ppq: 32767, rowsPerBeat: 1 }), /longer than a MIDI file/);
});

test('more pitched instruments than MIDI channels share them, and say so', () => {
  const samples = Array.from({ length: 17 }, (_, i) => ({ name: `voice ${i}`, synth: { wave: 'square' } }));
  const s = song([pat([Object.fromEntries(samples.map((_, i) => [i, { note: 'C-5', instrument: i }]))], 32)], { samples });
  const { smf, report } = export_(s);
  assert.equal(smf.tracks.length, 18);
  const channels = report.tracks.map((t) => t.channel);
  assert.ok(!channels.includes(10), 'never the drum channel');
  assert.deepEqual(channels.slice(0, 15), [1, 2, 3, 4, 5, 6, 7, 8, 9, 11, 12, 13, 14, 15, 16]);
  assert.deepEqual(channels.slice(15), [1, 2]);
  assert.ok(codes(report.approximated).includes('channels'));
});

test('json2midi on the command line writes the file and the report, and refuses to write over its input', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cozy-midi-'));
  try {
    const tool = path.join(ROOT, 'tools', 'json2midi.js'), file = path.join(dir, 'song.json'), out = path.join(dir, 'out', 'song.mid'), rep = path.join(dir, 'report.json');
    fs.writeFileSync(file, JSON.stringify(adaptive()));
    const run = (...args) => spawnSync(process.execPath, [tool, ...args], { encoding: 'utf8' });
    let r = run(file, out, '--report', rep, '--ppq', '960');
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /format 1, 5 tracks, 960 ppq/);
    assert.match(r.stdout, /markers: intro @ beat 0, explore @ beat 4 \(loop\), combat @ beat 8, outro @ beat 16/);
    const smf = readSmf(fs.readFileSync(out));
    assert.equal(smf.ppq, 960);
    assert.deepEqual(JSON.parse(fs.readFileSync(rep, 'utf8')).markers.map((m) => m.name), ['intro', 'explore', 'combat', 'outro']);
    r = run(file, file);
    assert.equal(r.status, 1);
    assert.match(r.stderr, /refusing to overwrite the input/);
    r = run(file, out, '--ppq', 'fast');
    assert.equal(r.status, 1);
    assert.match(r.stderr, /--ppq takes a whole number\nUsage: node tools\/json2midi\.js/);
    r = run();
    assert.equal(r.status, 1);
    assert.match(r.stderr, /^Usage: node tools\/json2midi\.js/);
    fs.writeFileSync(file, '{"samples":[],"patterns":[],"order":[]}');
    r = run(file, out);
    assert.equal(r.status, 1);
    assert.match(r.stderr, /Invalid song/);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
