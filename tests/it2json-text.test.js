// tools/it2json.js on bytes json2it never writes: a malformed channel marker, text fields
// with bytes past ASCII, and a sample with a name but an empty DOS filename. Each is an
// error or a warning, never a raw TypeError or a silent change.
import test from 'node:test';
import assert from 'node:assert/strict';
import itwriter from '../vendor/itwriter/index.js';
import { resolveSample } from '../tools/resolve-sample.js';
import { itToSong, unpackPattern, songText } from '../tools/it2json.js';

const SONG = {
  title: 'text fields', bpm: 125, ticks: 6,
  samples: [{ name: 'a long sample name here', synth: { wave: 'square', cycle: 32 } }],
  patterns: [{ rows: 4, channels: [{ 0: { note: 'C-5', instrument: 0 } }] }], order: [0],
};
const build = (song) => Buffer.from(itwriter({ ...song, samples: song.samples.map(resolveSample) }));
const sampleHeader = (b, i = 0) => b.readUInt32LE(0xC0 + b.readUInt16LE(0x20) + 4 * b.readUInt16LE(0x22) + 4 * i);
const warningsOf = (b) => [...itToSong(new Uint8Array(b)).warnings.keys()];

test('a channel marker of 0x80 is a clear error, not a TypeError', () => {
  for (const data of [Uint8Array.of(0x80, 0x01, 60, 0), Uint8Array.of(0x80, 0)]) {
    assert.throws(() => unpackPattern(data, 1, 3), (e) => !(e instanceof TypeError) && /pattern 3 row 0: channel marker 0x80/.test(e.message));
  }
  // through the whole importer too
  const b = build(SONG);
  const pat = b.readUInt32LE(0xC0 + b.readUInt16LE(0x20) + 4 * (b.readUInt16LE(0x22) + b.readUInt16LE(0x24)));
  assert.equal(b[pat + 8] & 0x7F, 1, 'the first cell is channel 1');
  b[pat + 8] = 0x80;
  assert.throws(() => itToSong(new Uint8Array(b)), (e) => !(e instanceof TypeError) && /channel marker 0x80/.test(e.message));
});

test('text bytes past ASCII are reported, since json2it writes them as ASCII', () => {
  const b = build(SONG);
  assert.deepEqual(warningsOf(b).filter((w) => /ASCII/.test(w)), [], 'json2it output has nothing to report');
  b[4 + 1] = 0xE9; // the title: 'tExt fields' with é
  const s = sampleHeader(b);
  b[s + 0x14] = 0x82; // the sample name
  const warnings = warningsOf(b);
  assert.ok(warnings.some((w) => /^title: byte 0xE9 past ASCII/.test(w)), warnings.join('\n'));
  assert.ok(warnings.some((w) => /^sample 1 name: byte 0x82 past ASCII/.test(w)), warnings.join('\n'));
});

test('a sample with a name and an empty DOS filename is reported, and the filename left to json2it', () => {
  const b = build(SONG);
  const s = sampleHeader(b);
  b.fill(0, s + 4, s + 16);
  const { song, warnings } = itToSong(new Uint8Array(b));
  const keys = [...warnings.keys()];
  assert.ok(keys.some((w) => /sample 1: empty DOS filename written as "a long sampl"/.test(w)), keys.join('\n'));
  assert.equal(song.samples[0].filename, undefined, 'no empty filename the writer would ignore');
  // and what json2it writes is what the warning says
  const again = build(JSON.parse(songText(song)));
  assert.equal(again.toString('latin1', sampleHeader(again) + 4, sampleHeader(again) + 16), 'a long sampl');
});
