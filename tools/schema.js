#!/usr/bin/env node
/**
 * schema — write or check the JSON Schemas of the song format and the adaptive manifest.
 *
 * Usage: node tools/schema.js           write schema/song.schema.json and schema/manifest.schema.json
 *        node tools/schema.js --check   exit 1 if the checked-in files differ from what the code says
 *
 * The schemas are generated, never edited by hand: what exists as data in the code (synth waves
 * and their parameter ranges, preset names, envelope limits, SID waveform and filter names, the
 * adaptive limits) is read from the modules that enforce it, so adding a wave, a preset or a
 * parameter without regenerating fails `--check` and the tests. The synth parameter tables are
 * private to tools/synth.js; they are read by asking describeSynth (see deriveSynth below).
 *
 * The schemas use a keyword subset (stated in each one's $comment) that tests/json-schema-lite.js
 * evaluates, and are never stricter than tools/validate-song.js: a song the validator accepts
 * validates against the schema. What only the validator checks is listed in docs/schema.md.
 */
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { WAVES_ALL, describeSynth } from './synth.js';
import { PRESETS } from './synth-presets.js';
import { ENVELOPES, ENVELOPE_POINTS, ENVELOPE_TICKS } from './validate-song.js';
import { WAVE_BITS, FILTER_BITS } from './validate-sid.js';
import { LIMITS } from './hosted/adaptive.js';
import { isMain, parseCli, usageError } from './cli.js';

export const ROOT = fileURLToPath(new URL('../', import.meta.url));
export const SONG_SCHEMA_ID = 'https://tracker.coze.org/schema/song.schema.json';
export const MANIFEST_SCHEMA_ID = 'https://tracker.coze.org/schema/manifest.schema.json';
export const SCHEMA_FILES = { song: 'schema/song.schema.json', manifest: 'schema/manifest.schema.json' };
const DRAFT = 'https://json-schema.org/draft/2020-12/schema';

export const SUBSET = 'Keywords used (the subset tests/json-schema-lite.js evaluates): type, enum, const, pattern, ' +
  'minLength, maxLength, minimum, maximum, exclusiveMinimum, exclusiveMaximum, items, prefixItems, minItems, maxItems, ' +
  'uniqueItems, properties, patternProperties, additionalProperties, propertyNames, required, minProperties, maxProperties, ' +
  'allOf, anyOf, oneOf, not, if/then/else, $ref to #/$defs. Annotations: $schema, $id, $comment, $defs, title, description, default.';

// ---------------------------------------------------------------- what the code knows

// Keys no JSON value in an adaptive manifest may carry, at any depth (tools/hosted/adaptive.js BANNED).
export const BANNED_KEYS = ['__proto__', 'constructor', 'prototype'];
// IT instrument options (tools/validate-song.js INSTRUMENT_KEYS) and the legacy synth limits
// validateSong checks itself; the tests pin both against the validator.
const INSTRUMENT_OPTIONS = {
  nna: [['cut', 'continue', 'off', 'fade'], 'New note action: what a still-sounding note does when the next note starts on its channel.'],
  dct: [['off', 'note', 'sample', 'instrument'], 'Duplicate check type: which earlier notes count as duplicates of a new one.'],
  dca: [['cut', 'off', 'fade'], 'Duplicate check action: what a duplicate note does.'],
};

function probe(spec) {
  try { describeSynth(spec); return null; } catch (e) { return e.message; }
}

// The parameter names a voice reads, in its table's order: describeSynth reads every one of them
// from the spec it is given (a numeric parameter to fill its default, a list to copy it).
function readKeys(wave) {
  const read = [];
  const spy = new Proxy({ wave }, { get(t, k) { if (typeof k === 'string' && !read.includes(k)) read.push(k); return t[k]; } });
  probe(spy);
  return read.filter((k) => k !== 'wave' && k !== 'preset');
}

// The words of a "synth.<key> must be [one of] a, b or c" message, or null for another message.
function choices(message, key) {
  const m = new RegExp(`^synth\\.${key} must be (?:one of )?(.+)$`).exec(message ?? '');
  if (!m) return null;
  const words = m[1].split(/,\s*|\s+or\s+/).map((w) => w.replace(/^"|"$/g, ''));
  return words.every((w) => /^[a-z][a-z0-9]*$/i.test(w)) ? words : null;
}

/**
 * Synth waves and their parameters, as tools/synth.js enforces them: `legacy` (the seven original
 * waves, which take any key; validateSong checks the few they use) and `voices` (the sound
 * library's algorithms, which refuse a key outside their table): per voice its numeric parameters
 * `{ min, max, integer, nullable }` and its list parameters `{ required, nullable, choices }`.
 */
export function deriveSynth() {
  const legacy = [], voices = {};
  for (const wave of WAVES_ALL) {
    if (!/is not a parameter of wave/.test(probe({ wave, '\u0000probe': 1 }) ?? '')) { legacy.push(wave); continue; }
    const bare = probe({ wave });
    const params = {}, lists = {};
    for (const key of readKeys(wave)) {
      const range = new RegExp(`^synth\\.${key} must be a number from (\\S+) to (\\S+)$`).exec(probe({ wave, [key]: 1e300 }) ?? '');
      if (range) {
        const [min, max] = [Number(range[1]), Number(range[2])];
        const integer = min + 0.5 <= max && probe({ wave, [key]: min + 0.5 }) === `synth.${key} must be an integer`;
        params[key] = { min, max, integer, nullable: probe({ wave, [key]: null }) === bare };
      } else {
        const required = bare !== null && bare.startsWith(`synth.${key} `);
        lists[key] = { required, nullable: !required && probe({ wave, [key]: null }) === bare, choices: choices(probe({ wave, [key]: '\u0000' }), key) };
      }
    }
    voices[wave] = { params, lists };
  }
  const presets = Object.entries(PRESETS).map(([name, p]) => ({ name, wave: p.synth.wave ?? 'sine' }));
  return { waves: [...WAVES_ALL], legacy, voices, presets };
}

// ---------------------------------------------------------------- building blocks

const int = (minimum, maximum, description) => ({ ...(description ? { description } : {}), type: 'integer', minimum, maximum });
const str = (description, extra = {}) => ({ description, type: 'string', ...extra });
const NOTE_NAME = '(?:[A-G]-|[ACDFG]#)[0-9]';
const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;
// Canonical JavaScript array indexes, "0" to "4294967294" (adaptive.js arrayIndex), as one pattern.
const ARRAY_INDEX = '^(?:0|[1-9][0-9]{0,8}|[1-3][0-9]{9}|4[01][0-9]{8}|42[0-8][0-9]{7}|429[0-3][0-9]{6}|4294[0-8][0-9]{5}|' +
  '42949[0-5][0-9]{4}|429496[0-6][0-9]{3}|4294967[01][0-9]{2}|42949672[0-8][0-9]|429496729[0-4])$';
// The decimal numbers 0..n-1 without leading zeros, as one pattern (n up to 9999).
function belowPattern(n) {
  const alts = [], top = String(n - 1);
  if (n <= 10) return `^[0-${n - 1}]$`;
  alts.push('[0-9]');
  for (let len = 2; len < top.length; len++) alts.push(`[1-9][0-9]{${len - 1}}`);
  // Numbers with as many digits as n - 1, up to it: walk its digits.
  for (let i = 0; i < top.length; i++) {
    const d = Number(top[i]), lo = i === 0 ? 1 : 0;
    const rest = top.length - i - 1;
    if (i === top.length - 1) { alts.push(`${top.slice(0, i)}[${lo}-${d}]`); break; }
    if (d > lo) alts.push(`${top.slice(0, i)}[${lo}-${d - 1}]${rest ? `[0-9]{${rest}}` : ''}`);
  }
  return `^(?:${alts.join('|')})$`;
}

function jsonValueDef() {
  return {
    description: 'Any JSON value. No object in it may have a key named __proto__, constructor or prototype. The validator also ' +
      `limits nesting to ${LIMITS.maxExtraDepth} levels and all of the game's keys together to ${LIMITS.maxExtraBytes} bytes serialized.`,
    propertyNames: { not: { enum: BANNED_KEYS } },
    additionalProperties: { $ref: '#/$defs/jsonValue' },
    items: { $ref: '#/$defs/jsonValue' },
  };
}

// Section and layer definitions shared by the song's adaptive block and the manifest.
function adaptiveDefs({ manifest }) {
  const name = (what) => ({
    description: `${what}: 1..${LIMITS.maxNameLength} characters; not __proto__, constructor or prototype, and not an array index ` +
      '("0", "12": JavaScript lists such keys first, out of musical order; use a name such as "r0").',
    type: 'string', minLength: 1, maxLength: LIMITS.maxNameLength,
    not: { anyOf: [{ enum: BANNED_KEYS }, { pattern: ARRAY_INDEX }] },
  });
  return {
    sectionName: name('A section name'),
    sectionRange: {
      description: manifest
        ? '[first, last]: the positions in the song\'s order list the section spans, inclusive.'
        : '[first, last]: zero-based positions in `order`, inclusive, first <= last. A section loops until the game asks for another; sections must not overlap.',
      type: 'array', minItems: 2, maxItems: 2,
      items: int(0, 65533),
    },
    layer: {
      description: manifest
        ? 'A layer: channels that sound when the game\'s intensity is at or above `above`. Keys other than name, channels and above are the game\'s own, after them in alphabetical order.'
        : 'A layer: channels that sound when the game\'s intensity is at or above `above`. Give each instrument that should drop in and out its own channel. Any other key is the game\'s own JSON value, copied into the manifest.',
      type: 'object',
      required: ['name', 'channels', 'above'],
      properties: {
        name: { description: `The layer's name, unique in the song, 1..${LIMITS.maxNameLength} characters.`, type: 'string', minLength: 1, maxLength: LIMITS.maxNameLength },
        channels: {
          description: 'Zero-based channel numbers, each once, inside the song\'s channel count.',
          type: 'array', maxItems: 64, uniqueItems: true, items: int(0, 63),
        },
        above: { description: 'The intensity (0..1) at or above which the layer sounds; 0 means always.', type: 'number', minimum: 0, maximum: 1 },
      },
      propertyNames: { not: { enum: BANNED_KEYS } },
      additionalProperties: { $ref: '#/$defs/jsonValue' },
    },
    jsonValue: jsonValueDef(),
  };
}

// ---------------------------------------------------------------- synth

const PARAM_TEXT = {
  seconds: 'length of the rendered sound in seconds',
  samplerate: 'sample rate in Hz the sound is rendered at',
  seed: 'seed of its repeatable noise',
  volume: 'default sample volume',
  cycle: 'length of one period in frames',
  periods: 'periods held in the looped buffer',
  decay: 'exponential decay rate per second',
  freqStart: 'start of the pitch sweep in Hz',
  freqEnd: 'end of the pitch sweep in Hz',
  release: 'fade at the end of the shot in seconds',
  attack: 'attack time in seconds',
  octave: 'octave of the rendered pitch relative to C-5',
  cutoff: 'filter cutoff in Hz',
};

function paramSchema(wave, key, { min, max, integer, nullable }) {
  const text = PARAM_TEXT[key] ? `: ${PARAM_TEXT[key]}` : '';
  return {
    description: `\`${wave}\` parameter${text}. ${integer ? 'An integer' : 'A number'} from ${min} to ${max}` +
      `${nullable ? '; null or absent takes the default' : ''}.`,
    type: nullable ? [integer ? 'integer' : 'number', 'null'] : (integer ? 'integer' : 'number'),
    minimum: min, maximum: max,
  };
}

function listSchema(wave, key, info, voices) {
  // null takes the default: the list may be null, or else it must be what the schema says.
  const nullable = ({ description, ...s }) => (info.nullable ? { description, anyOf: [{ type: 'null' }, s] } : { description, ...s });
  if (info.choices) return nullable({ description: `\`${wave}\` parameter: one of ${info.choices.join(', ')}${info.nullable ? '; null or absent takes the default' : ''}.`, type: 'string', enum: info.choices });
  const levels = {
    type: 'array', minItems: 1, maxItems: 64, items: { type: 'number', minimum: 0 },
    not: { items: { maximum: 0 } },
  };
  if (key === 'harmonics') return nullable({ description: `\`${wave}\` parameter: harmonic levels from the fundamental up, 1..64 non-negative numbers, at least one above zero.`, ...levels });
  if (key === 'voices') {
    const periods = voices.ensemble.params.periods;
    const offset = Math.ceil(periods.max / 4) - 1;
    return nullable({
      description: '`ensemble` parameter: 1..8 voices, each [period offset, level] or [period offset, level, semitones]: an integer offset ' +
        'under periods/4, a level of 0 or more (at least one above zero) and semitones within 36.',
      type: 'array', minItems: 1, maxItems: 8,
      items: {
        type: 'array', minItems: 2, maxItems: 3,
        prefixItems: [int(-offset, offset), { type: 'number', minimum: 0 }, { type: 'number', minimum: -36, maximum: 36 }],
      },
      not: { items: { prefixItems: [true, { maximum: 0 }] } },
    });
  }
  if (key === 'partials') {
    return nullable({
      description: '`modal` parameter: 1..32 partials, each [ratio, level, decay]: ratio above 0, level and decay 0 or more; one of them audible below 0.45 x samplerate.',
      type: 'array', minItems: 1, maxItems: 32,
      items: { type: 'array', minItems: 3, maxItems: 3, prefixItems: [{ type: 'number', exclusiveMinimum: 0 }, { type: 'number', minimum: 0 }, { type: 'number', minimum: 0 }] },
    });
  }
  throw new Error(`tools/schema.js does not know the list parameter ${key} of wave ${wave}: describe it in listSchema`);
}

function voiceDef(wave, { params, lists }, voices) {
  const properties = {
    wave: { const: wave },
    preset: { description: 'The preset this spec starts from (its own parameters are overridden by the ones given here).' },
  };
  for (const [k, p] of Object.entries(params)) properties[k] = paramSchema(wave, k, p);
  for (const [k, l] of Object.entries(lists)) properties[k] = listSchema(wave, k, l, voices);
  // Two lists the voice takes one of at most (ensemble: harmonics or source); a null one is absent.
  const exclusive = [];
  const names = Object.keys(lists);
  for (const [i, a] of names.entries()) for (const b of names.slice(i + 1)) {
    const sample = (k) => (lists[k].choices ? lists[k].choices[0] : [1]);
    if (probe({ wave, [a]: sample(a), [b]: sample(b) }) === `synth: give either ${a} or ${b}, not both`) {
      exclusive.push({ not: { required: [a, b], properties: { [a]: { not: { type: 'null' } }, [b]: { not: { type: 'null' } } } } });
    }
  }
  return {
    description: `The parameters of the \`${wave}\` voice. Any other key is refused.` +
      (exclusive.length ? ` Not both ${exclusive.map((e) => e.not.required.join(' and ')).join(', ')}.` : ''),
    type: 'object',
    properties,
    additionalProperties: false,
    ...(exclusive.length ? { allOf: exclusive } : {}),
  };
}

function legacyDef(legacy) {
  const positive = (text) => ({ description: text, type: 'number', exclusiveMinimum: 0 });
  const nonNegative = (text) => ({ description: text, type: 'number', minimum: 0 });
  return {
    description: `The original waves (${legacy.join(', ')}). Keys they do not use are ignored.`,
    type: 'object',
    properties: {
      seconds: positive('One-shots (noise, kick, pluck): duration in seconds. Defaults: noise 0.15, kick 0.25, pluck 2.'),
      freqStart: positive('kick: start of the pitch sweep in Hz (default 160).'),
      freqEnd: positive('kick: end of the pitch sweep in Hz (default 45).'),
      decay: nonNegative('One-shots: exponential decay rate per second (defaults: noise 25, kick 14, pluck 2.5).'),
      sweep: nonNegative('kick: pitch decay rate (default 18).'),
      samplerate: int(1, 1000000, 'One-shots: sample rate in Hz (default 22050).'),
      cycle: int(4, 1 << 20, 'Cycle waves (sine, square, saw, triangle): single-cycle length in frames, at least 4 (default 256). C-5 plays middle C.'),
      seed: int(0, 0xffffffff, 'noise: unsigned 32-bit seed of the repeatable noise (default 12648430).'),
    },
  };
}

function synthDef(d) {
  const allOf = [
    { if: { required: ['preset'] }, then: { not: { required: ['wave'] } } },
    { if: { not: { required: ['preset'] }, properties: { wave: { enum: d.legacy } } }, then: { $ref: '#/$defs/synthLegacy' } },
  ];
  for (const wave of Object.keys(d.voices)) {
    // A list a voice cannot do without (additive harmonics, modal partials) is required of a wave
    // spec; a preset brings its own.
    const required = Object.entries(d.voices[wave].lists).filter(([, l]) => l.required).map(([k]) => k);
    allOf.push({ if: { required: ['wave'], properties: { wave: { const: wave } } }, then: { $ref: `#/$defs/synth_${wave}`, ...(required.length ? { required } : {}) } });
  }
  const byWave = new Map();
  for (const p of d.presets) byWave.set(p.wave, [...(byWave.get(p.wave) ?? []), p.name]);
  for (const [wave, names] of byWave) {
    // A preset on a legacy wave takes any override (validateSong checks legacy limits without a preset only).
    if (!Object.hasOwn(d.voices, wave)) continue;
    allOf.push({ if: { required: ['preset'], properties: { preset: { enum: names } } }, then: { $ref: `#/$defs/synth_${wave}` } });
  }
  return {
    description: 'A synthesized sample: a `wave` with its parameters, or a `preset` from the sound library (docs/sound-library.md) ' +
      'with optional overrides of that preset\'s own parameters. Every sound is deterministic.',
    type: 'object',
    properties: {
      wave: {
        description: 'The voice algorithm (default sine). sine, square, saw, triangle: single cycles, looped, C-5 is middle C. ' +
          'noise, kick: one-shot percussion. pluck: a decaying pitched tone. The others are the sound library\'s voices; see tools/synth.js.',
        type: 'string', enum: d.waves,
      },
      preset: {
        description: `A sound library preset (${d.presets.length} of them; docs/sound-library.md lists each one's range and articulation). Not with \`wave\`.`,
        type: 'string', enum: d.presets.map((p) => p.name),
      },
      volume: int(0, 64, 'Default sample volume 0..64; a note\'s vNN replaces it.'),
      pulse: { description: 'square: pulse width, strictly between 0 and 1 (default 0.5).', type: 'number', exclusiveMinimum: 0, exclusiveMaximum: 1 },
    },
    allOf,
  };
}

// ---------------------------------------------------------------- IT instrument

function envelopeDef(kind, [min, max]) {
  const what = { volenv: 'Volume envelope', panenv: 'Pan envelope', pitchenv: 'Pitch envelope (values in half semitones)' }[kind] ?? kind;
  const point = (tmin, tmax) => ({ type: 'array', minItems: 2, maxItems: 2, prefixItems: [int(tmin, tmax), int(min, max)] });
  const range = (text) => ({ description: text, type: 'array', minItems: 2, maxItems: 2, items: int(0, ENVELOPE_POINTS - 1) });
  return {
    description: `${what}: ${plural(2, 'point')} to ${ENVELOPE_POINTS}, [tick, value] with ticks rising from 0 to at most ${ENVELOPE_TICKS} and values ${min}..${max}.`,
    type: 'object',
    required: ['points'],
    properties: {
      points: {
        description: `2..${ENVELOPE_POINTS} [tick, value] points; the first at tick 0, the ticks rising, at most ${ENVELOPE_TICKS}; values ${min}..${max}.`,
        type: 'array', minItems: 2, maxItems: ENVELOPE_POINTS,
        prefixItems: [point(0, 0)], items: point(1, ENVELOPE_TICKS),
      },
      loop: range('[first, last] point indexes the envelope loops over, first <= last.'),
      sustain: range('[first, last] point indexes it sustains over while the note is held, first <= last.'),
      filter: kind === 'pitchenv'
        ? { description: 'true: the envelope drives the filter cutoff instead of the pitch.', type: 'boolean' }
        : false,
    },
    additionalProperties: false,
  };
}

function instrumentDef() {
  const properties = {};
  for (const kind of Object.keys(ENVELOPES)) properties[kind] = { $ref: `#/$defs/${kind}` };
  for (const [k, [values, text]] of Object.entries(INSTRUMENT_OPTIONS)) properties[k] = { description: text, type: 'string', enum: values };
  properties.fadeout = int(0, 256, 'Fade-out speed after a note-off, 0..256 (1/1024 of the level a tick).');
  return {
    description: 'IT instrument settings. A song with any is written in instrument mode, one instrument per sample, so pattern ' +
      '`instrument` numbers keep meaning sample numbers.',
    type: 'object', properties, additionalProperties: false,
  };
}

// ---------------------------------------------------------------- SID

function sidDefs() {
  const waves = Object.keys(WAVE_BITS).join('|'), filters = Object.keys(FILTER_BITS).join('|');
  const noteName = { type: 'string', pattern: `^${NOTE_NAME}$` };
  return {
    sidWaveform: {
      description: `A waveform: ${Object.keys(WAVE_BITS).join(', ')} joined by + ("saw+tri"), or the $D404 control byte as a number 0..254 (the gate bit is ignored).`,
      anyOf: [int(0, 254), { type: 'string', pattern: `^(?:${waves})(?:\\+(?:${waves}))*$` }],
    },
    sidStep: {
      description: 'A wavetable step: a waveform, or [waveform, note] where note is a semitone offset -64..63 or an absolute note name (C-5).',
      anyOf: [
        { $ref: '#/$defs/sidWaveform' },
        { type: 'array', minItems: 1, prefixItems: [{ $ref: '#/$defs/sidWaveform' }, { anyOf: [int(-64, 63), noteName] }] },
      ],
    },
    sidInstrument: {
      description: 'A SID instrument (sid/FORMAT.md). Plays only through tools/json2sid.js, in a song with the top-level `sid` object.',
      type: 'object',
      required: ['adsr', 'wave'],
      properties: {
        adsr: { description: '[attack, decay, sustain, release], each 0..15.', type: 'array', minItems: 4, maxItems: 4, items: int(0, 15) },
        wave: { description: 'The wavetable: a nonempty list of steps, one a frame.', type: 'array', minItems: 1, items: { $ref: '#/$defs/sidStep' } },
        loop: { description: 'The step the wavetable loops back to (an index into wave).', type: 'integer', minimum: 0 },
        transpose: int(-48, 48, 'Semitones added to every note, -48..48.'),
        pulse: {
          description: 'Pulse width: { width, speed, min, max }, or "carry" to keep the width the voice has.',
          anyOf: [{ const: 'carry' }, {
            type: 'object', required: ['width'],
            properties: {
              width: int(0, 4095, 'Start width 0..4095.'), speed: int(-127, 127, 'Sweep per frame, -127..127.'),
              min: int(0, 4095, 'Sweep lower bound.'), max: int(0, 4095, 'Sweep upper bound.'),
            },
          }],
        },
        filter: {
          description: 'Filter: { mode, cutoff, resonance, speed, min, max }, or "carry" to keep the filter as it is.',
          anyOf: [{ const: 'carry' }, {
            type: 'object', required: ['mode', 'cutoff'],
            properties: {
              mode: { description: `${Object.keys(FILTER_BITS).join(', ')} or a + combination.`, type: 'string', pattern: `^(?:${filters})(?:\\+(?:${filters}))*$` },
              cutoff: int(0, 2047, 'Cutoff 0..2047.'), resonance: int(0, 15, 'Resonance 0..15.'), speed: int(-128, 127, 'Cutoff sweep per frame, -128..127.'),
              min: int(0, 2047, 'Sweep lower bound.'), max: int(0, 2047, 'Sweep upper bound.'),
            },
          }],
        },
      },
    },
    sid: {
      description: 'Makes the song a C64 SID song (sid/FORMAT.md): at most 3 channels and 32 samples, every sample a `sid` instrument. Build it with tools/json2sid.js.',
      type: 'object',
      properties: {
        model: { description: 'The SID chip: "6581" or "8580".', type: 'string', enum: ['6581', '8580'] },
        speed: int(2, 255, 'Frames per row, 2..255.'),
        funktempo: { description: 'true: alternate the speed between rows (funk tempo).', type: 'boolean' },
        hardRestart: int(0, 3, 'Hard restart: frames before a note, 0..3.'),
        hardRestartAdsr: {
          description: 'The ADSR written during a hard restart: [attack/decay, sustain/release], each a byte, or "keep".',
          anyOf: [{ const: 'keep' }, { type: 'array', minItems: 2, maxItems: 2, items: int(0, 255) }],
        },
        volume: int(0, 15, 'Master volume 0..15.'),
        loop: { description: 'The order position the tune loops back to.', type: 'integer', minimum: 0, maximum: 65533 },
        author: { description: 'Author, for the PSID header.', type: 'string' },
        released: { description: 'Release line, for the PSID header.', type: 'string' },
        sections: {
          description: 'Named entry points: identifier names mapped to order positions.',
          type: 'object', propertyNames: { pattern: '^[A-Za-z_][A-Za-z0-9_]*$' },
          additionalProperties: { type: 'integer', minimum: 0, maximum: 65533 },
        },
        sfx: {
          description: 'Up to 64 sound effects a game can trigger.',
          type: 'array', maxItems: 64,
          items: {
            type: 'object', required: ['name', 'instrument', 'note', 'frames'],
            properties: {
              name: { type: 'string' }, instrument: int(0, 31, 'Sample index of the instrument.'),
              note: { ...noteName, description: 'The note it plays, C-5 style.' },
              frames: int(1, 255, 'Frames it gates, 1..255.'), tail: int(0, 255, 'Frames it keeps the voice after, 0..255.'),
            },
          },
        },
      },
    },
  };
}

// ---------------------------------------------------------------- song

function sampleDef() {
  const loopRange = (what) => ({
    description: `${what}: { start, end } in frames, end after start (start defaults to 0, end to the sample's end).`,
    type: 'object',
    properties: {
      start: { type: ['integer', 'null'], minimum: 0, maximum: 0xffffffff },
      end: int(1, 0xffffffff),
    },
  });
  // (`buffer`, an AudioBuffer, is a sample source only for code calling the browser compiler.)
  const sources = ['synth', 'file', 'channels', 'asset', 'sid'];
  return {
    description: 'A sample: exactly one of synth, file, channels (raw PCM), asset or sid.',
    type: 'object',
    properties: {
      name: { description: 'Sample name, written into the module.', type: 'string' },
      synth: { $ref: '#/$defs/synth' },
      file: str('A WAV file, relative to the repository root. Only use files that are in the repository.', { minLength: 1 }),
      channels: {
        description: 'Raw PCM: one (mono) or two (stereo) nonempty arrays of samples -1..1, equal in length. Needs samplerate.',
        type: 'array', minItems: 1, maxItems: 2, items: { type: 'array', minItems: 1, items: { type: 'number' } },
      },
      samplerate: { description: 'Raw PCM: the sample rate in Hz, above 0.' },
      asset: str('A hosted sample: an asset id the host resolves to audio it stores.', { minLength: 1 }),
      sid: { $ref: '#/$defs/sidInstrument' },
      volume: int(0, 64, 'Default volume 0..64 (a note\'s vNN replaces it).'),
      c5speed: int(1, 9999999, 'The playback rate in Hz at which C-5 plays the sample\'s own pitch.'),
      detune: { description: 'Detune in cents.', type: 'number' },
      loop: {
        description: 'Loop points. Looped samples sound until stopped: end notes with ^^. "cycle" (file and asset samples) loops the whole file as a single cycle, tuned automatically.',
        anyOf: [{ const: 'cycle' }, loopRange('Loop points')],
      },
      susloop: loopRange('Sustain loop points, looped while the note is held'),
      instrument: { $ref: '#/$defs/instrument' },
    },
    oneOf: sources.map((k) => ({ required: [k] })),
    allOf: [
      { not: { required: ['buffer'] } },
      { if: { required: ['channels'] }, then: { required: ['samplerate'], properties: { samplerate: { type: 'number', exclusiveMinimum: 0 } } } },
      {
        if: { required: ['loop'], properties: { loop: { const: 'cycle' } } },
        then: { anyOf: [{ required: ['file'], properties: { file: { type: 'string' } } }, { required: ['asset'], properties: { asset: { type: 'string' } } }] },
      },
      { if: { required: ['sid'] }, then: { not: { required: ['instrument'] } } },
    ],
  };
}

function songSchemaFrom(d) {
  const event = {
    description: 'An event: any of note, instrument, vol and fx.',
    type: 'object',
    properties: {
      note: str('A note (C-5, F#4; C-5 is middle C for the synth waves), "==" note off or "^^" note cut. In sample mode == does not stop an ordinary loop: use ^^.',
        { pattern: `^(?:${NOTE_NAME}|==|\\^\\^)$` }),
      instrument: int(0, 254, 'Index into samples.'),
      vol: str('The volume column: v00..v64 volume, p00..p64 pan, a0..h9 slides (decimal).', { pattern: '^(?:[vp](?:[0-5]?[0-9]|6[0-4])|[a-h]0?[0-9])$' }),
      fx: str('An Impulse Tracker effect: a letter and two hex digits (J37 arpeggio, D04 volume slide, Bxx jump to order, Cxx break to row, Axx speed, Txx tempo, SBx pattern loop). Effect memory and timing follow Impulse Tracker.',
        { pattern: '^[A-Z][0-9A-Fa-f]{2}$' }),
    },
  };
  const channelList = (max, what) => ({
    description: `${what} for channels 0..63, from channel 0 up; null or a missing entry keeps the default.`,
    type: 'array', minItems: 1, maxItems: 64, items: { type: ['integer', 'null'], minimum: 0, maximum: max },
  });
  const rowKey = belowPattern(1024);
  const defs = {
    sample: sampleDef(),
    synth: synthDef(d),
    synthLegacy: legacyDef(d.legacy),
    ...Object.fromEntries(Object.entries(d.voices).map(([w, v]) => [`synth_${w}`, voiceDef(w, v, d.voices)])),
    instrument: instrumentDef(),
    ...Object.fromEntries(Object.entries(ENVELOPES).map(([k, r]) => [k, envelopeDef(k, r)])),
    pattern: {
      description: 'A pattern: rows and a list of channels, each mapping a row number to an event.',
      type: 'object',
      required: ['rows', 'channels'],
      properties: {
        rows: int(1, 1024, 'Rows, 1..1024.'),
        name: { description: 'Pattern name.', type: 'string' },
        channels: { description: '1..64 channels.', type: 'array', minItems: 1, maxItems: 64, items: { $ref: '#/$defs/channel' } },
      },
    },
    channel: {
      description: 'A channel: row number ("0", "16") to event, each row below the pattern\'s rows; or a list of events, one a row.',
      anyOf: [
        { type: 'object', patternProperties: { [rowKey]: { $ref: '#/$defs/event' } }, additionalProperties: false },
        { type: 'array', items: { $ref: '#/$defs/event' } },
      ],
    },
    event,
    adaptive: {
      description: 'The adaptive manifest: json2it writes it next to the module as <name>.cozy.json for game runtimes. Any key other ' +
        'than layers, sections and loop is the game\'s own JSON value, copied into the manifest.',
      type: 'object',
      required: ['sections'],
      properties: {
        layers: { description: `Up to ${LIMITS.maxLayers} layers; absent means none.`, type: 'array', maxItems: LIMITS.maxLayers, items: { $ref: '#/$defs/layer' } },
        sections: {
          description: `Up to ${LIMITS.maxSections} sections, name: [first, last] positions in order. {} (layers only) makes one whole-song section, "song", in the manifest.`,
          type: 'object', maxProperties: LIMITS.maxSections,
          propertyNames: { $ref: '#/$defs/sectionName' },
          additionalProperties: { $ref: '#/$defs/sectionRange' },
        },
        loop: { $ref: '#/$defs/sectionName', description: 'The section a runtime starts in; it must be one of the sections.' },
      },
      propertyNames: { not: { enum: BANNED_KEYS } },
      additionalProperties: { $ref: '#/$defs/jsonValue' },
    },
    ...adaptiveDefs({ manifest: false }),
    ...sidDefs(),
  };
  return {
    $schema: DRAFT,
    $id: SONG_SCHEMA_ID,
    title: 'cozy-tracker song',
    description: 'A cozy-tracker song: JSON that tools/json2it.js compiles to an Impulse Tracker module (and json2mod, json2sid and ' +
      'json2midi to MOD, SID and MIDI). The validator (tools/validate-song.js, run by every tool) also checks what a schema ' +
      'cannot express; docs/schema.md lists it.',
    $comment: `Generated by tools/schema.js from the code; do not edit. ${SUBSET} Never stricter than tools/validate-song.js.`,
    type: 'object',
    required: ['samples', 'patterns', 'order'],
    properties: {
      $schema: { description: 'The URL of this schema, for editors. The tools ignore it.' },
      title: { description: 'The song title, written into the module (up to 25 characters there).', type: 'string' },
      message: { description: 'Free text stored as the module\'s song message, at most 8000 characters (IT limit).', type: 'string', maxLength: 8000 },
      bpm: int(32, 255, 'Tempo, 32..255 (default 120). A row lasts ticks × 2.5 / bpm seconds.'),
      ticks: int(1, 255, 'Speed: ticks per row, 1..255 (default 6).'),
      mixvol: int(0, 128, 'Mix volume 0..128 (default 48).'),
      channelnames: {
        description: 'Channel names for channels 0..63: an object { "0": "kick" } or a list; null leaves a channel unnamed.',
        anyOf: [
          { type: 'object', minProperties: 1, patternProperties: { [belowPattern(64)]: { type: ['string', 'null'] } }, additionalProperties: false },
          { type: 'array', minItems: 1, maxItems: 64, items: { type: ['string', 'null'] } },
        ],
      },
      channelpan: channelList(64, 'Initial pan, 0 left, 32 centre (default), 64 right,'),
      channelvol: channelList(64, 'Initial channel volume 0..64 (default 64),'),
      samples: { description: '1..255 samples; events name them by index.', type: 'array', minItems: 1, maxItems: 255, items: { $ref: '#/$defs/sample' } },
      patterns: { description: '1..254 patterns.', type: 'array', minItems: 1, maxItems: 254, items: { $ref: '#/$defs/pattern' } },
      order: { description: 'Pattern indexes in playing order, 1..65534 entries.', type: 'array', minItems: 1, maxItems: 65534, items: int(0, 253) },
      adaptive: { $ref: '#/$defs/adaptive' },
      sid: { $ref: '#/$defs/sid' },
    },
    // SID instruments and the `sid` object come together: every tool validates with
    // { sid: song.sid !== undefined }, and json2sid refuses a song without the object.
    allOf: [{
      if: { required: ['sid'] },
      then: {
        properties: {
          samples: { maxItems: 32, items: { required: ['sid'] } },
          patterns: { items: { properties: { channels: { maxItems: 3 } } } },
        },
      },
      else: { properties: { samples: { items: { not: { required: ['sid'] } } } } },
    }],
    $defs: defs,
  };
}

function manifestSchemaFrom() {
  return {
    $schema: DRAFT,
    $id: MANIFEST_SCHEMA_ID,
    title: 'cozy-tracker adaptive manifest',
    description: 'The <name>.cozy.json manifest json2it writes next to an adaptive module (manifestOf in tools/hosted/adaptive.js), ' +
      'read by CozyAdaptive (player/cozy-adaptive.js) and the Godot runtime. Keys come in a fixed order: layers, sections, loop, ' +
      'then the game\'s own keys alphabetically.',
    $comment: `Generated by tools/schema.js from the code; do not edit. ${SUBSET}`,
    type: 'object',
    required: ['layers', 'sections'],
    properties: {
      layers: { description: `0..${LIMITS.maxLayers} layers.`, type: 'array', maxItems: LIMITS.maxLayers, items: { $ref: '#/$defs/layer' } },
      sections: {
        description: `1..${LIMITS.maxSections} sections in musical order (by first, then last position, then name). A song with no ` +
          'sections gets one, "song", spanning the whole order list.',
        type: 'object', minProperties: 1, maxProperties: LIMITS.maxSections,
        propertyNames: { $ref: '#/$defs/sectionName' },
        additionalProperties: { $ref: '#/$defs/sectionRange' },
      },
      loop: { $ref: '#/$defs/sectionName', description: 'The section a runtime starts in; without it, the first section. "song" for a song with no sections.' },
    },
    propertyNames: { not: { enum: BANNED_KEYS } },
    additionalProperties: { $ref: '#/$defs/jsonValue' },
    $defs: adaptiveDefs({ manifest: true }),
  };
}

/** The song schema, built from what the code says now. */
export const songSchema = () => songSchemaFrom(deriveSynth());
/** The manifest schema. */
export const manifestSchema = () => manifestSchemaFrom();
/** The files' text, as written. */
export const schemaTexts = () => ({
  [SCHEMA_FILES.song]: JSON.stringify(songSchema(), null, 2) + '\n',
  [SCHEMA_FILES.manifest]: JSON.stringify(manifestSchema(), null, 2) + '\n',
});

/** The schema files that differ from what the code says, under `root`. */
export function staleSchemas(root = ROOT) {
  return Object.entries(schemaTexts()).filter(([file, text]) => {
    try { return fs.readFileSync(path.join(root, file), 'utf8') !== text; } catch { return true; }
  }).map(([file]) => file);
}

if (isMain(import.meta.url)) {
  const USAGE = 'Usage: node tools/schema.js [--check]';
  const { values, positionals } = parseCli(USAGE, { check: { type: 'boolean' } });
  if (positionals.length) usageError(USAGE, `unexpected argument ${positionals[0]}`);
  if (values.check) {
    const stale = staleSchemas();
    if (stale.length) {
      console.error(`out of date: ${stale.join(', ')}. Run node tools/schema.js and commit the result.`);
      process.exitCode = 1;
    } else console.log(`${Object.values(SCHEMA_FILES).join(' and ')} match the code`);
  } else {
    for (const [file, text] of Object.entries(schemaTexts())) {
      fs.mkdirSync(path.dirname(path.join(ROOT, file)), { recursive: true });
      fs.writeFileSync(path.join(ROOT, file), text);
      console.log(`${file} (${text.length} bytes)`);
    }
  }
}
