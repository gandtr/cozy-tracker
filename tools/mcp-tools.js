/**
 * The MCP server's tools: each a name, a description written for a model that has never seen
 * this project, a JSON Schema for its arguments and its structured result, annotations, and a
 * `run(args, ctx)` that returns { text, structured } or throws ToolError.
 *
 * Cheap pure work (validation, the preset catalog) runs in this process. Everything that
 * compiles, renders or reads a module runs as a child process of the package's own commands
 * (or tools/mcp-worker.js), with the call's wall clock and abort signal: a timeout or a
 * cancellation kills it, and its output never reaches the server's stdout.
 */
import fs from 'node:fs';
import path from 'node:path';
import { validateSong } from './validate-song.js';
import { outputClash } from './cli.js';
import { PRESETS } from './synth-presets.js';
import { GROUPS, modeOf, presetSample } from './sound-library.js';
import {
  ToolError, resolvePath, readSongFile, inlineSong, songSampleInputs, requireExt, runTool, childJson,
  snapshot, written, listFiles, boundResult,
} from './mcp-workspace.js';

/** The sentence every result that describes audio ends with. */
export const AUDIO_NOTE = 'These are measurements from a render: nothing was listened to.';
const STATIC_NOTE = 'Read from the data, not from listening: nothing was listened to.';
const LINT_NOTE = 'Checked from the song source by simulation, not from a render: nothing was listened to.';
const LISTEN_NOTE = 'Only a person who listened records a verdict (cozy-listen record, outside this server).';

const MODULE_EXTS = ['.it', '.mod', '.xm', '.s3m', '.mptm', '.669', '.mtm', '.stm', '.med', '.okt'];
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
    truncated: bool('Present and true when the result was too large to return whole: long lists are cut to their first items.'),
    fullReport: str('For a tool that writes: the workspace-relative path of the JSON file holding the full result, when truncated.'),
  },
  required,
});
const FILE = { type: 'object', properties: { path: str('Workspace-relative path.'), bytes: int('Size in bytes.') }, required: ['path', 'bytes'] };
const FILES = arr(FILE, 'The files this call wrote, relative to the workspace.');
const SONG_PATH = 'Path of a song JSON file, relative to the workspace.';
const CHANNELS = arr(int('A zero-based channel number.', { minimum: 0, maximum: 63 }), '', { minItems: 1, maxItems: 64 });

const RO = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };
// Every tool that writes can replace a file (a build output, or a song when asked to), so all of them are destructive.
const WRITES = { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false };

// ---- shared steps -----------------------------------------------------------------------------

const rel = (ctx, abs) => path.relative(ctx.root, abs).split(path.sep).join('/');
const run = (ctx, script, args) => runTool(script, args, { cwd: ctx.root, timeoutMs: ctx.timeoutMs, signal: ctx.signal, limits: ctx.limits });
const printed = (r) => `${r.stdout}${r.stderr}`.trim();

/** A song file and the WAV files it reads, all checked against the workspace. */
function songInput(ctx, p, label = 'path') {
  requireExt(p, ['.json'], label);
  const f = readSongFile(ctx.root, p, label);
  return { ...f, inputs: [f.abs, ...songSampleInputs(ctx.root, f.song)] };
}

function clash(inputs, outputs) {
  const why = outputClash(inputs, outputs);
  if (why) throw new ToolError(why);
}

/** Bound the structured result and say so in the text when it was cut. */
function finish(ctx, tool, text, structured) {
  const b = boundResult(ctx.root, tool, structured, ctx.limits, { writeFile: !ctx.readOnly });
  if (!b.cut) return { text, structured };
  const why = b.file ? `the full result is in ${b.file}` : 'long lists were cut to their first items (this tool writes no files; narrow the request, or run the command-line tool for everything)';
  return { text: `${text}\n\nThe result was too large to return whole: ${why}.`, structured: b.structured };
}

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
      requireExt(a.path, ['.json']);
      const f = readSongFile(ctx.root, a.path);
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
    return finish(ctx, 'validate_song', text, { source, kind: sid ? 'sid' : 'it', valid: !errors.length, errors });
  },
};

const read_song = {
  name: 'read_song',
  title: 'Read a song',
  description: 'Return the JSON of a song file in the workspace, for an assistant that has no file tools of its own: use it before '
    + 'revising a song, then write the revision with save_song. Songs larger than the inline limit are refused (read them with '
    + 'your own file tools). Also says whether a generator (<name>.gen.js) is beside it: such a song is authored in its '
    + 'generator, not in the JSON. Reads only.',
  inputSchema: input({ path: str(SONG_PATH) }, ['path']),
  outputSchema: output({ path: str('The song read.'), song: { type: 'object', description: 'The song JSON.' },
    generator: { type: ['string', 'null'], description: 'The generator beside it, or null.' } }, ['path', 'song', 'generator']),
  annotations: { title: 'Read a song', ...RO },
  async run(a, ctx) {
    requireExt(a.path, ['.json']);
    const f = readSongFile(ctx.root, a.path);
    const song = inlineSong(f.song, ctx.limits);
    const gen = f.abs.replace(/\.json$/i, '.gen.js');
    const generator = fs.existsSync(gen) ? rel(ctx, gen) : null;
    const text = JSON.stringify(song, null, 1);
    if (Buffer.byteLength(text) > ctx.limits.maxInlineResultBytes * 8) throw new ToolError(`${f.rel} is too large to return inline; read it with your own file tools`);
    return { text: `${f.rel}${generator ? ` (generated by ${generator}: edit the generator, not this JSON)` : ''}:\n${text}`, structured: { path: f.rel, song, generator } };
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
    const args = [s.rel, '--json'];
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
    return finish(ctx, 'lint_song', lines.join('\n'), structured);
  },
};

const save_song = {
  name: 'save_song',
  title: 'Save a song',
  description: 'Validate a song and write it as a JSON file in the workspace, for an assistant that has no file tools of its own. '
    + 'The song must pass validate_song: an invalid song is refused and nothing is written. An existing file is never replaced '
    + 'unless `overwrite` is true, and a song that has a generator beside it (`<name>.gen.js`) is refused: such a song is '
    + 'authored in its generator, which regenerates the JSON. Use this to create a song before building it, or to store a '
    + 'revision. Returns the path written and its size.',
  inputSchema: input({
    path: str('Where to write the song, relative to the workspace; must end in .json (for example songs/theme.json).'),
    song: { type: ['object', 'string'], description: 'The song, as a JSON object (or JSON text).' },
    overwrite: bool('Replace an existing file (default false).'),
  }, ['path', 'song']),
  outputSchema: output({ path: str('The file written.'), bytes: int('Its size.'), replaced: bool('True when an existing file was replaced.'), files: FILES },
    ['path', 'bytes', 'replaced', 'files']),
  annotations: { title: 'Save a song', ...WRITES },
  async run(a, ctx) {
    requireExt(a.path, ['.json']);
    const song = inlineSong(a.song, ctx.limits);
    const out = resolvePath(ctx.root, a.path, { kind: 'output' });
    const errors = validateSong(song, { sid: song.sid !== undefined });
    if (errors.length) throw new ToolError(`not saved: the song is invalid (${errors.length} error(s))\n${errors.map((e) => `  ${e}`).join('\n')}`);
    const inputs = songSampleInputs(ctx.root, song);
    clash(inputs, [out.abs]);
    const gen = out.abs.replace(/\.json$/i, '.gen.js');
    if (fs.existsSync(gen)) throw new ToolError(`not saved: ${rel(ctx, gen)} generates ${out.rel}; edit the generator and run it, or save to another path`);
    const exists = fs.existsSync(out.abs);
    if (exists && !a.overwrite) throw new ToolError(`not saved: ${out.rel} exists; pass overwrite: true to replace it`);
    const text = JSON.stringify(song, null, 1);
    fs.mkdirSync(path.dirname(out.abs), { recursive: true });
    fs.writeFileSync(out.abs, text);
    const bytes = Buffer.byteLength(text);
    return { text: `${exists ? 'replaced' : 'wrote'} ${out.rel} (${bytes} bytes)`, structured: { path: out.rel, bytes, replaced: exists, files: [{ path: out.rel, bytes }] } };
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
    + 'lists everything the target could not carry and was dropped or approximated: read it.',
  inputSchema: input({
    path: str(SONG_PATH),
    format: { type: 'string', enum: Object.keys(FORMATS), description: 'Target: it (default), mod, sid or midi.' },
    output: str('Optional output path relative to the workspace, with the format\'s extension (.it, .mod, .sid, .mid).'),
  }, ['path']),
  outputSchema: output({
    path: str('The song built.'), format: str('The target format.'), files: FILES,
    report: str('What the converter printed: sizes, and what was dropped or approximated.'),
    check: str('For mod: what mod-check printed.'),
  }, ['path', 'format', 'files', 'report']),
  annotations: { title: 'Build a song', ...WRITES },
  async run(a, ctx) {
    const format = a.format ?? 'it';
    const ext = FORMATS[format];
    const s = songInput(ctx, a.path);
    const outRel = a.output ?? `build/${path.basename(s.rel, path.extname(s.rel))}${ext}`;
    requireExt(outRel, [ext], 'output');
    const out = resolvePath(ctx.root, outRel, { kind: 'output', label: 'output' });
    const outputs = [out.abs];
    if (format === 'it') outputs.push(/\.it$/i.test(out.abs) ? out.abs.replace(/\.it$/i, '.cozy.json') : `${out.abs}.cozy.json`);
    clash(s.inputs, outputs);
    for (const o of outputs.slice(1)) resolvePath(ctx.root, rel(ctx, o), { kind: 'output', label: 'manifest' });
    const before = snapshot(outputs);
    ctx.progress(`compiling ${s.rel} to ${format}`);
    const r = await run(ctx, CONVERTER[format], [s.rel, out.rel]);
    if (r.code !== 0) throw new ToolError(`${CONVERTER[format].replace(/\.js$/, '')} failed: ${printed(r) || `exit ${r.code}`}`);
    const files = written(outputs, before, ctx.root);
    const structured = { path: s.rel, format, files, report: printed(r) };
    let text = `${s.rel} → ${files.map((f) => `${f.path} (${f.bytes} bytes)`).join(', ') || 'nothing written'}\n${structured.report}`;
    if (format === 'mod') {
      ctx.progress('checking the MOD');
      const c = await run(ctx, 'mod-check.js', [out.rel]);
      structured.check = printed(c);
      text += `\nmod-check${c.code ? ' (failed)' : ''}:\n${structured.check}`;
    }
    return finish(ctx, 'build_song', text, structured);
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
  const isSong = /\.json$/i.test(a.path ?? '');
  let inFile, inputs;
  if (isSong) { const s = songInput(ctx, a.path); inFile = s; inputs = s.inputs; } else {
    requireExt(a.path ?? '', MODULE_EXTS);
    inFile = resolvePath(ctx.root, a.path, { kind: 'file' });
    inputs = [inFile.abs];
  }
  let wav = null;
  if (wavRel !== null) {
    const wRel = wavRel || `build/${path.basename(inFile.rel, path.extname(inFile.rel))}.wav`;
    requireExt(wRel, ['.wav'], 'output');
    wav = resolvePath(ctx.root, wRel, { kind: 'output', label: 'output' });
    clash(inputs, [wav.abs]);
  }
  ctx.progress(`rendering ${inFile.rel}`);
  const job = { op: 'render', input: inFile.abs, label: inFile.rel, wav: wav?.abs ?? null, rate: a.rate ?? 48000,
    solo: a.solo ?? null, mute: a.mute ?? null, maxSeconds: ctx.limits.maxRenderSeconds, deadlineMs: Math.max(500, ctx.timeoutMs - 2000) };
  const r = await run(ctx, 'mcp-worker.js', [JSON.stringify(job)]);
  const m = childJson('mcp-worker.js', r);
  if (m.error) throw new ToolError(m.error);
  const structured = { path: inFile.rel, seconds: m.seconds, rate: m.rate, peak: m.peak, peakDbfs: m.peakDbfs, rms: m.rms, rmsDbfs: m.rmsDbfs,
    clippedSamples: m.clippedSamples, loudness: m.loudness, stoppedAtAudioLimit: m.truncated, timedOut: m.timedOut, listened: false };
  if (wav) Object.assign(structured, { wav: wav.rel, files: [{ path: wav.rel, bytes: m.wav.bytes }] });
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
  if (wav) lines.push(`wrote ${wav.rel} (${m.wav.bytes} bytes)`);
  lines.push(AUDIO_NOTE);
  return finish(ctx, tool, lines.join('\n'), structured);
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
    requireExt(a.path ?? '', MODULE_EXTS);
    const f = resolvePath(ctx.root, a.path, { kind: 'file' });
    if (a.pattern === undefined) {
      const r = await run(ctx, 'analyze.js', [f.rel]);
      if (r.code !== 0) throw new ToolError(`analyze failed: ${printed(r)}`);
      const analysis = childJson('analyze.js', r);
      const t = `${f.rel}: "${analysis.title ?? ''}", ${analysis.format}, ${analysis.duration} s, tempo ${analysis.tempo} speed ${analysis.speed}, `
        + `${analysis.channels} channels, ${analysis.patterns} patterns, order length ${analysis.orders}, ${analysis.samples} samples, ${analysis.instruments} instruments`;
      return finish(ctx, 'analyze_module', withNote(t, STATIC_NOTE), { path: f.rel, analysis, note: STATIC_NOTE });
    }
    const r = await run(ctx, 'analyze.js', [f.rel, '--pattern', String(a.pattern)]);
    if (r.code !== 0) throw new ToolError(`analyze failed: ${printed(r)}`);
    return finish(ctx, 'analyze_module', withNote(`${f.rel} pattern ${a.pattern}:\n${r.stdout.trimEnd()}`, STATIC_NOTE), { path: f.rel, pattern: a.pattern, grid: r.stdout, note: STATIC_NOTE });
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
    + 'section whose longest order lasts longer (seconds). Returns the summary and the findings; the full result goes to a '
    + 'file when large. Measurements from renders; nobody listens.',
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
    result: { type: 'object', description: 'The full structured result (docs/adaptive-check.md, resource cozy://docs/adaptive-check).' },
    listened: { type: 'boolean', const: false, description: 'Always false: these are measurements; nobody listened.' },
    note: str('The closing sentence: what these numbers are, and that nobody listened.'),
  }, ['path', 'summary', 'passed', 'listened', 'note']),
  annotations: { title: 'Check an adaptive song', ...RO },
  async run(a, ctx) {
    if (a.fps !== undefined && a.runtime !== 'godot') throw new ToolError('fps is the Godot profile\'s frame rate: give it with runtime "godot"');
    const isSong = /\.json$/i.test(a.path ?? '') && a.manifest === undefined;
    const args = [];
    let source;
    if (isSong) { const s = songInput(ctx, a.path); args.push(s.rel); source = s.rel; } else {
      requireExt(a.path ?? '', MODULE_EXTS);
      const f = resolvePath(ctx.root, a.path, { kind: 'file' });
      const mRel = a.manifest ?? (/\.it$/i.test(f.rel) ? f.rel.replace(/\.it$/i, '.cozy.json') : `${f.rel}.cozy.json`);
      const m = resolvePath(ctx.root, mRel, { kind: 'file', label: 'manifest' });
      args.push(f.rel, m.rel);
      source = `${f.rel} + ${m.rel}`;
    }
    args.push('--json', '-', '--max-seconds', String(ctx.limits.maxRenderSeconds), '--max-wall', String(Math.max(1, Math.floor(ctx.timeoutMs / 1000) - 5)));
    if (a.runtime) args.push('--runtime', a.runtime);
    if (a.fps !== undefined) args.push('--fps', String(a.fps));
    if (a.max_wait !== undefined) args.push('--max-wait', String(a.max_wait));
    for (const v of a.via ?? []) args.push('--via', v);
    ctx.progress(`checking ${source}`);
    const r = await run(ctx, 'adaptive-check.js', args);
    if (r.code === 2) throw new ToolError(`adaptive-check: ${printed(r)}`);
    const result = childJson('adaptive-check.js', r);
    const { formatReport } = await import('./adaptive-check.js');
    const failed = (result.summary?.failed ?? 0) + (result.runtime?.summary?.failed ?? 0);
    const structured = { path: source, summary: result.summary, passed: failed === 0, result, listened: false, note: AUDIO_NOTE };
    return finish(ctx, 'check_adaptive', withNote(formatReport(result, { source }), AUDIO_NOTE), structured);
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
    const o = songInput(ctx, a.old, 'old'), n = songInput(ctx, a.new, 'new');
    const r = await run(ctx, 'song-diff.js', ['--json', o.rel, n.rel]);
    if (r.code === 2) throw new ToolError(`song-diff: ${printed(r)}`);
    const diff = childJson('song-diff.js', r);
    const { formatDiff } = await import('./song-diff-core.js');
    return finish(ctx, 'diff_songs', `${o.rel} → ${n.rel}\n${formatDiff(diff)}`, { old: o.rel, new: n.rel, identical: Boolean(diff.identical), summary: diff.summary, diff });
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
    listened: { type: 'boolean', const: false, description: 'Always false: these are measurements; nobody listened.' },
    note: str('The closing sentence: what these numbers are, and that nobody listened.'),
  }, ['reference', 'cues', 'outliers', 'listened', 'note']),
  annotations: { title: 'Compare loudness', ...RO },
  async run(a, ctx) {
    if (a.paths.length > ctx.limits.maxPaths) throw new ToolError(`at most ${ctx.limits.maxPaths} paths in one call`);
    const files = a.paths.map((p, i) => { requireExt(p, [...MODULE_EXTS, '.wav'], `paths[${i}]`); return resolvePath(ctx.root, p, { kind: 'file', label: `paths[${i}]` }).rel; });
    const args = [...files, '--json'];
    if (a.target !== undefined) args.push('--target', String(a.target));
    if (a.tolerance !== undefined) args.push('--tolerance', String(a.tolerance));
    ctx.progress(`measuring ${files.length} cue(s)`);
    const r = await run(ctx, 'loudness.js', args);
    const result = childJson('loudness.js', r);
    const { formatTable } = await import('./loudness.js');
    return finish(ctx, 'compare_loudness', withNote(formatTable(result), AUDIO_NOTE), { ...result, listened: false, note: AUDIO_NOTE });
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

const listening_status = {
  name: 'listening_status',
  title: 'Has a person listened?',
  description: 'Say whether a person has listened to each song\'s current build, from the project\'s listening ledger '
    + '(listening.jsonl in the workspace): heard (a person recorded "ok" for this exact build), stale (heard, but the song '
    + 'changed since; with what changed), issue (a person heard this build and noted a problem), or unheard. Use it before you '
    + 'report a song as finished, and say plainly whether anyone listened: lint, levels and checks do not establish musical '
    + 'quality. Give song or module paths, or directories; with none, songs/, examples/ and demos/ are searched. Only a person '
    + 'who listened records a verdict, with the cozy-listen command outside this server: this server cannot record one or '
    + 'prepare a review, and you must never write to the ledger. Reads only.',
  inputSchema: input({ paths: arr(str('A song, module or directory, relative to the workspace.'), 'What to report on.', { maxItems: 32 }) }),
  outputSchema: output({
    ledger: str('The ledger read.'),
    songs: arr({ type: 'object', properties: { song: str(''), build: str(''), state: str('heard, stale, issue, unheard or unbuildable.') } }, 'One row per song.'),
    summary: { type: 'object', description: 'Counts: songs, heard, stale, issue, unheard, unbuildable.' },
    note: str('Who records a verdict.'),
  }, ['ledger', 'songs', 'summary', 'note']),
  annotations: { title: 'Has a person listened?', ...RO },
  async run(a, ctx) {
    const paths = (a.paths ?? []).map((p, i) => resolvePath(ctx.root, p, { kind: 'path', label: `paths[${i}]` }).rel);
    if (paths.length > ctx.limits.maxPaths) throw new ToolError(`at most ${ctx.limits.maxPaths} paths in one call`);
    const r = await run(ctx, 'listen.js', ['status', ...paths, '--json']);
    if (r.code === 2) throw new ToolError(`listen status: ${printed(r)}`);
    const result = childJson('listen.js', r);
    const lines = result.songs.map((s) => `${s.state.padEnd(8)} ${s.song}${s.build ? `  build ${s.build.slice(0, 12)}` : ''}${s.error ? `: ${s.error}` : ''}`);
    const m = result.summary;
    lines.push(`summary: ${m.heard} heard, ${m.stale} heard an earlier build, ${m.issue} with an open issue, ${m.unheard} never heard (${m.songs} song(s))`);
    lines.push(LISTEN_NOTE);
    return finish(ctx, 'listening_status', lines.join('\n'), { ...result, note: LISTEN_NOTE });
  },
};

const import_module = {
  name: 'import_module',
  title: 'Import a module as a song',
  description: 'Convert an Impulse Tracker module (.it), for example one edited by hand in Schism Tracker or OpenMPT, into '
    + 'cozy-tracker song JSON written in the workspace, so it can be validated, diffed, revised and rebuilt. An adaptive '
    + 'manifest beside the module (<module>.cozy.json) is carried into the song\'s adaptive block. Sample data is written as '
    + 'WAV files into `samples_dir` when given. Refuses to replace an existing song unless `overwrite` is true. Returns the '
    + 'files written and the report of what did not carry over or was approximated: read it.',
  inputSchema: input({
    path: str('Path of the .it module, relative to the workspace.'),
    output: str('Where to write the song JSON, relative to the workspace (ends in .json).'),
    samples_dir: str('Optional directory, relative to the workspace, for the samples as WAV files.'),
    overwrite: bool('Replace an existing song file (default false).'),
  }, ['path', 'output']),
  outputSchema: output({ path: str('The module read.'), output: str('The song written.'), files: FILES, report: str('What the converter printed, including what did not carry over.') },
    ['path', 'output', 'files', 'report']),
  annotations: { title: 'Import a module as a song', ...WRITES },
  async run(a, ctx) {
    requireExt(a.path ?? '', ['.it']);
    requireExt(a.output ?? '', ['.json'], 'output');
    const f = resolvePath(ctx.root, a.path, { kind: 'file' });
    const out = resolvePath(ctx.root, a.output, { kind: 'output', label: 'output' });
    const side = f.abs.replace(/\.it$/i, '.cozy.json');
    clash([f.abs, fs.existsSync(side) ? side : null], [out.abs]);
    if (fs.existsSync(out.abs) && !a.overwrite) throw new ToolError(`not imported: ${out.rel} exists; pass overwrite: true to replace it`);
    const args = [f.rel, out.rel];
    let dir = null;
    if (a.samples_dir !== undefined) { dir = resolvePath(ctx.root, a.samples_dir, { kind: 'outdir', label: 'samples_dir' }); args.push('--samples-dir', dir.rel); }
    const beforeDir = dir ? listFiles(dir.abs) : new Map();
    const before = snapshot([out.abs]);
    ctx.progress(`converting ${f.rel}`);
    const r = await run(ctx, 'it2json.js', args);
    if (r.code !== 0) throw new ToolError(`it2json failed: ${printed(r)}`);
    const files = written([out.abs], before, ctx.root);
    if (dir) for (const [p, st] of listFiles(dir.abs)) if (beforeDir.get(p) !== st) files.push({ path: rel(ctx, p), bytes: fs.statSync(p).size });
    const structured = { path: f.rel, output: out.rel, files, report: printed(r) };
    return finish(ctx, 'import_module', `${f.rel} → ${files.map((x) => x.path).join(', ')}\n${structured.report}`, structured);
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
