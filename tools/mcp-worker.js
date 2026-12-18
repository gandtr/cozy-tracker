#!/usr/bin/env node
/**
 * The MCP server's render worker: run by tools/mcp-server.js as a child process (so a timeout can
 * stop it), never by hand. One argument, a JSON object; prints one JSON object on stdout.
 *
 *   { "op": "render", "input": "<file>", "wav": "<file>"|null, "rate": 48000, "solo": [..]|null,
 *     "mute": [..]|null, "maxSeconds": 600, "deadlineMs": 110000 }
 *
 * A song (.json) is compiled in memory as json2it compiles it (nothing is written for it); a
 * module is read as it is. The render goes through tools/render-core.js (the libopenmpt the
 * player uses), the loudness through tools/loudness.js, the WAV through tools/listen-render.js.
 * Paths are already checked against the workspace by the server; the working directory is the
 * workspace, so a song's `file` samples resolve as the command-line tools resolve them.
 */
import fs from 'node:fs';
import path from 'node:path';
import { renderModule, RenderError } from './render-core.js';
import { measureLoudness } from './loudness.js';
import { encodeWav } from './listen-render.js';
import { compileSong } from './listen-core.js';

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
    fs.mkdirSync(path.dirname(job.wav), { recursive: true });
    fs.writeFileSync(job.wav, data);
    out.wav = { bytes: data.length };
  }
  process.stdout.write(JSON.stringify(out));
}

const job = (() => { try { return JSON.parse(process.argv[2] ?? ''); } catch { return null; } })();
if (!job || job.op !== 'render') fail('mcp-worker: expected one JSON argument with op "render"');
else await render(job);
