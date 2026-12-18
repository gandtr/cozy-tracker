/**
 * The MCP server's workspace: the one directory its tools read and write, the limits every call
 * runs under, and the child processes that do the heavy work. Node only; no protocol here.
 *
 * Paths a tool takes are relative to the workspace. An absolute path, a path that leaves the
 * workspace lexically (`..`) and one that leaves it through a symlink are refused: the deepest
 * part of the path that exists is resolved with realpath and must still be inside the
 * workspace's own real path.
 */
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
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
  maxRenderSeconds: 600, // audio rendered by render_song, render_wav and check_adaptive
  maxInlineResultBytes: 48 * 1024, // structured results above this are written to a file and summarised
  maxChildOutputBytes: 32 * 1024 * 1024, // what a child process may print before it is stopped
  maxConcurrentCalls: 4, // tool calls running at once; more are refused, not queued
  maxPaths: 32, // paths in one call (compare_loudness, listening_status)
});

/** A refusal or failure a tool reports to the model (a tool error, isError), not a protocol error. */
export class ToolError extends Error {}

const toPosix = (p) => p.split(path.sep).join('/');

/**
 * The workspace's real path. Throws when `dir` is not a directory.
 */
export function workspaceRoot(dir) {
  const real = fs.realpathSync.native(path.resolve(dir));
  if (!fs.statSync(real).isDirectory()) throw new Error(`${dir} is not a directory`);
  return real;
}

/**
 * Resolve `rel` inside the workspace `root` (a real path). `kind`: 'file' (an existing file to
 * read), 'path' (an existing file or directory to read), 'output' (a file to write: it may be
 * missing; an existing directory is refused), 'outdir' (a directory to write into). Returns { abs, rel } where `abs` is the real
 * location and `rel` the workspace-relative spelling with forward slashes. Throws ToolError.
 */
export function resolvePath(root, rel, { kind = 'file', label = 'path' } = {}) {
  if (typeof rel !== 'string' || rel === '') throw new ToolError(`${label}: give a path relative to the workspace`);
  if (rel.includes('\0')) throw new ToolError(`${label}: a path may not contain a NUL character`);
  if (path.isAbsolute(rel) || path.win32.isAbsolute(rel) || /^[a-zA-Z]:/.test(rel))
    throw new ToolError(`${label}: ${JSON.stringify(rel)} is absolute; give a path relative to the workspace`);
  const lexical = path.resolve(root, rel);
  const inside = (p) => { const r = path.relative(root, p); return r === '' || (!r.startsWith('..') && !path.isAbsolute(r)); };
  if (!inside(lexical)) throw new ToolError(`${label}: ${JSON.stringify(rel)} leaves the workspace`);
  // The deepest existing part, resolved; the missing rest cannot be a link (it is not there).
  let cur = lexical;
  const missing = [];
  for (;;) {
    let st = null;
    try { st = fs.lstatSync(cur); } catch { /* not there */ }
    if (st) break;
    missing.unshift(path.basename(cur));
    cur = path.dirname(cur);
  }
  let real;
  try { real = fs.realpathSync.native(cur); } catch {
    throw new ToolError(`${label}: ${JSON.stringify(rel)} goes through a symlink that points nowhere`);
  }
  if (!inside(real)) throw new ToolError(`${label}: ${JSON.stringify(rel)} leads out of the workspace through a symlink`);
  const abs = path.join(real, ...missing);
  const relOut = toPosix(path.relative(root, abs)) || '.';
  if (kind === 'file' || kind === 'path') {
    if (missing.length) throw new ToolError(`${label}: ${relOut} does not exist`);
    const st = fs.statSync(abs);
    if (kind === 'file' && !st.isFile()) throw new ToolError(`${label}: ${relOut} is not a file`);
    if (st.isFile() && st.size > LIMITS.maxFileBytes)
      throw new ToolError(`${label}: ${relOut} is ${st.size} bytes, over the ${LIMITS.maxFileBytes}-byte limit for one input`);
  } else if (kind === 'outdir') {
    if (!missing.length && !fs.statSync(abs).isDirectory()) throw new ToolError(`${label}: ${relOut} is a file, not a directory`);
  } else {
    if (relOut === '.') throw new ToolError(`${label}: name a file, not the workspace itself`);
    if (!missing.length && fs.statSync(abs).isDirectory()) throw new ToolError(`${label}: ${relOut} is a directory`);
  }
  return { abs, rel: relOut };
}

/** A song read from the workspace: { song, abs, rel }. Throws ToolError on a bad file. */
export function readSongFile(root, rel, label = 'path') {
  const f = resolvePath(root, rel, { kind: 'file', label });
  let song;
  try { song = JSON.parse(fs.readFileSync(f.abs, 'utf8')); } catch (e) { throw new ToolError(`${f.rel} is not JSON: ${e.message}`); }
  return { song, ...f };
}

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

/**
 * The `file` samples of a song, each checked against the workspace (the tools resolve them
 * against the working directory, which is the workspace). Returns their real paths.
 */
export function songSampleInputs(root, song) {
  const out = [];
  (Array.isArray(song?.samples) ? song.samples : []).forEach((s, i) => {
    if (typeof s?.file === 'string' && s.file !== '') out.push(resolvePath(root, s.file, { kind: 'file', label: `samples[${i}].file` }).abs);
  });
  return out;
}

/** Check a path's extension; `exts` like ['.it', '.mod']. */
export function requireExt(rel, exts, label = 'path') {
  if (!exts.some((e) => rel.toLowerCase().endsWith(e))) throw new ToolError(`${label}: ${rel} must end in ${exts.join(' or ')}`);
}

/**
 * Run a Node script of this package as a child process in the workspace, with a wall clock and
 * an abort signal. Resolves { code, stdout, stderr }; rejects with ToolError when stopped.
 */
export function runTool(script, args, { cwd, timeoutMs, signal, limits = LIMITS } = {}) {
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
 * What a set of files looks like on disk, to tell afterwards which ones a command wrote:
 * snapshot(files) before, written(files, before) after.
 */
export function snapshot(files) {
  return new Map(files.map((f) => [f, stamp(f)]));
}
export function written(files, before, root) {
  const out = [];
  for (const f of files) {
    const now = stamp(f);
    if (now !== null && now !== before.get(f)) out.push({ path: toPosix(path.relative(root, f)), bytes: fs.statSync(f).size });
  }
  return out;
}
const stamp = (f) => {
  const st = fs.statSync(f, { throwIfNoEntry: false });
  return st?.isFile() ? `${st.ino}:${st.size}:${st.mtimeMs}` : null;
};

/** Every file under `dir` (relative to it), for telling which files a command added. */
export function listFiles(dir) {
  const out = new Map();
  const walk = (d) => {
    let names;
    try { names = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
    for (const e of names) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.isFile()) out.set(p, stamp(p));
    }
  };
  walk(dir);
  return out;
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
    const out = resolvePath(root, `build/mcp/${tool}-${stamp}-${crypto.randomBytes(3).toString('hex')}.json`, { kind: 'output', label: 'report' });
    fs.mkdirSync(path.dirname(out.abs), { recursive: true });
    fs.writeFileSync(out.abs, JSON.stringify(structured, null, 1));
    file = out.rel;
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
