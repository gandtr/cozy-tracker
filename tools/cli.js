/**
 * Shared plumbing for the command-line tools. Node only.
 */
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { parseArgs } from 'util';

/**
 * Whether the module at `metaUrl` (its import.meta.url) is the script Node was started
 * with. Both sides are real paths, so a symlinked checkout or tools directory and a path
 * that needs URL-encoding (spaces, %, non-ASCII) still count as the script.
 */
export function isMain(metaUrl) {
  const script = process.argv[1];
  if (!script) return false;
  try {
    return fs.realpathSync(script) === fs.realpathSync(fileURLToPath(metaUrl));
  } catch {
    return false;
  }
}

/** Print a message and the usage line to stderr, and exit with `code` (1 unless a tool says otherwise). */
export function usageError(usage, message, code = 1) {
  console.error(message ? `${message}\n${usage}` : usage);
  process.exit(code);
}

/**
 * util.parseArgs in strict mode with positionals: an unknown option, an option without its
 * value (or followed by another option) is an error with the usage line, never a file name.
 * `--` still ends the options, for a file whose name starts with a dash. `code` is the exit
 * status of a usage error (usageError).
 */
export function parseCli(usage, options = {}, args = process.argv.slice(2), code = 1) {
  try {
    return parseArgs({ args, options, allowPositionals: true, strict: true });
  } catch (e) {
    return usageError(usage, e.message, code);
  }
}

/**
 * What a path names on disk, for refusing to write over an input: an existing file by
 * device and inode (so symlinks, hard links and other spellings of it compare equal), a
 * file not there yet by its real directory and name, without case (the filesystem may
 * ignore case). A dangling symlink names the file it would create.
 */
export function fileKey(file, depth = 0) {
  try { const st = fs.statSync(file); return `inode:${st.dev}:${st.ino}`; } catch { /* not there yet */ }
  try {
    if (depth < 40 && fs.lstatSync(file).isSymbolicLink()) return fileKey(path.resolve(path.dirname(file), fs.readlinkSync(file)), depth + 1);
  } catch { /* no link either */ }
  let dir = path.dirname(path.resolve(file));
  const rest = [path.basename(file)];
  for (;;) { // the deepest existing directory, resolved; the missing part as written
    try { dir = fs.realpathSync.native(dir); break; } catch { /* not there yet */ }
    const up = path.dirname(dir);
    if (up === dir) break;
    rest.unshift(path.basename(dir));
    dir = up;
  }
  return `path:${path.join(dir, ...rest).toLowerCase()}`;
}

/**
 * Why a run must not write, or null: an output that is one of the inputs or another output
 * under any name (fileKey). Call it before writing anything. Empty entries are skipped.
 */
export function outputClash(inputs, outputs) {
  const ins = new Map(inputs.filter(Boolean).map((f) => [fileKey(f), f]));
  const outs = new Map();
  for (const file of outputs.filter(Boolean)) {
    const key = fileKey(file);
    if (ins.has(key)) return `refusing to overwrite the input ${ins.get(key)} with ${file}`;
    if (outs.has(key)) return `refusing to write ${outs.get(key)} and ${file}: they are the same file`;
    outs.set(key, file);
  }
  return null;
}

/** The WAV files a song's `file` samples read, resolved against `root` as resolveSample does. */
export const songSampleFiles = (song, root) => (Array.isArray(song?.samples) ? song.samples : [])
  .filter((s) => typeof s?.file === 'string' && s.file !== '').map((s) => path.resolve(root, s.file));
