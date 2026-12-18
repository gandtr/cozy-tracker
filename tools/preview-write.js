/**
 * How the preview server (tools/preview-server.js) writes a song: a file's version (its ETag), and
 * a write that lands only on the version it was checked against. Node only.
 *
 * writeChecked writes the new text to a temporary file beside the destination first. Then, as
 * the last steps before the file changes:
 *   - replacing: the destination's ETag is read again and must still be `expect`, then the
 *     temporary file is renamed over it;
 *   - creating (`expect` null): the temporary file is hard-linked to the destination, which fails
 *     if anything is there (an exclusive create; on a file system without hard links, an
 *     exclusive copy).
 * Callers run one write at a time (the server serializes them). What remains is the instant
 * between that last ETag read and the rename: another program that writes the file in that
 * instant is replaced. docs/preview.md says so.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { resolvePath } from './mcp-workspace.js';

/** A write refused because the file is not the version it was checked against. */
export class WriteConflict extends Error {}

/** A file's version: size, modification time in nanoseconds and inode, as an ETag. */
export function etagOf(abs) {
  const st = fs.statSync(abs, { bigint: true });
  return `"${st.size.toString(16)}-${st.mtimeNs.toString(16)}-${st.ino.toString(16)}"`;
}

const NO_LINKS = new Set(['EPERM', 'ENOTSUP', 'EOPNOTSUPP', 'ENOSYS', 'EXDEV']);

/**
 * Write `text` to the workspace path `rel` (vetted with resolvePath as an output: inside the
 * workspace, no symlink on the way). `expect`: the ETag the existing file must still have, or null
 * for a file that must not exist. `beforeCommit(abs)` runs just before the last check (tests use it
 * to stand in for another program). Returns { path, bytes, etag }; throws WriteConflict.
 */
export function writeChecked(root, rel, text, { expect, beforeCommit } = {}) {
  let out = resolvePath(root, rel, { kind: 'output', label: 'path' });
  fs.mkdirSync(path.dirname(out.abs), { recursive: true });
  const tmp = path.join(path.dirname(out.abs), `.cozy-preview-${crypto.randomBytes(6).toString('hex')}.tmp`);
  fs.writeFileSync(tmp, text, { flag: 'wx' });
  let etag = etagOf(tmp); // the new file's: renaming or linking keeps its size, mtime and inode
  try {
    out = resolvePath(root, rel, { kind: 'output', label: 'path' }); // still no symlink on the way
    beforeCommit?.(out.abs);
    if (expect === null) {
      try { fs.linkSync(tmp, out.abs); } catch (e) {
        if (e.code === 'EEXIST') throw new WriteConflict(`${out.rel} was created meanwhile`);
        if (!NO_LINKS.has(e.code)) throw e;
        try { fs.copyFileSync(tmp, out.abs, fs.constants.COPYFILE_EXCL); etag = etagOf(out.abs); } catch (c) {
          if (c.code === 'EEXIST') throw new WriteConflict(`${out.rel} was created meanwhile`);
          throw c;
        }
      }
    } else {
      let now = null;
      try { now = etagOf(out.abs); } catch { /* gone */ }
      if (now !== expect) throw new WriteConflict(`${out.rel} changed on disk`);
      fs.renameSync(tmp, out.abs);
    }
  } finally {
    fs.rmSync(tmp, { force: true }); // after a rename it is gone already; after a link it is the second name
  }
  return { path: out.rel, bytes: Buffer.byteLength(text), etag };
}
