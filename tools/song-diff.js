#!/usr/bin/env node
// What changed musically between two versions of a song JSON. Like diff: exit 0 when the songs
// are musically identical, 1 when they differ, 2 on a usage or input error.
// The comparison is tools/song-diff-core.js; docs/song-diff.md explains the output.
import fs from 'fs';
import { parseCli, usageError, isMain } from './cli.js';
import { validateSong } from './validate-song.js';
import { diffSongs, formatDiff } from './song-diff-core.js';

const USAGE = 'Usage: node tools/song-diff.js [--json | --stat] old.json new.json';

function readSong(file) {
  let song;
  try { song = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) {
    return { error: `${file}: ${e.code === 'ENOENT' ? 'no such file' : e.message}` };
  }
  const errors = validateSong(song, { sid: song?.sid !== undefined });
  if (errors.length) return { error: `${file}: not a valid song\n${errors.map((e) => `  ${e}`).join('\n')}` };
  return { song };
}

export function main(args = process.argv.slice(2)) {
  // cli.js exits 1 on a usage error; diff's convention, which this tool follows, is 2.
  const toTwo = (code) => { if (code === 1) process.exitCode = 2; };
  process.on('exit', toTwo);
  const { values, positionals } = parseCli(USAGE, {
    json: { type: 'boolean' }, stat: { type: 'boolean' }, help: { type: 'boolean', short: 'h' },
  }, args);
  if (values.help) { process.off('exit', toTwo); console.log(USAGE); return 0; }
  if (positionals.length !== 2) usageError(USAGE, `expected two song files, got ${positionals.length}`);
  if (values.json && values.stat) usageError(USAGE, '--json and --stat do not go together');
  process.off('exit', toTwo);

  const [oldFile, newFile] = positionals;
  const a = readSong(oldFile), b = readSong(newFile);
  const errors = [a.error, b.error].filter(Boolean);
  if (errors.length) { console.error(errors.join('\n')); return 2; }
  const result = diffSongs(a.song, b.song);
  if (values.json) console.log(JSON.stringify(result, null, 2));
  else if (values.stat) console.log(result.summary);
  else console.log(formatDiff(result));
  return result.identical ? 0 : 1;
}

if (isMain(import.meta.url)) process.exitCode = main();
