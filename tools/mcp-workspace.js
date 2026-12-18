/**
 * The MCP server's workspace: the one directory its tools read and write, the limits every call
 * runs under, and the child processes that do the heavy work. Node only; no protocol here.
 *
 * One rule for every file a tool or its child process opens:
 *
 * - Reading: the path, and every file it implies (a song's `file` samples, a module's
 *   .cozy.json sidecar, the listening ledger), is resolved with realpath and must be inside the
 *   workspace's own real path. What a file is (song, module, WAV) is decided from that real path,
 *   and children are given the real, absolute path, so the server and the child agree on the
 *   file, and no path can be read as an option.
 * - Writing: no existing component of the destination, from the workspace down, may be a
 *   symlink. Children write only into a fresh staging directory in the OS temporary directory;
 *   the server copies each result into place: with an exclusive create when the destination may
 *   not be replaced (atomic: two calls cannot both create it), otherwise into a temporary file
 *   beside the destination that is renamed over it.
 */
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { POLICY } from './hosted/policy.js';

/** The package's own directory (read-only for the server: served as resources, never written). */
export const PACKAGE_ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
export const TOOLS_DIR = path.join(PACKAGE_ROOT, 'tools');

/** The bounds of one server. A session may lower or raise them (the command line, the tests). */
export const LIMITS = Object.freeze({
  maxMessageBytes: 8 * 1024 * 1024, // one JSON-RPC message (a line on stdio)
  maxInlineSongBytes: POLICY.maxJsonBytes, // a song passed inline: UTF-8 bytes of JSON.stringify(song)
  maxFileBytes: 32 * 1024 * 1024, // any file a tool reads (a song, a module, a WAV)
  callTimeoutMs: POLICY.maxRenderWallMs, // the wall clock of one tool call
  maxRenderSeconds: 600, // all audio one call renders (render_song, render_wav, check_adaptive, compare_loudness)
  maxInlineResultBytes: 48 * 1024, // a structured result, serialized: above this it is cut (and kept whole in a file by a writing tool)
  maxTextBytes: 48 * 1024, // the readable text block of a result (the JSON text block is the structured result itself)
  maxChildOutputBytes: 32 * 1024 * 1024, // what a child process may print before it is stopped
  maxConcurrentCalls: 4, // tool calls running at once; more are refused, not queued
  maxPaths: 32, // paths in one call (compare_loudness, listening_status)
});

/** A refusal or failure a tool reports to the model (a tool error, isError), not a protocol error. */
export class ToolError extends Error {}

export const MODULE_EXTS = ['.it', '.mod', '.xm', '.s3m', '.mptm', '.669', '.mtm', '.stm', '.med', '.okt'];
const toPosix = (p) => p.split(path.sep).join('/');
const hasExt = (p, exts) => exts.some((e) => p.toLowerCase().endsWith(e));

/** Whether a path names a song: `.json`, but not `.cozy.json`, which is reserved for adaptive manifests. */
export const isSongPath = (p) => /\.json$/i.test(p) && !/\.cozy\.json$/i.test(p);

/** What a file is, from its real path: 'song', 'module', 'wav' or null. */
export const kindOf = (abs) => (isSongPath(abs) ? 'song' : hasExt(abs, MODULE_EXTS) ? 'module' : /\.wav$/i.test(abs) ? 'wav' : null);

/** Refuse a path that is not a song's (the one rule reading, saving and importing share). */
export function requireSongPath(p, label = 'path') {
  if (!isSongPath(p)) throw new ToolError(`${label}: ${p} must end in .json${/\.cozy\.json$/i.test(p) ? ', and .cozy.json is reserved for adaptive manifests' : ''}`);
}

/** The workspace's real path. Throws when `dir` is not a directory. */
export function workspaceRoot(dir) {
  const real = fs.realpathSync.native(path.resolve(dir));
  if (!fs.statSync(real).isDirectory()) throw new Error(`${dir} is not a directory`);
  return real;
}

const inside = (root, p) => { const r = path.relative(root, p); return r === '' || (!r.startsWith('..') && !path.isAbsolute(r)); };
const relOf = (root, abs) => toPosix(path.relative(root, abs)) || '.';

/**
 * Resolve `rel` inside the workspace `root` (a real path). `kind`:
 *   'file'   an existing file to read: { abs: its real path, rel }
 *   'path'   an existing file or directory to read
 *   'output' a file to write: missing, or an existing file; no existing component is a symlink
 *   'outdir' a directory to write into, with the same rule
 * `rel` is the workspace-relative spelling of `abs`, with forward slashes. Throws ToolError.
 */
export function resolvePath(root, rel, { kind = 'file', label = 'path' } = {}) {
  if (typeof rel !== 'string' || rel === '') throw new ToolError(`${label}: give a path relative to the workspace`);
  if (rel.includes('\0')) throw new ToolError(`${label}: a path may not contain a NUL character`);
  if (path.isAbsolute(rel) || path.win32.isAbsolute(rel) || /^[a-zA-Z]:/.test(rel))
    throw new ToolError(`${label}: ${JSON.stringify(rel)} is absolute; give a path relative to the workspace`);
  const lexical = path.resolve(root, rel);
  if (!inside(root, lexical)) throw new ToolError(`${label}: ${JSON.stringify(rel)} leaves the workspace`);
  if (kind === 'output' || kind === 'outdir') return outputPath(root, lexical, rel, kind, label);
  let real;
  try { real = fs.realpathSync.native(lexical); } catch (e) {
    let link = false;
    try { link = fs.lstatSync(lexical).isSymbolicLink(); } catch { /* not there */ }
    throw new ToolError(link ? `${label}: ${JSON.stringify(rel)} is a symlink that points nowhere` : `${label}: ${toPosix(path.relative(root, lexical))} does not exist`);
  }
  if (!inside(root, real)) throw new ToolError(`${label}: ${JSON.stringify(rel)} leads out of the workspace through a symlink`);
  const st = fs.statSync(real);
  if (kind === 'file' && !st.isFile()) throw new ToolError(`${label}: ${relOf(root, real)} is not a file`);
  if (st.isFile() && st.size > LIMITS.maxFileBytes)
    throw new ToolError(`${label}: ${relOf(root, real)} is ${st.size} bytes, over the ${LIMITS.maxFileBytes}-byte limit for one input`);
  return { abs: real, rel: relOf(root, real) };
}

function outputPath(root, lexical, rel, kind, label) {
  const parts = path.relative(root, lexical).split(path.sep).filter(Boolean);
  if (!parts.length && kind === 'output') throw new ToolError(`${label}: name a file, not the workspace itself`);
  let cur = root;
  for (const [i, part] of parts.entries()) {
    cur = path.join(cur, part);
    let st;
    try { st = fs.lstatSync(cur); } catch { break; } // the rest does not exist yet
    if (st.isSymbolicLink()) throw new ToolError(`${label}: ${JSON.stringify(rel)} goes through a symlink (${relOf(root, cur)}); outputs are never written through one`);
    const last = i === parts.length - 1;
    if (!last && !st.isDirectory()) throw new ToolError(`${label}: ${relOf(root, cur)} is not a directory`);
    if (last && kind === 'output' && !st.isFile()) throw new ToolError(`${label}: ${relOf(root, cur)} is not a file`);
    if (last && kind === 'outdir' && !st.isDirectory()) throw new ToolError(`${label}: ${relOf(root, cur)} is a file, not a directory`);
  }
  return { abs: lexical, rel: relOf(root, lexical) };
}

/** Check a path's extension; `exts` like ['.it', '.mod']. */
export function requireExt(p, exts, label = 'path') {
  if (!hasExt(p, exts)) throw new ToolError(`${label}: ${p} must end in ${exts.join(' or ')}`);
}

/**
 * An input file and every file it implies, all vetted: { abs, rel, kind, song?, inputs }.
 * `kinds` lists what the tool takes ('song', 'module', 'wav'), judged from the real path. A song's
 * `file` samples are resolved as the commands resolve them (against the workspace, the children's
 * working directory); `sidecar: true` also vets a module's .cozy.json when there is one.
 */
export function vetInput(root, rel, { kinds, label = 'path', sidecar = false } = {}) {
  const f = resolvePath(root, rel, { kind: 'file', label });
  const kind = kindOf(f.abs);
  if (!kinds.includes(kind)) {
    const want = kinds.map((k) => ({ song: 'a song (.json)', module: `a module (${MODULE_EXTS.join(', ')})`, wav: 'a WAV file' }[k])).join(' or ');
    throw new ToolError(`${label}: ${f.rel}${f.rel === toPosix(rel) ? '' : ` (${rel})`} is not ${want}`);
  }
  const out = { ...f, kind, inputs: [f.abs] };
  if (kind === 'song') {
    try { out.song = JSON.parse(fs.readFileSync(f.abs, 'utf8')); } catch (e) { throw new ToolError(`${f.rel} is not JSON: ${e.message}`); }
    out.inputs.push(...songSampleInputs(root, out.song, f.rel));
  } else if (kind === 'module' && sidecar) {
    out.sidecar = sidecarOf(root, f.abs, label);
    if (out.sidecar) out.inputs.push(out.sidecar);
  }
  return out;
}

/** A module's .cozy.json sidecar (from its real path), vetted, or null when there is none. */
export function sidecarOf(root, moduleAbs, label = 'path') {
  const side = moduleAbs.replace(/\.[^./\\]+$/, '') + '.cozy.json';
  let exists = false;
  try { fs.lstatSync(side); exists = true; } catch { /* none */ }
  return exists ? resolvePath(root, path.relative(root, side), { kind: 'file', label: `${label} sidecar` }).abs : null;
}

/** A song read from the workspace: { song, abs, rel, inputs }. */
export const readSongFile = (root, rel, label = 'path') => vetInput(root, rel, { kinds: ['song'], label });

/** A song passed inline (an object, or JSON text), within the inline size limit. */
export function inlineSong(value, limits = LIMITS) {
  let song = value;
  if (typeof value === 'string') {
    if (Buffer.byteLength(value) > limits.maxInlineSongBytes) throw new ToolError(`song: ${Buffer.byteLength(value)} bytes, over the inline limit of ${limits.maxInlineSongBytes}`);
    try { song = JSON.parse(value); } catch (e) { throw new ToolError(`song: not JSON: ${e.message}`); }
  }
  if (song === null || typeof song !== 'object' || Array.isArray(song)) throw new ToolError('song: a song is a JSON object');
  const bytes = Buffer.byteLength(JSON.stringify(song));
  if (bytes > limits.maxInlineSongBytes) throw new ToolError(`song: ${bytes} bytes of JSON, over the inline limit of ${limits.maxInlineSongBytes}`);
  return song;
}

/** The real paths of a song's `file` samples, each vetted against the workspace. */
export function songSampleInputs(root, song, where = 'song') {
  const out = [];
  (Array.isArray(song?.samples) ? song.samples : []).forEach((s, i) => {
    if (typeof s?.file === 'string' && s.file !== '') out.push(resolvePath(root, s.file, { kind: 'file', label: `${where}: samples[${i}].file` }).abs);
  });
  return out;
}

// ---- writing --------------------------------------------------------------------------------

/** A fresh staging directory in the OS temporary directory, removed by `done()`. */
export function staging() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cozy-mcp-'));
  return { dir, done: () => fs.rmSync(dir, { recursive: true, force: true }) };
}

/**
 * Put `data` (a Buffer or string) or the staged file `from` at the workspace path `destRel`.
 * `exclusive`: the destination must not exist (an atomic exclusive create); otherwise a
 * temporary file beside it is renamed over it. Returns { path, bytes }.
 *
 * `created`, when given, collects every file this write brought into being (an exclusive create,
 * or a rename onto a path where nothing was), with the identity (device and inode) of the handle
 * it was written through, so rollback() can tell whether that file is still this call's.
 */
export function writeOut(root, destRel, data, { exclusive = false, label = 'output', from = null, created = null } = {}) {
  const dest = resolvePath(root, destRel, { kind: 'output', label });
  fs.mkdirSync(path.dirname(dest.abs), { recursive: true });
  resolvePath(root, destRel, { kind: 'output', label }); // the directories just made are still no symlinks
  // Written through one handle, created with 'wx', whose fstat gives the file's identity.
  const put = (target) => {
    const fd = fs.openSync(target, 'wx');
    try {
      if (from) {
        const src = fs.openSync(from, 'r'), buf = Buffer.alloc(1 << 20);
        try { for (let n; (n = fs.readSync(src, buf, 0, buf.length, null)) > 0;) fs.writeSync(fd, buf, 0, n); } finally { fs.closeSync(src); }
      } else fs.writeFileSync(fd, data);
      const st = fs.fstatSync(fd);
      return { dev: st.dev, ino: st.ino, size: st.size };
    } finally { fs.closeSync(fd); }
  };
  let id, existed = false;
  try {
    if (exclusive) id = put(dest.abs);
    else {
      try { fs.lstatSync(dest.abs); existed = true; } catch { /* a new file */ }
      const tmp = path.join(path.dirname(dest.abs), `.cozy-mcp-${crypto.randomBytes(6).toString('hex')}.tmp`);
      try { id = put(tmp); fs.renameSync(tmp, dest.abs); } catch (e) { fs.rmSync(tmp, { force: true }); throw e; }
    }
  } catch (e) {
    if (e.code === 'EEXIST') throw new ToolError(`${label}: ${dest.rel} exists; pass overwrite: true to replace it`);
    throw e;
  }
  if (created && !existed) created.push({ abs: dest.abs, rel: dest.rel, dev: id.dev, ino: id.ino });
  return { path: dest.rel, bytes: id.size };
}

/**
 * Undo the files a call created (writeOut's `created`): each is removed only while the file at
 * its path is still the one this call wrote (same device and inode); one that another call has
 * replaced since is left in place. Returns { removed, left } as workspace paths.
 */
export function rollback(created) {
  const removed = [], left = [];
  for (const c of [...created].reverse()) {
    let st = null;
    try { st = fs.lstatSync(c.abs); } catch { continue; } // already gone
    if (st.dev === c.dev && st.ino === c.ino) { fs.rmSync(c.abs, { force: true }); removed.push(c.rel); } else left.push(c.rel);
  }
  return { removed: removed.reverse(), left: left.reverse() };
}

// ---- child processes ------------------------------------------------------------------------

/**
 * Run a Node script of this package as a child process in the workspace, with a wall clock and
 * an abort signal. Every path in `args` must be absolute (vetted real paths, or staging paths),
 * and option values are joined to their flag (`--flag=value`) or are plain integers, so nothing a
 * caller names can be read as an option; anything else is refused here. `timeoutMs` is what is
 * left of the call's wall clock (`limitMs`, the call's whole limit, is what a timeout reports).
 * Resolves { code, stdout, stderr }; rejects with ToolError when stopped.
 */
export function runTool(script, args, { cwd, timeoutMs, limitMs = timeoutMs, signal, limits = LIMITS } = {}) {
  const loose = args.find((a) => !(path.isAbsolute(a) || /^--([a-z][a-z-]*(=[\s\S]*)?)?$/.test(a) || /^\d+$/.test(a) || a.startsWith('{') || a === 'status'));
  if (loose !== undefined) throw new Error(`refusing to pass ${JSON.stringify(loose)} to ${script}: paths go to children absolute, options as --flag=value`);
  return new Promise((resolve, reject) => {
    if (signal?.aborted) { reject(new ToolError('cancelled')); return; }
    if (!(timeoutMs > 0)) { reject(new ToolError(`${script}: ${timeoutMessage(limitMs)}`)); return; }
    const child = spawn(process.execPath, [path.join(TOOLS_DIR, script), ...args], {
      cwd, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
      env: { ...process.env, NODE_OPTIONS: '' },
    });
    const out = [], err = [];
    let size = 0, why = null, done = false;
    const stop = (reason) => { if (!why) { why = reason; child.kill('SIGKILL'); } };
    const take = (into) => (chunk) => {
      size += chunk.length;
      if (size > limits.maxChildOutputBytes) stop(`printed more than ${limits.maxChildOutputBytes} bytes`);
      else into.push(chunk);
    };
    child.stdout.on('data', take(out));
    child.stderr.on('data', take(err));
    const timer = setTimeout(() => stop(timeoutMessage(limitMs)), timeoutMs);
    const onAbort = () => stop('cancelled');
    signal?.addEventListener('abort', onAbort, { once: true });
    const finish = (fn) => { if (done) return; done = true; clearTimeout(timer); signal?.removeEventListener('abort', onAbort); fn(); };
    child.on('error', (e) => finish(() => reject(new ToolError(`could not start ${script}: ${e.message}`))));
    child.on('close', (code) => finish(() => {
      if (why) reject(new ToolError(`${script}: ${why}`));
      else resolve({ code, stdout: Buffer.concat(out).toString('utf8'), stderr: Buffer.concat(err).toString('utf8') });
    }));
  });
}

const timeoutMessage = (limitMs) => `stopped after the ${Math.round(limitMs / 100) / 10} s limit for one call`;

/**
 * The wall clock of one call: one absolute deadline set when the call is accepted. `left()` is
 * the time that remains, for each child and step in turn; `check(what)` throws the timeout as a
 * ToolError once it has passed (before any output is published).
 */
export function callClock(limitMs, now = () => performance.now()) {
  const deadline = now() + limitMs;
  return {
    limitMs,
    message: timeoutMessage(limitMs),
    left: () => deadline - now(),
    expired: () => deadline - now() <= 0,
    check() {
      if (deadline - now() <= 0) throw new ToolError(`${timeoutMessage(limitMs)}; nothing was written`);
    },
  };
}

/** Parse a child's JSON output, or throw a ToolError carrying what it printed. */
export function childJson(script, r) {
  try { return JSON.parse(r.stdout); } catch {
    throw new ToolError(`${script} failed (exit ${r.code}): ${(r.stderr || r.stdout).trim().slice(0, 4000) || 'no output'}`);
  }
}

/**
 * The one rule every tool result follows (tools/mcp-core.js applies it to each result):
 *
 * - The structured result, serialized, is at most `limits.maxInlineResultBytes`. A larger one is
 *   cut: its long lists are shortened to their first items (strings to 4,000 characters), with
 *   `truncated: true` and `omitted` (for each list cut, by JSON pointer, how many items were left
 *   out; "removed" for a property dropped). When that is not enough, only the properties the
 *   tool's output schema requires are kept, emptied of lists, so a cut result still fits its
 *   schema. A tool that writes (`writeFile`) also writes the whole result to
 *   build/mcp/<tool>-<hash of the arguments>.json and names it in `fullReport`: the name depends
 *   on the call only, so repeating the call rewrites the same file. A reading tool writes nothing.
 * - The readable text is at most `limits.maxTextBytes`, cut at a line with a note of what was cut.
 *   The JSON text block beside it is the structured result itself, so it is bounded by the first rule.
 *
 * Returns { structured, text, file, cut }.
 */
export function boundResult({ root, tool, args = {}, structured, text, schema = null, limits = LIMITS, writeFile = false }) {
  const size = (v) => Buffer.byteLength(JSON.stringify(v));
  const limit = limits.maxInlineResultBytes;
  let out = structured, file = null, cut = false;
  if (size(structured) > limit) {
    cut = true;
    if (writeFile) {
      const hash = crypto.createHash('sha256').update(`${tool}\0${canonicalJson(args)}`).digest('hex').slice(0, 16);
      file = writeOut(root, `build/mcp/${tool}-${hash}.json`, JSON.stringify(structured, null, 1), { label: 'report' }).path;
    }
    const mark = (o, omitted) => Object.assign(o, { truncated: true }, file ? { fullReport: file } : {}, Object.keys(omitted).length ? { omitted } : {});
    let small = null;
    for (const keep of [50, 25, 12, 6, 3, 1, 0]) {
      const omitted = {};
      const o = mark(trimArrays(structured, keep, '', omitted), omitted);
      if (size(o) <= limit) { small = o; break; }
    }
    for (const strLen of [1000, 120]) {
      if (small) break;
      const omitted = {};
      const o = mark(requiredOnly(structured, schema, strLen, omitted), omitted);
      if (size(o) <= limit || strLen === 120) small = o;
    }
    out = small;
  }
  let t = text;
  const note = cut ? `\n\nThe result was too large to return whole: ${file ? `the full result is in ${file}` : 'long lists were cut to their first items (this tool writes no files; narrow the request, or run the command-line tool for everything)'}.` : '';
  const room = limits.maxTextBytes - Buffer.byteLength(note);
  if (Buffer.byteLength(t) > room) {
    const total = Buffer.byteLength(t);
    let head = Buffer.from(t).subarray(0, Math.max(0, room - 200)).toString('utf8').replace(/\uFFFD$/, '');
    if (head.lastIndexOf('\n') > head.length / 2) head = head.slice(0, head.lastIndexOf('\n'));
    t = `${head}\n… (this text was cut: ${total - Buffer.byteLength(head)} more bytes of ${total}; the structured result${cut ? ' says what was kept' : ' below is whole'})`;
  }
  return { structured: out, text: t + note, file, cut };
}

/** JSON with sorted keys: the same arguments give the same text. */
function canonicalJson(v) {
  if (Array.isArray(v)) return `[${v.map(canonicalJson).join(',')}]`;
  if (v && typeof v === 'object') return `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canonicalJson(v[k])}`).join(',')}}`;
  return JSON.stringify(v);
}

const pointerOf = (at, k) => `${at}/${String(k).replace(/~/g, '~0').replace(/\//g, '~1')}`;

function trimArrays(v, n, at, omitted) {
  if (Array.isArray(v)) {
    if (v.length > n) omitted[at || '/'] = v.length - n;
    return v.slice(0, n).map((x, i) => trimArrays(x, n, pointerOf(at, i), omitted));
  }
  if (typeof v === 'string' && v.length > 4000) return `${v.slice(0, 4000)}… (cut)`;
  if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, trimArrays(x, n, pointerOf(at, k), omitted)]));
  return v;
}

/** The last resort: the properties the schema requires, lists emptied, objects kept to their plain values. */
function requiredOnly(v, schema, strLen, omitted) {
  const required = new Set(schema?.required ?? []);
  const cutStr = (x) => (typeof x === 'string' && x.length > strLen ? `${x.slice(0, strLen)}… (cut)` : x);
  const out = {};
  for (const [k, x] of Object.entries(v)) {
    const at = pointerOf('', k);
    if (!required.has(k)) { omitted[at] = 'removed'; continue; }
    if (Array.isArray(x)) { out[k] = []; if (x.length) omitted[at] = x.length; }
    else if (x && typeof x === 'object') {
      out[k] = {};
      for (const [kk, y] of Object.entries(x)) {
        if (y === null || typeof y !== 'object') out[k][kk] = cutStr(y);
        else omitted[pointerOf(at, kk)] = 'removed';
      }
      if (strLen < 1000 && Buffer.byteLength(JSON.stringify(out[k])) > 2 * strLen) { out[k] = {}; omitted[at] = 'removed'; }
    } else out[k] = cutStr(x);
  }
  return out;
}
