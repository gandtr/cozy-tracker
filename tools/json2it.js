#!/usr/bin/env node
/**
 * json2it — compile a song JSON file to an Impulse Tracker .it module.
 *
 * Usage: node tools/json2it.js songs/demo.json [build/demo.it]
 *
 * The song JSON is the itwriter structure (see vendor/itwriter/UPSTREAM-README.md)
 * except samples may be declared as synth specs, WAV files or raw PCM; see
 * tools/resolve-sample.js.
 */

import fs from "fs";
import path from "path";
import itwriter from "../vendor/itwriter/index.js";
import { resolveSample, ROOT } from "./resolve-sample.js";
import { assertSong } from "./validate-song.js";
import { manifestOf, adaptiveNotes } from "./hosted/adaptive.js";
import { parseCli, usageError, outputClash, songSampleFiles } from "./cli.js";

const USAGE = "Usage: node tools/json2it.js <song.json> [out.it]";
const { positionals } = parseCli(USAGE);
if (positionals.length > 2) usageError(USAGE, "expected one song and at most one output file");
const [inFile, outFileArg] = positionals;
if (!inFile) usageError(USAGE);

const song = JSON.parse(fs.readFileSync(inFile, "utf8"));
assertSong(song);
const inputs = [inFile, ...songSampleFiles(song, ROOT)];
song.samples = (song.samples || []).map(resolveSample);
assertSong(song);

const manifest = manifestOf(song); // the validated sidecar, or null
const outFile = outFileArg || path.join(ROOT, "build", path.basename(inFile, path.extname(inFile)) + ".it");
// The adaptive manifest is written next to the module: check both paths before writing either.
const mFile = /\.it$/i.test(outFile) ? outFile.replace(/\.it$/i, ".cozy.json") : `${outFile}.cozy.json`;
const clash = outputClash(inputs, manifest ? [outFile, mFile] : [outFile]);
if (clash) {
  console.error(clash);
  process.exit(1);
}
// The module and its manifest are one output set: a song without one must not leave the manifest
// of an earlier build (or a hand-made one) beside the module, where a game and it2json would read
// it. json2it never deletes a file, so it refuses before writing anything.
if (!manifest && fs.existsSync(mFile)) {
  console.error(`refusing to build ${outFile}: ${mFile} is beside it, and this song has no adaptive block, ` +
    `so the module would be left with a manifest that does not belong to it. Delete or move ${mFile}, or build to another path.`);
  process.exit(1);
}
fs.mkdirSync(path.dirname(outFile), { recursive: true });

const buf = itwriter(song);
fs.writeFileSync(outFile, Buffer.from(buf));
console.log(`${outFile} (${buf.byteLength} bytes, ${song.samples.length} samples, ${song.patterns.length} patterns, order length ${song.order.length})`);

// adaptive manifest: emitted next to the .it so game runtimes (CozyAdaptive) can drive layers and
// sections. assertSong refused a bad one above; the notes are informational.
if (manifest) {
  for (const note of adaptiveNotes(song)) console.warn(`manifest note: ${note.message}`);
  fs.writeFileSync(mFile, JSON.stringify(manifest, null, 1));
  console.log(`${mFile} (adaptive manifest: ${manifest.layers.length} layers, ${Object.keys(manifest.sections).length} sections)`);
}
