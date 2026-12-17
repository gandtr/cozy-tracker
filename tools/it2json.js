#!/usr/bin/env node
/**
 * it2json — read an Impulse Tracker module back into song JSON, so edits made
 * in a real tracker (Schism Tracker, OpenMPT) return to the source format.
 *
 * Usage: node tools/it2json.js in.it out.json [--samples-dir dir]
 *
 * The conversion is tools/it2json-core.js (browser-safe; the tracker page uses it too), and
 * everything it exports is exported from here. This file is the command line and the file
 * side: reading the module and an adaptive manifest beside it (in.cozy.json, which becomes
 * `adaptive`), writing the JSON and, with --samples-dir, the samples as float WAV files
 * referenced by `file` instead of float PCM in the JSON. A module json2it wrote comes back
 * byte-identical through json2it (raw samples; the WAV route loses a DOS filename that differs
 * from the name). What the song format cannot hold is printed as the report.
 */

import fs from 'fs';
import path from 'path';
import { ROOT } from './resolve-sample.js';
import { isMain, fileKey, parseCli, usageError } from './cli.js';
import { itToSong as coreItToSong, writerInt16, pcmFloat32, songText, report } from './it2json-core.js';

export * from './it2json-core.js';

/**
 * Convert an IT module to song JSON. Returns { song, warnings, wavs, parsed }:
 * warnings is a Map of message -> count; with opts.samplesDir the samples refer
 * to WAV files and wavs lists { file, samplerate, pcm } for the caller to write
 * (floatWav). opts.manifest: an adaptive manifest object to attach. parsed is
 * parseIt's result.
 */
export function itToSong(input, opts = {}) {
  const wavs = [];
  const sampleDef = opts.samplesDir ? (s, i, warn) => toWav(s, i, opts, wavs, warn) : undefined;
  const { song, warnings, parsed } = coreItToSong(input, { ...opts, sampleDef });
  return { song, warnings, wavs, parsed };
}

function toWav(sample, i, opts, wavs, warn) {
  const file = path.join(opts.samplesDir, `${String(i + 1).padStart(2, '0')}.wav`);
  const def = {};
  if (sample.name) def.name = sample.name;
  else warn(`sample ${i + 1}: no name: its WAV's file name becomes the name`);
  if (sample.filename !== undefined) warn(`sample ${i + 1}: DOS filename not kept by a WAV sample`);
  const rel = path.relative(ROOT, path.resolve(file));
  def.file = rel.startsWith('..') || path.isAbsolute(rel) ? path.resolve(file) : rel;
  for (const k of ['volume', 'loop', 'susloop', 'instrument']) if (sample[k] !== undefined) def[k] = sample[k];
  wavs.push({ file, samplerate: sample.samplerate, pcm: sample.pcm || sample.channels.map((c) => Int16Array.from(c, writerInt16)) });
  return def;
}

/** A 32-bit float WAV whose values itwriter turns back into `pcm` exactly. */
export function floatWav(pcm, samplerate) {
  const nch = pcm.length, frames = pcm[0].length, dataLen = frames * nch * 4;
  const buf = Buffer.alloc(44 + dataLen);
  buf.write('RIFF', 0); buf.writeUInt32LE(36 + dataLen, 4); buf.write('WAVE', 8);
  buf.write('fmt ', 12); buf.writeUInt32LE(16, 16); buf.writeUInt16LE(3, 20); buf.writeUInt16LE(nch, 22);
  buf.writeUInt32LE(samplerate, 24); buf.writeUInt32LE(samplerate * nch * 4, 28);
  buf.writeUInt16LE(nch * 4, 32); buf.writeUInt16LE(32, 34);
  buf.write('data', 36); buf.writeUInt32LE(dataLen, 40);
  for (let f = 0; f < frames; f++) for (let c = 0; c < nch; c++) buf.writeFloatLE(pcmFloat32(pcm[c][f]), 44 + (f * nch + c) * 4);
  return buf;
}

// fileKey (what a path names on disk) moved to tools/cli.js; kept exported from here.
export { fileKey };

if (isMain(import.meta.url)) {
  const USAGE = 'Usage: node tools/it2json.js <in.it> <out.json> [--samples-dir dir]';
  const { values, positionals: files } = parseCli(USAGE, { 'samples-dir': { type: 'string' } });
  const samplesDir = values['samples-dir'];
  const [inFile, outFile] = files;
  if (!inFile || !outFile || files.length > 2 || samplesDir === '') usageError(USAGE);
  if (fileKey(outFile) === fileKey(inFile)) {
    console.error(`refusing to overwrite the input: ${inFile}`);
    process.exit(1);
  }
  try {
    const bytes = fs.readFileSync(inFile);
    const mFile = inFile.replace(/\.it$/i, '') + '.cozy.json';
    // A sidecar is an input whenever it exists, whatever it holds.
    const sidecar = fs.existsSync(mFile);
    let manifest = sidecar ? JSON.parse(fs.readFileSync(mFile, 'utf8')) : undefined;
    if (sidecar && (manifest === null || typeof manifest !== 'object' || Array.isArray(manifest))) {
      console.warn(`ignoring ${mFile}: not an adaptive manifest object`);
      manifest = undefined;
    }
    // Nothing is written until every output is known to be distinct from the inputs and each other.
    const inputs = new Map([[fileKey(inFile), inFile], ...(sidecar ? [[fileKey(mFile), mFile]] : [])]);
    if (inputs.has(fileKey(outFile))) throw new Error(`refusing to overwrite the input ${inputs.get(fileKey(outFile))} with ${outFile}`);
    const { song, warnings, wavs } = itToSong(bytes, { samplesDir, manifest });
    const outputs = new Map();
    for (const file of [outFile, ...wavs.map((w) => w.file)]) {
      const key = fileKey(file);
      if (inputs.has(key)) throw new Error(`refusing to overwrite the input ${inputs.get(key)} with ${file}`);
      if (outputs.has(key)) throw new Error(`refusing to write ${outputs.get(key)} and ${file}: they are the same file`);
      outputs.set(key, file);
    }
    if (samplesDir) fs.mkdirSync(samplesDir, { recursive: true });
    for (const w of wavs) fs.writeFileSync(w.file, floatWav(w.pcm, w.samplerate));
    fs.mkdirSync(path.dirname(path.resolve(outFile)), { recursive: true });
    fs.writeFileSync(outFile, songText(song));
    const ch = Math.max(...song.patterns.map((p) => p.channels.length));
    console.log(`${outFile} (${song.samples.length} samples${wavs.length ? ` as WAVs in ${samplesDir}` : ''}, ${song.patterns.length} patterns, ${ch} channels, order length ${song.order.length}${manifest ? `, adaptive manifest from ${mFile}` : ''})`);
    console.log(report(warnings));
    if (fs.existsSync(outFile.replace(/\.json$/i, '.gen.js'))) {
      console.log(`note: ${outFile.replace(/\.json$/i, '.gen.js')} regenerates this JSON; port the edits into the generator`);
    }
  } catch (e) {
    console.error(e.message);
    process.exit(1);
  }
}
