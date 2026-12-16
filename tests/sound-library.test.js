import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { synthesize, describeSynth, describeAllocation } from '../tools/synth.js';
import { PRESETS } from '../tools/synth-presets.js';
import { catalog, auditionSong } from '../tools/sound-library.js';
import { validateSong } from '../tools/validate-song.js';
import { analyzeSong } from '../tools/song-analysis.js';

const MIDDLE_C = 261.6256;

// 16-bit PCM plus tuning and loop: what the IT file stores. A changed hash means a
// published preset changed sound; add a new preset name instead (see synth-presets.js).
const PINNED = {
  'kick.punch': '7c86f697781dae50', 'kick.soft': 'e34318d237c4e6d1', 'snare.tight': '72809cc818350bff',
  'snare.gated': '3adff71367a502b5', 'rim': '6d2d5777a856ea56', 'clap': 'ce0ad499c30b02cc',
  'hat.closed': 'b0befa19a7cbfb66', 'hat.open': '1c0a3a36662b3cd8', 'cymbal.crash': 'd6ecbe1edf2e03e4',
  'tom.round': 'c5e0b5c3a72a6b28', 'shaker': '261d16e6990efd1d', 'perc.block': '75d76e62fe7aa2cf',
  'perc.cowbell': '56d68ba0e11a5f94', 'perc.clank': '190eb50d90d44c4a', 'bass.round': 'e2574227e8cef6fe',
  'bass.pluck': '567f962d3deb5483', 'bass.detuned': '29712b68b5e25cd5', 'keys.tine': '0472d59c8d05caef',
  'keys.mallet': '1789ba66c8aea783', 'bell.clear': 'a3412017b058122d', 'organ.drawbar': '2ca302fbcaf4a307',
  'lead.brass': '2b7dae7b87840558', 'lead.pwm': '93ba9a629befb874', 'pad.warm': 'b726af40ac2eb6c4',
  'pad.vowel': 'bc1c0d72d6b30219', 'fx.riser': 'cc82e65dd8ddc48a', 'fx.downwash': '1ddf7a44f1ad0cb9',
  // genre batch (2026-11-18): ambient, chiptune, ethnic, demo-style, techno, orchestral, rock-metal, jungle and jazz-funk requests
  'chip.kick': '8f66a1c7f7bfed2a', 'chip.noise.snare': '6d369b0573ca1f80', 'chip.noise.hat': 'e5707890b226d480',
  'drum.darbuka.dum': '110eb42a54e9d442', 'drum.darbuka.tek': '2d2066b6318adf98', 'drum.tabla': 'db90f16e5a7a2ce0',
  'drum.frame': '3ec0f92e7945a590', 'perc.timpani': 'b17d04cd6b78ca86', 'perc.gong': '09a3a0dff0bc6c15',
  'perc.tambourine': '79704ff7b46129ee', 'cymbal.ride': '120dc748e88dafda', 'perc.noise': '544f8c34346c2f26',
  'drum.conga': '672e4052a3395f76', 'bass.sub': '0e0cd64bb81a2862', 'bass.sweep': '5104765865ebc117',
  'chip.bass': '6fad4aa50da7f6df', 'acid.closed': '8e9cbe6f3ca36f71', 'acid.half': '1b8d9c417d503701',
  'acid.open': 'bcd7f35e9be2a469', 'acid.bright': '8820f14c6901e68f', 'bass.upright': 'b967b9d5dc211198',
  'keys.piano': '77c21b52d33c9ee2', 'keys.dulcimer': '3f6d37c778e1f2d9', 'keys.kalimba': 'c87d2f94cfb8baa0',
  'pluck.lute': '9fc4e344ce9538ad', 'pluck.koto': 'd334437f1d11b4ac', 'pluck.sitar': '0e9970080e334d89',
  'strings.pizz': '69e16c6b34494a09', 'pluck.harp': '365bdce4bf18ffe8', 'bell.tubular': '0daa960be96ca060',
  'lead.flute': '05a77fa0954c1c82', 'lead.pluck': 'b5ef9674f2885403', 'reed.oboe': '8fe57025da71f174',
  'reed.accordion': '834635c6e0a9d770', 'strings.solo': '38fd11354a08a670', 'chip.pulse': '9fb77ea9b55f14e1',
  'brass.horns': 'cde3ece8bdc048e2', 'guitar.chug': '7e042589368d893f', 'guitar.power': 'e64d359f64340bbb',
  'guitar.lead': '4c6a9a00dd174914', 'strings.ensemble': 'a5ce43be001fcea8', 'pad.soft': 'cc8dcd33c5956ba3',
  'pad.air': '0364daa47fb8cea4', 'reed.drone': '4bf772454018b72e', 'chord.major': 'c1d9112234a9f979',
  'chord.minor': '9778d8dde5f6be3b', 'chord.min7': '22c3ae8879a42a20', 'pad.supersaw': 'd8a6e285833b5317',
  'loop.resosaw': '61bfc9304074f8a3', 'fx.hit': '91a4e4a8e5a78388',
};
// The batch that answered the nine genre studies is held to its measured contract (start, DC, loop joint).
const GENRE_BATCH = new Set(Object.keys(PINNED).slice(Object.keys(PINNED).indexOf('fx.downwash') + 1));
// Each preset built once for the tests that only read it (the repeat test builds it again).
const built = new Map();
const build = (name) => { if (!built.has(name)) built.set(name, synthesize({ preset: name })); return built.get(name); };
const pcmHash = (s) => crypto.createHash('sha256')
  .update(Buffer.from(Int16Array.from(s.channels[0], (v) => Math.round(v * 32767)).buffer))
  .update(JSON.stringify({ c5: s.c5speed, sr: s.samplerate, loop: s.loop })).digest('hex').slice(0, 16);

const rms = (a) => Math.sqrt(a.reduce((s, v) => s + v * v, 0) / a.length);
const mean = (a) => a.reduce((s, v) => s + v, 0) / a.length;
// DFT magnitude of x at `cycles` whole cycles across its length
const bin = (x, cycles) => Math.hypot(...[Math.cos, Math.sin].map((f) => x.reduce((s, v, i) => s + v * f((2 * Math.PI * cycles * i) / x.length), 0)));
// share of a periodic buffer's power above `cycles` whole cycles, in dB (FFT-free: x minus its low-passed self)
const highShare = (x, cycles) => {
  const n = x.length, low = new Array(n).fill(0);
  for (let k = 1; k <= cycles; k++) {
    let re = 0, im = 0;
    for (let i = 0; i < n; i++) { re += x[i] * Math.cos((2 * Math.PI * k * i) / n); im += x[i] * Math.sin((2 * Math.PI * k * i) / n); }
    for (let i = 0; i < n; i++) low[i] += (2 / n) * (re * Math.cos((2 * Math.PI * k * i) / n) + im * Math.sin((2 * Math.PI * k * i) / n));
  }
  return 10 * Math.log10(rms(x.map((v, i) => v - low[i])) ** 2 / rms(x) ** 2);
};

// Goertzel power of x at f Hz, sampled at rate.
function power(x, rate, f) {
  let s1 = 0, s2 = 0;
  const c = 2 * Math.cos((2 * Math.PI * f) / rate);
  for (const v of x) { const s = v + c * s1 - s2; s2 = s1; s1 = s; }
  return s1 * s1 + s2 * s2 - c * s1 * s2;
}

test('every preset is pinned, and its sound has not changed', () => {
  assert.deepEqual(Object.keys(PRESETS).sort(), Object.keys(PINNED).sort());
  for (const name of Object.keys(PRESETS)) assert.equal(pcmHash(build(name)), PINNED[name], name);
});

test('presets are finite, within headroom, and repeatable', () => {
  for (const name of Object.keys(PRESETS)) {
    const a = build(name), b = synthesize({ preset: name });
    const x = a.channels[0];
    assert.ok(x.length > 0 && x.every(Number.isFinite), name);
    assert.ok(x.reduce((m, v) => Math.max(m, Math.abs(v)), 0) <= 0.95 + 1e-9, `${name} peak`);
    assert.deepEqual(a, b, `${name} repeat`);
  }
});

test('loops are DC-free and seamless; shots end silent', () => {
  for (const [name, p] of Object.entries(PRESETS)) {
    const s = build(name), x = s.channels[0];
    if (s.loop) {
      // the loop runs to the end; it starts at 0 or after an attack head that plays once
      assert.equal(s.loop.end, x.length, name);
      assert.ok(s.loop.start === 0 || p.synth.attack > 0, `${name} loop start`);
      const body = x.slice(s.loop.start);
      const mean = body.reduce((sum, v) => sum + v, 0) / body.length;
      assert.ok(Math.abs(mean) < 1e-9, `${name} mean ${mean}`);
      // the wrap from last to first loop frame, and the head's joint into the loop, are no bigger
      // than the largest step inside the loop
      let step = 0;
      for (let i = 1; i < body.length; i++) step = Math.max(step, Math.abs(body[i] - body[i - 1]));
      assert.ok(Math.abs(body[0] - body.at(-1)) <= step + 1e-9, `${name} loop seam`);
      if (s.loop.start) assert.ok(Math.abs(x[s.loop.start] - x[s.loop.start - 1]) <= step + 1e-9, `${name} head joint`);
    } else {
      assert.ok(Math.abs(x.at(-1)) < 1e-12, `${name} ends at zero`);
      assert.ok(p.synth.wave, name);
    }
  }
});

test('the genre batch starts from silence and carries no offset', () => {
  for (const name of GENRE_BATCH) {
    const s = build(name), x = s.channels[0];
    if (!s.loop) {
      assert.ok(Math.abs(x[0]) <= 0.01, `${name} first frame ${x[0]}`);
      const mean = x.reduce((a, v) => a + v, 0) / x.length;
      assert.ok(Math.abs(mean) < 0.005, `${name} mean ${mean}`);
    } else { // a note starts on frame 0: no bigger a step than half the loop's own largest one, and small in a smooth loop
      const body = x.slice(s.loop.start);
      let step = 0;
      for (let i = 1; i < body.length; i++) step = Math.max(step, Math.abs(body[i] - body[i - 1]));
      assert.ok(Math.abs(x[0]) <= Math.max(0.05, step / 2), `${name} first frame ${x[0]}`);
    }
  }
});

test('catalog modes and ranges agree with what the presets build', () => {
  const notes = /^[A-G][-#][0-9]$/;
  for (const [name, p] of Object.entries(PRESETS)) {
    assert.ok(p.range.every((n) => notes.test(n)), `${name} range notes`);
    const order = (n) => ['C-', 'C#', 'D-', 'D#', 'E-', 'F-', 'F#', 'G-', 'G#', 'A-', 'A#', 'B-'].indexOf(n.slice(0, 2)) + 12 * Number(n[2]);
    assert.ok(order(p.range[0]) <= order(p.range[1]), `${name} range order`);
    const s = build(name), mode = describeSynth({ preset: name }).mode;
    assert.equal(catalog().includes(`| \`${name}\` | ${mode} |`), true, `${name} catalog mode ${mode}`);
    assert.equal(Boolean(s.loop), mode !== 'shot', `${name} loops when its mode says so`);
    if (mode === 'cycle') assert.equal(s.loop.end - s.loop.start, p.synth.cycle, `${name} one period`);
  }
});

test('pitched presets play middle C at C-5', () => {
  for (const [name, p] of Object.entries(PRESETS)) {
    if (p.role === 'percussion' || p.role === 'fx' || p.synth.wave === 'noiseloop') continue;
    if (p.synth.voices?.some((v) => v[2] === -12)) continue; // power chords on a sub-fundamental: the next test
    const s = build(name);
    // in sample time C-5 is MIDDLE_C * samplerate / c5speed; loops are analysed at their c5speed
    let x = s.channels[0];
    if (s.loop) { const body = x.slice(s.loop.start); x = Array.from({ length: 16384 }, (_, i) => body[i % body.length]); }
    else x = x.slice(0, 16384);
    const rate = s.loop ? s.c5speed : s.samplerate, f = s.loop ? MIDDLE_C : (MIDDLE_C * s.samplerate) / s.c5speed;
    const at = (cents) => power(x, rate, f * 2 ** (cents / 1200));
    assert.ok(at(0) > at(-25) && at(0) > at(25), `${name}: strongest near C-5 = middle C`);
  }
});

test('power chords put most of their energy on the written note\'s string', () => {
  // the guitars sit on a sub-fundamental an octave below the note (periods / 2 whole periods), with a flat
  // and a sharp string one period either side; distortion fills the spectrum, so compare the strings' series
  for (const [name, p] of Object.entries(PRESETS)) {
    if (!p.synth.voices?.some((v) => v[2] === -12)) continue;
    const s = synthesize({ ...p.synth, seconds: undefined, release: undefined }), x = s.channels[0].slice(s.loop.start);
    const series = (m) => { let e = 0; for (let k = 1; k <= 40; k++) e += bin(x, k * m) ** 2; return e; };
    const m = p.synth.periods / 2;
    assert.ok(series(m) > 2 * series(m - 1) && series(m) > 2 * series(m + 1), name);
  }
});

test('describeSynth agrees with what synthesize builds', () => {
  for (const name of Object.keys(PRESETS)) {
    const d = describeSynth({ preset: name }), s = build(name);
    assert.equal(d.mode === 'shot', !s.loop, name);
    if (d.mode === 'shot') {
      assert.equal(s.channels[0].length, Math.round(d.seconds * d.samplerate), `${name} length`);
      assert.equal(s.samplerate, d.samplerate, `${name} rate`);
    }
    assert.equal(s.c5speed ?? s.samplerate, d.c5speed ?? d.samplerate, `${name} c5speed`);
    // drums are unpitched for lint; pitched roles are not; effects are unpitched when they are noise (fx.hit is a pitched chord)
    const role = PRESETS[name].role;
    if (role !== 'fx') assert.equal(d.percussion, role === 'percussion', `${name} percussion`);
    else assert.equal(d.percussion, PRESETS[name].synth.wave === 'swell', `${name} percussion`);
  }
  // legacy waves keep their old descriptions
  assert.deepEqual(describeSynth({ wave: 'kick' }), { wave: 'kick', mode: 'shot', percussion: true, seconds: 0.25, samplerate: 22050, c5speed: undefined });
  assert.equal(describeSynth({ wave: 'square' }).mode, 'cycle');
  assert.equal(describeSynth({ wave: 'sine', cycle: 64 }).c5speed, synthesize({ wave: 'sine', cycle: 64 }).c5speed);
  assert.equal(describeSynth({ wave: 'pluck', samplerate: 16000 }).c5speed, 16000);
});

test('describeAllocation matches what synthesize builds', () => {
  const specs = [
    ...Object.keys(PRESETS).map((preset) => ({ preset })),
    { wave: 'sine' }, { wave: 'square', cycle: 64 }, { wave: 'noise', seconds: 0.3 }, { wave: 'kick' }, { wave: 'pluck', samplerate: 16000 },
  ];
  for (const spec of specs) {
    const a = describeAllocation(spec), s = synthesize(spec);
    assert.equal(a.channels, 1, JSON.stringify(spec));
    assert.equal(a.frames, s.channels[0].length, JSON.stringify(spec));
    assert.equal(a.bytes16, a.frames * 2, JSON.stringify(spec));
  }
  // a huge spec is described without being built
  assert.equal(describeAllocation({ wave: 'ensemble', cycle: 1024, periods: 2048, source: 'saw' }).frames, 2097152);
});

test('preset overrides apply, and bad preset specs are rejected', () => {
  const base = synthesize({ preset: 'snare.tight' }), alt = synthesize({ preset: 'snare.tight', seed: 9 });
  assert.notDeepEqual(base.channels, alt.channels);
  assert.equal(base.channels[0].length, alt.channels[0].length);
  assert.throws(() => synthesize({ preset: 'snare.nope' }), /Unknown synth preset/);
  assert.throws(() => synthesize({ preset: 'snare.tight', wave: 'noise' }), /either preset or wave/);
  assert.throws(() => synthesize({ preset: 'snare.tight', pulse: 0.5 }), /not a parameter/);
  assert.throws(() => synthesize({ preset: 'kick.punch', decay: -1 }), /decay must be/);
  assert.throws(() => synthesize({ wave: 'modal', partials: [[1, 1]] }), /partials/);
  assert.throws(() => synthesize({ wave: 'ensemble', voices: [[0.5, 1]] }), /voices/);
  // inherited names are not presets; validation rejects what synthesis would (review)
  for (const preset of ['constructor', '__proto__', 'toString', 7]) assert.throws(() => describeSynth({ preset }), /Unknown synth preset/);
  for (const bad of [{ wave: 'modal' }, { wave: 'ensemble', voices: [[0.5, 1]] }, { wave: 'ensemble', source: 'sine' },
    { wave: 'ensemble', formant: 'y' }, { wave: 'swell', shape: 'up' }, { wave: 'additive', harmonics: Array(40).fill(1), cycle: 64 },
    { wave: 'fm', samplerate: 4000, octave: 3, index: 0, tine: 0 }, { wave: 'ensemble', cycle: 8, harmonics: [0, 0, 0, 0, 1] }]) {
    assert.throws(() => describeSynth(bad), /synth/, JSON.stringify(bad));
  }
  // an unmodulated FM carrier needs no sideband headroom (review round 2)
  assert.equal(synthesize({ wave: 'fm', ratio: 16, index: 0, tine: 0, samplerate: 4000 }).samplerate, 4000);
  const song = (synth) => ({ samples: [{ synth }], patterns: [{ rows: 1, channels: [{}] }], order: [0] });
  assert.match(validateSong(song({ wave: 'modal' })).join('\n'), /partials/);
  assert.deepEqual(validateSong(song({ preset: 'pad.warm' })), []);
  assert.match(validateSong(song({ preset: 'pad.cold' })).join('\n'), /Unknown synth preset/);
  assert.match(validateSong(song({ wave: 'kazoo' })).join('\n'), /Unknown wave type/);
});

test('sweeps move from their from to their to frequency', () => {
  // zero-crossing rate rises with the filter's cutoff
  const zc = (a) => a.reduce((n, v, i) => n + (i && Math.sign(v) !== Math.sign(a[i - 1]) ? 1 : 0), 0) / a.length;
  const quarters = (name) => { const x = synthesize({ preset: name }).channels[0], q = x.length >> 2; return [zc(x.slice(0, q)), zc(x.slice(-q))]; };
  const [riseStart, riseEnd] = quarters('fx.riser'), [fallStart, fallEnd] = quarters('fx.downwash');
  assert.ok(riseEnd > 3 * riseStart, `riser ${riseStart} -> ${riseEnd}`);
  assert.ok(fallStart > 3 * fallEnd, `downwash ${fallStart} -> ${fallEnd}`);
});

test('saturated loops are oversampled: nothing folds back just under Nyquist', () => {
  const x = synthesize({ preset: 'bass.detuned' }).channels[0], n = x.length;
  const energy = (from, to) => {
    let e = 0;
    for (let k = from; k < to; k++) {
      let re = 0, im = 0;
      for (let i = 0; i < n; i++) { re += x[i] * Math.cos((2 * Math.PI * k * i) / n); im -= x[i] * Math.sin((2 * Math.PI * k * i) / n); }
      e += re * re + im * im;
    }
    return e;
  };
  const top = energy(Math.ceil(n * 0.49), n / 2), all = x.reduce((s, v) => s + v * v, 0) * n / 2;
  assert.ok(10 * Math.log10(top / all) < -80, `${(10 * Math.log10(top / all)).toFixed(1)} dB near Nyquist`);
});

test('saturating a short cycle does not fold harmonics onto the fundamental', () => {
  // tanh of the 3rd harmonic makes the 9th, which an 8-frame cycle would alias onto bin 1
  const x = synthesize({ wave: 'additive', cycle: 8, harmonics: [0, 0, 1], drive: 8 }).channels[0];
  const bin = (k) => Math.hypot(...[Math.cos, Math.sin].map((f) => x.reduce((s, v, i) => s + v * f((2 * Math.PI * k * i) / x.length), 0)));
  assert.ok(20 * Math.log10(bin(1) / bin(3)) < -60, `${(20 * Math.log10(bin(1) / bin(3))).toFixed(1)} dB`);
});

test('lint treats shot presets as finite and drums as unpitched', () => {
  const song = {
    bpm: 120, ticks: 6,
    samples: [{ name: 'a', synth: { preset: 'keys.tine' } }, { name: 'b', synth: { preset: 'fx.riser' } }, { name: 'c', synth: { preset: 'pad.warm' } }],
    patterns: [{ rows: 32, channels: [{ 0: { note: 'C-5', instrument: 0 }, 8: { note: '==' } }, { 0: { note: 'C-5', instrument: 1 } }, { 0: { note: 'C-5', instrument: 2 }, 8: { note: '==' }, 9: { note: '^^' } }] }],
    order: [0],
  };
  const report = analyzeSong(song);
  assert.deepEqual(report.errors, []);
  const keyoffs = report.warnings.filter((w) => w.kind === 'keyoff' || /==/.test(w.message ?? w));
  assert.equal(keyoffs.length, 1, JSON.stringify(report.warnings)); // only the pad loop ignores ==
});

test('every audition compiles cleanly and the catalog is current', () => {
  for (const name of Object.keys(PRESETS)) {
    const report = analyzeSong(auditionSong(name));
    assert.deepEqual(report.errors, [], name);
    assert.deepEqual(report.warnings, [], `${name}: ${JSON.stringify(report.warnings)}`);
  }
  assert.equal(fs.readFileSync(new URL('../docs/sound-library.md', import.meta.url), 'utf8'), catalog(),
    'docs/sound-library.md is stale: run node tools/sound-library.js --write');
});

// ------------------------------------------------------------ building blocks of the genre batch
test('ensemble heads rise from silence into the loop, and only the head carries breath', () => {
  const rate = Math.round(64 * MIDDLE_C), base = { wave: 'ensemble', source: 'saw', periods: 60 };
  const s = synthesize({ ...base, attack: 0.05 }), x = s.channels[0];
  assert.deepEqual(s.loop, { start: Math.round(2 * 0.05 * rate), end: Math.round(2 * 0.05 * rate) + 64 * 60 });
  assert.equal(describeAllocation({ ...base, attack: 0.05 }).frames, x.length);
  assert.ok(Math.abs(x[0]) < 1e-12);
  // the loop is the plain voice: the head changes nothing after it
  // the loop is the plain voice from the frame the head reached (the period continues through the head)
  const plain = synthesize(base).channels[0], L = plain.length, at = (i) => plain[(s.loop.start + i) % L];
  const body = x.slice(s.loop.start), k = body[10] / at(10);
  assert.ok(body.every((v, i) => Math.abs(v - k * at(i)) < 1e-9), 'loop equals the headless voice');
  const breathy = synthesize({ ...base, attack: 0.05, breath: 1 }).channels[0], kb = breathy[s.loop.start + 10] / at(10);
  assert.ok(breathy.slice(s.loop.start).every((v, i) => Math.abs(v - kb * at(i)) < 1e-9), 'breath stays in the head');
  const peak = (a) => a.reduce((m, v) => Math.max(m, Math.abs(v)), 0);
  const acc = synthesize({ ...base, attack: 0.05, accent: 0.6 }), ax = acc.channels[0];
  assert.ok(peak(ax.slice(0, acc.loop.start)) > 1.3 * peak(ax.slice(acc.loop.start)), 'an accent overshoots the sustain');
  assert.throws(() => synthesize({ ...base, breath: 0.5 }), /give attack/);
  assert.throws(() => synthesize({ ...base, accent: 0.5 }), /give attack/);
});

test('ensemble chord voices round to whole periods, and the low-pass darkens and sweeps', () => {
  const fifth = synthesize({ wave: 'ensemble', periods: 480, cycle: 16, voices: [[0, 1, 7]], harmonics: [1] }).channels[0];
  assert.ok(bin(fifth, 719) > 100 * bin(fifth, 720), 'a fifth above 480 periods is 719 of them');
  assert.throws(() => synthesize({ wave: 'ensemble', voices: [[0, 1, 40]] }), /voices/);
  assert.throws(() => synthesize({ wave: 'ensemble', cutoffHigh: 3000 }), /cutoffHigh needs a cutoff/);
  const saw = { wave: 'ensemble', cycle: 32, periods: 8, voices: [[0, 1]], source: 'saw' };
  const open = synthesize(saw).channels[0], dark = synthesize({ ...saw, cutoff: 600 }).channels[0];
  assert.ok(highShare(dark, 8 * 4) < highShare(open, 8 * 4) - 10, 'a 600 Hz cutoff removes the upper harmonics');
  // a sweep: the middle of the loop (cutoff at its top) is brighter than its start
  const sweep = synthesize({ ...saw, periods: 64, cutoff: 400, cutoffHigh: 4000 }).channels[0], e = sweep.length / 8;
  assert.ok(highShare(sweep.slice(4 * e, 5 * e), 8 * 4) > highShare(sweep.slice(0, e), 8 * 4) + 10);
});

test('chip cycles: equal peak-to-peak pulses at every duty, stepped triangles, no offset', () => {
  const p2p = (x) => Math.max(...x) - Math.min(...x);
  const ref = p2p(synthesize({ wave: 'chip', duty: 0.5 }).channels[0]);
  for (const duty of [0.0625, 0.125, 0.1875, 0.25, 0.3125, 0.375, 0.4375, 0.5, 0.75]) {
    const x = synthesize({ wave: 'chip', duty }).channels[0];
    assert.ok(Math.abs(p2p(x) - ref) < 1e-9, `duty ${duty}`);
    assert.ok(Math.abs(mean(x)) < 1e-12, `duty ${duty} mean`);
    assert.ok(x[1] > x[0] && x.reduce((m, v) => Math.max(m, Math.abs(v)), 0) <= 0.95 + 1e-9, `duty ${duty} starts low and fits`);
  }
  const tri = synthesize({ wave: 'chip', shape: 'triangle', steps: 4 }).channels[0];
  assert.equal(new Set(tri.map((v) => v.toFixed(9))).size, 9, 'four steps a side: nine levels');
  assert.throws(() => synthesize({ wave: 'chip', duty: 0.0625, cycle: 16, soft: 2 }), /duty/);
  assert.throws(() => synthesize({ wave: 'chip', shape: 'saw' }), /shape/);
});

test('lfsr noise is repeatable, seeded, and its short mode repeats every 93 or 31 steps', () => {
  const flat = { wave: 'lfsr', seconds: 0.2, decay: 0, highpass: 0, attack: 0, release: 0 };
  assert.deepEqual(synthesize(flat), synthesize(flat));
  assert.notDeepEqual(synthesize(flat).channels, synthesize({ ...flat, seed: 77 }).channels);
  const repeats = (x, p) => x.slice(100, 2000).every((v, i) => v === x[100 + i + p]);
  const short = synthesize({ ...flat, short: 1 }).channels[0], long = synthesize(flat).channels[0];
  assert.ok(repeats(short, 93) || repeats(short, 31), 'short mode is periodic');
  assert.ok(!repeats(long, 93) && !repeats(long, 31), 'long mode is not');
  assert.ok(Math.abs(mean(synthesize({ wave: 'lfsr' }).channels[0])) < 0.005, 'the high-pass removes the offset');
});

test('noise loops: power-of-two sizes, a band near its center that moves when asked', () => {
  assert.throws(() => synthesize({ wave: 'noiseloop', size: 5000 }), /power of two/);
  const zc = (a) => a.reduce((n, v, i) => n + (i && Math.sign(v) !== Math.sign(a[i - 1]) ? 1 : 0), 0) / a.length;
  const still = synthesize({ wave: 'noiseloop', size: 16384, center: 1000, width: 0.5, move: 0 }).channels[0];
  // zero crossings of a narrow band near f happen about 2f times a second
  assert.ok(Math.abs((zc(still) * 22050) / 2 / 1000 - 1) < 0.2, `${(zc(still) * 22050) / 2} Hz`);
  const moving = synthesize({ wave: 'noiseloop', size: 16384, center: 1000, width: 0.5, move: 2 }).channels[0], e = moving.length / 8;
  assert.ok(zc(moving.slice(4 * e, 5 * e)) > 2 * zc(moving.slice(0, e)), 'the band is two octaves higher mid-loop');
  assert.notDeepEqual(still, synthesize({ wave: 'noiseloop', size: 16384, center: 1000, width: 0.5, move: 0, seed: 5 }).channels[0]);
});

test('filterpluck opens along the sample and can block its offset; attacks and onsets start from silence', () => {
  // brightness as the slope's share of the level: a first difference weighs each harmonic by its number
  const sweep = synthesize({ preset: 'bass.sweep' }).channels[0], q = sweep.length >> 2;
  const bright = (a) => rms(a.slice(1).map((v, i) => v - a[i])) / rms(a);
  assert.ok(bright(sweep.slice(-2 * q, -q)) > 2 * bright(sweep.slice(0, q)), 'later offsets are brighter');
  const acid = { preset: 'acid.closed' }, offset = (spec) => Math.abs(mean(synthesize(spec).channels[0]));
  assert.ok(offset(acid) < 0.002 && offset({ ...acid, highpass: undefined }) > 0.01, 'the high-pass removes the saturated offset');
  assert.ok(Math.abs(synthesize({ preset: 'kick.punch', attack: 0.0005 }).channels[0][0]) < 1e-12);
  assert.ok(Math.abs(synthesize({ wave: 'hat', attack: 0.0005 }).channels[0][0]) < 1e-12);
  const early = (spec) => rms(synthesize(spec).channels[0].slice(0, 44));
  assert.ok(early({ wave: 'swell', shape: 'fall', seconds: 0.2, onset: 1500 }) > 3 * early({ wave: 'swell', shape: 'fall', seconds: 0.2 }));
});

test('every synth override the catalogue prints in a "how to play it" cell builds', () => {
  // "Stab (struck, falls to 40% and holds): attack 0.012, fall 0.25, accent 1.5." -> { attack: 0.012, fall: 0.25, accent: 1.5 }
  const pair = String.raw`[a-z][A-Za-z]* -?\d+(?:\.\d+)?`;
  const fragment = new RegExp(String.raw`:\s*(${pair}(?:,\s*${pair})*)(?=\.(?:\s|$)|[,;]|$)`, 'g');
  let seen = 0;
  for (const [name, preset] of Object.entries(PRESETS)) {
    for (const m of String(preset.play ?? '').matchAll(fragment)) {
      const override = Object.fromEntries(m[1].split(/,\s*/).map((kv) => { const [k, v] = kv.split(' '); return [k, Number(v)]; }));
      seen++;
      assert.doesNotThrow(() => describeSynth({ preset: name, ...override }), `${name}: ${m[1]}`);
    }
  }
  assert.ok(seen >= 3, `${seen} printed overrides found`);
});
