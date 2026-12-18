#!/usr/bin/env node
/**
 * sound-library — browse and audition the synth presets (tools/synth-presets.js).
 *
 *   node tools/sound-library.js                      print the catalog (Markdown)
 *   node tools/sound-library.js --write              regenerate docs/sound-library.md under the
 *                                                    working directory (run it from the repository root)
 *   node tools/sound-library.js --audition bass.pluck [out.it]
 *                                                    build a short audition module
 *                                                    (default build/audition/<preset>.it);
 *                                                    then: node tools/render.js <out.it>
 *
 * auditionModule(song) strings the audition patterns into whole songs (AUDITION_MODULES), as
 * song JSON for json2it. auditionPattern() is plain data: a caller needs only this file and the presets.
 */
import { PRESETS } from './synth-presets.js';

const NAMES = ['C-', 'C#', 'D-', 'D#', 'E-', 'F-', 'F#', 'G-', 'G#', 'A-', 'A#', 'B-'];
const nn = (s) => NAMES.indexOf(s.slice(0, 2)) + 12 * Number(s[2]);
const ns = (n) => NAMES[n % 12] + Math.floor(n / 12);
const clampNote = (n, [lo, hi]) => ns(Math.max(nn(lo), Math.min(nn(hi), n)));

export const AUDITION = { bpm: 120, ticks: 6, rows: 64 };

// Waves that hold until cut: one static period, or a longer moving loop.
const CYCLE_WAVES = ['additive', 'chip'], LOOP_WAVES = ['ensemble', 'pwm', 'noiseloop'];
export const modeOf = (p) => (p.synth.wave === 'ensemble' && p.synth.seconds !== undefined ? 'shot' : CYCLE_WAVES.includes(p.synth.wave) ? 'cycle' : LOOP_WAVES.includes(p.synth.wave) ? 'loop' : 'shot');

// Catalog sections, in order: [role, title].
export const GROUPS = [['percussion', 'Drums and percussion'], ['bass', 'Basses'], ['keys', 'Keys, mallets and plucked strings'], ['guitar', 'Guitars'],
  ['lead', 'Leads: winds, bowed and synth'], ['pad', 'Pads, strings, chords and drones'], ['fx', 'Effects']];

/**
 * The audition modules: each plays the presets of some catalog sections, one 8-second pattern
 * each, and stays inside the hosted studio's limits (360 s, so at most 45 presets, and 64 samples).
 * Add a module here when a section outgrows its module.
 */
export const AUDITION_MODULES = [
  { song: 'sound_library', title: 'Sound Library: drums and effects', roles: ['percussion', 'fx'] },
  { song: 'sound_library_tones', title: 'Sound Library: basses, keys and guitars', roles: ['bass', 'keys', 'guitar'] },
  { song: 'sound_library_voices', title: 'Sound Library: leads and pads', roles: ['lead', 'pad'] },
];

/** Preset names of an audition module, in catalog order. */
export function moduleNames(song) {
  const m = AUDITION_MODULES.find((x) => x.song === song);
  if (!m) throw new Error(`Unknown audition module: ${song}`);
  return GROUPS.filter(([role]) => m.roles.includes(role))
    .flatMap(([role]) => Object.keys(PRESETS).filter((name) => PRESETS[name].role === role));
}

/** The whole audition module `song` (see AUDITION_MODULES), ready for writeSong. */
export function auditionModule(song) {
  const { title } = AUDITION_MODULES.find((x) => x.song === song) ?? {};
  const names = moduleNames(song);
  return {
    title, bpm: AUDITION.bpm, ticks: AUDITION.ticks, mixvol: 64,
    message: `Audition of ${names.length} synth presets from docs/sound-library.md, one 8-second pattern each.`,
    samples: names.map(presetSample),
    channelnames: { 0: 'voice 1', 1: 'voice 2', 2: 'voice 3' },
    patterns: names.map((name, i) => auditionPattern(name, i)),
    order: names.map((_, i) => i),
  };
}

/**
 * One 64-row, 3-channel pattern that demonstrates `preset` played on sample `inst`:
 * drums get isolated hits, an accent figure and their pitch range; pitched sounds
 * get a note at C-5 (or their range), both ends of the range and a held triad, each
 * with the articulation the preset needs (loops get written envelopes and cuts).
 */
export function auditionPattern(preset, inst) {
  const p = PRESETS[preset];
  if (!p) throw new Error(`Unknown preset: ${preset}`);
  const ch = [{}, {}, {}], hit = (c, row, note, vol) => { ch[c][row] = { note, instrument: inst, vol: `v${vol}` }; };
  const cut = (c, row) => { ch[c][row] = { note: '^^' }; };
  const looped = modeOf(p) !== 'shot';
  if (p.role === 'percussion' || p.role === 'fx') {
    if (p.role === 'fx') {
      hit(0, 0, 'C-5', 56);
      hit(0, 32, clampNote(nn('C-5') - 5, ['G-4', 'C-5']), 56);
      cut(0, 63);
    } else {
      [0, 8, 16, 24].forEach((row) => hit(0, row, 'C-5', 56));
      for (let row = 32; row < 48; row += 2) hit(0, row, 'C-5', row % 8 === 0 ? 56 : row % 4 === 0 ? 34 : 20);
      hit(0, 48, p.range[0], 52); hit(0, 52, 'C-5', 52); hit(0, 56, p.range[1], 52);
      cut(0, 62);
    }
    return { name: preset, rows: AUDITION.rows, channels: ch };
  }
  // A held note: loops get attack, held level, fade and cut; shots ring until their cut.
  const note = (c, row, n, len, vol = 44) => {
    if (p.role === 'pad') { // pads swell in and fade to silence before the cut, as the catalog says to play them
      hit(c, row, n, Math.round(vol * 0.2));
      ch[c][row + 2] = { vol: `v${Math.round(vol * 0.55)}` };
      ch[c][row + 4] = { vol: `v${vol}` };
      if (len > 12) ch[c][row + (len >> 1)] = { vol: `v${Math.round(vol * 0.85)}` };
      ch[c][row + len - 3] = { vol: `v${Math.round(vol * 0.45)}` };
      ch[c][row + len - 2] = { vol: `v${Math.round(vol * 0.15)}` };
      ch[c][row + len - 1] = { vol: 'v00' };
      cut(c, row + len);
      return;
    }
    hit(c, row, n, vol);
    if (looped) {
      ch[c][row + 1] = { vol: `v${Math.round(vol * 0.8)}` };
      if (len > 12) ch[c][row + (len >> 1)] = { vol: `v${Math.round(vol * 0.7)}` };
      ch[c][row + len - 2] = { vol: `v${Math.round(vol * 0.45)}` };
      ch[c][row + len - 1] = { vol: `v${Math.round(vol * 0.2)}` };
    }
    cut(c, row + len);
  };
  const home = nn(clampNote(nn(p.role === 'bass' ? 'C-4' : 'C-5'), p.range));
  note(0, 0, ns(home), 10);
  note(0, 12, p.range[0], 10);
  note(0, 24, p.range[1], 10);
  const root = Math.min(home, nn(p.range[1]) - 7);
  [0, 4, 7].forEach((semi, c) => note(c, 36, ns(root + semi), 24, 34));
  return { name: preset, rows: AUDITION.rows, channels: ch };
}

/** A sample definition that uses the preset by name. */
export const presetSample = (preset) => ({ name: preset, ...(PRESETS[preset].role === 'percussion' ? { role: 'percussion' } : {}), synth: { preset } });

export function auditionSong(preset) {
  return {
    title: `Audition: ${preset}`, bpm: AUDITION.bpm, ticks: AUDITION.ticks, mixvol: 64,
    samples: [presetSample(preset)], patterns: [auditionPattern(preset, 0)], order: [0],
  };
}

export function catalog() {
  const lines = [
    '# Sound library',
    '',
    'Generated by `node tools/sound-library.js --write` from [tools/synth-presets.js](../tools/synth-presets.js); edit the presets, not this file.',
    '',
    'Every sound is synthesized and deterministic, so songs that use it build on a fresh clone and in the browser player.',
    'Use a preset by name, optionally overriding its own parameters:',
    '',
    '```json',
    '{ "name": "snare", "synth": { "preset": "snare.tight" } }',
    '{ "name": "snare 2", "synth": { "preset": "snare.tight", "seed": 9, "tone": 210 } }',
    '```',
    '',
    '**Modes.** A *shot* bakes its own decay and ends by itself (its length changes with pitch: an octave down lasts twice as long).',
    'A *cycle* is one static period and a *loop* a longer moving one; both hold at full level until you write a volume',
    'shape and a `^^` cut, because sample mode has no envelopes (an IT instrument volume envelope can shape them instead:',
    'README "IT instruments"). A loop may start with a short *head* (a bowed rise, a breath chiff) that plays once before',
    'the loop. Ranges are where a sound reads well, not hard limits.',
    '',
    'Names say what a sound approximates (\"oud-like\"): every one is synthesized, and the descriptions report what was',
    'measured in silent renders (levels, decay times, spectra, pitch), not what anyone heard.',
    '',
    'Audition one sound: `node tools/sound-library.js --audition <preset>`, then `node tools/render.js build/audition/<preset>.it`.',
    `All of them, one 8-second pattern per preset in catalog order: \`auditionModule(name)\` in [tools/sound-library.js](../tools/sound-library.js) returns the song JSON for ${AUDITION_MODULES.map((m) => `\`${m.song}\` (${m.title.replace(/^Sound Library: /, '')})`).join(', ')}.`,
    '',
  ];
  for (const [role, title] of GROUPS) {
    lines.push(`## ${title}`, '', '| Preset | Mode | Range | Sound | How to play it |', '|---|---|---|---|---|');
    for (const [name, p] of Object.entries(PRESETS)) if (p.role === role) {
      const range = p.range[0] === p.range[1] ? p.range[0] : `${p.range[0]}–${p.range[1]}`;
      lines.push(`| \`${name}\` | ${modeOf(p)} | ${range} | ${p.about} | ${p.play} |`);
    }
    lines.push('');
  }
  return lines.join('\n');
}

// Run as a script, also through a symlink or from a path that needs URL-encoding. This is
// tools/cli.js's isMain, inlined with lazy imports: generators import this module from a
// copy of tools/ that holds only it and the presets (see the header).
const runAsScript = Boolean(process.argv[1]) && await (async () => {
  const [{ realpathSync }, { fileURLToPath }] = await Promise.all([import('node:fs'), import('node:url')]);
  try { return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url)); } catch { return false; }
})();

if (runAsScript) {
  const fs = await import('node:fs');
  const path = await import('node:path');
  // Outputs go under the working directory, never into the package: from the repository root,
  // --write updates this repository's docs/sound-library.md.
  const root = process.cwd();
  // Strict, like tools/cli.js parseCli (inlined for the same reason as above): the mode flag
  // first, then its positionals; any other dash argument is an error, not a file name, unless
  // it follows `--`.
  const USAGE = 'Usage: node tools/sound-library.js [--write | --audition <preset> [out.it]]';
  const fail = (message) => { console.error(`${message ? `${message}\n` : ''}${USAGE}`); process.exit(1); };
  let mode = null, options = true;
  const positionals = [];
  for (const [i, a] of process.argv.slice(2).entries()) {
    if (options && a === '--') options = false;
    else if (options && a.length > 1 && a.startsWith('-')) {
      if (i === 0 && (a === '--write' || a === '--audition')) mode = a;
      else fail(`${a === '--write' || a === '--audition' ? 'Unexpected' : 'Unknown'} option '${a}'`);
    } else positionals.push(a);
  }
  const [min, max] = { '--write': [0, 0], '--audition': [1, 2] }[mode] ?? [0, 0];
  if (positionals.length > max) fail(`unexpected argument: ${positionals[max]}`);
  if (positionals.length < min) fail('--audition takes a preset');
  if (mode === '--write') {
    fs.writeFileSync(path.join(root, 'docs/sound-library.md'), catalog());
    console.log('wrote docs/sound-library.md');
  } else if (mode === '--audition') {
    const preset = positionals[0];
    if (!PRESETS[preset]) { console.error(`Unknown preset: ${preset}\nKnown: ${Object.keys(PRESETS).join(', ')}`); process.exit(1); }
    const { default: itwriter } = await import('../vendor/itwriter/index.js');
    const { resolveSample } = await import('./resolve-sample.js');
    const { assertSong } = await import('./validate-song.js');
    const song = auditionSong(preset);
    assertSong(song);
    song.samples = song.samples.map(resolveSample);
    const out = positionals[1] ?? path.join(root, 'build/audition', `${preset}.it`);
    fs.mkdirSync(path.dirname(out), { recursive: true });
    fs.writeFileSync(out, Buffer.from(itwriter(song)));
    console.log(`wrote ${path.relative(process.cwd(), out)}`);
  } else {
    console.log(catalog());
  }
}
