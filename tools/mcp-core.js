/**
 * The Model Context Protocol, transport-independent: a session and a handler from one parsed
 * JSON-RPC message to its response (or null for a notification, a cancelled request, or a
 * response from the client). tools/mcp-server.js is the stdio transport; an HTTP transport
 * would call the same handler.
 *
 * Revisions (docs/mcp.md): the server is dual-era, as the 2026-07-28 revision's versioning page
 * allows. A request that carries `_meta["io.modelcontextprotocol/protocolVersion"]` is served
 * statelessly by revision 2026-07-28 (server/discover, results with `resultType`, cacheable
 * results with `ttlMs` and `cacheScope`, error -32022 for a version it does not implement). An
 * `initialize` request selects the legacy handshake for the session (2025-11-25, or 2025-06-18
 * when the client asks for it): `notifications/initialized`, `ping`, and results without the
 * 2026 fields. JSON-RPC batches are refused: neither revision has them.
 *
 * MCP Apps (tools/mcp-app.js, docs/mcp-app.md): a client that negotiates the extension
 * `io.modelcontextprotocol/ui` (in `initialize` capabilities, or in a 2026-07-28 request's
 * clientCapabilities) also gets the player's tools and its ui:// resource, and the extension in the
 * server's capabilities. "Servers SHOULD check client capabilities before registering UI-enabled
 * tools" (ext-apps specification 2026-01-26, "Server Behavior"): any other client gets exactly
 * what it got before, and the player's tools and resource do not exist for it.
 */
import fs from 'node:fs';
import path from 'node:path';
import { LIMITS, PACKAGE_ROOT, ToolError, workspaceRoot, callClock, boundResult } from './mcp-workspace.js';
import { TOOLS, checkArgs } from './mcp-tools.js';
import { RESOURCES, readResource, PROMPTS } from './mcp-resources.js';
import { APP_TOOLS, UI_RESOURCE, UI_SERVER_CAPABILITY, uiSupported, appOnly } from './mcp-app.js';

export const MODERN_VERSION = '2026-07-28';
export const LEGACY_VERSIONS = Object.freeze(['2025-11-25', '2025-06-18']);

export const ERRORS = Object.freeze({
  PARSE_ERROR: -32700, INVALID_REQUEST: -32600, METHOD_NOT_FOUND: -32601, INVALID_PARAMS: -32602, INTERNAL_ERROR: -32603,
  UNSUPPORTED_PROTOCOL_VERSION: -32022, LEGACY_RESOURCE_NOT_FOUND: -32002,
});

const META_VERSION = 'io.modelcontextprotocol/protocolVersion';
const META_CAPS = 'io.modelcontextprotocol/clientCapabilities';
const META_SERVER = 'io.modelcontextprotocol/serverInfo';
const TTL_MS = 5 * 60 * 1000;

const PKG = JSON.parse(fs.readFileSync(path.join(PACKAGE_ROOT, 'package.json'), 'utf8'));
export const SERVER_INFO = Object.freeze({
  name: 'cozy-tracker',
  title: 'cozy-tracker',
  version: PKG.version,
  description: 'Soundtrack as code: write songs as JSON, validate, lint, build (IT, MOD, SID, MIDI), render and measure them, and check adaptive game music.',
  websiteUrl: 'https://tracker.coze.org/',
});

export const INSTRUCTIONS = 'cozy-tracker keeps music as JSON songs that compile to tracker modules. Every path is relative to the '
  + 'workspace this server was started in. Read the resource cozy://guide/format before writing a song and cozy://docs/composing '
  + 'before composing; the compose_song and revise_song prompts give the whole loop. Work in this order: validate_song, lint_song, '
  + 'build_song, render_song (check_adaptive for an adaptive song, diff_songs after a revision). Results that describe audio are '
  + 'measurements: nobody listens through this server, so always report whether a person has heard the build (listening_status).';

const CAPABILITIES = Object.freeze({ tools: {}, resources: {}, prompts: {} });
const KNOWN = new Set(['initialize', 'ping', 'server/discover', 'tools/list', 'tools/call', 'resources/list', 'resources/read',
  'resources/templates/list', 'prompts/list', 'prompts/get']);

class RpcError extends Error {
  constructor(code, message, data) { super(message); this.code = code; this.data = data; }
}

/**
 * A session: the workspace, the limits, the legacy handshake state of this connection, the
 * requests in flight (for cancellation) and `notify(message)`, which the transport provides to
 * send a notification (progress) to the client. `now` is the clock calls are timed by, in
 * milliseconds (performance.now; a test may give another).
 */
export function createSession({ root = process.cwd(), limits = {}, notify = () => {}, log = () => {}, now = () => performance.now() } = {}) {
  return {
    now,
    root: workspaceRoot(root),
    limits: { ...LIMITS, ...limits },
    notify,
    log,
    legacy: null, // { version, initialized, ui } once an initialize request was answered
    appCache: new Map(), // the player's compiled data, by etag (tools/mcp-app.js)
    inflight: new Map(), // JSON of a request id -> AbortController
    calls: 0, // tool calls running
  };
}

const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const validId = (id) => typeof id === 'string' || Number.isInteger(id);
const errorResponse = (id, code, message, data) => ({ jsonrpc: '2.0', id, error: { code, message, ...(data === undefined ? {} : { data }) } });

/** Parse one message of text and handle it: a parse error answers -32700 with a null id. */
export async function handleText(text, session) {
  let message;
  try { message = JSON.parse(text); } catch (e) { return errorResponse(null, ERRORS.PARSE_ERROR, `Parse error: ${e.message}`); }
  return handleMessage(message, session);
}

/**
 * Handle one parsed JSON-RPC message. Resolves to the response object, or null when nothing is
 * to be sent (a notification, a request that was cancelled, a response from the client).
 */
export async function handleMessage(message, session) {
  if (Array.isArray(message)) return errorResponse(null, ERRORS.INVALID_REQUEST, 'Invalid Request: JSON-RPC batches are not supported by this protocol revision');
  if (!isObject(message)) return errorResponse(null, ERRORS.INVALID_REQUEST, 'Invalid Request: a message is a JSON object');
  const hasId = Object.hasOwn(message, 'id');
  if (message.method === undefined && (Object.hasOwn(message, 'result') || Object.hasOwn(message, 'error'))) return null; // a response: this server sends no requests
  if (message.jsonrpc !== '2.0') return errorResponse(hasId && validId(message.id) ? message.id : null, ERRORS.INVALID_REQUEST, 'Invalid Request: jsonrpc must be "2.0"');
  if (typeof message.method !== 'string') return errorResponse(hasId && validId(message.id) ? message.id : null, ERRORS.INVALID_REQUEST, 'Invalid Request: method must be a string');
  if (message.params !== undefined && !isObject(message.params)) {
    return hasId && validId(message.id) ? errorResponse(message.id, ERRORS.INVALID_PARAMS, 'Invalid params: params must be an object') : null;
  }
  if (!hasId) { notification(message, session); return null; }
  if (!validId(message.id)) return errorResponse(null, ERRORS.INVALID_REQUEST, 'Invalid Request: id must be a string or an integer (not null)');
  const key = JSON.stringify(message.id);
  if (session.inflight.has(key)) return errorResponse(message.id, ERRORS.INVALID_REQUEST, `Invalid Request: request ${key} is still in progress`);
  const controller = new AbortController();
  session.inflight.set(key, controller);
  try {
    const result = await request(message, session, controller.signal);
    if (controller.signal.aborted) return null; // cancelled: no response
    return { jsonrpc: '2.0', id: message.id, result };
  } catch (e) {
    if (controller.signal.aborted) return null;
    if (e instanceof RpcError) return errorResponse(message.id, e.code, e.message, e.data);
    session.log(`internal error in ${message.method}: ${e.stack ?? e}`);
    return errorResponse(message.id, ERRORS.INTERNAL_ERROR, `Internal error: ${e.message}`);
  } finally {
    session.inflight.delete(key);
  }
}

function notification(message, session) {
  const p = message.params ?? {};
  if (message.method === 'notifications/initialized') { if (session.legacy) session.legacy.initialized = true; return; }
  if (message.method === 'notifications/cancelled') {
    if (validId(p.requestId)) session.inflight.get(JSON.stringify(p.requestId))?.abort(typeof p.reason === 'string' ? p.reason : 'cancelled');
  }
  // Any other notification is ignored, as JSON-RPC asks.
}

/** Abort every request in flight (the transport closing). */
export function cancelAll(session) {
  for (const c of session.inflight.values()) c.abort('the connection closed');
}

/** Which era serves a request: { modern: true } or { modern: false, version }; throws RpcError. */
function eraOf(message, session) {
  const meta = message.params?._meta;
  if (isObject(meta) && Object.hasOwn(meta, META_VERSION)) {
    const v = meta[META_VERSION];
    if (typeof v !== 'string') throw new RpcError(ERRORS.INVALID_PARAMS, `Invalid params: _meta["${META_VERSION}"] must be a string`);
    if (v !== MODERN_VERSION) throw new RpcError(ERRORS.UNSUPPORTED_PROTOCOL_VERSION, 'Unsupported protocol version', { supported: [MODERN_VERSION], requested: v });
    if (!isObject(meta[META_CAPS])) throw new RpcError(ERRORS.INVALID_PARAMS, `Invalid params: _meta["${META_CAPS}"] is required with _meta["${META_VERSION}"]`);
    return { modern: true, ui: uiSupported(meta[META_CAPS]) };
  }
  if (session.legacy) return { modern: false, version: session.legacy.version, ui: session.legacy.ui };
  return null;
}

async function request(message, session, signal) {
  const { method } = message;
  const params = message.params ?? {};
  if (!KNOWN.has(method)) throw new RpcError(ERRORS.METHOD_NOT_FOUND, `Method not found: ${method}`);
  if (method === 'initialize') return initialize(params, session);
  const era = eraOf(message, session);
  if (method === 'ping') {
    if (era?.modern) throw new RpcError(ERRORS.METHOD_NOT_FOUND, `Method not found: ping (removed in ${MODERN_VERSION})`);
    return {};
  }
  if (!era) {
    throw new RpcError(ERRORS.INVALID_PARAMS, `Invalid params: not initialized. Send initialize first (protocol ${LEGACY_VERSIONS.join(' or ')}), `
      + `or carry _meta["${META_VERSION}"]: "${MODERN_VERSION}" and _meta["${META_CAPS}"] on every request`);
  }
  // A result that differs for a client with the UI extension is not shared with other callers: a
  // cache keys a result by method and parameters (2026-07-28, "Caching"), and whether the client's
  // capabilities count among those is not said, so such a result is "private" to be safe.
  const done = (result, cacheable = false, byCaps = false) => (era.modern
    ? { resultType: 'complete', ...result, ...(cacheable ? { ttlMs: TTL_MS, cacheScope: byCaps && era.ui ? 'private' : 'public' } : {}), _meta: { [META_SERVER]: SERVER_INFO } }
    : result);
  const tools = era.ui ? [...TOOLS, ...APP_TOOLS] : TOOLS;
  const resources = era.ui ? [...RESOURCES, UI_RESOURCE] : RESOURCES;
  const cursor = () => {
    if (params.cursor !== undefined) throw new RpcError(ERRORS.INVALID_PARAMS, 'Invalid cursor');
  };
  switch (method) {
    case 'server/discover':
      if (!era.modern) throw new RpcError(ERRORS.METHOD_NOT_FOUND, `Method not found: server/discover is a ${MODERN_VERSION} method`);
      return done({ supportedVersions: [MODERN_VERSION], capabilities: capabilitiesFor(era.ui), instructions: INSTRUCTIONS }, true, true);
    case 'tools/list':
      cursor();
      return done({ tools: tools.map(toolEntry) }, true, true);
    case 'tools/call':
      return done(await callTool(params, session, signal, era, tools));
    case 'resources/list':
      cursor();
      return done({ resources: resources.map(({ uri, name, title, description, mimeType, read, _meta }) => ({ uri, name, title, description, mimeType,
        size: Buffer.byteLength(read()), ...(_meta ? { _meta } : {}) })) }, true, true);
    case 'resources/templates/list':
      cursor();
      return done({ resourceTemplates: [] }, true);
    case 'resources/read': {
      if (typeof params.uri !== 'string') throw new RpcError(ERRORS.INVALID_PARAMS, 'Invalid params: uri must be a string');
      // The ui:// resource exists only for a client that negotiated the extension.
      const contents = era.ui && params.uri === UI_RESOURCE.uri
        ? { uri: UI_RESOURCE.uri, mimeType: UI_RESOURCE.mimeType, text: UI_RESOURCE.read(), _meta: UI_RESOURCE._meta }
        : readResource(params.uri);
      if (!contents) throw new RpcError(era.modern ? ERRORS.INVALID_PARAMS : ERRORS.LEGACY_RESOURCE_NOT_FOUND, 'Resource not found', { uri: params.uri });
      return done({ contents: [contents] }, true, params.uri === UI_RESOURCE.uri);
    }
    case 'prompts/list':
      cursor();
      return done({ prompts: PROMPTS.map(({ name, title, description, arguments: args }) => ({ name, title, description, arguments: args })) }, true);
    case 'prompts/get':
      return done(getPrompt(params));
    default:
      throw new RpcError(ERRORS.METHOD_NOT_FOUND, `Method not found: ${method}`);
  }
}

function initialize(params, session) {
  if (session.legacy) throw new RpcError(ERRORS.INVALID_REQUEST, 'Invalid Request: this session is already initialized');
  const requested = params.protocolVersion;
  if (typeof requested !== 'string') throw new RpcError(ERRORS.INVALID_PARAMS, 'Invalid params: protocolVersion must be a string');
  // The client's version when this server implements it; otherwise the newest legacy revision
  // it implements, which the client may accept or disconnect from.
  const version = LEGACY_VERSIONS.includes(requested) ? requested : LEGACY_VERSIONS[0];
  const ui = uiSupported(params.capabilities);
  session.legacy = { version, initialized: false, ui };
  return { protocolVersion: version, capabilities: capabilitiesFor(ui), serverInfo: SERVER_INFO, instructions: INSTRUCTIONS };
}

/** The server's capabilities: with `extensions` only for a client that negotiated MCP Apps. */
const capabilitiesFor = (ui) => (ui ? { ...CAPABILITIES, extensions: UI_SERVER_CAPABILITY } : CAPABILITIES);

const toolEntry = (t) => ({ name: t.name, title: t.title, description: t.description, inputSchema: t.inputSchema, outputSchema: t.outputSchema, annotations: t.annotations,
  ...(t._meta ? { _meta: t._meta } : {}) });

async function callTool(params, session, signal, era, tools = TOOLS) {
  if (typeof params.name !== 'string') throw new RpcError(ERRORS.INVALID_PARAMS, 'Invalid params: name must be a string');
  if (params.arguments !== undefined && !isObject(params.arguments)) throw new RpcError(ERRORS.INVALID_PARAMS, 'Invalid params: arguments must be an object');
  const tool = tools.find((t) => t.name === params.name);
  if (!tool) throw new RpcError(ERRORS.INVALID_PARAMS, `Unknown tool: ${params.name}`);
  const args = params.arguments ?? {};
  const failure = (text) => ({ content: [{ type: 'text', text }], isError: true });
  const bad = checkArgs(tool.inputSchema, args);
  if (bad.length) return failure(`${tool.name}: invalid arguments\n${bad.map((b) => `  ${b}`).join('\n')}`);
  if (session.calls >= session.limits.maxConcurrentCalls)
    return failure(`${tool.name}: busy: ${session.calls} tool calls are running (at most ${session.limits.maxConcurrentCalls} at once); try again when one finishes`);
  const token = params._meta?.progressToken;
  let step = 0, finished = false;
  const progress = (typeof token === 'string' || (typeof token === 'number' && Number.isFinite(token)))
    ? (msg) => { if (!finished && !signal.aborted) session.notify({ jsonrpc: '2.0', method: 'notifications/progress', params: { progressToken: token, progress: ++step, message: msg } }); }
    : () => {};
  session.calls++;
  const started = performance.now();
  try {
    // One absolute deadline for the whole call, set when it is accepted: every child and step gets what is left of it.
    const clock = callClock(session.limits.callTimeoutMs, session.now);
    const readOnly = tool.annotations.readOnlyHint === true;
    const out = await tool.run(args, { root: session.root, limits: session.limits, signal, timeoutMs: session.limits.callTimeoutMs, clock, progress, era, readOnly,
      appCache: session.appCache });
    if (readOnly) clock.check(); // a tool that wrote nothing reports a late result as the timeout it is
    // The one rule for every result's size (mcp-workspace.js boundResult), on the serialized result.
    const b = boundResult({ root: session.root, tool: tool.name, args, structured: out.structured, text: out.text, schema: tool.outputSchema,
      limits: session.limits, writeFile: !readOnly });
    // An app-only tool's result goes to the view, which reads structuredContent: no second copy of it as text.
    const content = appOnly(tool) ? [{ type: 'text', text: b.text }] : [{ type: 'text', text: b.text }, { type: 'text', text: JSON.stringify(b.structured) }];
    return { content, structuredContent: b.structured, ...(out.isError ? { isError: true } : {}) };
  } catch (e) {
    if (e instanceof ToolError) return failure(`${tool.name}: ${e.message}`);
    session.log(`${tool.name} failed: ${e.stack ?? e}`);
    return failure(`${tool.name}: ${e.message}`);
  } finally {
    finished = true;
    session.calls--;
    session.log(`${tool.name} ${Math.round(performance.now() - started)} ms`);
  }
}

function getPrompt(params) {
  if (typeof params.name !== 'string') throw new RpcError(ERRORS.INVALID_PARAMS, 'Invalid params: name must be a string');
  const prompt = PROMPTS.find((p) => p.name === params.name);
  if (!prompt) throw new RpcError(ERRORS.INVALID_PARAMS, `Unknown prompt: ${params.name}`);
  const args = params.arguments ?? {};
  if (!isObject(args)) throw new RpcError(ERRORS.INVALID_PARAMS, 'Invalid params: arguments must be an object');
  for (const [k, v] of Object.entries(args)) {
    if (!prompt.arguments.some((a) => a.name === k)) throw new RpcError(ERRORS.INVALID_PARAMS, `Invalid params: ${params.name} has no argument ${k}`);
    if (typeof v !== 'string') throw new RpcError(ERRORS.INVALID_PARAMS, `Invalid params: argument ${k} must be a string`);
  }
  const missing = prompt.arguments.filter((a) => a.required && !(typeof args[a.name] === 'string' && args[a.name].trim()));
  if (missing.length) throw new RpcError(ERRORS.INVALID_PARAMS, `Invalid params: missing required argument(s): ${missing.map((a) => a.name).join(', ')}`);
  try { return prompt.get(args); } catch (e) { throw new RpcError(ERRORS.INVALID_PARAMS, `Invalid params: ${e.message}`); }
}
