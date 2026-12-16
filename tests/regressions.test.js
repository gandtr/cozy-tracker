import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { describeSynthWork, describeSynth } from '../tools/synth.js';
import { admitSong, MAX_SYNTH_WORK_OPS, MAX_SYNTH_WORKING_BYTES16 } from '../tools/hosted/admit.js';
import { buildHosted } from '../tools/hosted/build.js';
import { ringOutCheck, withEmptyRows } from '../tools/hosted/route.js';
import { waveBits, filterBits } from '../tools/validate-sid.js';
import { validateSong } from '../tools/validate-song.js';
import { instrumentTables } from '../tools/sid-data.js';
import { analyzeSongCore } from '../tools/analysis-core.js';
import { compileSid } from '../tools/sid-compile.js';
import { mergeSongs } from '../tools/merge.js';
import { parseMod } from '../tools/mod-check.js';
import { compileSong } from '../player/compile.js';
import { TrackerDoc } from '../player/tracker-doc.js';
import { CozyAdaptive } from '../player/cozy-adaptive.js';
import { SectionScheduler } from '../player/adaptive-sections.js';

const minimalSong = (extra = {}) => ({
  title: 'audit',
  bpm: 120,
  ticks: 6,
  samples: [{ name: 's', synth: { wave: 'sine' } }],
  patterns: [{ rows: 4, channels: [{ 0: { note: 'C-5', instrument: 0 } }] }],
  order: [0],
  ...extra,
});

test('admitSong rejects synth DoS specs (gated ensemble with huge body, driven ensemble, low-octave filterpluck)', () => {
  const gatedEnsemble = minimalSong({
    samples: [{
      name: 'dos',
      synth: {
        wave: 'ensemble', cycle: 1024, periods: 2048, seconds: 0.005, drive: 1,
        voices: [[0, 1], [-1, 1], [1, 1], [-2, 1], [2, 1], [-3, 1], [3, 1], [-4, 1]],
        source: 'saw', rolloff: 0,
      },
    }],
  });
  const r1 = admitSong(gatedEnsemble);
  assert.equal(r1.ok, false);
  assert.ok(r1.errors.some((e) => /working buffer|synth work/.test(e)), r1.errors.join('; '));

  const filterpluckDos = minimalSong({
    samples: [{ name: 'fp', synth: { wave: 'filterpluck', seconds: 20, samplerate: 96000, octave: -4, source: 'saw' } }],
  });
  const w = describeSynthWork(filterpluckDos.samples[0].synth);
  assert.ok(w.ops > MAX_SYNTH_WORK_OPS);
  const r2 = admitSong(filterpluckDos);
  assert.equal(r2.ok, false);
  assert.ok(r2.errors.some((e) => /synth work/.test(e)), r2.errors.join('; '));
});

test('every committed IT song in songs/ stays well within synth work and working-buffer bounds', () => {
  const dir = new URL('../songs/', import.meta.url);
  for (const name of fs.readdirSync(dir)) {
    if (!name.endsWith('.json')) continue;
    const song = JSON.parse(fs.readFileSync(new URL(name, dir), 'utf8'));
    if (!Array.isArray(song.samples) || song.sid !== undefined) continue;
    let totalOps = 0;
    for (const s of song.samples) {
      if (!s?.synth) continue;
      const w = describeSynthWork(s.synth);
      assert.ok(w.workingBytes16 <= MAX_SYNTH_WORKING_BYTES16, `${name}: workingBytes16 ${w.workingBytes16}`);
      totalOps += w.ops;
    }
    assert.ok(totalOps <= MAX_SYNTH_WORK_OPS, `${name}: totalOps ${totalOps}`);
  }
});

test('buildHosted returns ok:false instead of throwing TypeError on { sid: null }', async () => {
  const r = await buildHosted({ sid: null });
  assert.equal(r.ok, false);
  assert.ok(r.errors.length > 0);
});

test('prototype-key lookups are rejected in validate-sid, synth, CozyAdaptive, and SectionScheduler', () => {
  assert.equal(waveBits('toString'), null);
  assert.equal(waveBits('pulse+constructor'), null);
  assert.equal(filterBits('constructor'), null);
  assert.throws(() => describeSynth({ wave: 'membrane', toString: 1 }), /is not a parameter/);

  const sched = new SectionScheduler(() => ({ last: true, jump: false, recall: [] }), 4);
  assert.equal(sched.plan({ sections: { a: [0, 1] }, queue: ['toString', 'a'], jump: 'toString' }), null);
  assert.deepEqual(sched.queue, ['a']);

  const fakePlayer = { onProgress() {}, onSection() {}, setSections() {}, setChannelMute() {}, pause() {}, unpause() {} };
  const ca = new CozyAdaptive(fakePlayer, { sections: { a: [0, 1] }, layers: [] });
  assert.throws(() => ca.transitionTo('toString'), /unknown section/);
  assert.throws(() => ca.transitionTo('a', { via: 'constructor' }), /unknown section/);
});

test('admitSong catches loop bounds, derived c5speed bounds, 0-frame synth, and SID driver caps', () => {
  const badLoop = minimalSong({ samples: [{ name: 's', synth: { wave: 'sine', cycle: 64 }, loop: { start: 0, end: 999 } }] });
  assert.equal(admitSong(badLoop).ok, false);

  const badDetune = minimalSong({ samples: [{ name: 's', synth: { wave: 'sine' }, detune: 100000 }] });
  assert.equal(admitSong(badDetune).ok, false);

  const zeroFrames = minimalSong({ samples: [{ name: 's', synth: { wave: 'noise', seconds: 1e-9 } }] });
  assert.equal(admitSong(zeroFrames).ok, false);

  const longSidOrder = {
    title: 'sid',
    sid: { model: '6581' },
    samples: [{ name: 'p', sid: { adsr: [0, 4, 8, 4], wave: ['pulse'] } }],
    patterns: [{ rows: 4, channels: [{ 0: { note: 'C-4', instrument: 0 } }] }],
    order: Array(256).fill(0),
  };
  const rs = admitSong(longSidOrder);
  assert.equal(rs.ok, false);
  assert.ok(rs.errors.some((e) => /255/.test(e)));
});

test('compileSong updates out.admission when hosted compilation fails after admission', async () => {
  const sidSong = {
    title: 'sid',
    sid: { model: '6581' },
    samples: [{ name: 'p', sid: { adsr: [0, 4, 8, 4], wave: ['pulse'] } }],
    patterns: [{ rows: 4, channels: [{ 0: { note: 'C-4', instrument: 0 } }] }],
    order: [0],
  };
  const r = await compileSong(sidSong, { mode: 'hosted' }); // missing sidDriver triggers post-admission failure
  assert.equal(r.ok, false);
  assert.equal(r.admission.ok, false);
  assert.equal(r.admission.showable, true);
});

test('ringOutCheck handles SC0 at speed 1 and delayed note-cut ^^ with SDx >= speed', () => {
  const manifest = { layers: [], sections: { a: [0, 0], b: [1, 1] } };
  const route = { steps: [{ section: 'a', repeats: 1, intensity: 1 }], ending: 'ring-out', tailSeconds: 2 };
  const sc0Song = minimalSong({
    ticks: 1,
    patterns: [
      { rows: 2, channels: [{ 0: { note: 'C-5', instrument: 0, fx: 'SC0' }, 1: { fx: 'Q01' } }] },
      { rows: 2, channels: [{ 0: { note: 'C-5', instrument: 0 } }] },
    ],
    order: [0, 1],
    adaptive: manifest,
  });
  const r1 = ringOutCheck(sc0Song, manifest, route);
  assert.equal(r1.ok, false, 'SC0 at speed 1 never cuts, so Q01 on row 1 must block ring-out');

  const sdCutSong = minimalSong({
    ticks: 6,
    patterns: [
      { rows: 2, channels: [{ 0: { note: 'C-5', instrument: 0 }, 1: { note: '^^', fx: 'SD6' } }] },
      { rows: 2, channels: [{ 0: { note: 'C-5', instrument: 0 } }] },
    ],
    order: [0, 1],
    adaptive: manifest,
  });
  // Put Q01 on row 2 after row 1's unexecuted SD6 ^^
  sdCutSong.patterns[0] = { rows: 3, channels: [{ 0: { note: 'C-5', instrument: 0 }, 1: { note: '^^', fx: 'SD6' }, 2: { fx: 'Q01' } }] };
  const r2 = ringOutCheck(sdCutSong, manifest, route);
  assert.equal(r2.ok, false, '^^ with SD6 at speed 6 never cuts, so Q01 on row 2 must block ring-out');
});

test('withEmptyRows reuses one 200-row empty pattern', () => {
  const s = minimalSong({ bpm: 255, ticks: 1 });
  const { song: out } = withEmptyRows(s, 8);
  assert.ok(out.patterns.length <= s.patterns.length + 2, `expected at most 2 added patterns, got ${out.patterns.length - s.patterns.length}`);
});

test('TrackerDoc normalizes array-typed pattern channels so deleting cells never produces sparse nulls', () => {
  const doc = new TrackerDoc({
    title: 'arr',
    samples: [{ name: 's', synth: { wave: 'sine' } }],
    patterns: [{ rows: 4, channels: [[{ note: 'C-5', instrument: 0 }]] }],
    order: [0],
  });
  doc.setCell(0, 0, 0, null);
  const roundtrip = JSON.parse(JSON.stringify(doc.json));
  assert.deepEqual(validateSong(roundtrip), []);
});

test('instrumentTables warns on upward pulse-width wrap on frame 1', () => {
  const { warnings } = instrumentTables([{
    name: 'upwrap',
    sid: { adsr: [0, 4, 8, 4], wave: ['pulse'], pulse: { width: 4000, speed: 127, max: 4095 } },
  }]);
  assert.ok(warnings.some((w) => /wraps to \$0xx/.test(w)), warnings.join('; '));
});

test('SID A00 does not emit redundant speed command; out-of-range Bxx on a C00 row is marked dropped in analysis', () => {
  const song = {
    title: 'sid',
    sid: { model: '6581' },
    samples: [{ name: 'p', sid: { adsr: [0, 4, 8, 4], wave: ['pulse'] } }],
    patterns: [{
      rows: 4,
      channels: [
        { 0: { note: 'C-4', instrument: 0, fx: 'A00' }, 2: { fx: 'B99' } },
        { 2: { fx: 'C00' } },
      ],
    }],
    order: [0],
  };
  const driver = fs.readFileSync(new URL('../sid/driver.s', import.meta.url), 'utf8') + '\n' +
    fs.readFileSync(new URL('../sid/voice.s', import.meta.url), 'utf8');
  const compiled = compileSid(song, { driver });
  assert.ok([...compiled.warnings.keys()].some((w) => /B99: no such order/.test(w)));
  const analysis = analyzeSongCore(song);
  assert.ok(analysis.notes.some((n) => /B99/.test(n)), analysis.notes.join('; '));
});

test('mergeSongs omits empty adaptive manifest and safely remaps channelnames', () => {
  const a = minimalSong({ title: 'A', channelnames: { 0: 'lead', 5: 'extra', 1: null } });
  const b = minimalSong({ title: 'B', channelnames: { 0: 'bass', 63: 'oob' } });
  const merged = mergeSongs(a, b);
  assert.equal(merged.adaptive, undefined);
  assert.equal(merged.channelnames[0], 'a:lead');
  assert.equal(merged.channelnames[1], 'b:bass');
  assert.equal(merged.channelnames[5], undefined);
  assert.equal(merged.channelnames[64], undefined);
});

test('parseMod rejects truncated MOD buffers cleanly', () => {
  assert.throws(() => parseMod(Buffer.alloc(100)), /not a 4-channel M\.K\. module/);
  const hdr = Buffer.alloc(1084);
  hdr.write('M.K.', 1080, 'latin1');
  assert.throws(() => parseMod(hdr), /truncated MOD/);
});

test('ringOutCheck ignores instrument/vol on a delayed note past row speed', () => {
  const manifest = { layers: [], sections: { a: [0, 0], b: [1, 1] } };
  const route = { steps: [{ section: 'a', repeats: 1, intensity: 1 }], ending: 'ring-out', tailSeconds: 2 };
  const s = minimalSong({
    ticks: 6,
    patterns: [
      { rows: 3, channels: [{ 0: { note: '^^' }, 1: { note: 'C-5', instrument: 0, vol: 'v40', fx: 'SD6' }, 2: { fx: 'Q01' } }] },
      { rows: 2, channels: [{ 0: { note: 'C-5', instrument: 0 } }] },
    ],
    order: [0, 1],
    adaptive: manifest,
  });
  assert.equal(ringOutCheck(s, manifest, route).ok, true);
});

test('public compileSong totals synth work ops across all samples before synthesizing', async () => {
  // Each sample is under MAX_SYNTH_WORK_OPS (~253M ops each), but 5 together exceed 1e9.
  const heavy = { name: 'h', synth: { wave: 'filterpluck', seconds: 4, samplerate: 48000, octave: -4, source: 'saw' } };
  const w = describeSynthWork(heavy.synth);
  assert.ok(w.ops < MAX_SYNTH_WORK_OPS && w.ops * 5 > MAX_SYNTH_WORK_OPS, `ops=${w.ops}`);
  const r = await compileSong(minimalSong({ samples: [heavy, heavy, heavy, heavy, heavy] }), { mode: 'public' });
  assert.equal(r.ok, false);
  assert.ok(r.errors.some((e) => /synth work/.test(e)), r.errors.join('; '));
});

test('CozyAdaptive resume() calls context.resume() without unhandled rejections', () => {
  let resumed = 0;
  let unpaused = 0;
  const fakePlayer = {
    context: { state: 'suspended', resume() { resumed++; return Promise.reject(new Error('blocked')); } },
    onProgress() {}, onSection() {}, setSections() {}, setChannelMute() {},
    pause() {}, unpause() { unpaused++; },
  };
  const ca = new CozyAdaptive(fakePlayer, { sections: { a: [0, 1] }, layers: [] });
  ca._ownsContext = true;
  ca.resume();
  assert.equal(resumed, 1);
  assert.equal(unpaused, 1);
});
