/**
 * mergeSongs — combine two cozy song JSONs (+ an authored bridge) into ONE
 * adaptive module, so a game's whole score can live in a single .it and
 * CozyAdaptive can transition between songs seamlessly:
 *
 *   music.transitionTo('nb:groove', { via: 'bridge' });
 *
 * How it works:
 * - B's channels are appended after A's (layers stay independent), B's
 *   instrument indices are remapped into the merged sample list (deduped).
 * - Three control channels are added; row 0 of EVERY pattern is stamped with
 *   tempo (Txx), speed (Axx) and loudness (Vxx global volume, compensating
 *   for differing authored mixvols) — so a jump to any section lands with the
 *   right clock within one row. The stamp is the state the source itself has
 *   there when played through its own order list (its tempo slides, speed
 *   changes and global-volume slides carried across patterns): see
 *   sourceEntryStates. A pattern the order list enters with different states
 *   is copied, one copy per state; an order entry reached with different
 *   states by different paths has no single right stamp, and merging refuses
 *   unless opts.onStateConflict says what to do ('first' or 'omit').
 * - The bridge is authored music (composed per pair — this is where the LLM
 *   earns its keep): a factory receiving channel/instrument mapping helpers,
 *   returning patterns in the merged space. It stamps its own tempo ramp.
 * - Section names get prefixed ("siege:explore", "nb:groove"); "bridge"
 *   spans the bridge patterns. Manifest layers are merged with B's channels
 *   offset.
 */

import { assertSong } from './validate-song.js';
import { LIMITS } from './hosted/adaptive.js';

const hex2 = (n) => Math.round(n).toString(16).toUpperCase().padStart(2, "0");

// --- Source state: the tempo, speed and global volume a song has at each order entry ---
//
// Modelled on libopenmpt playing this writer's IT files (rendered probes, 2026-10-30), per row:
// - Tick 0 runs each channel's effects left to right, so a later channel wins: Axx (A00 is
//   ignored) sets speed, Txx from T20 sets tempo, Vxx up to V80 sets global volume (higher is
//   ignored), WxF / WFx slide global volume once. T00 and W00 recall the channel's last
//   nonzero T / W parameter.
// - Every later tick runs the slides: T0x / T1x move tempo by x (clamped 32..255), W0x / Wx0
//   move global volume by x (clamped 0..128).
// - SEx plays the row x more times, each with its own tick 0 (the first SEx counts); S6x adds
//   x ticks to each pass. S00 recalls the channel's last nonzero S command, SEx, S6x or SBx.
// - Bxx / Cxx leave the pattern after the row (to order xx / to row xx of the next order).
//   SBx loops rows; a finished loop starts its next loop after the SBx row (IT), and an SBx on
//   the row its loop starts from does nothing. A looping SBx cancels a Bxx in an earlier
//   channel, a Bxx cancels a loop in an earlier channel; a Cxx waits until the loop is done.

const fxOf = (ev) => {
  const m = /^([A-Z])([0-9A-F]{2})$/i.exec(ev?.fx ?? '');
  return m ? [m[1].toUpperCase(), parseInt(m[2], 16)] : null;
};
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const tuple = (s) => ({ bpm: s.bpm, ticks: s.ticks, gv: s.gv });
const tupleKey = (s) => `${s.bpm}/${s.ticks}/${s.gv}`;
const tupleText = (s) => ['T' + s.bpm, 'A' + s.ticks, 'V' + s.gv].join(' ');

// Plays one pattern of `song` from order `ord`, row `row`, in state `st`. Returns the next
// position, the state there, the state after row 0's tick 0 when the pattern began at row 0
// (what an entry stamp, written to the last channels, must set), and that state each time an
// SBx loop plays row 0 again (where the stamp runs again), and whether a row 0 the stamp runs on
// repeats a slide under a row delay (where the stamp would restart the slide on every pass).
// followFlow false treats every Bxx / Cxx as the end of the pattern, falling through to the next
// order's row 0.
function playPattern(song, ord, row, st, followFlow = true) {
  const pat = song.patterns[song.order[ord]];
  const s = { ...st, memT: [...st.memT], memW: [...st.memW], memS: [...st.memS] };
  const loopStart = [], loopCount = [];
  let rowZero = null, rowsPlayed = 0, delayedSlide = false;
  const loopedZero = [];
  for (;;) {
    if (++rowsPlayed > 1 << 16) throw new Error(`pattern ${song.order[ord]} loops without end`);
    const cells = pat.channels.map((c) => fxOf(c[row]));
    let delay = null, fine = 0, jump = null, brk = null, loopTo = null;
    const slides = [];
    let fineW = false;
    const tick0 = () => {
      cells.forEach((fx, ch) => {
        if (!fx) return;
        let [cmd, p] = fx;
        if (cmd === 'A' && p) s.ticks = p;
        else if (cmd === 'T') {
          if (p) s.memT[ch] = p; else p = s.memT[ch] ?? 0;
          if (p >= 0x20) s.bpm = p; else if (p) slides.push(['T', p]);
        } else if (cmd === 'V' && p <= 0x80) s.gv = p;
        else if (cmd === 'W') {
          if (p) s.memW[ch] = p; else p = s.memW[ch] ?? 0;
          const hi = p >> 4, lo = p & 15;
          if (lo === 15 && hi) { s.gv = clamp(s.gv + hi, 0, 128); fineW = true; }
          else if (hi === 15 && lo) { s.gv = clamp(s.gv - lo, 0, 128); fineW = true; }
          else if (p) slides.push(['W', p]);
        }
      });
    };
    cells.forEach((fx, ch) => {
      if (!fx) return;
      let [cmd, p] = fx;
      if (cmd === 'S') { if (p) s.memS[ch] = p; else p = s.memS[ch] ?? 0; }
      const hi = p >> 4, lo = p & 15;
      if (cmd === 'B') { jump = p; loopTo = null; }
      else if (cmd === 'C') brk = p;
      else if (cmd === 'S' && hi === 0xe && delay === null) delay = lo;
      else if (cmd === 'S' && hi === 6) fine += lo;
      else if (cmd === 'S' && hi === 0xb) {
        if (!lo) loopStart[ch] = row;
        else if ((loopStart[ch] ?? 0) === row) { /* nothing to loop */ }
        else if (!loopCount[ch]) { loopCount[ch] = lo; loopTo = loopStart[ch] ?? 0; }
        else if (--loopCount[ch]) loopTo = loopStart[ch] ?? 0;
        else loopStart[ch] = row + 1;
      }
    });
    for (let pass = 0; pass <= (delay ?? 0); pass++) {
      slides.length = 0;
      fineW = false;
      tick0();
      if (pass === 0 && row === 0) (rowsPlayed === 1 ? (rowZero = { ...s }) : loopedZero.push({ ...s }));
      if (row === 0 && delay && (slides.length || fineW)) delayedSlide = true;
      for (let t = 1; t < s.ticks + fine; t++) for (const [cmd, p] of slides) {
        if (cmd === 'T') s.bpm = clamp(s.bpm + (p & 0x10 ? p & 15 : -(p & 15)), 32, 255);
        else if (!(p & 15)) s.gv = clamp(s.gv + (p >> 4), 0, 128);
        else if (!(p >> 4)) s.gv = clamp(s.gv - p, 0, 128);
      }
    }
    if (loopTo !== null) { row = loopTo; continue; }
    if (jump !== null || brk !== null) {
      if (!followFlow) return { next: { ord: ord + 1, row: 0 }, st: s, rowZero, loopedZero, delayedSlide };
      const to = jump ?? ord + 1;
      const rows = song.patterns[song.order[to]]?.rows ?? 0;
      return { next: { ord: to, row: brk !== null && brk < rows ? brk : 0 }, st: s, rowZero, loopedZero, delayedSlide };
    }
    if (++row >= pat.rows) return { next: { ord: ord + 1, row: 0 }, st: s, rowZero, loopedZero, delayedSlide };
  }
}

/**
 * The tempo, speed and global volume (0..128, before loudness compensation) `song` has as
 * playback enters each order entry at row 0, after that row's tick 0. Plays the order list from
 * the start with the song's initial state, following its own jumps, until playback leaves the
 * order list or repeats itself. Returns { arrivals, loops, delayed, linear, linearDelayed, exit }:
 * - arrivals[k] lists { state, from } for every visit to order k at row 0 (from: the order
 *   played before, or -1 at the start);
 * - loops[k] lists the states an SBx loop in it replays row 0 in;
 * - delayed[k] says whether a row 0 there repeats a slide under a row delay, which an entry
 *   stamp would restart on every pass;
 * - linear[k] and linearDelayed[k] are the same played straight through the order list (jumps
 *   taken as the end of their pattern);
 * - exit is the state playback leaves the order list in, or null when it loops forever.
 */
export function sourceEntryStates(song) {
  const init = { bpm: song.bpm ?? 120, ticks: song.ticks ?? 6, gv: 128, memT: [], memW: [], memS: [] };
  const arrivals = song.order.map(() => []), loops = song.order.map(() => []);
  const delayed = song.order.map(() => false), linearDelayed = [];
  const seen = new Set();
  let pos = { ord: 0, row: 0 }, st = init, from = -1, exit = null;
  for (;;) {
    if (pos.ord >= song.order.length) { exit = tuple(st); break; }
    const key = `${pos.ord}:${pos.row}:${tupleKey(st)}:${st.memT}:${st.memW}:${st.memS}`;
    if (seen.has(key)) break;
    seen.add(key);
    if (seen.size > 100000) throw new Error('the order list does not settle into a loop');
    const r = playPattern(song, pos.ord, pos.row, st);
    if (pos.row === 0) arrivals[pos.ord].push({ state: tuple(r.rowZero), from });
    loops[pos.ord].push(...r.loopedZero.map(tuple));
    delayed[pos.ord] ||= r.delayedSlide;
    from = pos.ord;
    pos = r.next;
    st = r.st;
  }
  const linear = [];
  st = init;
  for (let k = 0; k < song.order.length; k++) {
    const r = playPattern(song, k, 0, st, false);
    linear.push(tuple(r.rowZero));
    linearDelayed.push(r.delayedSlide);
    st = r.st;
  }
  return { arrivals, loops, delayed, linear, linearDelayed, exit };
}

// Entry stamps for each of `song`'s order entries: { bpm, ticks, gv } with a field null where no
// stamp is written. Throws, or warns and resolves, where the source reaches an entry in more than
// one state.
function planStamps(song, label, onStateConflict, warn) {
  const { arrivals, loops, delayed, linear, linearDelayed, exit } = sourceEntryStates(song);
  song.order.forEach((p, k) => {
    if (arrivals[k].length ? delayed[k] : linearDelayed[k]) throw new Error(`${label} order ${k} (pattern ${p}) repeats a tempo or global-volume slide under a row delay (SEx) on row 0, where the entry stamp would restart the slide on every pass; move one of them off row 0`);
  });
  const init = { bpm: song.bpm, ticks: song.ticks, gv: 128 };
  const stamps = arrivals.map((list, k) => {
    if (!list.length) {
      if (tupleKey(linear[k]) !== tupleKey(init)) warn(`${label} order ${k} is never entered at row 0 when the song plays its order list; stamped with the state playing straight through reaches there (${tupleText(linear[k])})`);
      return linear[k];
    }
    const distinct = [...new Map(list.map((a) => [tupleKey(a.state), a])).values()];
    if (distinct.length === 1) return distinct[0].state;
    const ways = distinct.slice(0, 3).map((a) => `${tupleText(a.state)} ${a.from < 0 ? 'at the start' : `after order ${a.from}`}`).join('; ')
      + (distinct.length > 3 ? `; and ${distinct.length - 3} more` : '');
    const what = `${label} order ${k} (pattern ${song.order[k]}) is entered in ${distinct.length} different states: ${ways}`;
    if (onStateConflict === 'first') {
      warn(`${what}. Stamped with the first (onStateConflict 'first'); the other paths change state there.`);
      return distinct[0].state;
    }
    if (onStateConflict === 'omit') {
      const pick = (f) => (distinct.every((a) => a.state[f] === distinct[0].state[f]) ? distinct[0].state[f] : null);
      warn(`${what}. The differing values are not stamped (onStateConflict 'omit'); a jump into it from elsewhere keeps the state it arrives with.`);
      return { bpm: pick('bpm'), ticks: pick('ticks'), gv: pick('gv') };
    }
    throw new Error(`${what}. No single entry stamp is right. Reset the state on that pattern's row 0 in the source, or pass onStateConflict: 'first' (stamp the first) or 'omit' (leave the differing values unstamped).`);
  });
  stamps.forEach((st, k) => {
    const off = loops[k].find((l) => ['bpm', 'ticks', 'gv'].some((f) => st[f] !== null && l[f] !== st[f]));
    if (off) throw new Error(`${label} order ${k} (pattern ${song.order[k]}) loops back to row 0 (SBx) in another state (${tupleText(off)}) than its entry stamp (${tupleText(st)}), which would reset it on every pass; start the loop (SB0) after row 0`);
  });
  return { stamps, exit };
}

export function mergeSongs(a, b, opts = {}) {
  assertSong(a);
  assertSong(b);
  // Match the writer defaults before generating explicit clock/volume effects.
  a = { ...a, bpm: a.bpm ?? 120, ticks: a.ticks ?? 6, mixvol: a.mixvol ?? 48 };
  b = { ...b, bpm: b.bpm ?? 120, ticks: b.ticks ?? 6, mixvol: b.mixvol ?? 48 };
  const nameA = opts.nameA || "a";
  const nameB = opts.nameB || "b";
  // Equal prefixes would let B's sections and layers overwrite A's.
  if (nameA === nameB) throw new Error(`nameA and nameB are both "${nameA}"; give the two songs different names`);
  const chCount = (s) => Math.max(...s.patterns.map((p) => p.channels.length));
  const chA = chCount(a);
  const chB = chCount(b);
  const ctrl = [chA + chB, chA + chB + 1, chA + chB + 2]; // tempo, speed, gvol
  const totalCh = chA + chB + 3;
  if (totalCh > 64) throw new Error(`merge needs ${totalCh} channels; maximum is 64 channels including controls`);

  // samples: A's, then B's (deduped by identical definition)
  const samples = a.samples.map((s) => ({ ...s }));
  const key = (d) => JSON.stringify(d);
  const bInst = b.samples.map((def) => {
    const i = samples.findIndex((s) => key(s) === key(def));
    if (i >= 0) return i;
    samples.push({ ...def });
    return samples.length - 1;
  });
  if (samples.length > 255) throw new Error('merge exceeds 255 samples');

  // gv: the song's loudness compensation (0..128). Its own global-volume commands are scaled
  // by it, so a later Vxx keeps the song at its authored level. A Wxy slide's step is scaled
  // too (at least 1); its ramp is then approximate, and it can still run past the song's level.
  const remapChn = (chn, label, orderLength, orderOffset = 0, instMap = null, gv = 128) => {
    const out = {};
    for (const [r, ev] of Object.entries(chn)) {
      const mapped = { ...ev };
      // Vxx above V80 is ignored by the player, so it stays as written.
      if (gv !== 128 && /^V[0-9A-Fa-f]{2}$/.test(ev.fx) && parseInt(ev.fx.slice(1), 16) <= 0x80) mapped.fx = 'V' + hex2(parseInt(ev.fx.slice(1), 16) * gv / 128);
      else if (gv !== 128 && /^W[0-9A-Fa-f]{2}$/.test(ev.fx)) {
        const v = parseInt(ev.fx.slice(1), 16), hi = v >> 4, lo = v & 15;
        const scale = (n) => (n ? Math.max(1, Math.round((n * gv) / 128)) : 0);
        // W00 repeats the last slide; fine slides (xF, Fx) keep their F.
        if (v && hi !== 15 && lo !== 15) mapped.fx = 'W' + hex2((scale(hi) << 4) | scale(lo));
        else if (v && hi === 15 && lo !== 15) mapped.fx = 'W' + hex2(0xf0 | scale(lo));
        else if (v && lo === 15 && hi !== 15) mapped.fx = 'W' + hex2((scale(hi) << 4) | 15);
      }
      if (instMap && ev.instrument !== undefined) mapped.instrument = instMap[ev.instrument];
      if (/^B[0-9A-Fa-f]{2}$/.test(ev.fx)) {
        const target = parseInt(ev.fx.slice(1), 16);
        if (target >= orderLength) throw new Error(`${label} jump ${ev.fx} at row ${r} is outside its order list (${orderLength} entries)`);
        if (target + orderOffset > 255) throw new Error(`${label} relocated jump target ${target + orderOffset} exceeds Bxx maximum 255`);
        mapped.fx = 'B' + hex2(target + orderOffset);
      }
      out[r] = mapped;
    }
    return out;
  };
  const padTo = (channels, n) => {
    const c = channels.map((x) => ({ ...x }));
    while (c.length < n) c.push({});
    return c;
  };

  // loudness: header mixvol = the louder song's; quieter song compensated via Vxx
  const mixvol = Math.max(a.mixvol, b.mixvol);
  const gvFor = (s) => mixvol === 0 ? 0 : Math.min(128, Math.round(128 * s.mixvol / mixvol));

  // A null field (onStateConflict 'omit') leaves that control cell empty.
  const stamp = (pat, { bpm, ticks, gv }) => {
    const channels = padTo(pat.channels, totalCh);
    if (bpm !== null) channels[ctrl[0]] = { ...channels[ctrl[0]], 0: { fx: "T" + hex2(bpm) } };
    if (ticks !== null) channels[ctrl[1]] = { ...channels[ctrl[1]], 0: { fx: "A" + hex2(ticks) } };
    if (gv !== null) channels[ctrl[2]] = { ...channels[ctrl[2]], 0: { fx: "V" + hex2(gv) } };
    return { ...pat, channels };
  };

  // Entry stamps in merged space: each source's own state at each order entry, its global
  // volume scaled by the loudness compensation.
  const warn = opts.onWarning || ((m) => console.warn(m));
  const onStateConflict = opts.onStateConflict || 'error';
  if (!['error', 'first', 'omit'].includes(onStateConflict)) throw new Error(`onStateConflict must be 'error', 'first' or 'omit', not ${onStateConflict}`);
  const scaled = (st, s) => st && { ...st, gv: st.gv === null ? null : Math.round((st.gv * gvFor(s)) / 128) };
  const planA = planStamps(a, 'A', onStateConflict, warn);
  const planB = planStamps(b, 'B', onStateConflict, warn);
  const stampsA = planA.stamps.map((st) => scaled(st, a));
  const stampsB = planB.stamps.map((st) => scaled(st, b));
  // One merged pattern per source pattern and entry stamp: the first stamp keeps the pattern's
  // index, others get copies after the source's patterns. A pattern no order entry plays gets
  // the song's initial state.
  const layout = (s, stamps) => {
    const uses = s.patterns.map(() => new Map());
    const copies = [];
    const index = s.order.map((p, k) => {
      const key = JSON.stringify(stamps[k]);
      if (!uses[p].size) uses[p].set(key, p);
      else if (!uses[p].has(key)) { uses[p].set(key, s.patterns.length + copies.length); copies.push({ p, st: stamps[k] }); }
      return uses[p].get(key);
    });
    const first = s.patterns.map((_, p) => stamps[s.order.indexOf(p)] ?? scaled({ bpm: s.bpm, ticks: s.ticks, gv: 128 }, s));
    return { index, stampOf: [...first, ...copies.map((c) => c.st)], sourceOf: [...s.patterns.keys(), ...copies.map((c) => c.p)] };
  };
  const layoutA = layout(a, stampsA);
  const layoutB = layout(b, stampsB);

  // bridge factory: authored against the merged space via these helpers
  const localIndex = (index, count, label) => {
    if (!Number.isInteger(index) || index < 0 || index >= count) throw new Error(`bridge ${label} index ${index} outside 0..${count - 1}`);
    return index;
  };
  const ctx = {
    chA: (i) => localIndex(i, chA, 'A channel'),
    chB: (i) => chA + localIndex(i, chB, 'B channel'),
    iA: (i) => localIndex(i, a.samples.length, 'A sample'),
    iB: (i) => bInst[localIndex(i, b.samples.length, 'B sample')],
    ctrl,
    totalCh,
    hex2,
    aBpm: a.bpm, bBpm: b.bpm, aTicks: a.ticks, bTicks: b.ticks,
    gvA: gvFor(a), gvB: gvFor(b),
    // The state A's own playback leaves its order list in (null if it loops forever), and the
    // stamp on B's first order entry (a field is null where it is not stamped): where a
    // bridge's tempo and level ramp starts and lands.
    aEnd: scaled(planA.exit, a),
    bStart: stampsB[0],
  };
  const bridge = opts.bridge ? opts.bridge(ctx) : { patterns: [] };
  if (!bridge || !Array.isArray(bridge.patterns)) throw new Error('bridge must return a patterns array');
  const aOrdLen = a.order.length;
  const brOrdLen = bridge.patterns.length;
  const bOrdBase = aOrdLen + brOrdLen;
  const orderLength = bOrdBase + b.order.length;
  if (layoutA.sourceOf.length + brOrdLen + layoutB.sourceOf.length > 254) throw new Error('merge exceeds 254 patterns (254 and 255 are reserved order markers)');
  if (orderLength > 65534) throw new Error('merge exceeds 65534 order entries');
  // The merged manifest is validated like any other (tools/hosted/adaptive.js): say early which cap
  // the two songs together would pass.
  const nSections = (s) => Object.keys(s.adaptive?.sections || {}).length;
  const nLayers = (s) => (s.adaptive?.layers || []).length;
  const sectionCount = nSections(a) + Number(brOrdLen > 0) + nSections(b);
  if (sectionCount > LIMITS.maxSections)
    throw new Error(`merge would have ${sectionCount} sections (A ${nSections(a)}, bridge ${Number(brOrdLen > 0)}, B ${nSections(b)}); an adaptive manifest allows at most ${LIMITS.maxSections}`);
  if (nLayers(a) + nLayers(b) > LIMITS.maxLayers)
    throw new Error(`merge would have ${nLayers(a) + nLayers(b)} layers (A ${nLayers(a)}, B ${nLayers(b)}); an adaptive manifest allows at most ${LIMITS.maxLayers}`);
  for (const [prefix, s] of [[nameA, a], [nameB, b]]) for (const l of s.adaptive?.layers || [])
    if (`${prefix}:${l.name}`.length > LIMITS.maxNameLength)
      throw new Error(`merged layer name "${prefix}:${l.name}" is ${`${prefix}:${l.name}`.length} characters; an adaptive manifest allows at most ${LIMITS.maxNameLength}`);
  if (brOrdLen) {
    assertSong({ samples, patterns: bridge.patterns, order: bridge.patterns.map((_, i) => i) });
  }
  const bridgePats = bridge.patterns.map((p) => {
    if (p.channels.length > totalCh) throw new Error(`bridge has ${p.channels.length} channels; merged layout allows ${totalCh}`);
    // Bridge factories already author absolute merged channel/sample/order space.
    return { ...p, channels: padTo(p.channels.map(ch => remapChn(ch, 'bridge', orderLength)), totalCh) };
  });

  const aChannels = a.patterns.map(p => p.channels.map(ch => remapChn(ch, 'A', aOrdLen, 0, null, gvFor(a))));
  const bChannels = b.patterns.map(p => [
    ...Array.from({ length: chA }, () => ({})),
    ...p.channels.map(ch => remapChn(ch, 'B', b.order.length, bOrdBase, bInst, gvFor(b))),
  ]);
  const aPats = layoutA.sourceOf.map((p, i) => stamp({ ...a.patterns[p], channels: aChannels[p] }, layoutA.stampOf[i]));
  const bPats = layoutB.sourceOf.map((p, i) => stamp({ ...b.patterns[p], channels: bChannels[p] }, layoutB.stampOf[i]));

  const bridgePatBase = aPats.length;
  const bPatBase = bridgePatBase + bridgePats.length;
  const order = [
    ...layoutA.index,
    ...bridgePats.map((_, i) => bridgePatBase + i),
    ...layoutB.index.map((p) => p + bPatBase),
  ];

  if (bridge.adaptive !== undefined) warn(`the bridge's adaptive block is ignored; the bridge is one section, "bridge"`);
  // A name containing the separator can reach a name the other song has ("x" + "y:z", "x:y" + "z").
  const unique = (what, name, seen) => {
    if (seen.has(name)) throw new Error(`merged ${what} "${name}" comes from both songs; choose nameA and nameB so their names stay apart`);
    seen.add(name);
    return name;
  };
  const sections = {};
  const sectionNames = new Set();
  for (const [n, [s, e]] of Object.entries(a.adaptive?.sections || {})) sections[unique('section', `${nameA}:${n}`, sectionNames)] = [s, e];
  if (brOrdLen) sections.bridge = [aOrdLen, aOrdLen + brOrdLen - 1];
  for (const [n, [s, e]] of Object.entries(b.adaptive?.sections || {})) sections[unique('section', `${nameB}:${n}`, sectionNames)] = [s + aOrdLen + brOrdLen, e + aOrdLen + brOrdLen];
  const layerNames = new Set();
  const layers = [
    ...(a.adaptive?.layers || []).map((l) => ({ ...l, name: unique('layer', `${nameA}:${l.name}`, layerNames) })),
    ...(b.adaptive?.layers || []).map((l) => ({ ...l, name: unique('layer', `${nameB}:${l.name}`, layerNames), channels: l.channels.map((c) => c + chA) })),
  ];
  // One start section: opts.loop, else A's, else B's. B's own loop is reported when A's wins.
  const loopA = a.adaptive?.loop !== undefined ? `${nameA}:${a.adaptive.loop}` : undefined;
  const loopB = b.adaptive?.loop !== undefined ? `${nameB}:${b.adaptive.loop}` : undefined;
  const loop = opts.loop || loopA || loopB;
  if (!opts.loop && loopA && loopB) warn(`B's loop section "${b.adaptive.loop}" ("${loopB}") is not the merged start section; the merged loop is A's, "${loopA}"`);
  // The game's own manifest keys, from both songs; on a conflict A's value is kept.
  const gameKeys = {};
  for (const [label, s] of [['A', a], ['B', b]]) for (const [k, v] of Object.entries(s.adaptive || {})) {
    if (k === 'layers' || k === 'sections' || k === 'loop') continue;
    if (!Object.hasOwn(gameKeys, k)) gameKeys[k] = v;
    else if (JSON.stringify(gameKeys[k]) !== JSON.stringify(v)) warn(`adaptive.${k} differs (A ${JSON.stringify(gameKeys[k])}, ${label} ${JSON.stringify(v)}); kept A's`);
  }
  const titleA = a.title || nameA, titleB = b.title || nameB;

  // Initial channel pan and volume: A's channels, then B's; the control channels keep the defaults.
  const perChannel = (key, def) => (a[key] || b[key]) && {
    [key]: [...Array.from({ length: chA }, (_, i) => a[key]?.[i] ?? def), ...Array.from({ length: chB }, (_, i) => b[key]?.[i] ?? def)],
  };

  const merged = {
    title: opts.title || (a.title && b.title ? `${a.title} -> ${b.title}` : `${titleA} -> ${titleB}`.slice(0, 25)),
    message: opts.message || `${titleA} + bridge + ${titleB}\nOne adaptive module, two songs, generated transition.`,
    bpm: a.bpm,
    ticks: a.ticks,
    mixvol,
    samples,
    channelnames: {
      ...Object.fromEntries(Object.entries(a.channelnames || {}).filter(([k]) => +k < chA).map(([k, v]) => [k, v == null ? null : `${nameA[0]}:${v}`])),
      ...Object.fromEntries(Object.entries(b.channelnames || {}).filter(([k]) => +k < chB).map(([k, v]) => [+k + chA, v == null ? null : `${nameB[0]}:${v}`])),
      [ctrl[0]]: "tempo", [ctrl[1]]: "speed", [ctrl[2]]: "gvol",
    },
    ...perChannel('channelpan', 32),
    ...perChannel('channelvol', 64),
    order,
    patterns: [...aPats, ...bridgePats, ...bPats],
    ...(Object.keys(sections).length > 0 || layers.length > 0 || Object.keys(gameKeys).length > 0 ? {
      adaptive: {
        layers,
        sections,
        loop,
        ...gameKeys,
      },
    } : {}),
  };
  assertSong(merged);
  return merged;
}
