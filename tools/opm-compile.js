/**
 * Compile a song arranged for the Sharp X68000 to an HBO1 file (docs/x68k-export.md): YM2151 (OPM) channels for
 * samples with an `x68k.opm` patch and one MSM6258 ADPCM voice for samples with `x68k.adpcm`, as streams of events
 * a timer-B player (engines/x68k/hbo.c) reads one tick at a time. Song object in, bytes out: no Node APIs, so it
 * runs in a browser too. tools/json2opm.js is the command.
 *
 * The order list, jumps and breaks are laid out as one timeline with its loop point (mod-patterns.js playbackPath,
 * as the MOD exporter does); speed changes become waits, tempo changes timer B values. Notes, offs, cuts, volumes,
 * pans, arpeggio (J), vibrato (H), slides (E, F), glides (G) and retriggers (Q) are carried, the effects as the
 * player's per-tick pitch and note events; other effects are counted in the report and dropped.
 */
import { assertSong, isNote } from './validate-song.js';
import { playbackPath } from './mod-patterns.js';
import { synthesize } from './synth.js';
import { applySampleDef } from './sample-overrides.js';
import { noteHz, opmPitch, PITCH_MAX, timerB, tickRate, encodePatch, checkPatch, carriers } from './opm.js';
import { encode, resample, rateCode, RATES } from './adpcm.js';
import { C, retrigs, keyOn, level, fmEffects } from './hbo-events.js';
import { stagger } from './hbo-stagger.js';

export const FM_CHANNELS = 8;            // the YM2151's channels; engines/x68k/hbo.h HBO_FM_MAX
export const RESERVE_MAX = 2;            // the most a program may keep for its own effects (the last channels)
const HEADER = 22, PATCH_BYTES = 28, PCM_ENTRY = 12;
const object = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const semis = (n) => Math.round(12 * Math.log2(noteHz(n) / 440));
const hex = (b) => b.toString(16).padStart(2, '0');

function integer(v, lo, hi, what) {
  if (!(Number.isInteger(v) && v >= lo && v <= hi)) throw new Error(`${what} must be an integer ${lo}..${hi}`);
  return v;
}

/** The song-level settings the exporter reads: x68kAtt, x68kPan, x68kLfo, x68kLoop. */
function settings(song) {
  const lfo = song.x68kLfo;
  if (lfo !== undefined && !object(lfo)) throw new Error('x68kLfo must be an object { lfrq, amd, pmd, wave }');
  if (song.x68kLoop !== undefined && typeof song.x68kLoop !== 'boolean') throw new Error('x68kLoop must be true or false');
  return {
    att: song.x68kAtt === undefined ? 0 : integer(song.x68kAtt, -127, 127, 'x68kAtt'),
    panWidth: song.x68kPan === undefined ? 0x41 : integer(song.x68kPan, 1, 128, 'x68kPan'),
    lfo: lfo && [integer(lfo.lfrq ?? 0, 0, 255, 'x68kLfo.lfrq'), integer(lfo.amd ?? 0, 0, 127, 'x68kLfo.amd'),
      integer(lfo.pmd ?? 0, 0, 127, 'x68kLfo.pmd'), integer(lfo.wave ?? 0, 0, 3, 'x68kLfo.wave')],
    loop: song.x68kLoop,
  };
}

/** A sample's audio for the ADPCM voice: synthesized or inline here, anything else through `resolve`. */
function audioOf(def, resolve, where) {
  if (resolve) return resolve(def);
  if (def.synth) return applySampleDef({ name: def.name, ...synthesize(def.synth) }, def);
  if (def.channels) return applySampleDef({ ...def }, def);
  throw new Error(`${where}: an ADPCM sample read from a file needs a sample resolver (tools/json2opm.js has one)`);
}

/**
 * A sample's patch with its `x68k` extras: `chorus` detunes the carriers against each other (DT1 +3, -3, ...: they
 * beat, a chorus-like width), `am` (AMS 1-3) puts the LFO's amplitude modulation on the modulators (the timbre
 * moves, as a pulse's width does), `pm` (PMS 1-7) its vibrato on the channel.
 */
function withExtras(x, where) {
  if (x.chorus !== undefined && typeof x.chorus !== 'boolean') throw new Error(`${where}: x68k.chorus must be true or false`);
  if (x.am !== undefined) integer(x.am, 0, 3, `${where}: x68k.am`);
  if (x.pm !== undefined) integer(x.pm, 0, 7, `${where}: x68k.pm`);
  if (!x.chorus && !x.am && !x.pm) return x.opm;
  const p = checkPatch(x.opm, where), mask = carriers(p.con);
  let k = 0;
  const ops = p.ops.map((o, j) => (mask & (1 << j)
    ? { ...o, dt1: x.chorus ? (k++ % 2 ? 7 : 3) : o.dt1 }
    : { ...o, ame: x.am ? 1 : o.ame }));
  return { ...p, ops, ams: x.am ?? p.ams, pms: x.pm ?? p.pms };
}

/** Samples: { kind: 'fm', patch, ... } or { kind: 'adpcm', ... } or null (no `x68k`: the X68000 cannot play it). */
function classify(song, warn, resolve) {
  const patches = [], index = new Map();
  const samples = song.samples.map((def, i) => {
    const x = def.x68k, where = `samples[${i}] (${def.name ?? i})`;
    if (x === undefined) return null;
    if (!object(x)) throw new Error(`${where}: x68k must be an object with opm or adpcm`);
    if ((x.opm !== undefined) === (x.adpcm !== undefined)) throw new Error(`${where}: x68k needs exactly one of opm and adpcm`);
    if (x.opm !== undefined) {
      const bytes = encodePatch(withExtras(x, where), where), key = bytes.join(',');
      if (!index.has(key)) { index.set(key, patches.length); patches.push(bytes); }
      if (x.note !== undefined && !isNote(x.note)) throw new Error(`${where}: x68k.note must be a note like "C-3"`);
      if (x.gate !== undefined && !(Number.isInteger(x.gate) && x.gate > 0)) throw new Error(`${where}: x68k.gate must be ticks (1 or more)`);
      if (x.sweep !== undefined && !(Array.isArray(x.sweep) && x.sweep.length === 2 && Number.isFinite(x.sweep[0]) &&
        Number.isInteger(x.sweep[1]) && x.sweep[1] > 0)) throw new Error(`${where}: x68k.sweep must be [semitones, ticks]`);
      if (x.att !== undefined) integer(x.att, -127, 127, `${where}: x68k.att`);
      return { kind: 'fm', patch: index.get(key), shift: x.note ? 64 * (semis(x.note) - semis('C-5')) : 0, gate: x.gate ?? 0,
        sweep: x.sweep ?? null, att: x.att ?? 0 };
    }
    if (!object(x.adpcm)) throw new Error(`${where}: x68k.adpcm must be an object { rate, priority }`);
    const code = rateCode(x.adpcm.rate ?? 15625), priority = x.adpcm.priority === undefined ? 0 : integer(x.adpcm.priority, 0, 255, `${where}: x68k.adpcm.priority`);
    const s = audioOf(def, resolve, where), ch = s.channels;
    const mono = Array.from(ch[0], (_, k) => ch.reduce((a, c) => a + (c[k] ?? 0), 0) / ch.length);
    const data = encode(resample(mono, s.c5speed ?? s.samplerate, RATES[code]));
    if (s.loop) warn(`${where}: ADPCM plays once; its loop is dropped`);
    // the X68000 plays ADPCM by DMA, and one transfer's byte counter is 16 bits
    if (data.length > 0xffff) throw new Error(`${where}: ${data.length} bytes of ADPCM; one DMA transfer holds 65,535 (${(0xffff * 2 / RATES[code]).toFixed(1)} s at this rate)`);
    return { kind: 'adpcm', code, priority, data, seconds: (data.length * 2) / RATES[code] };
  });
  if (patches.length > 255) throw new Error(`${patches.length} different patches; an HBO1 file holds 255`);
  return { samples, patches };
}

/**
 * Each channel's kind from the samples its notes play along the playback path: 'fm', 'adpcm' or null (no notes).
 * A note plays the channel's last instrument, as in IT; a pattern no order reaches does not count.
 */
function channelKinds(song, samples, route) {
  const width = Math.max(...song.patterns.map((p) => p.channels.length));
  const kinds = Array(width).fill(null), inst = Array(width).fill(null);
  for (const { order, entryRow, exitRow } of route) {
    song.patterns[song.order[order]].channels.forEach((ch, c) => {
      for (let r = entryRow; r <= exitRow; r++) {
        const e = ch[r];
        if (!e) continue;
        if (e.instrument != null) inst[c] = e.instrument;
        if (!isNote(e.note)) continue;
        const where = `order ${order} row ${r} channel ${c}`;
        if (inst[c] == null) throw new Error(`${where}: a note before the channel has an instrument`);
        const s = samples[inst[c]];
        if (!s) throw new Error(`${where}: sample ${inst[c]} (${song.samples[inst[c]].name ?? 'unnamed'}) has no x68k.opm or x68k.adpcm`);
        if (kinds[c] && kinds[c] !== s.kind) throw new Error(`${where}: channel ${c} plays both FM and ADPCM samples; split it`);
        kinds[c] = s.kind;
      }
    });
  }
  return kinds;
}

/** Whether the path's last row leaves by a jump past the order list: IT ends the song there. */
function endsOnJump(song, route) {
  const last = route.at(-1), p = song.patterns[song.order[last.order]];
  const b = p.channels.map((ch) => ch[last.exitRow]?.fx).filter(Boolean).findLast((f) => f[0] === 'B');
  return !!b && parseInt(b.slice(1), 16) >= song.order.length;
}

// IT pan to the OPM's sides: off centre by `d` or more is one side ($40 left, $80 right), else both
const pan = (x, d) => (0x80 - x >= d ? 0x40 : x - 0x80 >= d ? 0x80 : 0xc0);
const sampleIndex = (samples, inst) => samples.slice(0, inst).filter((s) => s?.kind === 'adpcm').length;

/**
 * song -> { hbo: Uint8Array, ... }. `reserve` (0..2) keeps the last OPM channels free for a program's own sound
 * effects; `resolveSample(def)` supplies the audio of ADPCM samples (without it, synth and inline samples only).
 * Throws an Error with a message for a song it cannot export.
 */
export function compileOpm(song, { reserve = 0, resolveSample = null } = {}) {
  assertSong(song);
  integer(reserve, 0, RESERVE_MAX, 'reserve');
  const fmMax = FM_CHANNELS - reserve, set = settings(song);
  const warnings = new Map(), warn = (m) => warnings.set(m, (warnings.get(m) || 0) + 1);
  for (const k of ['channelpan', 'channelvol']) if (song[k] !== undefined) warn(`${k} (set pans with Xxx and levels with volumes)`);
  const { samples, patches } = classify(song, warn, resolveSample);
  if (!samples.some(Boolean)) throw new Error('no sample has an x68k field: give each sample the X68000 plays an x68k.opm patch (docs/x68k-export.md)');
  const { path: route, loopTo } = playbackPath(song);
  const kinds = channelKinds(song, samples, route);
  const fm = kinds.map((k, c) => (k === 'fm' ? c : -1)).filter((c) => c >= 0);
  if (!fm.length && !kinds.includes('adpcm')) throw new Error('no notes to play: the X68000 plays samples with an x68k.opm or x68k.adpcm field');
  if (fm.length > fmMax)
    throw new Error(`${fm.length} FM channels; ${reserve ? `with ${reserve} reserved ` : ''}the YM2151 has ${fmMax}: arrange for at most ${fmMax}`);
  const hasPcm = kinds.includes('adpcm');
  const streams = { ctl: [], fm: fm.map(() => []), pcm: [] };
  const fmOf = new Map(fm.map((c, i) => [c, i]));
  // each channel's stream (--orders): FM channels 1.. in channel order, every ADPCM channel the stream after them,
  // a channel that plays nothing null
  const channelStreams = kinds.map((k, c) => (k === 'fm' ? 1 + fmOf.get(c) : k === 'adpcm' ? 1 + fm.length : null));
  const tempo = (b) => {
    const t = timerB(tickRate(b));
    if (Math.abs(t.rate / tickRate(b) - 1) > 0.005) warn('timer B misses the tempo by more than 0.5%');
    return t;
  };
  let tick = 0, speed = song.ticks || 6, bpm = song.bpm || 125, now = tempo(bpm), seconds = 0;
  let loopTick = null, loopBpm = bpm, loopCtl = 0;
  const t0 = now;
  if (set.lfo) streams.ctl.push([0, C.LFO, ...set.lfo]);
  // FM channels; pitch: the note's OPM pitch with slides (null: none sounding), out: the pitch the player has
  const state = fm.map(() => ({ patch: -1, vol: -1, pan: -1, inst: null, volume: 64, pitch: null, out: null,
    target: null, vib: 0, qc: 0, mem: {}, gate: 0, sweep: null, pending: [], att: set.att, satt: 0 }));
  const drums = kinds.map(() => ({ inst: null, qc: 0, mem: {} }));   // ADPCM channels: the sample they hold, Q
  let pcm = null;                        // { until, priority, channel }: the sounding drum
  const orders = [];                     // the tick each entry of the playback path starts at (--orders)
  route.forEach(({ order, entryRow, exitRow }, k) => {
    orders.push({ order, row: entryRow, tick });
    const p = song.patterns[song.order[order]];
    for (let r = entryRow; r <= exitRow; r++) {
      if (k === loopTo && r === entryRow) {
        loopTick = tick; loopBpm = bpm; loopCtl = streams.ctl.length;
        state.forEach((st) => { st.patch = st.vol = st.pan = -1; st.out = null; });   // the loop restates everything
      }
      const cells = Array.from(p.channels, (ch) => ch[r] || {});
      for (const e of cells) {
        const fx = e.fx ?? '';
        if (fx[0] === 'A') speed = parseInt(fx.slice(1), 16) || speed;
        else if (fx[0] === 'T') {
          const v = parseInt(fx.slice(1), 16);
          if (v >= 0x20) { bpm = v; now = tempo(bpm); streams.ctl.push([tick, C.TEMPO, now.nb]); } else warn('tempo slides (T0x/T1x)');
        }
      }
      const hits = [];
      cells.forEach((e, c) => {
        const fx = e.fx ?? '', L = fx[0] ?? '', P = parseInt(fx.slice(1), 16) || 0;
        if (fx && !'ABCTXJHEFGQ'.includes(L)) warn(`effect ${L}${L === 'S' ? fx[1] : ''} (not carried)`);
        if (kinds[c] === 'adpcm') {
          const d = drums[c], hit = (at) => {
            const s = samples[d.inst];
            hits.push({ c, at, inst: d.inst, priority: s.priority, until: at + Math.ceil(s.seconds * tickRate(bpm)) });
          };
          if (e.instrument != null) d.inst = e.instrument;
          if (isNote(e.note)) {
            if (e.note !== 'C-5') warn('ADPCM notes other than C-5 (played at C-5)');
            if (e.vol) warn('ADPCM volumes (the MSM6258 has none)');
            d.qc = 0;
            hit(tick);
          }
          if (L === 'Q' && d.inst != null && retrigs(d, P, speed, isNote(e.note), (j) => hit(tick + j)) >> 4 & 7)
            warn('ADPCM volumes (the MSM6258 has none)');
          if (L && 'JHEFG'.includes(L)) warn('pitch effects on ADPCM drums (the rates are fixed)');
          if (L === 'X') warn('pans on ADPCM drums (set by the program, not the song)');
          if ((e.note === '^^' || e.note === '==') && pcm?.channel === c && pcm.until > tick) {
            streams.pcm.push([tick, C.PCMOFF]);
            pcm = null;
          }
          return;
        }
        if (!fmOf.has(c)) return;
        const out = streams.fm[fmOf.get(c)], st = state[fmOf.get(c)];
        if (L === 'X') {
          const lr = pan(parseInt(fx.slice(1), 16), set.panWidth);
          if (lr !== 0xc0) warn('pans made hard (left or right only)');
          if (lr !== st.pan) { out.push([tick, C.PAN, lr]); st.pan = lr; }
        }
        if (e.vol && e.vol[0] !== 'v') warn(`volume column ${e.vol[0]} (only vNN)`);
        const v = e.vol?.[0] === 'v' ? parseInt(e.vol.slice(1), 10) : null;
        let noted = false;
        if (e.instrument != null) st.inst = e.instrument;
        if (isNote(e.note)) {
          const s = samples[st.inst];
          if (s.patch !== st.patch) { out.push([tick, C.PATCH, s.patch]); st.patch = s.patch; }
          st.volume = v ?? song.samples[st.inst].volume ?? 64;
          Object.assign(st, { gate: s.gate, sweep: s.sweep, satt: s.att });
          const att = level(st, st.volume);
          if (att !== st.vol) { out.push([tick, C.VOL, att]); st.vol = att; }
          const p16 = opmPitch(noteHz(e.note)) + s.shift;
          if (p16 < 0 || p16 > PITCH_MAX) throw new Error(`order ${order} row ${r} channel ${c}: ${e.note} (sample ${st.inst}) is outside the OPM's eight octaves`);
          if (L === 'G' && st.pitch != null) st.target = p16;     // a glide's note does not sound anew
          else {
            keyOn(st, out, tick, p16);
            Object.assign(st, { pitch: p16, target: p16, vib: 0, qc: 0 });   // keyOn set st.out
            noted = true;
          }
        } else if (e.note === '==') {
          out.push([tick, C.KEYOFF]);
        } else if (e.note === '^^') {
          out.push([tick, C.VOL, 127], [tick, C.KEYOFF]);
          st.vol = 127;
          st.pitch = null;
        } else if (v != null) {
          st.volume = v;
          const att = level(st, v);
          if (att !== st.vol) { out.push([tick, C.VOL, att]); st.vol = att; }
        }
        fmEffects(st, L, P, speed, tick, out, noted);
      });
      for (const at of [...new Set(hits.map((h) => h.at))].sort((a, b) => a - b)) {
        const here = hits.filter((h) => h.at === at), hit = here.sort((a, b) => b.priority - a.priority)[0];
        if (here.length > 1) warn('ADPCM drums on the same tick (the highest priority plays)');
        if (!pcm || pcm.until <= at || hit.priority >= pcm.priority) {
          streams.pcm.push([at, C.PCM, sampleIndex(samples, hit.inst)]);
          pcm = { until: hit.until, priority: hit.priority, channel: hit.c };
        } else warn('ADPCM drums kept out by a sounding drum of higher priority');
      }
      tick += speed;
      seconds += speed / now.rate;
    }
  });
  // a song that leaves by a jump past the order list ends there (as in IT); x68kLoop: false ends any song
  const loops = set.loop !== false && !endsOnJump(song, route);
  // the jump back finds the tempo the loop point was first played at (the waits after it were laid out for it)
  if (loops && bpm !== loopBpm) streams.ctl.splice(loopCtl, 0, [loopTick, C.TEMPO, timerB(tickRate(loopBpm)).nb]);
  // patch loads spread over the silent ticks before their notes (and a few silent ticks at the start for them)
  const sg = stagger(streams, tick, loops ? loopTick : null);
  if (sg.preroll) warn(`${sg.preroll} silent ticks at the start for the first patches`);
  tick = sg.total;
  seconds += sg.preroll / t0.rate;
  loopTick = loops ? sg.loopTick : null;
  for (const o of orders) o.tick += sg.preroll;          // the streams' ticks: the silent start comes first
  const order = [sg.ctl, ...sg.fm, ...(hasPcm ? [sg.pcm] : [])];
  const bodies = order.map((events) => serialize(events, tick, loopTick));
  const pcmSamples = samples.filter((s) => s?.kind === 'adpcm');
  if (pcmSamples.length > 255) throw new Error(`${pcmSamples.length} ADPCM samples; an HBO1 file holds 255`);

  const headLen = HEADER + 4 * order.length, patchAt = headLen, tableAt = patchAt + PATCH_BYTES * patches.length;
  let at = tableAt + PCM_ENTRY * pcmSamples.length;
  const streamAt = bodies.map((b) => { const o = at; at += b.length; return o; });
  at += at & 1;                                          // ADPCM data starts on a word
  const dataAt = pcmSamples.map((s) => { const o = at; at += s.data.length + (s.data.length & 1); return o; });
  const hbo = new Uint8Array(at), view = new DataView(hbo.buffer);
  hbo.set([0x48, 0x42, 0x4f, 0x31]);                     // "HBO1"
  view.setUint16(4, set.lfo ? 2 : 1);                    // version 2: the song sets the LFO ($89)
  view.setUint16(6, loops ? 1 : 0);
  hbo.set([fm.length, hasPcm ? 1 : 0, patches.length, pcmSamples.length, t0.nb], 8);
  view.setUint32(14, patchAt);
  view.setUint32(18, tableAt);
  streamAt.forEach((o, i) => view.setUint32(HEADER + 4 * i, o));
  patches.forEach((p, i) => hbo.set(p, patchAt + PATCH_BYTES * i));
  pcmSamples.forEach((s, i) => {
    view.setUint32(tableAt + PCM_ENTRY * i, dataAt[i]);
    view.setUint32(tableAt + PCM_ENTRY * i + 4, s.data.length);
    hbo.set([s.code, s.priority], tableAt + PCM_ENTRY * i + 8);
    hbo.set(s.data, dataAt[i]);
  });
  bodies.forEach((b, i) => hbo.set(b, streamAt[i]));
  return { hbo, ticks: tick, loopTick, nb: t0.nb, rate: t0.rate, seconds, fm: fm.length, reserve, pcm: hasPcm,
    streams: order.length, channels: channelStreams, orders, staggered: { moved: sg.moved, dropped: sg.dropped, preroll: sg.preroll },
    patches: patches.length, samples: pcmSamples.length, warnings };
}

/** Events [tick, ...bytes] -> stream bytes with waits, the loop mark and the end. */
export function serialize(events, total, loopTick) {
  // a gate's key off or a sweep's step due after the song's end is dropped: every stream ends at `total`, or the
  // streams would loop out of step
  events = events.filter((e) => e[0] < total);
  const out = [];
  let now = 0;
  const wait = (to) => { for (let n = to - now; n > 0; n -= 128) out.push(Math.min(n, 128) - 1); now = to; };
  const sorted = events.map((e, i) => [e, i]).sort((a, b) => a[0][0] - b[0][0] || a[1] - b[1]).map(([e]) => e);
  let looped = loopTick == null;
  for (const [t, ...bytes] of sorted) {
    if (!looped && loopTick <= t) { wait(loopTick); out.push(C.LOOP); looped = true; }
    wait(t);
    out.push(...bytes);
  }
  if (!looped) { wait(loopTick); out.push(C.LOOP); }
  wait(total);
  out.push(C.END);
  return Uint8Array.from(out);
}

/** The `--orders` document: where each order of the playback path starts, for a program that seeks. */
export const ordersDocument = (r) => ({ ticks: r.ticks, loop: r.loopTick, streams: r.streams, channels: r.channels, orders: r.orders });

/** Human-readable summary for the command. */
export function report(r) {
  const lines = [`${r.hbo.length} bytes: ${r.fm} FM channel${r.fm === 1 ? '' : 's'}${r.reserve ? ` (${r.reserve} reserved)` : ''}` +
    `${r.pcm ? ' + ADPCM' : ''}, ${r.patches} patch${r.patches === 1 ? '' : 'es'}, ${r.samples} ADPCM sample${r.samples === 1 ? '' : 's'}, ` +
    `${r.ticks} ticks (${r.seconds.toFixed(1)} s)${r.loopTick != null ? `, loop at ${r.loopTick}` : ', plays once'}, ` +
    `timer B $${hex(r.nb)} (${r.rate.toFixed(2)} Hz)`];
  if (r.warnings.size) lines.push('not carried over / approximated:', ...[...r.warnings].map(([m, n]) => `  ${n} x ${m}`));
  return lines.join('\n');
}
