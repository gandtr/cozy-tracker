/**
 * Convert cozy-tracker (IT-semantics) patterns to 4-channel ProTracker cells.
 *
 * A MOD cell holds a period, a sample number and ONE effect, so the volume
 * column and the effect column compete:
 * - note rows: the volume wins (a note at the wrong level is worse than one
 *   row without its effect), except over a note cut (SCx), which wins so a
 *   short note does not ring on; a note whose volume equals the sample's MOD
 *   default needs no Cxx, and defaults are chosen per sample as its most
 *   common note volume;
 * - other rows: the effect wins, so arpeggio and vibrato stay continuous;
 * - song-wide effects (jumps, breaks, speed, tempo) are placed together in
 *   free cells, or replace the effects whose loss matters least. Bxx always
 *   sits left of Dxx: ProTracker reads channels left to right, and a later
 *   Bxx would reset the break row.
 * Everything dropped or approximated is counted in `warn`.
 *
 * State: each channel tracks the IT channel volume (`itVol`) and the volume
 * the MOD actually has (`vol`) separately; either is undefined when unknown,
 * and an unknown volume is always written out again. A cut (^^ or SCx) stops
 * an IT voice, but a MOD cut only sets volume 0 while the loop keeps running,
 * so volume commands on a cut channel are suppressed until the next note
 * (`cut` is true after ^^, 'sc' after SCx: SCx keeps the voice's note, so an
 * instrument with no note starts it again, as it does onto another sample).
 * IT effect memory (E/F shared, G, H, O, S, D, volume-column slides) is
 * resolved here, because MOD memory works differently (1xx/2xx/Axy have none).
 *
 * Slides: itwriter sets IT linear slides (1/16 semitone per unit), MOD slides
 * are in period units, so E/F/G amounts are converted at the channel's
 * playing period, which is advanced as the slide runs. Vibrato depth: IT Hxy
 * swings y/16 semitone each way, ptplayer's 4xy (255 x depth) >> 7 periods,
 * so the depth is the one closest at the playing period (vibratoDepth in
 * mod-samples.js; libopenmpt plays MOD vibrato deeper than ptplayer, so
 * judge depths with mod-check, not a render). Slides and vibrato are limited so
 * Paula never goes below period 123 (see mod-samples.js); noteUsage gives
 * upward slides headroom in the sample mapping first, so the limit rarely bites.
 */
import { PERIODS, TOP_NOTE, MIN_PERIOD, vibratoDepth } from './mod-samples.js';

const MAX_PERIOD = 856;
const UNKNOWN = 'unknown';
const NAMES = ['C-', 'C#', 'D-', 'D#', 'E-', 'F-', 'F#', 'G-', 'G#', 'A-', 'A#', 'B-'];
export const noteNumber = (s) => NAMES.indexOf(s.slice(0, 2)) + 12 * Number(s[2]);
const isNote = (s) => typeof s === 'string' && s !== '==' && s !== '^^';
const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
const bcd = (row) => Math.floor(row / 10) * 16 + row % 10;
const hex = (n) => n.toString(16);

/**
 * Notes each sample must play (arpeggio tones included), how far upward
 * slides and arpeggios on a slid pitch take it (`slideHi`, in IT note
 * numbers) and the volumes its notes start at. Follows the rows as they play
 * (playRows: orders that never play do not count), then the loop again with
 * the channels' state carried over until the samples they hold repeat, since
 * a note with no instrument plays the sample its channel holds. `sel`
 * (mod-copies.js) chooses the copy a cell plays. Returns { lo[], hi[],
 * slideHi[], vols[] (Map volume -> count), notes[] (Set), vib[]
 * (the deepest IT vibrato depth on the sample's notes), events (Map
 * "order:row:channel" of a note's cell -> { inst, notes: Set, arps: Set of
 * "note:xy" }: the note, its arpeggio tones and the notes it glides to, which
 * must play on one copy, and the arpeggios that put tones there),
 * copies (Map "order:row:channel" -> the sample the channel holds after that
 * cell, for cells with a note or an instrument), give (the keys of notes with
 * no instrument that some visit reaches holding another copy) }; slideHi and vols count the
 * first time through. A cell reached again holding another copy is refused:
 * a MOD cell is one sample however it is reached.
 */
export function noteUsage(song, sel = null) {
  const n = song.samples.length;
  const use = {
    lo: Array(n).fill(Infinity), hi: Array(n).fill(-Infinity), slideHi: Array(n).fill(-Infinity),
    vols: Array.from({ length: n }, () => new Map()),
    notes: Array.from({ length: n }, () => new Set()), events: new Map(), copies: new Map(), vib: Array(n).fill(0),
    give: new Set(),
  };
  const mark = (inst, note) => {
    use.lo[inst] = Math.min(use.lo[inst], note); use.hi[inst] = Math.max(use.hi[inst], note); use.notes[inst].add(note);
  };
  const state = [];
  let ticks = song.ticks || 6;
  const visit = (order, r, turn) => {
    const pat = song.patterns[song.order[order]];
    let repeat = 1, delayed = false;
    pat.channels.forEach((ch, c) => {
      const st = state[c] ??= { inst: null, note: null, arp: 0, pitch: null, target: null, ef: 0, g: 0, s: 0 };
      const fx = ch[r]?.fx;
      if (!fx) return;
      const P = parseInt(fx.slice(1), 16);
      if (fx[0] === 'A' && P) ticks = Math.min(P, 31);
      if (fx[0] === 'S') {                          // pattern delay replays the row's slides; S00 recalls Sxy
        if (P) st.s = P;
        if (st.s >> 4 === 0xe && !delayed) { repeat = 1 + (st.s & 15); delayed = true; }   // the leftmost SEx counts
        if (sel && st.s >> 4 === 0xb)
          throw new Error(`order ${order} row ${r}: a pattern loop (SBx) is not followed; ranged copies need the song's real path`);
      }
    });
    pat.channels.forEach((ch, c) => {
      const st = state[c], given = ch[r];
      if (!given) return;
      // a delayed event that never plays leaves its instrument pending, for the next note (convertCell)
      if (neverFires(given, st.s, ticks)) { if (given.instrument != null) st.pending = given.instrument; return; }
      let e = given;
      if (e.instrument != null) delete st.pending;
      else if (isNote(e.note) && st.pending != null) { e = { ...e, instrument: st.pending }; delete st.pending; }
      const key = `${order}:${r}:${c}`, L = e.fx?.[0], P = e.fx ? parseInt(e.fx.slice(1), 16) : 0;
      const was = st.inst, glide = L === 'G';
      if (e.instrument != null || (isNote(e.note) && !glide && st.inst != null))
        st.inst = sel ? sel.select(st, e, key) : e.instrument ?? st.inst;
      // a note with no instrument reached (on any visit) holding another copy:
      // its MOD cell gives the sample, so it plays right however it is reached
      if (sel && e.instrument == null && isNote(e.note) && was !== st.inst) use.give.add(key);
      // A note event: what plays on one copy, from a note to the next. A glide
      // and an arpeggio stay in their note's event; a note with no instrument
      // starts one (the converter gives it its copy's sample), and so does an
      // instrument with no note that changes the channel's sample.
      const event = (k, note) => {
        const ev = use.events.get(k) ?? use.events.set(k, { inst: st.inst, notes: new Set(), arps: new Set() }).get(k);
        ev.notes.add(note);
        st.event = k;
      };
      if (isNote(e.note) && st.inst != null) {
        const note = noteNumber(e.note);
        if (glide && st.note != null && use.events.get(st.event)?.inst === st.inst) event(st.event, note);
        else event(key, note);
        st.note = st.target = note;
        mark(st.inst, st.note);
        if (L !== 'G' || st.pitch == null) st.pitch = st.note;
        if (given.instrument != null && !turn) {        // (a pending instrument keeps the channel volume)
          const v = e.vol?.[0] === 'v' ? Number(e.vol.slice(1)) : song.samples[st.inst].volume ?? 64;
          use.vols[st.inst].set(v, (use.vols[st.inst].get(v) || 0) + 1);
        }
      } else if (e.instrument != null && st.note != null && (sel ? sel.origin[was] !== sel.origin[st.inst] : was !== st.inst)) {
        event(key, st.note);
        mark(st.inst, st.note);                     // IT plays the new sample at the channel's note (convertCell)
      }
      if (sel && st.inst != null && (e.instrument != null || isNote(e.note))) {
        const held = use.copies.get(key);
        if (held != null && held !== st.inst)
          throw new Error(`order ${order} row ${r} channel ${c + 1}: plays sample ${held + 1} once and, reached again ` +
            `(the loop or a jump), sample ${st.inst + 1}; a MOD cell is one sample however it is reached: give the note its instrument`);
        use.copies.set(key, st.inst);
      }
      if (st.inst == null || st.note == null) return;
      const lift = (semis) => {
        if (!turn) use.slideHi[st.inst] = Math.max(use.slideHi[st.inst], Math.ceil(st.pitch + semis - 1e-9));
      };
      if (L === 'J') {
        const a = P || st.arp;
        st.arp = a;
        for (const d of [a >> 4, a & 15]) {
          mark(st.inst, st.note + d);
          if (st.event) use.events.get(st.event).notes.add(st.note + d);   // an arpeggio's tones play on its note's copy
        }
        if (a && st.event) use.events.get(st.event).arps.add(`${st.note}:${a}`);
        lift(Math.max(a >> 4, a & 15));          // the tones ride on the sounding (maybe slid) pitch
      } else if (L === 'H') {
        if (P & 15) st.hy = P & 15;
        use.vib[st.inst] = Math.max(use.vib[st.inst], st.hy || 0);   // vibrato takes a note under its period
      } else if (L === 'G') {
        if (P) st.g = P;
        const step = st.g * (ticks - 1) * repeat / 16;
        st.pitch = st.pitch < st.target ? Math.min(st.target, st.pitch + step) : Math.max(st.target, st.pitch - step);
      } else if (L === 'E' || L === 'F') {
        const a = P || st.ef;
        st.ef = a;
        const d = (a >= 0xe0 ? (a & 15) / (a >= 0xf0 ? 16 : 64) : a * (ticks - 1) / 16) * repeat;
        st.pitch += L === 'F' ? d : -d;
        if (L === 'F') lift(0);
      }
    });
  };
  const { rows, loop } = playRows(song), seen = new Set();
  for (let turn = 0; turn < 64; turn++) {
    for (const [o, r] of turn ? rows.slice(loop) : rows) visit(o, r, turn);
    const key = JSON.stringify(state.map((st) => st && [st.inst, st.note, st.arp, ...(st.pending != null ? [st.pending] : [])]));
    if (seen.has(key)) break;
    seen.add(key);
  }
  return use;
}

/**
 * Where a pattern splits into MOD patterns of at most 64 rows: the first row
 * of each. Every 64 rows, except that a split moves up to the start of a
 * pattern loop (SB0, else row 0) that would cross it, so ProTracker's E6x
 * loops inside one MOD pattern; a loop over 64 rows can't, and is dropped.
 * A MOD pattern shorter than 64 rows ends in a D00, which on a row whose E6x
 * loops back would advance the order instead: such a split moves earlier
 * where the loops allow (loopPlan drops the loop where they don't). `jumps`:
 * the [row, target] of each loop jump IT makes in this pattern (loopPlan),
 * which may start where the cells alone do not tell.
 */
export function chunkStarts(p, jumps = []) {
  const loops = [], back = new Set(), own = new Set();
  for (const ch of p.channels) {
    let from = 0, mem = 0;
    for (let r = 0; r < p.rows; r++) {
      const fx = ch?.[r]?.fx;
      if (fx?.[0] === 'B' || fx?.[0] === 'C') own.add(r);      // the row's own jump or break ends the pattern
      if (fx?.[0] !== 'S') continue;
      const a = parseInt(fx.slice(1), 16) || mem;    // S00 recalls the last Sxy
      mem = a;
      if (a === 0xb0) from = r;
      // IT starts the next loop after a finished one
      else if (a >> 4 === 0xb) { if (r - from < 64) loops.push([from, r]); back.add(r); from = r + 1; }
    }
  }
  for (const [r, t] of jumps) {
    if (Math.abs(r - t) < 64) loops.push([Math.min(r, t), Math.max(r, t)]);
    back.add(r);
  }
  // A split at row e: no loop crosses it, and a short chunk [b, e) does not end on a loop's E6x.
  const cuts = (e) => e === p.rows || !loops.some(([a, b]) => a < e && e <= b);
  const ends = (b, e) => e - b === 64 || !back.has(e - 1) || own.has(e - 1);
  const ok = Array(p.rows + 1).fill(false);
  ok[p.rows] = true;
  for (let b = p.rows - 1; b >= 0; b--)
    for (let e = Math.min(b + 64, p.rows); e > b && !ok[b]; e--) ok[b] = cuts(b) && ok[e] && cuts(e) && ends(b, e);
  const starts = [];
  for (let start = 0; start < p.rows;) {
    starts.push(start);
    let end = Math.min(start + 64, p.rows);
    if (ok[0]) while (!(ok[end] && cuts(end) && ends(start, end))) end--;
    else for (let moved = true; moved;) {
      moved = false;
      for (const [a, b] of loops) if (a > start && a < end && b >= end) { end = a; moved = true; }
    }
    start = end;
  }
  return starts;
}
const chunkAt = (starts, r) => starts.findLastIndex((x) => x <= r);

/** Whether a song's flow can differ from its order list: any Bxx, Cxx or Sxy (loops, delays, S00). */
export const usesFlow = (song) => song.patterns.some((p) => p.channels.some((ch) =>
  Object.values(ch ?? {}).some((e) => e?.fx && 'BCS'.includes(e.fx[0]))));

/**
 * The rows as IT plays them (libopenmpt's rules, checked against its
 * renders), through the song and its repeats until the playback state
 * repeats. Each channel has a loop target (0 at the start, kept across
 * patterns and the song's repeat) and a counter: SB0 sets the target; SBx
 * with the counter at 0 sets it to x and jumps, else counts down and jumps
 * until it reaches 0, when the target moves to the next row. On a row with
 * several jumps the rightmost channel's target wins; a loop jump wins over
 * a Cxx break, a Bxx over a loop jump; a jump to a target past the pattern
 * (a loop finished on its last row) goes to the next order's row 0. The leftmost SEx counts; a row that
 * leaves by Bxx or Cxx plays once, as the converter writes it (convertPattern).
 * `off`: "pattern:row:channel" of SBx to ignore (dropped loops).
 * Returns { rows: [[order, row, passes]], loop (the index the rows repeat
 * from, null past `limit` rows), jumps: [{ p, row, c, target }] (each loop
 * jump made), unsure: Map key -> why (SBx this walk cannot vouch for) }.
 */
export function itPath(song, off = new Set(), limit = 100000) {
  const n = song.order.length, width = Math.max(...song.patterns.map((p) => p.channels.length));
  // `from`: what set the target (null: the start; sb0; or a finished loop:
  // { p, row: the row after it, on: whether that row played next })
  const chs = Array.from({ length: width }, () => ({ target: 0, count: 0, mem: 0, from: null }));
  const rows = [], jumps = [], unsure = new Map(), seen = new Map();
  let order = 0, row = 0;
  for (;;) {
    const key = `${order}:${row}:${chs.map((s) => `${s.target},${s.count},${s.mem}`).join(';')}`;
    if (seen.has(key)) return { rows, loop: seen.get(key), jumps, unsure };
    if (rows.length >= limit) return { rows, loop: null, jumps, unsure };
    seen.set(key, rows.length);
    const p = song.order[order], pat = song.patterns[p];
    let passes = 1, delayed = false, loopTo = null, b = null, brk = null;
    const looping = [], done = [];
    pat.channels.forEach((cells, c) => {
      const fx = cells?.[row]?.fx;
      if (!fx) return;
      const P = parseInt(fx.slice(1), 16);
      if (fx[0] === 'B') b = Math.min(P, n);
      else if (fx[0] === 'C') brk = P;
      if (fx[0] !== 'S') return;
      const s = chs[c], a = P || s.mem;
      s.mem = a;
      if (a >> 4 === 0xe && !delayed) { passes = 1 + (a & 15); delayed = true; }
      if (a >> 4 !== 0xb) return;
      const k = `${p}:${row}:${c}`;
      if (!(a & 15)) { s.target = row; s.from = 'sb0'; return; }
      if (off.has(k)) return;
      looping.push(k);
      if (s.count && --s.count === 0) { s.target = row + 1; done.push(s); return; }
      if (!s.count) s.count = a & 15;
      loopTo = s.target;
      jumps.push({ p, row, c, target: s.target, from: s.from });
    });
    // libopenmpt and ProTracker repeat a loop row under a row delay differently
    if (delayed && passes > 1) for (const k of looping)
      unsure.set(k, `pattern loop (SBx) with a pattern delay (SEx) on its row: dropped (libopenmpt and ProTracker repeat it differently; ${loopName(k)})`);
    // beside a jump or break, replayers part: ptplayer leaves, libopenmpt's MOD loops first
    if (b != null || brk != null) for (const k of looping)
      unsure.set(k, `pattern loop (SBx) with a jump or break on its row: dropped (ProTracker players disagree on which wins; ${loopName(k)})`);
    if (b != null || brk != null) passes = 1;
    rows.push([order, row, passes]);
    const was = [order, row];
    if (b != null || (brk != null && loopTo == null)) {
      order = b ?? order + 1;
      if (order >= n) order = 0;
      row = (brk ?? 0) < song.patterns[song.order[order]].rows ? brk ?? 0 : 0;
    } else if (loopTo != null && loopTo < pat.rows) row = loopTo;
    else if (loopTo == null && row + 1 < pat.rows) row++;
    else { order = order + 1 >= n ? 0 : order + 1; row = 0; }
    for (const s of done) s.from = { p, row: was[1] + 1, on: order === was[0] && row === was[1] + 1 };
  }
}

const loopName = (k) => { const [p, r, c] = k.split(':').map(Number); return `pattern ${p} row ${r} channel ${c + 1}`; };

/**
 * How the converter writes the song's pattern loops so ProTracker follows
 * IT: from the IT walk (itPath), every loop jump's target needs ProTracker's
 * loop start (E60) on that channel, where no SB0 put one; the pattern splits
 * keep each jump and its target in one MOD pattern. A loop that can't be
 * kept is dropped (`off`, "pattern:row:channel" -> the warning), and the
 * walk runs again without it: a jump over 64 rows, one on the last row of a
 * MOD pattern shorter than 64 (its D00 would leave), one whose target is its
 * own row or another loop's E6x cell (one cell, one effect), and those the
 * walk can't vouch for. json2mod then checks the MOD's rows against the walk
 * (compareFlow) and drops more where they part (flowLoops). Returns { walk,
 * starts (chunkStarts per pattern), need: Map pattern -> Set "row:channel"
 * of the E60s to add, off: Map pattern -> Set "row:channel" of dropped SBx,
 * dropped (the `off` Map) }.
 */
export function loopPlan(song, dropped = new Map()) {
  const sbx = (p, r, c) => {
    const fx = song.patterns[p].channels[c]?.[r]?.fx;
    return fx?.[0] === 'S' && /^Sb[1-9a-f]$/i.test(fx) && !dropped.has(`${p}:${r}:${c}`);
  };
  for (;;) {
    const walk = itPath(song, new Set(dropped.keys()));
    let added = false;
    const drop = (k, why) => { if (!dropped.has(k)) { dropped.set(k, why); added = true; } };
    for (const [k, why] of walk.unsure) drop(k, why);
    if (walk.loop == null) for (const j of walk.jumps) drop(`${j.p}:${j.row}:${j.c}`, `pattern loop (SBx) in ${loopName(`${j.p}:${j.row}:${j.c}`)}: dropped (the song does not repeat within ${walk.rows.length} rows)`);
    // (a target past the pattern leaves it: no E60 can say so, compareFlow judges the MOD's jump)
    const live = walk.jumps.filter((j) => !dropped.has(`${j.p}:${j.row}:${j.c}`) && j.target < song.patterns[j.p].rows);
    // Where ProTracker's E60 goes for a jump: the start and an SB0 need none
    // (ProTracker starts at row 0 too, and an SB0 is written as E60); a target
    // a finished loop set goes on the row after it, where IT went on to, else
    // on the target row in the jump's own pattern.
    const e60 = (j) => j.from == null || j.from === 'sb0' ? null
      : j.from.on && j.from.row < song.patterns[j.from.p].rows ? [j.from.p, j.from.row, j.c] : [j.p, j.target, j.c];
    for (const j of live) {
      const k = `${j.p}:${j.row}:${j.c}`, e = e60(j);
      if (Math.abs(j.row - j.target) >= 64) drop(k, `pattern loop (SBx) over 64 rows: dropped (a MOD pattern holds 64; ${loopName(k)})`);
      else if (e && (`${e[0]}:${e[1]}:${e[2]}` === k || sbx(...e)))
        drop(k, `pattern loop (SBx) starting on its own row or on another loop's row: dropped (ProTracker needs its E60 in that cell; ${loopName(k)})`);
    }
    if (added) continue;
    const spans = song.patterns.map(() => []);
    for (const j of live) spans[j.p].push([j.row, j.target]);
    const starts = song.patterns.map((p, i) => chunkStarts(p, spans[i]));
    for (const j of live) {
      const k = `${j.p}:${j.row}:${j.c}`, s = starts[j.p], ch = chunkAt(s, j.row), end = s[ch + 1] ?? song.patterns[j.p].rows;
      if (ch !== chunkAt(s, j.target)) drop(k, `pattern loop (SBx) over 64 rows: dropped (a MOD pattern holds 64; ${loopName(k)})`);
      else if (j.row === end - 1 && end - s[ch] < 64)
        drop(k, `pattern loop (SBx) on the last row of a MOD pattern shorter than 64 rows: dropped (its D00 would leave the loop; ${loopName(k)})`);
    }
    if (added) continue;
    const need = new Map(), off = new Map();
    const at = (m, p) => m.get(p) ?? m.set(p, new Set()).get(p);
    for (const j of live) { const e = e60(j); if (e) at(need, e[0]).add(`${e[1]}:${e[2]}`); }
    for (const k of dropped.keys()) { const [p, r, c] = k.split(':'); at(off, Number(p)).add(`${r}:${c}`); }
    return { walk, starts, need, off, dropped };
  }
}

/**
 * Whether ProTracker plays the converted rows as IT does: the MOD's rows
 * (mod-check's modPath of { patterns, orders, songlen }) mapped back to IT
 * orders and rows, against the walk's, with their passes, through both
 * songs' repeats. `orderMap` and `starts` place the IT rows in the MOD (a
 * delay on the last row of a short MOD pattern is dropped: one pass).
 * Two sequences that repeat agree for ever once they agree for the longer
 * lead-in and both periods. Returns null, or { index, it, mod } where they
 * first part (mod null: a row past its MOD pattern's end).
 */
export function compareFlow(walk, mp, song, orderMap, starts) {
  const back = [];
  song.order.forEach((p, i) => starts[p].forEach((b, k) =>
    (back[orderMap[i] + k] = { o: i, b, len: (starts[p][k + 1] ?? song.patterns[p].rows) - b })));
  const expect = ([o, r, n]) => {
    const s = starts[song.order[o]], k = chunkAt(s, r), end = s[k + 1] ?? song.patterns[song.order[o]].rows;
    return [o, r, r === end - 1 && end - s[k] < 64 ? 1 : n];
  };
  const got = ([m, r, n]) => (back[m] && r < back[m].len ? [back[m].o, back[m].b + r, n] : null);
  const nth = (rows, loop, i) => rows[i < rows.length ? i : loop + (i - loop) % (rows.length - loop)];
  const total = Math.max(walk.loop, mp.loop) + (walk.rows.length - walk.loop) + (mp.rows.length - mp.loop);
  for (let i = 0; i < total; i++) {
    const it = expect(nth(walk.rows, walk.loop, i)), mod = got(nth(mp.rows, mp.loop, i));
    if (!mod || mod.some((v, j) => v !== it[j])) return { index: i, it, mod };
  }
  return null;
}

/**
 * The loops to drop where the MOD's rows part from IT's at `diff`
 * (compareFlow): the jumping loops of the patterns around it, else every
 * loop that jumps. Returns [key, warning] pairs; none when no loop is to
 * blame.
 */
export function flowLoops(song, plan, diff) {
  const { rows, loop } = plan.walk, nth = (i) => rows[i < rows.length ? i : loop + (i - loop) % (rows.length - loop)];
  const near = new Set([diff.index - 1, diff.index].filter((i) => i >= 0).map((i) => song.order[nth(i)[0]]));
  const live = plan.walk.jumps.filter((j) => !plan.dropped.has(`${j.p}:${j.row}:${j.c}`));
  const pick = live.some((j) => near.has(j.p)) ? live.filter((j) => near.has(j.p)) : live;
  const where = diff.mod ? `order ${diff.mod[0]} row ${diff.mod[1]}` : 'a row past its MOD pattern';
  return [...new Set(pick.map((j) => `${j.p}:${j.row}:${j.c}`))].map((k) => [k,
    `pattern loop (SBx) in ${loopName(k)}: dropped, ProTracker can't follow IT's loops there (the MOD would play ${where} where IT plays order ${diff.it[0]} row ${diff.it[1]})`]);
}

/** The rows in play order along playbackPath: { rows: [[order, row]], loop: the index the song repeats from }. */
export function playRows(song) {
  const { path, loopTo } = playbackPath(song), rows = [];
  let loop = 0;
  path.forEach(({ order, entryRow, exitRow }, k) => {
    if (k === loopTo) loop = rows.length;
    for (let r = entryRow; r <= exitRow; r++) rows.push([order, r]);
  });
  return { rows, loop };
}

/**
 * The order entries in the sequence they play. Each order leaves by its first
 * jump or break at or after the row it was entered at (on a row with several,
 * the rightmost channel's wins, as in IT; Bxx past the order list ends the
 * song, which starts again at order 0), or falls through to the next; the
 * last order wraps to 0. An order can appear again with another entry row. Returns
 * { path: [{ order, entryRow, exitRow }], loopTo }, where exitRow is the last
 * row that plays and loopTo is the index in `path` the song repeats from.
 */
export function playbackPath(song) {
  const n = song.order.length, path = [], seen = new Map();
  let at = 0, row = 0;
  while (!seen.has(`${at}:${row}`)) {
    seen.set(`${at}:${row}`, path.length);
    const pat = song.patterns[song.order[at]], entry = { order: at, entryRow: row, exitRow: pat.rows - 1 };
    path.push(entry);
    let next = at + 1, nextRow = 0;
    for (let r = row; r < pat.rows; r++) {
      const fx = pat.channels.map((ch) => ch[r]?.fx).filter(Boolean);
      const b = fx.findLast((f) => f[0] === 'B'), c = fx.findLast((f) => f[0] === 'C');
      const jump = b ? Math.min(parseInt(b.slice(1), 16), n) : null;
      if (jump == null && !c) continue;
      next = jump ?? at + 1;
      nextRow = c ? parseInt(c.slice(1), 16) : 0;
      entry.exitRow = r;
      break;
    }
    at = next % n;
    row = nextRow < song.patterns[song.order[at]].rows ? nextRow : 0;
  }
  return { path, loopTo: seen.get(`${at}:${row}`) };
}

/**
 * Merge the channel states an order entry can be reached with ({ state,
 * ticks } each): a field all of them agree on is kept, any other is unknown.
 */
// The effect memories a recall (a zero parameter) reads, for mergeStates.
// (and a pending instrument: a visit without one and a visit with one leave it unknown, not none;
// and whether the channel has played, which decides the volume a pending instrument starts at)
const MEMORY = ['J', 'G', 'EF', 'D', 'O', 'Q', 'S', 'Hx', 'Hy', 'vcol', 'pending', 'played'];
export function mergeStates(list) {
  const width = Math.max(...list.map((x) => x.state.length));
  const state = Array.from({ length: width }, (_, c) => {
    const sts = list.map((x) => x.state[c] || {}), st = {};
    for (const k of new Set(sts.flatMap(Object.keys))) {
      // a vibrato's last period may still sound if either visit left one
      if (k === 'vibOff') { st[k] = sts.some((o) => o[k]); continue; }
      const v = JSON.stringify(sts[0][k]);
      if (sts.every((o) => JSON.stringify(o[k]) === v)) st[k] = structuredClone(sts[0][k]);
      // cut on some visits (^^ or SCx), and on others not or otherwise: unknown, never "not cut"
      else if (k === 'cut') { if (sts.some((o) => o.cut)) st.cut = UNKNOWN; }
      // an effect memory the visits disagree on is unknown, not unset (0): a recall warns
      else if (MEMORY.includes(k)) st[k] = UNKNOWN;
    }
    return st;
  });
  return { state, ticks: list.every((x) => x.ticks === list[0].ticks) ? list[0].ticks : null };
}

/**
 * Convert one IT pattern with per-channel `state` (mutated). `ctx` has
 * samples (MOD plans: off, ratio, volume, itVolume), copies and sel (the
 * copy each cell plays: noteUsage, mod-copies.js), ticks (current speed,
 * mutated), orderMap (IT order -> MOD order, one extra entry for the end),
 * orderLength, patternRows(order), starts(order) (chunkStarts), at (this IT
 * order), row0 ({speed, tempo} to set on row 0, or null), entryRow (the row
 * playback enters at), meet(row, state) (optional: a merged { state, ticks }
 * to go on with from that row, where another visit of the order joins this
 * one), loopPlan(order) (optional: { need, off }, loopPlan's E60s to add and
 * SBx to drop in that order's pattern, as Sets of "row:channel") and
 * warn(message). Returns rows of 4 cells { period, sample, cmd,
 * param } with song-wide effects placed, and sets ctx.played to the [first,
 * last] rows this visit plays; `state` ends as playback leaves the pattern.
 */
export function convertPattern(p, state, ctx) {
  const rows = [], say = ctx.warn, quiet = () => {};
  let saved = null;
  // Entered at a later row (a break to row R): rows before it never play on
  // this visit, so they are converted quietly with a throwaway state (another
  // visit that plays them writes its own: json2mod), and the incoming state
  // applies from row R. Rows after the exit are quiet too.
  const entryRow = ctx.entryRow || 0, entry = entryRow ? { state: structuredClone(state), ticks: ctx.ticks } : null;
  ctx.loops = ctx.loopPlan?.(ctx.at) ?? { need: new Set(), off: new Set() };   // loopPlan, for this order's pattern
  for (let r = 0; r < p.rows; r++) {
    if (entry && r === entryRow) { state.splice(0, state.length, ...entry.state); ctx.ticks = entry.ticks; }
    const plays = r >= entryRow && !saved;
    ctx.warn = plays ? say : quiet;
    const met = plays && ctx.meet?.(r, state);
    if (met) { state.splice(0, state.length, ...met.state); if (met.ticks) ctx.ticks = met.ticks; }
    ctx.repeat = 1;
    ctx.delay = false;
    let leaves = false;
    for (let c = 0; c < 4; c++) {
      const fx = p.channels[c]?.[r]?.fx;
      if (!fx) continue;
      const P = parseInt(fx.slice(1), 16);
      if (fx[0] === 'A' && P) ctx.ticks = Math.min(P, 31);
      if (fx[0] === 'B' || fx[0] === 'C') leaves = true;
      const a = fx[0] === 'S' ? P || state[c]?.S || 0 : 0;          // S00 recalls the last Sxy
      // SEx plays the row x more times; IT takes the leftmost SEx on a row (SE0 too)
      if (a >> 4 === 0xe && !ctx.delay) { ctx.repeat = 1 + (a & 15); ctx.delay = true; }
    }
    // A row delay beside a jump or break (the D00 ending a short MOD pattern
    // too): ProTracker leaves after the first pass and spends the delay on the
    // row it lands on, whose own cells never play. Never write EEx there.
    const ks = ctx.starts(ctx.at), k = chunkAt(ks, r), end = ks[k + 1] ?? p.rows;
    if (ctx.repeat > 1 && (leaves || (r === end - 1 && end - ks[k] < 64))) {
      ctx.warn('pattern delay (SEx) on a row with a jump or break (or the D00 ending a MOD pattern shorter than 64 rows): ' +
        `dropped, the row plays once (ProTracker would skip the row after it; order ${ctx.at} row ${r})`);
      ctx.repeat = 1;
    }
    if (ctx.repeat === 1) ctx.delay = false;
    const row = { speed: null, tempo: null, jump: null, brk: null, delay: null };
    const cells = [];
    for (let c = 0; c < 4; c++) cells.push(convertCell(p.channels[c]?.[r], state[c] ??= {}, ctx, row, r, c));
    // a loop target no SB0 wrote (IT moves it after a finished loop): ProTracker needs its E60
    cells.forEach((cell, c) => {
      if (!ctx.loops.need.has(`${r}:${c}`) || (cell.cmd === 0xe && cell.param === 0x60)) return;
      if (cell.cmd || cell.param) {
        ctx.warn(`pattern loop start after a finished loop (IT's implicit SB0): E60 replaces a ${hex(cell.cmd)}xx (${VICTIM[cost(cell)]})`);
        evict(cell, state[c]);
      }
      [cell.cmd, cell.param] = [0xe, 0x60];
    });
    const g = rowGlobals(row, p, r, ctx);
    // a short chunk's own D00 would advance the order past a loop ending on its
    // last row (chunkStarts moves the split where the loops allow it)
    const loops = cells.filter((c) => c.cmd === 0xe && c.param >> 4 === 6 && c.param & 15);
    if (row.jump == null && row.brk == null && g.some((x) => x[0] === 'break'))
      for (const c of loops) {
        ctx.warn('pattern loop (SBx) on the last row of a MOD pattern shorter than 64 rows: dropped (its D00 would leave the loop)');
        c.cmd = c.param = 0;
      }
    else if (loops.length && (row.jump != null || row.brk != null))
      ctx.warn('pattern loop (SBx) with a jump or break on its row: ProTracker leaves at once, to row 0 of the next order while the loop jumps back');
    placeGlobals(cells, g, state, ctx.warn);
    if (cells.some((c) => c.cmd === 0xe && c.param >> 4 === 6 && c.param & 15) && cells.some((c) => c.cmd === 0xe && c.param >> 4 === 0xe))
      ctx.warn('pattern loop (SBx) with a pattern delay (SEx) on its row: ProTracker counts the loop down on each repeat, and one that runs out on a repeat goes on at its first row + 1');
    // pitch moves only for the effects that made it into the final cells
    cells.forEach((c, i) => { if (c.next) Object.assign(state[i], c.next); delete c.next; delete c.cutWas; });
    // after a vibrato the channel sounds its last vibrato period until a note
    // or an effect that sets the period again (mt_pernop: 0-8, A, E1x, E2x)
    cells.forEach((c, i) => {
      if (c.cmd === 0x4 || c.cmd === 0x6) state[i].vibOff = true;
      else if ((c.period && c.cmd !== 0x3 && c.cmd !== 0x5) || c.cmd <= 0x8 || c.cmd === 0xa ||
        (c.cmd === 0xe && [1, 2, 0xa, 0xb].includes(c.param >> 4))) state[i].vibOff = false;
    });
    rows.push(cells);
    // Rows after a jump or break never play from here: convert them, but do
    // not let them change the state the next order starts with.
    if ((row.jump != null || row.brk != null) && !saved && r >= entryRow) {
      saved = { state: structuredClone(state), ticks: ctx.ticks, row: r };
    }
  }
  ctx.warn = say;
  ctx.played = [entryRow, saved ? saved.row : p.rows - 1];
  if (saved) { state.splice(0, state.length, ...saved.state); ctx.ticks = saved.ticks; }
  return rows;
}

// The row's song-wide effects in placement order: jump, speed, tempo, pattern delay, break.
function rowGlobals(row, p, r, ctx) {
  const g = [];
  if (r === 0 && ctx.row0) {
    if (row.speed == null) row.speed = ctx.row0.speed;
    if (row.tempo == null) row.tempo = ctx.row0.tempo;
  }
  let jump = null, brk = null;
  if (row.jump != null || row.brk != null) {
    const to = (row.jump ?? ctx.at + 1) % ctx.orderLength;    // a break on the last order restarts the song
    let at = row.brk ?? 0;
    if (at >= ctx.patternRows(to)) { ctx.warn(`pattern break to row ${at}, past the end of its pattern: row 0`); at = 0; }
    const into = ctx.starts(to), k = chunkAt(into, at), local = at - into[k];
    const dest = ctx.orderMap[to] + k, here = ctx.orderMap[ctx.at] + chunkAt(ctx.starts(ctx.at), r);
    if (dest === here + 1) brk = bcd(local);
    else { jump = dest; if (local) brk = bcd(local); }
  } else {
    // a chunk shorter than 64 rows ends early
    const starts = ctx.starts(ctx.at), k = chunkAt(starts, r), end = starts[k + 1] ?? p.rows;
    if (r === end - 1 && end - starts[k] < 64) brk = 0;
  }
  if (jump != null) g.push(['jump', 0xb, jump]);
  if (row.speed != null) g.push(['speed', 0xf, row.speed]);
  if (row.tempo != null) g.push(['tempo', 0xf, row.tempo]);
  if (row.delay != null) g.push(['delay', 0xe, 0xe0 | row.delay]);
  if (brk != null) g.push(['break', 0xd, brk]);
  if (g.length > 4) {
    ctx.warn('five song-wide effects on one row: pattern delay dropped');
    g.splice(g.findIndex((x) => x[0] === 'delay'), 1);
  }
  return g;
}

// Which effect a song-wide one replaces when a row has no free slot: the one
// whose loss matters least (a later channel on a tie).
const VICTIM = ['volume step', 'effect continuing a note', 'note volume', 'effect', 'note cut', 'pattern loop'];
const isCutCmd = (c) => (c.cmd === 0xc && c.param === 0) || (c.cmd === 0xe && c.param >> 4 === 0xc);
function cost(c) {
  if (c.cmd === 0xe && c.param >> 4 === 6) return 5;
  if (isCutCmd(c)) return 4;
  if (c.cmd === 0xc) return c.period ? 2 : 0;
  if (!c.period && [0x0, 0x4, 0xa].includes(c.cmd)) return 1;
  return 3;
}
const isVolumeCmd = ([cmd, param]) => cmd === 0xc || cmd === 0xa || (cmd === 0xe && [0xa, 0xb].includes(param >> 4));

function placeGlobals(cells, g, state, warn) {
  if (!g.length) return;
  const idx = [0, 1, 2, 3];
  // A cell with no note on a channel a vibrato left (or still moves) is what
  // sets the period back (mt_pernop): a song-wide effect there holds the
  // vibrato's last period for the row. So: free cells that strand nothing,
  // then a volume step or a continuing effect that strands nothing, then a
  // free stranding cell, and only then the rest by cost.
  const free = (i) => !cells[i].cmd && !cells[i].param;
  const strands = (i) => !cells[i].period && (!!state[i]?.vibOff || cells[i].cmd === 0x4 || cells[i].cmd === 0x6);
  const rank = (i) => {
    const k = free(i) ? -1 : cost(cells[i]);
    if (!strands(i)) return k <= 1 ? k + 1 : k + 3;
    return k < 0 ? 3 : k + 4;
  };
  const taken = idx.filter((i) => rank(i) === 0).slice(0, g.length);
  const rest = idx.filter((i) => !taken.includes(i)).sort((a, b) => rank(a) - rank(b) || (free(a) && free(b) ? a - b : b - a));
  while (taken.length < g.length) {
    const i = rest.shift(), c = cells[i];
    if (free(i)) { taken.push(i); continue; }
    warn(`no free effect slot for a song-wide effect; replaced a ${hex(c.cmd)}xx (${VICTIM[cost(c)]})`);
    evict(c, state[i]);
    taken.push(i);
  }
  taken.sort((a, b) => a - b).forEach((i, k) => { cells[i].cmd = g[k][1]; cells[i].param = g[k][2]; });
}

// A cell's effect is about to be replaced: what it did to the channel never happens.
function evict(c, st) {
  if (isVolumeCmd([c.cmd, c.param]) || isCutCmd(c)) st.vol = undefined;
  // the cut never happens: the channel is as it was before it (an unknown cut stays unknown)
  if (isCutCmd(c)) st.cut = Object.hasOwn(c, 'cutWas') ? c.cutWas : false;
  c.next = null;                                  // its pitch change never happens
  if (c.cmd === 0x3 && c.period) st.period = c.period;   // without 3xx the note triggers outright
}

// Volume after a MOD command (or the MOD equivalent of an IT one). A row
// replayed by a pattern delay leaves slides unknown.
function applyVol(v, op, ticks, repeat = 1) {
  if (!op) return v;
  if (op === UNKNOWN) return undefined;
  const [cmd, p] = op;
  if (cmd === 0xc) return Math.min(64, p);
  if (v == null || (repeat > 1 && isVolumeCmd(op))) return undefined;
  if (cmd === 0xa) return clamp(p >> 4 ? v + (p >> 4) * (ticks - 1) : v - (p & 15) * (ticks - 1), 0, 64);
  if (cmd === 0xe && p >> 4 === 0xa) return Math.min(64, v + (p & 15));
  if (cmd === 0xe && p >> 4 === 0xb) return Math.max(0, v - (p & 15));
  if (cmd === 0xe && p >> 4 === 0xc) return (p & 15) < ticks ? 0 : v;
  return v;
}

// A note delay (SDx, or S00 recalling one from `mem`) at or past `ticks`, the speed in force on
// its row: IT never plays the delayed note, instrument or volume.
export function neverFires(e, mem, ticks) {
  if (e?.fx?.[0] !== 'S' || (e.note == null && e.instrument == null && !e.vol)) return false;
  const a = parseInt(e.fx.slice(1), 16) || (mem === UNKNOWN ? 0 : mem || 0);
  return a >> 4 === 0xd && ((a & 15) || 1) >= ticks;
}

function convertCell(e, st, ctx, row, r, c) {
  const cell = { period: 0, sample: 0, cmd: 0, param: 0 };
  if (!e) return cell;
  // Such a delay leaves the cell empty: ProTracker's sample number would set the volume on
  // tick 0 (waking a cut voice) and its note would change the channel. Its Sxy memory counts,
  // and so does its instrument: IT (libopenmpt) keeps it pending, through ^^, SCx and pattern
  // ends, for the next note with none, which plays that sample at the channel's volume (no
  // reset to the sample's default); an instrument that does play first replaces it.
  // Almost always a mistake, so it is always said.
  if (neverFires(e, st.S, ctx.ticks)) {
    const P = parseInt(e.fx.slice(1), 16);
    if (P) st.S = P;
    if (e.instrument != null) st.pending = e.instrument;
    ctx.warn(`note delay ${e.fx} at or past the speed (${ctx.ticks}) on order ${ctx.at} row ${r} channel ${c + 1}: IT never plays its event` +
      (e.instrument != null ? '; the next note with no instrument takes its instrument' : ''));
    return cell;
  }
  const { warn, ticks } = ctx, repeat = ctx.repeat || 1;
  let pend = false;
  if (e.instrument != null) delete st.pending;
  else if (isNote(e.note) && st.pending != null) {
    if (st.pending === UNKNOWN)
      warn('note after an instrument whose note delay never plays, on one visit reaching it and not on another: it plays the channel\'s sample (one MOD cell for both)');
    else { e = { ...e, instrument: st.pending }; pend = true; }   // the cell gives that sample
    delete st.pending;
  }
  const noteRow = isNote(e.note), wasCut = st.cut;
  if (e.note === '==') warn('note-off (==) has no MOD equivalent; ignored as in IT sample mode');
  // the copy this cell plays (mod-copies.js), as noteUsage found it along the
  // song's path; a row that never plays chooses from the state it is given
  const copy = ctx.copies?.get(`${ctx.at}:${r}:${c}`), before = st.inst, volBefore = st.vol;
  let given = false, again = false;
  if (copy != null && e.instrument == null && noteRow && (copy !== st.inst || ctx.give?.has(`${ctx.at}:${r}:${c}`))) {
    given = true;
    // a note with no instrument whose event plays another copy: the MOD cell
    // gives that copy (and its default volume, set back below if IT's differs)
    st.inst = copy;
    cell.sample = copy + 1;
    st.vol = ctx.samples[copy].volume;
  }
  if (e.instrument != null) {
    st.inst = copy ?? (ctx.sel ? ctx.sel.select(st, e) : e.instrument);
    // IT: a sample number resets the channel volume; a pending one keeps it, unless the
    // channel has had no note or instrument yet: then it takes that sample's default
    if (!pend || !st.played) st.itVol = ctx.samples[st.inst].itVolume;
    else if (st.played === UNKNOWN) {
      // (the song's start and its repeat, say): written at the sample's default, as the first visit plays it
      if (st.itVol !== ctx.samples[st.inst].itVolume)
        warn('note taking a pending instrument on a channel that has played on one visit reaching it and not on another: written at the sample\'s default volume, which a visit after a note may not keep');
      st.itVol = ctx.samples[st.inst].itVolume;
    }
    if (!pend) st.played = true;
    // With no note, IT starts the sample again at the channel's note when the
    // sample changes, or after SCx (which stops the voice but keeps its note,
    // unlike ^^), at the note's own pitch even after a slide. A MOD sample
    // number alone would play the new sample at the old one's period, or
    // nothing after ECx: the cell gives the note too.
    const sel = ctx.sel, other = before != null && (sel ? sel.origin[before] !== sel.origin[st.inst] : before !== st.inst);
    again = !noteRow && st.note != null && before != null && (st.cut === 'sc' || (st.cut === false && other));
    if (noteRow || !st.cut || again) {                // MOD too, but that would revive a cut voice
      cell.sample = st.inst + 1;
      st.vol = ctx.samples[st.inst].volume;
    } else if (st.cut === UNKNOWN)
      warn('instrument with no note on a channel cut on one visit reaching it and not (or otherwise) on another: its sample number is left out (it would bring a cut voice back)');
    if (again) {
      const m = st.note - ctx.samples[st.inst].off;
      if (m < 0 || m > TOP_NOTE) warn(`instrument with no note: the note it plays again is outside the MOD range for sample ${st.inst + 1}: clamped`);
      cell.period = st.period = st.target = PERIODS[clamp(m, 0, TOP_NOTE)];
      st.cut = false;
    }
  }
  let restart = false;
  if (noteRow) {
    if (st.inst == null) warn('note without any sample yet: dropped');
    else {
      const plan = ctx.samples[st.inst];
      if (st.cut !== false && !cell.sample) {         // after a (possible) cut a MOD note needs its sample again
        cell.sample = st.inst + 1;
        st.vol = plan.volume;
        restart = true;
      }
      st.note = noteNumber(e.note);
      const m = st.note - plan.off;
      if (m < 0 || m > TOP_NOTE) warn(`note ${e.note} outside the MOD range for sample ${st.inst + 1}: clamped`);
      cell.period = PERIODS[clamp(m, 0, TOP_NOTE)];
      st.target = cell.period;
      // a glide onto another sample would glide in the old sample's periods
      const switched = e.fx?.[0] === 'G' && before != null && st.inst !== before;
      if (switched) warn('glide onto another sample: the note is played outright');
      if (e.fx?.[0] !== 'G' || st.cut || !st.period || switched) st.period = cell.period;
      if (switched) st.switched = true;
      st.cut = false;
      st.played = true;
    }
  }
  const volOp = e.vol ? volumeColumn(e.vol, st, warn) : null;
  let fx = e.fx ? effect(e.fx, st, ctx, row, r, c) : { out: null, itVol: null };
  // IT starts a cut voice's note outright; a MOD 3xx would glide from the old pitch
  if (noteRow && (wasCut || st.switched) && e.fx?.[0] === 'G') fx = { out: null, itVol: null };
  // beside the note an instrument starts again, 3xx would make it a glide target
  if (again && e.fx?.[0] === 'G') { warn('glide on an instrument with no note that starts its sample again: dropped'); fx = { out: null, itVol: null }; }
  delete st.switched;
  if (e.note === '^^') {
    if (fx.out) warn(`effect ${e.fx[0]} on a note-cut row: dropped`);
    [cell.cmd, cell.param] = [0xc, 0];
    cell.cutWas = st.cut;
    st.cut = true;
    st.vol = 0;
    st.itVol = applyVol(applyVol(st.itVol, volOp, ticks, repeat), fx.itVol, ticks, repeat);
    return cell;
  }
  let vol = null;
  // a copy given for a note with no instrument resets the MOD volume, so a
  // relative volume-column step must become the volume IT reaches
  let relOp = volOp;
  // (so must a note taking a pending instrument, whose sample number sets the MOD to that
  // sample's default while IT keeps the channel's volume, where the two differ)
  if (given && volOp && volOp[0] !== 0xc) {
    const fine = volOp[0] === 0xe && (volOp[1] >> 4 === 0xa || volOp[1] >> 4 === 0xb);
    const to = fine && st.itVol != null ? applyVol(st.itVol, volOp, ticks, repeat) : null;
    if (to != null) relOp = [0xc, to];
    else { warn('volume-column slide on a note given its copy: written as the volume before it'); relOp = st.itVol != null ? [0xc, st.itVol] : null; }
  } else if (pend && st.itVol !== st.vol && volOp && volOp[0] !== 0xc) {
    // a fine step is exact; a slide is written as the volume it reaches at the row's end
    const fine = volOp[0] === 0xe && (volOp[1] >> 4 === 0xa || volOp[1] >> 4 === 0xb);
    const to = st.itVol != null ? applyVol(st.itVol, volOp, ticks, repeat) : null;
    if (!fine || to == null) warn(`volume-column slide on a note taking a pending instrument: written as the volume ${to == null ? 'before it' : 'it reaches'} (its sample number resets the MOD volume)`);
    relOp = to != null ? [0xc, to] : st.itVol != null ? [0xc, st.itVol] : null;
  }
  if (relOp && !st.cut && !(relOp[0] === 0xc && relOp[1] === st.vol)) vol = relOp;
  else if (relOp && st.cut === UNKNOWN) warn('volume on a channel cut on one visit reaching it and not on another: left out (it would bring a cut voice back)');
  if (!volOp && cell.sample) {                        // the MOD reset to its default; IT has its own volume
    if (st.itVol == null) { if (restart) warn('note after a cut restarts at the sample default (its IT volume is unknown here)'); }
    else if (st.itVol !== st.vol) vol = [0xc, st.itVol];
  }
  const cut = fx.out && fx.out[0] === 0xe && fx.out[1] >> 4 === 0xc;
  let pick = vol || fx.out;
  // a note taking a pending instrument: its volume and a volume slide make one Cxx, exact for a
  // fine slide (DxF, DFy), the volume a slide reaches at the row's end otherwise
  const fineFx = fx.out && fx.out[0] === 0xe && (fx.out[1] >> 4 === 0xa || fx.out[1] >> 4 === 0xb);
  const slideFx = fx.out && fx.out[0] === 0xa && Array.isArray(fx.itVol) && fx.itVol[0] === 0xa;
  if (pend && vol?.[0] === 0xc && (fineFx || slideFx) && repeat === 1) {
    if (slideFx) warn(`volume slide ${e.fx} on a note taking a pending instrument: written as the volume it reaches (its sample number resets the MOD volume)`);
    pick = [0xc, applyVol(vol[1], fx.out, ticks)];
  } else if (vol && fx.out) {
    const volWins = noteRow && !cut;
    pick = volWins ? vol : fx.out;
    warn(volWins ? `effect ${e.fx[0]} dropped for the note volume` : noteRow ? 'note volume dropped for a note cut (SCx)' : `volume dropped for effect ${e.fx[0]}`);
  }
  if (pick && st.cut && isVolumeCmd(pick)) {             // would bring a cut loop back
    if (st.cut === UNKNOWN) warn('volume on a channel cut on one visit reaching it and not on another: left out (it would bring a cut voice back)');
    pick = null;
  }
  // ptplayer keeps a vibrato's last period through a Cxx row (mt_volchange on
  // tick 0, mt_nop after), so after a vibrato a volume is reached by a fine
  // volume slide or a volume slide, which write the period back (set_pervol)
  if (pick && pick[0] === 0xc && pick[1] && !cell.period && st.vibOff) {
    // a pattern delay runs the slide on every tick of each repeat
    const d = st.vol == null ? null : pick[1] - st.vol, moves = ticks * repeat - 1;
    if (d != null && Math.abs(d) <= 15 && repeat === 1) pick = d >= 0 ? [0xe, 0xa0 | d] : [0xe, 0xb0 | -d];
    else if (d != null && moves > 0) {
      const step = clamp(Math.round(d / moves), -15, 15);
      if (step * moves !== d) warn('volume after a vibrato reached by a slide, not exactly (ptplayer keeps the vibrato\'s last period through Cxx)');
      pick = step > 0 ? [0xa, step << 4] : step < 0 ? [0xa, -step] : [0x0, 0x0];
    } else warn('Cxx after a vibrato keeps its last period for a row (the volume before it is unknown here)');
  }
  // A delayed note (SDx -> EDx) with a sample number: ProTracker sets the
  // sample's volume on tick 0, so the voice before it sounds at that volume
  // until the note; IT changes nothing until then.
  // (an instrument with no note that starts its sample again is such a note too)
  if (pick && pick === fx.out && pick[0] === 0xe && pick[1] >> 4 === 0xd && (pick[1] & 15) < ticks && (noteRow || again) && cell.sample && before != null) {
    if (wasCut) {
      // a cut voice would come back: the note plays on tick 0 instead
      warn('note delay (SDx) after a cut: dropped, the note plays on the row\'s first tick (ProTracker\'s sample number would bring the cut voice back until the note)');
      pick = null;
    } else if (wasCut === false && !given && st.inst === before && volBefore === st.vol) cell.sample = 0;   // no volume change: the note alone
    else if (volBefore !== st.vol)
      warn('note delay (SDx) with a sample number: ProTracker sets its volume on tick 0, so the voice before it changes volume early');
  }
  if (pick) [cell.cmd, cell.param] = pick;
  if (pick && pick === fx.out && fx.period !== undefined) cell.next = { period: fx.period };
  if (noteRow && e.fx?.[0] === 'G' && pick !== fx.out) st.period = cell.period;   // no 3xx: the note triggers outright
  st.itVol = applyVol(applyVol(st.itVol, volOp, ticks, repeat), fx.itVol, ticks, repeat);
  st.vol = applyVol(st.vol, pick, ticks, repeat);
  // SCx stops the IT voice but keeps its note (an instrument alone starts it again), unlike ^^
  // (a voice that may have been cut by ^^ stays a ^^ cut)
  // (an unknown cut, ^^ on one visit and not on another, stays unknown: SCx keeps either as it was)
  if (cut && pick === fx.out && (pick[1] & 15) < ticks) {
    cell.cutWas = st.cut;
    st.cut = st.cut === UNKNOWN ? UNKNOWN : st.cut === false || st.cut === 'sc' ? 'sc' : true;
  }
  return cell;
}

const RECALL = 'it recalls a parameter that differs between the visits reaching this row';
// The volume column as the equivalent MOD command (IT meaning, memory resolved).
function volumeColumn(v, st, warn) {
  const k = v[0], x = Number(v.slice(1));
  if (k === 'v') return [0xc, x];
  if (k === 'p') { warn('panning (pNN) dropped: Paula channels are hard left/right'); return null; }
  if ('abcd'.includes(k)) {                           // the four slides share one memory in IT
    if (x) st.vcol = x;
    if (st.vcol === UNKNOWN) { warn(`volume-column ${k}0 dropped: ${RECALL}`); return null; }
    const a = x || st.vcol;
    if (!a) return null;
    return k === 'a' ? [0xe, 0xa0 | a] : k === 'b' ? [0xe, 0xb0 | a] : [0xa, k === 'c' ? a << 4 : a];
  }
  warn(`volume-column ${k} dropped`);
  return null;
}

// Period change for a slide of `units` sixteenths of a semitone at period p.
const slide = (p, units, up) => Math.max(1, Math.round(Math.abs(p - p * 2 ** ((up ? -units : units) / 192))));

/**
 * One IT effect -> { out: MOD [cmd, param] or null, itVol: its effect on the
 * IT channel volume (a MOD-equivalent command, UNKNOWN or null), period: the
 * playing period after the row if `out` survives }. Song-wide effects are
 * recorded in `row` instead.
 */
function effect(fx, st, ctx, row, r, c) {
  const L = fx[0], P = parseInt(fx.slice(1), 16), x = P >> 4, y = P & 15, { warn, ticks } = ctx;
  const repeat = ctx.repeat || 1, moves = (ticks - 1) * repeat;   // slide steps this row
  // The pitch is unknown when a loop is entered at different pitches (a slide
  // on a held note climbs a little more on every pass): it may already sit at
  // Paula's floor, so upward slides and vibrato are dropped there.
  const period = st.period ?? PERIODS[TOP_NOTE];
  const unknown = (what) => { warn(`${what} dropped: the pitch is unknown here (a loop enters at different pitches)`); return out(null); };
  let lost = false;                                   // a recall of an unknown memory: dropped
  const mem = (key) => {
    if (P) return (st[key] = P);
    if (st[key] !== UNKNOWN) return st[key] || 0;
    warn(`${L}00 dropped: ${RECALL}`);
    lost = true;
    if (key === 'EF' || key === 'G') st.period = undefined;   // IT's slide moves the pitch by an unknown amount
    return 0;
  };
  const out = (cmd) => ({ out: cmd, itVol: null });
  switch (L) {
    case 'J': { const a = mem('J'); return out(a ? [0x0, a] : null); }
    case 'H': {
      if (x) st.Hx = x;
      if (y) st.Hy = y;
      if (st.Hx === UNKNOWN || st.Hy === UNKNOWN) { warn(`vibrato dropped: ${RECALL}`); return out(null); }
      const speed = st.Hx || 0, depthIT = st.Hy || 0;
      if (!depthIT) return out(null);
      if (st.period == null) return unknown('vibrato');
      let depth = vibratoDepth(depthIT, period);
      const room = Math.floor((period - MIN_PERIOD) * 128 / 255);  // ptplayer: period - depth * 255 / 128 at the peak
      if (depth > room) {
        if (room < 1) { warn(`vibrato dropped: it would take Paula below period ${MIN_PERIOD}`); return out(null); }
        warn(`vibrato depth reduced to keep Paula at or above period ${MIN_PERIOD}`);
        depth = room;
      }
      return out([0x4, (speed << 4) | depth]);
    }
    case 'G': {
      const a = mem('G');
      if (!a) return out(null);
      const target = st.target ?? period, d = clamp(slide(period, a, target < period), 1, 255);
      if (!st.period) return out([0x3, d]);
      const step = d * moves;
      return { out: [0x3, d], itVol: null, period: st.period > target ? Math.max(target, st.period - step) : Math.min(target, st.period + step) };
    }
    case 'E': case 'F': {
      const a = mem('EF'), up = L === 'F';                // IT shares one memory for E and F
      if (!a) return out(null);
      if (up && st.period == null) return unknown('upward slide');
      if (a >= 0xe0) {
        const units = (a & 15) / (a >= 0xf0 ? 1 : 4);
        if (!units) return out(null);
        let fine = clamp(slide(period, units, up), 1, 15);
        if (up && period - fine * repeat < MIN_PERIOD) {   // a pattern delay may replay it
          fine = Math.floor((period - MIN_PERIOD) / repeat);
          if (fine < 1) { warn(`slide dropped at period ${MIN_PERIOD} (PAL minimum)`); return out(null); }
          warn(`slide limited at period ${MIN_PERIOD} (PAL minimum)`);
        }
        const cmd = [0xe, (up ? 0x10 : 0x20) | fine];
        return st.period ? { out: cmd, itVol: null, period: clamp(st.period + (up ? -fine : fine) * repeat, MIN_PERIOD, MAX_PERIOD) } : out(cmd);
      }
      let d = clamp(slide(period, a, up), 1, 255);
      if (up && moves > 0) {
        const room = Math.floor((period - MIN_PERIOD) / moves);
        if (d > room) {
          if (room < 1) { warn(`slide dropped at period ${MIN_PERIOD} (PAL minimum)`); return out(null); }
          warn(`slide limited at period ${MIN_PERIOD} (PAL minimum)`);
          d = room;
        }
      }
      const cmd = [up ? 0x1 : 0x2, d];
      return st.period ? { out: cmd, itVol: null, period: clamp(st.period + (up ? -d : d) * moves, MIN_PERIOD, MAX_PERIOD) } : out(cmd);
    }
    case 'D': {
      const a = mem('D'), dx = a >> 4, dy = a & 15;
      let cmd = null;
      if ((a === 0xf0 || a === 0x0f) && ticks === 1) cmd = [0xe, (a === 0xf0 ? 0xa0 : 0xb0) | 15];  // IT slides DF0/D0F on tick 0 too
      else if (a === 0xf0 || a === 0x0f) {
        // IT slides on every tick, the first too; Axy misses the first. When
        // that first step already reaches 0 (or 64), so does Cxx, on every tick.
        const up = a === 0xf0, v = st.itVol, end = up ? 64 : 0;
        if (v != null && v === st.vol && repeat === 1) {
          if (up ? v >= 64 - 15 : v <= 15) return { out: [0xc, end], itVol: [0xc, end] };
          warn(`D${fx.slice(1)}: IT also slides on the row's first tick; the MOD reaches each volume a tick later`);
          return { out: [0xa, a], itVol: [0xc, clamp(v + (up ? 15 : -15) * ticks, 0, 64)] };
        }
        warn(`D${fx.slice(1)}: IT also slides on the row's first tick, MOD does not`);
        return { out: [0xa, a], itVol: UNKNOWN };
      } else if (dy === 15 && dx) cmd = [0xe, 0xa0 | dx];
      else if (dx === 15 && dy) cmd = [0xe, 0xb0 | dy];
      else if (!dx || !dy) cmd = a ? [0xa, a] : null;
      else warn(`D${fx.slice(1)} (both nibbles set) dropped`);
      return { out: cmd, itVol: cmd || (a || lost ? UNKNOWN : null) };
    }
    case 'Q': {
      const a = mem('Q'), change = (a >> 4) % 8;
      if (lost) return { out: null, itVol: UNKNOWN };
      if (change) warn('Qxy volume change dropped (E9x has none)');
      return { out: [0xe, 0x90 | (a & 15)], itVol: change ? UNKNOWN : null };
    }
    case 'O': {
      const a = mem('O'), scaled = Math.round(a * ctx.samples[st.inst ?? 0].ratio);
      if (!scaled) return out(null);                     // 900 would recall an older offset
      if (scaled > 255) warn('sample offset past 255 x 256 bytes: clamped');
      return out([0x9, Math.min(255, scaled)]);
    }
    case 'S': {
      const a = mem('S'), sx = a >> 4, sy = a & 15;
      if (sx === 0xb) {
        if (!sy) return out([0xe, 0x60]);
        // a loop loopPlan dropped (json2mod reports it once)
        return out(ctx.loops?.off.has(`${r}:${c}`) ? null : [0xe, 0x60 | sy]);
      }
      if (sx === 0xc) return out([0xe, 0xc0 | (sy || 1)]);   // IT runs SC0/SD0 on tick 1
      if (sx === 0xd) return out([0xe, 0xd0 | (sy || 1)]);
      // song-wide: placed with the jumps and breaks; the leftmost SEx counts (convertPattern)
      if (sx === 0xe) { if (ctx.delay && row.delay == null) row.delay = sy; return out(null); }
      warn(sx === 8 ? 'panning (S8x) dropped' : `S${hex(a)} dropped`);
      return out(null);
    }
    case 'X': case 'Y': case 'P': warn(`panning (${L}xx) dropped: Paula channels are hard left/right`); return out(null);
    case 'A':
      if (P > 31) warn('speed above 31 clamped');
      if (P) row.speed = Math.min(P, 31);
      return out(null);
    case 'T': if (P >= 32) row.tempo = P; else warn('tempo slide (T0x/T1x) dropped'); return out(null);
    // past the order list IT ends the song there: a MOD player goes on at order 0, as at the song's end
    case 'B': row.jump = Math.min(P, ctx.orderLength); return out(null);
    case 'C': row.brk = P; return out(null);
    default: warn(`effect ${L} has no MOD mapping: dropped`); return out(null);
  }
}

/** Serialize converted rows into MOD pattern bodies (Uint8Array(1024) each), one from each of `starts` (chunkStarts). */
export function splitPattern(rows, starts = rows.map((_, r) => r).filter((r) => r % 64 === 0)) {
  const out = [];
  for (const [k, start] of starts.entries()) {
    const body = new Uint8Array(1024), n = (starts[k + 1] ?? rows.length) - start;
    for (let r = 0; r < n; r++) {
      rows[start + r].forEach((c, i) => {
        const o = r * 16 + i * 4;
        body[o] = (c.sample & 0xf0) | (c.period >> 8);
        body[o + 1] = c.period & 0xff;
        body[o + 2] = ((c.sample & 15) << 4) | c.cmd;
        body[o + 3] = c.param;
      });
    }
    out.push(body);
  }
  return out;
}
