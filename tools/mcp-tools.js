/**
 * The MCP server's tools: each a name, a description written for a model that has never seen
 * this project, a JSON Schema for its arguments and its structured result, annotations, and a
 * `run(args, ctx)` that returns { text, structured } or throws ToolError.
 *
 * Cheap pure work (validation, the preset catalog) runs in this process. Everything that
 * compiles, renders or reads a module runs as a child process of the package's own commands
 * (or tools/mcp-worker.js), with the call's wall clock and abort signal: a timeout or a
 * cancellation kills it, and its output never reaches the server's stdout.
 *
 * Files follow tools/mcp-workspace.js: every input and every file it implies is vetted by its
 * real path (vetInput), children get absolute paths and --flag=value options, children write
 * only into a staging directory, and the server puts each result in place (writeOut). A tool
 * that reads writes nothing, not even scratch files in the workspace.
 */
import fs from 'node:fs';
import path from 'node:path';
import { validateSong } from './validate-song.js';
import { outputClash } from './cli.js';
import { PRESETS } from './synth-presets.js';
import { GROUPS, modeOf, presetSample } from './sound-library.js';
import {
  ToolError, kindOf, resolvePath, vetInput, sidecarOf, inlineSong, songSampleInputs, requireExt, requireSongPath, runTool, childJson,
  staging, writeOut, rollback,
} from './mcp-workspace.js';
import { songFileKind } from './listen-core.js';

/** The sentence every result that describes audio ends with. */
export const AUDIO_NOTE = 'These are measurements from a render: nothing was listened to.';
const STATIC_NOTE = 'Read from the data, not from listening: nothing was listened to.';
const LINT_NOTE = 'Checked from the song source by simulation, not from a render: nothing was listened to.';
const LISTEN_NOTE = 'Only a person who listened records a verdict (cozy-listen record, outside this server).';

const FORMATS = { it: '.it', mod: '.mod', sid: '.sid', midi: '.mid' };
const CONVERTER = { it: 'json2it.js', mod: 'json2mod.js', sid: 'json2sid.js', midi: 'json2midi.js' };

// ---- schema helpers ---------------------------------------------------------------------------

const str = (description, extra = {}) => ({ type: 'string', description, ...extra });
const int = (description, extra = {}) => ({ type: 'integer', description, ...extra });
const num = (description, extra = {}) => ({ type: 'number', description, ...extra });
const bool = (description) => ({ type: 'boolean', description });
const arr = (items, description, extra = {}) => ({ type: 'array', items, description, ...extra });
const input = (properties, required = []) => ({ type: 'object', properties, required, additionalProperties: false });
/** An output schema: the tool's own properties plus what a summarised (too large) result carries. */
const output = (properties, required = []) => ({
  type: 'object',
  properties: {
    ...properties,
    truncated: bool('Present and true when the result was too large to return whole: long lists are cut to their first items, and when that is not enough only the required properties are kept.'),
    omitted: { type: 'object', description: 'When truncated: for each list that was cut, by its JSON pointer, how many items were left out ("removed" for a property dropped whole).' },
    fullReport: str('For a tool that writes: the workspace-relative path of the JSON file holding the full result, when truncated. The name depends on the call\'s arguments, so the same call rewrites the same file.'),
  },
  required,
});
const FILE = { type: 'object', properties: { path: str('Workspace-relative path.'), bytes: int('Size in bytes.') }, required: ['path', 'bytes'] };
const FILES = arr(FILE, 'The files this call wrote, relative to the workspace.');
const SONG_PATH = 'Path of a song JSON file, relative to the workspace.';
const CHANNELS = arr(int('A zero-based channel number.', { minimum: 0, maximum: 63 }), '', { minItems: 1, maxItems: 64 });

const RO = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };
// Every tool that writes can replace a file (a build output, or a song when asked to), so all of them are destructive.
// They are idempotent: the same call writes the same files again, its full report (when too large) included.
const WRITES = { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false };

// ---- shared steps -----------------------------------------------------------------------------

const rel = (ctx, abs) => path.relative(ctx.root, abs).split(path.sep).join('/');
/** A child of this call, with what is left of the call's wall clock. */
const run = (ctx, script, args) => runTool(script, args, { cwd: ctx.root, timeoutMs: ctx.clock.left(), limitMs: ctx.timeoutMs, signal: ctx.signal, limits: ctx.limits });
/** A worker's own deadline: what is left of the call, less a margin to report in (at least 500 ms, so a call near its end is stopped by the clock). */
const workerDeadline = (ctx) => Math.max(500, ctx.clock.left() - 2000);
/** What a child printed, with absolute paths given back as workspace paths (`swap`: extra [from, to] pairs). */
const printed = (ctx, r, swap = []) => {
  let text = `${r.stdout}${r.stderr}`.trim();
  for (const [from, to] of [...swap, [`${ctx.root}${path.sep}`, '']]) text = text.split(from).join(to);
  return text;
};

/** A song file and the WAV files it reads, all vetted. */
const songInput = (ctx, p, label = 'path') => vetInput(ctx.root, p, { kinds: ['song'], label });

/** A song file's JSON alone, for tools that read nothing else (its samples are not opened). */
function songOnly(ctx, p, label = 'path') {
  const f = resolvePath(ctx.root, p, { kind: 'file', label });
  if (kindOf(f.abs) !== 'song') throw new ToolError(`${label}: ${f.rel} is not a song (.json)`);
  try { return { ...f, song: JSON.parse(fs.readFileSync(f.abs, 'utf8')) }; } catch (e) { throw new ToolError(`${f.rel} is not JSON: ${e.message}`); }
}

/** Run `fn(dir)` with a fresh staging directory outside the workspace, removed afterwards. */
async function staged(fn) {
  const st = staging();
  try { return await fn(st.dir); } finally { st.done(); }
}

/** Refuse a destination that exists when it may not be replaced (writeOut checks again, atomically). */
function refuseExisting(dest, overwrite, what) {
  if (!overwrite && fs.existsSync(dest.abs)) throw new ToolError(`not ${what}: ${dest.rel} exists; pass overwrite: true to replace it`);
}

/** A song destination that a generator (<name>.gen.js beside it) owns is never written: save_song and import_module alike. */
export function refuseGenerated(ctx, dest, what) {
  const gen = dest.abs.replace(/\.json$/i, '.gen.js');
  let generated = false;
  try { fs.lstatSync(gen); generated = true; } catch { /* no generator */ }
  if (generated) throw new ToolError(`not ${what}: ${rel(ctx, gen)} generates ${dest.rel}; edit the generator and run it, or write to another path`);
}

export function clash(inputs, outputs) {
  const why = outputClash(inputs, outputs);
  if (why) throw new ToolError(why);
}

/**
 * Publish a call's outputs, in order: steps of { rel, from (a staged file) or data, exclusive, label }.
 * The call's deadline is checked before each file. When it has passed, or a write fails, the files
 * this call created and still owns are removed (rollback) and the call fails saying what is where:
 * files another call replaced since are left in place, and files that were replaced (not created)
 * by this call cannot be undone. Returns the files written.
 */
function publish(ctx, steps) {
  const created = [], files = [];
  for (const st of steps) {
    try {
      if (ctx.clock.expired()) throw new ToolError(ctx.clock.message);
      files.push(writeOut(ctx.root, st.rel, st.data ?? null, { from: st.from ?? null, exclusive: Boolean(st.exclusive), label: st.label ?? 'output', created }));
    } catch (e) {
      const { removed, left } = rollback(created);
      const replaced = files.map((f) => f.path).filter((p) => !created.some((c) => c.rel === p));
      const said = [
        removed.length ? `removed what this call had created (${removed.join(', ')})` : '',
        left.length ? `left in place, since another call replaced them: ${left.join(', ')}` : '',
        replaced.length ? `already replaced before it stopped: ${replaced.join(', ')}` : '',
      ].filter(Boolean);
      throw new ToolError(`${e.message}${/\.$/.test(e.message) ? '' : '.'} ${said.length ? `${said.join('; ')}.` : 'Nothing was written.'}`);
    }
  }
  return files;
}

/** A tool's result. tools/mcp-core.js bounds every result by one rule (mcp-workspace.js boundResult). */
const reply = (text, structured) => ({ text, structured });

const withNote = (text, note) => `${text.trimEnd()}\n${note}`;

// ---- the tools --------------------------------------------------------------------------------

const validate_song = {
  name: 'validate_song',
  title: 'Validate a song',
  description: 'Check a cozy-tracker song against the song format and report every error by its path in the JSON. '
    + 'A cozy-tracker song is a JSON object (title, bpm, ticks, samples, patterns, order) that compiles to an Impulse Tracker '
    + 'module, a ProTracker MOD, a C64 SID or MIDI; the format is described in the resource cozy://guide/format. Use this first '
    + 'whenever you write or change a song, before linting or building: the other tools refuse an invalid song. Give either '
    + '`path` (a file in the workspace) or `song` (the song itself, inline). Returns whether the song is valid and the list of '
    + 'errors; also flags `file` samples that point outside the workspace. Reads only.',
  inputSchema: input({
    path: str(SONG_PATH),
    song: { type: ['object', 'string'], description: 'The song itself, as a JSON object (or JSON text), instead of path.' },
  }),
  outputSchema: output({
    source: str('The path checked, or "inline".'),
    kind: { type: 'string', enum: ['it', 'sid'], description: 'it for a sample-based song, sid for a song with a `sid` object.' },
    valid: bool('True when there are no errors.'),
    errors: arr(str('One error, prefixed by where it is.'), 'Format errors, empty when valid.'),
  }, ['source', 'kind', 'valid', 'errors']),
  annotations: { title: 'Validate a song', ...RO },
  async run(a, ctx) {
    if ((a.path === undefined) === (a.song === undefined)) throw new ToolError('give either path or song (one of them)');
    let song, source;
    if (a.path !== undefined) {
      const f = songOnly(ctx, a.path);
      song = f.song; source = f.rel;
    } else { song = inlineSong(a.song, ctx.limits); source = 'inline'; }
    const sid = song !== null && typeof song === 'object' && !Array.isArray(song) && song.sid !== undefined;
    const errors = validateSong(song, { sid });
    if (!errors.length) {
      for (const [i, s] of (Array.isArray(song.samples) ? song.samples : []).entries()) {
        if (typeof s?.file !== 'string') continue;
        try { resolvePath(ctx.root, s.file, { kind: 'file', label: `samples[${i}].file` }); } catch (e) { errors.push(e.message); }
      }
    }
    const text = errors.length ? `${source}: ${errors.length} error(s)\n${errors.map((e) => `  ${e}`).join('\n')}` : `${source}: valid ${sid ? 'SID ' : ''}song`;
    return reply(text, { source, kind: sid ? 'sid' : 'it', valid: !errors.length, errors });
  },
};

const read_song = {
  name: 'read_song',
  title: 'Read a song',
  description: 'Return the JSON of a song file in the workspace, for an assistant that has no file tools of its own: use it before '
    + 'revising a song, then write the revision with save_song. A song whose JSON is larger than the limit of one result (48 KiB) '
    + 'is refused with its size: read it with your own file tools, or summarise it with lint_song, diff_songs or analyze_module. Also says whether a generator (<name>.gen.js) is beside it: such a song is authored in its '
    + 'generator, not in the JSON. Reads only.',
  inputSchema: input({ path: str(SONG_PATH) }, ['path']),
  outputSchema: output({ path: str('The song read.'), song: { type: 'object', description: 'The song JSON.' },
    generator: { type: ['string', 'null'], description: 'The generator beside it, or null.' } }, ['path', 'song', 'generator']),
  annotations: { title: 'Read a song', ...RO },
  async run(a, ctx) {
    const f = songOnly(ctx, a.path);
    const song = f.song;
    if (song === null || typeof song !== 'object' || Array.isArray(song)) throw new ToolError(`${f.rel}: a song is a JSON object`);
    const gen = f.abs.replace(/\.json$/i, '.gen.js');
    const generator = fs.existsSync(gen) ? rel(ctx, gen) : null; // its existence only: nothing is read from it
    const structured = { path: f.rel, song, generator };
    // Returned whole or not at all: a cut song would read as a different song.
    const bytes = Buffer.byteLength(JSON.stringify(structured));
    if (bytes > ctx.limits.maxInlineResultBytes)
      throw new ToolError(`${f.rel} is ${bytes} bytes as a result, over the ${ctx.limits.maxInlineResultBytes}-byte limit of one result, so it is not returned. `
        + 'Read it with your own file tools, or summarise it with lint_song, diff_songs, or build_song then analyze_module.');
    // The song itself is in the structured result and in the JSON text block after this one.
    return { text: `${f.rel}${generator ? ` (generated by ${generator}: edit the generator, not this JSON)` : ''}: ${Buffer.byteLength(JSON.stringify(song))} bytes of song JSON, given whole as \`song\` in the JSON that follows.`, structured };
  },
};

const lint_song = {
  name: 'lint_song',
  title: 'Lint a song',
  description: 'Run the cozy-tracker linter on a song file: it plays the song\'s timeline in a simulation (not a render) and '
    + 'warns about musical hygiene problems a format check cannot see, such as held notes that clash by one or two semitones, '
    + 'more pitched voices at once than the budget, looped notes that never stop, and long silences. Use it after validate_song '
    + 'and before building, and read every warning: each names the order position, pattern and row. `limitations` lists what '
    + 'the simulation could not model (effects or instrument envelopes it does not simulate), so a clean lint is not proof; '
    + 'a render and a person listening are. Returns errors, warnings, notes, limitations and timeline metrics. Reads only.',
  inputSchema: input({
    path: str(SONG_PATH),
    max_ring: int('Optional: the most rows a looped note may ring before it is flagged (default 16).', { minimum: 1, maximum: 100000 }),
    max_voices: int('Optional: the pitched-voice budget, voices sounding at once before a warning (default 4).', { minimum: 1, maximum: 64 }),
  }, ['path']),
  outputSchema: output({
    path: str('The song checked.'),
    title: str('The song title.'),
    errors: arr(str(''), 'Errors that stop the lint (the song is invalid).'),
    warnings: arr({ type: 'object', properties: { order: int(''), pattern: int(''), row: int(''), message: str('') } }, 'Warnings, each at an order position, pattern and row.'),
    notes: arr(str(''), 'Informational notes.'),
    limitations: arr(str(''), 'What the simulation did not model: the lint is partial where these apply.'),
    metrics: { type: 'object', description: 'Timeline metrics: seconds, rows, orders, patterns, the most pitched voices at once, rows per beat.' },
    note: str('The closing sentence: what these numbers are, and that nobody listened.'),
  }, ['path', 'errors', 'warnings', 'limitations', 'note']),
  annotations: { title: 'Lint a song', ...RO },
  async run(a, ctx) {
    const s = songInput(ctx, a.path);
    // lint.js takes option values as the next argument; they are integers checked by the schema.
    const args = [s.abs, '--json'];
    if (a.max_ring !== undefined) args.push('--max-ring', String(a.max_ring));
    if (a.max_voices !== undefined) args.push('--max-voices', String(a.max_voices));
    const r = await run(ctx, 'lint.js', args);
    const rep = childJson('lint.js', r);
    const structured = { path: s.rel, title: rep.title ?? '', errors: rep.errors ?? [], warnings: rep.warnings ?? [], notes: rep.notes ?? [], limitations: rep.limitations ?? [], metrics: rep.metrics ?? {}, note: LINT_NOTE };
    const lines = [];
    for (const e of structured.errors) lines.push(`ERROR: ${e}`);
    for (const w of structured.warnings) lines.push(`  O${w.order} P${w.pattern} r${w.row}: ${w.message}`);
    for (const n of structured.notes) lines.push(`  NOTE: ${n}`);
    for (const n of structured.limitations) lines.push(`  PARTIAL: ${n}`);
    if (!structured.errors.length) lines.push(`${s.rel}: ${structured.warnings.length} warning(s), ${structured.metrics.seconds}s source timeline${structured.limitations.length ? ' (partial simulation)' : ''}`);
    lines.push(LINT_NOTE);
    return reply(lines.join('\n'), structured);
  },
};

const save_song = {
  name: 'save_song',
  title: 'Save a song',
  description: 'Validate a song and write it as a JSON file in the workspace, for an assistant that has no file tools of its own. '
    + 'The song must pass validate_song: an invalid song is refused and nothing is written. The path ends in .json (not .cozy.json, '
    + 'which is reserved for adaptive manifests). An existing file is never replaced '
    + 'unless `overwrite` is true, and a song that has a generator beside it (`<name>.gen.js`) is refused: such a song is '
    + 'authored in its generator, which regenerates the JSON. Use this to create a song before building it, or to store a '
    + 'revision. Returns the path written and its size.',
  inputSchema: input({
    path: str('Where to write the song, relative to the workspace; must end in .json, not .cozy.json (for example songs/theme.json).'),
    song: { type: ['object', 'string'], description: 'The song, as a JSON object (or JSON text).' },
    overwrite: bool('Replace an existing file (default false).'),
  }, ['path', 'song']),
  outputSchema: output({ path: str('The file written.'), bytes: int('Its size.'), replaced: bool('True when an existing file was replaced.'), files: FILES },
    ['path', 'bytes', 'replaced', 'files']),
  annotations: { title: 'Save a song', ...WRITES },
  async run(a, ctx) {
    requireSongPath(a.path);
    const song = inlineSong(a.song, ctx.limits);
    const out = resolvePath(ctx.root, a.path, { kind: 'output' });
    const errors = validateSong(song, { sid: song.sid !== undefined });
    if (errors.length) throw new ToolError(`not saved: the song is invalid (${errors.length} error(s))\n${errors.map((e) => `  ${e}`).join('\n')}`);
    const inputs = songSampleInputs(ctx.root, song);
    clash(inputs, [out.abs]);
    refuseGenerated(ctx, out, 'saved');
    refuseExisting(out, a.overwrite, 'saved');
    const exists = fs.existsSync(out.abs);
    const [file] = publish(ctx, [{ rel: out.rel, data: JSON.stringify(song, null, 1), exclusive: !a.overwrite, label: 'path' }]);
    return { text: `${exists ? 'replaced' : 'wrote'} ${file.path} (${file.bytes} bytes)`, structured: { path: file.path, bytes: file.bytes, replaced: exists, files: [file] } };
  },
};

const build_song = {
  name: 'build_song',
  title: 'Build a song',
  description: 'Compile a song file into a playable file: `it` (Impulse Tracker module, the main target; an adaptive song also '
    + 'gets its .cozy.json manifest beside the module), `mod` (4-channel Amiga ProTracker; the module is also checked with '
    + 'mod-check), `sid` (Commodore 64, for a song with a `sid` object) or `midi` (for a DAW). Use it after validate_song and '
    + 'lint_song, and before render_song or check_adaptive on a module. The default output is build/<name>.<ext> in the '
    + 'workspace; an existing build output there is replaced. Returns the files written and the converter\'s own report, which '
    + 'lists everything the target could not carry and was dropped or approximated: read it. For mod, `check.passed` is false when '
    + 'the module fails mod-check (the project\'s gate for MOD exports): the module is still written so it can be inspected, but '
    + 'the call is reported as an error with the failures listed; fix the song (usually its samples) and build again.',
  inputSchema: input({
    path: str(SONG_PATH),
    format: { type: 'string', enum: Object.keys(FORMATS), description: 'Target: it (default), mod, sid or midi.' },
    output: str('Optional output path relative to the workspace, with the format\'s extension (.it, .mod, .sid, .mid).'),
  }, ['path']),
  outputSchema: output({
    path: str('The song built.'), format: str('The target format.'), files: FILES,
    report: str('What the converter printed: sizes, and what was dropped or approximated.'),
    check: { type: 'object', description: 'For mod: the outcome of mod-check, the project\'s gate for MOD exports.', properties: {
      passed: bool('True when the module passes mod-check. False: the module was written but fails the gate (the call is an error).'),
      failures: arr(str('One failure.'), 'What failed, one line each; empty when passed.'),
      report: str('What mod-check printed.'),
    }, required: ['passed', 'failures', 'report'] },
  }, ['path', 'format', 'files', 'report']),
  annotations: { title: 'Build a song', ...WRITES },
  async run(a, ctx) {
    const format = a.format ?? 'it';
    const ext = FORMATS[format];
    const s = songInput(ctx, a.path);
    const outRel = a.output ?? `build/${path.basename(s.rel, path.extname(s.rel))}${ext}`;
    requireExt(outRel, [ext], 'output');
    const out = resolvePath(ctx.root, outRel, { kind: 'output', label: 'output' });
    // json2it writes an adaptive song's manifest beside the module, and refuses to leave a stale one there.
    const mRel = format === 'it' ? (/\.it$/i.test(out.rel) ? out.rel.replace(/\.it$/i, '.cozy.json') : `${out.rel}.cozy.json`) : null;
    const manifest = mRel && resolvePath(ctx.root, mRel, { kind: 'output', label: 'manifest' });
    clash(s.inputs, [out.abs, manifest?.abs]);
    if (manifest && (s.song.adaptive === undefined || s.song.adaptive === null) && fs.existsSync(manifest.abs))
      throw new ToolError(`refusing to build ${out.rel}: ${manifest.rel} is beside it, and this song has no adaptive block, so the module would be left with a manifest that does not belong to it. Delete or move ${manifest.rel}, or build to another path.`);
    return staged(async (dir) => {
      const tmp = path.join(dir, path.basename(out.abs));
      const tmpManifest = manifest && path.join(dir, path.basename(manifest.abs));
      const swap = [[`${dir}${path.sep}`, `${path.posix.dirname(out.rel) === '.' ? '' : `${path.posix.dirname(out.rel)}/`}`]];
      ctx.progress(`compiling ${s.rel} to ${format}`);
      const r = await run(ctx, CONVERTER[format], [s.abs, tmp]);
      if (r.code !== 0) throw new ToolError(`${CONVERTER[format].replace(/\.js$/, '')} failed: ${printed(ctx, r, swap) || `exit ${r.code}`}`);
      const structured = { path: s.rel, format, files: [], report: printed(ctx, r, swap) };
      if (format === 'mod') {
        ctx.progress('checking the MOD');
        const c = await run(ctx, 'mod-check.js', [tmp]);
        // mod-check exits 0 when the module passes, 1 when it fails (each failure an indented line); anything else is a crash.
        if (c.code !== 0 && c.code !== 1) throw new ToolError(`mod-check could not check the module (exit ${c.code}): ${printed(ctx, c, swap)}`);
        const report = printed(ctx, c, swap);
        structured.check = { passed: c.code === 0, failures: c.code === 0 ? [] : report.split('\n').filter((l) => /^\s+\S/.test(l)).map((l) => l.trim()), report };
      }
      // Nothing is published after the call's deadline: the module and its manifest are checked one by one.
      structured.files.push(...publish(ctx, [{ rel: out.rel, from: tmp },
        ...(tmpManifest && fs.existsSync(tmpManifest) ? [{ rel: manifest.rel, from: tmpManifest, label: 'manifest' }] : [])]));
      const wrote = structured.files.map((f) => `${f.path} (${f.bytes} bytes)`).join(', ');
      if (structured.check?.passed === false) {
        const text = `MOD CHECK FAILED: ${s.rel} → ${wrote} was written, but the module fails mod-check, the project's gate for MOD exports `
          + `(${structured.check.failures.length} failure(s)); do not report it as built. Fix the song (usually the samples named below) and build again.\n`
          + `mod-check:\n${structured.check.report}\nconverter:\n${structured.report}`;
        return { ...reply(text, structured), isError: true };
      }
      let text = `${s.rel} → ${wrote}\n${structured.report}`;
      if (structured.check) text += `\nmod-check: passed\n${structured.check.report}`;
      return reply(text, structured);
    });
  },
};

const RENDER_OUTPUT = {
  path: str('What was rendered.'),
  seconds: num('Rendered length in seconds.'), rate: int('Sample rate.'),
  peak: num('Sample peak, full scale 1.'), peakDbfs: { type: ['number', 'null'], description: 'Peak in dBFS (null for silence).' },
  rms: num('RMS, full scale 1.'), rmsDbfs: { type: ['number', 'null'], description: 'RMS in dBFS.' },
  clippedSamples: int('Samples past full scale.'),
  loudness: { type: 'object', description: 'ITU-R BS.1770 loudness: status, integratedLufs, shortTermMaxLufs, truePeakDbtp (null when not measurable).' },
  stoppedAtAudioLimit: bool('True when the render stopped at the server\'s audio limit while the module still played.'),
  timedOut: bool('True when the render stopped at the wall-clock limit.'),
  renderedSeconds: num('All audio this call rendered, in seconds (within the server\'s limit per call).'),
  listened: { type: 'boolean', const: false, description: 'Always false: these are measurements; nobody listened.' },
};
const RENDER_INPUT = {
  solo: { ...CHANNELS, description: 'Render only these zero-based channels.' },
  mute: { ...CHANNELS, description: 'Silence these zero-based channels.' },
  rate: { type: 'integer', enum: [22050, 44100, 48000], description: 'Sample rate in Hz (default 48000).' },
};

/** Render a song (compiled in memory) or a module in the worker; `wavRel` writes a WAV too. */
async function renderAndMeasure(a, ctx, { tool, wavRel = null }) {
  if (a.solo && a.mute) throw new ToolError('give solo or mute, not both');
  // What the input is comes from its real path, here and in the worker alike.
  const inFile = vetInput(ctx.root, a.path, { kinds: ['song', 'module'] });
  const isSong = inFile.kind === 'song';
  let wav = null;
  if (wavRel !== null) {
    const wRel = wavRel || `build/${path.basename(inFile.rel, path.extname(inFile.rel))}.wav`;
    requireExt(wRel, ['.wav'], 'output');
    wav = resolvePath(ctx.root, wRel, { kind: 'output', label: 'output' });
    clash(inFile.inputs, [wav.abs]);
  }
  const { m, file } = await staged(async (dir) => {
    ctx.progress(`rendering ${inFile.rel}`);
    const tmp = wav && path.join(dir, 'render.wav');
    const job = { op: 'render', input: inFile.abs, label: inFile.rel, wav: tmp, rate: a.rate ?? 48000,
      solo: a.solo ?? null, mute: a.mute ?? null, maxSeconds: ctx.limits.maxRenderSeconds, deadlineMs: workerDeadline(ctx) };
    const r = await run(ctx, 'mcp-worker.js', [JSON.stringify(job)]);
    const res = childJson('mcp-worker.js', r);
    if (res.error) throw new ToolError(res.error);
    return { m: res, file: wav ? publish(ctx, [{ rel: wav.rel, from: tmp }])[0] : null }; // not after the call's deadline
  });
  const structured = { path: inFile.rel, seconds: m.seconds, rate: m.rate, peak: m.peak, peakDbfs: m.peakDbfs, rms: m.rms, rmsDbfs: m.rmsDbfs,
    clippedSamples: m.clippedSamples, loudness: m.loudness, stoppedAtAudioLimit: m.truncated, timedOut: m.timedOut, renderedSeconds: m.seconds, listened: false };
  if (file) Object.assign(structured, { wav: file.path, files: [file] });
  structured.note = AUDIO_NOTE;
  const only = a.solo ? ` (solo ${a.solo.join(',')})` : a.mute ? ` (muted ${a.mute.join(',')})` : '';
  const lvl = (x, u) => (x === null ? `-inf ${u}` : `${x} ${u}`);
  const L = m.loudness;
  const lines = [
    `${inFile.rel}${only}: ${m.seconds} s at ${m.rate} Hz${isSong ? ' (compiled in memory)' : ''}`,
    `peak ${m.peak} (${lvl(m.peakDbfs, 'dBFS')}), rms ${m.rms} (${lvl(m.rmsDbfs, 'dBFS')}), clipped samples: ${m.clippedSamples}`,
    `loudness: integrated ${lvl(L.integratedLufs, 'LUFS')}${L.status === 'ok' ? '' : ` (${L.status})`}, short-term max ${lvl(L.shortTermMaxLufs, 'LUFS')}, true peak ${lvl(L.truePeakDbtp, 'dBTP')}`,
  ];
  if (m.peak === 0) lines.push('WARNING: silence');
  if (m.peak > 1) lines.push('WARNING: clipping: lower mixvol or sample volumes');
  if (m.truncated) lines.push(`WARNING: stopped at the ${ctx.limits.maxRenderSeconds} s render limit; the module plays on`);
  if (m.timedOut) lines.push('WARNING: stopped at the wall-clock limit before the end');
  if (file) lines.push(`wrote ${file.path} (${file.bytes} bytes)`);
  lines.push(AUDIO_NOTE);
  return reply(lines.join('\n'), structured);
}

const render_song = {
  name: 'render_song',
  title: 'Render and measure',
  description: 'Render a song or a module offline through libopenmpt (the same player the browser and the game runtime use) and '
    + 'measure the audio: duration, peak and RMS in dBFS, clipped samples, integrated loudness (LUFS), short-term maximum and '
    + 'true peak (dBTP). Use it after building to check levels: aim for a peak below 0 dBFS with no clipped samples, an RMS '
    + 'well above silence, and the length you planned. A song (.json) is compiled in memory; a module (.it, .mod, .xm, .s3m ...) '
    + 'is read as it is. `solo` or `mute` render stems (zero-based channels). Writes nothing: render_wav writes the audio to a '
    + 'file. These numbers are measurements, not a judgement of the music: nobody listens here. A render stops at the '
    + 'server\'s audio limit (see `stoppedAtAudioLimit`).',
  inputSchema: input({ path: str('Path of a song JSON file or a module, relative to the workspace.'), ...RENDER_INPUT }, ['path']),
  outputSchema: output({ ...RENDER_OUTPUT, note: str('The closing sentence: what these numbers are, and that nobody listened.') },
    ['path', 'seconds', 'peak', 'rms', 'clippedSamples', 'loudness', 'listened', 'note']),
  annotations: { title: 'Render and measure', ...RO },
  run: (a, ctx) => renderAndMeasure(a, ctx, { tool: 'render_song' }),
};

const render_wav = {
  name: 'render_wav',
  title: 'Render to a WAV file',
  description: 'Render a song or a module through libopenmpt, as render_song does, and write the audio as a 16-bit stereo WAV '
    + 'file in the workspace (default build/<name>.wav; an existing file there is replaced), for a person to listen to or for '
    + 'another tool. `solo` or `mute` write a stem. Returns the file written and the same measurements as render_song. Use '
    + 'render_song when you only need the numbers. Nobody listens here: hand the file to a person.',
  inputSchema: input({
    path: str('Path of a song JSON file or a module, relative to the workspace.'),
    output: str('Optional WAV path relative to the workspace, ending in .wav (default build/<name>.wav).'),
    ...RENDER_INPUT,
  }, ['path']),
  outputSchema: output({ ...RENDER_OUTPUT, wav: str('The WAV written.'), files: FILES, note: str('The closing sentence: what these numbers are, and that nobody listened.') },
    ['path', 'seconds', 'peak', 'rms', 'clippedSamples', 'loudness', 'listened', 'wav', 'files', 'note']),
  annotations: { title: 'Render to a WAV file', ...WRITES },
  run: (a, ctx) => renderAndMeasure(a, ctx, { tool: 'render_wav', wavRel: a.output ?? '' }),
};

const analyze_module = {
  name: 'analyze_module',
  title: 'Analyze a module',
  description: 'Read a built module (.it, .mod, .xm, .s3m ...) and report its structure and statistics: title, duration, tempo '
    + 'and speed, channels, the order list, pattern, sample and instrument names, note and effect counts. With `pattern`, '
    + 'return that one pattern decoded as a text grid instead (one line per row; per channel: note, instrument, volume column, '
    + 'effect), which shows exactly what was written. Use it to confirm a build contains what you meant, or to read a module '
    + 'someone else made. Reads only.',
  inputSchema: input({
    path: str('Path of a module file, relative to the workspace.'),
    pattern: int('Optional: a pattern number to decode as a grid.', { minimum: 0, maximum: 65535 }),
  }, ['path']),
  outputSchema: output({
    path: str('The module read.'),
    analysis: { type: 'object', description: 'Structure and statistics (without pattern).' },
    pattern: int('The pattern decoded (with pattern).'),
    grid: str('The decoded pattern grid (with pattern).'),
    note: str('The closing sentence: what these numbers are, and that nobody listened.'),
  }, ['path', 'note']),
  annotations: { title: 'Analyze a module', ...RO },
  async run(a, ctx) {
    const f = vetInput(ctx.root, a.path, { kinds: ['module'] });
    if (a.pattern === undefined) {
      const r = await run(ctx, 'analyze.js', [f.abs]);
      if (r.code !== 0) throw new ToolError(`analyze failed: ${printed(ctx, r)}`);
      const analysis = childJson('analyze.js', r);
      const t = `${f.rel}: "${analysis.title ?? ''}", ${analysis.format}, ${analysis.duration} s, tempo ${analysis.tempo} speed ${analysis.speed}, `
        + `${analysis.channels} channels, ${analysis.patterns} patterns, order length ${analysis.orders}, ${analysis.samples} samples, ${analysis.instruments} instruments`;
      return reply(withNote(t, STATIC_NOTE), { path: f.rel, analysis, note: STATIC_NOTE });
    }
    const r = await run(ctx, 'analyze.js', [f.abs, `--pattern=${a.pattern}`]);
    if (r.code !== 0) throw new ToolError(`analyze failed: ${printed(ctx, r)}`);
    return reply(withNote(`${f.rel} pattern ${a.pattern}:\n${r.stdout.trimEnd()}`, STATIC_NOTE), { path: f.rel, pattern: a.pattern, grid: r.stdout, note: STATIC_NOTE });
  },
};

const check_adaptive = {
  name: 'check_adaptive',
  title: 'Check an adaptive song',
  description: 'Check an adaptive song the way a game plays it. An adaptive song has an `adaptive` block: layers (channels that '
    + 'drop in and out with the game\'s intensity) and sections (ranges of the order list the game jumps between). A plain render '
    + 'never plays those jumps; this check renders every section\'s loop seam, every layer level and every transition, and '
    + 'reports waits (how long a change can take), level jumps and clicks at seams, silent layers and sections that never wrap. '
    + 'Give a song (.json, compiled in memory) or a module with its .cozy.json manifest beside it (or `manifest`). '
    + '`runtime: "godot"` adds what the frame-polled Godot runtime cannot schedule reliably, at `fps`. `max_wait` fails a '
    + 'section whose longest order lasts longer (seconds). Returns the summary and the findings; when the result is too large, '
    + 'its long lists are cut (this tool writes no files: run the adaptive-check command for everything). Measurements from '
    + 'renders; nobody listens. Reads only.',
  inputSchema: input({
    path: str('Path of an adaptive song (.json) or a module (.it), relative to the workspace.'),
    manifest: str('Optional: the module\'s manifest, when it is not <module>.cozy.json beside it.'),
    runtime: { type: 'string', enum: ['web', 'godot'], description: 'web (default) or godot (adds the Godot wrapper\'s profile).' },
    fps: num('With runtime godot: the game\'s frame rate (default 60).', { exclusiveMinimum: 0, maximum: 1000 }),
    max_wait: num('Fail a section whose longest order lasts longer than this many seconds.', { exclusiveMinimum: 0 }),
    via: arr(str('A section name.'), 'Extra bridge sections to route transitions through.', { maxItems: 32 }),
  }, ['path']),
  outputSchema: output({
    path: str('What was checked.'),
    summary: { type: 'object', description: 'checked, failed, warnings, notes, skipped, renderedSeconds, wallSeconds.' },
    passed: bool('True when no check failed.'),
    renderedSeconds: num('All audio this call rendered, in seconds: passes, transitions and the Godot profile, within the server\'s limit per call; what did not fit is listed as not checked.'),
    result: { type: 'object', description: 'The full structured result (docs/adaptive-check.md, resource cozy://docs/adaptive-check).' },
    listened: { type: 'boolean', const: false, description: 'Always false: these are measurements; nobody listened.' },
    note: str('The closing sentence: what these numbers are, and that nobody listened.'),
  }, ['path', 'summary', 'passed', 'listened', 'note']),
  annotations: { title: 'Check an adaptive song', ...RO },
  async run(a, ctx) {
    if (a.fps !== undefined && a.runtime !== 'godot') throw new ToolError('fps is the Godot profile\'s frame rate: give it with runtime "godot"');
    const f = vetInput(ctx.root, a.path, { kinds: ['song', 'module'] });
    const args = [f.abs];
    let source = f.rel;
    if (f.kind === 'song' && a.manifest !== undefined) throw new ToolError('manifest goes with a module; a song carries its adaptive block');
    if (f.kind === 'module') {
      const m = a.manifest !== undefined ? resolvePath(ctx.root, a.manifest, { kind: 'file', label: 'manifest' }).abs : sidecarOf(ctx.root, f.abs, 'path');
      if (!m) throw new ToolError(`${f.rel} has no .cozy.json manifest beside it; give manifest`);
      args.push(m);
      source = `${f.rel} + ${rel(ctx, m)}`;
    }
    // The budget bounds all audio the check renders (section passes, transitions, the Godot profile).
    args.push('--json=-', `--max-total-seconds=${ctx.limits.maxRenderSeconds}`, `--max-seconds=${ctx.limits.maxRenderSeconds}`,
      `--max-wall=${Math.max(1, Math.floor(ctx.clock.left() / 1000) - 5)}`);
    if (a.runtime) args.push(`--runtime=${a.runtime}`);
    if (a.fps !== undefined) args.push(`--fps=${a.fps}`);
    if (a.max_wait !== undefined) args.push(`--max-wait=${a.max_wait}`);
    for (const v of a.via ?? []) args.push(`--via=${v}`);
    ctx.progress(`checking ${source}`);
    const r = await run(ctx, 'adaptive-check.js', args);
    if (r.code === 2) throw new ToolError(`adaptive-check: ${printed(ctx, r)}`);
    const result = childJson('adaptive-check.js', r);
    const { formatReport } = await import('./adaptive-check.js');
    const failed = (result.summary?.failed ?? 0) + (result.runtime?.summary?.failed ?? 0);
    const renderedSeconds = Math.round(((result.summary?.renderedSeconds ?? 0) + (result.runtime?.summary?.renderedSeconds ?? 0)) * 10) / 10;
    const structured = { path: source, summary: result.summary, passed: failed === 0, renderedSeconds, result, listened: false, note: AUDIO_NOTE };
    return reply(withNote(formatReport(result, { source }), AUDIO_NOTE), structured);
  },
};

const diff_songs = {
  name: 'diff_songs',
  title: 'Diff two songs',
  description: 'Compare two versions of a song musically, not as text: which settings, samples, patterns (notes, volumes, '
    + 'effects by row and channel) and order positions changed, with patterns and samples matched even when they moved or '
    + 'were renamed. Use it after revising a song to confirm that only what you meant to change changed, and to describe the '
    + 'change. Returns a one-line summary, a readable report and the structured diff. Reads only.',
  inputSchema: input({ old: str('Path of the earlier song JSON, relative to the workspace.'), new: str('Path of the later song JSON.') }, ['old', 'new']),
  outputSchema: output({
    old: str('The earlier song.'), new: str('The later song.'),
    identical: bool('True when the songs are musically identical.'),
    summary: str('One line describing the change.'),
    diff: { type: 'object', description: 'The structured diff (docs/song-diff.md).' },
  }, ['old', 'new', 'identical', 'summary', 'diff']),
  annotations: { title: 'Diff two songs', ...RO },
  async run(a, ctx) {
    const o = songOnly(ctx, a.old, 'old'), n = songOnly(ctx, a.new, 'new');
    const r = await run(ctx, 'song-diff.js', ['--json', '--', o.abs, n.abs]);
    if (r.code === 2) throw new ToolError(`song-diff: ${printed(ctx, r)}`);
    const diff = childJson('song-diff.js', r);
    const { formatDiff } = await import('./song-diff-core.js');
    return reply(`${o.rel} → ${n.rel}\n${formatDiff(diff)}`, { old: o.rel, new: n.rel, identical: Boolean(diff.identical), summary: diff.summary, diff });
  },
};

const compare_loudness = {
  name: 'compare_loudness',
  title: 'Compare loudness',
  description: 'Measure the loudness of a set of cues (modules or WAV files) side by side, per ITU-R BS.1770 / EBU R 128: '
    + 'integrated loudness in LUFS, short-term maximum, loudness range, true peak in dBTP, and each cue\'s difference from the '
    + 'median of the set (or from `target` LUFS, with the gain that would meet it). Cues further than `tolerance` LU from the '
    + 'reference are outliers. Use it to keep a game\'s soundtrack consistent before shipping. Measurements from renders; '
    + 'nobody listens. Reads only.',
  inputSchema: input({
    paths: arr(str('A module or WAV file, relative to the workspace.'), 'The cues to compare.', { minItems: 1, maxItems: 32 }),
    target: num('Optional target loudness in LUFS (for example -16); without it the median of the set is the reference.', { minimum: -70, maximum: 0 }),
    tolerance: num('Optional: LU from the reference before a cue is an outlier (default 2).', { exclusiveMinimum: 0, maximum: 40 }),
  }, ['paths']),
  outputSchema: output({
    reference: { type: 'object', description: 'kind (median or target) and value in LUFS.' },
    tolerance: num('LU.'),
    cues: arr({ type: 'object' }, 'One row per cue: name, integrated, shortTermMax, range, truePeak, seconds, status, delta, gain, outlier.'),
    outliers: arr(str(''), 'The cues outside the tolerance.'),
    renderedSeconds: num('Audio rendered for the modules, in seconds; a cue past the server\'s limit per call is not measured (status error), one cut short carries a note.'),
    listened: { type: 'boolean', const: false, description: 'Always false: these are measurements; nobody listened.' },
    note: str('The closing sentence: what these numbers are, and that nobody listened.'),
  }, ['reference', 'cues', 'outliers', 'listened', 'note']),
  annotations: { title: 'Compare loudness', ...RO },
  async run(a, ctx) {
    if (a.paths.length > ctx.limits.maxPaths) throw new ToolError(`at most ${ctx.limits.maxPaths} paths in one call`);
    const seen = new Set(), cues = [];
    a.paths.forEach((p, i) => {
      const f = vetInput(ctx.root, p, { kinds: ['module', 'wav'], label: `paths[${i}]` });
      if (!seen.has(f.abs)) { seen.add(f.abs); cues.push({ file: f.abs, label: f.rel }); } // the same file measured once, as cozy-loudness does
    });
    ctx.progress(`measuring ${cues.length} cue(s)`);
    // The worker renders the modules within one audio budget for the whole call.
    const job = { op: 'loudness', cues, target: a.target ?? null, tolerance: a.tolerance ?? 2, rate: 48000,
      maxSeconds: ctx.limits.maxRenderSeconds, deadlineMs: workerDeadline(ctx) };
    const out = childJson('mcp-worker.js', await run(ctx, 'mcp-worker.js', [JSON.stringify(job)]));
    if (out.error) throw new ToolError(out.error);
    return reply(withNote(out.table, AUDIO_NOTE), { ...out.result, renderedSeconds: out.renderedSeconds, listened: false, note: AUDIO_NOTE });
  },
};

const FAMILIES = GROUPS.map(([role]) => role);
const presetInfo = (name) => {
  const p = PRESETS[name];
  return { name, family: p.role, mode: modeOf(p), range: p.range, about: p.about, play: p.play };
};
const PRESET = { type: 'object', properties: {
  name: str('Preset name, used as { "synth": { "preset": name } }.'), family: str('Family.'), mode: str('shot, cycle or loop.'),
  range: arr(str('A note name.'), 'Lowest and highest note where it reads well.'), about: str('What it sounds like, as measured.'), play: str('How to play it.') } };

const list_presets = {
  name: 'list_presets',
  title: 'List the sound library',
  description: 'List the sound library: the named, synthesized instrument presets a song can use instead of sample files '
    + '(drums and percussion, basses, keys and plucked strings, guitars, leads, pads, effects), grouped by family, with each '
    + 'one\'s mode (shot: ends by itself; cycle or loop: holds until cut with ^^), playable range and a one-line description. '
    + 'Use it when choosing instruments; then describe_preset for one preset\'s parameters. A song uses a preset as a sample '
    + '`{ "name": "snare", "synth": { "preset": "snare.tight" } }`. Descriptions report measurements of silent renders, '
    + 'not listening. Reads only.',
  inputSchema: input({ family: { type: 'string', enum: FAMILIES, description: 'Only this family.' } }),
  outputSchema: output({
    count: int('Presets listed.'),
    note: str('What the descriptions are.'),
    families: arr({ type: 'object', properties: { family: str(''), title: str(''), presets: arr(PRESET, '') } }, 'Families in catalog order.'),
  }, ['count', 'families']),
  annotations: { title: 'List the sound library', ...RO },
  async run(a) {
    const families = GROUPS.filter(([role]) => !a.family || role === a.family).map(([family, title]) => ({
      family, title, presets: Object.keys(PRESETS).filter((n) => PRESETS[n].role === family).map(presetInfo),
    }));
    const count = families.reduce((s, f) => s + f.presets.length, 0);
    const lines = [];
    for (const f of families) {
      lines.push(`## ${f.title} (${f.family})`);
      for (const p of f.presets) lines.push(`${p.name} [${p.mode}, ${p.range[0] === p.range[1] ? p.range[0] : `${p.range[0]}–${p.range[1]}`}]: ${p.about}`);
    }
    lines.push(`${count} presets. ${STATIC_NOTE}`);
    return { text: lines.join('\n'), structured: { count, families, note: STATIC_NOTE } };
  },
};

const describe_preset = {
  name: 'describe_preset',
  title: 'Describe a preset',
  description: 'Describe one sound-library preset in full: its family, mode (shot, cycle or loop), the range where it reads '
    + 'well, what it sounds like (as measured), how to play it (articulation: whether it needs a ^^ cut, a volume shape, its '
    + 'own channel), its synthesis parameters (any of which a song may override beside `preset`), and a ready-to-use sample '
    + 'definition. Use it before putting a preset in a song. Reads only.',
  inputSchema: input({ name: str('The preset name, for example snare.tight (list_presets lists them).') }, ['name']),
  outputSchema: output({ ...PRESET.properties, parameters: { type: 'object', description: 'The synthesis parameters.' }, sample: { type: 'object', description: 'A sample definition that uses it.' } },
    ['name', 'family', 'mode', 'range', 'parameters', 'sample']),
  annotations: { title: 'Describe a preset', ...RO },
  async run(a) {
    if (!Object.hasOwn(PRESETS, a.name)) {
      const near = Object.keys(PRESETS).filter((n) => n.split('.')[0] === String(a.name).split('.')[0]);
      throw new ToolError(`no preset named ${JSON.stringify(a.name)}${near.length ? `; in that family: ${near.join(', ')}` : '; list_presets lists them'}`);
    }
    const info = { ...presetInfo(a.name), parameters: PRESETS[a.name].synth, sample: presetSample(a.name) };
    const text = [`${info.name} (${info.family}, ${info.mode}, range ${info.range.join('–')})`, info.about, `How to play it: ${info.play}`,
      `Parameters: ${JSON.stringify(info.parameters)}`, `Use it as: ${JSON.stringify(info.sample)}`, STATIC_NOTE].join('\n');
    return { text, structured: info };
  },
};

const SKIP_DIRS = new Set(['node_modules', 'build', 'vendor', '.git']); // as cozy-listen status
const MAX_SONGS = 200;

/**
 * The songs and modules under `rels` (default songs/, examples/ and demos/), found by cozy-listen
 * status's own rule (songFileKind: a JSON file in a directory is a song only when it parses as one
 * or does not parse at all), each vetted with what it reads. Returns { files: real paths, refused }.
 */
function collectSongs(ctx, rels) {
  const files = [], refused = [], dirs = new Set();
  const named = rels?.length ? rels : ['songs', 'examples', 'demos'].filter((d) => { try { fs.lstatSync(path.join(ctx.root, d)); return true; } catch { return false; } });
  const visit = (p, isNamed, label) => {
    let f;
    try { f = resolvePath(ctx.root, p, { kind: 'path', label }); } catch (e) { if (isNamed) throw e; refused.push(e.message); return; }
    if (fs.statSync(f.abs).isDirectory()) {
      if (dirs.has(f.abs)) return;
      dirs.add(f.abs);
      for (const name of fs.readdirSync(f.abs).sort()) if (!name.startsWith('.') && !SKIP_DIRS.has(name)) visit(path.posix.join(f.rel, name), false, label);
      return;
    }
    // A file named outright is taken by its kind; one found in a directory by the command's own rule.
    const kind = isNamed ? (/\.sid$/i.test(f.abs) ? 'sid' : kindOf(f.abs)) : songFileKind(f.abs);
    if (isNamed && kind !== 'song' && kind !== 'module' && kind !== 'sid') throw new ToolError(`${label}: ${f.rel} is not a song or a module`);
    if (!kind) return; // not a song (a manifest, other data), or a built module beside its song
    try {
      if (kind === 'song') {
        let song = null;
        try { song = JSON.parse(fs.readFileSync(f.abs, 'utf8')); } catch { /* unreadable: status reports it unbuildable */ }
        songSampleInputs(ctx.root, song, f.rel);
      } else if (kind === 'module') sidecarOf(ctx.root, f.abs, f.rel);
    } catch (e) { refused.push(e.message); return; }
    if (files.length >= MAX_SONGS) throw new ToolError(`more than ${MAX_SONGS} songs; name fewer paths`);
    files.push(f.abs);
  };
  named.forEach((p, i) => visit(p, Boolean(rels?.length), rels?.length ? `paths[${i}]` : p));
  return { files, refused };
}

const listening_status = {
  name: 'listening_status',
  title: 'Has a person listened?',
  description: 'Say whether a person has listened to each song\'s current build, from the project\'s listening ledger '
    + '(listening.jsonl in the workspace): heard (a person recorded "ok" for this exact build), stale (heard, but the song '
    + 'changed since: when it was heard and at which build), issue (a person heard this build and noted a problem), or unheard. Use it before you '
    + 'report a song as finished, and say plainly whether anyone listened: lint, levels and checks do not establish musical '
    + 'quality. Give song or module paths, or directories; with none, songs/, examples/ and demos/ are searched. Only a person '
    + 'who listened records a verdict, with the cozy-listen command outside this server: this server cannot record one or '
    + 'prepare a review, and you must never write to the ledger. Reads only.',
  inputSchema: input({ paths: arr(str('A song, module or directory, relative to the workspace.'), 'What to report on.', { maxItems: 32 }) }),
  outputSchema: output({
    ledger: str('The ledger read.'),
    songs: arr({ type: 'object', properties: { song: str(''), build: str(''), state: str('heard, stale, issue, unheard or unbuildable.') } }, 'One row per song.'),
    summary: { type: 'object', description: 'Counts: songs, heard, stale, issue, unheard, unbuildable.' },
    refused: arr(str(''), 'Files not checked because they, or a file they read, lead out of the workspace.'),
    note: str('Who records a verdict.'),
  }, ['ledger', 'songs', 'summary', 'note']),
  annotations: { title: 'Has a person listened?', ...RO },
  async run(a, ctx) {
    if ((a.paths ?? []).length > ctx.limits.maxPaths) throw new ToolError(`at most ${ctx.limits.maxPaths} paths in one call`);
    // The server finds the songs and vets each one, its samples or sidecar, and the ledger; the
    // command gets only those files, by real path, and --no-history: it runs no git and compiles no
    // earlier version (whose samples nobody vetted), so it opens nothing else in the workspace's name.
    const { files, refused } = collectSongs(ctx, a.paths);
    let ledger = path.join(ctx.root, 'listening.jsonl');
    let exists = false;
    try { fs.lstatSync(ledger); exists = true; } catch { /* no ledger yet: nothing heard */ }
    if (exists) ledger = resolvePath(ctx.root, 'listening.jsonl', { kind: 'file', label: 'ledger' }).abs;
    const result = files.length
      ? childJson('listen.js', await run(ctx, 'listen.js', ['status', `--ledger=${ledger}`, '--json', '--no-history', '--', ...files]))
      : { ledger: 'listening.jsonl', songs: [], summary: { songs: 0, heard: 0, stale: 0, issue: 0, unheard: 0, unbuildable: 0 } };
    if (!result.songs) throw new ToolError(`listen status failed: ${JSON.stringify(result).slice(0, 2000)}`);
    if (refused.length) result.refused = refused;
    const lines = result.songs.map((s) => `${s.state.padEnd(8)} ${s.song}${s.build ? `  build ${s.build.slice(0, 12)}` : ''}${s.error ? `: ${s.error}` : ''}`
      + `${s.state === 'stale' && s.earlier ? `: heard build ${s.earlier.build.slice(0, 12)} on ${String(s.earlier.at).slice(0, 10)}; changed since` : ''}`);
    const m = result.summary;
    lines.push(`summary: ${m.heard} heard, ${m.stale} heard an earlier build, ${m.issue} with an open issue, ${m.unheard} never heard (${m.songs} song(s))`);
    for (const r of refused) lines.push(`not checked: ${r}`);
    lines.push(LISTEN_NOTE);
    return reply(lines.join('\n'), { ...result, note: LISTEN_NOTE });
  },
};

const import_module = {
  name: 'import_module',
  title: 'Import a module as a song',
  description: 'Convert an Impulse Tracker module (.it), for example one edited by hand in Schism Tracker or OpenMPT, into '
    + 'cozy-tracker song JSON written in the workspace, so it can be validated, diffed, revised and rebuilt. An adaptive '
    + 'manifest beside the module (<module>.cozy.json) is carried into the song\'s adaptive block. Sample data is written as '
    + 'WAV files into `samples_dir` when given (numbered 01.wav, 02.wav, ...). Every destination is checked before anything is '
    + 'written: an existing song or sample file is replaced only when `overwrite` is true, and otherwise the call is refused '
    + 'naming the files; a song that has a generator beside it (<name>.gen.js) is never replaced. Returns the files written and '
    + 'the report of what did not carry over or was approximated: read it.',
  inputSchema: input({
    path: str('Path of the .it module, relative to the workspace.'),
    output: str('Where to write the song JSON, relative to the workspace (ends in .json, not .cozy.json).'),
    samples_dir: str('Optional directory, relative to the workspace, for the samples as WAV files.'),
    overwrite: bool('Replace an existing song file and existing sample files (default false).'),
  }, ['path', 'output']),
  outputSchema: output({ path: str('The module read.'), output: str('The song written.'), files: FILES, report: str('What the converter printed, including what did not carry over.') },
    ['path', 'output', 'files', 'report']),
  annotations: { title: 'Import a module as a song', ...WRITES },
  async run(a, ctx) {
    // The module and its sidecar manifest, both vetted by their real paths.
    const f = vetInput(ctx.root, a.path, { kinds: ['module'], sidecar: true });
    requireExt(f.abs, ['.it']);
    requireSongPath(a.output ?? '', 'output');
    const out = resolvePath(ctx.root, a.output, { kind: 'output', label: 'output' });
    clash(f.inputs, [out.abs]);
    refuseGenerated(ctx, out, 'imported');
    refuseExisting(out, a.overwrite, 'imported');
    const dir = a.samples_dir === undefined ? null : resolvePath(ctx.root, a.samples_dir, { kind: 'outdir', label: 'samples_dir' });
    const structured = await staged(async (stage) => {
      ctx.progress(`converting ${f.rel}`);
      const job = { op: 'import', input: f.abs, manifest: f.sidecar, samplesDir: dir?.rel ?? null, stage, output: out.rel };
      const res = childJson('mcp-worker.js', await run(ctx, 'mcp-worker.js', [JSON.stringify(job)]));
      if (res.error) throw new ToolError(`it2json: ${res.error}`);
      // Every destination, the song and each sample, is vetted and checked before anything is written.
      const wavs = res.wavs.map((w) => ({ ...w, dest: resolvePath(ctx.root, w.dest, { kind: 'output', label: 'samples_dir' }) }));
      clash(f.inputs, [out.abs, ...wavs.map((w) => w.dest.abs)]);
      if (!a.overwrite) {
        const there = [out, ...wavs.map((w) => w.dest)].filter((d) => fs.existsSync(d.abs)).map((d) => d.rel);
        if (there.length) throw new ToolError(`not imported: ${there.join(', ')} ${there.length === 1 ? 'exists' : 'exist'}; pass overwrite: true to replace ${there.length === 1 ? 'it' : 'them'}, or choose another output or samples_dir. Nothing was written.`);
      }
      // Without overwrite every file is created exclusively, so of two imports racing for the same files only one
      // can create each. The deadline is checked before each file; a call that stops removes the files it
      // created and still owns, and leaves any another call has replaced since.
      const files = publish(ctx, [[res.song, out, 'output'], ...wavs.map((w) => [w.staged, w.dest, 'samples_dir'])]
        .map(([from, dest, label]) => ({ rel: dest.rel, from, exclusive: !a.overwrite, label })));
      return { path: f.rel, output: out.rel, files, report: res.report };
    });
    const files = structured.files;
    return reply(`${f.rel} → ${files.map((x) => x.path).join(', ')}\n${structured.report}`, structured);
  },
};

export const TOOLS = [validate_song, read_song, lint_song, save_song, build_song, render_song, render_wav, analyze_module, check_adaptive, diff_songs,
  compare_loudness, list_presets, describe_preset, listening_status, import_module];

// ---- argument checking ------------------------------------------------------------------------

/**
 * Check `value` against one of the input schemas above (the keywords they use: type, enum,
 * const, minimum, maximum, exclusiveMinimum, minLength, minItems, maxItems, items, properties,
 * required, additionalProperties). Returns a list of messages, empty when it fits.
 */
export function checkArgs(schema, value, at = 'arguments') {
  const errs = [];
  const typeOk = (t, v) => (t === 'integer' ? Number.isInteger(v) : t === 'number' ? typeof v === 'number' && Number.isFinite(v)
    : t === 'array' ? Array.isArray(v) : t === 'object' ? v !== null && typeof v === 'object' && !Array.isArray(v) : t === 'null' ? v === null : typeof v === t);
  const visit = (s, v, where) => {
    const types = s.type === undefined ? null : [].concat(s.type);
    if (types && !types.some((t) => typeOk(t, v))) { errs.push(`${where}: expected ${types.join(' or ')}`); return; }
    if (s.enum && !s.enum.includes(v)) errs.push(`${where}: expected one of ${s.enum.map((x) => JSON.stringify(x)).join(', ')}`);
    if (s.const !== undefined && v !== s.const) errs.push(`${where}: expected ${JSON.stringify(s.const)}`);
    if (typeof v === 'number') {
      if (s.minimum !== undefined && v < s.minimum) errs.push(`${where}: at least ${s.minimum}`);
      if (s.maximum !== undefined && v > s.maximum) errs.push(`${where}: at most ${s.maximum}`);
      if (s.exclusiveMinimum !== undefined && v <= s.exclusiveMinimum) errs.push(`${where}: above ${s.exclusiveMinimum}`);
    }
    if (typeof v === 'string' && s.minLength !== undefined && v.length < s.minLength) errs.push(`${where}: at least ${s.minLength} characters`);
    if (Array.isArray(v)) {
      if (s.minItems !== undefined && v.length < s.minItems) errs.push(`${where}: at least ${s.minItems} item(s)`);
      if (s.maxItems !== undefined && v.length > s.maxItems) errs.push(`${where}: at most ${s.maxItems} item(s)`);
      if (s.items) v.forEach((x, i) => visit(s.items, x, `${where}[${i}]`));
    }
    if (typeOk('object', v) && (s.properties || s.required)) {
      for (const k of s.required ?? []) if (!Object.hasOwn(v, k)) errs.push(`${where}: missing ${k}`);
      for (const [k, x] of Object.entries(v)) {
        if (s.properties && Object.hasOwn(s.properties, k)) visit(s.properties[k], x, `${where}.${k}`);
        else if (s.additionalProperties === false) errs.push(`${where}: unknown argument ${k}`);
      }
    }
  };
  visit(schema, value, at);
  return errs;
}
