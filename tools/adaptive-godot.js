/**
 * adaptive-godot — the Godot runtime profile of tools/adaptive-check.js (`--runtime godot`).
 *
 * The Godot wrapper (engines/godot/cozy_adaptive.gd) reads the module's order and row once per
 * game frame from the game thread and acts on what it sees there; the web runtime switches inside
 * the audio thread on the exact frame. This module turns the rows the web scheduler played in a
 * section's pass (their positions and start frames, recorded by adaptive-check's renderPass) into
 * findings about what the wrapper will do with the same song at a given frame rate.
 *
 * Every rule here follows from lines of the wrapper, cited in GODOT_RULES and in
 * docs/adaptive-check.md ("The Godot profile"). Nothing here was run in Godot: the extension is not
 * in this repository, so what the wrapper's code does not show (the audio server's mix block, the
 * extension's own render settings) is reported as unknown.
 */
import { loadLib, setCtl } from './render-core.js';
import { libopenmptRows } from '../player/adaptive-sections.js';

export const WRAPPER = 'engines/godot/cozy_adaptive.gd';
export const README = 'engines/godot/README.md';
export const DEFAULT_FPS = 60;

/** A test seam: `beforeProfile`, when set, is called as the profile starts (tests make it throw). */
export const godotHooks = { beforeProfile: null };

/**
 * The rules the profile evaluates: an id, what it reports, the wrapper lines it follows from (and
 * README lines where the README already states it), its threshold, and the severity it reports at.
 */
export const GODOT_RULES = Object.freeze([
  { id: 'short-row', severity: 'warn', lines: '269-275, 282-283', readme: '89-95',
    title: 'a row shorter than one frame',
    threshold: 'a row lasting less than one poll interval (1 / fps)',
    rule: 'The wrapper reads order and row once per _process call (one game frame) and sees a boundary only on the first poll after it. A row shorter than a frame can pass between two polls, so a change lands more than a row after its boundary (README: "a frame must come at least once a row").' },
  { id: 'latency', severity: 'note', lines: '30-31, 236-246, 269-275, 302-303',
    title: 'how late a change lands',
    threshold: 'always reported: one poll interval, plus the audio server\'s mix block (unknown)',
    rule: 'A change (a requested transition, or a seek back at a section\'s end) is made on the first poll after the boundary. Until then the module plays on into the order after the boundary; the seek then cuts it. The position read is where libopenmpt has rendered to, which the audio thread advances by whatever block it mixes at a time: the wrapper and README do not say how large that is.' },
  { id: 'settle', severity: 'warn', lines: '240-242, 290-293',
    title: 'a first order shorter than one frame',
    threshold: 'the section\'s first order lasting less than one poll interval',
    rule: 'After every seek the wrapper forgets the last position (_last_order = -1), so the next poll is always a boundary, and it is spent settling (_settling) instead of acted on. An order that ends before that poll ends unseen; when the module has meanwhile left the section, the wrapper does nothing until the module comes back into it.' },
  { id: 'short-last-order', severity: 'warn', lines: '276, 298',
    title: 'a last order shorter than one frame, where the module loops the section itself',
    threshold: 'the section\'s last order lasting less than one poll interval, and the section looping by its own jump',
    rule: 'The section\'s end is recognised by the previous poll having seen its last order (previous_order == last). A poll can skip an order shorter than a frame; where the module then jumps back into the section by itself, the wrapper does not see the section end: a via route\'s next section waits another pass, and section_changed does not fire.' },
  { id: 'unseen-wrap', severity: 'warn', lines: '276-285',
    title: 'a section that comes round between two polls',
    threshold: 'a section that loops by its own jump, whose pass minus its longest row is shorter than one poll interval',
    rule: 'An order ends, for the wrapper, on a new order or on the same order at a lower row. When the module comes back round to the order it was on at a row no lower than the last poll saw, nothing changed for it: the wrap is not seen, and a change requested there waits another pass.' },
  { id: 'adopt-window', severity: 'warn', lines: '250-259',
    title: 'an arrival seen after row 1',
    threshold: 'rows 0 and 1 of the section\'s first order lasting less than one poll interval together',
    rule: 'Where the module arrives at a section\'s first order by itself, the wrapper adopts the arrival without a seek only when the poll sees it at row 0 or 1. Seen later, it seeks back to row 0, and the rows already played play again.' },
  { id: 'invisible-end', severity: 'warn', lines: '277-283', readme: '106-112',
    title: 'an order end the poll cannot see',
    threshold: 'an order end (as the web scheduler counts it) on which the order stays and the row does not go down',
    rule: 'The wrapper sees an order end only as a new order or a lower row. A jump to the same order at the same row (a row that jumps to itself) or at a later row changes neither, so the order end is not seen at any frame rate, and a change queued there waits for the next boundary the poll can see (never, when there is none).' },
  { id: 'pattern-loop', severity: 'warn', lines: '277-283, 298', readme: '97-104',
    title: 'a pattern loop going back',
    threshold: 'a row going back inside an order that the web scheduler counts as a pattern loop, not an order end',
    rule: 'The wrapper does not count pattern loops: an SBx loop back to an earlier row looks like an order end. A queued request can fire at it, mid-order, and a loop on a section\'s last order is taken for the section\'s end: the wrapper seeks back to the section\'s first order instead of letting the loop play.' },
  { id: 'adopt-row-1', severity: 'note', lines: '254-259',
    title: 'an arrival at row 1 of a section\'s first order',
    threshold: 'the module arriving by itself at row 1 of the section\'s first order',
    rule: 'The wrapper adopts an arrival at row 0 or 1 without a seek; the web scheduler adopts row 0 only and seeks to row 0 from row 1. A jump to row 1 of a section\'s first order therefore starts the section at row 1 in Godot and at row 0 on the web.' },
  { id: 'seek-voices', severity: 'note', lines: '32-34, 94-95, 106-108', readme: '53-59',
    title: 'voices after a seek',
    threshold: 'the first order after a seek differing by 0.001 or more (-60 dBFS) between sample sync on and off',
    rule: 'The wrapper opens the stream with sample sync off ("a section starts fresh"): a seek does not rebuild the voices the song would have at the target. The web runtime seeks with libopenmpt\'s default, seek.sync_samples on, which rebuilds them. A section whose start differs between the two sounds different in Godot after every seek (a requested transition, the start, a wrap that leaves the section).' },
]);

/** What the profile cannot determine from the repository. */
export const UNKNOWNS = Object.freeze([
  'The audio server\'s mix block: how far libopenmpt renders between two polls in one go. The poll reads the render position, so a boundary can be seen up to one block later than one frame, and the seek lands that much later. Neither the wrapper nor its README states it.',
  'The output latency (Godot\'s audio buffer): it delays when a change is heard after transition_to or set_intensity, not where in the music it lands. Not stated in the wrapper or its README.',
  'The frame rate the game actually runs at, and its hitches: a frame that takes twice as long halves the effective fps for that poll.',
  'Whether the extension\'s sync_samples is libopenmpt\'s seek.sync_samples (the README says it makes a section start fresh); the seek-voices rule renders with that ctl, with this repository\'s libopenmpt build, not the extension\'s libopenmpt 0.7.4.',
  'The extension\'s own render settings (interpolation, stereo separation, Amiga resampler emulation), which change the sound but not the scheduling.',
  'Whether the extension exposes the module\'s speed and tempo: the wrapper does not read them, so no rule here depends on them.',
]);

const ms = (frames, rate) => Math.round((frames / rate) * 10000) / 10;
const at = (o, r) => `O${o} R${r}`;

/**
 * Records the rows the web scheduler sees in a pass: wraps renderer._observe (the call every new
 * row goes through, player/adaptive-sections.js) so each row start is pushed to `rows` as
 * { order, row, frame, exact, restart, ended } while `open()` is true. `ended` is the order the row
 * start ended (the scheduler's own decision: a pattern loop going back does not end one) or null.
 */
export function recordRows(renderer, rows, open) {
  const observe = renderer._observe;
  renderer._observe = function recorded(order, row, restart, exact) {
    const start = observe.call(this, order, row, restart, exact);
    if (open()) rows.push({ order, row, frame: this.now, exact, restart, ended: this.scheduler.ended });
    return start;
  };
}

/**
 * The wrapper's view of one section's pass.
 * `pass`: { rows (recordRows, starting with the seek to the first row), ended (the pass came back to
 * its start), wrapSeek (where the web runtime seeked at the wrap, null when the module arrived by
 * itself) }. Returns the section's entry of `runtime.sections` and its findings.
 */
export function godotSection(name, [first, last], pass, { rate, fps }) {
  const poll = rate / fps; // frames between two polls
  const tl = pass.rows;
  const rowsOut = [];
  // The last entry starts the next pass (a pass that ended) or is still playing: no length.
  for (let i = 0; i + 1 < tl.length; i++) {
    rowsOut.push({ order: tl[i].order, row: tl[i].row, frames: tl[i + 1].frame - tl[i].frame, exact: tl[i].exact && tl[i + 1].exact });
  }
  const found = [];
  const find = (rule, severity, message, extra = {}) => found.push({ severity, check: 'godot', rule, section: name, message, ...extra });
  const entry = { section: name, measured: rowsOut.length > 0, ended: pass.ended, wrap: pass.ended ? (pass.wrapSeek ? 'seek' : 'adopted') : null, rows: rowsOut.length };
  if (!rowsOut.length) return { entry, findings: found };

  // short-row: the shortest row, and every row under a frame
  const shortest = rowsOut.reduce((a, b) => (b.frames < a.frames ? b : a));
  const under = rowsOut.filter((r) => r.frames < poll);
  entry.shortestRow = { order: shortest.order, row: shortest.row, ms: ms(shortest.frames, rate), exact: shortest.exact };
  entry.rowsUnderFrame = under.length;
  if (under.length) {
    find('short-row', 'warn', `section "${name}": ${under.length} row${under.length > 1 ? 's' : ''} shorter than a frame at ${fps} fps (${ms(poll, rate)} ms), ` +
      `the shortest ${at(shortest.order, shortest.row)} at ${entry.shortestRow.ms} ms: the poll can miss a row, so a change can land more than a row after its boundary`,
    { order: shortest.order, row: shortest.row });
  }

  // latency: one poll, plus the mix block, in ms and in rows at the section's fastest row
  entry.latency = { ms: ms(poll, rate), plusMixBlock: 'unknown', rowsAtFastest: Math.round((poll / shortest.frames) * 100) / 100 };

  // per-order durations, from the web scheduler's order ends
  const orderSpans = [];
  let spanStart = 0;
  for (let i = 1; i < tl.length; i++) {
    if (tl[i].ended !== null) {
      orderSpans.push({ order: tl[i].ended, frames: tl[i].frame - tl[spanStart].frame });
      spanStart = i;
    }
  }
  const firstOrder = orderSpans[0] ?? null;
  entry.firstOrderMs = firstOrder ? ms(firstOrder.frames, rate) : null;
  if (firstOrder && firstOrder.frames < poll) {
    find('settle', 'warn', `section "${name}": its first order O${firstOrder.order} lasts ${entry.firstOrderMs} ms, less than a frame at ${fps} fps (${ms(poll, rate)} ms): ` +
      'the first poll after a seek only settles, so the order can end unseen' +
      (first === last ? '; the module then plays on outside the section until it comes back into it' : ''), { order: firstOrder.order });
  }
  const lastOrder = pass.ended ? orderSpans.at(-1) : null;
  entry.lastOrderMs = lastOrder ? ms(lastOrder.frames, rate) : null;
  entry.rows01Ms = (() => {
    const head = rowsOut.filter((r, i) => i < 2 && r.order === first && r.row === i);
    return head.length ? ms(head.reduce((n, r) => n + r.frames, 0), rate) : null;
  })();

  // invisible order ends and pattern loops, row start by row start (as if polled on every row)
  const invisible = new Map(), loops = new Map();
  for (let i = 0; i + 1 < tl.length; i++) {
    const a = tl[i], b = tl[i + 1];
    const webEnd = b.ended !== null;
    const sees = b.order !== a.order || b.row < a.row;
    const key = `${a.order}:${a.row}:${b.order}:${b.row}`;
    if (webEnd && !sees) invisible.set(key, { order: a.order, from: a.row, to: b.row, times: (invisible.get(key)?.times ?? 0) + 1, wrap: pass.ended && i + 1 === tl.length - 1 });
    if (!webEnd && sees) loops.set(key, { order: a.order, from: a.row, to: b.row, times: (loops.get(key)?.times ?? 0) + 1 });
  }
  entry.invisibleEnds = [...invisible.values()];
  entry.loopBacks = [...loops.values()];
  const visible = tl.some((x, i) => i > 0 && (x.order !== tl[i - 1].order || x.row < tl[i - 1].row));
  for (const e of entry.invisibleEnds) {
    const self = e.from === e.to;
    const never = pass.ended && pass.wrapSeek === null && !visible;
    find('invisible-end', 'warn', `section "${name}": the order end at ${at(e.order, e.from)} -> ${at(e.order, e.to)} is invisible to the poll ` +
      `(${self ? 'a row that jumps to itself' : 'a jump to a later row of the same order'}: the order stays and the row does not go down)` +
      (never ? ', so a transition queued in this section never starts; give a self-looping section at least two rows, or call transition_to(name, "", true) to jump at once'
        : ', so a change requested in that order waits for the next boundary the poll can see'), { order: e.order, row: e.from });
  }
  for (const l of entry.loopBacks) {
    const onLast = l.order === last;
    const adopts = onLast && first === last && l.to <= 1;
    find('pattern-loop', 'warn', `section "${name}": the pattern loop at ${at(l.order, l.from)} back to row ${l.to} (${l.times} time${l.times > 1 ? 's' : ''} a pass) looks like an order end to the wrapper: ` +
      'a queued transition can fire there, mid-order' +
      (onLast ? (adopts ? `, and on the section's only order it restarts the section (section_changed fires; seen after row 1, it seeks back to row 0)`
        : ', and on the section\'s last order it is taken for the section\'s end: the wrapper seeks back to the section\'s first order instead of letting the loop play') : ''),
    { order: l.order, row: l.from });
  }

  if (pass.ended) {
    const arrival = tl.at(-1);
    const adopted = pass.wrapSeek === null;
    const wrapInvisible = entry.invisibleEnds.some((e) => e.wrap);
    // short-last-order: the section's end is seen only when the previous poll was on its last order
    if (adopted && lastOrder && lastOrder.frames < poll) {
      find('short-last-order', 'warn', `section "${name}": its last order O${lastOrder.order} lasts ${entry.lastOrderMs} ms, less than a frame at ${fps} fps, and the module loops the section by itself: ` +
        'a poll can skip it, and the wrapper then misses the section\'s end (a via route\'s next section waits another pass; section_changed does not fire)', { order: lastOrder.order });
    }
    // unseen-wrap: the module comes round to where the last poll was, at a row no lower
    const pass_ = tl.at(-1).frame - tl[0].frame;
    const longest = rowsOut.reduce((n, r) => Math.max(n, r.frames), 0);
    if (adopted && !wrapInvisible && poll > pass_ - longest) {
      find('unseen-wrap', 'warn', `section "${name}": a pass lasts ${ms(pass_, rate)} ms and its longest row ${ms(longest, rate)} ms; at ${fps} fps (${ms(poll, rate)} ms) ` +
        'the poll can come back round to the order it saw at a row no lower, so the wrap is not seen and a change requested there waits another pass');
    }
    // adopt-window: an arrival is adopted only when seen at row 0 or 1
    if (adopted && entry.rows01Ms !== null && entry.rows01Ms < ms(poll, rate)) {
      find('adopt-window', 'warn', `section "${name}" loops by its own jump, and rows 0-1 of O${first} last ${entry.rows01Ms} ms together, less than a frame at ${fps} fps: ` +
        'the poll can see the arrival at row 2 or later, and the wrapper then seeks back to row 0, so the rows already played play again', { order: first });
    } else if (!adopted && entry.rows01Ms !== null && entry.rows01Ms < ms(poll, rate)) {
      find('adopt-window', 'note', `section "${name}": rows 0-1 of O${first} last ${entry.rows01Ms} ms together, less than a frame at ${fps} fps: ` +
        'where the module arrives at it by itself (a bridge\'s jump, an intro running on), the poll can see the arrival at row 2 or later and the wrapper seeks back to row 0', { order: first });
    }
    // adopt-row-1: an arrival at row 1, which the web runtime seeks away from and the wrapper adopts
    if (!adopted && arrival.order === first && arrival.row === 1) {
      find('adopt-row-1', 'note', `section "${name}": the module comes back to ${at(first, 1)} by its own jump; the web runtime seeks to row 0 there, the wrapper adopts it, so in Godot each pass after the first starts at row 1`, { order: first });
    }
  }
  return { entry, findings: found };
}

/**
 * The start of each section after a seek, with sample sync on (the web runtime's seek) and off (the
 * wrapper's), every channel sounding, over its first order (at least 50 ms, at most 4 s).
 * `limits`: { seconds (the audio left for these renders), reason (why one past it is skipped),
 * wallLeft (milliseconds of wall clock left) }. A comparison that does not fit is skipped, and the
 * next is still tried. Returns { starts: { [section]: { seconds, maxDiff, diffRmsDb } },
 * skipped: [{ section, reason }], rendered (the audio rendered, in seconds) }.
 */
export async function seekStarts(bytes, sections, firstOrderSeconds, rate, { seconds: budget = Infinity, reason = 'audio budget', wallLeft = () => Infinity } = {}) {
  const lib = await loadLib();
  const out = {}, skipped = [];
  const budgetFrames = Number.isFinite(budget) ? Math.floor(budget * rate + 1e-6) : Infinity;
  let rendered = 0, renderedFrames = 0;
  for (const [name, [first]] of Object.entries(sections)) {
    const seconds = Math.min(4, Math.max(0.05, firstOrderSeconds[name] ?? 1));
    const frames = Math.round(seconds * rate);
    if (wallLeft() <= 0) { skipped.push({ section: name, reason: 'wall clock' }); continue; }
    if (renderedFrames + 2 * frames > budgetFrames) { skipped.push({ section: name, reason }); continue; }
    const on = renderFrom(lib, bytes, first, frames, rate, true), off = renderFrom(lib, bytes, first, frames, rate, false);
    rendered += 2 * frames / rate;
    renderedFrames += 2 * frames;
    if (!on || !off) { out[name] = null; continue; }
    let max = 0, sum = 0;
    for (const k of [0, 1]) for (let i = 0; i < frames; i++) { const d = on[k][i] - off[k][i]; max = Math.max(max, Math.abs(d)); sum += d * d; }
    const rms = Math.sqrt(sum / (2 * frames));
    out[name] = { seconds: Math.round(seconds * 1000) / 1000, maxDiff: Math.round(max * 10000) / 10000, diffRmsDb: rms > 0 ? Math.round(20 * Math.log10(rms) * 10) / 10 : null };
  }
  return { starts: out, skipped, rendered };
}

// A plain libopenmpt render of `frames` from order/row 0, set up as the web runtime sets up its
// audible module (openSections in tools/hosted/route.js), with seek.sync_samples on or off.
function renderFrom(lib, bytes, order, frames, rate, sync) {
  const ptr = lib._malloc(bytes.length);
  lib.HEAPU8.set(bytes, ptr);
  const mod = lib._openmpt_module_create_from_memory2(ptr, bytes.length, 0, 0, 0, 0, 0, 0, 0);
  lib._free(ptr);
  if (!mod) return null;
  const L = lib._malloc(4 * 1024), R = lib._malloc(4 * 1024);
  try {
    setCtl(lib, mod, 'render.resampler.emulate_amiga', '1', 'load');
    setCtl(lib, mod, 'render.resampler.emulate_amiga_type', 'a1200', 'load');
    setCtl(lib, mod, 'seek.sync_samples', sync ? '1' : '0', 'load');
    lib._openmpt_module_set_repeat_count(mod, -1);
    lib._openmpt_module_set_render_param(mod, 2, 100);
    lib._openmpt_module_set_render_param(mod, 3, 0);
    lib._openmpt_module_set_position_order_row(mod, order, 0);
    const left = new Float32Array(frames), right = new Float32Array(frames);
    let done = 0;
    while (done < frames) {
      const got = lib._openmpt_module_read_float_stereo(mod, rate, Math.min(1024, frames - done), L, R);
      if (!got) break;
      left.set(lib.HEAPF32.subarray(L / 4, L / 4 + got), done);
      right.set(lib.HEAPF32.subarray(R / 4, R / 4 + got), done);
      done += got;
    }
    return [left, right];
  } finally {
    lib._free(L);
    lib._free(R);
    lib._openmpt_module_destroy(mod);
  }
}

/** The seek-voices findings for the measured section starts. */
export function seekVoiceFindings(starts) {
  const out = [];
  for (const [name, s] of Object.entries(starts)) {
    if (!s || s.maxDiff < 0.001) continue;
    out.push({ severity: 'note', check: 'godot', rule: 'seek-voices', section: name,
      message: `section "${name}": after a seek its first ${s.seconds} s differs by up to ${s.maxDiff} (difference RMS ${s.diffRmsDb === null ? '-inf' : s.diffRmsDb} dBFS) ` +
        'between the web runtime, whose seek rebuilds the voices the song has there, and the wrapper, which seeks with sample sync off: in Godot it starts without them' });
  }
  return out;
}

/**
 * Every row of every section whose own jump leads back to the same order and row (the web
 * scheduler's `restarts` fact, libopenmptRows in player/adaptive-sections.js), whether or not a
 * pass from the section's first row plays it: { [section]: [{ order, row }] }. Such a row never
 * changes the position the wrapper polls, so it never sees the row end.
 */
export async function selfJumpRows(bytes, sections) {
  const lib = await loadLib();
  const ptr = lib._malloc(bytes.length);
  lib.HEAPU8.set(bytes, ptr);
  const mod = lib._openmpt_module_create_from_memory2(ptr, bytes.length, 0, 0, 0, 0, 0, 0, 0);
  lib._free(ptr);
  if (!mod) throw new Error('libopenmpt could not load the module');
  try {
    const rowInfo = libopenmptRows(lib, mod);
    const out = {};
    for (const [name, [first, last]] of Object.entries(sections)) {
      const list = [];
      for (let o = first; o <= last; o++) {
        const rows = lib._openmpt_module_get_pattern_num_rows(mod, lib._openmpt_module_get_order_pattern(mod, o));
        for (let r = 0; r < rows; r++) if (rowInfo.restarts(o, r)) list.push({ order: o, row: r });
      }
      out[name] = list;
    }
    return out;
  } finally {
    lib._openmpt_module_destroy(mod);
  }
}

/**
 * invisible-end findings for the rows selfJumpRows found that the section's pass did not report:
 * `played` is the set of "order:row" the pass played. Adds them to entry.invisibleEnds.
 */
export function selfJumpFindings(name, list, entry, played) {
  const out = [];
  entry.invisibleEnds ??= [];
  for (const { order, row } of list) {
    if (entry.invisibleEnds.some((e) => e.order === order && e.from === row && e.to === row)) continue;
    const reached = played.has(`${order}:${row}`);
    entry.invisibleEnds.push({ order, from: row, to: row, times: 0, wrap: false, reachedByRender: reached });
    out.push({ severity: 'warn', check: 'godot', rule: 'invisible-end', section: name, order, row,
      message: `section "${name}": ${at(order, row)} jumps to itself (its own position jump and break lead back to it)` +
        `${reached ? '' : ', reached only by a jump (the pass from the section\'s first row never plays it)'}: the poll can never see it end, ` +
        'so once the module is there (the wrapper adopts an arrival at row 0 or 1 of a section\'s first order without a seek) no queued transition starts; ' +
        'only transition_to(name, "", true) moves it' });
  }
  return out;
}

/** The runtime entry of a profile that failed: one failed check, and the reason. */
export function godotFailure(fps, error) {
  return {
    name: 'godot', fps, frameMs: Math.round((1000 / fps) * 10) / 10, wrapper: WRAPPER, runInGodot: false, error: String(error?.message ?? error),
    rules: [], sections: [],
    findings: [{ severity: 'fail', check: 'godot', rule: 'profile', message: `godot profile failed: ${error?.message ?? error}` }],
    unknowns: [...UNKNOWNS], summary: { failed: 1, warnings: 0, notes: 0, renderedSeconds: 0 },
  };
}

/** The text report's Godot section. */
export function formatGodot(rt, width) {
  const lines = [];
  const pad = (s, n) => String(s).padEnd(n);
  lines.push(`godot runtime (frame-polled, ${rt.fps} fps): rules from ${WRAPPER}, one poll per frame (${rt.frameMs} ms)`);
  for (const s of rt.sections) {
    if (!s.measured) { lines.push(`  ${pad(s.section, width)} not measured (its pass was not rendered)`); continue; }
    lines.push(`  ${pad(s.section, width)} shortest row ${s.shortestRow.ms.toFixed(1).padStart(6)} ms (${at(s.shortestRow.order, s.shortestRow.row)})  ` +
      `a change up to ${s.latency.ms} ms + mix block late (${s.latency.rowsAtFastest} rows at its fastest)  wrap ${s.wrap ?? 'not reached'}` +
      `${s.seekStart && s.seekStart.maxDiff >= 0.001 ? `  start after a seek differs by ${s.seekStart.maxDiff}` : ''}`);
  }
  lines.push(`  rules checked: ${rt.rules.length ? rt.rules.map((r) => r.id).join(', ') : 'none (the profile failed)'}`);
  const notChecked = rt.sections.filter((s) => s.seekStart?.status === 'skipped');
  if (notChecked.length) {
    lines.push('  not checked:');
    for (const s of notChecked) lines.push(`    seek-voices ${s.section} (${s.seekStart.reason})`);
  }
  lines.push('  findings:');
  if (!rt.findings.length) lines.push('    none');
  for (const f of rt.findings) lines.push(`    ${{ fail: 'FAIL', warn: 'WARN', note: 'note' }[f.severity]}  ${f.message}`);
  lines.push(`  godot: ${rt.summary.failed ? `failed ${rt.summary.failed}, ` : ''}warnings ${rt.summary.warnings}, notes ${rt.summary.notes}; unknown: the audio server's mix block, the output latency, the game's real frame rate (docs/adaptive-check.md)`);
  return lines;
}
