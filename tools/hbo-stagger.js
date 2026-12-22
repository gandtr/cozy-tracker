/**
 * Patch loads spread over the ticks before their notes (docs/x68k-export.md "Patch loads"). A patch load is up to
 * 26 register writes, each followed by a wait for the chip's busy flag. Several loads on one tick (a song's start,
 * a section change, the loop point) make that tick of the timer interrupt long: time the program around the music
 * does not get. Each PATCH moves to a tick in the window where its channel is silent before the note that needs
 * it: the tick with the fewest patch loads, then one where its stream already has an event (no wait is split: no
 * bytes), then the latest.
 *
 * Silent: after a key off and RELEASE ticks for the release (at once after a cut, VOL 127), with no key on since.
 * A load moves before the loop mark only where its channel ends the song on the same patch, so a jump back finds it
 * loaded. A channel that ends the song on another patch but silent loads the loop's patch at its end instead (a
 * jump back then finds it, and the first pass's load is free to move); the loop's restated load is dropped where
 * both arrivals (the first pass, the jump) already have it. When several channels need a patch on the song's
 * first tick, the song starts with up to PREROLL silent ticks for them.
 */
import { C } from './hbo-events.js';

const RELEASE = 2, PREROLL = 5;
const inOrder = (ev) => ev.map((e, i) => [e, i]).sort((a, b) => a[0][0] - b[0][0] || a[1] - b[1]).map(([e]) => e);

/** { ctl, fm: [...], pcm } event lists, the song's length and loop tick -> the same, staggered, and what moved. */
export function stagger(streams, total, loopTick) {
  const atStart = streams.fm.filter((ev) => ev.some((e) => e[0] === 0 && e[1] === C.PATCH)).length;
  const pre = Math.min(PREROLL, Math.max(0, atStart - 1));
  const shift = (ev) => ev.map(([t, ...b]) => [t + pre, ...b]);
  const ctl = shift(streams.ctl), pcm = shift(streams.pcm), fm = streams.fm.map(shift);
  total += pre;
  if (loopTick != null) loopTick += pre;

  const plans = [], dropped = new Set();
  fm.forEach((ev) => {
    const s = inOrder(ev), patches = s.filter((e) => e[1] === C.PATCH), busy = new Set(s.map((e) => e[0]));
    // silence: from when, before each event (a key on since a key off sounds until the next key off)
    let silentFrom = 0, sounding = false;
    const quiet = new Map();
    for (const e of s) {
      quiet.set(e, sounding ? null : silentFrom);
      if (e[1] === C.NOTE) sounding = true;
      else if (e[1] === C.KEYOFF && sounding) {
        const cut = s.some((x) => x[0] === e[0] && x[1] === C.VOL && x[2] === 127);
        silentFrom = e[0] + (cut ? 0 : RELEASE);
        sounding = false;
      }
    }
    let end = patches.at(-1)?.[2];
    const beforeLoop = loopTick == null ? null : patches.filter((e) => e[0] < loopTick).at(-1)?.[2];
    const restated = loopTick == null ? null : patches.find((e) => e[0] >= loopTick);
    // the loop's patch loaded at the song's end where the channel is silent there: the jump back finds it. Not where
    // a key on comes between the loop mark and that load: it plays the patch the channel had at the mark
    const keyedFirst = restated && s.some((e) => e[1] === C.NOTE && e[0] >= loopTick && e[0] < restated[0]);
    const last = patches.at(-1)?.[0] ?? 0;
    if (restated && !keyedFirst && end !== restated[2] && !sounding && Math.max(silentFrom, last) < total) {
      const pre = [Math.max(silentFrom, last), C.PATCH, restated[2]];
      ev.push(pre);
      plans.push({ e: pre, lo: pre[0], hi: total - 1, busy });
      end = restated[2];
    }
    // a load never passes the one before it on its channel (one with no key on, a glide's, keeps a channel silent)
    let previous = 0;
    for (const e of patches) {
      if (e === restated && beforeLoop === e[2] && end === e[2]) { dropped.add(e); continue; }
      let lo = Math.max(previous, quiet.get(e) == null ? e[0] : Math.min(quiet.get(e), e[0]));
      if (loopTick != null && e[0] >= loopTick && lo < loopTick && end !== e[2]) lo = loopTick;
      plans.push({ e, lo, hi: e[0], busy });
      previous = e[0];
    }
  });

  const loads = new Map();
  let moved = 0;
  for (const p of plans.sort((a, b) => (a.hi - a.lo) - (b.hi - b.lo))) {
    let best = p.hi, score = Infinity;
    for (let u = p.hi; u >= p.lo; u--) {
      const s = (loads.get(u) ?? 0) * 2 + (p.busy.has(u) ? 0 : 1);
      if (s < score) best = u, score = s;
    }
    if (best !== p.e[0]) moved++;
    p.e[0] = best;
    loads.set(best, (loads.get(best) ?? 0) + 1);
  }
  return { ctl, pcm, fm: fm.map((ev) => ev.filter((e) => !dropped.has(e))), total, loopTick, preroll: pre, moved, dropped: dropped.size };
}
