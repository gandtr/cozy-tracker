#!/usr/bin/env node
/**
 * The MCP server's worker: run by tools/mcp-server.js as a child process (so a timeout can stop
 * it), never by hand. One argument, a JSON object; prints one JSON object on stdout. Every path
 * in it is absolute and already vetted by the server; the working directory is the workspace. The
 * worker writes only into the staging paths it is given; the server moves results into place.
 *
 *   { "op": "render", "input", "label", "wav": <staging file>|null, "rate", "solo", "mute", "maxSeconds", "deadlineMs" }
 *     A song (.json) is compiled in memory as json2it compiles it; a module is read as it is.
 *     tools/render-core.js renders (the libopenmpt the player uses), tools/loudness.js measures.
 *   { "op": "loudness", "cues": [{ "file", "label" }], "target", "tolerance", "rate", "maxSeconds", "deadlineMs" }
 *     As `cozy-loudness --json`, with every module render counted against one audio budget.
 *   { "op": "import", "input", "manifest": <file>|null, "samplesDir": <relative>|null, "stage": <dir>, "output": <relative> }
 *     As `cozy-it2json`: the song and its WAVs are written into `stage`.
 */
import fs from 'node:fs';
import path from 'node:path';
import { renderModule, RenderError } from './render-core.js';
import { measureLoudness } from './loudness.js';
import { encodeWav } from './listen-render.js';
import { compileSong } from './listen-core.js';
import { compareCues, formatTable } from './loudness.js';
import { readWav, readWavHeader } from './wav.js';
import { itToSong, floatWav } from './it2json.js';
import { songText, report } from './it2json-core.js';

const fail = (message) => { process.stdout.write(JSON.stringify({ error: message })); process.exitCode = 1; };

async function render(job) {
  const bytesIn = new Uint8Array(fs.readFileSync(job.input));
  let bytes = bytesIn, compiled = false;
  if (/\.json$/i.test(job.input)) {
    let song;
    try { song = JSON.parse(Buffer.from(bytesIn).toString('utf8')); } catch (e) { return fail(`${job.label}: not JSON: ${e.message}`); }
    let c;
    try { c = compileSong(song); } catch (e) { return fail(`${job.label}: ${e.message}`); }
    if (c.kind !== 'it') return fail(`${job.label} is a SID song: build it with build_song (format sid); render_song renders Impulse Tracker and other modules libopenmpt plays`);
    bytes = c.bytes;
    compiled = true;
  }
  const rate = job.rate;
  let r;
  try {
    r = await renderModule(bytes, { rate, maxFrames: Math.round(job.maxSeconds * rate), deadlineMs: job.deadlineMs,
      solo: job.solo ? new Set(job.solo) : null, mute: job.mute ? new Set(job.mute) : null });
  } catch (e) {
    if (!(e instanceof RenderError)) throw e;
    return fail(e.code === 'load' ? `libopenmpt could not load ${job.label}` : `${job.label}: ${e.message}`);
  }
  const { left, right, frames, truncated, timedOut, stats } = r;
  const db = (x) => (x > 0 ? Math.round(2000 * Math.log10(x)) / 100 : null);
  const loud = measureLoudness([left, right], rate);
  const fin = (x) => (Number.isFinite(x) ? Math.round(x * 100) / 100 : null);
  const out = {
    compiledInMemory: compiled,
    seconds: Math.round((frames / rate) * 1000) / 1000,
    rate,
    frames,
    peak: Math.round(stats.peak * 10000) / 10000,
    peakDbfs: db(stats.peak),
    rms: Math.round(stats.rms * 100000) / 100000,
    rmsDbfs: db(stats.rms),
    clippedSamples: stats.clipped,
    loudness: {
      status: loud.status,
      integratedLufs: fin(loud.integrated),
      shortTermMaxLufs: fin(loud.shortTermMax),
      truePeakDbtp: fin(loud.truePeak),
    },
    truncated: Boolean(truncated),
    timedOut: Boolean(timedOut),
    wav: null,
  };
  if (job.wav) {
    const data = encodeWav({ left, right, frames }, { rate });
    fs.writeFileSync(job.wav, data, { flag: 'wx' });
    out.wav = { bytes: data.length };
  }
  process.stdout.write(JSON.stringify(out));
}

async function loudness(job) {
  const begun = performance.now();
  const { rate } = job;
  let left = job.maxSeconds, rendered = 0;
  const cues = [];
  for (const { file, label } of job.cues) {
    const failed = (error) => cues.push({ name: label, status: 'error', error, seconds: null, integrated: -Infinity, momentaryMax: -Infinity,
      shortTermMax: -Infinity, range: null, truePeak: -Infinity, samplePeak: -Infinity, gatedBlocks: 0, blocks: 0 });
    let bytes = new Uint8Array(fs.readFileSync(file));
    const riff = bytes.length >= 12 && String.fromCharCode(...bytes.subarray(0, 4)) === 'RIFF' && String.fromCharCode(...bytes.subarray(8, 12)) === 'WAVE';
    let measured, note = null;
    try {
      if (riff) {
        readWavHeader(bytes);
        const { samplerate, channels } = readWav(bytes);
        bytes = null;
        measured = measureLoudness(channels, samplerate);
      } else {
        if (left <= 0) { failed(`not measured: the call's audio budget of ${job.maxSeconds} s was used up`); continue; }
        const r = await renderModule(bytes, { rate, maxFrames: Math.max(1, Math.floor(left * rate)), deadlineMs: Math.max(0, job.deadlineMs - (performance.now() - begun)) });
        left -= r.frames / rate;
        rendered += r.frames / rate;
        if (r.truncated) note = `stopped at the call's audio budget of ${job.maxSeconds} s; the module plays on, so these numbers cover only the start`;
        if (r.timedOut) note = 'stopped at the wall clock; these numbers cover only the start';
        measured = measureLoudness([r.left, r.right], rate);
      }
    } catch (e) {
      failed(e instanceof RenderError && e.code === 'load' ? 'not a WAV, and libopenmpt could not load it as a module' : riff ? `WAV: ${e.message}` : e.message);
      continue;
    }
    cues.push({ name: label, ...measured, ...(note ? { note } : {}) });
  }
  const result = compareCues(cues, { target: job.target ?? null, tolerance: job.tolerance ?? 2 });
  const finite = (_, v) => (typeof v === 'number' && !Number.isFinite(v) ? null : v); // JSON has no -Infinity
  process.stdout.write(JSON.stringify({ result: JSON.parse(JSON.stringify(result, finite)), table: formatTable(result), renderedSeconds: Math.round(rendered * 1000) / 1000 }));
}

function importModule(job) {
  const bytes = fs.readFileSync(job.input);
  let manifest;
  if (job.manifest) {
    manifest = JSON.parse(fs.readFileSync(job.manifest, 'utf8'));
    if (manifest === null || typeof manifest !== 'object' || Array.isArray(manifest)) manifest = undefined;
  }
  const { song, warnings, wavs } = itToSong(bytes, { samplesDir: job.samplesDir ?? undefined, manifest });
  const staged = wavs.map((w, i) => {
    const file = path.join(job.stage, `${i}.wav`);
    fs.writeFileSync(file, floatWav(w.pcm, w.samplerate), { flag: 'wx' });
    return { staged: file, dest: w.file.split(path.sep).join('/') };
  });
  const songFile = path.join(job.stage, 'song.json');
  fs.writeFileSync(songFile, songText(song), { flag: 'wx' });
  const ch = Math.max(...song.patterns.map((p) => p.channels.length));
  const summary = `${job.output} (${song.samples.length} samples${wavs.length ? ` as WAVs in ${job.samplesDir}` : ''}, ${song.patterns.length} patterns, ${ch} channels, order length ${song.order.length}${manifest ? ', adaptive manifest from the module\'s .cozy.json' : ''})`;
  process.stdout.write(JSON.stringify({ song: songFile, wavs: staged, report: `${summary}\n${report(warnings)}` }));
}

const job = (() => { try { return JSON.parse(process.argv[2] ?? ''); } catch { return null; } })();
const OPS = { render, loudness, import: importModule };
if (!job || !Object.hasOwn(OPS, job.op)) fail('mcp-worker: expected one JSON argument with op render, loudness or import');
else {
  try { await OPS[job.op](job); } catch (e) { fail(e.message); }
}
