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
  maxInlineResultBytes: 48 * 1024, // structured results above this are cut (and kept whole in a file by a writing tool)
  maxChildOutputBytes: 32 * 1024 * 1024, // what a child process may print before it is stopped
  maxConcurrentCalls: 4, // tool calls running at once; more are refused, not queued
  maxPaths: 32, // paths in one call (compare_loudness, listening_status)
});

/** A refusal or failure a tool reports to the model (a tool error, isError), not a protocol error. */
export class ToolError extends Error {}

export const MODULE_EXTS = ['.it', '.mod', '.xm', '.s3m', '.mptm', '.669', '.mtm', '.stm', '.med', '.okt'];
const toPosix = (p) => p.split(path.sep).join('/');
const hasExt = (p, exts) => exts.some((e) => p.toLowerCase().endsWith(e));

/** What a file is, from its real path: 'song', 'module', 'wav' or null. */
export const kindOf = (abs) => (/\.json$/i.test(abs) && !/\.cozy\.json$/i.test(abs) ? 'song' : hasExt(abs, MODULE_EXTS) ? 'module' : /\.wav$/i.test(abs) ? 'wav' : null);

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
 */
export function writeOut(root, destRel, data, { exclusive = false, label = 'output', from = null } = {}) {
  const dest = resolvePath(root, destRel, { kind: 'output', label });
  fs.mkdirSync(path.dirname(dest.abs), { recursive: true });
  resolvePath(root, destRel, { kind: 'output', label }); // the directories just made are still no symlinks
  const put = (target, flag) => (from ? fs.copyFileSync(from, target, fs.constants.COPYFILE_EXCL) : fs.writeFileSync(target, data, { flag }));
  try {
    if (exclusive) put(dest.abs, 'wx');
    else {
      const tmp = path.join(path.dirname(dest.abs), `.cozy-mcp-${crypto.randomBytes(6).toString('hex')}.tmp`);
      try { put(tmp, 'wx'); fs.renameSync(tmp, dest.abs); } catch (e) { fs.rmSync(tmp, { force: true }); throw e; }
    }
  } catch (e) {
    if (e.code === 'EEXIST') throw new ToolError(`${label}: ${dest.rel} exists; pass overwrite: true to replace it`);
    throw e;
  }
  return { path: dest.rel, bytes: fs.statSync(dest.abs).size };
}

// ---- child processes ------------------------------------------------------------------------

/**
 * Run a Node script of this package as a child process in the workspace, with a wall clock and
 * an abort signal. Every path in `args` must be absolute (vetted real paths, or staging paths),
 * and option values are joined to their flag (`--flag=value`) or are plain integers, so nothing a
 * caller names can be read as an option; anything else is refused here. Resolves { code, stdout, stderr }; rejects with ToolError when stopped.
 */
export function runTool(script, args, { cwd, timeoutMs, signal, limits = LIMITS } = {}) {
  const loose = args.find((a) => !(path.isAbsolute(a) || /^--([a-z][a-z-]*(=[\s\S]*)?)?$/.test(a) || /^\d+$/.test(a) || a.startsWith('{') || a === 'status'));
  if (loose !== undefined) throw new Error(`refusing to pass ${JSON.stringify(loose)} to ${script}: paths go to children absolute, options as --flag=value`);
  return new Promise((resolve, reject) => {
    if (signal?.aborted) { reject(new ToolError('cancelled')); return; }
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
    const timer = setTimeout(() => stop(`stopped after the ${Math.round(timeoutMs / 100) / 10} s limit for one call`), timeoutMs);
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

/** Parse a child's JSON output, or throw a ToolError carrying what it printed. */
export function childJson(script, r) {
  try { return JSON.parse(r.stdout); } catch {
    throw new ToolError(`${script} failed (exit ${r.code}): ${(r.stderr || r.stdout).trim().slice(0, 4000) || 'no output'}`);
  }
}

/**
 * Keep a structured result under the inline limit. A copy whose long arrays are cut to their
 * first items is returned, with `truncated: true`. A tool that writes (`writeFile`) also writes
 * the whole result to build/mcp/<tool>-<stamp>.json under the workspace and names it in
 * `fullReport`; a read-only tool writes nothing and only cuts.
 */
export function boundResult(root, tool, structured, limits = LIMITS, { writeFile = false } = {}) {
  const text = JSON.stringify(structured);
  if (Buffer.byteLength(text) <= limits.maxInlineResultBytes) return { structured, file: null, cut: false };
  let file = null;
  if (writeFile) {
    const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\..*/, '');
    file = writeOut(root, `build/mcp/${tool}-${stamp}-${crypto.randomBytes(3).toString('hex')}.json`, JSON.stringify(structured, null, 1), { exclusive: true, label: 'report' }).path;
  }
  const mark = (o) => Object.assign(o, { truncated: true }, file ? { fullReport: file } : {});
  let keep = 50, small;
  do {
    small = mark(trimArrays(structured, keep));
    keep = Math.floor(keep / 2);
  } while (Buffer.byteLength(JSON.stringify(small)) > limits.maxInlineResultBytes && keep >= 1);
  if (Buffer.byteLength(JSON.stringify(small)) > limits.maxInlineResultBytes) small = mark({});
  return { structured: small, file, cut: true };
}

function trimArrays(v, n) {
  if (Array.isArray(v)) return v.slice(0, n).map((x) => trimArrays(x, n));
  if (typeof v === 'string' && v.length > 4000) return `${v.slice(0, 4000)}… (cut)`;
  if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, trimArrays(x, n)]));
  return v;
}
