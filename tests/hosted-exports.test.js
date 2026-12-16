// tools/hosted-build-cli.js --emit mod,mid: the ProTracker module of an eligible song (4 channels,
// converted, mod-check passed) or the reasons it has none, and the MIDI file with its report.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { parseMod, checkMod } from '../tools/mod-check.js';
import { songToMod } from '../tools/json2mod.js';
import { songToMidi } from '../tools/json2midi.js';
import { sha256Hex } from '../tools/hosted/assets.js';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const CLI = path.join(ROOT, 'tools', 'hosted-build-cli.js');
const tmpDir = (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cozy-hosted-exports-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
};
/** Runs the CLI on a song object: { status, stdout, stderr, out (the directory), report, files }. */
function build(dir, name, song, ...args) {
  const file = path.join(dir, `${name}.json`), out = path.join(dir, name);
  fs.writeFileSync(file, JSON.stringify(song));
  const r = spawnSync(process.execPath, [CLI, file, '--out', out, ...args], { encoding: 'utf8', timeout: 120000 });
  const reportFile = path.join(out, 'report.json');
  return { ...r, out, files: fs.existsSync(out) ? fs.readdirSync(out).sort() : [],
    report: fs.existsSync(reportFile) ? JSON.parse(fs.readFileSync(reportFile, 'utf8')) : null };
}

// Two one-pattern sections on four channels: a lead, a bass, a kick and a hat, voiced where ProTracker's periods are in tune.
const SAMPLES = [{ name: 'lead', synth: { wave: 'square' } }, { name: 'bass', synth: { wave: 'triangle' } },
  { name: 'kick', synth: { preset: 'kick.punch' } }, { name: 'hat', synth: { preset: 'hat.closed' } }];
const four = (extra = {}) => ({
  title: 'four', bpm: 125, ticks: 6, samples: SAMPLES, order: [0, 1],
  patterns: [0, 1].map((k) => ({ rows: 16, channels: [
    { 0: { note: k ? 'E-5' : 'C-5', instrument: 0 }, 4: { note: 'G-5' }, 8: { note: 'E-5' }, 12: { note: '^^' } },
    { 0: { note: 'C-4', instrument: 1 }, 8: { note: 'G-3' }, 15: { note: '^^' } },
    { 0: { note: 'C-5', instrument: 2 }, 8: { note: 'C-5', instrument: 2 } },
    { 2: { note: 'C-5', instrument: 3 }, 6: { note: 'C-5', instrument: 3 }, 10: { note: 'C-5', instrument: 3 }, 14: { note: 'C-5', instrument: 3 } },
  ] })),
  adaptive: { sections: { a: [0, 0], b: [1, 1] }, loop: 'a' },
  ...extra,
});
// The same music with four more channels, one of them playing.
const eight = () => {
  const s = four({ title: 'eight' });
  s.patterns = s.patterns.map((p) => ({ ...p, channels: [...p.channels, {}, {}, {}, {}] }));
  s.patterns[0].channels[7] = { 4: { note: 'C-6', instrument: 0 }, 6: { note: '^^' } };
  return s;
};

test('a 4-channel song that passes mod-check gets song.mod and song.mid, both in the report', (t) => {
  const dir = tmpDir(t), song = four();
  const r = build(dir, 'four', song, '--emit', 'mod,mid');
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(r.files, ['lint.json', 'report.json', 'song.it', 'song.mid', 'song.mod', 'song.wav']);
  assert.equal(r.report.ok, true);

  // the module: M.K., what json2mod converts from the same samples, and it passes the gate
  const modBytes = fs.readFileSync(path.join(r.out, 'song.mod'));
  const mod = parseMod(modBytes);
  assert.equal(mod.title, 'four');
  assert.deepEqual(checkMod(mod).fails, []);
  assert.deepEqual(modBytes, songToMod(song).buffer, 'the hosted samples convert as the repository\'s do');
  assert.deepEqual(r.report.exports.mod, { ok: true, channels: 4, bytes: modBytes.length, patterns: 2, orders: 2, warnings: [], file: 'song.mod' });
  assert.match(r.stdout, /^mod: song\.mod \(\d+ bytes, 2 patterns, 0 conversion notes, mod-check ok\)$/m);

  // the MIDI file and its report
  const midBytes = fs.readFileSync(path.join(r.out, 'song.mid'));
  assert.equal(midBytes.toString('latin1', 0, 4), 'MThd');
  assert.deepEqual(new Uint8Array(midBytes), songToMidi(song).bytes);
  const mid = r.report.exports.mid;
  assert.deepEqual([mid.ok, mid.file, mid.bytes], [true, 'song.mid', midBytes.length]);
  assert.deepEqual(mid.report.tracks.map((tr) => [tr.name, tr.channel, tr.drums]), [['lead', 1, false], ['bass', 2, false], ['kick', 10, true], ['hat', 10, true]]);
  assert.deepEqual(mid.report.markers.map((m) => [m.name, m.beat]), [['a', 0], ['b', 4]]);
  assert.deepEqual(mid.report.dropped, []);
  assert.match(r.stdout, /^mid: song\.mid \(\d+ bytes, 4 instrument tracks, 2 markers, 0 dropped and 1 approximated features\)$/m);
});

test('an 8-channel song gets song.mid and the reason it has no module; the build still passes', (t) => {
  const dir = tmpDir(t);
  // a module left in the output directory by an earlier build must not pass for this one's
  fs.mkdirSync(path.join(dir, 'eight'));
  fs.writeFileSync(path.join(dir, 'eight', 'song.mod'), 'stale');
  const r = build(dir, 'eight', eight(), '--emit', 'mod,mid');
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(r.files, ['lint.json', 'report.json', 'song.it', 'song.mid', 'song.wav']);
  assert.equal(r.report.ok, true);
  assert.deepEqual(r.report.exports.mod, { ok: false, channels: 8, reasons: ['the song has 8 channels; a ProTracker MOD holds 4 (arrange it for 4 first)'] });
  assert.match(r.stdout, /^mod: not written: the song has 8 channels; a ProTracker MOD holds 4/m);
  assert.equal(r.report.exports.mid.ok, true);
  assert.equal(r.report.exports.mid.report.tracks.length, 4, 'a track per instrument, not per channel');
  assert.equal(r.report.exports.mid.report.tracks[0].notes, 7, 'the lead\'s notes from channel 0 and channel 7');
  // one export alone
  const mid = build(dir, 'mid-only', eight(), '--emit', 'mid');
  assert.equal(mid.status, 0, mid.stderr);
  assert.deepEqual(Object.keys(mid.report.exports), ['mid']);
  assert.ok(!/^mod:/m.test(mid.stdout));
});

test('a 4-channel song json2mod cannot convert, or mod-check fails, is not eligible and says why', (t) => {
  const dir = tmpDir(t);
  // more samples than a MOD holds: json2mod refuses
  const many = four({ samples: [...SAMPLES, ...Array.from({ length: 28 }, (_, i) => ({ name: `extra ${i}`, synth: { wave: 'sine' } }))] });
  let r = build(dir, 'many', many, '--emit', 'mod');
  assert.equal(r.status, 0, r.stderr);
  assert.ok(!r.files.includes('song.mod'));
  assert.deepEqual(r.report.exports.mod, { ok: false, channels: 4, reasons: ['song has 32 samples; MOD holds 31'] });
  // a delayed note of the sounding sample converts to EDx, which mod-check's replay does not model: the gate fails
  const delayed = four();
  delayed.patterns[0].channels[0] = { 0: { note: 'C-5', instrument: 0 }, 4: { note: 'E-5', instrument: 0, fx: 'SD3' }, 12: { note: '^^' } };
  r = build(dir, 'delayed', delayed, '--emit', 'mod,mid');
  assert.equal(r.status, 0, r.stderr);
  assert.ok(!r.files.includes('song.mod') && r.files.includes('song.mid'));
  assert.equal(r.report.exports.mod.ok, false);
  assert.deepEqual(r.report.exports.mod.reasons, ['mod-check: not modelled by the replay: EDx']);
  assert.ok(Array.isArray(r.report.exports.mod.warnings), 'what the conversion did not carry over is still listed');
  assert.match(r.stdout, /^mod: not written: mod-check: not modelled by the replay: EDx$/m);
});

test('an asset sample reaches the module and the MIDI file through the hosted resolver', async (t) => {
  const dir = tmpDir(t);
  // one cycle of a sine, 64 frames of 16-bit mono
  const frames = 64, wav = new Uint8Array(44 + frames * 2), view = new DataView(wav.buffer);
  const text = (off, s) => [...s].forEach((c, i) => view.setUint8(off + i, c.charCodeAt(0)));
  text(0, 'RIFF'); view.setUint32(4, 36 + frames * 2, true); text(8, 'WAVE');
  text(12, 'fmt '); view.setUint32(16, 16, true); view.setUint16(20, 1, true); view.setUint16(22, 1, true);
  view.setUint32(24, 22050, true); view.setUint32(28, 44100, true); view.setUint16(32, 2, true); view.setUint16(34, 16, true);
  text(36, 'data'); view.setUint32(40, frames * 2, true);
  for (let i = 0; i < frames; i++) view.setInt16(44 + i * 2, Math.round(Math.sin(2 * Math.PI * i / frames) * 20000), true);
  fs.mkdirSync(path.join(dir, 'assets'));
  fs.writeFileSync(path.join(dir, 'assets', 'take.wav'), wav);
  fs.writeFileSync(path.join(dir, 'assets', 'assets.json'), JSON.stringify({ take: { sha256: await sha256Hex(wav), file: 'take.wav' } }));
  const song = four({ samples: [{ name: 'take', asset: 'take', loop: 'cycle' }, ...SAMPLES.slice(1)] });
  assert.throws(() => songToMod(song), /asset samples need the hosted resolver/, 'json2mod alone cannot resolve an asset');
  const r = build(dir, 'asset', song, '--assets', path.join(dir, 'assets'), '--emit', 'mod,mid');
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.report.exports.mod.ok, true, JSON.stringify(r.report.exports.mod));
  const mod = parseMod(fs.readFileSync(path.join(r.out, 'song.mod')));
  assert.equal(mod.samples[0].name, 'take');
  assert.ok(mod.samples[0].len > 0 && mod.samples[0].replen === mod.samples[0].len, 'the asset is a whole-sample loop in the module');
  assert.deepEqual(r.report.exports.mid.report.tracks.map((tr) => tr.name), ['take', 'bass', 'kick', 'hat']);
});

test('a SID song has no module, and its MIDI file reports the SID-only features', (t) => {
  const dir = tmpDir(t);
  const song = JSON.parse(fs.readFileSync(path.join(ROOT, 'tests', 'fixtures', 'sid_hedgerow_reel.json'), 'utf8'));
  const r = build(dir, 'sid', song, '--emit', 'mod,mid');
  assert.equal(r.status, 0, r.stderr);
  assert.ok(r.files.includes('song.sid') && r.files.includes('song.mid') && !r.files.includes('song.mod'));
  assert.deepEqual(r.report.exports.mod, { ok: false, reasons: ['a SID song has no MOD export'] });
  assert.ok(r.report.exports.mid.report.dropped.some((d) => d.code === 'sid-instrument'));
});

test('without --emit nothing changes; a failed build exports nothing; a bad --emit is a usage error', (t) => {
  const dir = tmpDir(t);
  const plain = build(dir, 'plain', four());
  assert.equal(plain.status, 0, plain.stderr);
  assert.deepEqual(plain.files, ['lint.json', 'report.json', 'song.it', 'song.wav']);
  assert.ok(!('exports' in plain.report));
  assert.ok(!/^(mod|mid):/m.test(plain.stdout));
  // admission refuses a file sample: the build fails, and neither export is written
  const refused = build(dir, 'refused', four({ samples: [{ name: 'lead', file: 'library/samples/x.wav' }, ...SAMPLES.slice(1)] }), '--emit', 'mod,mid');
  assert.equal(refused.status, 1);
  assert.equal(refused.report.ok, false);
  assert.deepEqual(refused.report.exports, { mod: { ok: false, reasons: ['the build failed, so nothing was exported'] }, mid: { ok: false, reasons: ['the build failed, so nothing was exported'] } });
  assert.ok(!refused.files.includes('song.mod') && !refused.files.includes('song.mid'));
  for (const bad of ['xm', 'mod,', '']) {
    const r = build(dir, 'bad', four(), '--emit', bad);
    assert.equal(r.status, 1, bad);
    assert.match(r.stderr, /--emit takes mod and\/or mid, separated by commas\nUsage: node tools\/hosted-build-cli\.js/, bad);
    assert.equal(r.report, null, 'nothing is built');
  }
});
