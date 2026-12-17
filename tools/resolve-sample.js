/**
 * Turn a song JSON sample definition into an itwriter-ready sample
 * ({ name, samplerate, channels, loop?, c5speed?, volume? }). Shared by
 * json2it.js and json2mod.js so both formats get the same synthesized PCM.
 *
 *   { "name": "bass", "synth": { "wave": "square", "pulse": 0.25 } }
 *   { "name": "flute", "file": "samples/flute.wav", "loop": "cycle" }
 *   { "name": "raw", "samplerate": 44100, "channels": [[...]] }
 *
 * file samples: loop may be "cycle" (loop whole file as a single-cycle
 * waveform, auto-tuned so C-5 = middle C) or {start, end}.
 *
 * A relative `file` path resolves against the working directory: the repository root when the
 * tools run from a checkout as documented, your own project directory when they run from an
 * installed package. It never resolves against the package's own directory.
 */

import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import { synthesize } from "./synth.js";
import { readWav } from "./wav.js";
import { applySampleDef } from "./sample-overrides.js";

/** The package's own directory (tools/..): for its resources, never for a song's files or outputs. */
export const PACKAGE_ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
/**
 * The directory a song's relative paths (`file` samples) resolve against, and default outputs
 * go under: the working directory when the tools were loaded. From a checkout run at the
 * repository root this is the repository root, as before.
 */
export const ROOT = process.cwd();

export function resolveSample(def) {
  if (def.synth) {
    return applySampleDef({ name: def.name, ...synthesize(def.synth) }, def);
  }
  if (def.file) {
    const wav = readWav(fs.readFileSync(path.resolve(def.file)));
    return applySampleDef({ name: path.basename(def.file), ...wav }, def);
  }
  if (def.asset !== undefined) throw new Error("asset samples need the hosted resolver");
  return applySampleDef({ ...def }, def); // raw itwriter sample
}
