// Opening a module for editing in the tracker: what kind of module a file is, whether an
// Impulse Tracker module converts to a song the page can keep (the size rule), and the
// conversion itself, run in a worker (player/convert-worker.js) so a large or hostile module
// never blocks the page. Browser-safe; Node tests load it too.
//
// Why a worker rather than chunked work on the page: the conversion (tools/it2json-core.js) is
// one synchronous pass (parse, decode IT214/IT215 samples, map every cell, validate) whose
// slowest parts are tight loops over one sample or one pattern; chunking it would mean
// restructuring the converter the command line shares. A worker runs it unchanged, keeps the
// page responsive, and can be terminated: each conversion gets its own worker, stopped after
// CONVERT_TIMEOUT_MS or when a newer load supersedes it, which also frees its memory.
//
// The size rule. A converted song keeps its samples as float PCM in the JSON, one value per
// line in what ⬇ json writes (JSON.stringify(song, null, 1)): about 14.4 bytes a value in the
// demos (14.1 to 15.2), but never less than 8 (a "0" on its own line) and at most 18; silence
// and quiet samples take fewer. The page reopens song files of at most MAX_SONG_JSON_BYTES
// (player/read-bounded.js). From the module's headers (itLayout: sample frames and packed
// pattern bytes, nothing decoded) the page refuses up front only what certainly cannot fit: a
// module whose sample values alone, at 8 bytes each, are over the limit. Everything else may
// convert, with the size shown as an estimate; the worker then measures the song it made
// exactly and refuses one over the limit, with the numbers, so no song the page cannot reopen
// reaches the editor. The compiler's sample budget (PUBLIC_MAX_SAMPLE_BYTES16, 16-bit PCM) is
// checked from the headers too, though the JSON limit binds first.
import { itLayout, convertIt } from '../tools/it2json-core.js';

/** Bytes of saved song JSON per sample value: the estimate, and the least a value takes. */
export const VALUE_BYTES_ESTIMATE = 14;
export const VALUE_BYTES_MIN = 8;
/** Bytes of saved song JSON per packed pattern byte, as estimated (about 65 per cell). */
export const PATTERN_BYTES_ESTIMATE = 16;
/** A conversion running longer than this is stopped. */
export const CONVERT_TIMEOUT_MS = 30_000;
/** At most this many report items are listed; the rest are counted. */
export const MAX_REPORT_ITEMS = 200;

const mib = (bytes) => +(bytes / (1024 * 1024)).toFixed(2);
const text = (bytes, at, n) => String.fromCharCode(...bytes.subarray(at, at + n));

/**
 * The module's format from its first bytes (the name only breaks a tie): 'it', 'xm', 's3m',
 * 'sid', 'mod' or 'unknown', and its name for people.
 */
export function moduleKind(buf, name = '') {
  const bytes = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
  if (text(bytes, 0, 4) === 'IMPM') return { kind: 'it', label: 'Impulse Tracker (.it)' };
  if (/^[PR]SID$/.test(text(bytes, 0, 4)) || /\.sid$/i.test(name)) return { kind: 'sid', label: 'C64 SID (.sid)' };
  if (text(bytes, 0, 17) === 'Extended Module: ') return { kind: 'xm', label: 'FastTracker II (.xm)' };
  if (text(bytes, 0x2C, 4) === 'SCRM') return { kind: 's3m', label: 'Scream Tracker 3 (.s3m)' };
  if (/^(?:M\.K\.|M!K!|FLT[48]|\d\dCH|\dCHN)$/.test(text(bytes, 1080, 4)) || /\.mod$/i.test(name)) return { kind: 'mod', label: 'ProTracker (.mod)' };
  if (/\.it$/i.test(name)) return { kind: 'it', label: 'Impulse Tracker (.it)' }; // refused by the converter with the reason
  return { kind: 'unknown', label: 'a format the converter does not read' };
}

/**
 * Whether an IT module may convert to a song the page can save and reopen. limits: { jsonLimit,
 * sampleBudget } (bytes of song JSON; bytes of 16-bit PCM). Returns { ok, reason, layout,
 * estimate, minimum, maxFrames }: ok is false only when the song certainly could not be kept
 * (its `minimum` size is over jsonLimit) or the headers fail; reason ("not converted: …" with the
 * numbers, or "cannot be converted: …") follows the module's name in the page's message.
 * `estimate` is the likely size, which may be over jsonLimit while ok (the worker measures).
 * maxFrames is the most sample frames a song within jsonLimit can hold, the decoder's limit.
 * Reads headers only, so it is cheap on any file.
 */
export function planItEdit(buf, { jsonLimit, sampleBudget }) {
  const maxFrames = Math.floor(jsonLimit / VALUE_BYTES_MIN);
  let layout;
  try {
    layout = itLayout(buf);
  } catch (e) {
    return { ok: false, reason: `cannot be converted: ${e?.message ?? e}`, layout: null, estimate: null, minimum: null, maxFrames };
  }
  const estimate = layout.frames * VALUE_BYTES_ESTIMATE + layout.packedBytes * PATTERN_BYTES_ESTIMATE + 4096;
  // Every value adds at least VALUE_BYTES_MIN; patterns may add nothing (repeated cells are dropped).
  const minimum = layout.frames * VALUE_BYTES_MIN;
  const bytes16 = layout.frames * 2;
  const reasons = [];
  if (minimum > jsonLimit) {
    reasons.push(`as a song it would be at least ${mib(minimum)} MiB of JSON (${layout.frames} sample values at no ` +
      `fewer than ${VALUE_BYTES_MIN} bytes each), over the ${mib(jsonLimit)} MiB a song file can have here, so it could ` +
      'not be saved and opened again');
  }
  if (bytes16 > sampleBudget) {
    reasons.push(`its ${bytes16} bytes of sample data as 16-bit PCM are over the ${sampleBudget} bytes the page's compiler builds`);
  }
  if (reasons.length) return { ok: false, reason: `not converted: ${reasons.join('; and ')}.`, layout, estimate, minimum, maxFrames };
  return { ok: true, reason: '', layout, estimate, minimum, maxFrames };
}

const utf8Length = (s) => new TextEncoder().encode(s).length;

/**
 * The worker protocol: { id, op: 'convert', bytes, options: { jsonLimit, sampleBudget } } ->
 * { id, ok, errors, song?, report?, jsonBytes? }. The song is measured as ⬇ json writes it
 * (player/tracker.js songFileText); one over jsonLimit is refused. Never throws.
 */
export function handleConvertMessage({ id, op, bytes, options = {} } = {}) {
  try {
    if (op !== 'convert') return { id, ok: false, errors: [`unknown converter op: ${op}`] };
    const plan = planItEdit(bytes, options);
    if (!plan.ok) return { id, ok: false, errors: [plan.reason] };
    const { song, report } = convertIt(bytes, { maxSampleFrames: plan.maxFrames });
    const jsonBytes = utf8Length(JSON.stringify(song, null, 1));
    if (jsonBytes > options.jsonLimit) {
      return { id, ok: false, errors: [`not converted: the song came to ${mib(jsonBytes)} MiB of JSON (${jsonBytes} bytes), ` +
        `over the ${mib(options.jsonLimit)} MiB a song file can have here, so it could not be saved and opened again.`] };
    }
    return { id, ok: true, errors: [], song, report, jsonBytes }; // posting copies only what the JSON holds
  } catch (e) {
    return { id, ok: false, errors: [`cannot be converted: ${e?.message ?? e}`] };
  }
}

const moduleWorker = (url, options) => new Worker(url, options);

/**
 * createModuleConverter({ timeoutMs, workerUrl, createWorker }) -> { convert, dispose }.
 * convert(buf, options) -> { promise, cancel }: the module's bytes are copied to a worker of
 * their own; the promise resolves (never rejects) to handleConvertMessage's reply, or to
 * { ok: false, errors } when the worker cannot start, fails, times out or is cancelled
 * (cancelled: true). Either way the worker is terminated. dispose() cancels every conversion.
 * createWorker(url, { type: 'module' }) is injectable for tests.
 */
export function createModuleConverter({ timeoutMs = CONVERT_TIMEOUT_MS, workerUrl, createWorker = moduleWorker } = {}) {
  const url = workerUrl ?? new URL('./convert-worker.js', import.meta.url);
  const live = new Set();
  let nextId = 1;
  function convert(buf, options = {}) {
    const id = nextId++;
    let worker = null, timer = 0, done = false, finish;
    const promise = new Promise((resolve) => {
      finish = (reply) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        live.delete(job);
        if (worker) {
          worker.onmessage = worker.onerror = worker.onmessageerror = null;
          worker.terminate();
          worker = null;
        }
        resolve(reply);
      };
    });
    const fail = (message, extra = {}) => finish({ id, ok: false, errors: [message], ...extra });
    const job = { promise, cancel: () => fail('conversion cancelled', { cancelled: true }) };
    live.add(job);
    try {
      worker = createWorker(url, { type: 'module' });
    } catch (e) {
      fail(`the converter could not start: ${e?.message ?? e}`);
      return job;
    }
    worker.onmessage = ({ data }) => {
      if (data?.id !== id) return;
      finish(data.ok ? data : { id, ok: false, errors: Array.isArray(data.errors) && data.errors.length ? data.errors : ['the conversion failed'] });
    };
    worker.onerror = (e) => { e?.preventDefault?.(); fail(`the converter failed: ${e?.message || 'it ran out of memory or stopped'}`); };
    worker.onmessageerror = () => fail('the converter sent an unreadable reply');
    timer = setTimeout(() => fail(`the conversion took longer than ${timeoutMs / 1000} s and was stopped`), timeoutMs);
    try {
      const bytes = (buf instanceof Uint8Array ? buf : new Uint8Array(buf)).slice(); // the page keeps its module
      worker.postMessage({ id, op: 'convert', bytes, options }, [bytes.buffer]);
    } catch (e) {
      fail(`the module could not be sent to the converter: ${e?.message ?? e}`);
    }
    return job;
  }
  return { convert, dispose() { for (const job of [...live]) job.cancel(); } };
}

/** The report items to list: at most MAX_REPORT_ITEMS, then one line counting the rest. */
export function reportLines(report) {
  if (report.length <= MAX_REPORT_ITEMS) return [...report];
  return [...report.slice(0, MAX_REPORT_ITEMS), `… and ${report.length - MAX_REPORT_ITEMS} more`];
}
