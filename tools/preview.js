#!/usr/bin/env node
/**
 * cozy-preview — open the browser tracker on the songs and modules of your own project.
 *
 * Usage: cozy-preview [song.json | module.it] [--root <dir>] [--port <n>]
 *
 * Serves the tracker page (player/index.html and exactly what it loads) and the project's songs,
 * modules, WAV samples and .cozy.json manifests on http://127.0.0.1:<port>, a free port unless
 * --port names one. It listens on 127.0.0.1 only, opens no outgoing connection, prints one line
 * with the URL to open (it carries a per-run token) and runs until interrupted (Ctrl+C). The
 * workspace is --root, or the working directory, as for cozy-mcp; a song given on the command
 * line (relative to the workspace) opens directly. The page can save a song back to its file. See docs/preview.md.
 */
import path from 'node:path';
import { workspaceRoot, resolvePath, ToolError } from './mcp-workspace.js';
import { workspaceKind } from './preview-files.js';
import { isMain } from './cli.js';
import { startPreview } from './preview-server.js';

const USAGE = 'Usage: cozy-preview [song.json | module.it] [--root <dir>] [--port <n>]  (node tools/preview.js)';

export function parseArgs(argv) {
  const out = { song: null, root: null, port: 0 };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const value = () => {
      if (i + 1 >= argv.length) throw new Error(`${a} needs a value`);
      return argv[++i];
    };
    if (a === '--help' || a === '-h') out.help = true;
    else if (a === '--root') out.root = value();
    else if (a === '--port') {
      const v = value();
      if (!/^\d{1,5}$/.test(v) || Number(v) > 65535) throw new Error(`--port takes a port number 0..65535, not ${v}`);
      out.port = Number(v);
    } else if (a.startsWith('-')) throw new Error(`unknown option ${a}`);
    else if (out.song === null) out.song = a;
    else throw new Error(`one song at most (got ${out.song} and ${a})`);
  }
  return out;
}

async function main() {
  let args;
  try { args = parseArgs(process.argv.slice(2)); } catch (e) {
    console.error(`cozy-preview: ${e.message}\n${USAGE}`);
    process.exit(2);
  }
  if (args.help) { console.log(USAGE); return; }
  let root, song = null;
  try {
    root = workspaceRoot(args.root ?? process.cwd());
    if (args.song !== null) {
      // Relative to the workspace (the working directory unless --root names another), or absolute.
      const rel = path.relative(root, path.resolve(root, args.song));
      const f = resolvePath(root, rel || '.', { kind: 'file', label: args.song });
      const kind = workspaceKind(f.abs);
      if (kind !== 'song' && kind !== 'module') throw new ToolError(`${args.song} is not a song (.json) or a module`);
      song = f.rel;
    }
  } catch (e) {
    console.error(`cozy-preview: ${e.message}`);
    process.exit(2);
  }
  let preview;
  try {
    preview = await startPreview({ root, port: args.port, song, log: (line) => console.error(line) });
  } catch (e) {
    console.error(`cozy-preview: could not listen on 127.0.0.1${args.port ? `:${args.port}` : ''}: ${e.message}`);
    process.exit(1);
  }
  console.log(`cozy-preview: open ${preview.url}  (serving ${root}; Ctrl+C stops it)`);
  const stop = () => { preview.close().then(() => process.exit(0)); setTimeout(() => process.exit(0), 2000).unref(); };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
}

if (isMain(import.meta.url)) await main();
