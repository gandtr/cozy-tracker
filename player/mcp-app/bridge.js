/**
 * The view side of MCP Apps (`io.modelcontextprotocol/ui`), by hand: JSON-RPC 2.0 over postMessage
 * between the player panel (the "View") and the chat client that shows it (the "Host"). No DOM
 * here, so tests drive it with fake messages (tests/mcp-app.test.js); player/mcp-app/view.js
 * wires it to `window`. tools/mcp-app.js inlines this file into the ui:// resource, with its
 * `export`s removed.
 *
 * Specification: https://github.com/modelcontextprotocol/ext-apps/blob/main/specification/2026-01-26/apps.mdx
 * - "Transport Layer": "MCP Apps communication uses JSON-RPC 2.0 over `postMessage`".
 * - "Lifecycle": the View sends `ui/initialize` (appInfo, appCapabilities, protocolVersion) and,
 *   after the result, `ui/notifications/initialized`; "The Host MUST NOT send any request or
 *   notification to the View before it receives an `initialized` notification." A host may still
 *   do so, so anything that arrives early is kept and handled, never dropped.
 * - Host to View: `ui/notifications/tool-input` ("sent at most once"), `ui/notifications/tool-input-partial`,
 *   `ui/notifications/tool-result` (a CallToolResult), `ui/notifications/tool-cancelled`,
 *   `ui/notifications/host-context-changed` ("the View SHOULD merge received fields"), the request
 *   `ui/resource-teardown` (the host "SHOULD wait for a response before tearing down"), and `ping`.
 * - View to Host: `tools/call` and `resources/read` (proxied to the server), `ui/message`,
 *   `ui/open-link`, `ui/notifications/size-changed` ({ width, height }), `notifications/message` (logging).
 *
 * Defensive by design: a message whose source is not the expected window (the parent) is
 * ignored, as is anything that is not JSON-RPC 2.0; an unknown request is answered with -32601;
 * an unknown notification is kept in `seen` and otherwise ignored; a listener that throws is
 * logged, never propagated.
 */

/** The MCP Apps protocol version this view speaks (the stable specification's, and the SDK's LATEST_PROTOCOL_VERSION). */
export const UI_PROTOCOL_VERSION = '2026-01-26';

const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

/**
 * `source`: the window messages must come from (the parent). `post(message)`: sends to the host.
 * `appInfo`, `appCapabilities`: sent in ui/initialize. `now()`: a clock for the traffic counters.
 */
export function createBridge({ source, post, appInfo = { name: 'cozy-tracker-player', version: '0' }, appCapabilities = {}, now = () => Date.now(), log = () => {} } = {}) {
  let nextId = 1;
  const pending = new Map(); // id -> { resolve, reject, timer, method }
  const listeners = new Map(); // method -> Set of fn
  const state = {
    initialized: false, // the handshake finished (ui/notifications/initialized sent)
    initError: null,
    protocolVersion: null,
    hostInfo: null,
    hostCapabilities: null,
    hostContext: {},
    toolInput: null, // the arguments of ui/notifications/tool-input
    toolInputPartial: null,
    toolResult: null, // the CallToolResult of ui/notifications/tool-result
    toolCancelled: null,
    tornDown: false,
    seen: {}, // method -> count, every method received (known or not)
    early: [], // methods that arrived before the handshake finished
    ignored: 0, // messages ignored: wrong source, not JSON-RPC
    received: 0,
    largest: { bytes: 0, method: null }, // the largest message received, in UTF-16 code units of its JSON
    sent: 0,
    lastSize: null,
  };

  const emit = (method, params) => {
    for (const fn of listeners.get(method) ?? []) {
      try { fn(params); } catch (e) { log(`listener for ${method} threw: ${e?.message ?? e}`); }
    }
    for (const fn of listeners.get('*') ?? []) {
      try { fn(method, params); } catch (e) { log(`listener for * threw: ${e?.message ?? e}`); }
    }
  };

  const send = (message) => {
    state.sent++;
    try { post(message); } catch (e) { log(`postMessage failed: ${e?.message ?? e}`); throw e; }
  };

  const respond = (id, result) => send({ jsonrpc: '2.0', id, result });
  const respondError = (id, code, message) => send({ jsonrpc: '2.0', id, error: { code, message } });

  /** Merge a partial host context ("the View SHOULD merge received fields"), styles one level deeper. */
  const mergeContext = (partial) => {
    if (!isObject(partial)) return;
    const next = { ...state.hostContext, ...partial };
    if (isObject(state.hostContext.styles) && isObject(partial.styles)) {
      next.styles = { ...state.hostContext.styles, ...partial.styles };
      if (isObject(state.hostContext.styles.variables) && isObject(partial.styles.variables))
        next.styles.variables = { ...state.hostContext.styles.variables, ...partial.styles.variables };
    }
    state.hostContext = next;
  };

  const onNotification = (method, params) => {
    switch (method) {
      case 'ui/notifications/tool-input': state.toolInput = isObject(params?.arguments) ? params.arguments : {}; break;
      case 'ui/notifications/tool-input-partial': state.toolInputPartial = isObject(params?.arguments) ? params.arguments : null; break;
      case 'ui/notifications/tool-result': state.toolResult = isObject(params) ? params : null; break;
      case 'ui/notifications/tool-cancelled': state.toolCancelled = { reason: typeof params?.reason === 'string' ? params.reason : null }; break;
      case 'ui/notifications/host-context-changed': mergeContext(params); break;
      default: break; // unknown: counted in `seen`, nothing else
    }
    emit(method, params);
  };

  const onRequest = (id, method, params) => {
    switch (method) {
      case 'ping': respond(id, {}); return;
      case 'ui/resource-teardown':
        state.tornDown = true;
        emit(method, params);
        respond(id, {});
        return;
      default:
        respondError(id, -32601, `Method not found: ${method}`);
    }
  };

  /**
   * Handle one `message` event ({ source, data }). Returns what it was: 'ignored', 'response',
   * 'request' or 'notification'. Never throws.
   */
  function handle(event) {
    try {
      if (!event || event.source !== source) { state.ignored++; return 'ignored'; }
      const m = event.data;
      if (!isObject(m) || m.jsonrpc !== '2.0') { state.ignored++; return 'ignored'; }
      state.received++;
      let bytes = 0;
      try { bytes = JSON.stringify(m).length; } catch { /* not serializable: leave it 0 */ }
      if (bytes > state.largest.bytes) state.largest = { bytes, method: typeof m.method === 'string' ? m.method : `response to ${pending.get(m.id)?.method ?? m.id}` };
      if (typeof m.method === 'string') {
        state.seen[m.method] = (state.seen[m.method] ?? 0) + 1;
        if (!state.initialized) state.early.push(m.method);
        if (m.id !== undefined && m.id !== null) { onRequest(m.id, m.method, m.params); return 'request'; }
        onNotification(m.method, m.params);
        return 'notification';
      }
      if (m.id !== undefined && (Object.hasOwn(m, 'result') || Object.hasOwn(m, 'error'))) {
        const p = pending.get(m.id);
        if (!p) { state.ignored++; return 'ignored'; }
        pending.delete(m.id);
        if (p.timer) clearTimeout(p.timer);
        if (m.error) {
          const err = new Error(typeof m.error.message === 'string' ? m.error.message : 'error');
          err.code = m.error.code; err.data = m.error.data;
          p.reject(err);
        } else p.resolve(m.result);
        return 'response';
      }
      state.ignored++;
      return 'ignored';
    } catch (e) {
      log(`message handling failed: ${e?.message ?? e}`);
      return 'ignored';
    }
  }

  /** A request to the host; rejects with the JSON-RPC error, or after `timeoutMs`. */
  function request(method, params, { timeoutMs = 30000 } = {}) {
    const id = nextId++;
    return new Promise((resolve, reject) => {
      const timer = timeoutMs > 0 ? setTimeout(() => {
        if (pending.delete(id)) reject(Object.assign(new Error(`${method}: no answer within ${timeoutMs} ms`), { code: 'timeout' }));
      }, timeoutMs) : null;
      pending.set(id, { resolve, reject, timer, method });
      try { send({ jsonrpc: '2.0', id, method, ...(params === undefined ? {} : { params }) }); } catch (e) {
        pending.delete(id); if (timer) clearTimeout(timer); reject(e);
      }
    });
  }

  const notify = (method, params) => send({ jsonrpc: '2.0', method, ...(params === undefined ? {} : { params }) });

  /** The handshake: ui/initialize, then ui/notifications/initialized. Resolves to the state; never rejects. */
  async function connect({ timeoutMs = 10000 } = {}) {
    try {
      const r = await request('ui/initialize', { appInfo, appCapabilities, protocolVersion: UI_PROTOCOL_VERSION }, { timeoutMs });
      state.protocolVersion = typeof r?.protocolVersion === 'string' ? r.protocolVersion : null;
      state.hostInfo = isObject(r?.hostInfo) ? r.hostInfo : null;
      state.hostCapabilities = isObject(r?.hostCapabilities) ? r.hostCapabilities : null;
      mergeContext(r?.hostContext);
      state.initialized = true;
      notify('ui/notifications/initialized', {});
      emit('connected', state);
    } catch (e) {
      state.initError = e?.message ?? String(e);
      emit('connect-failed', state);
    }
    return state;
  }

  /** ui/notifications/size-changed, only when the size changed. */
  function reportSize(width, height) {
    const w = Math.ceil(width), h = Math.ceil(height);
    if (state.lastSize && state.lastSize.width === w && state.lastSize.height === h) return false;
    state.lastSize = { width: w, height: h };
    notify('ui/notifications/size-changed', { width: w, height: h });
    return true;
  }

  return {
    state,
    handle,
    request,
    notify,
    connect,
    reportSize,
    on(method, fn) { if (!listeners.has(method)) listeners.set(method, new Set()); listeners.get(method).add(fn); return () => listeners.get(method).delete(fn); },
    callTool: (name, args, opts) => request('tools/call', { name, arguments: args }, opts),
    readResource: (uri, opts) => request('resources/read', { uri }, opts),
    log: (level, data) => notify('notifications/message', { level, logger: 'cozy-player', data }),
    pendingCount: () => pending.size,
    clock: now,
  };
}

/** A tool result's structured content, or null (also accepts the JSON in the last text block, for hosts that drop structuredContent). */
export function structuredOf(result) {
  if (!isObject(result)) return null;
  if (isObject(result.structuredContent)) return result.structuredContent;
  const texts = Array.isArray(result.content) ? result.content.filter((c) => c?.type === 'text') : [];
  for (const c of texts.reverse()) {
    try { const v = JSON.parse(c.text); if (isObject(v)) return v; } catch { /* not JSON */ }
  }
  return null;
}

/** What a step of a play run throws once the run is stale (Stop, teardown, another song, another Play). */
export class Cancelled extends Error {
  constructor(message = 'cancelled') { super(message); this.name = 'Cancelled'; }
}

/**
 * The play generation: `begin()` starts a run and makes every earlier one stale, `cancel()` makes
 * the current one stale (Stop). Every asynchronous step of a run (a chunk fetch, the wait for the
 * worklet's first frames, starting a source) checks its token, so nothing a stale run awaited can
 * start sound: only Play begins a run.
 */
export function createGate() {
  let generation = 0;
  return {
    begin: () => ++generation,
    cancel() { generation++; },
    live: (token) => token === generation,
    check(token) { if (token !== generation) throw new Cancelled(); },
  };
}

/**
 * Wait until `frames()` passes `target`: 'ok'; or `timeoutMs` passes: 'timeout'; or `alive()`
 * turns false: 'cancelled', at the next step. Only a timeout means the worklet produced nothing.
 */
export function waitForFrames(frames, target, { timeoutMs = 3000, alive = () => true, stepMs = 50 } = {}) {
  const started = Date.now();
  return new Promise((resolve) => {
    const tick = () => {
      if (!alive()) resolve('cancelled');
      else if (frames() > target) resolve('ok');
      else if (Date.now() - started >= timeoutMs) resolve('timeout');
      else setTimeout(tick, stepMs);
    };
    tick();
  });
}

/**
 * Fetch every chunk of `kind` through player_chunk and reassemble the bytes. `call(name, args)`
 * is the bridge's callTool; `decode(base64)` gives a Uint8Array; `mute`: the channels a server
 * render leaves silent (kinds pcm and timeline). Resolves to { bytes, chunks,
 * largestChunk, format }; `onProgress(done, total)` after each chunk. `alive()` is checked before
 * each request and after each answer: once false, the fetch throws Cancelled and asks for nothing more.
 */
export async function fetchChunks(call, decode, { path, etag, kind, mute, onProgress = () => {}, maxChunks = 2000, alive = () => true }) {
  const parts = [];
  let offset = 0, total = null, chunks = 0, largest = 0, format = null;
  for (;;) {
    if (chunks >= maxChunks) throw new Error(`${kind}: more than ${maxChunks} chunks`);
    if (!alive()) throw new Cancelled();
    const r = await call('player_chunk', { path, kind, offset, ...(etag ? { etag } : {}), ...(Array.isArray(mute) && mute.length ? { mute } : {}) });
    if (!alive()) throw new Cancelled();
    if (r?.isError) throw new Error(r.content?.[0]?.text ?? `${kind}: the chunk call failed`);
    const s = structuredOf(r);
    if (!s || typeof s.data !== 'string' || s.offset !== offset) throw new Error(`${kind}: unexpected chunk at ${offset}`);
    const bytes = decode(s.data);
    if (bytes.length !== s.length) throw new Error(`${kind}: chunk at ${offset} has ${bytes.length} bytes, not ${s.length}`);
    parts.push(bytes);
    chunks++;
    largest = Math.max(largest, s.data.length);
    total = s.total;
    format = s.format ?? format;
    offset += s.length;
    onProgress(offset, total);
    if (s.done) break;
    if (s.length === 0) throw new Error(`${kind}: an empty chunk before the end`);
  }
  const out = new Uint8Array(offset);
  let at = 0;
  for (const p of parts) { out.set(p, at); at += p.length; }
  if (out.length !== total) throw new Error(`${kind}: ${out.length} bytes, expected ${total}`);
  return { bytes: out, chunks, largestChunk: largest, format };
}

/** The (order, pattern, row) playing at `frame` from a timeline of [frame, order, pattern, row], by binary search. */
export function positionAt(rows, frame) {
  if (!Array.isArray(rows) || !rows.length) return null;
  let lo = 0, hi = rows.length - 1;
  if (frame < rows[0][0]) return { order: rows[0][1], pattern: rows[0][2], row: rows[0][3] };
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (rows[mid][0] <= frame) lo = mid; else hi = mid - 1;
  }
  return { order: rows[lo][1], pattern: rows[lo][2], row: rows[lo][3] };
}

/** The first frame of an order position in a timeline, or null. */
export function frameOfOrder(rows, order) {
  const hit = Array.isArray(rows) ? rows.find((r) => r[1] === order) : null;
  return hit ? hit[0] : null;
}

/** The first frame of (order, row) in a timeline, else of the order, else null. */
export function frameOfOrderRow(rows, order, row = 0) {
  if (!Array.isArray(rows)) return null;
  const hit = rows.find((r) => r[1] === order && r[3] === row);
  return hit ? hit[0] : frameOfOrder(rows, order);
}

/**
 * The frames [start, end) the first pass through order position `order` takes in a timeline (the
 * span a server render loops for "loop this pattern"), or null. `total`: the render's frames.
 */
export function loopSpan(rows, order, total) {
  if (!Array.isArray(rows)) return null;
  const i = rows.findIndex((r) => r[1] === order);
  if (i < 0) return null;
  let j = i + 1;
  while (j < rows.length && rows[j][1] === order) j++;
  const end = j < rows.length ? rows[j][0] : total;
  return end > rows[i][0] ? [rows[i][0], end] : null;
}

/**
 * The channels to silence for per-channel `mute` flags and a `solo` channel (or null), as the
 * tracker decides it: a solo silences every other channel; otherwise the muted ones. Ascending.
 */
export function mutedChannels(mute, solo, channels) {
  const out = [];
  for (let c = 0; c < channels; c++) if (solo !== null && solo !== undefined ? c !== solo : !!mute[c]) out.push(c);
  return out;
}
