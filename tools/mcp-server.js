#!/usr/bin/env node
/**
 * cozy-mcp — the cozy-tracker Model Context Protocol server over stdio.
 *
 * Usage: node tools/mcp-server.js [--root <dir> | --root-from-env <NAME>] [--timeout <seconds>] [--max-render-seconds <s>]
 *
 * Messages are newline-delimited JSON-RPC on stdin and stdout, as the MCP stdio transport
 * defines; stdout carries nothing else (console output is sent to stderr, where the server also
 * logs). The workspace is --root, or the directory the environment variable named by
 * --root-from-env holds (a plugin manifest passes `--root-from-env CLAUDE_PROJECT_DIR`, which
 * Claude Code sets for the server; it refuses to start when that is unset, empty or not a
 * directory, and never falls back to the working directory), or the working directory. The protocol itself is in
 * tools/mcp-core.js; this file only frames messages. docs/mcp.md describes the server.
 */
import fs from 'node:fs';
import { parseCli, usageError } from './cli.js';
import { createSession, handleText, cancelAll, SERVER_INFO, MODERN_VERSION, LEGACY_VERSIONS } from './mcp-core.js';
import { LIMITS } from './mcp-workspace.js';

// Nothing but protocol messages may reach stdout: anything a module prints goes to stderr.
const toStderr = (...a) => console.error(...a);
console.log = toStderr; console.info = toStderr; console.debug = toStderr; console.warn = toStderr;

const USAGE = 'Usage: cozy-mcp [--root <dir> | --root-from-env <NAME>] [--timeout <seconds>] [--max-render-seconds <seconds>]  (node tools/mcp-server.js)';
const { values: v, positionals } = parseCli(USAGE, {
  root: { type: 'string' }, 'root-from-env': { type: 'string' }, timeout: { type: 'string' }, 'max-render-seconds': { type: 'string' },
  help: { type: 'boolean', short: 'h' }, version: { type: 'boolean' },
});
if (v.help) { process.stderr.write(`${USAGE}\n`); process.exit(0); }
if (v.version) { process.stderr.write(`${SERVER_INFO.name} ${SERVER_INFO.version} (MCP ${MODERN_VERSION}; legacy ${LEGACY_VERSIONS.join(', ')})\n`); process.exit(0); }
if (positionals.length) usageError(USAGE, `unexpected argument ${positionals[0]}`);

// The workspace: --root, or the directory an environment variable holds, or the working directory.
let root = v.root ?? process.cwd();
if (v['root-from-env'] !== undefined) {
  const name = v['root-from-env'];
  if (v.root !== undefined) usageError(USAGE, 'give --root or --root-from-env, not both');
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) usageError(USAGE, `--root-from-env takes the name of an environment variable, not ${JSON.stringify(name)}`);
  const dir = process.env[name];
  // Never a silent fallback: the working directory may be the plugin's own folder.
  if (dir === undefined || dir === '') usageError(USAGE, `--root-from-env ${name}: the environment variable ${name} is not set, so the project directory is unknown; not starting`);
  let isDir = false;
  try { isDir = fs.statSync(dir).isDirectory(); } catch { /* missing */ }
  if (!isDir) usageError(USAGE, `--root-from-env ${name}: ${JSON.stringify(dir)} is not an existing directory; not starting`);
  root = dir;
}

const limits = {};
const seconds = (text, flag, max) => {
  const n = Number(text);
  if (text === '' || !Number.isFinite(n) || n <= 0 || n > max) usageError(USAGE, `${flag} takes a number of seconds above 0 and at most ${max}`);
  return n;
};
if (v.timeout !== undefined) limits.callTimeoutMs = Math.round(seconds(v.timeout, '--timeout', 3600) * 1000);
if (v['max-render-seconds'] !== undefined) limits.maxRenderSeconds = seconds(v['max-render-seconds'], '--max-render-seconds', 7200);

const write = (message) => { process.stdout.write(`${JSON.stringify(message)}\n`); };
const log = (line) => process.stderr.write(`cozy-mcp: ${line}\n`);

let session;
try {
  session = createSession({ root, limits, notify: write, log });
} catch (e) {
  usageError(USAGE, `${v['root-from-env'] !== undefined ? `--root-from-env ${v['root-from-env']}` : '--root'}: ${e.message}`);
}
log(`serving ${session.root} (MCP ${MODERN_VERSION}, legacy ${LEGACY_VERSIONS.join(', ')}); waiting on stdin`);

// Newline-delimited framing. A line longer than the message limit is answered with an error
// and skipped up to its newline, without holding it in memory.
const max = session.limits.maxMessageBytes ?? LIMITS.maxMessageBytes;
let parts = [], size = 0, skipping = false;
const pending = new Set();

function line(buf) {
  let text = buf.toString('utf8');
  if (text.endsWith('\r')) text = text.slice(0, -1);
  if (!text.trim()) return;
  const p = handleText(text, session).then((r) => { if (r) write(r); }, (e) => log(`unhandled: ${e.stack ?? e}`));
  pending.add(p);
  p.finally(() => pending.delete(p));
}

process.stdin.on('data', (chunk) => {
  let start = 0;
  for (;;) {
    const nl = chunk.indexOf(10, start);
    const piece = chunk.subarray(start, nl === -1 ? chunk.length : nl);
    if (!skipping) {
      size += piece.length;
      if (size > max) {
        skipping = true; parts = []; size = 0;
        write({ jsonrpc: '2.0', id: null, error: { code: -32600, message: `Invalid Request: a message is limited to ${max} bytes` } });
      } else parts.push(piece);
    }
    if (nl === -1) break;
    if (!skipping) line(Buffer.concat(parts));
    parts = []; size = 0; skipping = false;
    start = nl + 1;
  }
});

// The client closed stdin: stop the work in flight and exit once its answers (if any) are out.
process.stdin.on('end', async () => {
  if (parts.length && !skipping) line(Buffer.concat(parts));
  cancelAll(session);
  await Promise.allSettled([...pending]);
  process.exit(0);
});
process.stdout.on('error', () => process.exit(0)); // the client went away
