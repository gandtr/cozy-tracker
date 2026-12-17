/**
 * listen-review — which excerpts a listening review holds, rendered and handed to a writer, in
 * order of importance until the audio budget or the wall clock runs out:
 *  1. with an old version: each changed pattern, before and after, level-matched;
 *  2. the loop seam: the last two bars of a pass into the first two of the next;
 *  3. adaptive songs: the start section's transitions to each other section and back, direct and
 *     through each bridge (the first paths adaptive-check renders);
 *  4. the whole song, once through (an adaptive song: its start section at full intensity);
 *  5. adaptive songs: each section at its lowest and highest intensity.
 * tools/listen.js writes the folder and the page.
 */
import { renderRoute } from './hosted/route.js';
import { RenderError } from './render-core.js';
import { transitionPlan, isBridgeName } from './adaptive-check.js';
import { sectionWhat, transitionWhat } from './listen-core.js';
import { RATE, renderTimeline, cut, levelMatch } from './listen-render.js';
import { clock } from './listen-page.js';

export const DEFAULTS = Object.freeze({ maxSeconds: 600, maxWallSeconds: 120, levelMatch: true });
/** Seconds of audio a section pass may take before its render gives up. */
const MAX_PASS_SECONDS = 300;
/** A before or after excerpt is cut at this length. */
const MAX_CHANGE_SECONDS = 30;
/** What is offered of a start section that never finishes a pass. */
const PARTIAL_SECONDS = 30;

const object = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const slug = (s) => String(s).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'x';
const fmtLevel = (x) => String(Math.round(x * 1000) / 1000);

/** The rows of a pattern that a diffSongs `patterns.changed` entry touches, as [first, last], or null when no cell changed. */
export function changedRows(change, rows) {
  const touched = [];
  for (const c of change.channels ?? []) {
    if (c.status) return [0, rows - 1]; // a channel added or removed: the whole pattern
    for (const e of [...c.added, ...c.removed, ...c.repitched, ...c.changed, ...(c.implicit ?? [])]) touched.push(e.row);
    for (const e of c.moved) touched.push(e.from, e.to);
  }
  if (change.rows) touched.push(Math.min(...change.rows) - 1, Math.max(...change.rows) - 1);
  if (!touched.length) return null;
  return [Math.max(0, Math.min(...touched)), Math.min(rows - 1, Math.max(...touched))];
}

/** One line for a changed pattern: its number, channels, and what happened in each. */
export function changeLine(change) {
  const n = (k, list) => (list?.length ? `${list.length} ${k}` : null);
  const chans = (change.channels ?? []).map((c) => {
    const label = c.name === `ch${c.channel}` ? c.name : `${c.name} (ch${c.channel})`;
    if (c.status) return `${label} ${c.status}`;
    const parts = [n('added', c.added), n('removed', c.removed), n('moved', c.moved), n('repitched', c.repitched), n('changed', c.changed), n('implicit', c.implicit)].filter(Boolean);
    return `${label}: ${parts.join(', ')}`;
  });
  return `pattern ${change.to}${change.from !== change.to ? ` (was ${change.from})` : ''}${change.rows ? `, rows ${change.rows[0]} → ${change.rows[1]}` : ''}: ${chans.join('; ')}`;
}

// The frame a pattern's row is first played at in a timeline, and the frame its last changed row
// ends at: { start, end } or null when playback from the start never reaches it.
function placeOf(tl, order, pattern, [r0, r1]) {
  let best = null;
  order.forEach((p, o) => {
    if (p !== pattern) return;
    const f = tl.rows.get(`${o}:${r0}`);
    if (f !== undefined && (best === null || f < best.start)) best = { o, start: f };
  });
  if (!best) return null;
  const last = tl.rows.get(`${best.o}:${r1}`) ?? best.start;
  let end = tl.frames;
  for (const f of tl.rows.values()) if (f > last && f < end) end = f; // the next row's start
  return { start: best.start, end };
}

// Seconds a section takes, estimated from the song data at its opening speed and tempo (null
// without song data): a first guess for a render's length, which grows when it falls short.
function estimateSeconds(song, first, last) {
  if (!song) return null;
  const row = ((song.ticks ?? 6) * 2.5) / (song.bpm ?? 120);
  let rows = 0;
  for (let o = first; o <= last; o++) rows += song.patterns[song.order[o]]?.rows ?? 64;
  return rows * row;
}

/**
 * Renders the review's excerpts and passes each file to `write(name, wavBytes)` (via `encode`).
 * `input`: { song (or null), bytes, manifest (or null), title }; `old`: { song, bytes } or null;
 * `diff`: diffSongs(old.song, song) or null. Returns { excerpts, leftOut, notes, seconds }.
 */
export async function renderReview(input, { old = null, diff = null, maxSeconds = DEFAULTS.maxSeconds, maxWallSeconds = DEFAULTS.maxWallSeconds,
  levelMatch: match = DEFAULTS.levelMatch, prefix = '', write, encode } = {}) {
  const begun = performance.now();
  const remaining = () => maxWallSeconds * 1000 - (performance.now() - begun);
  const { song, bytes, manifest } = input;
  const bar = 240 / (song?.bpm ?? input.bpm ?? 120); // a 4/4 bar: 96 ticks, whatever the speed
  const barFrames = Math.round(bar * RATE);
  const budget = Math.round(maxSeconds * RATE);
  let used = 0;
  const excerpts = [], leftOut = [], notes = [], names = new Set();
  const fileName = (base) => {
    // The build's hash leads every name: a page left open on another build cannot load these files.
    const stem = prefix ? `${prefix}-${base}` : base;
    let name = `${stem}.wav`;
    for (let i = 2; names.has(name); i++) name = `${stem}-${i}.wav`;
    names.add(name);
    return name;
  };
  const skip = (what, title, reason, frames = 0) => leftOut.push({ what, title, reason, seconds: frames / RATE });
  const WALL = `the wall-clock limit (${maxWallSeconds} s) ran out first`;
  const BUDGET = `the audio limit (${clock(maxSeconds)}) would be passed`;

  // Takes an excerpt if it fits the budget: parts are [{ role, audio, base }].
  const offer = (what, title, detail, parts, extra = {}) => {
    const frames = parts.reduce((n, p) => n + p.audio.frames, 0);
    if (!frames) return skip(what, title, 'the render is empty');
    if (used + frames > budget) return skip(what, title, BUDGET, frames);
    used += frames;
    let level = null;
    if (parts.length === 2) level = match ? levelMatch(parts[0].audio, parts[1].audio) : { reason: 'turned off (--no-level-match)' };
    const files = parts.map((p) => {
      const file = fileName(p.base);
      write(file, encode(p.audio, { gainDb: level?.side === p.role ? level.gainDb : 0 }));
      return { role: p.role, file, seconds: Math.round((p.audio.frames / RATE) * 1000) / 1000 };
    });
    excerpts.push({ what, title, detail, files, ...(level ? { level } : {}), ...extra });
  };
  // Runs a render unless the wall clock is gone; a render that ran out of time is skipped.
  const attempt = async (what, title, fn) => {
    if (remaining() <= 0) { skip(what, title, WALL); return null; }
    try {
      const r = await fn();
      if (r?.timedOut) { skip(what, title, WALL); return null; }
      return r;
    } catch (e) {
      if (!(e instanceof RenderError)) throw e;
      skip(what, title, `the render failed: ${e.message}`);
      return null;
    }
  };
  // A route rendered until `need` frames after its last pass started (or its end), growing the
  // render from an estimate.
  const route = async (steps, need, estimate) => {
    const passes = steps.length;
    const cap = passes * MAX_PASS_SECONDS * RATE + need;
    let maxFrames = Math.min(cap, Math.round((estimate ?? 30) * 1.25 * RATE) + need + RATE);
    for (;;) {
      const r = await renderRoute(bytes, manifest, { steps, ending: 'fade' }, { rate: RATE, maxFrames, deadline: remaining() });
      const last = r.stats.switches[passes - 1];
      if (r.timedOut || !r.truncated || (last && r.frames >= last.frame + need) || maxFrames >= cap) return r;
      maxFrames = Math.min(cap, maxFrames * 2);
    }
  };

  const adaptive = object(manifest?.sections) && Object.keys(manifest.sections).length > 0;
  const sectionNames = adaptive ? Object.keys(manifest.sections) : [];
  const start = adaptive ? (manifest.loop || sectionNames[0]) : null;
  const est = (name) => (adaptive ? estimateSeconds(song, ...manifest.sections[name]) : null);

  // ---- 1. changes
  if (diff && old) {
    const changes = diff.patterns.changed.map((c) => ({ c, range: changedRows(c, song.patterns[c.to].rows) })).filter((x) => x.range);
    if (!changes.length) notes.push(`No pattern's notes changed; the change is elsewhere (${diff.summary}). Listen to the whole song for it.`);
    let tlNew = null, tlOld = null;
    for (const { c, range } of changes) {
      const desc = changeLine(c);
      const channels = (c.channels ?? []).map((x) => (x.name === `ch${x.channel}` ? x.name : `${x.name} (ch${x.channel})`)).join(', ');
      const what = `change:pattern ${c.to}${c.from !== c.to ? ` (was ${c.from})` : ''}, ${channels}, rows ${range[0]}-${range[1]}`;
      const title = `Changed: pattern ${c.to}, ${channels}, rows ${range[0]}-${range[1]}`;
      tlNew ??= await attempt(what, title, () => renderTimeline(bytes, { repeat: 0, deadline: remaining() }));
      tlOld ??= tlNew && await attempt(what, title, () => renderTimeline(old.bytes, { repeat: 0, deadline: remaining() }));
      if (!tlNew || !tlOld) continue;
      const a = placeOf(tlNew, song.order, c.to, range), b = placeOf(tlOld, old.song.order, c.from, range);
      if (!a || !b) { skip(what, title, `the ${!a ? 'new' : 'old'} version never plays pattern ${!a ? c.to : c.from} row ${range[0]} when it plays from its start (a section only a game jumps to)`); continue; }
      const span = (p) => [p.start - barFrames, Math.min(p.end + barFrames, p.start - barFrames + MAX_CHANGE_SECONDS * RATE)];
      const [as, ae] = span(a), [bs, be] = span(b);
      const cutNote = (ae - as >= MAX_CHANGE_SECONDS * RATE || be - bs >= MAX_CHANGE_SECONDS * RATE) ? ` Cut at ${MAX_CHANGE_SECONDS} s.` : '';
      offer(what, title,
        `From a bar before row ${range[0]} to a bar after row ${range[1]}: before at ${clock(Math.max(0, bs) / RATE)} in the old version, after at ${clock(Math.max(0, as) / RATE)} in the new one.${cutNote}`,
        [{ role: 'before', audio: cut(tlOld, bs, be), base: `change-p${c.to}-before` }, { role: 'after', audio: cut(tlNew, as, ae), base: `change-p${c.to}-after` }],
        { diffLine: desc });
    }
  }

  // ---- the render that gives the seam and the whole song
  let main = null, partial = null;
  const mainTitle = adaptive ? `The start section, ${start}, once through at full intensity` : 'The whole song, once through';
  const seamTitle = adaptive ? `Loop seam: ${start} into itself` : 'Loop seam: the end into the start again';
  if (adaptive) {
    const r = await attempt('loop-seam', seamTitle, () => route([{ section: start, repeats: 2, intensity: 1 }], 2 * barFrames, est(start)));
    // A pass is whole only when the section came round again: one that never reaches its boundary
    // (position jumps cycling inside it) has no whole pass and no seam.
    const seam = r?.stats.switches[1]?.frame ?? null;
    if (seam !== null) main = { r, pass: seam };
    else if (r) partial = r;
  }
  const UNFINISHED = `the start section ${start} never finished a pass (it did not reach its boundary within the render)`;
  if (partial) {
    skip('loop-seam', seamTitle, UNFINISHED);
    skip('whole', mainTitle, UNFINISHED);
    notes.push(`${UNFINISHED[0].toUpperCase()}${UNFINISHED.slice(1)}: there is no whole pass to hear; what was rendered is offered as a section excerpt.`);
  }
  if (!adaptive) {
    const r = await attempt('loop-seam', seamTitle, () => renderTimeline(bytes, { repeat: 1, extraSeconds: 2 * bar + 0.5, deadline: remaining() }));
    if (r) main = { r, pass: r.passFrames };
  }

  // ---- 2. the loop seam
  if (main && main.r.frames > main.pass) {
    const from = main.pass - 2 * barFrames, to = main.pass + 2 * barFrames;
    offer('loop-seam', seamTitle,
      `The last two bars of the pass, then the first two of the next, from one render that plays through the seam as the looping player does; the seam is at ${clock(Math.min(main.pass, 2 * barFrames) / RATE)}.`,
      [{ role: 'single', audio: cut(main.r, from, to), base: 'loop-seam' }]);
  }

  // ---- 3. transitions
  if (adaptive) {
    const bridges = sectionNames.filter(isBridgeName);
    const paths = transitionPlan(sectionNames, start, bridges)
      .filter((p) => (p.from === start || p.to === start) && !bridges.includes(p.from) && !bridges.includes(p.to));
    for (const p of paths) {
      const what = transitionWhat(p.from, p.to, p.via);
      const title = `Transition ${p.from} → ${p.to}${p.via ? ` through ${p.via}` : ''}`;
      const steps = [p.from, ...(p.via ? [p.via] : []), p.to].map((section) => ({ section, repeats: 1, intensity: 1 }));
      const r = await attempt(what, title, () => route(steps, 2 * barFrames, steps.reduce((n, s) => n + (est(s.section) ?? 30), 0)));
      if (!r) continue;
      const sw = r.stats.switches;
      if (sw.length < steps.length) { skip(what, title, `${p.to} never starts: the route stopped after ${clock(r.frames / RATE)}`); continue; }
      const first = sw[1].frame, last = sw[steps.length - 1].frame;
      const at = Math.min(first, 2 * barFrames);
      offer(what, title,
        `All layers on. The last two bars of ${p.from}${p.via ? `, ${p.via} whole` : ''}, then the first two bars of ${p.to}; the switch${p.via ? 'es are' : ' is'} at ${clock(at / RATE)}${p.via ? ` and ${clock((at + last - first) / RATE)}` : ''}, where the playing order ends, as a game's transitionTo() does it.`,
        [{ role: 'single', audio: cut(r, first - 2 * barFrames, last + 2 * barFrames), base: `transition-${slug(p.from)}${p.via ? `-via-${slug(p.via)}` : ''}-to-${slug(p.to)}` }]);
    }
  }

  // ---- 4. the whole song
  if (main) {
    offer('whole', mainTitle, adaptive
      ? `One pass of ${start}, where a game starts, with every layer sounding; it ends where the section would loop.`
      : `One pass, as the player plays it before it loops (${clock(main.pass / RATE)}).`,
    [{ role: 'single', audio: cut(main.r, 0, main.pass), base: 'whole' }]);
  } else if (!partial) skip('whole', mainTitle, leftOut.find((l) => l.what === 'loop-seam')?.reason ?? 'the render failed');

  // ---- 5. sections at their lowest and highest intensity
  if (adaptive) {
    const layers = Array.isArray(manifest.layers) ? manifest.layers : [];
    const levels = layers.some((l) => (l.above ?? 0) > 0) ? [0, 1] : [1];
    const sounding = (level) => layers.filter((l) => level >= (l.above ?? 0)).map((l) => l.name ?? '(unnamed)');
    for (const name of sectionNames) for (const level of levels) {
      const what = sectionWhat(name, fmtLevel(level));
      const title = `Section ${name} at intensity ${fmtLevel(level)}`;
      if (name === start && level === 1) { // the whole-song excerpt, unless its pass never finished
        if (partial) {
          const n = Math.min(partial.frames, PARTIAL_SECONDS * RATE);
          offer(what, `${title}: the first ${clock(n / RATE)}, not a whole pass`, `${name} never finished a pass, so this is not the whole song: the first ${clock(n / RATE)} of what it plays, all layers on.`,
            [{ role: 'single', audio: cut(partial, 0, n), base: `section-${slug(name)}-at-1-partial` }]);
        }
        continue;
      }
      const r = await attempt(what, title, () => route([{ section: name, repeats: 1, intensity: level }], 0, est(name)));
      if (!r) continue;
      if (r.truncated) { skip(what, title, `the section did not end within ${MAX_PASS_SECONDS} s`); continue; }
      const on = layers.length ? `layers sounding: ${sounding(level).join(', ') || 'none'}` : 'no layers';
      offer(what, title, `One pass of ${name}, ${on}; it ends with libopenmpt's 0.1 s fade.`,
        [{ role: 'single', audio: cut(r, 0, r.frames), base: `section-${slug(name)}-at-${String(fmtLevel(level)).replace('.', '_')}` }]);
    }
  }

  return { excerpts, leftOut, notes, seconds: used / RATE };
}
