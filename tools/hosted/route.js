// The hosted route and seamless-loop renderers.
// They change sections with the web runtime's own exact-boundary code, player/adaptive-sections.js
// (SectionScheduler, and SectionRenderer with its muted probe), set up the way the libopenmpt
// worklet sets it up (player/vendor/chiptune3/chiptune3.worklet.js play and prepareSections) and
// fed the worklet's 128-frame quanta: for the same plan a route starts each section on the frame
// the runtime starts it, with the runtime's audio (tests/runtime.test.js compares them).
// docs/adaptive-sections.md has the design and its limits. Browser-safe: no node modules.
import { SectionScheduler, SectionRenderer, libopenmptRows } from '../../player/adaptive-sections.js';
import { RenderError, loadLib, dropLib, interactive, currentRowEffects, setCtl, runsEveryTick, globalEveryTick, SET_CURRENT_SPEED, SET_CHANNEL_MUTE,
  HOLD_TICKS, RING_FADE_SECONDS } from '../render-core.js';
import { POLICY } from './policy.js';

const QUANTUM = 128; // the AudioWorklet render quantum, as the worklet renders
const CHUNK = 1024; // frames a read in the tail
const MAX_EMPTY_ROWS = 200; // rows in each appended empty pattern (Impulse Tracker's limit)
// A loop's seam is checked against the module's own continuation (verifySeam in play): the first
// SEAM_SECONDS after the wrap must equal what the module plays after the same pass, within
// SEAM_TOLERANCE, on one of the first MAX_LOOP_PASSES passes of the section. A loop whose passes
// are in the same state measures exactly 0 (self-looping regions, the tests' loops);
// one whose voices keep changing measures 0.05 to 0.2. 2^-12 (-72 dBFS, 8 steps of the 16-bit
// file the loop is exported as) leaves room for rounding and is far below an audible step.
const SEAM_SECONDS = 0.1;
const SEAM_TOLERANCE = 2 ** -12;
const MAX_LOOP_PASSES = 4;
// Per-tick effects a held sustained note may keep: periodic modulations ring naturally.
// Every other per-tick effect (retrigger Q, tremor I, arpeggio J, the slides D E F G K L N P T W and
// the volume column's c d e f g) runs away or stutters through a held tail, and is refused.
const MODULATIONS = { fx: new Set(['H', 'U', 'R', 'Y']), vol: new Set(['h']) };
const MODULATION_NAMES = { H: 'vibrato', U: 'fine vibrato', R: 'tremolo', Y: 'panbrello', h: 'vibrato' };
const STEP_KEYS = ['section', 'repeats', 'intensity'];
const RECIPE_KEYS = {
  'default-v1': ['id'],
  'route-v1': ['id', 'rate', 'steps', 'ending', 'tailSeconds'],
  'loop-v1': ['id', 'rate'],
};

const object = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const unknownKeys = (o, known) => Object.keys(o).filter((k) => !known.includes(k));

/**
 * Errors for a route `{ steps: [{ section, repeats, intensity }], ending, tailSeconds }` on a
 * manifest: 1..maxSteps steps, each a section of the manifest (an own key), repeats an integer
 * 1..maxRepeats, intensity 0..1; ending one of the policy's endings; tailSeconds (optional,
 * default 0, only with ring-out) 0..maxTailSeconds. Other keys on the route itself are left alone
 * (a recipe's id and rate). `bounds` is POLICY.recipes.
 * @returns {string[]}
 */
export function routeErrors(route, manifest, bounds = POLICY.recipes) {
  if (!object(route)) return ['route: expected { steps, ending, tailSeconds }'];
  const errors = [];
  const sections = object(manifest?.sections) ? manifest.sections : null;
  if (!sections) errors.push('route: the song has no adaptive manifest with sections');
  const { steps, ending, tailSeconds = 0 } = route;
  if (!Array.isArray(steps) || steps.length < 1 || steps.length > bounds.maxSteps) {
    errors.push(`steps: expected 1 to ${bounds.maxSteps} steps${Array.isArray(steps) ? `, not ${steps.length}` : ''}`);
  } else {
    steps.forEach((step, i) => {
      const at = `steps[${i}]`;
      if (!object(step)) { errors.push(`${at}: expected { section, repeats, intensity }`); return; }
      const extra = unknownKeys(step, STEP_KEYS);
      if (extra.length) errors.push(`${at}: unknown key ${extra.join(', ')}`);
      if (typeof step.section !== 'string' || !(sections && Object.hasOwn(sections, step.section)))
        errors.push(`${at}.section: ${JSON.stringify(step.section) ?? String(step.section)} is not a section of the manifest`);
      if (!Number.isInteger(step.repeats) || step.repeats < 1 || step.repeats > bounds.maxRepeats)
        errors.push(`${at}.repeats: expected an integer from 1 to ${bounds.maxRepeats}`);
      if (typeof step.intensity !== 'number' || !(step.intensity >= 0 && step.intensity <= 1))
        errors.push(`${at}.intensity: expected a number from 0 to 1`);
    });
  }
  if (!bounds.endings.includes(ending)) errors.push(`ending: expected ${bounds.endings.join(', ')}`);
  if (route.tailSeconds !== undefined && ending !== 'ring-out') errors.push(`tailSeconds: only a ring-out ending has a tail, not ${ending}`);
  else if (typeof tailSeconds !== 'number' || !(tailSeconds >= 0 && tailSeconds <= bounds.maxTailSeconds))
    errors.push(`tailSeconds: expected 0 to ${bounds.maxTailSeconds} seconds`);
  return errors;
}

/**
 * Errors for a build recipe, judged against `policy.recipes`:
 *  - `{ id: 'default-v1' }`: the song played once (today's build);
 *  - `{ id: 'route-v1', rate, steps, ending, tailSeconds }`: renderRoute (see routeErrors);
 *  - `{ id: 'loop-v1', rate }`: renderLoop; the manifest names a loop section.
 * rate is policy.recipes.rate (48000); unknown keys are refused; route and loop recipes need the
 * song's adaptive manifest (`manifest`, null for a song without one). A route's length is judged
 * when it is rendered: its music within policy.maxAudioSeconds.
 * @returns {string[]}
 */
export function validateRecipe(recipe, manifest, policy = POLICY) {
  const bounds = policy?.recipes;
  if (!object(bounds)) return [`recipe: policy version ${policy?.version} has no recipe bounds`];
  if (!object(recipe) || !bounds.ids.includes(recipe.id)) return [`recipe: expected an object whose id is ${bounds.ids.join(', ')}`];
  const errors = [];
  const extra = unknownKeys(recipe, RECIPE_KEYS[recipe.id]);
  if (extra.length) errors.push(`unknown key ${extra.join(', ')}`);
  if (recipe.id !== 'default-v1') {
    if (recipe.rate !== bounds.rate) errors.push(`rate: expected ${bounds.rate}`);
    if (!object(manifest)) errors.push('needs an adaptive song (one with an adaptive manifest)');
    else if (recipe.id === 'route-v1') errors.push(...routeErrors(recipe, manifest, bounds));
    else if (typeof manifest.loop !== 'string' || !Object.hasOwn(manifest.sections ?? {}, manifest.loop)) errors.push('the manifest names no loop section');
  }
  return errors.map((e) => `recipe ${recipe.id}: ${e}`);
}

/**
 * Where a ring-out route's tail comes from, and whether it can ring out, from the song
 * data alone, so a caller can offer or refuse ring-out before building. buildHosted uses it.
 *
 * The route's end is the last played row of its last step's section, followed from the section's
 * first order through the song's position jumps and pattern breaks.
 *  - path 'empty-rows': the section is the order list's last and its last row ends it without a
 *    jump, so after the route the module flows by itself into empty patterns appended to the
 *    order list (withEmptyRows): the voices ring on, and effects stop on the next row. Nothing
 *    blocks it. (Not when an earlier pass wraps from the last order into a section at order 0,
 *    which the appended rows would turn into a seek.)
 *  - path 'hold': the route ends mid-song or by a jump; libopenmpt cannot carry its voices into
 *    appended rows (a seek rebuilds the channels from the song's start, or cuts them), so the
 *    last row is held. Its per-tick effects keep running: vibrato H/U, tremolo R, panbrello Y and
 *    volume-column vibrato h make a natural ring and are allowed with a note; retrigger Q, tremor
 *    I, arpeggio J and every slide are `blocking` when their channel may still sound at the end,
 *    and the global ones (the global volume slide W, the tempo slide T0x/T1x: render-core.js
 *    globalEveryTick) whatever their channel does, since they act on the channels that sound.
 *    It is silent only when muted by the last step's intensity, or cut in the pass (a `^^`, or an
 *    SCx whose x is below the row's ticks, counted at the song's lowest speed until the pass sets
 *    one) with nothing on a later row that could bring it back: a note, an instrument, any
 *    volume-column value, a volume or channel-volume command (D K L M N) on the channel, or a
 *    global volume command (V W) on any. Anything else counts as sounding.
 * Returns { ok, path, blocking: [{ channel, effect }], notes: [string], lastRow: { order, row } | null }.
 * A route the manifest cannot play (judged by `policy.recipes`) gives ok false, path null and the
 * errors as notes; a section whose end cannot be followed in the song data (it never ends) gives
 * ok false with the reason as a note.
 */
export function ringOutCheck(song, manifest, route, { policy = POLICY } = {}) {
  const errors = routeErrors(route, manifest, policy.recipes ?? POLICY.recipes);
  if (errors.length) return { ok: false, path: null, blocking: [], notes: errors, lastRow: null };
  const { sections } = manifest;
  const passes = route.steps.flatMap((s) => Array(s.repeats).fill(s.section));
  const last = route.steps.at(-1);
  const final = song.order.length - 1;
  const walk = walkPass(song, ...sections[last.section]);
  if (!walk) return { ok: false, path: 'hold', blocking: [], notes: [`ring-out: the end of section ${last.section} cannot be followed in the song data (its pass never ends)`], lastRow: null };
  const lastRow = { order: walk.order, row: walk.row };
  const wraps = passes.slice(0, -1).some((name, i) => sections[name][1] === final && sections[passes[i + 1]][0] === 0);
  if (walk.natural && walk.order === final && !wraps) return { ok: true, path: 'empty-rows', blocking: [], notes: [], lastRow };

  const muted = new Set();
  for (const layer of manifest.layers ?? []) {
    const active = last.intensity >= (layer.above ?? 0);
    for (const ch of layer.channels) (active ? muted.delete(ch) : muted.add(ch));
  }
  const cellAt = (order, row, ch) => song.patterns[song.order[order]]?.channels?.[ch]?.[row];
  // Which channels are surely silent at the end: cut in the pass, and nothing since that could revive them.
  const hex = (fx) => Number.parseInt(fx.slice(1), 16);
  let lowest = song.ticks ?? 6;
  for (const pattern of song.patterns) for (const ch of pattern.channels) for (const cell of Object.values(ch ?? {}))
    if (cell?.fx?.[0] === 'A' && hex(cell.fx) > 0) lowest = Math.min(lowest, hex(cell.fx));
  const silent = new Set();
  let speed = null;
  for (const [order, row] of walk.rows) {
    const cells = (song.patterns[song.order[order]]?.channels ?? []).map((ch) => ch?.[row]);
    for (const cell of cells) if (cell?.fx?.[0] === 'A' && hex(cell.fx) > 0) speed = hex(cell.fx);
    const ticks = speed ?? lowest;
    const global = cells.some((cell) => /^[VW]/.test(cell?.fx ?? ''));
    if (global) silent.clear();
    cells.forEach((cell, ch) => {
      const fx = cell?.fx ?? '';
      const sc = /^SC([0-9A-F])$/i.exec(fx);
      const sd = /^SD([0-9A-F])$/i.exec(fx);
      const delayedPastRow = sd !== null && (Number.parseInt(sd[1], 16) || 1) >= ticks;
      if ((cell?.note === '^^' && !delayedPastRow) || (sc && (Number.parseInt(sc[1], 16) || 1) < ticks)) silent.add(ch); // a cut wins on its own row
      else if (cell && ((!delayedPastRow && ((cell.note && cell.note !== '^^') || cell.instrument != null || cell.vol)) || /^[DKLMN]/.test(fx))) silent.delete(ch);
    });
  }
  const sounding = (ch) => !muted.has(ch) && !silent.has(ch);
  const blocking = [], notes = [];
  const channels = song.patterns[song.order[walk.order]]?.channels ?? [];
  channels.forEach((_, ch) => {
    const cell = cellAt(walk.order, walk.row, ch);
    for (const column of ['fx', 'vol']) {
      const effect = cell?.[column];
      // a global one (W, T0x/T1x) acts on the channels that sound, whatever its own channel does
      if (!runsEveryTick(column, effect) || !(sounding(ch) || globalEveryTick(column, effect))) continue;
      if (MODULATIONS[column].has(effect[0])) notes.push(`ring-out: ${effect} on channel ${ch} keeps its ${MODULATION_NAMES[effect[0]]} going through the held tail`);
      else blocking.push({ channel: ch, effect });
    }
  });
  return { ok: blocking.length === 0, path: 'hold', blocking, notes, lastRow };
}

// One pass of the section [first, last] in the song data: from its first order's row 0, through
// position jumps (B) and pattern breaks (C), to the row that ends it. Pattern loops replay rows and
// do not end an order, so they are not followed. Returns { order, row, natural (no jump on that
// row), rows: [[order, row], ...] played } or null when the pass never ends.
function walkPass(song, first, last) {
  const seen = new Set(), rows = [];
  let order = first, row = 0;
  for (;;) {
    const pattern = song.patterns[song.order[order]];
    if (!pattern || seen.has(order * 65536 + row)) return null;
    seen.add(order * 65536 + row);
    rows.push([order, row]);
    let to = null, at = null;
    for (const ch of pattern.channels) {
      const fx = ch?.[row]?.fx;
      if (fx?.[0] === 'B') to = Number.parseInt(fx.slice(1), 16);
      else if (fx?.[0] === 'C') at = Number.parseInt(fx.slice(1), 16);
    }
    if (to !== null || at !== null) {
      const next = to ?? order + 1;
      if (order === last || next < first || next > last) return { order, row, natural: false, rows };
      order = next;
      row = at !== null && at < (song.patterns[song.order[next]]?.rows ?? 0) ? at : 0;
      continue;
    }
    if (row + 1 < pattern.rows) { row++; continue; }
    if (order === last) return { order, row, natural: true, rows };
    order++;
    row = 0;
  }
}

/**
 * The song with empty patterns appended to its order list, enough rows for `seconds` at the
 * fastest row the song can reach (its lowest speed and highest tempo, 255 if it slides the tempo
 * up), in patterns of at most 200 rows with no notes and no effects. `from` is the first appended
 * order: renderRoute's `emptyRowsFrom` for a route whose ringOutCheck path is 'empty-rows'.
 * Nothing before the appended orders changes. Returns { song, from }.
 */
export function withEmptyRows(song, seconds) {
  // IT's defaults, as itwriter writes them and the analysis takes them: speed 6, 120 BPM.
  let speed = song.ticks ?? 6, tempo = song.bpm ?? 120;
  for (const pattern of song.patterns) for (const ch of pattern.channels) for (const cell of Object.values(ch ?? {})) {
    const fx = cell?.fx, n = Number.parseInt(fx?.slice(1), 16);
    if (fx?.[0] === 'A' && n > 0) speed = Math.min(speed, n);
    else if (fx?.[0] === 'T') tempo = n >= 0x20 ? Math.max(tempo, n) : n >= 0x10 ? 255 : tempo;
  }
  let rows = Math.ceil(seconds * tempo / (2.5 * speed)) + 1;
  const empty = [], extraOrders = [];
  const full = Math.floor(rows / MAX_EMPTY_ROWS), rem = rows % MAX_EMPTY_ROWS;
  const from = song.order.length, base = song.patterns.length;
  if (full > 0) {
    empty.push({ rows: MAX_EMPTY_ROWS, channels: [] });
    for (let i = 0; i < full; i++) extraOrders.push(base);
  }
  if (rem > 0) {
    empty.push({ rows: rem, channels: [] });
    extraOrders.push(base + empty.length - 1);
  }
  return { song: { ...song, patterns: [...song.patterns, ...empty], order: [...song.order, ...extraOrders] }, from };
}

/**
 * Renders a route through an adaptive module (`bytes`, the .it) and its manifest: each step's
 * section `repeats` times, back to back, with the layers its intensity leaves out muted from the
 * step's first frame (a layer sounds when intensity >= its `above`, as CozyAdaptive#setIntensity
 * has it). The plan is the one the web runtime would follow, `{ jump: first section, queue: the
 * rest }`: a section ends when its last order ends or the module leaves it, and the next one
 * starts on that frame (by a seek, or without one when the module goes to its first row itself).
 *
 * `ending`:
 *  - 'loop-seam': the file ends on the frame where the last section would start again, and
 *    `stats.loop` { startFrame, endFrame } is its last pass, which a player loops. That pass
 *    follows a pass of the same section: when the last step plays its section once, the
 *    file adds one more pass of it (one pass longer; `switches` lists it). The seam is checked:
 *    the first 0.1 s after a wrap must be what the module plays after that pass (within 2^-12).
 *    When voices carried across the seam still change it, further passes of the section are
 *    tried, up to four in a row at the end, and the first that matches ends the file; when none
 *    does, RenderError code 'seam'.
 *  - 'ring-out': `tailSeconds` of release after the route's end, then a 10 ms fade. With
 *    `emptyRowsFrom` (the first of empty orders appended after the route's last order, see
 *    ringOutCheck and withEmptyRows) the module plays on into those empty rows by itself; without
 *    it the route's last row is held (renderModule's mechanism: the notes ring on, no row is read,
 *    and its per-tick effects keep running: `stats.heldEffects`).
 *  - 'fade': the same release for a tenth of a second, faded out, as libopenmpt ends a song.
 * `stats.heldEffects` lists the per-tick effects of the row the tail plays ([] for empty rows;
 * channels muted by the last step's intensity left out; null for a module that is not IT-style),
 * `stats.tailPath` is 'empty-rows' or 'hold' (null for loop-seam), `stats.heldRow` the held
 * { order, row } (null otherwise).
 *
 * Options: `rate` (Hz), `maxFrames` (the arrays' length; a route that has not ended by then is
 * `truncated`, with endFrame null), `deadline` (wall-clock milliseconds; `timedOut`), `emptyRowsFrom`.
 * Returns { left, right, frames, truncated, timedOut, stats: { switches: [{ section, frame }]
 * (every pass's first frame, the first at 0), exact (every switch on its boundary frame; false
 * only if the probe lost the module, see docs/adaptive-sections.md), endFrame (the music's end:
 * the file's end for loop-seam), tailFrames (ring-out's tail, before the fade), heldEffects,
 * tailPath, heldRow, loop?, peak, rms, clipped } }. Throws RenderError: code 'route' for a route
 * the manifest cannot play, 'ring-out' when the module does not flow into `emptyRowsFrom`, 'seam'
 * for a loop-seam ending no pass makes seamless, the renderModule codes otherwise.
 */
export async function renderRoute(bytes, manifest, route, { rate = 48000, maxFrames, deadline = Infinity, emptyRowsFrom = null } = {}) {
  const errors = routeErrors(route, manifest);
  if (errors.length) throw new RenderError('route', errors.join('; '));
  const passes = route.steps.flatMap((s) => Array.from({ length: s.repeats }, () => ({ section: s.section, intensity: s.intensity })));
  let seam = null;
  if (route.ending === 'loop-seam') {
    if (route.steps.at(-1).repeats === 1) passes.push({ ...passes.at(-1) });
    seam = seamPlan(passes, route.steps.at(-1).section);
  }
  return play(bytes, { layers: manifest.layers ?? [], sections: manifest.sections, passes, rate, maxFrames, deadline,
    ending: route.ending, tailSeconds: route.tailSeconds ?? 0, emptyRowsFrom, seam });
}

// The loop candidates of a loop-seam ending whose last pass is `passes.at(-1)` (of section `name`):
// that pass, then further passes of the section while the run of it at the end is at most
// MAX_LOOP_PASSES; `passes` gets them and two more, whose frames are the last candidate's
// continuation. Returns { from, to, name } (indices into passes).
function seamPlan(passes, name) {
  const from = passes.length - 1;
  let run = 0;
  while (run < passes.length && passes[passes.length - 1 - run].section === passes[from].section) run++;
  const to = from + Math.max(0, MAX_LOOP_PASSES - run);
  while (passes.length < to + 3) passes.push({ ...passes[from] });
  return { from, to, name };
}

/**
 * Errors for a seamless loop (loop-v1) of `song`, from the song data alone, before building: the
 * intro (orders 0 to the loop section's first - 1) plays once, so it must end by itself. One that
 * jumps back inside itself (a section before the loop that loops on itself) never reaches the
 * loop section, and is refused. None for a song whose manifest names no loop (validateRecipe
 * speaks for that) or whose loop section starts at order 0.
 * @param {object} song
 * @param {object|null} manifest manifestOf(song)
 * @returns {string[]}
 */
export function loopErrors(song, manifest) {
  const range = object(manifest?.sections) && typeof manifest.loop === 'string' && Object.hasOwn(manifest.sections, manifest.loop)
    ? manifest.sections[manifest.loop] : null;
  if (!range || range[0] === 0 || walkPass(song, 0, range[0] - 1)) return [];
  return [`the orders before the loop section ${manifest.loop} (0 to ${range[0] - 1}) never end by themselves (a position jump loops back inside them); ` +
    'a seamless loop plays them once, so they must lead into the loop section'];
}

/**
 * A seamless loop of an adaptive module: the intro (every order before the
 * loop section, if any) once, then the loop section twice, all layers sounding. `loop` is
 * { startFrame, endFrame } on the second pass, which ends the file: the frames after a wrap from
 * endFrame to startFrame are exactly what the module plays after its own second pass, voices
 * ringing over from the first pass included, so the loop is the section looping. That needs the
 * section to be in the same state after every pass: always so when it restarts by a seek (which
 * rebuilds the channels from the song's start); when the module restarts it with its own jump, a
 * global volume slide, a random effect (random waveforms, panbrello) or a state carried across
 * the restart that keeps changing breaks it, and so do voices still changing from pass to pass (a
 * new note action of fade with a slow fadeout, a long release from the intro). The seam is checked
 * against the module's own next pass, as renderRoute's loop-seam: the loop is the first of passes
 * 2 to 4 whose wrap matches it, and a loop none of them makes is RenderError code 'seam'. The
 * cost is at least one pass of the section more than the spec's intro-plus-one-pass, plus 0.1 s
 * rendered to check the seam. Options and errors as renderRoute;
 * a manifest without a loop section is code 'route'. An intro that never ends renders until
 * maxFrames: callers check loopErrors first (buildHosted does).
 * Returns { left, right, frames, truncated, timedOut, loop, stats: { exact, peak, rms, clipped } }.
 */
export async function renderLoop(bytes, manifest, { rate = 48000, maxFrames, deadline = Infinity } = {}) {
  const range = object(manifest?.sections) && typeof manifest.loop === 'string' && Object.hasOwn(manifest.sections, manifest.loop)
    ? manifest.sections[manifest.loop] : null;
  if (!range) throw new RenderError('route', 'a seamless loop needs a manifest whose loop names one of its sections');
  const [first, last] = range;
  const sections = first > 0 ? { intro: [0, first - 1], loop: [first, last] } : { loop: [first, last] };
  const passes = [...(first > 0 ? [{ section: 'intro', intensity: 1 }] : []), { section: 'loop', intensity: 1 }, { section: 'loop', intensity: 1 }];
  const seam = seamPlan(passes, manifest.loop);
  const r = await play(bytes, { layers: [], sections, passes, rate, maxFrames, deadline, ending: 'loop-seam', seam });
  const { loop = null, exact, peak, rms, clipped } = r.stats;
  return { left: r.left, right: r.right, frames: r.frames, truncated: r.truncated, timedOut: r.timedOut, loop, stats: { exact, peak, rms, clipped } };
}

/**
 * The audible module and the muted probe, as the worklet's play() and prepareSections() make them,
 * with a SectionScheduler (no plan yet) and the SectionRenderer over both, at `rate` Hz. Every
 * module extension it creates is pushed to `exts` (the caller destroys them, also after a throw);
 * the caller disposes the renderer. Throws RenderError 'load' or 'channels'.
 * Returns { audible: { ext, mod }, probe: { ext, mod }, setMute, channels, orders, scheduler, renderer }.
 */
export function openSections(lib, bytes, rate, exts) {
  const open = () => {
    const filePtr = lib._malloc(bytes.length);
    lib.HEAPU8.set(bytes, filePtr);
    const ext = lib._openmpt_module_ext_create_from_memory(filePtr, bytes.length, 0, 0, 0, 0, 0, 0, 0);
    lib._free(filePtr);
    if (ext) exts.push(ext); // destroyed by the caller
    const mod = ext ? lib._openmpt_module_ext_get_module(ext) : 0;
    if (!mod) throw new RenderError('load', 'libopenmpt could not load the module');
    return { ext, mod };
  };
  const audible = open();
  const setMute = interactive(lib, audible.ext, SET_CHANNEL_MUTE);
  setCtl(lib, audible.mod, 'render.resampler.emulate_amiga', '1', 'load');
  setCtl(lib, audible.mod, 'render.resampler.emulate_amiga_type', 'a1200', 'load');
  const channels = lib._openmpt_module_get_num_channels(audible.mod);
  lib._openmpt_module_set_repeat_count(audible.mod, -1);
  lib._openmpt_module_set_render_param(audible.mod, 2, 100); // stereo separation, percent
  lib._openmpt_module_set_render_param(audible.mod, 3, 0); // interpolation filter: the default
  const probe = open();
  const probeMute = interactive(lib, probe.ext, SET_CHANNEL_MUTE);
  if (!setMute || !probeMute) throw new RenderError('channels', 'this libopenmpt build has no channel mute');
  for (let c = 0; c < channels; c++) probeMute(probe.ext, c, 1);
  lib._openmpt_module_set_repeat_count(probe.mod, -1);
  const orders = lib._openmpt_module_get_num_orders(audible.mod);
  const scheduler = new SectionScheduler(libopenmptRows(lib, audible.mod), orders);
  const renderer = new SectionRenderer(lib, audible.mod, probe.mod, scheduler, rate);
  return { audible, probe, setMute, channels, orders, scheduler, renderer };
}

// Plays `passes` ({ section: a key of `sections`, intensity }) through SectionRenderer and ends
// as `ending` says (see renderRoute).
async function play(bytes, { layers, sections, passes, rate, maxFrames, deadline, ending, tailSeconds = 0, emptyRowsFrom = null, seam = null }) {
  const begun = performance.now();
  if (!Number.isInteger(rate) || rate < 8000 || rate > 192000)
    throw new RenderError('rate', 'rate must be an integer from 8000 to 192000 Hz');
  if (!Number.isInteger(maxFrames) || maxFrames <= 0) throw new RenderError('maxFrames', 'maxFrames must be a positive integer');
  if (!(deadline >= 0)) throw new RenderError('deadline', 'deadline must be a number of milliseconds');
  if (!(bytes instanceof Uint8Array) || bytes.length === 0) throw new RenderError('module', 'the module is empty');

  const left = new Float32Array(maxFrames), right = new Float32Array(maxFrames);
  const lib = await loadLib();
  let exts = [], leftPtr = 0, rightPtr = 0, renderer = null;
  try {
    const opened = openSections(lib, bytes, rate, exts);
    const { audible, setMute, channels, orders, scheduler } = opened;
    renderer = opened.renderer;

    // Layers as CozyAdaptive#setIntensity sets them: in manifest order, active at intensity >= above.
    const muted = new Array(channels).fill(false);
    const setIntensity = (x) => {
      for (const layer of layers) {
        const active = x >= (layer.above ?? 0);
        for (const ch of layer.channels) if (ch < channels) { setMute(audible.ext, ch, active ? 0 : 1); muted[ch] = !active; }
      }
    };

    const seek = scheduler.plan({ sections, queue: passes.slice(1).map((p) => p.section), next: false, jump: passes[0].section });
    const outside = passes.find((p) => !scheduler.sections[p.section]);
    if (outside || !seek) throw new RenderError('route', `section ${outside?.section ?? passes[0].section} reaches past the module's ${orders} orders`);
    renderer.seek(seek.order, seek.row);
    setIntensity(passes[0].intensity);

    // Each start after the first is the next pass; the start after the last pass is the end.
    let switches = [{ section: passes[0].section, frame: 0 }];
    let started = 0, endFrame = null, exact = true, exhausted = false;
    renderer.onStart = (_start, onTime) => {
      started++;
      if (started === passes.length) {
        if (seam) { exhausted = true; return false; } // every candidate was rendered, none ended the loop
        endFrame = renderer.now;
        exact &&= onTime;
        return false;
      }
      if (passes[started].intensity !== passes[started - 1].intensity) setIntensity(passes[started].intensity);
      return true;
    };

    leftPtr = lib._malloc(4 * CHUNK);
    rightPtr = lib._malloc(4 * CHUNK);
    const keep = (n, at) => {
      left.set(lib.HEAPF32.subarray(leftPtr / 4, leftPtr / 4 + n), at);
      right.set(lib.HEAPF32.subarray(rightPtr / 4, rightPtr / 4 + n), at);
    };
    let frames = 0, truncated = false, timedOut = false;
    // A loop-seam ending (seam: { from, to, name }): the loop is the first candidate pass whose wrap
    // (its end back to its start) plays what the module plays after it, the next pass, for
    // SEAM_SECONDS (at most one pass) within SEAM_TOLERANCE. Sets endFrame and seamPass.
    const seamFrames = Math.round(rate * SEAM_SECONDS);
    let seamAt = seam?.from ?? null, seamPass = null, worst = 0;
    const seamFailure = () => new RenderError('seam', `the loop does not repeat seamlessly: on each of the first ${seam.to - seam.from + 1} pass(es) of section ${seam.name} ` +
      `that could be the loop, the frames after its wrap differ from the module's own next pass by up to ${worst.toFixed(4)} (allowed ${SEAM_TOLERANCE.toFixed(6)}): ` +
      'voices carried across the seam keep changing from pass to pass (a new note action of fade or continue with a long fadeout, an envelope, or a slide that does not settle)');
    const verifySeam = () => {
      for (; seamAt <= seam.to; seamAt++) {
        const s = switches[seamAt]?.frame, e = switches[seamAt + 1]?.frame;
        if (e === undefined) return false;
        const n = Math.min(seamFrames, e - s);
        if (frames < e + n) return false;
        let d = 0;
        for (let i = 0; i < n; i++) d = Math.max(d, Math.abs(left[s + i] - left[e + i]), Math.abs(right[s + i] - right[e + i]));
        if (d <= SEAM_TOLERANCE) { seamPass = seamAt; endFrame = e; return true; }
        worst = Math.max(worst, d);
      }
      throw seamFailure();
    };
    while (endFrame === null && !exhausted) {
      if (performance.now() - begun > deadline) { timedOut = true; break; }
      if (frames === maxFrames) {
        // Full: the route is cut unless it ends on this very frame.
        renderer.render(leftPtr, rightPtr, 1);
        truncated = endFrame === null;
        break;
      }
      const r = renderer.render(leftPtr, rightPtr, Math.min(QUANTUM, maxFrames - frames));
      for (const s of r.started) {
        switches.push({ section: s.section, frame: frames + s.frame });
        exact &&= s.exact;
      }
      keep(r.frames, frames);
      frames += r.frames;
      if (seam && verifySeam()) break;
      if (!r.frames && !r.stopped) break; // the module ended (it repeats forever, so it should not)
    }
    if (seam && endFrame === null && !truncated && !timedOut && !verifySeam()) throw seamFailure();

    let tailFrames = 0, heldEffects = null, tailPath = null, heldRow = null, loop;
    const position = () => ({ order: lib._openmpt_module_get_current_order(audible.mod), row: lib._openmpt_module_get_current_row(audible.mod) });
    if (endFrame !== null && ending === 'loop-seam') {
      // the file ends where the loop pass ends; the continuation rendered to check it is dropped
      switches = switches.slice(0, seamPass + 1);
      frames = endFrame;
      loop = { startFrame: switches.at(-1).frame, endFrame };
    } else if (endFrame !== null) {
      const fadeFrames = ending === 'fade' ? Math.floor(rate / 10) : Math.round(rate * RING_FADE_SECONDS);
      const wanted = (ending === 'ring-out' ? Math.round(tailSeconds * rate) : 0) + fadeFrames;
      const goal = Math.min(maxFrames, endFrame + wanted);
      truncated = endFrame + wanted > maxFrames;
      if (emptyRowsFrom !== null) {
        // The module plays on by itself into the empty rows after the route's last order.
        tailPath = 'empty-rows';
        if (goal > frames) {
          if (lib._openmpt_module_read_float_stereo(audible.mod, rate, 1, leftPtr, rightPtr) !== 1) throw new RenderError('ring-out', 'the module ended');
          keep(1, frames++);
          const at = position();
          if (at.order < emptyRowsFrom || at.row !== 0)
            throw new RenderError('ring-out', `the route went on to order ${at.order} row ${at.row}, not into the empty rows at order ${emptyRowsFrom}`);
          heldEffects = currentRowEffects(lib, audible.mod, (c) => muted[c]);
        }
      } else {
        // The route's last row is held (renderModule's ring-out): the notes ring on, no row is read.
        tailPath = 'hold';
        heldRow = position();
        heldEffects = currentRowEffects(lib, audible.mod, (c) => muted[c]);
        const setSpeed = interactive(lib, audible.ext, SET_CURRENT_SPEED);
        if (!setSpeed) throw new RenderError('ring-out', 'this libopenmpt build cannot hold the last row (no set_current_speed)');
        const holdSeconds = (HOLD_TICKS - lib._openmpt_module_get_current_speed(audible.mod)) * 2.5 / lib._openmpt_module_get_current_tempo2(audible.mod);
        if ((goal - endFrame) / rate > holdSeconds * 0.99)
          throw new RenderError('tail', `the last row can be held for about ${Math.floor(holdSeconds)} s at this tempo; tailSeconds ${tailSeconds} is too long`);
        setSpeed(audible.ext, HOLD_TICKS);
      }
      while (frames < goal) {
        if (performance.now() - begun > deadline) { timedOut = true; break; }
        const n = lib._openmpt_module_read_float_stereo(audible.mod, rate, Math.min(CHUNK, goal - frames), leftPtr, rightPtr);
        if (n === 0) break;
        keep(n, frames);
        frames += n;
      }
      const faded = !truncated && !timedOut ? Math.min(fadeFrames, frames - endFrame) : 0;
      for (let i = 0; i < faded; i++) {
        const gain = 1 - (i + 1) / faded;
        left[frames - faded + i] *= gain;
        right[frames - faded + i] *= gain;
      }
      tailFrames = frames - endFrame - faded;
      if (tailPath === 'empty-rows' && frames > endFrame && position().order < emptyRowsFrom)
        throw new RenderError('ring-out', `the empty rows from order ${emptyRowsFrom} ran out before the tail did`);
    }

    let peak = 0, sumSq = 0, clipped = 0;
    for (const buf of [left, right]) {
      for (let i = 0; i < frames; i++) {
        const v = Math.abs(buf[i]);
        if (v > peak) peak = v;
        if (v > 1) clipped++;
        sumSq += buf[i] * buf[i];
      }
    }
    const rms = frames ? Math.sqrt(sumSq / (frames * 2)) : 0;
    return { left: left.subarray(0, frames), right: right.subarray(0, frames), frames, truncated, timedOut,
      stats: { switches, exact, endFrame, tailFrames, heldEffects, tailPath, heldRow, ...(loop ? { loop } : {}), peak, rms, clipped } };
  } catch (e) {
    if (!(e instanceof RenderError)) { dropLib(); exts = []; leftPtr = rightPtr = 0; renderer = null; }
    throw e instanceof RenderError ? e : new RenderError('wasm', `libopenmpt failed: ${e?.message ?? e}`);
  } finally {
    renderer?.dispose();
    for (const ext of exts) lib._openmpt_module_ext_destroy(ext);
    if (leftPtr) lib._free(leftPtr);
    if (rightPtr) lib._free(rightPtr);
  }
}
