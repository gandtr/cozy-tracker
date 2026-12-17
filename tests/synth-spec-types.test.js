// Synth spec field types, and admission's declared frames against what synthesis produces.
import test from 'node:test';
import assert from 'node:assert/strict';
import { synthesize, describeSynth, describeAllocation, describeSynthWork, resolveSynthSpec } from '../tools/synth.js';
import { PRESETS } from '../tools/synth-presets.js';
import { validateSong } from '../tools/validate-song.js';
import { admitSong } from '../tools/hosted/admit.js';
import { buildHosted } from '../tools/hosted/build.js';

const song = (synth) => ({
  title: 'types', bpm: 125, ticks: 6, samples: [{ name: 's', synth }],
  patterns: [{ rows: 4, channels: [{ 0: { note: 'C-5', instrument: 0 }, 3: { note: '^^' } }] }], order: [0],
});

// A wave name wrapped in an array (or any non-string) once coerced to the voice's property key in
// lookups while every `wave === "..."` comparison failed, so admission sized it as the wrong thing.
const NON_STRING_WAVES = [
  { wave: ['ensemble'], cycle: 1024, periods: 8, seconds: 20, voices: [[0, 1]], source: 'saw' },
  { wave: ['modal'], partials: Array.from({ length: 2000 }, () => [1, 1, 1]) },
  { wave: ['sine'] },
  { wave: ['noise'], seconds: 1 },
  { wave: { toString: () => 'ensemble' } },
  { wave: 7 },
  { wave: true },
];

test('a non-string synth wave is refused before sizing or synthesis', () => {
  for (const spec of NON_STRING_WAVES) {
    for (const fn of [resolveSynthSpec, describeSynth, describeAllocation, describeSynthWork, synthesize]) {
      assert.throws(() => fn(spec), /synth\.wave must be a string/, `${fn.name} ${JSON.stringify(spec.wave)}`);
    }
  }
});

test('validateSong and admitSong refuse a non-string synth wave', () => {
  for (const spec of NON_STRING_WAVES) {
    const errors = validateSong(song(spec));
    assert.ok(errors.some((e) => /synth\.wave must be a string/.test(e)), JSON.stringify(errors));
    const r = admitSong(song(spec));
    assert.equal(r.ok, false);
    assert.ok(r.errors.some((e) => /synth\.wave must be a string/.test(e)), JSON.stringify(r.errors));
  }
});

test('buildHosted refuses six array-wave ensembles that would build a 64 MB module', async () => {
  const synth = NON_STRING_WAVES[0];
  const s = { ...song(synth), samples: Array.from({ length: 6 }, (_, i) => ({ name: `e${i}`, synth })) };
  const r = await buildHosted(s, { render: false });
  assert.equal(r.ok, false);
  assert.ok(JSON.stringify(r).includes('synth.wave must be a string'));
});

test('a non-string ensemble formant is refused', () => {
  for (const formant of [['e'], { toString: () => 'e' }, 1]) {
    const spec = { wave: 'ensemble', voices: [[0, 1]], source: 'saw', formant };
    assert.throws(() => describeSynth(spec), /synth\.formant must be one of/);
    assert.throws(() => synthesize(spec), /synth\.formant must be one of/);
  }
});

// Hand-written specs for every wave, beside the presets: defaults, and the parameters that change
// the buffer's length (seconds, samplerate, cycle, periods, attack head, gating, size, octave).
const HAND_WRITTEN = [
  { wave: 'sine' }, { wave: 'sine', cycle: 64 }, { cycle: 512 },
  { wave: 'square', pulse: 0.25 }, { wave: 'square', cycle: 32, pulse: 0.125 },
  { wave: 'saw', cycle: 100 }, { wave: 'triangle' },
  { wave: 'noise' }, { wave: 'noise', seconds: 0.4, samplerate: 11025, seed: 5 },
  { wave: 'kick' }, { wave: 'kick', seconds: 0.5, samplerate: 32000 },
  { wave: 'pluck' }, { wave: 'pluck', seconds: 0.7, samplerate: 16000 },
  { wave: 'membrane' }, { wave: 'membrane', seconds: 0.6, samplerate: 44100 },
  { wave: 'snare' }, { wave: 'snare', seconds: 0.33, room: 0.5 },
  { wave: 'hat' }, { wave: 'hat', seconds: 0.2, samplerate: 48000 },
  { wave: 'clap' }, { wave: 'clap', seconds: 0.4, bursts: 5 },
  { wave: 'shaker' }, { wave: 'shaker', seconds: 0.3, grains: 20 },
  { wave: 'fm' }, { wave: 'fm', seconds: 1, octave: -1, ratio: 2 },
  { wave: 'modal', partials: [[1, 1, 3]] }, { wave: 'modal', seconds: 0.8, octave: 1, partials: [[1, 1, 3], [2.76, 0.5, 6]] },
  { wave: 'filterpluck' }, { wave: 'filterpluck', seconds: 0.5, octave: -3, source: 'square' },
  { wave: 'swell' }, { wave: 'swell', seconds: 1.5, shape: 'fall' },
  { wave: 'additive', harmonics: [1, 0.5, 0.25] }, { wave: 'additive', cycle: 256, harmonics: [1, 0, 0.3], drive: 1 },
  { wave: 'ensemble' }, { wave: 'ensemble', cycle: 32, periods: 64, voices: [[0, 1]] },
  { wave: 'ensemble', attack: 0.02, accent: 1 }, { wave: 'ensemble', attack: 0.01, fall: 0.05 },
  { wave: 'ensemble', seconds: 0.5 }, { wave: 'ensemble', seconds: 0.25, cycle: 128, periods: 16, voices: [[0, 1], [1, 0.5]] },
  { wave: 'ensemble', harmonics: [1, 0.5], formant: 'a' },
  { wave: 'pwm' }, { wave: 'pwm', cycle: 64, periods: 32, harmonics: 10 },
  { wave: 'chip' }, { wave: 'chip', cycle: 64, shape: 'triangle', steps: 8 },
  { wave: 'lfsr' }, { wave: 'lfsr', seconds: 0.3, short: 1, samplerate: 44100 },
  { wave: 'noiseloop' }, { wave: 'noiseloop', size: 4096, samplerate: 8000 },
];

test('declared frames equal synthesized frames for every preset and hand-written spec', () => {
  const specs = [...Object.keys(PRESETS).map((preset) => ({ preset })), ...HAND_WRITTEN];
  const waves = new Set();
  for (const spec of specs) {
    const label = JSON.stringify(spec);
    const out = synthesize(spec);
    const { frames, channels, bytes16 } = describeAllocation(spec);
    waves.add(resolveSynthSpec(spec).wave ?? 'sine');
    assert.equal(out.channels.length, channels, label);
    assert.equal(out.channels[0].length, frames, label);
    assert.equal(bytes16, frames * channels * 2, label);
    assert.ok(describeSynthWork(spec).workingFrames >= frames, label);
  }
  // every wave describeSynth knows has at least one spec here
  for (const wave of ['sine', 'square', 'saw', 'triangle', 'noise', 'kick', 'pluck', 'membrane', 'snare', 'hat', 'clap',
    'shaker', 'fm', 'modal', 'filterpluck', 'swell', 'additive', 'ensemble', 'pwm', 'chip', 'lfsr', 'noiseloop']) {
    assert.ok(waves.has(wave), wave);
  }
});
