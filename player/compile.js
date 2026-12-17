// Preview compilation for the tracker: song JSON to an IT module or a PSID, and sample defs to
// itwriter samples. Browser-safe (the page, the preview worker and Node tests load it).
//
// Two modes:
//   public  the site's own songs, as the player has always built them: synth specs, same-site
//           `file` samples fetched from options.fetchBase, raw samples; the SID driver is
//           fetched from <fetchBase>sid/<file>. Mirrors tools/json2it.js and tools/json2sid.js.
//           A ?song= URL can name any JSON, so synthesized sample data has a generous bound.
//   hosted  untrusted songs: admitSong first, then synth specs and verified assets only
//           (tools/hosted/resolve.js); the SID driver comes from options.sidDriver.
import itwriter from '../vendor/itwriter/index.js';
import { synthesize, describeAllocation, describeSynthWork } from '../tools/synth.js';
import { readWav, readWavHeader } from '../tools/wav.js';
import { readBounded } from './read-bounded.js';
import { applySampleDef } from '../tools/sample-overrides.js';
import { assertSong, validateSong } from '../tools/validate-song.js';
import { compileSid, DRIVER_FILES } from '../tools/sid-compile.js';
import { admitSong, MAX_SYNTH_WORK_OPS, MAX_SYNTH_WORKING_BYTES16 } from '../tools/hosted/admit.js';
import { resolveHostedSample } from '../tools/hosted/resolve.js';
import { POLICY } from '../tools/hosted/policy.js';

/**
 * Public mode's bound on a song's sample data as 16-bit PCM: synthesized, `file` WAVs and `buffer`
 * samples together, counted once per sample as the module stores it (repository songs use under
 * 1 MB).
 */
export const PUBLIC_MAX_SAMPLE_BYTES16 = 64 * 1024 * 1024;
/** `file` samples public mode fetches at once. */
export const PUBLIC_SAMPLE_FETCHES = 4;
/**
 * The WAV bytes public mode fetches for a PCM budget: twice the budget (a 32-bit WAV is twice its
 * 16-bit size) and 64 KiB of headers and metadata. Bounds each response and a song's together.
 */
export const sampleFileByteLimit = (pcmLimit) => 2 * pcmLimit + 64 * 1024;
const FILES = Symbol('fetched sample files'); // compileSong's prefetched files, by URL

const message = (e) => e?.message ?? String(e);
const isSidSong = (json) => json !== null && typeof json === 'object' && json.sid !== undefined;
const defaultBase = () => (globalThis.location ? globalThis.location.origin + '/' : undefined);
const fetcher = (options) => options.fetch ?? globalThis.fetch;

// The 16-bit PCM bytes a synth spec allocates, from the spec alone; refused (as NaN or a
// negative count is) over the limit.
function synthUsage(spec, limit, { workLimit = MAX_SYNTH_WORK_OPS, workingLimit = MAX_SYNTH_WORKING_BYTES16 } = {}) {
  const { bytes16 } = describeAllocation(spec);
  if (!(bytes16 >= 0 && bytes16 <= limit)) throw new Error(`sample data is ${bytes16} bytes as 16-bit PCM (limit ${limit})`);
  const work = describeSynthWork(spec);
  if (!(work.workingBytes16 >= 0 && work.workingBytes16 <= workingLimit)) {
    throw new Error(`synth working buffer is ${work.workingBytes16} bytes as 16-bit PCM (limit ${workingLimit})`);
  }
  if (!(work.ops >= 0 && work.ops <= workLimit)) {
    throw new Error(`synth work is ${Math.round(work.ops)} ops (limit ${workLimit})`);
  }
  return { bytes16, ops: work.ops };
}
function synthBytes16(spec, limit, opts) { return synthUsage(spec, limit, opts).bytes16; }

// A `buffer` sample comes from code: an AudioBuffer (or the like) with 1 or 2 channels. Song JSON
// cannot carry one (it has no getChannelData), so a serialized object is refused here, before
// itwriter would size an array by its numberOfChannels.
function bufferBytes16(b, limit) {
  if (!(b !== null && typeof b === 'object' && typeof b.getChannelData === 'function' &&
    (b.numberOfChannels === 1 || b.numberOfChannels === 2) && Number.isSafeInteger(b.length) && b.length > 0 &&
    Number.isFinite(b.sampleRate) && b.sampleRate > 0)) {
    throw new Error('buffer must be an AudioBuffer with 1 or 2 channels (song JSON cannot carry one)');
  }
  const bytes16 = b.length * b.numberOfChannels * 2;
  if (!(bytes16 <= limit)) throw new Error(`sample data is ${bytes16} bytes as 16-bit PCM (limit ${limit})`);
  return bytes16;
}
// The buffer's channels as an ordinary sample, so the writer never reads the buffer itself.
function bufferSample(def, limit) {
  const b = def.buffer;
  bufferBytes16(b, limit);
  const channels = [];
  for (let c = 0; c < b.numberOfChannels; c++) {
    const data = b.getChannelData(c);
    if (!(ArrayBuffer.isView(data) && data.length === b.length)) throw new Error(`buffer channel ${c} is not ${b.length} frames`);
    channels.push(data);
  }
  const { buffer, ...rest } = def;
  return applySampleDef({ ...rest, samplerate: b.sampleRate, channels }, def);
}

// Sample paths are site-relative; never let a song JSON point at another host.
function sampleUrl(def, options) {
  const base = new URL(options.fetchBase ?? defaultBase());
  const url = new URL(def.file.replace(/^\/+/, ''), base);
  if (url.origin !== base.origin) throw new Error(`sample outside this site: ${def.file}`);
  return url.href;
}
// A sample's key in a public-mode cache: the def's JSON, with a file's resolved URL (the same
// relative name under another fetchBase is another file). A buffer sample is never cached: its
// JSON leaves out its PCM.
function cacheKey(def, options) {
  if (!options.cache || def.buffer !== undefined) return undefined;
  return typeof def.file === 'string' ? JSON.stringify([sampleUrl(def, options), def]) : JSON.stringify(def);
}

// A `file` sample's bytes and WAV header, the body read up to `limit` bytes (and off `pool`).
async function fetchSampleFile(href, def, options, { limit, pool, signal, at = '' }) {
  const resp = await fetcher(options)(href, signal ? { signal } : undefined);
  if (!resp.ok) throw new Error(`fetch failed: ${def.file}`);
  let bytes;
  try { bytes = await readBounded(resp, limit, def.file, pool); } catch (e) { throw new Error(at + message(e)); }
  return { bytes, head: readWavHeader(bytes) };
}

// Public mode's `file` samples for one song, fetched before any is decoded: each distinct URL
// once, PUBLIC_SAMPLE_FETCHES at a time, every body bounded while it streams (all of them together
// by sampleFileByteLimit), and each WAV header counted against the PCM budget, once per sample
// that uses it, as soon as it arrives. Over budget, no further fetch starts and the rest are
// aborted. `used` is what the song's other samples take. Returns { byUrl: Map(url -> { bytes,
// head }), cached: Map(cache key -> sample) }: the cached samples it counted, which the song
// then uses whatever the shared cache holds by then.
async function fetchSongFiles(samples, options, limit, used) {
  const users = new Map(), cached = new Map(); // url -> sample indexes; key -> cached sample
  samples.forEach((def, i) => {
    if (typeof def?.file !== 'string') return;
    const key = cacheKey(def, options);
    if (key !== undefined && options.cache.has(key)) {
      const s = options.cache.get(key);
      cached.set(key, s);
      used += s.channels[0].length * s.channels.length * 2;
      return;
    }
    const href = sampleUrl(def, options);
    if (!users.has(href)) users.set(href, []);
    users.get(href).push(i);
  });
  const over = (at, what) => new Error(`${at}${what} brings the sample data to ${used} bytes as 16-bit PCM (limit ${limit} in the public player)`);
  if (!(used <= limit)) throw over('samples: ', 'the cache');
  const files = new Map(), queue = [...users];
  const fileLimit = sampleFileByteLimit(limit);
  const pool = { left: fileLimit, limit: fileLimit, what: 'sample files' };
  const abort = typeof AbortController === 'function' ? new AbortController() : null;
  let failed = false;
  const work = async () => {
    while (!failed && queue.length) {
      const [href, slots] = queue.shift();
      const def = samples[slots[0]];
      try {
        const file = await fetchSampleFile(href, def, options, { limit: fileLimit, pool, signal: abort?.signal, at: `samples[${slots[0]}]: ` });
        if (failed) return;
        const bytes16 = file.head.frames * file.head.channels * 2;
        for (const i of slots) {
          used += bytes16;
          if (!(used <= limit)) throw over(`samples[${i}]: `, def.file);
        }
        files.set(href, file);
      } catch (e) {
        if (!failed) { failed = true; abort?.abort(); }
        throw e;
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(PUBLIC_SAMPLE_FETCHES, queue.length) }, work));
  return { byUrl: files, cached };
}

/**
 * Resolve one song sample definition to an itwriter sample.
 * options: { mode: 'public'|'hosted', assets, fetchBase, policy, cache, fetch }.
 * public: synth, a same-site `file` (relative to fetchBase, default the page's origin), an
 * AudioBuffer `buffer` from code, or a raw sample; synth, file and buffer data are each bounded
 * by maxSampleBytes16 (PUBLIC_MAX_SAMPLE_BYTES16), a file's body while it is read and its PCM
 * from the WAV header before it is decoded. `cache` (a Map keyed by the def's JSON and a file's
 * URL) reuses earlier results; buffer samples are not cached.
 * hosted: synth and verified assets only; a synth def or an asset whose PCM would exceed
 * policy.maxSampleBytes16 on its own is refused before anything is synthesized or decoded.
 */
export async function resolvePreviewSample(def, options = {}) {
  const { mode = 'public' } = options;
  if (mode === 'hosted') return resolveHosted(def, options);
  if (mode !== 'public') throw new Error(`unknown preview mode: ${mode}`);
  const key = cacheKey(def, options), files = options[FILES];
  if (files && typeof def.file === 'string') { // compileSong counted exactly these
    if (files.cached.has(key)) return files.cached.get(key);
  } else if (key !== undefined && options.cache.has(key)) return options.cache.get(key);
  const limit = options.maxSampleBytes16 ?? PUBLIC_MAX_SAMPLE_BYTES16;
  let s;
  if (def.synth) {
    synthBytes16(def.synth, limit);
    s = applySampleDef({ name: def.name, ...synthesize(def.synth) }, def);
  } else if (def.file) {
    const href = sampleUrl(def, options);
    const file = files?.byUrl.get(href) ?? await fetchSampleFile(href, def, options, { limit: sampleFileByteLimit(limit) });
    const bytes16 = file.head.frames * file.head.channels * 2;
    if (!(bytes16 <= limit)) throw new Error(`${def.file} is ${bytes16} bytes as 16-bit PCM (limit ${limit})`);
    file.wav ??= readWav(file.bytes); // decoded once per URL in a song
    s = applySampleDef({ name: def.file.split('/').pop(), ...file.wav }, def);
  } else if (def.buffer !== undefined) {
    s = bufferSample(def, limit);
  } else {
    s = applySampleDef({ ...def }, def); // raw itwriter sample
  }
  if (key !== undefined) options.cache.set(key, s);
  return s;
}

async function resolveHosted(def, { assets = {}, policy = POLICY }) {
  if (def !== null && typeof def === 'object' && def.synth !== undefined) synthBytes16(def.synth, policy.maxSampleBytes16);
  else if (def !== null && typeof def === 'object' && typeof def.asset === 'string' && Object.hasOwn(assets, def.asset)) {
    // The entry's own size, before the bytes are hashed or decoded (the resolver checks the
    // WAV header against these fields).
    const { frames, channels } = assets[def.asset] ?? {};
    const bytes16 = frames * channels * 2;
    if (!(Number.isInteger(frames) && frames > 0 && (channels === 1 || channels === 2) && bytes16 <= policy.maxSampleBytes16))
      throw new Error(`asset ${JSON.stringify(def.asset)} is ${bytes16} bytes as 16-bit PCM (limit ${policy.maxSampleBytes16})`);
  }
  return resolveHostedSample(def, assets);
}

// A SID row lasts whole PAL frames (sid/FORMAT.md, Speed and funktempo): sid.speed, or the IT
// speed and tempo rounded, or with funktempo alternating so two rows take round(2 x exact).
// The same rule as sidRowSeconds in tools/analysis-core.js (which does not export it); the
// tests pin the two together.
const PAL_FPS = 985248 / 19656;
function sidRowSeconds(sid, speed, bpm, row) {
  const exact = (speed * 125) / bpm, frame = (f) => Math.min(255, Math.max(2, f));
  const pair = Math.round(2 * exact);
  const frames = sid.speed ?? (sid.funktempo ? frame(row % 2 ? Math.floor(pair / 2) : Math.ceil(pair / 2)) : frame(Math.round(exact)));
  return frames / PAL_FPS;
}

/**
 * The duration of a validated song, timed as tools/analysis-core.js times it: the order list
 * played once (jumps not followed, no tempo slides), speed (Axx) and tempo (Txx) taken only from
 * rows playback reaches (not after a B or C on their pattern, nor in the orders a forward B
 * passes over or before the row a C enters). A SID song's rows are whole PAL frames, and with
 * sid.speed every row is that many frames: A and T change nothing, as in the compiler. It reads
 * each pattern's commands once and then walks the order list, so a long public song stays
 * cheap: the full analysis simulates every channel and can take longer than the preview worker
 * allows.
 */
export function estimateSeconds(json) {
  const sid = json.sid || null, fixed = Boolean(sid?.speed), len = json.order.length;
  const commands = new Map(); // pattern -> Map(row -> [fx] in channel order): A, T, B and C
  const patternCommands = (i) => {
    if (!commands.has(i)) {
      const rows = new Map();
      for (const ch of json.patterns[i].channels) for (const [r, ev] of Object.entries(ch)) {
        if (!'ATBC'.includes(ev?.fx?.[0] || '_')) continue;
        const row = Number(r);
        if (!rows.has(row)) rows.set(row, []);
        rows.get(row).push(ev.fx);
      }
      commands.set(i, rows);
    }
    return commands.get(i);
  };
  let bpm = json.bpm ?? 120, speed = sid?.speed ?? json.ticks ?? 6, seconds = 0;
  let next = { order: 0, row: 0 }; // where playback goes on
  for (const [oi, i] of json.order.entries()) {
    const rows = patternCommands(i);
    for (let row = 0; row < json.patterns[i].rows; row++) {
      // Flow as IT resolves it: the rightmost B picks the order, a C the row (row 0 for SID).
      let to = null, c = null;
      for (const fx of oi === next.order && row >= next.row ? rows.get(row) ?? [] : []) {
        const n = parseInt(fx.slice(1), 16);
        if (fx[0] === 'A') { if (n && !fixed) speed = n; }
        else if (fx[0] === 'T') { if (n >= 32 && !fixed) bpm = n; }
        else if (fx[0] === 'B') { if (!sid || n < len) to = n; } // the SID compiler drops a B to no such order
        else c = fx;
      }
      if (to !== null || c !== null) {
        const order = to > oi && to < len ? to : oi + 1, at = c && !sid ? parseInt(c.slice(1), 16) || 0 : 0;
        // a break past the destination pattern's end goes to its row 0
        next = { order, row: at < (json.patterns[json.order[order]]?.rows ?? 0) ? at : 0 };
      }
      seconds += sid ? sidRowSeconds(sid, speed, bpm, row) : speed * 2.5 / bpm;
    }
    if (next.order === oi) next = { order: oi + 1, row: 0 }; // played to its end
  }
  return +seconds.toFixed(3);
}

// The SID driver source, fetched once per site (public mode).
const drivers = new Map();
function publicDriver(options) {
  const base = new URL('sid/', options.fetchBase ?? defaultBase()).href;
  if (!drivers.has(base)) {
    const text = Promise.all(DRIVER_FILES.map(async (f) => {
      const url = new URL(f, base).href;
      const res = await fetcher(options)(url);
      if (!res.ok) throw new Error(`${url}: HTTP ${res.status}`);
      return res.text();
    })).then((parts) => parts.join('\n'));
    drivers.set(base, text);
    text.catch(() => drivers.delete(base)); // a failed fetch is retried next time
  }
  return drivers.get(base);
}

/**
 * Hosted admission (admitSong) for the tracker, which opens a refused song for repair when the
 * pattern view can still show it: `showable` is whether the song passes validateSong, that is,
 * is song JSON at all. options: { assets, policy, rate }. Returns { ok, errors, showable, seconds }.
 */
export function hostedAdmission(json, { assets = {}, policy = POLICY, rate = 48000 } = {}) {
  const r = admitSong(json, { assets, policy, rate });
  if (r.ok) return { ok: true, errors: [], showable: true, seconds: r.seconds };
  let showable;
  try { showable = validateSong(json, { sid: isSidSong(json) }).length === 0; } catch { showable = false; }
  return { ok: false, errors: r.errors, showable, seconds: null };
}

/**
 * Compile a song for preview. options: { mode: 'public'|'hosted', assets, policy, rate,
 * fetchBase, cache, fetch, sidDriver, maxSampleBytes16 }. Hosted mode runs admitSong first;
 * public mode bounds the song's synth, file and buffer sample data together by maxSampleBytes16
 * (PUBLIC_MAX_SAMPLE_BYTES16), fetching files as fetchSongFiles describes.
 * Returns { ok, errors, it: Uint8Array|null, sid: { psid, org, orderMap, stats, warnings }|null,
 * seconds, admission }, seconds being the duration estimate (admission's when hosted,
 * estimateSeconds's in public mode; null when unknown) and admission hostedAdmission's { ok, errors, showable }
 * (hosted only); failures are reported in `errors`, never thrown. Unlike
 * buildHosted's `sid` (the PSID file bytes), `sid` here is an object; the file is `sid.psid`.
 */
export async function compileSong(json, options = {}) {
  const { mode = 'public', policy = POLICY } = options;
  const errors = [];
  const out = { ok: false, errors, it: null, sid: null, seconds: null };
  const fail = (...list) => {
    errors.push(...list);
    if (out.admission && out.admission.ok) out.admission = { ok: false, errors: [...errors], showable: out.admission.showable };
    return out;
  };
  if (mode !== 'public' && mode !== 'hosted') return fail(`unknown preview mode: ${mode}`);
  const hosted = mode === 'hosted';
  if (hosted) {
    const admission = hostedAdmission(json, { assets: options.assets ?? {}, policy, rate: options.rate ?? 48000 });
    out.admission = { ok: admission.ok, errors: [...admission.errors], showable: admission.showable };
    if (!admission.ok) { for (const e of admission.errors) errors.push(e); return fail(); }
    out.seconds = admission.seconds;
  }
  try {
    if (isSidSong(json)) {
      const driver = hosted ? options.sidDriver : await publicDriver(options);
      if (typeof driver !== 'string') return fail('SID songs need the driver source (options.sidDriver)');
      const r = compileSid(json, { driver }); // compileSid validates
      if (hosted && !(r.psid.length <= policy.maxSidBytes)) return fail(`SID data is ${r.psid.length} bytes (limit ${policy.maxSidBytes})`);
      out.sid = { psid: r.psid, org: r.org, orderMap: r.orderMap, stats: r.stats, warnings: r.warnings };
      if (!hosted) out.seconds = estimateSeconds(json);
    } else {
      // Validates like tools/json2it.js (before and after sample resolution): itwriter would
      // silently drop or coerce what the CLI rejects, such as an event below the last row.
      assertSong(json);
      let resolveOptions = options;
      if (!hosted) { // the whole song's sample data and synth work, before anything is synthesized, fetched or decoded
        const limit = options.maxSampleBytes16 ?? PUBLIC_MAX_SAMPLE_BYTES16;
        let total = 0, totalOps = 0;
        json.samples.forEach((def, i) => {
          try {
            if (def?.synth !== undefined) {
              const u = synthUsage(def.synth, limit);
              total += u.bytes16;
              totalOps += u.ops;
            } else if (def?.buffer !== undefined) total += bufferBytes16(def.buffer, limit);
          } catch (e) { throw new Error(`samples[${i}]: ${message(e)}`); }
        });
        if (!(total <= limit)) return fail(`samples: ${total} bytes of sample data as 16-bit PCM (limit ${limit} in the public player)`);
        if (!(totalOps <= MAX_SYNTH_WORK_OPS)) return fail(`samples: synth work is ${Math.round(totalOps)} ops (limit ${MAX_SYNTH_WORK_OPS})`);
        resolveOptions = { ...options, [FILES]: await fetchSongFiles(json.samples, options, limit, total) };
      }
      const samples = await Promise.all((json.samples || []).map((def) => resolvePreviewSample(def, resolveOptions)));
      const resolved = { ...json, samples };
      if (hosted) { const e = validateSong(resolved); if (e.length) return fail(...e); }
      else assertSong(resolved);
      out.it = new Uint8Array(itwriter(resolved));
      if (!hosted) out.seconds = estimateSeconds(json);
    }
  } catch (e) {
    return fail(message(e));
  }
  out.ok = true;
  return out;
}

/** The PRG (load address + code) inside a PSID: everything from the header's data offset. */
export function prgFromPsid(psid) {
  const dataOffset = (psid[6] << 8) | psid[7];
  return psid.slice(dataOffset);
}

/**
 * The worker protocol: { id, op: 'compile'|'sample'|'admit', json?, def?, options } →
 * { id, ok, errors, it?, sid?, admission?, sample?, showable? }; 'admit' is hostedAdmission alone.
 * ctx.cache is the worker's public-mode sample cache.
 */
export async function handlePreviewMessage({ id, op, json, def, options = {} }, ctx = {}) {
  try {
    if (op === 'compile') {
      const r = await compileSong(json, { ...options, cache: options.mode === 'hosted' ? undefined : ctx.cache });
      const reply = { id, ok: r.ok, errors: r.errors, seconds: r.seconds };
      if (r.it) reply.it = r.it;
      if (r.sid) reply.sid = r.sid;
      if (r.admission) reply.admission = r.admission;
      return reply;
    }
    if (op === 'admit') {
      const a = hostedAdmission(json, options);
      return { id, ok: a.ok, errors: a.errors, showable: a.showable };
    }
    if (op === 'sample') {
      const s = await resolvePreviewSample(def, { ...options, cache: options.mode === 'hosted' ? undefined : ctx.cache });
      // Fresh typed arrays, so transferring them never detaches a cached sample.
      return { id, ok: true, errors: [], sample: { ...s, channels: s.channels.map((c) => Float32Array.from(c)) } };
    }
    return { id, ok: false, errors: [`unknown preview op: ${op}`] };
  } catch (e) {
    return { id, ok: false, errors: [message(e)] };
  }
}

/** The buffers a reply transfers instead of copying. */
export function previewTransfer(reply) {
  const list = [];
  if (reply.it) list.push(reply.it.buffer);
  if (reply.sid) list.push(reply.sid.psid.buffer);
  if (reply.sample) for (const c of reply.sample.channels) if (ArrayBuffer.isView(c)) list.push(c.buffer);
  return list;
}
