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
import { parseCli, usageError, outputClash, songSampleFiles, fileKey } from "./cli.js";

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
// of an earlier build beside the module, where a game and it2json would read it. Only a file that
// parses as a generated manifest is removed, and never an input or the module itself.
const stale = !manifest && fs.existsSync(mFile) ? mFile : null;
if (stale) {
  const same = [...inputs, outFile].find((f) => fileKey(f) === fileKey(stale));
  if (same) {
    console.error(`refusing to remove ${stale}, where the module's adaptive manifest goes: it is ${same}`);
    process.exit(1);
  }
  if (!isGeneratedManifest(stale)) {
    console.error(`refusing to build ${outFile} without an adaptive manifest: ${stale} is beside it and is not one json2it wrote; move or remove it`);
    process.exit(1);
  }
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
if (stale) {
  fs.unlinkSync(stale);
  console.log(`removed ${stale} (an adaptive manifest from an earlier build; this song has none)`);
}

// What manifestOf writes: an object with a layers list and sections of [first, last].
function isGeneratedManifest(file) {
  const object = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
  try {
    const m = JSON.parse(fs.readFileSync(file, "utf8"));
    return object(m) && Array.isArray(m.layers) && object(m.sections) &&
      Object.values(m.sections).every((s) => Array.isArray(s) && s.length === 2 && s.every(Number.isInteger));
  } catch {
    return false;
  }
}
