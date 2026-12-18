/**
 * listen-core — the listening ledger's data: what a song compiles to (and its hash), the ledger's
 * lines, the `what` an excerpt is named by, and what the ledger says about a song at a build.
 * Node only (it reads the SID driver and the repository's sample files). tools/listen.js is the
 * command; docs/listening.md describes the ledger.
 */
import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import { execFileSync } from 'child_process';
import itwriter from '../vendor/itwriter/index.js';
import { resolveSample } from './resolve-sample.js';
import { assertSong } from './validate-song.js';
import { manifestOf } from './hosted/adaptive.js';
import { compileSid } from './sid-compile.js';
import { readDriver } from './json2sid.js';
import { readWav } from './wav.js';
import { applySampleDef } from './sample-overrides.js';
import { canonical } from './song-diff-core.js';

/** The keys of a ledger line, in the order they are written. */
export const LEDGER_KEYS = Object.freeze(['song', 'build', 'what', 'verdict', 'note', 'by', 'at', 'commit']);
export const VERDICTS = Object.freeze(['ok', 'issue']);
/** Module files status looks at and review takes (libopenmpt renders all but .sid). */
export const MODULE_EXT = /\.(it|xm|s3m|mod|mptm|sid)$/i;

const object = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
export const sha256 = (bytes) => crypto.createHash('sha256').update(bytes).digest('hex');
const HASH = /^[0-9a-f]{64}$/;

/** Whether a parsed JSON value is a song (one json2it or json2sid compiles), not a manifest or other data. */
export const isSong = (v) => object(v) && (object(v.sid) || (Array.isArray(v.patterns) && Array.isArray(v.order)));

/**
 * Whether `status` takes a file as a song: 'song', 'module' or null. A song JSON file (not a
 * *.cozy.json manifest) when it is a song, or when it cannot be read or parsed (it may be a broken
 * song: status says why it cannot be built); a prebuilt module with no song JSON of the same name
 * beside it. A file named outright (`named`) is always taken when its extension fits. Reads the
 * file at `file` and nothing else.
 */
export function songFileKind(file, named = false) {
  if (/\.json$/i.test(file) && !/\.cozy\.json$/i.test(file)) {
    if (named) return 'song';
    try { return isSong(JSON.parse(fs.readFileSync(file, 'utf8'))) ? 'song' : null; } catch { return 'song'; }
  }
  if (MODULE_EXT.test(file) && (named || !fs.existsSync(file.replace(/\.[^./\\]+$/, '.json')))) return 'module';
  return null;
}

/**
 * The build identity: the SHA-256 of everything that decides what is played. The module bytes,
 * and for an adaptive song (or a module with a .cozy.json beside it) the manifest in canonical
 * form (sorted keys), since its sections, layers and loop decide what a game plays.
 */
export function buildHash(bytes, manifest = null) {
  const h = crypto.createHash('sha256').update(bytes);
  if (manifest != null) h.update('\0cozy-manifest\0').update(canonical(manifest));
  return h.digest('hex');
}

/**
 * Compiles a song object as json2it (or json2sid, for a song with a `sid` object) does, without
 * writing anything: { kind: 'it' | 'sid', bytes, manifest (the adaptive manifest or null), build
 * (buildHash) }. `readSample(path)`, when given, supplies the bytes of each `file` sample (a
 * path relative to the repository root) instead of the working tree. Throws with the validator's
 * or compiler's message.
 */
export function compileSong(song, { readSample = null } = {}) {
  const copy = structuredClone(song);
  if (object(copy.sid)) {
    const { psid } = compileSid(copy, { driver: readDriver() });
    const bytes = new Uint8Array(psid);
    return { kind: 'sid', bytes, manifest: null, build: sha256(bytes) };
  }
  assertSong(copy);
  const manifest = manifestOf(copy);
  const sample = (def) => (readSample && def.file
    ? applySampleDef({ name: path.basename(def.file), ...readWav(readSample(def.file)) }, def) : resolveSample(def));
  const compiled = { ...copy, samples: (copy.samples ?? []).map(sample) };
  assertSong(compiled);
  const bytes = new Uint8Array(itwriter(compiled));
  return { kind: 'it', bytes, manifest, build: buildHash(bytes, manifest) };
}

/** The sidecar manifest beside a module (`x.it` → `x.cozy.json`), parsed, or null when there is none. */
export function sidecarOf(file) {
  const m = file.replace(/\.[^./\\]+$/, '.cozy.json');
  if (m === file || !fs.existsSync(m)) return null;
  return { file: m, manifest: JSON.parse(fs.readFileSync(m, 'utf8')) };
}

/**
 * What a file builds: a song JSON compiled (compileSong, plus `song`, the parsed song), or a
 * prebuilt module hashed as it is (with its sidecar manifest when it has one). Throws when the
 * file is neither.
 */
export function buildOf(file) {
  if (/\.json$/i.test(file)) {
    const song = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!isSong(song)) throw new Error(`${file} is not a song (no patterns and order, no sid object)`);
    return { ...compileSong(song), song, source: 'song' };
  }
  if (!MODULE_EXT.test(file)) throw new Error(`${file}: expected a song .json or a module (.it, .xm, .s3m, .mod, .mptm, .sid)`);
  const bytes = new Uint8Array(fs.readFileSync(file));
  const kind = /\.sid$/i.test(file) ? 'sid' : 'module';
  const manifest = kind === 'sid' ? null : sidecarOf(file)?.manifest ?? null;
  return { kind, bytes, manifest, build: buildHash(bytes, manifest), song: null, source: 'module' };
}

// ---------------------------------------------------------------- what

/** `section:<name>@<intensity>` */
export const sectionWhat = (name, level) => `section:${name}@${level}`;
/** `transition:<from>><to>`, with ` via:<bridge>` when it goes through one. */
export const transitionWhat = (from, to, via = null) => `transition:${from}>${to}${via ? ` via:${via}` : ''}`;

const LEVEL = /^(?:0(?:\.\d+)?|1(?:\.0+)?)$/;

/**
 * Why `what` is not a name this song's excerpts can have, or null. `manifest` is the song's
 * adaptive manifest (null for a song without one): sections and transitions must name its
 * sections. `change:` takes any non-empty description.
 */
export function whatError(what, manifest) {
  if (typeof what !== 'string' || !what) return 'what must be a non-empty string';
  if (what === 'whole' || what === 'loop-seam') return null;
  if (what.startsWith('change:')) return what.slice(7).trim() ? null : 'change: needs a description of the pattern, channels and rows';
  const names = object(manifest?.sections) ? Object.keys(manifest.sections) : null;
  if (what.startsWith('section:')) {
    if (!names) return `${what}: the song has no adaptive sections`;
    const at = what.lastIndexOf('@');
    const name = what.slice(8, at), level = what.slice(at + 1);
    if (at < 8 || !names.includes(name)) return `${what}: no section named ${JSON.stringify(at < 8 ? what.slice(8) : name)} (sections: ${names.join(', ')})`;
    if (!LEVEL.test(level) || Number(level) > 1) return `${what}: the intensity after @ must be a number from 0 to 1`;
    return null;
  }
  if (what.startsWith('transition:')) {
    if (!names) return `${what}: the song has no adaptive sections`;
    for (const a of names) for (const b of names) {
      if (a === b) continue;
      if (what === transitionWhat(a, b)) return null;
      for (const v of names) if (v !== a && v !== b && what === transitionWhat(a, b, v)) return null;
    }
    return `${what}: not a transition between two different sections of this song (transition:<from>><to>, optionally " via:<section>")`;
  }
  return `${what}: expected whole, loop-seam, section:<name>@<intensity>, transition:<from>><to>[ via:<name>] or change:<description>`;
}

// ---------------------------------------------------------------- the ledger

/** Errors in one ledger entry (an object with exactly LEDGER_KEYS). */
export function entryErrors(e) {
  if (!object(e)) return ['expected an object'];
  const errors = [];
  const extra = Object.keys(e).filter((k) => !LEDGER_KEYS.includes(k));
  if (extra.length) errors.push(`unknown key ${extra.join(', ')}`);
  for (const k of ['song', 'what', 'by', 'at']) if (typeof e[k] !== 'string' || !e[k]) errors.push(`${k} must be a non-empty string`);
  if (typeof e.build !== 'string' || !HASH.test(e.build)) errors.push('build must be a SHA-256 in lowercase hex');
  if (!VERDICTS.includes(e.verdict)) errors.push(`verdict must be ${VERDICTS.join(' or ')}`);
  if (typeof e.note !== 'string') errors.push('note must be a string');
  if (typeof e.at === 'string' && Number.isNaN(Date.parse(e.at))) errors.push('at must be an ISO 8601 date and time');
  if (!(e.commit === null || (typeof e.commit === 'string' && /^[0-9a-f]{4,64}$/.test(e.commit)))) errors.push('commit must be a hex commit hash or null');
  return errors;
}

/**
 * The entries of a ledger's text (JSON Lines; blank lines are skipped). Throws with every bad
 * line's number when a line does not parse or is not an entry.
 */
export function parseLedger(text, name = 'listening.jsonl') {
  const entries = [], problems = [];
  text.split('\n').forEach((line, i) => {
    if (!line.trim()) return;
    let e;
    try { e = JSON.parse(line); } catch (err) { problems.push(`${name}:${i + 1}: not JSON (${err.message})`); return; }
    const errors = entryErrors(e);
    if (errors.length) problems.push(`${name}:${i + 1}: ${errors.join('; ')}`);
    else entries.push(e);
  });
  if (problems.length) throw new Error(problems.join('\n'));
  return entries;
}

/** A ledger line for an entry: its keys in LEDGER_KEYS order. */
export const ledgerLine = (e) => JSON.stringify(Object.fromEntries(LEDGER_KEYS.map((k) => [k, e[k]])));

/**
 * What the ledger says about the song `key` at `build`. Later lines win: for each `what` the last
 * verdict at this build stands.
 *  - 'issue': some part's last verdict at this build is `issue` (`issues` lists them);
 *  - 'heard': the last `whole` verdict at this build is ok (`parts`: every part whose last
 *    verdict at this build is ok);
 *  - 'stale': no ok `whole` at this build, but one at another build (`earlier`, the last of them);
 *  - 'unheard': none of these (`parts` may still list parts heard at this build).
 * `earlierIssues` lists `issue` verdicts at other builds (not open: the build changed since).
 */
export function songStatus(entries, key, build) {
  const mine = entries.filter((e) => e.song === key);
  const latest = new Map();
  for (const e of mine) if (e.build === build) latest.set(e.what, e);
  const issues = [...latest.values()].filter((e) => e.verdict === 'issue');
  const parts = [...latest.values()].filter((e) => e.verdict === 'ok').map((e) => e.what);
  const earlier = mine.filter((e) => e.build !== build && e.what === 'whole' && e.verdict === 'ok').at(-1) ?? null;
  const earlierIssues = mine.filter((e) => e.build !== build && e.verdict === 'issue');
  const whole = latest.get('whole');
  const state = issues.length ? 'issue' : whole?.verdict === 'ok' ? 'heard' : earlier ? 'stale' : 'unheard';
  return { state, parts, issues, whole: whole ?? null, earlier, earlierIssues };
}

// ---------------------------------------------------------------- git

const git = (dir, args) => {
  try {
    return execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
  } catch {
    return null;
  }
};
/** The short hash of HEAD in the repository that holds `dir`, or null. */
export const gitHead = (dir) => git(dir, ['rev-parse', '--short', 'HEAD'])?.trim() || null;
/** `git config user.name` there, or null. */
export const gitUserName = (dir) => git(dir, ['config', 'user.name'])?.trim() || null;
/** The top folder of the git work tree that holds `dir`, or null. */
export const gitTop = (dir) => git(dir, ['rev-parse', '--show-toplevel'])?.trim() || null;
/** A function reading a file (relative to `top`, a work tree's top folder) at revision `rev` as bytes; it throws when git has none. */
export const gitReader = (top, rev) => (rel) => execFileSync('git', ['-C', top, 'show', `${rev}:${rel.split(path.sep).join('/')}`], { stdio: ['ignore', 'pipe', 'pipe'] });
/** The text of `file` at revision `rev` (resolved by git, so `HEAD~1` works), or null. */
export function gitShow(file, rev) {
  const dir = path.dirname(path.resolve(file));
  return git(dir, ['show', `${rev}:./${path.basename(file)}`]);
}
