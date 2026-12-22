/**
 * The Yamaha YM2151 (OPM) as the Sharp X68000 clocks it, for the HBO1 exporter (docs/x68k-export.md): pitch,
 * timer B, patches and volume. No Node APIs: it runs in a browser too.
 *
 * The chip's master clock φM is 4 MHz on the X68000. The key code table of the YM2151 application manual gives
 * the notes for 3.579545 MHz, and every frequency the chip makes scales with its clock, so on the X68000 each key
 * code sounds 4 / 3.579545 = 1.117 times higher (192.3 cents): the exporter lowers every pitch by that much.
 */
import { PRESETS } from './opm-patches.js';

export const PHI_M = 4000000;
const YAMAHA_CLOCK = 3579545;
const A4_K = 4 * 12 + 8;                 // key code octave 4, note A: 440 Hz at 3.579545 MHz (codes run C# .. C)
export const KC_CODES = [0, 1, 2, 4, 5, 6, 8, 9, 10, 12, 13, 14];   // C# D D# E F F# G G# A A# B C
export const PITCH_MAX = 64 * 96 - 1;    // eight octaves of key codes
const NAMES = ['C-', 'C#', 'D-', 'D#', 'E-', 'F-', 'F#', 'G-', 'G#', 'A-', 'A#', 'B-'];

/** An IT note name ('A-5', 'C#4') -> Hz, cozy-tracker's convention: C-5 = middle C, A-5 = 440 Hz. */
export function noteHz(name) {
  const semi = NAMES.indexOf(String(name).slice(0, 2)), oct = Number(String(name)[2]);
  if (semi < 0 || !Number.isInteger(oct) || String(name).length !== 3) throw new Error(`not a note: ${name}`);
  return 440 * 2 ** ((oct * 12 + semi - (5 * 12 + 9)) / 12);
}

/** OPM pitch P = 64 k + kf (k: semitones from key code 0, kf: 1/64 semitone) that sounds `hz` at 4 MHz. */
export function opmPitch(hz) {
  const k = A4_K + 12 * Math.log2(hz / 440) - 12 * Math.log2(PHI_M / YAMAHA_CLOCK);
  return Math.round(64 * k);
}

/** The player's view: the KC ($28) and KF ($30) register values for an OPM pitch. */
export function kcKf(p) {
  const k = p >> 6;
  return { kc: (Math.floor(k / 12) << 4) | KC_CODES[k % 12], kf: (p & 63) << 2 };
}

/** What an OPM pitch sounds at 4 MHz (the inverse of opmPitch, for tests and reports). */
export function pitchHz(p) {
  return 440 * 2 ** ((p / 64 - A4_K) / 12) * (PHI_M / YAMAHA_CLOCK);
}

/** Timer B's NB ($12) for a tick rate in Hz, and the rate it really gives: the period is 1024 (256 - NB) / φM. */
export function timerB(rate) {
  const nb = 256 - Math.round(PHI_M / (1024 * rate));
  if (!(nb >= 0 && nb <= 255)) throw new Error(`tick rate ${rate.toFixed(2)} Hz is outside timer B's range (15.26 to 3906 Hz)`);
  return { nb, rate: PHI_M / (1024 * (256 - nb)) };
}

/** IT's tick rate for a tempo: bpm x 2 / 5 Hz. */
export const tickRate = (bpm) => bpm * 2 / 5;

/** Volume 0..64 (IT) -> attenuation in TL steps of 0.75 dB, 127 = silent. */
export function attenuation(v) {
  if (v <= 0) return 127;
  return Math.min(127, Math.round(-20 * Math.log10(Math.min(v, 64) / 64) / 0.75)) || 0;   // no -0
}

// The operators that reach the output for each algorithm (CON), as a mask: bit 0 M1, 1 M2, 2 C1, 3 C2.
const CARRIERS = [0b1000, 0b1000, 0b1000, 0b1000, 0b1100, 0b1110, 0b1110, 0b1111];
export const carriers = (con) => CARRIERS[con];

const RANGES = { ar: 31, d1r: 31, d2r: 31, rr: 15, d1l: 15, tl: 127, ks: 3, mul: 15, dt1: 7, dt2: 3, ame: 1 };
const object = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

/** A sample's x68k.opm (a patch object, or a preset's name) checked, with every field filled in. */
export function checkPatch(spec, where = 'patch') {
  if (typeof spec === 'string' && !Object.hasOwn(PRESETS, spec))
    throw new Error(`${where}: no OPM preset "${spec}" (${Object.keys(PRESETS).join(', ')})`);
  const p = typeof spec === 'string' ? PRESETS[spec] : spec;
  if (!object(p)) throw new Error(`${where}: opm must be a preset's name or a patch object { con, fl, ops }`);
  const field = (v, max, name) => {
    if (!Number.isInteger(v) || v < 0 || v > max) throw new Error(`${where}: ${name} must be an integer 0..${max}`);
    return v;
  };
  const con = field(p.con, 7, 'con'), fl = field(p.fl ?? 0, 7, 'fl');
  const pms = field(p.pms ?? 0, 7, 'pms'), ams = field(p.ams ?? 0, 3, 'ams');
  if (!Array.isArray(p.ops) || p.ops.length !== 4 || !p.ops.every(object)) throw new Error(`${where}: ops must be four operators (M1, M2, C1, C2)`);
  const ops = p.ops.map((o, i) => Object.fromEntries(Object.entries(RANGES).map(([k, max]) =>
    [k, field(o[k] ?? (k === 'mul' ? 1 : 0), max, `ops[${i}].${k}`)])));
  return { con, fl, pms, ams, ops };
}

/**
 * A sample's x68k.opm encoded as the format's 28-byte patch: FL/CON ($20 without its pan bits), PMS/AMS ($38),
 * the carrier mask, a zero, then six rows of four operators in register order (M1, M2, C1, C2): DT1/MUL ($40),
 * TL ($60), KS/AR ($80), AMS-EN/D1R ($A0), DT2/D2R ($C0), D1L/RR ($E0).
 */
export function encodePatch(spec, where = 'patch') {
  const { con, fl, pms, ams, ops } = checkPatch(spec, where);
  const rows = [
    (o) => o.dt1 << 4 | o.mul, (o) => o.tl, (o) => o.ks << 6 | o.ar,
    (o) => o.ame << 7 | o.d1r, (o) => o.dt2 << 6 | o.d2r, (o) => o.d1l << 4 | o.rr,
  ];
  return Uint8Array.from([fl << 3 | con, pms << 4 | ams, CARRIERS[con], 0, ...rows.flatMap((r) => ops.map(r))]);
}

// VOPM's text bank (.opm), which FM editors and trackers read and write. Its operator lines are named, so their
// order in the file (VOPM writes M1, C1, M2, C2) does not matter; the ops here are M1, M2, C1, C2 (register order)
// by the same names. A bank's lines are "CH: PAN FL CON AMS PMS SLOT NE" and
// "M1: AR D1R D2R RR D1L TL KS MUL DT1 DT2 AMS-EN"; PAN, SLOT, NE and the LFO line are not part of a patch here.
const OP_NAMES = ['M1', 'M2', 'C1', 'C2'];
const VOPM_FIELDS = ['ar', 'd1r', 'd2r', 'rr', 'd1l', 'tl', 'ks', 'mul', 'dt1', 'dt2', 'ame'];

/** Patches [{ name, patch }] as a VOPM .opm bank, numbered from 0. */
export function toVopm(list) {
  const pad = (v) => String(v).padStart(4);
  const lines = ['//MiOPMdrv sound bank Paramer Ver2002.04.22', '//LFO: LFRQ AMD PMD WF NFRQ', '//@:[Num] [Name]',
    '//CH: PAN FL CON AMS PMS SLOT NE', '//[OPname]: AR D1R D2R RR D1L TL KS MUL DT1 DT2 AMS-EN', ''];
  list.forEach(({ name, patch }, n) => {
    const p = checkPatch(patch, name);
    lines.push(`@:${n} ${name}`, `LFO:${[0, 0, 0, 0, 0].map(pad).join('')}`,
      `CH:${[64, p.fl, p.con, p.ams, p.pms, 120, 0].map(pad).join('')}`);
    for (const j of [0, 2, 1, 3])
      lines.push(`${OP_NAMES[j]}:${VOPM_FIELDS.map((k) => k === 'ame' ? p.ops[j].ame * 128 : p.ops[j][k]).map(pad).join('')}`);
    lines.push('');
  });
  return lines.join('\n');
}

/** A VOPM .opm bank -> [{ name, patch }] in its order; a patch missing a line is an error. */
export function fromVopm(text) {
  const out = [];
  let cur = null;
  const done = () => {
    if (!cur) return;
    if (cur.con === undefined || cur.ops.some((o) => !o)) throw new Error(`.opm: patch "${cur.name}" is incomplete`);
    const { name, ...patch } = cur;
    out.push({ name, patch: checkPatch(patch, name) });
    cur = null;
  };
  for (const raw of String(text).split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('//')) continue;
    const m = /^(@|LFO|CH|M1|M2|C1|C2):\s*(.*)$/.exec(line);
    if (!m) continue;
    if (m[1] === '@') {
      done();
      const [, num = '', name] = /^(\S*)\s*(.*)$/.exec(m[2]);
      cur = { name: name.trim() || `@${num}`, ops: [null, null, null, null] };
      continue;
    }
    if (!cur) throw new Error(`.opm: "${line}" before any @: line`);
    const v = m[2].split(/\s+/).map(Number);
    if (m[1] === 'CH') Object.assign(cur, { fl: v[1], con: v[2], ams: v[3], pms: v[4] });
    else if (m[1] !== 'LFO')
      cur.ops[OP_NAMES.indexOf(m[1])] = Object.fromEntries(VOPM_FIELDS.map((k, i) => [k, k === 'ame' ? +(v[i] > 0) : v[i]]));
  }
  done();
  return out;
}
