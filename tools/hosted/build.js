// The hosted build: admit an untrusted song, build its module and render it within the policy's
// bounds. Browser-safe: SID songs get their driver source and their renderer from the host
// (options.sidDriver, options.renderSid); tools/hosted-build-cli.js passes Node ones.
import itwriter from '../../vendor/itwriter/index.js';
import { validateSong } from '../validate-song.js';
import { compileSid } from '../sid-compile.js';
import { renderModule, globalEveryTick } from '../render-core.js';
import { admitSong } from './admit.js';
import { resolveHostedSamples } from './resolve.js';
import { POLICY } from './policy.js';
import { manifestOf } from './adaptive.js';
import { validateRecipe, renderRoute, renderLoop, ringOutCheck, withEmptyRows, loopErrors } from './route.js';

const SILENT_DBFS = -60;
const MODELS = ['6581', '8580'];
const dbfs = (v) => (v > 0 ? 20 * Math.log10(v) : -Infinity);
const message = (e) => e?.message ?? String(e);

/**
 * Builds a song for the hosted studio. IT songs: admit → resolve samples → itwriter → render
 * with libopenmpt for at most policy.maxAudioSeconds + 2 seconds and policy.maxRenderWallMs.
 * SID songs (a `sid` object): admit → compileSid with options.sidDriver → render through
 * options.renderSid(psid, org, { seconds, model, rate, deadlineMs }).
 *
 * `recipe` (validateRecipe in ./route.js, after admission and before building) says
 * what the render is. None, or { id: 'default-v1' }: the song played once, as before.
 * { id: 'route-v1', rate, steps, ending, tailSeconds }: renderRoute on the module and its manifest;
 * { id: 'loop-v1', rate }: renderLoop. Both are for adaptive IT songs and render at the recipe's
 * rate, which `rate` must equal. Their music must end within policy.maxAudioSeconds (a ring-out
 * tail comes after it); they render for at most that + tailSeconds + 2 seconds. A route that ends
 * with a tail (ring-out, fade) takes ringOutCheck's path: a route ending the order list without a
 * jump plays on into empty rows appended to the song (withEmptyRows), any other has its last row
 * held; a ring-out ringOutCheck blocks (a retrigger, arpeggio, tremor or slide on a channel still
 * sounding) is refused before building, naming the effects, and its notes are render.notes. A
 * seamless loop whose intro never ends by itself (loopErrors) is refused before building too.
 *
 * Returns { ok, errors, it | sid, manifest, render, admission, lint: { warnings, limitations } },
 * where `it` and `sid` are the file bytes (Uint8Array): `sid` is the whole PSID file, not the
 * { psid, org, ... } object that player/compile.js's compileSong calls `sid`. `manifest` is
 * manifestOf(song), the .cozy.json sidecar, for an admitted adaptive IT song (null otherwise).
 * `lint.warnings` is the admission analysis's warnings, then for a SID song what compileSid
 * warns about, one { order: null, pattern: null, row: null, code: 'sid-compile', message, count }
 * per message (json2sid prints the same list).
 * `render` holds the stats (rate, frames, seconds, truncated, timedOut, peak, rms, peakDbfs,
 * rmsDbfs, clipped; railHits and model for SID; endFrame, tailFrames, heldEffects, tailPath, notes,
 * switches and, for loop-seam, loop for a route; loop for a seamless loop) and the PCM (left, right), or null
 * when the build stopped before rendering or `render` is false. A render that is truncated, timed
 * out, silent (peak below -60 dBFS) or clipped makes ok false.
 */
export async function buildHosted(song, { assets = {}, policy = POLICY, render = true, rate = 48000, model, sidDriver, renderSid, recipe } = {}) {
  const sid = song !== null && typeof song === 'object' && !Array.isArray(song) && song.sid !== undefined;
  const errors = [];
  const out = { ok: false, errors, ...(sid ? { sid: null } : { it: null }), manifest: null, render: null, admission: null, lint: { warnings: [], limitations: [] } };
  const done = () => { out.ok = errors.length === 0; return out; };

  if (!policy.renderRates.includes(rate)) {
    errors.push(`render rate ${rate} is not one of ${policy.renderRates.join(', ')} Hz`);
    return done();
  }
  if (sid) {
    const sidModel = song.sid !== null && typeof song.sid === 'object' && !Array.isArray(song.sid) ? song.sid.model : undefined;
    const where = model == null ? 'sid.model' : 'model';
    model ??= sidModel ?? '6581';
    // Only a string or a number is converted: an object's toString may not be callable.
    if (typeof model !== 'string' && typeof model !== 'number') {
      errors.push(`${where}: expected "6581" or "8580", not ${Array.isArray(model) ? 'an array' : typeof model}`);
      return done();
    }
    if (!MODELS.includes(String(model))) { errors.push(`SID model ${model} is not 6581 or 8580`); return done(); }
  }

  const admission = admitSong(song, { assets, policy, rate });
  out.admission = admission;
  if (admission.report) out.lint = { warnings: admission.report.warnings, limitations: admission.report.limitations };
  if (!admission.ok) { for (const e of admission.errors) errors.push(e); return done(); }

  if (!sid) out.manifest = manifestOf(song);
  let tail = null; // ringOutCheck for a route that ends with a tail
  if (recipe !== undefined) {
    for (const e of validateRecipe(recipe, out.manifest, policy)) errors.push(e);
    if (!errors.length && recipe.id !== 'default-v1') {
      if (sid) errors.push(`recipe ${recipe.id}: SID songs build default-v1 only`);
      else if (rate !== recipe.rate) errors.push(`recipe ${recipe.id}: renders at ${recipe.rate} Hz, not the requested rate ${rate} Hz`);
    }
    if (!errors.length && recipe.id === 'loop-v1') for (const e of loopErrors(song, out.manifest)) errors.push(`recipe loop-v1: ${e}`);
    if (!errors.length && recipe.id === 'route-v1' && recipe.ending !== 'loop-seam') {
      tail = ringOutCheck(song, out.manifest, recipe, { policy });
      if (recipe.ending === 'ring-out' && !tail.ok && !tail.blocking.length) for (const e of tail.notes) errors.push(e);
      else if (recipe.ending === 'ring-out' && !tail.ok) {
        const list = tail.blocking.map((b) => `${b.effect} on channel ${b.channel}${globalEveryTick('fx', b.effect) ? ' (global: it acts on every channel)' : ''}`).join(', ');
        errors.push(`ring-out: the route's last row (order ${tail.lastRow?.order}, row ${tail.lastRow?.row}) is held for the tail, and ${list} would keep running through it; ` +
          'end the last section on a row without them, end it on the order list\'s last order, or end with fade');
      }
    }
    if (errors.length) return done();
  }

  return sid ? buildSid(song, out, errors, done, { policy, render, rate, model: String(model), sidDriver, renderSid })
    : buildIt(song, out, errors, done, { assets, policy, render, rate, recipe: recipe?.id === 'default-v1' ? undefined : recipe, tail });
}

async function buildIt(song, out, errors, done, { assets, policy, render, rate, recipe, tail }) {
  let built;
  try {
    built = { ...song, samples: await resolveHostedSamples(song, assets) };
  } catch (e) {
    errors.push(`samples: ${message(e)}`);
    return done();
  }
  for (const e of validateSong(built)) errors.push(e);
  if (errors.length) return done();
  try {
    out.it = new Uint8Array(itwriter(built));
  } catch (e) {
    errors.push(`module: ${message(e)}`);
    return done();
  }
  if (!render) return done();
  if (recipe) return renderRecipe(built, out, errors, done, { policy, rate, recipe, tail });

  const maxFrames = (policy.maxAudioSeconds + 2) * rate;
  let r;
  try {
    r = await renderModule(out.it, { rate, maxFrames, deadlineMs: policy.maxRenderWallMs });
  } catch (e) {
    errors.push(`render: ${message(e)}`);
    return done();
  }
  out.render = { rate, frames: r.frames, seconds: r.frames / rate, truncated: r.truncated, timedOut: r.timedOut,
    peak: r.stats.peak, rms: r.stats.rms, peakDbfs: dbfs(r.stats.peak), rmsDbfs: dbfs(r.stats.rms), clipped: r.stats.clipped,
    left: r.left, right: r.right };
  if (r.truncated) errors.push(`the song plays longer than ${policy.maxAudioSeconds} seconds: libopenmpt was still playing after ${policy.maxAudioSeconds + 2} s`);
  judge(out.render, errors, policy);
  return done();
}

// A route-v1 or loop-v1 render of the built module (validated recipe, adaptive song; `built` is the
// song with its samples resolved, `tail` the route's ringOutCheck). The policy ceiling is judged on
// the music's end frame, not on `truncated`: a tail may run past it.
async function renderRecipe(built, out, errors, done, { policy, rate, recipe, tail }) {
  const route = recipe.id === 'route-v1';
  const tailSeconds = route && recipe.ending === 'ring-out' ? recipe.tailSeconds ?? 0 : 0;
  const maxFrames = Math.ceil((policy.maxAudioSeconds + tailSeconds + 2) * rate);
  const what = route ? 'route' : 'loop';
  let r;
  try {
    const opts = { rate, maxFrames, deadline: policy.maxRenderWallMs };
    let bytes = out.it;
    if (tail?.path === 'empty-rows') {
      // The same module with empty rows after its last order: the route's end flows into them.
      const extended = withEmptyRows(built, tailSeconds + 0.2);
      bytes = new Uint8Array(itwriter(extended.song));
      opts.emptyRowsFrom = extended.from;
    }
    r = route ? await renderRoute(bytes, out.manifest, recipe, opts) : await renderLoop(bytes, out.manifest, opts);
  } catch (e) {
    errors.push(`render: ${message(e)}`);
    return done();
  }
  out.render = { rate, frames: r.frames, seconds: r.frames / rate, truncated: r.truncated, timedOut: r.timedOut,
    peak: r.stats.peak, rms: r.stats.rms, peakDbfs: dbfs(r.stats.peak), rmsDbfs: dbfs(r.stats.rms), clipped: r.stats.clipped,
    ...(route ? { endFrame: r.stats.endFrame, tailFrames: r.stats.tailFrames, heldEffects: r.stats.heldEffects, tailPath: r.stats.tailPath,
      notes: tail?.notes ?? [], switches: r.stats.switches, ...(r.stats.loop ? { loop: r.stats.loop } : {}) } : { loop: r.loop }),
    left: r.left, right: r.right };
  const endFrame = route ? r.stats.endFrame : r.loop?.endFrame ?? null;
  if (endFrame === null) {
    if (!r.timedOut) errors.push(`the ${what} plays longer than ${policy.maxAudioSeconds} seconds: it had not ended after ${maxFrames / rate} s`);
  } else if (endFrame > policy.maxAudioSeconds * rate) {
    errors.push(`the ${what} plays ${+(endFrame / rate).toFixed(2)} seconds, longer than ${policy.maxAudioSeconds} seconds`);
  }
  judge(out.render, errors, policy);
  return done();
}

async function buildSid(song, out, errors, done, { policy, render, rate, model, sidDriver, renderSid }) {
  if (typeof sidDriver !== 'string') { errors.push('SID songs need the driver source (options.sidDriver)'); return done(); }
  let compiled;
  try {
    compiled = compileSid(song, { driver: sidDriver });
  } catch (e) {
    errors.push(`SID: ${message(e)}`);
    return done();
  }
  // What the compiler approximates or drops (json2sid prints the same): one entry per message.
  out.lint = { ...out.lint, warnings: [...out.lint.warnings,
    ...[...compiled.warnings].map(([m, count]) => ({ order: null, pattern: null, row: null, code: 'sid-compile', message: m, count }))] };
  if (!(compiled.psid.length <= policy.maxSidBytes)) {
    errors.push(`SID data is ${compiled.psid.length} bytes (limit ${policy.maxSidBytes})`);
    return done();
  }
  out.sid = compiled.psid;
  if (!render) return done();
  if (typeof renderSid !== 'function') { errors.push('rendering a SID song needs a renderer (options.renderSid)'); return done(); }

  const seconds = Math.min(out.admission.seconds + 2, policy.maxAudioSeconds + 2);
  let r;
  try {
    r = await renderSid(compiled.psid, compiled.org, { seconds, model, rate, deadlineMs: policy.maxRenderWallMs });
  } catch (e) {
    errors.push(`render: ${message(e)}`);
    return done();
  }
  // cRSID's PCM is clamped already, so clipping is the samples at the rails.
  let peak = 0, sumSq = 0;
  for (let i = 0; i < r.frames; i++) {
    const v = r.left[i], a = Math.abs(v);
    if (a > peak) peak = a;
    sumSq += v * v;
  }
  const rms = r.frames ? Math.sqrt(sumSq / r.frames) : 0;
  out.render = { rate, frames: r.frames, seconds: r.frames / rate, truncated: false, timedOut: r.timedOut,
    peak, rms, peakDbfs: dbfs(peak), rmsDbfs: dbfs(rms), clipped: r.railHits, railHits: r.railHits, model,
    left: r.left, right: r.right };
  judge(out.render, errors, policy);
  return done();
}

// The checks every render gets. A timed-out render is partial, so its silence says nothing.
function judge(render, errors, policy) {
  if (render.timedOut) errors.push(`the render took longer than ${policy.maxRenderWallMs} ms`);
  else if (render.peakDbfs < SILENT_DBFS) errors.push(`the render is silent: peak ${render.peakDbfs.toFixed(1)} dBFS, below ${SILENT_DBFS} dBFS`);
  if (render.clipped > 0) errors.push(`the render clipped ${render.clipped} samples`);
}
