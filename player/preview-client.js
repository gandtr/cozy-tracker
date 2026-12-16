// The page side of the preview worker (player/preview-worker.js): compile songs and resolve
// samples off the main thread. The worker gets one request at a time; the others wait here, so a
// request's timeoutMs runs from when it reaches the worker, not from when it was asked, and a
// request queued behind a slow one cannot time out for it. A request that runs past timeoutMs
// terminates the worker (a runaway synth spec or compile cannot hang the tab) and rejects; the
// requests waiting behind it go to a fresh worker. A worker that cannot be constructed fails the
// request that needed it; each later request tries a fresh one. dispose() is final: later calls
// reject.
// Browser-safe.

const moduleWorker = (url, options) => new Worker(url, options);

/**
 * createPreviewCompiler({ timeoutMs, workerUrl, createWorker }) -> { compile, admit, sample, dispose }.
 * compile(json, options) resolves to { ok, errors, it, sid, seconds, admission } (player/compile.js
 * compileSong); admit(json, options) to { ok, errors, showable } (hostedAdmission);
 * sample(def, options) resolves to the itwriter sample or rejects with the resolver's error.
 * createWorker(url, { type: 'module' }) is injectable for tests.
 */
export function createPreviewCompiler({ timeoutMs = 10_000, workerUrl, createWorker = moduleWorker } = {}) {
  const url = workerUrl ?? new URL('./preview-worker.js', import.meta.url);
  let worker = null, nextId = 1, disposed = false;
  let active = null;  // { id, msg, resolve, reject, timer }: the request the worker has
  const waiting = []; // requests not sent yet, oldest first

  // Drop the worker; the request it holds fails with `reason`.
  function stop(reason) {
    if (!worker) return;
    const w = worker;
    worker = null;
    w.onmessage = w.onerror = w.onmessageerror = null;
    w.terminate();
    const r = active;
    active = null;
    if (r) { clearTimeout(r.timer); r.reject(new Error(reason)); }
  }

  function start() {
    const w = createWorker(url, { type: 'module' });
    w.onmessage = ({ data }) => {
      const r = active;
      if (!r || data?.id !== r.id) return;
      clearTimeout(r.timer);
      active = null;
      r.resolve(data);
      pump();
    };
    w.onerror = (e) => {
      e?.preventDefault?.();
      stop(`preview worker failed: ${e?.message ?? 'error'}`);
      pump();
    };
    w.onmessageerror = () => { stop('preview worker sent an unreadable reply'); pump(); };
    return w;
  }

  // Send the oldest waiting request once the worker is free; its timer starts here.
  function pump() {
    while (!active && !disposed && waiting.length) {
      const r = waiting.shift();
      try {
        worker ??= start();
      } catch (e) { // the worker cannot be made: this request fails, the next one tries again
        r.reject(new Error(`preview worker could not start: ${e?.message ?? e}`));
        continue;
      }
      try {
        worker.postMessage({ id: r.id, ...r.msg });
      } catch (e) { // e.g. a DataCloneError: nothing reached the worker, which stays healthy
        r.reject(e);
        continue;
      }
      active = r;
      r.timer = setTimeout(() => {
        if (active !== r) return;
        stop(`preview ${r.msg.op} timed out after ${timeoutMs} ms`);
        pump();
      }, timeoutMs);
    }
  }

  function request(msg) {
    if (disposed) return Promise.reject(new Error('preview compiler disposed'));
    return new Promise((resolve, reject) => {
      const r = { id: nextId++, msg, resolve, reject, timer: null };
      if (active) {
        // The worker is busy: keep the request as it is now, the copy postMessage would make,
        // so a song edited while it waits is compiled as it was asked for.
        try { r.msg = structuredClone(msg); } catch (e) { reject(e); return; }
      }
      waiting.push(r);
      pump();
    });
  }

  return {
    async compile(json, options = {}) {
      const r = await request({ op: 'compile', json, options });
      return { ok: r.ok, errors: r.errors, it: r.it ?? null, sid: r.sid ?? null, seconds: r.seconds ?? null, admission: r.admission ?? null };
    },
    async admit(json, options = {}) {
      const r = await request({ op: 'admit', json, options });
      return { ok: r.ok, errors: r.errors, showable: r.showable ?? false };
    },
    async sample(def, options = {}) {
      const r = await request({ op: 'sample', def, options });
      if (!r.ok) throw new Error(r.errors.join('\n'));
      return r.sample;
    },
    dispose() {
      disposed = true;
      stop('preview compiler disposed');
      for (const r of waiting.splice(0)) r.reject(new Error('preview compiler disposed'));
    },
  };
}
