/**
 * HBO1's events as the exporter writes them (docs/x68k-export.md): the stream codes, a key on with its gate, the
 * song's level, and IT's per-tick effects played into $81 pitch and $80 note events. No Node APIs.
 */
import { PITCH_MAX, attenuation } from './opm.js';

export const C = { NOTE: 0x80, PITCH: 0x81, KEYOFF: 0x82, VOL: 0x83, PATCH: 0x84, PAN: 0x85, TEMPO: 0x86, PCM: 0x87,
  PCMOFF: 0x88, LFO: 0x89, LOOP: 0xfe, END: 0xff };
const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
// Qxy's volume change x on each retrigger (IT)
const QVOL = [(v) => v, (v) => v - 1, (v) => v - 2, (v) => v - 4, (v) => v - 8, (v) => v - 16, (v) => v * 2 / 3, (v) => v / 2,
  (v) => v, (v) => v + 1, (v) => v + 2, (v) => v + 4, (v) => v + 8, (v) => v + 16, (v) => v * 3 / 2, (v) => v * 2];
// IT effect memory: a zero parameter recalls the last (E and F share one)
const recall = (st, key, P) => (P ? (st.mem[key] = P) : st.mem[key] ?? 0);
// Qxy's counter runs through consecutive Q rows; a note restarts it. Calls hit(k) on each retrigger's tick.
export function retrigs(st, P, speed, noted, hit) {
  const a = recall(st, 'Q', P), y = a & 15;
  if (!y) return a;
  for (let k = 0; k < speed; k++) {
    if (k || !noted) st.qc++;
    if (st.qc >= y) { st.qc = 0; hit(k); }
  }
  return a;
}

/**
 * A key on at OPM pitch p and tick t. With a gate, the key off `gate` ticks on; with a sweep [semitones, ticks], the
 * note starts that far above p and falls to it, steeply first, one $81 a tick (a kick's pitch drop). Both are
 * dropped where another key on comes first.
 */
export function keyOn(st, out, t, p) {
  for (const e of st.pending ?? []) if (e[0] >= t) out.splice(out.indexOf(e), 1);
  st.pending = [];
  const [semis = 0, ticks = 0] = st.sweep ?? [];
  st.swept = ticks ? { t, semis, ticks } : null;
  const at = (T) => clamp(p + sweepOff(st, T), 0, PITCH_MAX);
  out.push([t, C.NOTE, at(t) >> 8, at(t) & 255]);
  for (let k = 1; k <= ticks; k++) st.pending.push([t + k, C.PITCH, at(t + k) >> 8, at(t + k) & 255]);
  if (st.gate) st.pending.push([t + st.gate, C.KEYOFF]);
  out.push(...st.pending);
  st.out = at(t);
}

/** A sweep's offset at tick T, in OPM pitch units: falling from its semitones at the key on to 0. */
function sweepOff(st, T) {
  const s = st.swept;
  if (!s || T < s.t || T > s.t + s.ticks) return 0;
  return Math.round(64 * s.semis * (1 - (T - s.t) / s.ticks) ** 2);
}

/** The pitch the chip has before tick T: st.out, or the last of a sweep's $81 written before T. */
function sweptTo(st, T) {
  let v = st.out;
  for (const e of st.pending ?? []) if (e[1] === C.PITCH && e[0] < T) v = e[2] << 8 | e[3];
  return v;
}

/** Attenuation of an IT volume on this channel: the song's level and the sample's added. */
export const level = (st, v) => (v <= 0 ? 127 : clamp(attenuation(v) + st.att + (st.satt ?? 0), 0, 127));

/**
 * One FM channel's pitch effects for a row, as the player's own events: $81 pitch on each tick it changes, $80 for
 * a retrigger. This is IT's behaviour as libopenmpt plays it (docs/x68k-export.md "Effects"); OPM pitch units are
 * 1/64 semitone. J: tick % 3 of the row plays the note, +x, +y. H: the position advances 4 x speed (of 256)
 * every tick, tick 0 included, before it is applied; depth y swings y/16 semitone. E/F/G: 1/16 semitone per unit
 * on ticks 1 and on; EFx/FFx x/16 and EEx/FEx x/64 semitone once, on tick 0.
 */
export function fmEffects(st, L, P, speed, tick, out, noted) {
  if (st.pitch == null) return;
  st.out = sweptTo(st, tick);
  if (!'JHEFGQ'.includes(L) && st.out === st.pitch) return;    // nothing moves: one check that the pitch is home
  const slide = L === 'E' || L === 'F' ? recall(st, 'EF', P) : 0, dir = L === 'F' ? 1 : -1;
  const arp = L === 'J' ? recall(st, 'J', P) : 0, glide = L === 'G' ? recall(st, 'G', P) : 0;
  if (L === 'H') {
    if (P >> 4) st.mem.Hx = P >> 4;
    if (P & 15) st.mem.Hy = P & 15;
  }
  if (slide >= 0xe0) st.pitch = clamp(st.pitch + dir * (slide & 15) * (slide >= 0xf0 ? 4 : 1), 0, PITCH_MAX);
  const retrig = new Set();
  const q = L === 'Q' ? retrigs(st, P, speed, noted, (k) => retrig.add(k)) : 0;
  for (let k = 0; k < speed; k++) {
    if (k && slide && slide < 0xe0) st.pitch = clamp(st.pitch + dir * 4 * slide, 0, PITCH_MAX);
    if (k && glide && st.target != null)
      st.pitch = st.pitch < st.target ? Math.min(st.target, st.pitch + 4 * glide) : Math.max(st.target, st.pitch - 4 * glide);
    let off = 0;
    if (arp) off = 64 * [0, arp >> 4, arp & 15][k % 3];
    if (L === 'H') {
      st.vib = (st.vib + 4 * (st.mem.Hx ?? 0)) & 255;
      off = Math.round(4 * (st.mem.Hy ?? 0) * Math.sin(2 * Math.PI * st.vib / 256));
    }
    const T = tick + k, base = clamp(st.pitch + off, 0, PITCH_MAX);
    if (retrig.has(k)) {
      st.volume = clamp(Math.round(QVOL[q >> 4](st.volume)), 0, 64);
      const att = level(st, st.volume);
      if (att !== st.vol) { out.push([T, C.VOL, att]); st.vol = att; }
      keyOn(st, out, T, base);                    // sets st.out
      continue;
    }
    // a sweep's own $81 on this tick gives way to one pitch with the effect and the sweep together
    for (const e of st.pending.filter((e) => e[0] === T && e[1] === C.PITCH)) {
      out.splice(out.indexOf(e), 1);
      st.pending.splice(st.pending.indexOf(e), 1);
    }
    const p = clamp(base + sweepOff(st, T), 0, PITCH_MAX);
    if (p !== st.out) out.push([T, C.PITCH, p >> 8, p & 255]);
    st.out = p;
  }
}
