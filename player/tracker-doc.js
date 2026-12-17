// Tracker document model: a song JSON plus an undo history of inverse operations.
// Browser-safe (no Node imports); the player's editing runs on this model.
//
// History is a linear stack of nodes. Every edit pushes a node with a fresh, never reused
// id; the opening state is node 0. undo() and redo() move between nodes, and a new edit
// after an undo drops the redo branch. `version` is the current node id; markSaved(version)
// remembers a node id (by default the current one), so a host that saves a snapshot marks that
// snapshot's version and an edit made while the save was in flight stays dirty. `dirty` is an
// identity test: edit A, save, undo, edit B is dirty although the history
// is as deep as when it was saved. Nodes store only what an edit changed (never a
// snapshot of the whole JSON). The undo stack keeps the newest maxHistory edits; older ones
// can no longer be undone (a saved version among them stays saved: dirty compares ids).

const clone = (x) => structuredClone(x);
const isIndex = (n) => Number.isInteger(n) && n >= 0;
const isIntIn = (n, min, max) => Number.isInteger(n) && n >= min && n <= max;
const isChanKey = (k) => /^(0|[1-9][0-9]*)$/.test(k);
const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const isSid = (j) => j.sid !== undefined;

const MAX_PATTERNS = 254;
const MAX_ORDER = 65534;
const MAX_ROWS = 1024;
const MAX_CHANNELS = 64;

function channelCountOf(json) {
  let n = 0;
  for (const p of json.patterns || []) n = Math.max(n, p?.channels?.length || 0);
  if (json.channelnames && typeof json.channelnames === 'object') {
    for (const k of Object.keys(json.channelnames)) if (isChanKey(k)) n = Math.max(n, Number(k) + 1);
  }
  return n;
}

function captureProp(obj, key) {
  return Object.hasOwn(obj, key) ? { has: true, value: clone(obj[key]) } : { has: false, value: undefined };
}

function restoreProp(obj, key, saved) {
  if (saved.has) obj[key] = clone(saved.value);
  else delete obj[key];
}

function captureOrderRefs(json) {
  return {
    adaptiveSections: isObject(json.adaptive) && isObject(json.adaptive.sections) ? clone(json.adaptive.sections) : null,
    sidLoop: isObject(json.sid) ? captureProp(json.sid, 'loop') : null,
    sidSections: isObject(json.sid) && isObject(json.sid.sections) ? clone(json.sid.sections) : null,
  };
}

function restoreOrderRefs(json, saved) {
  if (saved.adaptiveSections !== null && isObject(json.adaptive)) json.adaptive.sections = clone(saved.adaptiveSections);
  if (saved.sidLoop !== null && isObject(json.sid)) restoreProp(json.sid, 'loop', saved.sidLoop);
  if (saved.sidSections !== null && isObject(json.sid)) json.sid.sections = clone(saved.sidSections);
}

// The order a SID song loops to: a song without sid.loop loops to order 0 (sid/FORMAT.md), so
// a missing key counts as 0 when an order edit renumbers it, and is written only once the loop
// moves away from 0 (undo restores the song without it). No other order reference has a
// default: adaptive.loop names a section, and SID and adaptive sections are explicit.
const sidLoopOf = (sid) => (Object.hasOwn(sid, 'loop') ? sid.loop : 0);

function shiftOrderRefsOnInsert(json, at) {
  if (isObject(json.adaptive) && isObject(json.adaptive.sections)) {
    for (const range of Object.values(json.adaptive.sections)) {
      if (!Array.isArray(range) || range.length !== 2) continue;
      if (at <= range[0]) { range[0]++; range[1]++; }
      else if (at <= range[1]) range[1]++;
    }
  }
  if (isObject(json.sid)) {
    const loop = sidLoopOf(json.sid);
    if (Number.isInteger(loop) && loop >= at) json.sid.loop = loop + 1;
    if (isObject(json.sid.sections)) {
      for (const [k, v] of Object.entries(json.sid.sections)) {
        if (Number.isInteger(v) && v >= at) json.sid.sections[k] = v + 1;
      }
    }
  }
}

function checkOrderRemovableFromAdaptive(json, removedIndices) {
  if (!isObject(json.adaptive) || !isObject(json.adaptive.sections)) return;
  const removed = new Set(removedIndices);
  for (const [name, range] of Object.entries(json.adaptive.sections)) {
    if (!Array.isArray(range) || range.length !== 2) continue;
    let remaining = 0;
    for (let i = range[0]; i <= range[1]; i++) if (!removed.has(i)) remaining++;
    if (remaining === 0) {
      const what = removedIndices.length === 1 ? `order ${removedIndices[0]} is the only slot` : 'removing those order slots would empty';
      throw new Error(`${what} in adaptive section "${name}"`);
    }
  }
}

function shiftOrderRefsOnRemove(json, at, newLength) {
  if (isObject(json.adaptive) && isObject(json.adaptive.sections)) {
    for (const range of Object.values(json.adaptive.sections)) {
      if (!Array.isArray(range) || range.length !== 2) continue;
      if (at < range[0]) { range[0]--; range[1]--; }
      else if (at <= range[1]) range[1]--;
    }
  }
  if (isObject(json.sid)) {
    const loop = sidLoopOf(json.sid);
    if (Number.isInteger(loop)) {
      if (loop > at) json.sid.loop = loop - 1;
      else if (loop >= newLength) json.sid.loop = Math.max(0, newLength - 1);
    }
    if (isObject(json.sid.sections)) {
      for (const [k, v] of Object.entries(json.sid.sections)) {
        if (!Number.isInteger(v)) continue;
        if (v > at) json.sid.sections[k] = v - 1;
        else if (v >= newLength) json.sid.sections[k] = Math.max(0, newLength - 1);
      }
    }
  }
}

// A song holds order indexes in four places: adaptive.sections ([first, last] ranges),
// sid.loop, sid.sections, and the target of every Bxx (jump to order) effect in a pattern cell.
// (adaptive.loop names a section, not a slot.) Every order edit renumbers all four so each
// reference stays on the music it named:
// - insertOrder (and addPattern/duplicatePattern with insertOrderAt) moves targets at or after
//   the new slot up by one; a duplicated pattern's copied jumps move with the rest.
// - removeOrder and removePattern move later targets down. A jump whose target slot is removed
//   goes to the slot that takes its place (the next surviving one), or to the new last slot
//   when there is none, as sid.loop does; the method returns those jumps
//   ([{ pattern, channel, row, from, to }], pattern indexes as after the edit).
// - moveOrder permutes: every reference follows its slot, nothing is retargeted.
// - A jump cell belongs to a pattern, not to a slot: a pattern used in several slots has one
//   cell, and its target (an order index) is shifted once and serves every use.
// - A jump past the end of the order list ends the song, and stays past the end: insert
//   shifts it up like any other target at or after the new slot, remove shifts it down by the
//   slots removed (all before it), and move leaves it as it is.
// - A shifted target above 0xFF cannot be written: the edit is refused (a RangeError) and the
//   song is unchanged.
const JUMP_RE = /^B([0-9A-Fa-f]{2})$/;

const insertMap = (at) => (i) => ({ to: i >= at ? i + 1 : i });
// `removed`: the removed slot indexes, ascending.
function removeMap(removed, oldLength) {
  const gone = new Set(removed);
  const newLength = oldLength - removed.length;
  return (i) => {
    let before = 0;
    for (const r of removed) if (r < i) before++;
    const to = i - before; // for a removed slot: the index of the next surviving slot
    return gone.has(i) ? { to: Math.min(to, newLength - 1), removed: true } : { to };
  };
}
const moveMap = (from, to) => (i) => {
  if (i === from) return { to };
  const j = i > from ? i - 1 : i;
  return { to: j >= to ? j + 1 : j };
};

// The jump cells an order edit rewrites: [{ p, c, row, before, after, from, to, removed }].
// Throws, before anything changes, when a target would pass 0xFF.
function planJumps(patterns, map, skipPattern = -1) {
  const plan = [];
  (patterns || []).forEach((pat, p) => {
    if (p === skipPattern || !pat || !Array.isArray(pat.channels)) return;
    pat.channels.forEach((ch, c) => {
      if (!isObject(ch)) return;
      for (const [row, ev] of Object.entries(ch)) {
        const m = isObject(ev) && typeof ev.fx === 'string' ? JUMP_RE.exec(ev.fx) : null;
        if (!m) continue;
        const from = parseInt(m[1], 16);
        const { to, removed = false } = map(from);
        if (to > 0xff) {
          throw new RangeError(`this order edit would move the jump in pattern ${p} (channel ${c}, row ${row}) to order ${to}, past B FF; the song is unchanged`);
        }
        if (to === from && !removed) continue;
        plan.push({ p, c, row, before: ev.fx, after: `B${to.toString(16).toUpperCase().padStart(2, '0')}`, from, to, removed });
      }
    });
  });
  return plan;
}

function setJumps(json, plan, key) {
  for (const t of plan) json.patterns[t.p].channels[t.c][t.row].fx = t[key];
}

const retargetedJumps = (plan, removedPattern = -1) => plan.filter((t) => t.removed).map((t) => ({
  pattern: removedPattern >= 0 && t.p > removedPattern ? t.p - 1 : t.p, channel: t.c, row: Number(t.row), from: t.from, to: t.to,
}));

// moveOrder keeps each adaptive section on its own slots. A section's slots must stay
// contiguous, so a move that would split one is refused (insert and remove never split a
// section either: they grow or shrink it, and refuse to empty one).
function checkMoveKeepsSections(json, map, length, from, to) {
  if (!isObject(json.adaptive) || !isObject(json.adaptive.sections)) return;
  for (const [name, range] of Object.entries(json.adaptive.sections)) {
    const moved = movedRange(range, map, length);
    if (moved === false) throw new Error(`moving order ${from} to ${to} would split adaptive section "${name}"; move it within the section, or remove and insert slots instead`);
  }
}

// A section range after a move: the new range, null for a range that is not a valid one (left
// alone), or false when its slots would no longer be contiguous.
function movedRange(range, map, length) {
  if (!Array.isArray(range) || range.length !== 2) return null;
  const [first, last] = range;
  if (!isIndex(first) || !isIndex(last) || first > last || last >= length) return null;
  let lo = Infinity, hi = -Infinity;
  for (let i = first; i <= last; i++) {
    const { to } = map(i);
    lo = Math.min(lo, to);
    hi = Math.max(hi, to);
  }
  return hi - lo === last - first ? [lo, hi] : false;
}

function shiftOrderRefsOnMove(json, map, length) {
  const point = (v) => (isIndex(v) && v < length ? map(v).to : v);
  if (isObject(json.adaptive) && isObject(json.adaptive.sections)) {
    for (const [name, range] of Object.entries(json.adaptive.sections)) {
      const moved = movedRange(range, map, length);
      if (moved) json.adaptive.sections[name] = moved;
    }
  }
  if (isObject(json.sid)) {
    const loop = sidLoopOf(json.sid);
    if (point(loop) !== loop) json.sid.loop = point(loop);
    if (isObject(json.sid.sections)) {
      for (const [k, v] of Object.entries(json.sid.sections)) json.sid.sections[k] = point(v);
    }
  }
}

function channelNamesToMap(names) {
  const map = {};
  if (!names || typeof names !== 'object') return map;
  for (const [k, v] of Object.entries(names)) {
    if (isChanKey(k) && typeof v === 'string' && v.length > 0) map[k] = v;
  }
  return map;
}

export class TrackerDoc {
  #json;
  #done = [];   // applied nodes, oldest first
  #undone = []; // undone nodes, the next redo last
  #nextId = 1;
  #savedId = 0;
  #listeners = new Set();
  #baseId = 0;  // the state under the oldest kept node: 0, or the newest node dropped from history
  #maxHistory;

  constructor(json, { maxHistory = 10_000 } = {}) {
    if (json === null || typeof json !== 'object' || Array.isArray(json)) throw new TypeError('TrackerDoc needs a song object');
    if (!Number.isInteger(maxHistory) || maxHistory < 1) throw new RangeError(`maxHistory must be a positive integer, not ${maxHistory}`);
    this.#json = clone(json);
    // Normalize array-typed pattern channels to plain row maps so deleting/setting cells never creates sparse array holes.
    if (Array.isArray(this.#json.patterns)) {
      for (const pat of this.#json.patterns) {
        if (pat && typeof pat === 'object' && Array.isArray(pat.channels)) {
          pat.channels = pat.channels.map((ch) => (Array.isArray(ch) ? Object.fromEntries(Object.entries(ch)) : ch));
        }
      }
      // A SID song always has 3 voices: a pattern written with fewer gets the rest as empty
      // voices. This is how the song is read, not an edit, so it is not in the history and
      // an untouched song stays clean.
      if (isSid(this.#json)) {
        for (const pat of this.#json.patterns) {
          if (pat && typeof pat === 'object' && Array.isArray(pat.channels)) while (pat.channels.length < 3) pat.channels.push({});
        }
      }
    }
    this.#maxHistory = maxHistory;
  }

  // The live document. Read it, do not write it: edits go through the methods below.
  get json() { return this.#json; }
  snapshot() { return clone(this.#json); }

  get #currentId() { return this.#done.length ? this.#done[this.#done.length - 1].id : this.#baseId; }
  get version() { return this.#currentId; }
  get dirty() { return this.#currentId !== this.#savedId; }
  get canUndo() { return this.#done.length > 0; }
  get canRedo() { return this.#undone.length > 0; }

  markSaved(version = this.#currentId) {
    if (!isIndex(version) || version >= this.#nextId) throw new RangeError(`no version ${version}`);
    this.#savedId = version;
    this.#emit({ kind: 'saved' });
  }

  onChange(listener) {
    this.#listeners.add(listener);
    return () => { this.#listeners.delete(listener); };
  }

  // Sets (or with null clears) one cell. Channels the pattern does not have yet are created.
  setCell(pattern, row, channel, event) {
    const pat = this.#json.patterns?.[pattern];
    if (!isIndex(pattern) || !pat) throw new RangeError(`no pattern ${pattern}`);
    if (!isIndex(row) || (Number.isInteger(pat.rows) && row >= pat.rows)) throw new RangeError(`row ${row} is outside pattern ${pattern}`);
    if (!isIndex(channel)) throw new RangeError(`bad channel ${channel}`);
    const key = String(row);
    const before = pat.channels?.[channel]?.[key];
    const after = event === null || event === undefined ? undefined : clone(event);
    if (before === undefined && after === undefined) return;
    if (before !== undefined && after !== undefined && sameValue(before, after)) return;
    const op = { type: 'cell', pattern, row: key, channel, before: before === undefined ? undefined : clone(before), after, channelsBefore: pat.channels ? pat.channels.length : null };
    this.#commit(op, { kind: 'cell', pattern, row, channel });
  }

  // ---------- order list ----------

  insertOrder(index, pattern) {
    const order = this.#order();
    const patterns = this.#patterns();
    if (!isIndex(index) || index > order.length) throw new RangeError(`order index ${index} out of range`);
    if (!isIndex(pattern) || pattern >= patterns.length) throw new RangeError(`no pattern ${pattern}`);
    if (order.length >= MAX_ORDER) throw new Error(`order list can have at most ${MAX_ORDER} entries`);
    const jumps = planJumps(this.#json.patterns, insertMap(index));
    const op = { type: 'insertOrder', index, pattern, refsBefore: captureOrderRefs(this.#json), jumps };
    this.#commit(op, { kind: 'order', action: 'insert', index, pattern });
    return index;
  }

  // Returns the jumps whose target slot was this one (see the order-index notes above).
  removeOrder(index) {
    const order = this.#order();
    if (!isIndex(index) || index >= order.length) throw new RangeError(`no order ${index}`);
    if (order.length <= 1) throw new Error('the song must keep at least one order slot');
    checkOrderRemovableFromAdaptive(this.#json, [index]);
    const jumps = planJumps(this.#json.patterns, removeMap([index], order.length));
    const op = { type: 'removeOrder', index, removed: order[index], refsBefore: captureOrderRefs(this.#json), jumps };
    this.#commit(op, { kind: 'order', action: 'remove', index });
    return retargetedJumps(jumps);
  }

  moveOrder(from, to) {
    const order = this.#order();
    if (!isIndex(from) || from >= order.length) throw new RangeError(`no order ${from}`);
    if (!isIndex(to) || to >= order.length) throw new RangeError(`no order ${to}`);
    if (from === to) return;
    const map = moveMap(from, to);
    checkMoveKeepsSections(this.#json, map, order.length, from, to);
    const jumps = planJumps(this.#json.patterns, map);
    const op = { type: 'moveOrder', from, to, refsBefore: captureOrderRefs(this.#json), jumps };
    this.#commit(op, { kind: 'order', action: 'move', from, to });
  }

  setOrderPattern(index, pattern) {
    const order = this.#order();
    const patterns = this.#patterns();
    if (!isIndex(index) || index >= order.length) throw new RangeError(`no order ${index}`);
    if (!isIndex(pattern) || pattern >= patterns.length) throw new RangeError(`no pattern ${pattern}`);
    if (order[index] === pattern) return;
    const op = { type: 'setOrderPattern', index, before: order[index], after: pattern };
    this.#commit(op, { kind: 'order', action: 'set', index, pattern });
  }

  // ---------- patterns ----------

  addPattern({ rows = 64, name, insertOrderAt } = {}) {
    const patterns = this.#patterns();
    if (patterns.length >= MAX_PATTERNS) throw new Error(`songs can have at most ${MAX_PATTERNS} patterns`);
    if (!isIntIn(rows, 1, MAX_ROWS)) throw new RangeError(`rows must be an integer 1..${MAX_ROWS}`);
    if (name !== undefined && typeof name !== 'string') throw new TypeError('pattern name must be a string');
    if (insertOrderAt !== undefined) {
      const order = this.#order();
      if (!isIndex(insertOrderAt) || insertOrderAt > order.length) throw new RangeError(`order index ${insertOrderAt} out of range`);
      if (order.length >= MAX_ORDER) throw new Error(`order list can have at most ${MAX_ORDER} entries`);
    }
    const jumps = insertOrderAt !== undefined ? planJumps(patterns, insertMap(insertOrderAt)) : [];
    const nCh = isSid(this.#json) ? 3 : Math.max(1, channelCountOf(this.#json));
    const trimmed = typeof name === 'string' ? name.trim() : '';
    const pat = { rows, ...(trimmed ? { name: trimmed } : {}), channels: Array.from({ length: nCh }, () => ({})) };
    const index = patterns.length;
    const op = {
      type: 'addPattern', index, pattern: pat, insertOrderAt,
      refsBefore: insertOrderAt !== undefined ? captureOrderRefs(this.#json) : null, jumps,
    };
    this.#commit(op, { kind: 'pattern', action: 'add', index, insertOrderAt });
    return index;
  }

  duplicatePattern(source, { insertOrderAt } = {}) {
    const patterns = this.#patterns();
    if (!isIndex(source) || source >= patterns.length) throw new RangeError(`no pattern ${source}`);
    if (patterns.length >= MAX_PATTERNS) throw new Error(`songs can have at most ${MAX_PATTERNS} patterns`);
    if (insertOrderAt !== undefined) {
      const order = this.#order();
      if (!isIndex(insertOrderAt) || insertOrderAt > order.length) throw new RangeError(`order index ${insertOrderAt} out of range`);
      if (order.length >= MAX_ORDER) throw new Error(`order list can have at most ${MAX_ORDER} entries`);
    }
    const pat = clone(patterns[source]);
    if (typeof pat.name === 'string' && pat.name.trim()) pat.name = `${pat.name.trim()} copy`;
    let jumps = [];
    if (insertOrderAt !== undefined) {
      const map = insertMap(insertOrderAt);
      jumps = planJumps(patterns, map);
      // the copy plays what its source plays, so its jumps move the same way
      for (const t of planJumps([pat], map)) pat.channels[t.c][t.row].fx = t.after;
    }
    const index = patterns.length;
    const op = {
      type: 'addPattern', index, pattern: pat, insertOrderAt,
      refsBefore: insertOrderAt !== undefined ? captureOrderRefs(this.#json) : null, jumps,
    };
    this.#commit(op, { kind: 'pattern', action: 'duplicate', source, index, insertOrderAt });
    return index;
  }

  removePattern(index, { removeOrders = false } = {}) {
    const patterns = this.#patterns();
    const order = this.#order();
    if (!isIndex(index) || index >= patterns.length) throw new RangeError(`no pattern ${index}`);
    if (patterns.length <= 1) throw new Error('the song must keep at least one pattern');
    const usedAt = [];
    order.forEach((p, i) => { if (p === index) usedAt.push(i); });
    if (usedAt.length > 0) {
      if (!removeOrders) {
        const s = usedAt.length > 1 ? 's' : '';
        throw new Error(`pattern ${index} is used in the order list (slot${s} ${usedAt.join(', ')}); remove or reassign ${usedAt.length > 1 ? 'those slots' : 'that slot'} first`);
      }
      if (usedAt.length >= order.length) throw new Error(`pattern ${index} is the only pattern in the order list`);
      checkOrderRemovableFromAdaptive(this.#json, usedAt);
    }
    // the removed pattern's own jumps go with it; pattern indexes here are as before the edit
    const jumps = planJumps(patterns, removeMap(usedAt, order.length), index);
    const op = {
      type: 'removePattern', index, pattern: clone(patterns[index]),
      orderBefore: [...order], usedAt, refsBefore: captureOrderRefs(this.#json), jumps,
    };
    this.#commit(op, { kind: 'pattern', action: 'remove', index });
    return retargetedJumps(jumps, index);
  }

  resizePattern(index, rows) {
    const patterns = this.#patterns();
    if (!isIndex(index) || index >= patterns.length) throw new RangeError(`no pattern ${index}`);
    if (!isIntIn(rows, 1, MAX_ROWS)) throw new RangeError(`rows must be an integer 1..${MAX_ROWS}`);
    const pat = patterns[index];
    if (pat.rows === rows) return;
    const trimmed = [];
    if (rows < pat.rows && Array.isArray(pat.channels)) {
      pat.channels.forEach((ch, c) => {
        if (!ch || typeof ch !== 'object') return;
        for (const row of Object.keys(ch)) {
          if (Number(row) >= rows) trimmed.push({ c, row, event: clone(ch[row]) });
        }
      });
    }
    const op = { type: 'resizePattern', index, before: pat.rows, after: rows, trimmed };
    this.#commit(op, { kind: 'pattern', action: 'resize', index, rows });
  }

  renamePattern(index, name) {
    const patterns = this.#patterns();
    if (!isIndex(index) || index >= patterns.length) throw new RangeError(`no pattern ${index}`);
    if (typeof name !== 'string') throw new TypeError('pattern name must be a string');
    const pat = patterns[index];
    const trimmed = name.trim();
    const after = trimmed || undefined;
    const before = captureProp(pat, 'name');
    if (after === undefined ? !before.has : before.has && before.value === after) return;
    const op = { type: 'renamePattern', index, before, after };
    this.#commit(op, { kind: 'pattern', action: 'rename', index, name: trimmed });
  }

  // ---------- channels / tracks ----------

  addChannel(name = '') {
    if (isSid(this.#json)) throw new Error('SID songs have 3 fixed voices');
    if (typeof name !== 'string') throw new TypeError('channel name must be a string');
    const patterns = this.#patterns();
    const nCh = channelCountOf(this.#json);
    if (nCh >= MAX_CHANNELS) throw new Error(`songs can have at most ${MAX_CHANNELS} channels`);
    const trimmed = name.trim();
    const op = {
      type: 'addChannel', channel: nCh, name: trimmed,
      lengthsBefore: patterns.map((p) => (Array.isArray(p.channels) ? p.channels.length : null)),
      namesBefore: captureProp(this.#json, 'channelnames'),
    };
    this.#commit(op, { kind: 'channel', action: 'add', channel: nCh });
    return nCh;
  }

  removeChannel(index) {
    if (isSid(this.#json)) throw new Error('SID songs have 3 fixed voices');
    const patterns = this.#patterns();
    const nCh = channelCountOf(this.#json);
    if (!isIndex(index) || index >= nCh) throw new RangeError(`no channel ${index}`);
    if (nCh <= 1) throw new Error('the song must keep at least one channel');
    const op = {
      type: 'removeChannel', channel: index,
      patternsBefore: patterns.map((p) => ({
        hadChannels: Array.isArray(p.channels),
        channels: Array.isArray(p.channels) ? clone(p.channels) : null,
      })),
      namesBefore: captureProp(this.#json, 'channelnames'),
      panBefore: captureProp(this.#json, 'channelpan'),
      volBefore: captureProp(this.#json, 'channelvol'),
      adaptiveLayersBefore: isObject(this.#json.adaptive) ? captureProp(this.#json.adaptive, 'layers') : null,
    };
    this.#commit(op, { kind: 'channel', action: 'remove', channel: index });
  }

  renameChannel(index, name) {
    if (typeof name !== 'string') throw new TypeError('channel name must be a string');
    const nCh = Math.max(channelCountOf(this.#json), isSid(this.#json) ? 3 : 0);
    if (!isIndex(index) || index >= nCh) throw new RangeError(`no channel ${index}`);
    const trimmed = name.trim();
    const current = this.#json.channelnames?.[index] ?? '';
    if (current === trimmed) return;
    const op = { type: 'renameChannel', channel: index, name: trimmed, namesBefore: captureProp(this.#json, 'channelnames') };
    this.#commit(op, { kind: 'channel', action: 'rename', channel: index, name: trimmed });
  }

  // ---------- tempo / speed ----------

  setTempo({ bpm, ticks, sidSpeed } = {}) {
    if (isSid(this.#json)) {
      if (sidSpeed === undefined) return;
      if (!isIntIn(sidSpeed, 2, 255)) throw new RangeError('SID speed must be an integer 2..255');
      const before = captureProp(this.#json.sid, 'speed');
      if (before.has && before.value === sidSpeed) return;
      const op = { type: 'setTempo', sid: true, before, after: sidSpeed };
      this.#commit(op, { kind: 'tempo' });
      return;
    }
    const nextBpm = bpm === undefined ? undefined : bpm;
    const nextTicks = ticks === undefined ? undefined : ticks;
    if (nextBpm !== undefined && !isIntIn(nextBpm, 32, 255)) throw new RangeError('BPM must be an integer 32..255');
    if (nextTicks !== undefined && !isIntIn(nextTicks, 1, 255)) throw new RangeError('speed (ticks) must be an integer 1..255');
    if (nextBpm === undefined && nextTicks === undefined) return;
    const bpmBefore = captureProp(this.#json, 'bpm');
    const ticksBefore = captureProp(this.#json, 'ticks');
    const bpmChanged = nextBpm !== undefined && !(bpmBefore.has && bpmBefore.value === nextBpm);
    const ticksChanged = nextTicks !== undefined && !(ticksBefore.has && ticksBefore.value === nextTicks);
    if (!bpmChanged && !ticksChanged) return;
    const op = {
      type: 'setTempo', sid: false,
      bpmBefore, ticksBefore,
      bpmAfter: bpmChanged ? nextBpm : undefined,
      ticksAfter: ticksChanged ? nextTicks : undefined,
    };
    this.#commit(op, { kind: 'tempo' });
  }

  // ---------- samples ----------

  // Appends a sample definition and returns its index.
  addSample(def) {
    const samples = this.#samples();
    const op = { type: 'addSample', index: samples.length, def: clone(def) };
    this.#commit(op, { kind: 'addSample', index: op.index });
    return op.index;
  }

  // Removes a sample and remaps instruments the way the player's removeInstrument does:
  // events using it are deleted, events using a later sample move down by one, events
  // without an instrument stay. A SID song's sound effects (sid.sfx) that use a later sample
  // move down too. A sample a sound effect plays is not removed (an Error says which effect):
  // a game calls effects by number, so dropping one would renumber the rest, and keeping it
  // would make it play another instrument; the person changes the effect first.
  removeSample(index) {
    const samples = this.#samples();
    if (!isIndex(index) || index >= samples.length) throw new RangeError(`no sample ${index}`);
    const [user] = this.usedBySfx(index);
    if (user) {
      const what = samples[index]?.name ? `instrument "${samples[index].name}"` : `instrument ${index}`;
      throw new Error(`${what} plays sound effect ${user.index} ("${user.name}"); change or remove that effect (sid.sfx) first`);
    }
    const op = { type: 'removeSample', index, sample: clone(samples[index]), deleted: [], shifted: [], sfxShifted: [] };
    this.#commit(op, { kind: 'removeSample', index });
  }

  // The SID sound effects that play sample `index`: [{ index, name }] (none in an IT song).
  usedBySfx(index) {
    const sfx = this.#json.sid?.sfx;
    if (!Array.isArray(sfx)) return [];
    return sfx.flatMap((e, i) => e?.instrument === index ? [{ index: i, name: e.name }] : []);
  }

  undo() {
    const node = this.#done.pop();
    if (!node) return false;
    this.#revert(node.op);
    this.#undone.push(node);
    this.#emit(node.change);
    return true;
  }

  redo() {
    const node = this.#undone.pop();
    if (!node) return false;
    this.#apply(node.op);
    this.#done.push(node);
    this.#emit(node.change);
    return true;
  }

  #samples() {
    if (!Array.isArray(this.#json.samples)) throw new TypeError('this song has no samples array');
    return this.#json.samples;
  }
  #patterns() {
    if (!Array.isArray(this.#json.patterns)) throw new TypeError('this song has no patterns array');
    return this.#json.patterns;
  }
  #order() {
    if (!Array.isArray(this.#json.order)) throw new TypeError('this song has no order array');
    return this.#json.order;
  }

  #commit(op, change) {
    this.#apply(op); // may record what it touched in op
    this.#undone.length = 0;
    this.#done.push({ id: this.#nextId++, op, change });
    if (this.#done.length > this.#maxHistory) this.#baseId = this.#done.shift().id;
    this.#emit(change);
  }

  #apply(op) {
    const j = this.#json;
    switch (op.type) {
      case 'cell': {
        const pat = j.patterns[op.pattern];
        if (op.after === undefined) delete pat.channels[op.channel][op.row];
        else {
          pat.channels ??= [];
          while (pat.channels.length <= op.channel) pat.channels.push({});
          pat.channels[op.channel][op.row] = clone(op.after);
        }
        return;
      }
      case 'insertOrder':
        setJumps(j, op.jumps, 'after');
        j.order.splice(op.index, 0, op.pattern);
        shiftOrderRefsOnInsert(j, op.index);
        return;
      case 'removeOrder':
        setJumps(j, op.jumps, 'after');
        j.order.splice(op.index, 1);
        shiftOrderRefsOnRemove(j, op.index, j.order.length);
        return;
      case 'moveOrder': {
        setJumps(j, op.jumps, 'after');
        shiftOrderRefsOnMove(j, moveMap(op.from, op.to), j.order.length);
        const [item] = j.order.splice(op.from, 1);
        j.order.splice(op.to, 0, item);
        return;
      }
      case 'setOrderPattern':
        j.order[op.index] = op.after;
        return;
      case 'addPattern':
        setJumps(j, op.jumps, 'after');
        j.patterns.splice(op.index, 0, clone(op.pattern));
        if (op.insertOrderAt !== undefined) {
          j.order.splice(op.insertOrderAt, 0, op.index);
          shiftOrderRefsOnInsert(j, op.insertOrderAt);
        }
        return;
      case 'removePattern': {
        setJumps(j, op.jumps, 'after'); // pattern indexes as before the removal
        j.patterns.splice(op.index, 1);
        for (let i = op.usedAt.length - 1; i >= 0; i--) {
          j.order.splice(op.usedAt[i], 1);
          shiftOrderRefsOnRemove(j, op.usedAt[i], j.order.length);
        }
        for (let i = 0; i < j.order.length; i++) if (j.order[i] > op.index) j.order[i]--;
        return;
      }
      case 'resizePattern': {
        const pat = j.patterns[op.index];
        for (const t of op.trimmed) delete pat.channels[t.c][t.row];
        pat.rows = op.after;
        return;
      }
      case 'renamePattern': {
        const pat = j.patterns[op.index];
        if (op.after === undefined) delete pat.name;
        else pat.name = op.after;
        return;
      }
      case 'addChannel': {
        for (const pat of j.patterns) {
          pat.channels ??= [];
          while (pat.channels.length <= op.channel) pat.channels.push({});
        }
        if (op.name) {
          const map = channelNamesToMap(j.channelnames);
          map[String(op.channel)] = op.name;
          j.channelnames = map;
        }
        return;
      }
      case 'removeChannel': {
        for (const pat of j.patterns) {
          if (Array.isArray(pat.channels) && pat.channels.length > op.channel) {
            pat.channels.splice(op.channel, 1);
            if (pat.channels.length === 0) pat.channels.push({});
          }
        }
        if (j.channelnames && typeof j.channelnames === 'object') {
          const next = {};
          for (const [k, v] of Object.entries(channelNamesToMap(j.channelnames))) {
            const c = Number(k);
            if (c < op.channel) next[String(c)] = v;
            else if (c > op.channel) next[String(c - 1)] = v;
          }
          if (Object.keys(next).length > 0) j.channelnames = next;
          else delete j.channelnames;
        }
        for (const key of ['channelpan', 'channelvol']) {
          if (Array.isArray(j[key]) && j[key].length > op.channel) {
            j[key].splice(op.channel, 1);
            if (j[key].length === 0) delete j[key];
          }
        }
        if (isObject(j.adaptive) && Array.isArray(j.adaptive.layers)) {
          for (const layer of j.adaptive.layers) {
            if (!isObject(layer) || !Array.isArray(layer.channels)) continue;
            layer.channels = layer.channels
              .filter((c) => c !== op.channel)
              .map((c) => (c > op.channel ? c - 1 : c));
          }
        }
        return;
      }
      case 'renameChannel': {
        const map = channelNamesToMap(j.channelnames);
        if (op.name) map[String(op.channel)] = op.name;
        else delete map[String(op.channel)];
        if (Object.keys(map).length > 0) j.channelnames = map;
        else delete j.channelnames;
        return;
      }
      case 'setTempo': {
        if (op.sid) {
          j.sid.speed = op.after;
        } else {
          if (op.bpmAfter !== undefined) j.bpm = op.bpmAfter;
          if (op.ticksAfter !== undefined) j.ticks = op.ticksAfter;
        }
        return;
      }
      case 'addSample':
        j.samples.splice(op.index, 0, clone(op.def));
        return;
      case 'removeSample': {
        j.samples.splice(op.index, 1);
        op.deleted = [];
        op.shifted = [];
        j.patterns.forEach((pat, p) => {
          (pat.channels ?? []).forEach((chn, c) => {
            for (const row of Object.keys(chn)) {
              const ev = chn[row];
              if (ev === null || typeof ev !== 'object' || ev.instrument === undefined) continue;
              if (ev.instrument === op.index) {
                op.deleted.push({ p, c, row, event: clone(ev) });
                delete chn[row];
              } else if (ev.instrument > op.index) {
                op.shifted.push({ p, c, row, instrument: ev.instrument });
                ev.instrument--;
              }
            }
          });
        });
        op.sfxShifted = [];
        const sfx = j.sid?.sfx;
        if (Array.isArray(sfx)) sfx.forEach((e, i) => {
          if (e !== null && typeof e === 'object' && Number.isInteger(e.instrument) && e.instrument > op.index) {
            op.sfxShifted.push(i);
            e.instrument--;
          }
        });
        return;
      }
    }
  }

  #revert(op) {
    const j = this.#json;
    switch (op.type) {
      case 'cell': {
        const pat = j.patterns[op.pattern];
        if (op.before === undefined) delete pat.channels[op.channel][op.row];
        else pat.channels[op.channel][op.row] = clone(op.before);
        if (op.channelsBefore === null) delete pat.channels;
        else if (pat.channels.length > op.channelsBefore) pat.channels.length = op.channelsBefore;
        return;
      }
      case 'insertOrder':
        j.order.splice(op.index, 1);
        restoreOrderRefs(j, op.refsBefore);
        setJumps(j, op.jumps, 'before');
        return;
      case 'removeOrder':
        j.order.splice(op.index, 0, op.removed);
        restoreOrderRefs(j, op.refsBefore);
        setJumps(j, op.jumps, 'before');
        return;
      case 'moveOrder': {
        const [item] = j.order.splice(op.to, 1);
        j.order.splice(op.from, 0, item);
        restoreOrderRefs(j, op.refsBefore);
        setJumps(j, op.jumps, 'before');
        return;
      }
      case 'setOrderPattern':
        j.order[op.index] = op.before;
        return;
      case 'addPattern':
        if (op.insertOrderAt !== undefined) {
          j.order.splice(op.insertOrderAt, 1);
          restoreOrderRefs(j, op.refsBefore);
        }
        j.patterns.splice(op.index, 1);
        setJumps(j, op.jumps, 'before');
        return;
      case 'removePattern':
        j.patterns.splice(op.index, 0, clone(op.pattern));
        j.order = [...op.orderBefore];
        restoreOrderRefs(j, op.refsBefore);
        setJumps(j, op.jumps, 'before');
        return;
      case 'resizePattern': {
        const pat = j.patterns[op.index];
        pat.rows = op.before;
        for (const t of op.trimmed) pat.channels[t.c][t.row] = clone(t.event);
        return;
      }
      case 'renamePattern':
        restoreProp(j.patterns[op.index], 'name', op.before);
        return;
      case 'addChannel':
        j.patterns.forEach((pat, i) => {
          const len = op.lengthsBefore[i];
          if (len === null) delete pat.channels;
          else pat.channels.length = len;
        });
        restoreProp(j, 'channelnames', op.namesBefore);
        return;
      case 'removeChannel':
        j.patterns.forEach((pat, i) => {
          const prev = op.patternsBefore[i];
          if (prev.hadChannels) pat.channels = clone(prev.channels);
          else delete pat.channels;
        });
        restoreProp(j, 'channelnames', op.namesBefore);
        restoreProp(j, 'channelpan', op.panBefore);
        restoreProp(j, 'channelvol', op.volBefore);
        if (op.adaptiveLayersBefore !== null && isObject(j.adaptive)) {
          restoreProp(j.adaptive, 'layers', op.adaptiveLayersBefore);
        }
        return;
      case 'renameChannel':
        restoreProp(j, 'channelnames', op.namesBefore);
        return;
      case 'setTempo':
        if (op.sid) {
          restoreProp(j.sid, 'speed', op.before);
        } else {
          restoreProp(j, 'bpm', op.bpmBefore);
          restoreProp(j, 'ticks', op.ticksBefore);
        }
        return;
      case 'addSample':
        j.samples.splice(op.index, 1);
        return;
      case 'removeSample':
        j.samples.splice(op.index, 0, clone(op.sample));
        for (const s of op.shifted) j.patterns[s.p].channels[s.c][s.row].instrument = s.instrument;
        for (const d of op.deleted) j.patterns[d.p].channels[d.c][d.row] = clone(d.event);
        for (const i of op.sfxShifted) j.sid.sfx[i].instrument++;
        return;
    }
  }

  // Every listener runs; the first error is rethrown afterwards (the document is already
  // consistent by then).
  #emit(change) {
    let failed = false, error;
    for (const fn of [...this.#listeners]) {
      try { fn({ ...change }); } catch (e) { if (!failed) { failed = true; error = e; } }
    }
    if (failed) throw error;
  }
}

function sameValue(a, b) {
  if (a === b) return true;
  if (typeof a !== 'object' || typeof b !== 'object' || a === null || b === null) return Object.is(a, b);
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  const ka = Object.keys(a), kb = Object.keys(b);
  return ka.length === kb.length && ka.every((k) => Object.hasOwn(b, k) && sameValue(a[k], b[k]));
}
