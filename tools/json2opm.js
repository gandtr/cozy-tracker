#!/usr/bin/env node
/**
 * json2opm — export a song arranged for the Sharp X68000 to an HBO1 file (docs/x68k-export.md): YM2151 (OPM) FM
 * channels for samples with an `x68k.opm` patch, one MSM6258 ADPCM voice for samples with `x68k.adpcm`.
 *
 * Usage: node tools/json2opm.js songs/<song>.json [build/<song>.hbo] [--orders build/<song>.orders.json]
 *                               [--reserve N] [--wav build/<song>.wav [--seconds S]]
 *
 * --orders writes the tick each order of the song starts at, for a program that seeks. --reserve N (0 to 2)
 * leaves the YM2151's last N channels to the program's own sound effects: the song may then use 8 - N.
 * --wav renders the file on the X68000 page's engine (an emulated YM2151 at 4 MHz) to a WAV; without --seconds,
 * the song once. It plays nothing aloud.
 */
import fs from 'fs';
import path from 'path';
import { resolveSample } from './resolve-sample.js';
import { compileOpm, report, ordersDocument, RESERVE_MAX } from './opm-compile.js';
import { loadOpm, renderWav, CHIP_RATE } from './opm-run.js';
import { isMain, parseCli, usageError, outputClash, songSampleFiles } from './cli.js';

const USAGE = 'Usage: node tools/json2opm.js <song.json> [out.hbo] [--orders out.json] [--reserve N] [--wav out.wav [--seconds S]]';

// Strict: an unknown flag, a flag without its value or a value that is not a number is an error with the usage
// line, not a file name or a step silently skipped.
function parseOptions(argv) {
  const string = { type: 'string' };
  const { values: v, positionals } = parseCli(USAGE, { orders: string, reserve: string, wav: string, seconds: string }, argv);
  if (positionals.length > 2) usageError(USAGE, 'expected one song and at most one output file');
  if (v.wav === undefined && v.seconds !== undefined) usageError(USAGE, '--seconds goes with --wav');
  const number = (key, what, ok) => {
    if (v[key] === undefined) return undefined;
    const n = v[key].trim() === '' ? NaN : Number(v[key]);
    if (!ok(n)) usageError(USAGE, `--${key} expects ${what}, got ${JSON.stringify(v[key])}`);
    return n;
  };
  return {
    files: positionals, orders: v.orders, wav: v.wav,
    reserve: number('reserve', `a number of channels from 0 to ${RESERVE_MAX}`, (n) => Number.isInteger(n) && n >= 0 && n <= RESERVE_MAX),
    seconds: number('seconds', 'a number of seconds up to 3600', (n) => Number.isFinite(n) && n > 0 && n <= 3600),
  };
}

if (isMain(import.meta.url)) {
  const opts = parseOptions(process.argv.slice(2));
  const [inFile, outArg] = opts.files;
  if (!inFile) usageError(USAGE);
  const outFile = outArg || path.resolve('build', path.basename(inFile, path.extname(inFile)) + '.hbo');
  try {
    const song = JSON.parse(fs.readFileSync(inFile, 'utf8'));
    const clash = outputClash([inFile, ...songSampleFiles(song, process.cwd())], [outFile, opts.orders, opts.wav]);
    if (clash) throw new Error(clash);
    const result = compileOpm(song, { reserve: opts.reserve ?? 0, resolveSample });
    fs.mkdirSync(path.dirname(outFile), { recursive: true });
    fs.writeFileSync(outFile, result.hbo);
    console.log(`${outFile}\n${report(result)}`);
    if (opts.orders) {
      fs.mkdirSync(path.dirname(opts.orders), { recursive: true });
      fs.writeFileSync(opts.orders, JSON.stringify(ordersDocument(result), null, 2) + '\n');
      console.log(opts.orders);
    }
    if (opts.wav) {
      // the song once; a song that plays once gets two seconds more for its last notes' release
      const seconds = opts.seconds ?? Math.min(3600, result.seconds + (result.loopTick == null ? 2 : 0));
      const r = renderWav(await loadOpm(), result.hbo, { seconds });
      fs.mkdirSync(path.dirname(opts.wav), { recursive: true });
      fs.writeFileSync(opts.wav, r.wav);
      console.log(`${opts.wav} (${r.seconds.toFixed(1)} s, stereo at ${CHIP_RATE} Hz, peak ${r.peak.toFixed(3)}${r.peak >= 1 ? ': clipped' : ''}; ` +
        'rendered on the emulated YM2151, not played)');
    }
  } catch (e) {
    console.error(e.message);
    process.exit(1);
  }
}
