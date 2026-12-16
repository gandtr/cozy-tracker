// Node adapter for the source-level analysis in tools/analysis-core.js: sample lengths
// come from WAV files (`file`, relative to the repository root) and raw `channels`.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { readWav } from './wav.js';
import { analyzeSongCore } from './analysis-core.js';

const ROOT = fileURLToPath(new URL('../', import.meta.url));

/** sampleMeta for the analysis and the MIDI export: a `file` sample's length from its WAV under `root`, a raw sample's from its channels. */
export const fileSampleMeta = (root = ROOT) => (s) => {
  const wav = s.file ? readWav(fs.readFileSync(path.resolve(root, s.file))) : s.channels ? s : null;
  return wav && { frames: wav.channels[0].length, samplerate: wav.samplerate };
};

export function analyzeSong(song, { root = ROOT, maxRing = 16, maxVoices = 4, trace = false } = {}) {
  return analyzeSongCore(song, { sampleMeta: fileSampleMeta(root), maxRing, maxVoices, trace });
}
