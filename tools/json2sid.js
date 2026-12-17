#!/usr/bin/env node
/**
 * json2sid — compile a SID song JSON (sid/FORMAT.md) to a PSID file, and optionally a PRG
 * for a game.
 *
 * Usage: node tools/json2sid.js songs/<song>.json [build/<song>.sid] [--org 0x1000]
 *                               [--prg build/<song>.prg] [--measure seconds]
 *                               [--wav build/<song>.wav --seconds 60 [--order N] [--model 8580]]
 *
 * --measure runs the tune in cRSID for that many seconds and reports the play routine's CPU
 * cycles per frame (worst and average), the driver's cost to a game. --wav renders the tune in
 * cRSID to a file (it plays nothing aloud), from song order N with --order.
 */
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { compileSid, report, DRIVER_FILES } from './sid-compile.js';
import { loadCrsid, loadTune, playFrames, cycleStats, renderWav } from './sid-run.js';
import { isMain, parseCli, usageError, outputClash } from './cli.js';

// The driver sources are the package's own (sid/ beside tools/), whatever the working directory.
const PACKAGE_ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
export const readDriver = () => DRIVER_FILES.map((f) => fs.readFileSync(path.join(PACKAGE_ROOT, 'sid', f), 'utf8')).join('\n');

const USAGE = 'Usage: node tools/json2sid.js <song.json> [out.sid] [--org 0x1000] [--prg out.prg] [--measure seconds] [--wav out.wav --seconds S [--order N] [--model 6581|8580]]';

// Strict: an unknown flag, a flag without its value or a value that is not a number is an
// error with the usage line, not a file name or a step silently skipped.
function parseOptions(argv) {
  const string = { type: 'string' };
  const { values: v, positionals } = parseCli(USAGE, { org: string, prg: string, measure: string, wav: string, seconds: string, order: string, model: string }, argv);
  if (positionals.length > 2) usageError(USAGE, 'expected one song and at most one output file');
  if (v.wav === undefined && ['seconds', 'order', 'model'].some((k) => v[k] !== undefined))
    usageError(USAGE, '--seconds, --order and --model go with --wav');
  const number = (key, what, ok) => {
    if (v[key] === undefined) return undefined;
    const n = v[key].trim() === '' ? NaN : Number(v[key]);
    if (!ok(n)) usageError(USAGE, `--${key} expects ${what}, got ${JSON.stringify(v[key])}`);
    return n;
  };
  return {
    files: positionals, prg: v.prg, wav: v.wav,
    org: number('org', 'an address from 0x0200 to 0xFEFF', (n) => Number.isInteger(n) && n >= 0x0200 && n < 0xff00),
    measure: number('measure', 'a number of seconds', (n) => Number.isFinite(n) && n > 0),
    seconds: number('seconds', 'a number of seconds', (n) => Number.isFinite(n) && n > 0),
    order: number('order', 'a song order index', (n) => Number.isInteger(n) && n >= 0),
    model: number('model', '6581 or 8580', (n) => n === 6581 || n === 8580),
  };
}

if (isMain(import.meta.url)) {
  const opts = parseOptions(process.argv.slice(2));
  const [inFile, outArg] = opts.files;
  if (!inFile) usageError(USAGE);
  const outFile = outArg || path.resolve('build', path.basename(inFile, path.extname(inFile)) + '.sid');
  const clash = outputClash([inFile, ...DRIVER_FILES.map((f) => path.join(PACKAGE_ROOT, 'sid', f))], [outFile, opts.prg, opts.wav]);
  if (clash) {
    console.error(clash);
    process.exit(1);
  }
  try {
    const song = JSON.parse(fs.readFileSync(inFile, 'utf8'));
    const result = compileSid(song, { driver: readDriver(), org: opts.org });
    fs.mkdirSync(path.dirname(outFile), { recursive: true });
    fs.writeFileSync(outFile, result.psid);
    console.log(`${outFile}\n${report(result)}`);
    if (opts.prg) {
      fs.mkdirSync(path.dirname(opts.prg), { recursive: true });
      fs.writeFileSync(opts.prg, result.prg);
      console.log(`${opts.prg} (load address $${result.org.toString(16)})`);
    }
    if (opts.measure) {
      const w = await loadCrsid();
      loadTune(w, result.psid);
      const s = cycleStats(playFrames(w, result.org, Math.round(opts.measure * 50)));
      console.log(`play over ${opts.measure} s: worst ${s.max} cycles (${s.maxLines.toFixed(1)} raster lines), ` +
        `average ${Math.round(s.avg)} (${s.avgLines.toFixed(1)} lines)`);
    }
    if (opts.wav) {
      const order = opts.order === undefined ? null : result.orderMap[opts.order];
      if (order === undefined) throw new Error(`--order ${opts.order}: no such order`);
      if (opts.model !== undefined && ![6581, 8580].includes(opts.model)) throw new Error('--model must be 6581 or 8580');
      const w = await loadCrsid();
      fs.mkdirSync(path.dirname(opts.wav), { recursive: true });
      fs.writeFileSync(opts.wav, renderWav(w, result.psid, result.org, { seconds: opts.seconds ?? 60, order, model: opts.model ?? null }));
      console.log(`${opts.wav} (${opts.seconds ?? 60} s, rendered in cRSID, not played)`);
    }
  } catch (e) {
    console.error(e.message);
    process.exit(1);
  }
}
