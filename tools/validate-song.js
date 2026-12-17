// Validate authoring mistakes that the binary writer would otherwise coerce or drop.
import { describeSynth } from './synth.js';
import { validateSidInstrument, validateSidSong } from './validate-sid.js';
import { validateAdaptive } from './hosted/adaptive.js';

const object = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const integer = (v, min, max) => Number.isInteger(v) && v >= min && v <= max;
export const isNote = (v) => typeof v === 'string' && /^(?:[A-G]-|[ACDFG]#)[0-9]$/.test(v);

// IT instrument settings on a sample (vendor/itwriter): envelopes of 2..25 points [tick, value]
// with ticks rising from 0 to at most 9999, volume values 0..64, pan and pitch values -32..32.
// Null-prototype tables: a key such as constructor or __proto__ must not find an inherited value.
export const ENVELOPES = Object.assign(Object.create(null), { volenv: [0, 64], panenv: [-32, 32], pitchenv: [-32, 32] });
export const ENVELOPE_POINTS = 25;
export const ENVELOPE_TICKS = 9999;
const INSTRUMENT_KEYS = Object.assign(Object.create(null), { nna: ['cut', 'continue', 'off', 'fade'], dct: ['off', 'note', 'sample', 'instrument'], dca: ['cut', 'off', 'fade'] });
// At most this many diagnostics per instrument and per song: a hostile song with thousands of bad
// keys gets a short report, and no list is spread into a call's arguments.
const MAX_INSTRUMENT_ERRORS = 20;
const MAX_ERRORS = 200;
const append = (to, list) => { for (const e of list) to.push(e); };

function validateEnvelope(env, kind, at) {
  const errors = [];
  const [min, max] = ENVELOPES[kind];
  if (!object(env)) return [`${at}: expected an object with points`];
  for (const k of Object.keys(env)) {
    if (!['points', 'loop', 'sustain', 'filter'].includes(k)) errors.push(`${at}: unknown key ${k}`);
    if (errors.length >= MAX_INSTRUMENT_ERRORS) return errors;
  }
  const p = Object.hasOwn(env, 'points') ? env.points : undefined;
  if (!Array.isArray(p) || p.length < 2 || p.length > ENVELOPE_POINTS) errors.push(`${at}.points: expected 2..${ENVELOPE_POINTS} points`);
  else {
    let last = null; // the previous valid point's tick; an invalid point is reported once, not dereferenced
    p.forEach((pt, i) => {
      if (!(Array.isArray(pt) && pt.length === 2 && integer(pt[0], i === 0 ? 0 : 1, i === 0 ? 0 : ENVELOPE_TICKS) && integer(pt[1], min, max)))
        errors.push(`${at}.points[${i}]: expected [tick, value] with ${i === 0 ? 'tick 0' : `tick 1..${ENVELOPE_TICKS}`} and value ${min}..${max}`);
      else {
        if (last !== null && !(pt[0] > last)) errors.push(`${at}.points[${i}]: ticks must rise`);
        last = pt[0];
      }
    });
  }
  const n = Array.isArray(p) ? p.length : 0;
  for (const k of ['loop', 'sustain']) if (env[k] !== undefined)
    if (!(Array.isArray(env[k]) && env[k].length === 2 && integer(env[k][0], 0, n - 1) && integer(env[k][1], env[k][0], n - 1)))
      errors.push(`${at}.${k}: expected [first, last] point indexes, first <= last < ${n}`);
  if (env.filter !== undefined && !(kind === 'pitchenv' && typeof env.filter === 'boolean')) errors.push(`${at}.filter: only a pitch envelope takes filter (true or false)`);
  return errors;
}

/** Errors for a sample's IT `instrument` settings (`at` names the sample). */
export function validateInstrument(ins, at) {
  if (!object(ins)) return [`${at}.instrument: expected an object`];
  const errors = [];
  for (const [k, v] of Object.entries(ins)) {
    const where = `${at}.instrument.${k}`;
    if (Object.hasOwn(ENVELOPES, k)) append(errors, validateEnvelope(v, k, where));
    else if (Object.hasOwn(INSTRUMENT_KEYS, k)) { if (!INSTRUMENT_KEYS[k].includes(v)) errors.push(`${where}: expected ${INSTRUMENT_KEYS[k].join(', ')}`); }
    else if (k === 'fadeout') { if (!integer(v, 0, 256)) errors.push(`${where}: expected integer 0..256`); }
    else errors.push(`${where}: unknown key (volenv, panenv, pitchenv, nna, dct, dca, fadeout)`);
    if (errors.length >= MAX_INSTRUMENT_ERRORS) return [...errors.slice(0, MAX_INSTRUMENT_ERRORS), `${at}.instrument: more errors not listed`];
  }
  return errors;
}

// opts.sid: accept SID instruments (tools/json2sid.js); the IT and MOD writers cannot play them.
export function validateSong(song, opts = {}) {
  const errors = [];
  let extraErrors = 0;
  const pushError = (msg) => { if (errors.length < MAX_ERRORS) errors.push(msg); else extraErrors++; };
  const pushAll = (list) => { for (const e of list) pushError(e); };
  const check = (ok, where, message) => { if (!ok) pushError(`${where}: ${message}`); };
  if (!object(song)) return ['song must be an object'];
  for (const [key, min, max] of [['bpm', 32, 255], ['ticks', 1, 255], ['mixvol', 0, 128]]) {
    if (song[key] !== undefined) check(integer(song[key], min, max), key, `expected integer ${min}..${max}`);
  }
  for (const key of ['title', 'message']) {
    if (song[key] !== undefined) check(typeof song[key] === 'string', key, 'expected a string');
  }
  if (typeof song.message === 'string') check(song.message.length <= 8000, 'message', 'expected at most 8000 characters (IT limit)');
  if (song.channelnames !== undefined) {
    const names = song.channelnames;
    check((Array.isArray(names) || object(names)) && Object.keys(names).length > 0 &&
      Object.entries(names).every(([k, v]) => /^(0|[1-9][0-9]?)$/.test(k) && Number(k) < 64 && (v == null || typeof v === 'string')),
      'channelnames', 'expected strings for channels 0..63');
  }
  // Initial pan (0 left, 32 centre, 64 right) and volume (0..64) per channel; null keeps the default.
  for (const [key, max] of [['channelpan', 64], ['channelvol', 64]]) if (song[key] !== undefined)
    check(Array.isArray(song[key]) && song[key].length > 0 && song[key].length <= 64 &&
      Array.from({ length: song[key].length }, (_, i) => song[key][i]).every((v) => v === null || integer(v, 0, max)),
      key, `expected an array of up to 64 integers 0..${max} or null`);
  if (!Array.isArray(song.samples) || !Array.isArray(song.patterns) || !Array.isArray(song.order)) {
    return [...errors, 'samples, patterns and order must be arrays'];
  }
  check(song.samples.length > 0 && song.samples.length <= 255, 'samples', 'expected 1..255 samples');
  check(song.patterns.length > 0 && song.patterns.length <= 254, 'patterns', 'expected 1..254 patterns');
  check(song.order.length > 0 && song.order.length <= 65534, 'order', 'expected 1..65534 entries');
  // Counts first: a song with too many samples, patterns or order entries is not looked into.
  if (song.samples.length > 255 || song.patterns.length > 254 || song.order.length > 65534) return errors;
  song.order.forEach((p, i) => { if (extraErrors === 0) check(integer(p, 0, song.patterns.length - 1), `order[${i}]`, 'invalid pattern index'); });
  song.samples.forEach((s, i) => {
    if (extraErrors > 0) return;
    const at = `samples[${i}]`;
    if (!object(s)) { pushError(`${at}: expected sample object`); return; }
    check([s.synth, s.file, s.channels, s.buffer, s.asset, s.sid].filter(v => v !== undefined).length === 1,
      at, 'choose exactly one of synth, file, channels, buffer, asset or sid');
    if (s.sid !== undefined) {
      if (opts.sid) pushAll(validateSidInstrument(s.sid, at));
      else pushError(`${at}: sid instruments play only through tools/json2sid.js`);
    }
    if (s.file !== undefined) check(typeof s.file === 'string' && s.file.length > 0, at, 'file must be a path');
    // An AudioBuffer handed to the browser compiler from code (player/compile.js): song JSON
    // cannot carry one, so a buffer read from a file is refused here, not by the IT writer.
    if (s.buffer !== undefined) check(object(s.buffer) && typeof s.buffer.getChannelData === 'function', at,
      'buffer must be an AudioBuffer passed from code (an object with getChannelData); song JSON cannot carry one');
    // A hosted sample: an id the host resolves to audio it stores (tools/hosted/assets.js).
    if (s.asset !== undefined) check(typeof s.asset === 'string' && s.asset.length > 0, at, 'asset must be an asset id');
    if (s.name !== undefined) check(typeof s.name === 'string', at, 'name must be a string');
    if (s.synth !== undefined) {
      check(object(s.synth), at, 'synth must be an object');
      if (object(s.synth)) {
        try { describeSynth(s.synth); } catch (e) { pushError(`${at}: ${e.message}`); }
        // Legacy waves are checked here with the same limits tools/synth.js enforces, so lint and
        // the compiler agree; presets and library voices are checked by describeSynth above.
        const legacy = s.synth.preset === undefined && ['sine', 'square', 'triangle', 'saw', 'noise', 'kick', 'pluck'].includes(s.synth.wave ?? 'sine');
        const num = (v) => typeof v === 'number' && Number.isFinite(v);
        if (legacy) {
          for (const k of ['seconds', 'freqStart', 'freqEnd']) if (s.synth[k] !== undefined)
            check(num(s.synth[k]) && s.synth[k] > 0, at, `synth.${k} must be positive`);
          for (const k of ['decay', 'sweep']) if (s.synth[k] !== undefined)
            check(num(s.synth[k]) && s.synth[k] >= 0, at, `synth.${k} must be 0 or more`);
          if (s.synth.samplerate !== undefined) check(integer(s.synth.samplerate, 1, 1000000), at, 'synth.samplerate must be a positive integer');
          if (s.synth.cycle !== undefined) check(integer(s.synth.cycle, 4, 1 << 20), at, 'synth.cycle must be an integer of at least 4 samples');
          if (s.synth.seed !== undefined) check(integer(s.synth.seed, 0, 0xffffffff), at, 'synth.seed must be an unsigned 32-bit integer');
        }
        if (s.synth.volume !== undefined) check(integer(s.synth.volume, 0, 64), at, 'synth.volume must be 0..64');
        if (s.synth.pulse !== undefined) check(num(s.synth.pulse) && s.synth.pulse > 0 && s.synth.pulse < 1, at, 'pulse must be between 0 and 1');
      }
    }
    if (s.instrument !== undefined) {
      if (s.sid !== undefined) pushError(`${at}: instrument settings are for IT samples, not sid instruments`);
      else pushAll(validateInstrument(s.instrument, at));
    }
    if (s.volume !== undefined) check(integer(s.volume, 0, 64), at, 'volume must be 0..64');
    if (s.c5speed !== undefined) check(integer(s.c5speed, 1, 9999999), at, 'c5speed must be 1..9999999');
    if (s.detune !== undefined) check(Number.isFinite(s.detune), at, 'detune must be finite');
    for (const k of ['loop', 'susloop']) if (s[k] !== undefined) {
      const l = s[k];
      check(k === 'loop' && l === 'cycle' && (typeof s.file === 'string' || typeof s.asset === 'string') ||
        object(l) && integer(l.start ?? 0, 0, 0xffffffff) &&
        (l.end === undefined || integer(l.end, (l.start ?? 0) + 1, 0xffffffff)), at, `invalid ${k}`);
    }
    if (s.channels !== undefined) {
      const valid = Array.isArray(s.channels) && [1, 2].includes(s.channels.length) &&
        s.channels.every(c => (Array.isArray(c) || ArrayBuffer.isView(c)) && c.length > 0 &&
          c.length === s.channels[0].length && Array.from(c).every(Number.isFinite));
      check(valid, at, 'channels must contain equal, nonempty mono/stereo finite PCM arrays');
      check(Number.isFinite(s.samplerate) && s.samplerate > 0, at, 'samplerate must be positive');
      // A start or end that is an object was reported above as an invalid loop; never convert it.
      if (valid) for (const k of ['loop', 'susloop']) if (object(s[k]) && typeof (s[k].start ?? 0) !== 'object' && typeof (s[k].end ?? 0) !== 'object')
        check((s[k].end ?? s.channels[0].length) <= s.channels[0].length &&
          (s[k].start ?? 0) < (s[k].end ?? s.channels[0].length), at, `${k} exceeds sample length`);
    }
  });
  song.patterns.forEach((p, i) => {
    if (extraErrors > 0) return;
    const at = `patterns[${i}]`;
    if (!object(p) || !Array.isArray(p.channels)) { pushError(`${at}: expected channels array`); return; }
    check(integer(p.rows, 1, 1024), at, 'rows must be 1..1024');
    if (p.name !== undefined) check(typeof p.name === 'string', at, 'name must be a string');
    check(p.channels.length > 0 && p.channels.length <= 64, at, 'expected 1..64 channels');
    if (p.channels.length > 64) return;
    // Rows that are not a number (an object whose valueOf is not callable) are reported above
    // and never converted.
    const rows = typeof p.rows === 'number' ? p.rows : NaN;
    let packedBytes = typeof p.rows === 'number' ? p.rows : 0;
    p.channels.forEach((ch, c) => {
      if (extraErrors > 0) return;
      if (!object(ch) && !Array.isArray(ch)) { pushError(`${at} ch${c}: expected row map`); return; }
      for (const [r, ev] of Object.entries(ch)) {
        if (extraErrors > 0) break;
        const where = `${at} ch${c} row ${r}`;
        check(/^(0|[1-9][0-9]*)$/.test(r) && integer(Number(r), 0, rows - 1), where, 'row outside pattern');
        if (!object(ev)) { pushError(`${where}: expected event object`); continue; }
        packedBytes += 2 + Number(Boolean(ev.note)) + Number(ev.instrument != null) + Number(Boolean(ev.vol)) + 2 * Number(Boolean(ev.fx));
        if (ev.note !== undefined) check(isNote(ev.note) || ['==', '^^'].includes(ev.note), where, 'invalid note (use C-5 or C#5, == or ^^)');
        if (ev.instrument !== undefined) check(integer(ev.instrument, 0, song.samples.length - 1), where, 'invalid sample index');
        if (ev.vol !== undefined) check(typeof ev.vol === 'string' && /^(?:[vp](?:[0-5]?[0-9]|6[0-4])|[a-h]0?[0-9])$/.test(ev.vol), where, 'invalid volume column (decimal)');
        if (ev.fx !== undefined) check(typeof ev.fx === 'string' && /^[A-Z][0-9A-Fa-f]{2}$/.test(ev.fx), where, 'invalid effect (letter + two hex digits)');
      }
    });
    check(packedBytes <= 65535, at, 'packed pattern exceeds the 65535-byte IT limit; split the pattern');
  });
  pushAll(validateAdaptive(song));
  if (song.sid !== undefined) {
    if (opts.sid) pushAll(validateSidSong(song));
    else pushError('sid: SID songs build with tools/json2sid.js');
  }
  return extraErrors > 0 ? [...errors, `${extraErrors} more errors not listed`] : errors;
}

export function assertSong(song, opts) {
  const errors = validateSong(song, opts);
  if (errors.length) throw new Error(`Invalid song:\n${errors.join('\n')}`);
}
