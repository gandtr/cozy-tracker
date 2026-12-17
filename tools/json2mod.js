#!/usr/bin/env node
/**
 * json2mod — export a song JSON to a 4-channel ProTracker module (M.K.).
 *
 * Usage: node tools/json2mod.js songs/<song>.json [build/<song>.mod]
 *
 * The song must already be arranged for 4 channels (at most 31 samples).
 * Samples are synthesized exactly as json2it does, then resampled to signed
 * 8-bit for Paula periods (tools/mod-samples.js); patterns and effects are
 * converted by tools/mod-patterns.js. IT patterns longer than 64 rows are
 * split (every 64 rows, or where a pattern loop starts) and jump/break
 * targets renumbered. A single-cycle loop playing a wide
 * range gets ranged copies, each tuned for its notes, and in a song that opts
 * in (`modWaves`), a multi-cycle wave (a pwm or detuned lead, a choir) is
 * retuned and copied by tuning (tools/mod-copies.js).
 * The report lists every sample's mapping and everything that could not be
 * carried over; tools/mod-check.js judges the result as ptplayer plays it.
 */
import fs from 'fs';
import path from 'path';
import { resolveSample, ROOT } from './resolve-sample.js';
import { assertSong } from './validate-song.js';
import { planSample, renderSample, forwardLoops, singleCycle, PERIODS, PAL_CLOCK, TOP_NOTE, LOOP_TOL, LOOP_MAX, RESYNTH_WORK } from './mod-samples.js';
import { noteUsage, convertPattern, splitPattern, chunkStarts, playbackPath, mergeStates, usesFlow, loopPlan, compareFlow, flowLoops } from './mod-patterns.js';
import { splitLoops, worstImage, waveLoop, LIMIT_DB, SPAN, KEPT, TOL_CENTS, MAX_TOL } from './mod-copies.js';
import { parseMod, soundingPeriods, imageDb, modPath } from './mod-check.js';
import { isMain, parseCli, usageError } from './cli.js';

const text = (s, n) => Buffer.from(String(s ?? '').replace(/[^\x20-\x7e]/g, '?').slice(0, n), 'latin1');
const NOTE = (n) => ['C-', 'C#', 'D-', 'D#', 'E-', 'F-', 'F#', 'G-', 'G#', 'A-', 'A#', 'B-'][n % 12] + Math.floor(n / 12);

/**
 * Convert a validated song (samples still as JSON definitions). `samples`: the song's samples
 * already resolved, one per definition, for a caller with its own resolver (the hosted build's
 * asset samples); without it each definition is resolved from the repository (resolveSample).
 */
export function songToMod(json, { samples: given } = {}) {
  assertSong(json);
  const warnings = new Map();
  const warn = (m) => warnings.set(m, (warnings.get(m) || 0) + 1);
  if (given && given.length !== json.samples.length) throw new Error(`${given.length} resolved samples for the song's ${json.samples.length}`);
  const resolved = { ...json, samples: json.samples.map((d, i) => forwardLoops(given ? given[i] : resolveSample(d), warn)) };
  // an IT instrument (samples[i].instrument: envelopes, new-note action) plays as its bare sample
  json.samples.forEach((d, i) => d.instrument != null &&
    warn(`${resolved.samples[i].name}: IT instrument (envelopes, NNA) dropped: a MOD sample has none`));
  const width = Math.max(...resolved.patterns.map((p) => p.channels.length));
  if (width > 4) throw new Error(`song has ${width} channels; arrange it for 4 first`);
  if (resolved.samples.length > 31) throw new Error(`song has ${resolved.samples.length} samples; MOD holds 31`);
  const ticks = resolved.ticks || 6, bpm = resolved.bpm || 120;          // itwriter's defaults
  if (ticks > 31) throw new Error(`initial speed ${ticks}: MOD speeds stop at 31 (higher Fxx values set the tempo)`);

  // A whole-sample loop stops at the first length within `modLoopTol` of its
  // rate (a share of it: 0.0003 is half a cent) or at `modLoopMax` bytes: a
  // song short of chip RAM takes shorter loops, which mod-check then judges.
  // A loop whose one period is longer than modLoopMax keeps that one period.
  const loopTol = json.modLoopTol ?? LOOP_TOL, loopMax = json.modLoopMax ?? LOOP_MAX;
  // (only shorter: mod-check judges a single waveform's tuning in loops of at most LOOP_MAX bytes)
  if (!(Number.isFinite(loopTol) && loopTol > 0 && loopTol < 0.01)) throw new Error(`modLoopTol ${loopTol}: a number between 0 and 0.01`);
  if (!(Number.isInteger(loopMax) && loopMax >= 64 && loopMax <= LOOP_MAX)) throw new Error(`modLoopMax ${loopMax}: an integer from 64 to ${LOOP_MAX}`);
  if (loopTol !== LOOP_TOL || loopMax !== LOOP_MAX) warn(`loops stop within ${loopTol} of their rate or at ${loopMax} bytes (one period, where that is longer)`);

  // Ranged copies (tools/mod-copies.js), within MOD's 31 samples: if the
  // copies don't fit, the multi-cycle wave (modWaves) with the most copies is kept in
  // one retuned copy (its copies only tune it; a wider single-cycle copy also
  // images), then the spread allowed inside a copy grows to MAX_TOL, then
  // the sample with the most copies reaches two semitones further, until they
  // fit. Then, while a single-cycle loop's copy still images over LIMIT_DB, or
  // its harmonic cap at its lowest note takes more than 1% of the waveform's
  // energy beyond what its top note alone loses, its copies reach two
  // semitones less, as long as the song stays within 31 samples (merging
  // waves first).
  // Multi-cycle waves are left as they are unless the song opts in, since a
  // K-cycle wave's copy is a whole loop and costs chip RAM: `modWaves:
  // 'copies'` retunes them and copies them by tuning, `modWaves: 'one'`
  // retunes each in one copy (about its old size).
  const modWaves = json.modWaves ?? false;
  if (![false, 'copies', 'one'].includes(modWaves)) throw new Error(`modWaves ${JSON.stringify(json.modWaves)}: 'copies', 'one' or false`);
  const usage = noteUsage(resolved), spans = new Map();
  const whole = new Set(modWaves === 'one' ? resolved.samples.flatMap((s, i) => (waveLoop(s) ? [i] : [])) : []);
  let tol = TOL_CENTS;
  const count = () => splitLoops(resolved, spans, tol, usage, loopTol, whole, !!modWaves);
  const mergeWave = (n) => {
    const w = n.splits.filter(({ sample }) => waveLoop(resolved.samples[sample]) && !whole.has(sample))
      .sort((a, b) => b.copies.length - a.copies.length)[0];
    if (w) whole.add(w.sample);
    return !!w;
  };
  for (let n = count(); n.song.samples.length > 31; n = count()) {
    if (mergeWave(n)) continue;
    if (tol < MAX_TOL) { tol = Math.min(MAX_TOL, tol + 0.5); continue; }
    const most = n.splits.filter(({ sample }) => !waveLoop(resolved.samples[sample]) && (spans.get(sample) ?? SPAN) < TOP_NOTE)
      .sort((a, b) => b.copies.length - a.copies.length)[0];
    if (!most) throw new Error(`ranged copies make ${n.song.samples.length} samples; MOD holds 31 (arrange fewer notes on the wide leads)`);
    spans.set(most.sample, Math.min(TOP_NOTE, (spans.get(most.sample) ?? SPAN) + 2));
  }
  if (tol > TOL_CENTS || spans.size)
    warn(`ranged copies kept within 31 samples: spread up to ${tol} cents` +
      `${[...spans].map(([i, sp]) => `, ${resolved.samples[i].name} reaching ${sp} semitones`).join('')}`);
  if (whole.size && modWaves === 'copies')
    warn(`multi-cycle waves kept in one retuned copy to stay within 31 samples: ${[...whole].map((i) => resolved.samples[i].name).join(', ')}`);
  let song, splits, sel, use, samples;
  const budget = { left: RESYNTH_WORK };     // every render below spends from it (renderSample)
  for (;;) {
    ({ song, splits, sel } = splitLoops(resolved, spans, tol, usage, loopTol, whole, !!modWaves));
    const origin = sel?.origin ?? song.samples.map((_, i) => i);
    use = noteUsage(song, sel);
    samples = song.samples.map((s, i) => {
      const used = use.lo[i] <= use.hi[i];
      // upward slides need headroom above the highest note (Paula's period floor)
      const top = used ? Math.max(use.hi[i], Math.min(use.slideHi[i], use.lo[i] + TOP_NOTE)) : 60;
      const plan = planSample(top > use.hi[i] ? { ...s, topNote: undefined } : s, used ? use.lo[i] : 60, top,
        used ? [...use.notes[i]] : null, use.vib[i]);
      const common = [...use.vols[i]].sort((a, b) => b[1] - a[1] || b[0] - a[0])[0];
      plan.loopTol = loopTol;
      plan.loopMax = loopMax;
      plan.itVolume = s.volume ?? 64;
      plan.volume = common ? common[0] : plan.itVolume;
      // an unnamed sample is named by its index in errors
      const out = { name: s.name, used, lo: use.lo[i], hi: use.hi[i], top, plan, ...renderSample(s.name ? s : { ...s, name: `samples[${origin[i]}]` }, plan, budget) };
      if (singleCycle(s)) out.image = worstImage(out, [...use.notes[i]]);
      return out;
    });
    const bad = [...new Set(samples.flatMap((s, i) =>
      (s.image?.db > LIMIT_DB || s.plan.kept < KEPT * s.plan.keptTop) && s.used ? [origin[i]] : []))];
    const before = new Map(spans), wholeBefore = new Set(whole);
    for (const i of bad) if ((spans.get(i) ?? SPAN) > 0) spans.set(i, Math.max(0, (spans.get(i) ?? SPAN) - 2));
    // narrowing stops at the 31 samples (after merging waves): then it keeps the copies it has
    for (let n = count(); n.song.samples.length > 31; n = count()) {
      if (mergeWave(n)) continue;
      spans.clear();
      before.forEach((v, k) => spans.set(k, v));
      whole.clear();
      wholeBefore.forEach((k) => whole.add(k));
      break;
    }
    if (before.size === spans.size && [...spans].every(([k, v]) => before.get(k) === v)) {
      for (const i of bad) warn(`${resolved.samples[i].name}: images over ${LIMIT_DB} dB or harmonics cut, with as many copies as fit`);
      break;
    }
  }
  // notes that must share a copy (an arpeggio, a glide) and that ProTracker's
  // periods can't bring within the spread allowed
  samples.forEach((s, i) => (singleCycle(song.samples[i]) || song.samples[i].modWave) && s.used && s.plan.spread > tol &&
    warn(`${s.name}: notes sharing one copy are ${s.plan.spread.toFixed(1)} cents apart on ProTracker's periods (over ${tol})`));
  // An arpeggio wider than its sample's span is one event, so no copy can
  // split it: its root sets the copy's harmonic cap, and every note that
  // copy plays is that dull (for example, a B-4 J38 triad can leave a copy
  // capped at 2 harmonics for every B-4, D-5 and G-5 stab).
  const origin = sel?.origin ?? song.samples.map((_, i) => i);
  samples.forEach((s, i) => {
    if (!s.used || !singleCycle(song.samples[i]) || !(s.plan.kept < KEPT * s.plan.keptTop)) return;
    const span = spans.get(origin[i]) ?? SPAN, evs = [...use.events.values()].filter((ev) => ev.inst === i);
    for (const ev of evs) {
      const ns = [...ev.notes], width = Math.max(...ns) - Math.min(...ns);
      if (width <= span || Math.min(...ns) !== s.lo) continue;
      for (const arp of ev.arps) {
        const [root, xy] = arp.split(':').map(Number);
        warn(`${s.name}: arpeggio ${NOTE(root)} J${xy.toString(16).toUpperCase().padStart(2, '0')} spans ${width} semitones on one copy, ` +
          `which keeps ${s.plan.harmonics} harmonics (${(100 * s.plan.kept).toFixed(1)}% of the energy) for the ${evs.length} note events it plays: ` +
          `voice it within ${span} semitones`);
      }
    }
  });

  // Pattern loops, delays and jumps (any Bxx, Cxx or Sxy): loopPlan places
  // the loops from IT's playback, and the converted rows are checked against
  // IT's through the song's repeats (compareFlow); loops ProTracker can't
  // follow are dropped, and the song converted again, until they agree.
  const flow = usesFlow(song), dropped = new Map(), none = new Set();
  let plan = null, starts, orderMap;
  // libopenmpt reads a MOD with neither a tempo nor an Exx command as
  // NoiseTracker, which ignores the Dxx row; an explicit tempo keeps a break
  // to a later row working there (ptplayer honours it either way)
  const breaksToRow = song.patterns.some((p) => p.channels.some((ch) =>
    Object.values(ch).some((e) => e?.fx?.[0] === 'C' && parseInt(e.fx.slice(1), 16) > 0)));
  const { path, loopTo } = playbackPath(song);

  // Convert the orders in the sequence they play, so each starts from the
  // state it is really reached with. The entry the song loops back to is
  // reached twice, and so is the row where one visit of an order enters
  // inside the rows another visit plays (a break to a later row): those
  // visits play on from the same MOD cells. A first pass finds the states
  // they arrive with, and the fields they disagree on are unknown from there
  // (a second quiet pass settles merges that change later ones). Orders that
  // never play are converted last, quietly.
  const quiet = () => {};
  const visits = new Map(), meets = new Map();
  path.forEach((v, k) => (visits.get(v.order) ?? visits.set(v.order, []).get(v.order)).push({ ...v, k }));
  for (const [i, vs] of visits) for (const v of vs) for (const w of vs)
    if (w.entryRow < v.entryRow && v.entryRow <= w.exitRow) (meets.get(i) ?? meets.set(i, new Set()).get(i)).add(v.entryRow);
  const run = (prev, say) => {
    const ctx = {
      samples: samples.map((s) => s.plan), ticks, orderMap, orderLength: song.order.length, warn: say, at: 0, row0: null,
      copies: sel ? use.copies : null, give: sel ? use.give : null, sel,
      patternRows: (i) => song.patterns[song.order[i]].rows, starts: (i) => starts[song.order[i]],
      loopPlan: (i) => ({ need: plan?.need.get(song.order[i]) ?? none, off: plan?.off.get(song.order[i]) ?? none }),
    };
    const state = [], parts = new Map(), snaps = new Map();
    const convert = (i, entryRow, k) => {
      ctx.at = i;
      ctx.entryRow = entryRow;
      ctx.row0 = i === 0 ? { speed: ticks !== 6 ? ticks : null, tempo: bpm !== 125 || breaksToRow ? bpm : null } : null;
      ctx.meet = k == null || !meets.has(i) ? null : (r, st) => {
        if (!meets.get(i).has(r)) return null;
        snaps.set(`${k}:${r}`, { state: structuredClone(st), ticks: ctx.ticks });
        const others = visits.get(i).filter((w) => w.k !== k && w.entryRow <= r && r <= w.exitRow)
          .map((w) => prev?.snaps.get(`${w.k}:${r}`)).filter(Boolean);
        return others.length ? mergeStates([{ state: structuredClone(st), ticks: ctx.ticks }, ...others]) : null;
      };
      return { rows: convertPattern(song.patterns[song.order[i]], state, ctx), played: [ctx.played] };
    };
    path.forEach(({ order: i, entryRow }, k) => {
      if (k === loopTo && prev) {
        const merged = mergeStates([{ state: structuredClone(state), ticks: ctx.ticks }, prev.exit]);
        state.splice(0, state.length, ...merged.state);
        if (merged.ticks) ctx.ticks = merged.ticks;
      }
      if (!parts.has(i)) { parts.set(i, convert(i, entryRow, k)); return; }
      // Entered again at another row: this visit writes the rows it plays,
      // unless an earlier visit plays them too and needs them different.
      const first = parts.get(i), again = convert(i, entryRow, k), [a, b] = again.played[0];
      let clash = false;
      for (let r = a; r <= b; r++) {
        const shared = first.played.some(([x, y]) => r >= x && r <= y);
        if (!shared) first.rows[r] = again.rows[r];
        else clash ||= JSON.stringify(first.rows[r]) !== JSON.stringify(again.rows[r]);
      }
      first.played.push(again.played[0]);
      if (clash) ctx.warn(`order ${i} plays some rows twice with different channel state; the first visit's cells are kept`);
    });
    const exit = { state: structuredClone(state), ticks: ctx.ticks };
    ctx.warn = quiet;
    song.order.forEach((_, i) => { if (!parts.has(i)) parts.set(i, convert(i, 0)); });
    return { parts, exit, snaps };
  };
  let bodies, order, said;
  for (;;) {
    plan = flow ? loopPlan(song, dropped) : null;
    starts = plan?.starts ?? song.patterns.map((p) => chunkStarts(p));
    orderMap = [];
    orderMap.push(song.order.reduce((at, p, i) => (orderMap[i] = at) + starts[p].length, 0));
    said = new Map();
    const say = (m) => said.set(m, (said.get(m) || 0) + 1);
    let pass = run(null, quiet);
    if (meets.size) pass = run(pass, quiet);
    const { parts } = run(pass, say);

    bodies = [];
    order = [];
    const index = new Map(), converted = new Map();
    const add = (body) => {
      const key = Buffer.from(body).toString('hex');
      if (!index.has(key)) { index.set(key, bodies.length); bodies.push(body); }
      return index.get(key);
    };
    song.order.forEach((p, i) => {
      const ids = splitPattern(parts.get(i).rows, starts[p]).map(add);
      if (converted.has(p) && converted.get(p).join() !== ids.join())
        say(`pattern ${p} converts differently when reached again; each visit keeps its own copy`);
      converted.set(p, ids);
      order.push(...ids);
    });
    if (!plan) break;
    const diff = compareFlow(plan.walk, modPath({ patterns: bodies, orders: order, songlen: order.length }), song, orderMap, starts);
    if (!diff) break;
    const more = flowLoops(song, plan, diff);
    if (!more.length) {
      say(`ProTracker plays the rows in another order than IT: ${diff.mod ? `order ${diff.mod[0]} row ${diff.mod[1]} (${diff.mod[2]} passes)` : 'a row past its MOD pattern'} ` +
        `where IT plays order ${diff.it[0]} row ${diff.it[1]} (${diff.it[2]} passes)`);
      break;
    }
    for (const [k, why] of more) dropped.set(k, why);
  }
  for (const why of dropped.values()) warn(why);
  for (const [m, n] of said) warnings.set(m, (warnings.get(m) || 0) + n);
  if (order.length > 128) throw new Error(`order list has ${order.length} MOD patterns; MOD holds 128`);
  if (bodies.length > 64) throw new Error(`${bodies.length} MOD patterns; M.K. holds 64`);

  const head = Buffer.alloc(1084);
  const pack = () => Buffer.concat([head, ...bodies.map((b) => Buffer.from(b)), ...samples.map((s) => Buffer.from(s.data.buffer))]);
  text(song.title, 20).copy(head, 0);
  for (let i = 0; i < 31; i++) {
    const o = 20 + i * 30, s = samples[i];
    head.writeUInt16BE(1, o + 28);                       // no loop: repeat length 1 word
    if (!s) continue;
    text(s.name, 22).copy(head, o);
    head.writeUInt16BE(s.data.length / 2, o + 22);
    head[o + 25] = s.plan.volume;
    if (s.loopLength) { head.writeUInt16BE(s.loopStart / 2, o + 26); head.writeUInt16BE(s.loopLength / 2, o + 28); }
  }
  head[950] = order.length;
  head[951] = 127;
  order.forEach((p, i) => { head[952 + i] = p; });
  head.write('M.K.', 1080, 'latin1');
  let buffer = pack();
  // The harmonic cap's lowest rate is where the MOD as written takes each
  // single-cycle copy: replayed as ptplayer plays it (mod-check), so a slide
  // the converter dropped doesn't count, and one it kept counts in whole
  // period steps; its pattern loops are followed. The cap changes no length,
  // so the patterns stand. What the replay can't model leaves the cap unsure
  // (EDx only moves a note within its row, so it adds no period).
  const { all, refused } = soundingPeriods(parseMod(buffer));
  for (const r of refused) if (r !== 'EDx') warn(`harmonic cap: the replay does not model ${r}, so the periods it reaches are not counted`);
  let capped = false;
  samples.forEach((s, i) => {
    const per = Math.max(0, ...(all.get(i + 1) ?? []));
    if (!s.used || !s.plan.lowRate || !per || PAL_CLOCK / per >= s.plan.lowRate) return;
    s.plan.lowRate = PAL_CLOCK / per;
    Object.assign(s, renderSample(song.samples[i], s.plan, budget));
    s.image = worstImage(s, [...use.notes[i]]);
    capped = true;
    // under 16 kHz plus f0 even the fundamental alone images
    const db = imageDb(Array.from(s.data.subarray(0, s.loopLength), (v) => v / 128), s.plan.cycles, PAL_CLOCK / per);
    if (db > LIMIT_DB)
      warn(`${s.name}: slides take it to period ${per}, where its images are ${db.toFixed(1)} dB under the harmonics with ${s.plan.harmonics} kept (over ${LIMIT_DB})`);
  });
  if (capped) buffer = pack();
  // orderMap and starts place IT order i's row r at MOD order orderMap[i] + k, row r - starts[pattern][k]
  return { buffer, samples, order, patterns: bodies.length, warnings, splits, orderMap, starts };
}

export function report({ buffer, samples, order, patterns, warnings, splits = [] }) {
  const lines = [`${buffer.length} bytes: ${patterns} patterns, order length ${order.length}`];
  for (const { sample, copies } of splits)
    lines.push(`  sample ${sample + 1} in ${copies.length} ranged copies: ${copies.map((c) => `${c.index + 1} ${c.notes.map((n) => NOTE(n)).join(' ')}`).join(', ')}`);
  for (const [i, s] of samples.entries()) {
    const top = s.top - s.plan.off, rate = Math.round(PAL_CLOCK / PERIODS[Math.max(0, top)]);
    const slides = s.used && s.top > s.hi ? ` (slides to ${NOTE(top + 12)})` : '';
    lines.push(`  ${String(i + 1).padStart(2)} ${String(s.name).padEnd(14)} ${s.used ? `${NOTE(s.lo)}..${NOTE(s.hi)} -> MOD ${NOTE(s.lo - s.plan.off + 12)}..${NOTE(s.hi - s.plan.off + 12)}${slides}` : 'unused'.padEnd(28)}` +
      `  ${rate} Hz at top, ${s.data.length} bytes${s.loopLength ? `, loop ${s.loopLength}` : ''}, vol ${s.plan.volume}` +
      `${s.plan.cents ? `, tuning ${s.plan.cents.toFixed(2)} cents` : ''}${s.gain < 1 ? `, scaled ${(20 * Math.log10(s.gain)).toFixed(1)} dB` : ''}` +
      `${s.plan.clipped ? `, ${s.plan.clipped} peaks clipped` : ''}` +
      `${s.plan.shift ? `, retuned ${s.plan.shift >= 0 ? '+' : ''}${s.plan.shift.toFixed(1)} cents` : ''}` +
      `${s.plan.harmonics ? `, ${s.plan.harmonics} harmonics (${(100 * s.plan.kept).toFixed(1)}%)` : ''}` +
      `${s.image ? `, images ${s.image.db.toFixed(1)} dB at ${NOTE(s.image.note)}` : ''}`);
  }
  if (warnings.size) lines.push('not carried over / approximated:', ...[...warnings].map(([m, n]) => `  ${n} x ${m}`));
  return lines.join('\n');
}

if (isMain(import.meta.url)) {
  const USAGE = 'Usage: node tools/json2mod.js <song.json> [out.mod]';
  const { positionals } = parseCli(USAGE);
  if (positionals.length > 2) usageError(USAGE, 'expected one song and at most one output file');
  const [inFile, outArg] = positionals;
  if (!inFile) usageError(USAGE);
  const outFile = outArg || path.join(ROOT, 'build', path.basename(inFile, path.extname(inFile)) + '.mod');
  // Outputs are checked against the song and its WAV samples under any name (tools/cli.js).
  const { outputClash, songSampleFiles } = await import('./cli.js');
  try {
    const song = JSON.parse(fs.readFileSync(inFile, 'utf8'));
    const clash = outputClash([inFile, ...songSampleFiles(song, ROOT)], [outFile]);
    if (clash) throw new Error(clash);
    const mod = songToMod(song);
    fs.mkdirSync(path.dirname(outFile), { recursive: true });
    fs.writeFileSync(outFile, mod.buffer);
    console.log(`${outFile}\n${report(mod)}`);
  } catch (e) {
    console.error(e.message);
    process.exit(1);
  }
}
