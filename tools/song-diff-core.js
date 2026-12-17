// A musical diff of two songs (song JSON): what changed between an old and a new version,
// grouped as settings, samples, patterns, order, adaptive and sid, with a summary first.
// Samples and patterns are matched by content before they are compared by index, so an
// insertion reports one added item and renumbered ones, not a cascade of edits.
// Browser-safe: no Node modules, no file access. docs/song-diff.md describes the rules.
import { resolveSynthSpec } from './synth.js';

const object = (v) => v !== null && typeof v === 'object' && !Array.isArray(v) && !ArrayBuffer.isView(v);
const own = (o, k) => object(o) && Object.hasOwn(o, k);
const byNumber = (x, y) => x - y;

// What the IT writer uses when a song leaves a setting out (vendor/itwriter).
export const DEFAULTS = Object.freeze({ bpm: 120, ticks: 6, mixvol: 48, channelpan: 32, channelvol: 64 });
const SETTINGS = ['title', 'message', 'bpm', 'ticks', 'mixvol'];
const KNOWN_TOP = new Set([...SETTINGS, 'channelnames', 'channelpan', 'channelvol', 'samples', 'patterns', 'order', 'adaptive', 'sid']);
const SOURCES = ['synth', 'file', 'channels', 'buffer', 'asset', 'sid'];

/**
 * JSON with sorted keys and no undefined members: equal for values that differ only in key order.
 * An absent value and an explicit null stay different: a synth override of null, for one, drops a
 * preset's value back to the wave's default.
 */
export function canonical(v) {
  if (v === undefined) return '~';
  if (v === null || typeof v !== 'object') return JSON.stringify(v) ?? 'null';
  if (Array.isArray(v) || ArrayBuffer.isView(v)) return `[${Array.from(v, canonical).join(',')}]`;
  return `{${Object.keys(v).filter((k) => v[k] !== undefined).sort()
    .map((k) => `${JSON.stringify(k)}:${canonical(v[k])}`).join(',')}}`;
}
const same = (x, y) => canonical(x) === canonical(y);
// A changed value for the result: absent is null in JSON, and `absent` names the absent side when
// the other side is an explicit null.
function changeOf(base, x, y) {
  const out = { ...base, from: x ?? null, to: y ?? null };
  if (x === undefined && y === null) out.absent = 'from';
  if (y === undefined && x === null) out.absent = 'to';
  return out;
}

// A streaming 64-bit hash (two cyrb53 lanes, both kept): a channel's cells are fed in without
// building a string or an object per cell, which keeps a million-cell song fast.
let H1 = 0, H2 = 0;
const hashStart = () => { H1 = 0xdeadbeef; H2 = 0x41c6ce57; };
const feedCode = (c) => { H1 = Math.imul(H1 ^ c, 2654435761); H2 = Math.imul(H2 ^ c, 1597334677); };
function feed(str) { for (let i = 0; i < str.length; i++) feedCode(str.charCodeAt(i)); }
function hashEnd() {
  let h1 = H1, h2 = H2;
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return `${(h1 >>> 0).toString(36)}.${(h2 >>> 0).toString(36)}`;
}

// ---------------------------------------------------------------- matching

/**
 * Pair the free items of two lists whose keys are equal: within one key, the same index first,
 * then in index order. `oldKeys[i]` / `newKeys[j]` null means "no key" (never paired here).
 */
function pairByKey(oldKeys, newKeys, oldFree, newFree, pairs) {
  const groups = new Map();
  newKeys.forEach((k, j) => {
    if (k === null || !newFree.has(j)) return;
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k).push(j);
  });
  const waiting = [];
  oldKeys.forEach((k, i) => {
    if (k === null || !oldFree.has(i) || !groups.has(k)) return;
    const list = groups.get(k);
    const at = list.indexOf(i);
    if (at >= 0) { list.splice(at, 1); pairs.set(i, i); oldFree.delete(i); newFree.delete(i); }
    else waiting.push(i);
  });
  for (const i of waiting) {
    const list = groups.get(oldKeys[i]);
    if (!list.length) continue;
    const j = list.shift();
    pairs.set(i, j); oldFree.delete(i); newFree.delete(j);
  }
}

/**
 * Pair what is left by position: an unpaired old item pairs with the first compatible unpaired
 * new item between the new positions of its nearest paired neighbours (the gap it sits in).
 */
function pairInGaps(nOld, nNew, oldFree, newFree, pairs, compatible = () => true) {
  for (const i of [...oldFree].sort(byNumber)) {
    let lo = -1, hi = nNew;
    for (const [oi, nj] of pairs) {
      if (oi < i && nj > lo) lo = nj;
      if (oi > i && nj < hi) hi = nj;
    }
    if (lo >= hi) continue; // its neighbours crossed: no gap to sit in
    for (let j = lo + 1; j < hi; j++) {
      if (newFree.has(j) && compatible(i, j)) { pairs.set(i, j); oldFree.delete(i); newFree.delete(j); break; }
    }
  }
}

const freeSet = (n) => new Set(Array.from({ length: n }, (_, i) => i));

// ---------------------------------------------------------------- samples

const withoutName = (s) => { if (!object(s)) return s; const { name, ...rest } = s; return rest; };
const sampleName = (s) => (object(s) && typeof s.name === 'string' ? s.name : '');
const sourceOf = (s) => SOURCES.find((k) => own(s, k) && s[k] !== undefined) ?? 'none';

/** A short description of where a sample's sound comes from. */
export function describeSample(s) {
  if (!object(s)) return 'not a sample';
  if (object(s.synth)) return s.synth.preset !== undefined ? `preset ${s.synth.preset}` : `synth ${s.synth.wave ?? 'sine'}`;
  if (s.file !== undefined) return `file ${s.file}`;
  if (s.asset !== undefined) return `asset ${s.asset}`;
  if (s.sid !== undefined) return 'sid instrument';
  if (s.channels !== undefined) return 'pcm';
  return 'sample';
}

// Field-by-field differences of two values: objects are walked by key, anything else is a leaf.
function fieldDiff(a, b, prefix, out) {
  if (object(a) && object(b)) {
    const keys = [...new Set([...Object.keys(a), ...Object.keys(b)])].sort();
    for (const k of keys) fieldDiff(a[k], b[k], prefix ? `${prefix}.${k}` : k, out);
  } else if (!same(a, b)) out.push(changeOf({ path: prefix }, a, b));
  return out;
}

// A sample as it sounds: a synth spec with its preset resolved (the preset's values, then the
// written overrides, null included), so a preset written out or an override equal to the preset's
// value is no change, and a changed parameter is reported with the value it had.
function soundOf(s) {
  if (!object(s) || !object(s.synth)) return s;
  try {
    const synth = { ...resolveSynthSpec(s.synth) };
    if (s.synth.preset !== undefined) synth.preset = s.synth.preset;
    return { ...s, synth };
  } catch {
    return s;
  }
}

function matchSamples(A0, B0) {
  const A = A0.map(soundOf), B = B0.map(soundOf);
  const pairs = new Map(), oldFree = freeSet(A.length), newFree = freeSet(B.length);
  pairByKey(A.map(canonical), B.map(canonical), oldFree, newFree, pairs);
  pairByKey(A.map((s) => canonical(withoutName(s))), B.map((s) => canonical(withoutName(s))), oldFree, newFree, pairs);
  const named = (list) => list.map((s) => (sampleName(s) ? `name:${sampleName(s)}` : null));
  pairByKey(named(A), named(B), oldFree, newFree, pairs);
  pairInGaps(A.length, B.length, oldFree, newFree, pairs, (i, j) => sourceOf(A[i]) === sourceOf(B[j]));
  return { pairs, oldFree, newFree };
}

function diffSamples(A0, B0, match) {
  const A = A0.map(soundOf), B = B0.map(soundOf);
  const out = { added: [], removed: [], moved: [], renamed: [], changed: [] };
  for (const [i, j] of [...match.pairs].sort((x, y) => x[0] - y[0])) {
    const a = A[i], b = B[j];
    const fields = fieldDiff(withoutName(a), withoutName(b), '', []);
    const nameChanged = sampleName(a) !== sampleName(b);
    if (fields.length) {
      const entry = { from: i, to: j, name: sampleName(b), fields };
      if (nameChanged) entry.oldName = sampleName(a);
      out.changed.push(entry);
    } else if (nameChanged) out.renamed.push({ from: i, to: j, oldName: sampleName(a), name: sampleName(b) });
    else if (i !== j) out.moved.push({ from: i, to: j, name: sampleName(b) });
  }
  for (const j of [...match.newFree].sort(byNumber)) out.added.push({ index: j, name: sampleName(B[j]), source: describeSample(B[j]) });
  for (const i of [...match.oldFree].sort(byNumber)) out.removed.push({ index: i, name: sampleName(A[i]), source: describeSample(A[i]) });
  return out;
}

// ---------------------------------------------------------------- patterns

// An instrument as both songs can compare it: the new song's index, or "old:i" for an old
// sample with no counterpart. A cell that only changed its number because samples shifted
// therefore compares equal.
const tokenOf = (ins, map) => (ins === undefined || ins === null ? undefined
  : map ? (map.has(ins) ? map.get(ins) : `old:${ins}`) : ins);

const present = (v) => v !== undefined && v !== null && v !== '';

// A channel's cells, normalized: [row, { note, instrument, vol, fx }] with empty fields and
// empty cells left out, sorted by row. Built only for the patterns that are compared cell by cell.
function channelEvents(ch, map) {
  const evs = [];
  if (!object(ch) && !Array.isArray(ch)) return evs;
  for (const [r, ev] of Object.entries(ch)) {
    if (!object(ev)) continue;
    const e = {};
    if (present(ev.note)) e.note = ev.note;
    const ins = tokenOf(ev.instrument, map);
    if (ins !== undefined) e.instrument = ins;
    if (present(ev.vol)) e.vol = ev.vol;
    if (present(ev.fx)) e.fx = ev.fx;
    evs.push([Number(r), e]); // an empty event too: the IT writer packs it into the pattern
  }
  return evs.sort((x, y) => x[0] - y[0]);
}

const cellText = (e) => `${e.note ?? ''}|${e.instrument ?? ''}|${e.vol ?? ''}|${e.fx ?? ''}`;

// The hash of a channel's normalized cells, read straight from the song ('' for an empty one).
// Row keys of a valid song are canonical integers, which for...in visits in ascending order.
function channelKey(ch, map) {
  if (!object(ch) && !Array.isArray(ch)) return '';
  let cells = 0;
  hashStart();
  for (const r in ch) {
    if (!Object.hasOwn(ch, r)) continue;
    const ev = ch[r];
    if (!object(ev)) continue;
    const ins = tokenOf(ev.instrument, map);
    const note = present(ev.note), vol = present(ev.vol), fx = present(ev.fx);
    cells++;
    feed(r); feedCode(58);
    if (note) feed(ev.note); feedCode(124);
    if (ins !== undefined) feed(String(ins)); feedCode(124);
    if (vol) feed(ev.vol); feedCode(124);
    if (fx) feed(ev.fx); feedCode(59);
  }
  return cells ? hashEnd() : '';
}

function prepPattern(p, map) {
  const channels = (Array.isArray(p?.channels) ? p.channels : []).map((ch) => {
    let evs = null;
    return { key: channelKey(ch, map), get evs() { return (evs ??= channelEvents(ch, map)); } };
  });
  const rows = p?.rows;
  return { rows, name: typeof p?.name === 'string' ? p.name : '', channels, key: `${rows}|${channels.map((c) => c.key).join(',')}` };
}

function matchPatterns(PA, PB) {
  const pairs = new Map(), oldFree = freeSet(PA.length), newFree = freeSet(PB.length);
  pairByKey(PA.map((p) => p.key), PB.map((p) => p.key), oldFree, newFree, pairs);
  // Closest content: count channels (same index, not empty) whose events are identical, found
  // through an index of channel hashes rather than by comparing cells of every pair.
  const index = new Map();
  for (const j of newFree) PB[j].channels.forEach((c, k) => {
    if (!c.key) return;
    const key = `${k}/${c.key}`;
    if (!index.has(key)) index.set(key, []);
    index.get(key).push(j);
  });
  const scores = new Map();
  for (const i of oldFree) PA[i].channels.forEach((c, k) => {
    for (const j of (c.key && index.get(`${k}/${c.key}`)) || []) {
      const key = i * 65536 + j;
      scores.set(key, (scores.get(key) ?? 0) + 1);
    }
  });
  const candidates = [...scores].map(([key, score]) => ({ i: Math.floor(key / 65536), j: key % 65536, score }))
    .sort((x, y) => y.score - x.score || Math.abs(x.i - x.j) - Math.abs(y.i - y.j) || x.i - y.i || x.j - y.j);
  for (const { i, j } of candidates) {
    if (!oldFree.has(i) || !newFree.has(j)) continue;
    pairs.set(i, j); oldFree.delete(i); newFree.delete(j);
  }
  pairInGaps(PA.length, PB.length, oldFree, newFree, pairs);
  return { pairs, oldFree, newFree };
}

const eventOut = (e) => ({ ...e });
const fieldChanges = (o, n, skip = []) => {
  const f = {};
  for (const k of ['note', 'instrument', 'vol', 'fx']) if (!skip.includes(k) && o[k] !== n[k]) f[k] = [o[k] ?? null, n[k] ?? null];
  return f;
};

// Nearest free row of a sorted list, searching outwards from `row`; ties go to the earlier row.
function nearest(rows, used, row) {
  let lo = 0, hi = rows.length;
  while (lo < hi) { const mid = (lo + hi) >> 1; if (rows[mid] < row) lo = mid + 1; else hi = mid; }
  let left = lo - 1, right = lo;
  while (left >= 0 && used.has(left)) left--;
  while (right < rows.length && used.has(right)) right++;
  if (left < 0 && right >= rows.length) return -1;
  if (left < 0) return right;
  if (right >= rows.length) return left;
  return row - rows[left] <= rows[right] - row ? left : right;
}

/** Per-row differences of one channel: added, removed, moved, repitched and changed cells. */
function diffChannel(oldEvs, newEvs) {
  const om = new Map(oldEvs), nm = new Map(newEvs);
  const rows = [...new Set([...om.keys(), ...nm.keys()])].sort(byNumber);
  let added = [], removed = [];
  const repitched = [], changed = [], moved = [];
  for (const r of rows) {
    const o = om.get(r), n = nm.get(r);
    if (!n) { removed.push({ row: r, event: eventOut(o) }); continue; }
    if (!o) { added.push({ row: r, event: eventOut(n) }); continue; }
    if (cellText(o) === cellText(n)) continue;
    if (o.note !== undefined && n.note !== undefined && o.note !== n.note) {
      const entry = { row: r, from: o.note, to: n.note };
      const rest = fieldChanges(o, n, ['note']);
      if (Object.keys(rest).length) entry.changes = rest;
      repitched.push(entry);
    } else changed.push({ row: r, fields: fieldChanges(o, n) });
  }
  // A note moved in time: a removed cell and an added cell with the same note and instrument.
  const byKey = new Map();
  added.forEach((a, k) => {
    if (a.event.note === undefined) return;
    const key = `${a.event.note}|${a.event.instrument ?? ''}`;
    if (!byKey.has(key)) byKey.set(key, { rows: [], idx: [], used: new Set() });
    const g = byKey.get(key); g.rows.push(a.row); g.idx.push(k);
  });
  const takenAdded = new Set(), takenRemoved = new Set();
  removed.forEach((d, k) => {
    if (d.event.note === undefined) return;
    const g = byKey.get(`${d.event.note}|${d.event.instrument ?? ''}`);
    if (!g) return;
    const at = nearest(g.rows, g.used, d.row);
    if (at < 0) return;
    g.used.add(at);
    const a = added[g.idx[at]];
    takenAdded.add(g.idx[at]); takenRemoved.add(k);
    const entry = { from: d.row, to: a.row, note: d.event.note };
    if (d.event.instrument !== undefined) entry.instrument = d.event.instrument;
    const rest = fieldChanges(d.event, a.event, ['note', 'instrument']);
    if (Object.keys(rest).length) entry.changes = rest;
    moved.push(entry);
  });
  added = added.filter((_, k) => !takenAdded.has(k));
  removed = removed.filter((_, k) => !takenRemoved.has(k));
  moved.sort((x, y) => x.from - y.from || x.to - y.to);
  return { added, removed, moved, repitched, changed };
}

const channelLabel = (song, c) => {
  const names = song?.channelnames;
  const n = object(names) || Array.isArray(names) ? names[c] : undefined;
  return typeof n === 'string' && n ? n : `ch${c}`;
};

function diffPattern(pa, pb, from, to, labelOf) {
  const out = { from, to };
  if (pa.rows !== pb.rows) out.rows = [pa.rows, pb.rows];
  if (pa.name !== pb.name) out.name = [pa.name, pb.name];
  out.channels = [];
  const n = Math.max(pa.channels.length, pb.channels.length);
  for (let c = 0; c < n; c++) {
    const o = pa.channels[c], nw = pb.channels[c];
    if (!o) { out.channels.push({ channel: c, name: labelOf(c), status: 'added', events: nw.evs.length }); continue; }
    if (!nw) { out.channels.push({ channel: c, name: labelOf(c), status: 'removed', events: o.evs.length }); continue; }
    if (o.key === nw.key) continue;
    out.channels.push({ channel: c, name: labelOf(c), ...diffChannel(o.evs, nw.evs) });
  }
  return out;
}

// ---------------------------------------------------------------- implicit instruments

const pitched = (n) => typeof n === 'string' && n !== '==' && n !== '^^' && n !== '';
const JUMP = /^B([0-9A-Fa-f]{2})$/;

/**
 * The cells of a SID song whose note plays the default instrument: a note on a channel that has
 * had no instrument since playback started (the song's start or a `sid.sections` start), which
 * tools/sid-tracks.js plays with instrument 0. Over-approximates the compiler's walk: slots are
 * walked in order from each start, and a slot holding a B jump is also walked from its target.
 * Returns a Set of "pattern/channel/row".
 */
function defaultInstrumentCells(song) {
  const cells = new Set(), order = Array.isArray(song.order) ? song.order : [];
  const nch = Math.max(0, ...(song.patterns ?? []).map((p) => (Array.isArray(p?.channels) ? p.channels.length : 0)));
  const all = (1 << Math.min(nch, 30)) - 1;
  const work = [[0, all], ...Object.values(object(song.sid?.sections) ? song.sid.sections : {})
    .filter(Number.isInteger).map((o) => [o, all])];
  const seen = new Set();
  while (work.length) {
    let [k, unset] = work.pop();
    for (; k < order.length && unset; k++) {
      const key = `${k}|${unset}`;
      if (seen.has(key)) break;
      seen.add(key);
      const p = order[k], pat = song.patterns?.[p];
      if (!pat || !Array.isArray(pat.channels)) continue;
      const before = unset;
      pat.channels.forEach((ch, c) => {
        if (!(unset & (1 << c)) || (!object(ch) && !Array.isArray(ch))) return;
        for (const [r, ev] of Object.entries(ch).sort((x, y) => x[0] - y[0])) {
          if (!object(ev)) continue;
          if (Number.isInteger(ev.instrument)) { unset &= ~(1 << c); break; }
          if (pitched(ev.note)) cells.add(`${p}/${c}/${r}`);
        }
      });
      for (const ch of pat.channels) for (const ev of Object.values(object(ch) || Array.isArray(ch) ? ch : {})) {
        const m = object(ev) && typeof ev.fx === 'string' && JUMP.exec(ev.fx);
        if (m) work.push([parseInt(m[1], 16), before]);
      }
    }
  }
  return cells;
}

// ---------------------------------------------------------------- order

/**
 * Alignment of two sequences: the longest common subsequence, after the common prefix and
 * suffix are taken off. A middle too large for the table is reported as replaced whole.
 * Returns [oldPos, newPos] pairs of the kept elements.
 */
const LCS_CELLS = 4_000_000;
function lcs(x, y) {
  const keep = [];
  let s = 0;
  while (s < x.length && s < y.length && x[s] === y[s]) { keep.push([s, s]); s++; }
  let ex = x.length, ey = y.length;
  const tail = [];
  while (ex > s && ey > s && x[ex - 1] === y[ey - 1]) { ex--; ey--; tail.push([ex, ey]); }
  const n = ex - s, m = ey - s;
  if (n > 0 && m > 0 && n * m <= LCS_CELLS) {
    const w = m + 1, t = new Uint32Array((n + 1) * w);
    for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--)
      t[i * w + j] = x[s + i] === y[s + j] ? t[(i + 1) * w + j + 1] + 1 : Math.max(t[(i + 1) * w + j], t[i * w + j + 1]);
    let i = 0, j = 0;
    while (i < n && j < m) {
      if (x[s + i] === y[s + j]) { keep.push([s + i, s + j]); i++; j++; }
      else if (t[(i + 1) * w + j] >= t[i * w + j + 1]) i++;
      else j++;
    }
  }
  return keep.concat(tail.reverse());
}

const patternRows = (song, p) => (Number.isInteger(song.patterns?.[p]?.rows) ? song.patterns[p].rows : 0);
const orderRows = (song) => (song.order ?? []).reduce((n, p) => n + patternRows(song, p), 0);

function diffOrder(a, b, ids) {
  const keep = lcs(ids.old, ids.new);
  const keptOld = new Set(keep.map(([i]) => i)), keptNew = new Set(keep.map(([, j]) => j));
  const posMap = new Map(keep);
  const removed = [], inserted = [], moved = [];
  ids.old.forEach((id, i) => { if (!keptOld.has(i)) removed.push({ at: i, pattern: a.order[i], id }); });
  ids.new.forEach((id, j) => { if (!keptNew.has(j)) inserted.push({ at: j, pattern: b.order[j], id }); });
  // A slot taken out in one place and put back in another is a move.
  const pool = new Map();
  inserted.forEach((s, k) => { if (!pool.has(s.id)) pool.set(s.id, []); pool.get(s.id).push(k); });
  const usedIns = new Set(), usedRem = new Set();
  removed.forEach((s, k) => {
    const list = pool.get(s.id);
    if (!list?.length) return;
    const q = list.shift();
    usedIns.add(q); usedRem.add(k);
    moved.push({ from: s.at, to: inserted[q].at, pattern: inserted[q].pattern });
    posMap.set(s.at, inserted[q].at);
  });
  const strip = ({ at, pattern }) => ({ at, pattern });
  return {
    before: { slots: a.order.length, rows: orderRows(a) },
    after: { slots: b.order.length, rows: orderRows(b) },
    inserted: inserted.filter((_, k) => !usedIns.has(k)).map(strip),
    removed: removed.filter((_, k) => !usedRem.has(k)).map(strip),
    moved,
    posMap,
  };
}

// ---------------------------------------------------------------- adaptive

// Where the order of entries changes what is built or played, and why (docs/song-diff.md).
export const ORDER_MATTERS = Object.freeze({
  layers: 'runtimes apply layers in list order, so a channel in two layers sounds as the later one says; the manifest lists them in this order',
  sidSections: 'the SID compiler walks sections in key order, and an order reached in more than one way is compiled for its first arrival',
});

// The relative order of the items two lists share, when it differs: [shared names in the old
// order, the same items in the new order]. `pairs` maps an old index to a new index.
function reorder(pairs, oldNames, newNames) {
  const kept = [...pairs].sort((x, y) => x[0] - y[0]);
  const byNew = [...kept].sort((x, y) => x[1] - y[1]);
  if (kept.every(([, j], k) => j === byNew[k][1])) return null;
  return { from: kept.map(([i]) => oldNames[i]), to: byNew.map(([, j]) => newNames[j]) };
}

function diffKeys(a, b, keys, prefix = '') {
  const out = [];
  for (const k of keys) if (!same(a?.[k], b?.[k])) out.push(changeOf({ key: `${prefix}${k}` }, a?.[k], b?.[k]));
  return out;
}

function diffLayers(la, lb) {
  const out = { added: [], removed: [], renamed: [], changed: [], reordered: [] };
  const A = (Array.isArray(la) ? la : []).filter(object), B = (Array.isArray(lb) ? lb : []).filter(object);
  const nameKeys = (list) => list.map((l) => (typeof l.name === 'string' ? `name:${l.name}` : null));
  const pairs = new Map(), oldFree = freeSet(A.length), newFree = freeSet(B.length);
  pairByKey(nameKeys(A), nameKeys(B), oldFree, newFree, pairs);
  pairByKey(A.map((l) => canonical(withoutName(l))), B.map((l) => canonical(withoutName(l))), oldFree, newFree, pairs);
  for (const [i, j] of [...pairs].sort((x, y) => x[0] - y[0])) {
    const a = A[i], b = B[j];
    if (a.name !== b.name) { out.renamed.push({ from: a.name, to: b.name }); continue; }
    const keys = [...new Set([...Object.keys(a), ...Object.keys(b)])].filter((k) => k !== 'name').sort();
    const fields = diffKeys(a, b, keys);
    if (fields.length) out.changed.push({ name: b.name, fields });
  }
  const moved = reorder(pairs, A.map((l) => l.name), B.map((l) => l.name));
  if (moved) out.reordered.push({ ...moved, why: ORDER_MATTERS.layers });
  for (const j of [...newFree].sort(byNumber)) out.added.push({ name: B[j].name, channels: B[j].channels, above: B[j].above });
  for (const i of [...oldFree].sort(byNumber)) out.removed.push({ name: A[i].name, channels: A[i].channels, above: A[i].above });
  return out;
}

const rangeIds = (ids, r) => (Array.isArray(r) && r.length === 2 ? ids.slice(r[0], r[1] + 1).join(',') : null);

function diffSections(sa, sb, ids) {
  const out = { added: [], removed: [], renamed: [], changed: [], shifted: [] };
  const A = object(sa) ? sa : {}, B = object(sb) ? sb : {};
  const music = (side, r) => rangeIds(ids[side], r);
  const goneOld = [], newOnly = new Set(Object.keys(B).filter((k) => !Object.hasOwn(A, k)));
  for (const name of Object.keys(A)) {
    if (!Object.hasOwn(B, name)) { goneOld.push(name); continue; }
    const ra = A[name], rb = B[name];
    if (music('old', ra) === music('new', rb)) { if (!same(ra, rb)) out.shifted.push({ name, from: ra, to: rb }); }
    else out.changed.push({ name, from: ra, to: rb });
  }
  for (const name of goneOld) {
    const m = music('old', A[name]);
    const to = [...newOnly].find((k) => music('new', B[k]) === m);
    if (to !== undefined) { newOnly.delete(to); out.renamed.push({ from: name, to, range: [A[name], B[to]] }); }
    else out.removed.push({ name, range: A[name] });
  }
  for (const name of newOnly) out.added.push({ name, range: B[name] });
  return out;
}

const ADAPTIVE_KNOWN = new Set(['layers', 'sections', 'loop']);
function diffAdaptive(a, b, ids) {
  const pa = a.adaptive, pb = b.adaptive;
  const out = { present: [pa !== undefined, pb !== undefined] };
  if (pa === undefined && pb === undefined) return out;
  out.layers = diffLayers(pa?.layers, pb?.layers);
  out.sections = diffSections(pa?.sections, pb?.sections, ids);
  if (pa?.loop !== pb?.loop) out.loop = [pa?.loop ?? null, pb?.loop ?? null];
  const keys = [...new Set([...Object.keys(pa ?? {}), ...Object.keys(pb ?? {})])].filter((k) => !ADAPTIVE_KNOWN.has(k)).sort();
  out.other = diffKeys(pa, pb, keys);
  return out;
}

// ---------------------------------------------------------------- sid

function diffSid(a, b, sampleMap, posMap) {
  const pa = a.sid, pb = b.sid;
  const out = { present: [pa !== undefined, pb !== undefined], changed: [], shifted: [], reordered: [] };
  if (pa === undefined && pb === undefined) return out;
  const A = object(pa) ? pa : {}, B = object(pb) ? pb : {};
  const posFollows = (x, y) => Number.isInteger(x) && Number.isInteger(y) && posMap.get(x) === y;
  for (const k of [...new Set([...Object.keys(A), ...Object.keys(B)])].sort()) {
    const x = A[k], y = B[k];
    if (k === 'loop' && x !== y && posFollows(x, y)) { out.shifted.push({ key: k, from: x, to: y }); continue; }
    if (k === 'sections' && object(x) && object(y)) {
      for (const n of [...new Set([...Object.keys(x), ...Object.keys(y)])].sort()) {
        if (x[n] === y[n]) continue;
        if (posFollows(x[n], y[n])) out.shifted.push({ key: `sections.${n}`, from: x[n], to: y[n] });
        else out.changed.push({ key: `sections.${n}`, from: x[n] ?? null, to: y[n] ?? null });
      }
      const ox = Object.keys(x), oy = Object.keys(y);
      const pairs = new Map(ox.flatMap((n, i) => (Object.hasOwn(y, n) ? [[i, oy.indexOf(n)]] : [])));
      const moved = reorder(pairs, ox, oy);
      if (moved) out.reordered.push({ key: 'sections', ...moved, why: ORDER_MATTERS.sidSections });
      continue;
    }
    if (k === 'sfx' && Array.isArray(x) && Array.isArray(y)) {
      // An effect's instrument is a sample index: compare it through the sample matching.
      const mapped = x.map((e) => (object(e) && Number.isInteger(e.instrument) ? { ...e, instrument: tokenOf(e.instrument, sampleMap) } : e));
      const n = Math.max(x.length, y.length);
      for (let i = 0; i < n; i++) if (!same(mapped[i], y[i])) out.changed.push({ key: `sfx[${i}]`, from: x[i] ?? null, to: y[i] ?? null });
      continue;
    }
    if (!same(x, y)) out.changed.push({ key: k, from: x ?? null, to: y ?? null });
  }
  return out;
}

// ---------------------------------------------------------------- settings

// The module's channel-name table (vendor/itwriter): written up to the highest channel listed,
// whatever its value, with '' for a channel listed as null or not listed below that.
function channelNameTable(names) {
  if (!object(names) && !Array.isArray(names)) return [];
  const keys = Object.keys(names).map(Number).filter(Number.isInteger);
  const n = keys.length ? Math.max(...keys) + 1 : 0;
  return Array.from({ length: n }, (_, c) => (typeof names[c] === 'string' ? names[c] : ''));
}

function diffSettings(a, b) {
  const changed = [];
  for (const k of SETTINGS) {
    const def = DEFAULTS[k] ?? (k === 'title' || k === 'message' ? '' : undefined);
    const x = a[k] ?? def, y = b[k] ?? def;
    if (x !== y) changed.push({ key: k, from: x, to: y });
  }
  const na = channelNameTable(a.channelnames), nb = channelNameTable(b.channelnames);
  for (let c = 0; c < Math.max(na.length, nb.length); c++)
    if (na[c] !== nb[c]) changed.push({ key: `channelnames[${c}]`, from: na[c] ?? null, to: nb[c] ?? null });
  for (const k of ['channelpan', 'channelvol']) {
    const x = Array.isArray(a[k]) ? a[k] : [], y = Array.isArray(b[k]) ? b[k] : [];
    for (let c = 0; c < Math.max(x.length, y.length); c++) {
      const u = x[c] ?? DEFAULTS[k], v = y[c] ?? DEFAULTS[k];
      if (u !== v) changed.push({ key: `${k}[${c}]`, from: u, to: v });
    }
  }
  const other = [...new Set([...Object.keys(a), ...Object.keys(b)])].filter((k) => !KNOWN_TOP.has(k)).sort();
  for (const d of diffKeys(a, b, other)) changed.push(d);
  return { changed };
}

// ---------------------------------------------------------------- the diff

const count = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const sectionCount = (s) => s.added.length + s.removed.length + s.renamed.length + s.changed.length;
const layerCount = (l) => l.added.length + l.removed.length + l.renamed.length + l.changed.length + l.reordered.length;

function groupState(r) {
  const s = r.samples, p = r.patterns, o = r.order, ad = r.adaptive, sid = r.sid;
  return {
    settings: r.settings.changed.length > 0,
    samples: s.added.length + s.removed.length + s.moved.length + s.renamed.length + s.changed.length > 0,
    patterns: p.added.length + p.removed.length + p.moved.length + p.changed.length > 0,
    order: o.inserted.length + o.removed.length + o.moved.length > 0,
    adaptive: ad.present[0] !== ad.present[1] || (ad.present[0] && (layerCount(ad.layers) + sectionCount(ad.sections) +
      ad.sections.shifted.length + ad.other.length > 0 || ad.loop !== undefined)),
    sid: sid.present[0] !== sid.present[1] || sid.changed.length + sid.shifted.length + sid.reordered.length > 0,
  };
}

function summarize(r, a, b) {
  const st = groupState(r);
  const parts = [];
  const p = r.patterns;
  if (p.changed.length) {
    const chans = [...new Set(p.changed.flatMap((c) => c.channels.map((x) => x.name)))];
    const extra = p.changed.filter((c) => c.rows || c.name).length;
    parts.push(`${count(p.changed.length, 'pattern')} changed${chans.length ? ` (channels ${chans.join(', ')})` : extra ? ' (rows or name only)' : ''}`);
  }
  if (p.added.length) parts.push(`${count(p.added.length, 'pattern')} added`);
  if (p.removed.length) parts.push(`${count(p.removed.length, 'pattern')} removed`);
  if (p.moved.length) parts.push(`${count(p.moved.length, 'pattern')} renumbered`);
  if (!st.patterns) parts.push('no pattern changed');
  const o = r.order;
  if (st.order) {
    const d = o.after.slots - o.before.slots;
    const bits = [];
    if (o.inserted.length) bits.push(`+${count(o.inserted.length, 'slot')}`);
    if (o.removed.length) bits.push(`-${count(o.removed.length, 'slot')}`);
    if (o.moved.length) bits.push(`${count(o.moved.length, 'slot')} moved`);
    parts.push(`order ${bits.join(', ')} (${o.before.slots} → ${o.after.slots} slots${d || o.before.rows !== o.after.rows ? `, ${o.before.rows} → ${o.after.rows} rows` : ''})`);
  } else if (o.before.rows !== o.after.rows) parts.push(`order unchanged, ${o.before.rows} → ${o.after.rows} rows`);
  else parts.push('order unchanged');
  const s = r.samples;
  if (st.samples) {
    const bits = [];
    if (s.added.length) bits.push(`${count(s.added.length, 'sample')} added`);
    if (s.removed.length) bits.push(`${count(s.removed.length, 'sample')} removed`);
    if (s.changed.length) bits.push(`${count(s.changed.length, 'sample')} changed`);
    if (s.renamed.length) bits.push(`${count(s.renamed.length, 'sample')} renamed`);
    if (s.moved.length) bits.push(`${count(s.moved.length, 'sample')} renumbered`);
    parts.push(bits.join(', '));
  } else parts.push('no sample changed');
  parts.push(st.settings ? `settings changed (${[...new Set(r.settings.changed.map((c) => c.key.replace(/\[\d+\]$/, '')))].join(', ')})` : 'settings unchanged');
  const ad = r.adaptive;
  if (!ad.present[0] && !ad.present[1]) parts.push('no adaptive block');
  else if (!ad.present[0]) parts.push('adaptive block added');
  else if (!ad.present[1]) parts.push('adaptive block removed');
  else if (!st.adaptive) parts.push('adaptive unchanged');
  else {
    const bits = [];
    const nl = layerCount(ad.layers) - ad.layers.reordered.length;
    if (nl) bits.push(`${count(nl, 'layer')} changed`);
    if (ad.layers.reordered.length) bits.push('layers reordered');
    if (sectionCount(ad.sections)) bits.push(`${count(sectionCount(ad.sections), 'section')} changed`);
    if (ad.sections.shifted.length) bits.push(`${count(ad.sections.shifted.length, 'section')} renumbered with the order (same music)`);
    if (ad.loop) bits.push('loop changed');
    if (ad.other.length) bits.push(`${count(ad.other.length, 'other key')} changed`);
    parts.push(`adaptive: ${bits.join(', ')}`);
  }
  const sid = r.sid;
  if (sid.present[0] || sid.present[1]) {
    if (!sid.present[0]) parts.push('sid block added');
    else if (!sid.present[1]) parts.push('sid block removed');
    else if (!st.sid) parts.push('sid unchanged');
    else {
      const bits = [];
      if (sid.changed.length) bits.push(`${count(sid.changed.length, 'key')} changed`);
      if (sid.reordered.length) bits.push(`${sid.reordered.map((x) => x.key).join(', ')} reordered`);
      if (sid.shifted.length) bits.push(`${count(sid.shifted.length, 'position')} renumbered with the order`);
      parts.push(`sid: ${bits.join(', ')}`);
    }
  }
  const untouched = Object.entries(st).filter(([k, v]) => !v && (k !== 'adaptive' || ad.present[0]) && (k !== 'sid' || sid.present[0])).map(([k]) => k);
  const changedAny = Object.values(st).some(Boolean);
  const text = changedAny ? `${parts.join('; ')}. Untouched: ${untouched.length ? untouched.join(', ') : 'nothing'}.`
    : `The songs are musically identical (${count(b.patterns.length, 'pattern')}, ${count(b.samples.length, 'sample')}, ${count(b.order.length, 'order slot')}).`;
  return { text, untouched, identical: !changedAny, state: st };
}

/**
 * Compare two valid songs. Pure: reads its arguments, never changes them.
 * @param {object} a the old song
 * @param {object} b the new song
 * @returns {object} the structured result (docs/song-diff.md, "The JSON result")
 */
export function diffSongs(a, b) {
  const sa = Array.isArray(a.samples) ? a.samples : [], sb = Array.isArray(b.samples) ? b.samples : [];
  const sm = matchSamples(sa, sb);
  const samples = diffSamples(sa, sb, sm);

  const PA = (a.patterns ?? []).map((p) => prepPattern(p, sm.pairs));
  const PB = (b.patterns ?? []).map((p) => prepPattern(p, null));
  const pm = matchPatterns(PA, PB);
  const labelOf = (c) => channelLabel(b, c) !== `ch${c}` ? channelLabel(b, c) : channelLabel(a, c);
  const patterns = { added: [], removed: [], moved: [], changed: [] };
  for (const [i, j] of [...pm.pairs].sort((x, y) => x[0] - y[0])) {
    if (PA[i].key === PB[j].key && PA[i].name === PB[j].name) { if (i !== j) patterns.moved.push({ from: i, to: j }); continue; }
    patterns.changed.push(diffPattern(PA[i], PB[j], i, j, labelOf));
  }
  // A SID note with no instrument before it plays instrument 0: when index 0 now holds another
  // sample, such a note plays another instrument although its cell is unchanged.
  const oldDefault = sm.pairs.has(0) ? sm.pairs.get(0) : 'old:0';
  if ((a.sid !== undefined || b.sid !== undefined) && oldDefault !== 0 && sb.length) {
    const marks = new Map(); // new pattern -> channel -> rows
    const mark = (p, c, r) => {
      if (!marks.has(p)) marks.set(p, new Map());
      const m = marks.get(p);
      if (!m.has(c)) m.set(c, new Set());
      m.get(c).add(r);
    };
    for (const key of defaultInstrumentCells(b)) { const [p, c, r] = key.split('/').map(Number); mark(p, c, r); }
    for (const key of defaultInstrumentCells(a)) {
      const [p, c, r] = key.split('/').map(Number);
      if (pm.pairs.has(p)) mark(pm.pairs.get(p), c, r);
    }
    const byTo = new Map(patterns.changed.map((x) => [x.to, x]));
    for (const [i, j] of [...pm.pairs].sort((x, y) => x[0] - y[0])) {
      if (!marks.has(j)) continue;
      const list = [];
      for (const [c, rows] of [...marks.get(j)].sort((x, y) => x[0] - y[0])) {
        const ch = b.patterns[j]?.channels?.[c];
        const hits = [...rows].sort(byNumber).filter((r) => pitched(ch?.[r]?.note) && ch[r].instrument === undefined)
          .map((r) => ({ row: r, note: ch[r].note, from: oldDefault, to: 0 }));
        if (hits.length) list.push([c, hits]);
      }
      if (!list.length) continue;
      let entry = byTo.get(j);
      if (!entry) {
        entry = { from: i, to: j, channels: [] };
        patterns.changed.push(entry);
        patterns.moved = patterns.moved.filter((m) => m.to !== j);
      }
      for (const [c, hits] of list) {
        let chan = entry.channels.find((x) => x.channel === c && !x.status);
        if (!chan) {
          if (entry.channels.some((x) => x.channel === c)) continue; // a channel added or removed
          chan = { channel: c, name: labelOf(c), added: [], removed: [], moved: [], repitched: [], changed: [] };
          entry.channels.push(chan);
          entry.channels.sort((x, y) => x.channel - y.channel);
        }
        chan.implicit = hits;
      }
    }
    patterns.changed.sort((x, y) => x.from - y.from);
  }
  for (const j of [...pm.newFree].sort(byNumber)) patterns.added.push({ index: j, rows: PB[j].rows });
  for (const i of [...pm.oldFree].sort(byNumber)) patterns.removed.push({ index: i, rows: PA[i].rows });

  // Order slots compare by pattern identity: an old pattern stands for its new counterpart.
  const ids = {
    old: (a.order ?? []).map((p) => (pm.pairs.has(p) ? String(pm.pairs.get(p)) : `old:${p}`)),
    new: (b.order ?? []).map((p) => String(p)),
  };
  const { posMap, ...order } = diffOrder(a, b, ids);
  const result = {
    identical: false,
    summary: '',
    untouched: [],
    settings: diffSettings(a, b),
    samples,
    patterns,
    order,
    adaptive: diffAdaptive(a, b, ids),
    sid: diffSid(a, b, sm.pairs, posMap),
  };
  const s = summarize(result, a, b);
  result.identical = s.identical;
  result.summary = s.text;
  result.untouched = s.untouched;
  return result;
}

// ---------------------------------------------------------------- text

const show = (v) => {
  if (v === null || v === undefined) return '(none)';
  const t = typeof v === 'string' ? JSON.stringify(v) : canonical(v);
  return t.length > 80 ? `${t.slice(0, 77)}...` : t;
};
// An explicit null against an absent value reads "null" against "(none)".
const sideText = (x, side) => (x[side] === null && x.absent && x.absent !== side ? 'null' : show(x[side]));
const change = (x) => `${sideText(x, 'from')} → ${sideText(x, 'to')}`;
const insText = (ins) => (typeof ins === 'string' ? `i(${ins.replace(':', ' ')})` : `i${ins}`);
const eventText = (e) => [e.note, e.instrument !== undefined ? insText(e.instrument) : undefined, e.vol, e.fx].filter((x) => x !== undefined).join(' ') || '(empty cell)';
const fieldText = (f) => Object.entries(f).map(([k, [x, y]]) => {
  const v = (z) => (z === null ? '(none)' : k === 'instrument' ? insText(z) : z);
  return `${k === 'instrument' ? 'instrument' : k} ${v(x)} → ${v(y)}`;
}).join(', ');
const range = (r) => (Array.isArray(r) ? `[${r.join(', ')}]` : show(r));

// Runs of renumbered items: "0-11 → 1-12" for consecutive moves by the same offset.
function runs(moves) {
  const out = [];
  for (const m of moves) {
    const last = out[out.length - 1];
    if (last && m.from === last.from2 + 1 && m.to === last.to2 + 1) { last.from2 = m.from; last.to2 = m.to; }
    else out.push({ from: m.from, to: m.to, from2: m.from, to2: m.to });
  }
  return out.map((r) => (r.from === r.from2 ? `${r.from} → ${r.to}` : `${r.from}-${r.from2} → ${r.to}-${r.to2}`));
}

/**
 * The result as text: the summary, what is untouched, then each group that changed.
 * @param {object} r a diffSongs result
 * @param {{ maxLines?: number }} [options] cell lines shown per channel (default 32)
 */
export function formatDiff(r, { maxLines = 32 } = {}) {
  const lines = [`summary: ${r.summary}`];
  const st = groupState(r);
  if (st.settings) {
    lines.push('', 'settings');
    for (const c of r.settings.changed) lines.push(`  ~ ${c.key}: ${change(c)}`);
  }
  if (st.samples) {
    const s = r.samples;
    lines.push('', 'samples');
    const nm = (n) => (n ? ` "${n}"` : '');
    for (const x of s.added) lines.push(`  + ${x.index}${nm(x.name)} (${x.source})`);
    for (const x of s.removed) lines.push(`  - ${x.index}${nm(x.name)} (${x.source})`);
    for (const x of s.renamed) lines.push(`  ~ ${x.from === x.to ? x.to : `${x.from} → ${x.to}`}: renamed "${x.oldName}" → "${x.name}"`);
    for (const x of s.changed) {
      lines.push(`  ~ ${x.from === x.to ? x.to : `${x.from} → ${x.to}`}${nm(x.name)}${x.oldName !== undefined ? ` (was "${x.oldName}")` : ''}`);
      for (const f of x.fields) lines.push(`      ${f.path}: ${change(f)}`);
    }
    if (s.moved.length) lines.push(`  renumbered: ${runs(s.moved).join(', ')}`);
  }
  if (st.patterns) {
    const p = r.patterns;
    lines.push('', 'patterns');
    for (const x of p.added) lines.push(`  + ${x.index} (${x.rows} rows)`);
    for (const x of p.removed) lines.push(`  - ${x.index} (${x.rows} rows)`);
    if (p.moved.length) lines.push(`  renumbered: ${runs(p.moved).join(', ')}`);
    for (const x of p.changed) {
      const head = [`  ~ ${x.to}${x.from !== x.to ? ` (was ${x.from})` : ''}`];
      if (x.rows) head.push(`rows ${x.rows[0]} → ${x.rows[1]}`);
      if (x.name) head.push(`name ${show(x.name[0])} → ${show(x.name[1])}`);
      lines.push(head.join(': '));
      for (const c of x.channels) {
        const label = c.name === `ch${c.channel}` ? c.name : `${c.name} (ch${c.channel})`;
        if (c.status) { lines.push(`      ${c.status === 'added' ? '+' : '-'} channel ${label}, ${count(c.events, 'cell')}`); continue; }
        lines.push(`      ${label}`);
        const cl = [];
        for (const e of c.added) cl.push(`+ row ${e.row}: ${eventText(e.event)}`);
        for (const e of c.removed) cl.push(`- row ${e.row}: ${eventText(e.event)}`);
        for (const e of c.moved) cl.push(`> row ${e.from} → ${e.to}: ${eventText(e)}${e.changes ? `, ${fieldText(e.changes)}` : ''}`);
        for (const e of c.repitched) cl.push(`~ row ${e.row}: ${e.from} → ${e.to}${e.changes ? `, ${fieldText(e.changes)}` : ''}`);
        for (const e of c.changed) cl.push(`~ row ${e.row}: ${fieldText(e.fields)}`);
        for (const e of c.implicit ?? []) cl.push(`~ row ${e.row}: ${e.note} plays another instrument (implicit): ${insText(e.from)} → ${insText(e.to)}`);
        const rowOf = (t) => Number(/row (\d+)/.exec(t)[1]);
        cl.sort((u, v) => rowOf(u) - rowOf(v));
        for (const t of cl.slice(0, maxLines)) lines.push(`        ${t}`);
        if (cl.length > maxLines) lines.push(`        ... ${cl.length - maxLines} more (--json lists all)`);
      }
    }
  }
  if (st.order) {
    const o = r.order;
    lines.push('', `order: ${o.before.slots} → ${o.after.slots} slots, ${o.before.rows} → ${o.after.rows} rows`);
    for (const x of o.inserted) lines.push(`  + slot ${x.at}: pattern ${x.pattern}`);
    for (const x of o.removed) lines.push(`  - slot ${x.at} (was pattern ${x.pattern})`);
    for (const x of o.moved) lines.push(`  > slot ${x.from} → ${x.to}: pattern ${x.pattern}`);
  }
  if (st.adaptive) {
    const ad = r.adaptive;
    lines.push('', 'adaptive');
    if (!ad.present[0]) lines.push('  + adaptive block');
    if (!ad.present[1]) lines.push('  - adaptive block');
    const L = ad.layers, S = ad.sections;
    for (const x of L.added) lines.push(`  + layer ${x.name}: channels ${range(x.channels)}, above ${x.above}`);
    for (const x of L.removed) lines.push(`  - layer ${x.name}: channels ${range(x.channels)}, above ${x.above}`);
    for (const x of L.renamed) lines.push(`  ~ layer ${x.from} renamed ${x.to}`);
    for (const x of L.changed) lines.push(`  ~ layer ${x.name}: ${x.fields.map((f) => `${f.key} ${change(f)}`).join(', ')}`);
    for (const x of L.reordered) lines.push(`  ~ layer order: ${x.from.join(', ')} → ${x.to.join(', ')}`, `      (order matters: ${x.why})`);
    for (const x of S.added) lines.push(`  + section ${x.name} ${range(x.range)}`);
    for (const x of S.removed) lines.push(`  - section ${x.name} ${range(x.range)}`);
    for (const x of S.renamed) lines.push(`  ~ section ${x.from} renamed ${x.to} ${range(x.range[1])}`);
    for (const x of S.changed) lines.push(`  ~ section ${x.name} ${range(x.from)} → ${range(x.to)}: covers other music`);
    for (const x of S.shifted) lines.push(`  = section ${x.name} ${range(x.from)} → ${range(x.to)}: same music, renumbered with the order`);
    if (ad.loop) lines.push(`  ~ loop: ${show(ad.loop[0])} → ${show(ad.loop[1])}`);
    for (const x of ad.other) lines.push(`  ~ ${x.key}: ${change(x)}`);
  }
  if (st.sid) {
    const sid = r.sid;
    lines.push('', 'sid');
    if (!sid.present[0]) lines.push('  + sid block');
    if (!sid.present[1]) lines.push('  - sid block');
    for (const x of sid.changed) lines.push(`  ~ ${x.key}: ${change(x)}`);
    for (const x of sid.reordered) lines.push(`  ~ ${x.key} order: ${x.from.join(', ')} → ${x.to.join(', ')}`, `      (order matters: ${x.why})`);
    for (const x of sid.shifted) lines.push(`  = ${x.key}: ${x.from} → ${x.to}, same music, renumbered with the order`);
  }
  return lines.join('\n');
}
