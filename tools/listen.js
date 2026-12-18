#!/usr/bin/env node
/**
 * listen — hand a person exactly what to listen to, and record what they heard against the
 * build they heard it in. docs/listening.md explains the ledger and what "heard" means.
 *
 *   node tools/listen.js review <song.json | module> [--against old.json | --since <rev>] [--out <dir>]
 *                               [--max-seconds 600] [--max-wall-seconds 120] [--no-level-match]
 *   node tools/listen.js record <verdicts.json> [--by <name>]
 *   node tools/listen.js status [paths...] [--require] [--json] [--no-history]
 *
 * Every command takes --ledger <file> (default: listening.jsonl at the repository root); song
 * paths in the ledger are relative to the ledger's folder. Nothing here plays audio aloud, and
 * nothing here writes a verdict on its own: `record` appends what a person saved from the page.
 */
import fs from 'fs';
import path from 'path';
import { ROOT } from './resolve-sample.js';
import { isMain, parseCli, usageError, outputClash, songSampleFiles } from './cli.js';
import { diffSongs } from './song-diff-core.js';
import { buildOf, compileSong, isSong, songFileKind, whatError, parseLedger, ledgerLine, songStatus, sidecarOf, gitHead, gitUserName, gitShow, gitTop, gitReader, sha256, MODULE_EXT, LEDGER_KEYS } from './listen-core.js';
import { renderReview, DEFAULTS } from './listen-review.js';
import { encodeWav, RATE } from './listen-render.js';
import { pageHtml } from './listen-page.js';
import { itToSong } from './it2json.js';

const USAGE = {
  review: 'Usage: node tools/listen.js review <song.json | module> [--against <old.json> | --since <rev>] [--out <dir>] [--max-seconds 600] [--max-wall-seconds 120] [--no-level-match] [--ledger <file>]',
  record: 'Usage: node tools/listen.js record <verdicts.json> [--by <name>] [--ledger <file>]',
  status: 'Usage: node tools/listen.js status [paths...] [--require] [--json] [--no-history] [--ledger <file>]',
};
const ALL_USAGE = `Usage: node tools/listen.js <review | record | status> ...\n${Object.values(USAGE).join('\n')}`;
const DEFAULT_LEDGER = path.join(ROOT, 'listening.jsonl');
const string = { type: 'string' }, flag = { type: 'boolean', default: false };

class Refusal extends Error {
  constructor(message, exitCode = 1) { super(message); this.exitCode = exitCode; }
}
/** The manifest a review folder is owned by: written by this tool only, with format MANIFEST_FORMAT. */
export const MANIFEST = 'cozy-listen-review.json';
const MANIFEST_FORMAT = 'cozy-listen-review';
const sameFile = (a, b) => { try { return fs.realpathSync(a) === fs.realpathSync(b); } catch { return false; } };
const posix = (p) => p.split(path.sep).join('/');
/** A song's key in the ledger: its path relative to the ledger's folder, with forward slashes. */
const keyOf = (file, ledger) => posix(path.relative(path.dirname(path.resolve(ledger)), path.resolve(file)));
const readLedger = (ledger) => (fs.existsSync(ledger) ? parseLedger(fs.readFileSync(ledger, 'utf8'), path.basename(ledger)) : []);
const short = (h) => h.slice(0, 12);
const seconds = (text, name, min) => {
  const n = Number(text);
  if (!(text.trim() !== '' && Number.isFinite(n) && n >= min)) throw new Refusal(`--${name} takes a number of seconds of at least ${min}, not ${JSON.stringify(text)}`);
  return n;
};

// ---------------------------------------------------------------- review

async function review(args) {
  const { values: v, positionals } = parseCli(USAGE.review, { against: string, since: string, out: string, 'max-seconds': string,
    'max-wall-seconds': string, 'no-level-match': flag, ledger: string }, args, 2);
  if (positionals.length !== 1) usageError(USAGE.review, 'expected one song or module', 2);
  if (v.against !== undefined && v.since !== undefined) usageError(USAGE.review, 'give --against or --since, not both', 2);
  const file = positionals[0], ledger = v.ledger ?? DEFAULT_LEDGER;
  const maxSeconds = v['max-seconds'] === undefined ? DEFAULTS.maxSeconds : seconds(v['max-seconds'], 'max-seconds', 1);
  const maxWallSeconds = v['max-wall-seconds'] === undefined ? DEFAULTS.maxWallSeconds : seconds(v['max-wall-seconds'], 'max-wall-seconds', 1);

  const b = buildOf(file);
  if (b.kind === 'sid') throw new Refusal(`${file} builds a SID tune; review renders through libopenmpt, which does not play SID (status and record work for it)`);
  const inputs = [file, ...(b.song ? songSampleFiles(b.song, ROOT) : []), ...(b.source === 'module' ? [sidecarOf(file)?.file] : [])];
  let old = null, against = null;
  if (v.against !== undefined || v.since !== undefined) {
    if (!b.song) throw new Refusal('--against and --since compare song JSON files; a module has no song to compare');
    let text;
    if (v.against !== undefined) {
      text = fs.readFileSync(v.against, 'utf8');
      inputs.push(v.against);
      against = `${v.against} (--against)`;
    } else {
      text = gitShow(file, v.since);
      if (text === null) throw new Refusal(`git has no ${file} at ${v.since}`);
      against = `${keyOf(file, ledger)} at ${v.since} (--since)`;
    }
    const oldSong = JSON.parse(text);
    if (!isSong(oldSong)) throw new Refusal('the old version is not a song');
    // The old version's sample files come from the same place as the old song: the revision for
    // --since, the working tree for --against (which must still have them).
    const sampleFiles = (oldSong.samples ?? []).map((x) => x?.file).filter((f) => typeof f === 'string' && f);
    let readSample = null;
    if (v.since !== undefined && sampleFiles.length) {
      const top = gitTop(path.dirname(path.resolve(file)));
      if (!top || !sameFile(top, gitTop(ROOT) ?? ROOT))
        throw new Refusal(`--since: the old song has file samples, which must be read as they were at ${v.since}, and ${file} is not in this repository's git work tree, so they cannot be. Use --against with a copy of the old song whose sample files are in place.`);
      const read = gitReader(top, v.since);
      readSample = (rel) => {
        try { return read(posix(path.relative(top, path.resolve(ROOT, rel)))); } catch { throw new Refusal(`--since: git has no sample file ${rel} at ${v.since}`); }
      };
    }
    if (v.against !== undefined) {
      const missing = sampleFiles.filter((f) => !fs.existsSync(path.resolve(ROOT, f)));
      if (missing.length) throw new Refusal(`--against: the old song names sample files that are not there (${missing.join(', ')}), so its sound cannot be built`);
    }
    const compiled = compileSong(oldSong, { readSample });
    if (compiled.kind === 'sid') throw new Refusal('the old version builds a SID tune; review compares IT builds');
    old = { song: oldSong, bytes: compiled.bytes, build: compiled.build };
    inputs.push(...songSampleFiles(oldSong, ROOT));
  }

  const name = path.basename(file).replace(/(\.cozy)?\.[^.]+$/, '');
  const out = v.out ?? path.join(ROOT, 'build', 'review', name);
  const manifestFile = path.join(out, MANIFEST);
  const previous = ownedFiles(out);
  const clashWith = (target) => { const c = outputClash(inputs, [target]); if (c) throw new Refusal(c); };
  for (const f of ['index.html', MANIFEST]) clashWith(path.join(out, f));
  fs.mkdirSync(out, { recursive: true });

  const sameBuild = old && old.build === b.build;
  const diff = old ? diffSongs(old.song, b.song) : null;
  const bpm = b.song?.bpm ?? (() => { try { return itToSong(b.bytes).song.bpm; } catch { return 120; } })();
  const written = [];
  const put = (f, data) => { const target = path.join(out, f); clashWith(target); fs.writeFileSync(target, data); written.push({ name: f, size: data.length, sha256: sha256(data) }); };
  const result = await renderReview({ song: b.song, bytes: b.bytes, manifest: b.manifest, bpm }, {
    old: sameBuild ? null : old, diff: sameBuild ? null : diff, maxSeconds, maxWallSeconds, levelMatch: !v['no-level-match'],
    prefix: b.build.slice(0, 8), encode: (audio, o) => encodeWav(audio, { rate: RATE, ...o }), write: put,
  });
  if (sameBuild) result.notes.unshift('Both versions build the same module, byte for byte: nothing sounding changed, so there is nothing to compare.');
  else if (diff?.identical) result.notes.unshift('The two versions are the same song JSON but build differently: a sample file\'s audio changed (the song diff does not compare sample audio). Listen to the whole song.');

  const meta = { title: b.song?.title || name, song: keyOf(file, ledger), build: b.build, kind: b.kind === 'module' ? path.extname(file).slice(1).toUpperCase() : 'IT',
    review: keyOf(out, ledger), against, summary: diff ? diff.summary : null, notes: result.notes, maxSeconds, seconds: result.seconds };
  put('index.html', Buffer.from(pageHtml(meta, result.excerpts, result.leftOut)));
  const files = written.map((f) => f.name);
  fs.writeFileSync(manifestFile, `${JSON.stringify({ format: MANIFEST_FORMAT, version: 1, song: meta.song, build: b.build, against,
    summary: meta.summary, rate: RATE, maxSeconds, seconds: Math.round(result.seconds * 1000) / 1000, notes: result.notes,
    excerpts: result.excerpts, leftOut: result.leftOut, files: written }, null, 1)}\n`);
  for (const f of previous) if (!files.includes(f)) fs.unlinkSync(path.join(out, f));

  console.log(`${path.join(out, 'index.html')}: ${result.excerpts.length} excerpts, ${result.seconds.toFixed(1)} s of audio (limit ${maxSeconds} s), build ${short(b.build)}`);
  for (const n of result.notes) console.log(`note: ${n}`);
  for (const l of result.leftOut) console.log(`left out: ${l.what}: ${l.reason}`);
  console.log('Open the page in a browser, listen, save verdicts.json, then: node tools/listen.js record verdicts.json');
}

/**
 * The files of a review folder this tool may replace or remove: none for a folder that does not
 * exist or is empty. Otherwise the folder must hold this tool's manifest (MANIFEST, with its
 * format), and every other entry must be a file that manifest lists with the size and SHA-256 it
 * was written with. Anything else, and the tool refuses (exit 2) before touching anything.
 */
function ownedFiles(out) {
  if (!fs.existsSync(out)) return [];
  const no = (why) => new Refusal(`refusing to write a review into ${out}: ${why}. Nothing was touched.`, 2);
  if (!fs.statSync(out).isDirectory()) throw no('it is a file, not a folder');
  const present = fs.readdirSync(out);
  if (!present.length) return [];
  if (!present.includes(MANIFEST)) throw no(`it is not empty and has no ${MANIFEST}, so this tool did not make it`);
  let m;
  try { m = JSON.parse(fs.readFileSync(path.join(out, MANIFEST), 'utf8')); } catch { throw no(`its ${MANIFEST} does not parse`); }
  if (m?.format !== MANIFEST_FORMAT || !Array.isArray(m.files)) throw no(`its ${MANIFEST} is not one this tool wrote`);
  const listed = new Map(m.files.filter((f) => typeof f?.name === 'string').map((f) => [f.name, f]));
  for (const name of present) {
    if (name === MANIFEST) continue;
    const f = listed.get(name), st = fs.lstatSync(path.join(out, name));
    if (!f || !st.isFile() || st.size !== f.size || sha256(fs.readFileSync(path.join(out, name))) !== f.sha256)
      throw no(`${name} is not a file the last review wrote, or it changed since`);
  }
  return present.filter((n) => n !== MANIFEST);
}

// ---------------------------------------------------------------- record

const VERDICT_KEYS = ['what', 'verdict', 'note', 'at', 'files'];
const FILE_KEYS = ['format', 'version', 'song', 'build', 'review', 'verdicts'];

/** Errors in a verdict file's shape (before the song is looked at). */
export function verdictFileErrors(f) {
  if (f === null || typeof f !== 'object' || Array.isArray(f)) return ['expected an object { format, version, song, build, verdicts }'];
  const errors = [];
  const extra = Object.keys(f).filter((k) => !FILE_KEYS.includes(k));
  if (extra.length) errors.push(`unknown key ${extra.join(', ')}`);
  if (f.format !== 'cozy-listen-verdicts' || f.version !== 1) errors.push('format must be "cozy-listen-verdicts" and version 1 (the file the review page saves)');
  if (typeof f.song !== 'string' || !f.song) errors.push('song must be the song\'s path');
  if (typeof f.build !== 'string' || !/^[0-9a-f]{64}$/.test(f.build)) errors.push('build must be a SHA-256 in lowercase hex');
  if (f.review !== undefined && (typeof f.review !== 'string' || !f.review)) errors.push('review must be the review folder\'s path');
  if (!Array.isArray(f.verdicts) || !f.verdicts.length) errors.push('verdicts must be a non-empty list');
  else f.verdicts.forEach((x, i) => {
    const at = `verdicts[${i}]`;
    if (x === null || typeof x !== 'object' || Array.isArray(x)) { errors.push(`${at}: expected { what, verdict, note }`); return; }
    const more = Object.keys(x).filter((k) => !VERDICT_KEYS.includes(k));
    if (more.length) errors.push(`${at}: unknown key ${more.join(', ')}`);
    if (typeof x.what !== 'string' || !x.what) errors.push(`${at}.what must be a non-empty string`);
    if (x.verdict !== 'ok' && x.verdict !== 'issue') errors.push(`${at}.verdict must be ok or issue`);
    if (x.note !== undefined && typeof x.note !== 'string') errors.push(`${at}.note must be a string`);
    if (x.at !== undefined && (typeof x.at !== 'string' || Number.isNaN(Date.parse(x.at)))) errors.push(`${at}.at must be an ISO 8601 date and time`);
    if (x.files !== undefined && !(Array.isArray(x.files) && x.files.every((n) => typeof n === 'string'))) errors.push(`${at}.files must be a list of file names`);
  });
  return errors;
}

function record(args) {
  const { values: v, positionals } = parseCli(USAGE.record, { by: string, ledger: string }, args, 2);
  if (positionals.length !== 1) usageError(USAGE.record, 'expected one verdicts.json', 2);
  const [vfile] = positionals, ledger = v.ledger ?? DEFAULT_LEDGER, dir = path.dirname(path.resolve(ledger));
  let f;
  try { f = JSON.parse(fs.readFileSync(vfile, 'utf8')); } catch (e) { throw new Refusal(`${vfile}: ${e.message}`); }
  const shape = verdictFileErrors(f);
  if (shape.length) throw new Refusal(`${vfile} is not a verdict file:\n  ${shape.join('\n  ')}`);
  const songFile = path.resolve(dir, f.song);
  if (path.isAbsolute(f.song) || !fs.existsSync(songFile)) throw new Refusal(`${vfile} names ${f.song}, which is not a file under ${dir}`);
  const clash = outputClash([vfile, songFile], [ledger]);
  if (clash) throw new Refusal(clash);
  const b = buildOf(songFile);
  if (b.build !== f.build) {
    throw new Refusal(`the listened build is not the current one: ${vfile} was saved for build ${f.build}, and ${f.song} builds ${b.build} now. ` +
      'Nothing was recorded. Review the current version (node tools/listen.js review) and listen again.');
  }
  const bad = f.verdicts.map((x) => whatError(x.what, b.manifest)).filter(Boolean);
  if (bad.length) throw new Refusal(`${vfile}: unknown what:\n  ${bad.join('\n  ')}`);
  // While the review folder the page came from is still there, its manifest must list these
  // excerpts, with these files, for this build: a folder reused for another build means the open
  // page may have played other audio.
  const folder = f.review === undefined ? null : path.resolve(dir, f.review);
  if (folder && fs.existsSync(path.join(folder, MANIFEST))) {
    let m = null;
    try { m = JSON.parse(fs.readFileSync(path.join(folder, MANIFEST), 'utf8')); } catch { /* refused below */ }
    if (m?.build !== f.build) throw new Refusal(`the review folder ${f.review} now holds ${m?.build ? `build ${m.build}` : 'no readable review'}, not build ${f.build}: the page these verdicts came from was replaced, so what was heard is not certain. Nothing was recorded.`);
    for (const x of f.verdicts) {
      const e = (m.excerpts ?? []).find((y) => y.what === x.what);
      const names = e?.files?.map((y) => y.file) ?? [];
      if (!e || (x.files && x.files.join('\n') !== names.join('\n')))
        throw new Refusal(`${x.what}: the review folder ${f.review} lists no such excerpt${x.files ? ` with the files ${x.files.join(', ')}` : ''} for build ${f.build}. Nothing was recorded.`);
    }
  }
  const by = v.by ?? gitUserName(dir);
  if (!by || !by.trim()) throw new Refusal('who listened? Give --by <name> (git config user.name is not set)');
  const entries = readLedger(ledger);
  const now = new Date().toISOString().replace(/\.\d{3}Z$/, 'Z'), commit = gitHead(dir);
  const fresh = [], dup = [];
  for (const x of f.verdicts) {
    const e = { song: f.song, build: f.build, what: x.what, verdict: x.verdict, note: x.note ?? '', by: by.trim(), at: x.at ?? now, commit };
    // A time filled in here is not the listener's: the same verdict recorded again is a duplicate whenever it was.
    const same = (y) => LEDGER_KEYS.every((k) => k === 'commit' || (k === 'at' && x.at === undefined) || y[k] === e[k]);
    if (entries.some(same) || fresh.some(same)) dup.push(e); else fresh.push(e);
  }
  if (fresh.length) {
    const text = fs.existsSync(ledger) ? fs.readFileSync(ledger, 'utf8') : '';
    fs.appendFileSync(ledger, `${text && !text.endsWith('\n') ? '\n' : ''}${fresh.map(ledgerLine).join('\n')}\n`);
  }
  console.log(`${ledger}: recorded ${fresh.length} verdict${fresh.length === 1 ? '' : 's'} for ${f.song} at build ${short(f.build)} by ${by.trim()}${commit ? ` (commit ${commit})` : ''}`);
  if (dup.length) console.log(`skipped ${dup.length} already in the ledger: ${dup.map((e) => e.what).join(', ')}`);
}

// ---------------------------------------------------------------- status

const SKIP_DIRS = new Set(['node_modules', 'build', 'vendor', '.git']);
/**
 * The songs under `paths`: song JSON files (not *.cozy.json manifests), and prebuilt modules with
 * no song JSON of the same name beside them. A file named outright is always taken.
 */
export function findSongs(paths) {
  const out = [];
  const walk = (p, named) => {
    const st = fs.statSync(p);
    if (st.isDirectory()) {
      for (const name of fs.readdirSync(p).sort()) {
        if (name.startsWith('.') || SKIP_DIRS.has(name)) continue;
        walk(path.join(p, name), false);
      }
      return;
    }
    // A JSON file that cannot be read or parsed may be a broken song: listed, and status says why it cannot be built.
    if (songFileKind(p, named)) out.push(p);
  };
  for (const p of paths) walk(p, true);
  return out;
}

/**
 * status. With --no-history, what it reports comes from the ledger and the current build alone:
 * git is not run and no earlier version is compiled, so a stale song says when it was heard and at
 * which build, without a summary of what changed since (the MCP server runs it so, having vetted
 * every file the current build reads).
 */
function status(args) {
  const { values: v, positionals } = parseCli(USAGE.status, { require: flag, json: flag, 'no-history': flag, ledger: string }, args, 2);
  const ledger = v.ledger ?? DEFAULT_LEDGER, dir = path.dirname(path.resolve(ledger));
  const paths = positionals.length ? positionals : ['songs', 'examples', 'demos'].map((d) => path.join(dir, d)).filter((d) => fs.existsSync(d));
  for (const p of positionals) if (!fs.existsSync(p)) throw new Refusal(`${p}: no such file or folder`);
  const entries = readLedger(ledger);
  const rows = findSongs(paths).map((file) => {
    const song = keyOf(file, ledger);
    let b;
    try { b = buildOf(file); } catch (e) { return { song, state: 'unbuildable', error: e.message }; }
    const s = songStatus(entries, song, b.build);
    const row = { song, build: b.build, state: s.state, parts: s.parts };
    if (s.state === 'heard') Object.assign(row, { by: s.whole.by, at: s.whole.at });
    if (s.state === 'issue') row.issues = s.issues.map((e) => ({ what: e.what, note: e.note, by: e.by, at: e.at }));
    if (s.earlier && s.state !== 'heard') {
      row.earlier = { build: s.earlier.build, at: s.earlier.at, by: s.earlier.by, commit: s.earlier.commit };
      if (b.song && s.earlier.commit && !v['no-history']) {
        const text = gitShow(file, s.earlier.commit);
        try {
          if (text !== null) {
            const oldSong = JSON.parse(text);
            row.earlier.since = diffSongs(oldSong, b.song).summary;
            if (compileSong(oldSong).build !== s.earlier.build) row.earlier.caveat = `the song at commit ${s.earlier.commit} builds otherwise than the heard build (it was heard with changes not yet committed), so the diff is from that commit`;
          }
        } catch (e) { row.earlier.since = null; row.earlier.caveat = `the song at commit ${s.earlier.commit} could not be compared: ${e.message}`; }
      }
    }
    if (s.earlierIssues.length && s.state !== 'issue') row.earlierIssues = s.earlierIssues.length;
    return row;
  });
  const count = (st) => rows.filter((r) => r.state === st).length;
  const summary = { songs: rows.length, heard: count('heard'), stale: count('stale'), issue: count('issue'), unheard: count('unheard'), unbuildable: count('unbuildable') };
  if (v.json) console.log(JSON.stringify({ ledger: posix(path.relative(process.cwd(), path.resolve(ledger))) || ledger, songs: rows, summary }, null, 1));
  else {
    const day = (at) => at.slice(0, 10);
    for (const r of rows) {
      const head = `${r.state.padEnd(r.state === 'unbuildable' ? 11 : 8)} ${r.song}${r.build ? `  build ${short(r.build)}` : ''}`;
      let tail = '';
      if (r.state === 'unbuildable') tail = `: cannot be built: ${r.error}`;
      else if (r.state === 'heard') tail = `: whole ok by ${r.by} on ${day(r.at)}; heard: ${r.parts.join(', ')}`;
      else if (r.state === 'issue') tail = `: ${r.issues.length} open issue${r.issues.length === 1 ? '' : 's'} at this build: ${r.issues.map((i) => `${i.what}${i.note ? ` (${JSON.stringify(i.note)})` : ''}`).join('; ')}`;
      else if (r.state === 'stale') tail = `: heard build ${short(r.earlier.build)} on ${day(r.earlier.at)}${r.earlier.commit ? ` (commit ${r.earlier.commit})` : ''}` +
        `${r.earlier.since ? `; since then: ${r.earlier.since}` : v['no-history'] ? '; history not read, so no diff' : r.earlier.commit ? '' : '; no commit recorded, so no diff'}${r.earlier.caveat ? ` (${r.earlier.caveat})` : ''}`;
      else if (r.parts.length) tail = `: never heard whole at this build; parts heard: ${r.parts.join(', ')}`;
      if (r.earlierIssues) tail += ` [${r.earlierIssues} issue${r.earlierIssues === 1 ? '' : 's'} noted at earlier builds]`;
      console.log(head + tail);
    }
    console.log(`summary: ${summary.heard} heard, ${summary.stale} heard an earlier build, ${summary.issue} with an open issue, ${summary.unheard} never heard` +
      `${summary.unbuildable ? `, ${summary.unbuildable} cannot be built` : ''} (${summary.songs} song${summary.songs === 1 ? '' : 's'})`);
  }
  if (v.require && summary.heard !== summary.songs) process.exitCode = 1;
}

// ---------------------------------------------------------------- main

async function main() {
  const [cmd, ...args] = process.argv.slice(2);
  if (!Object.hasOwn(USAGE, cmd ?? '')) usageError(ALL_USAGE, cmd ? `unknown command ${cmd}` : '', 2);
  try {
    if (cmd === 'review') await review(args);
    else if (cmd === 'record') record(args);
    else status(args);
  } catch (e) {
    // A bug shows its stack; anything else (a refusal, a file that is missing, a song that does not build) its message.
    if (e instanceof TypeError || e instanceof ReferenceError) throw e;
    console.error(e.message);
    process.exitCode = e instanceof Refusal ? e.exitCode : cmd === 'status' ? 2 : 1;
  }
}

if (isMain(import.meta.url)) await main();
