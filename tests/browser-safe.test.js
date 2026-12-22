import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { builtinModules } from 'node:module';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('../', import.meta.url));

// Modules the public site and the hosted studio load in a browser (or a worker). Some are
// created by later tasks; a file that does not exist yet is skipped.
const BROWSER_SAFE = [
  'tools/synth.js', 'tools/synth-presets.js', 'tools/validate-song.js', 'tools/analysis-core.js',
  'tools/sample-overrides.js', 'tools/wav.js', 'tools/render-core.js',
  'tools/sid-compile.js', 'tools/asm6502.js', 'tools/sid-data.js', 'tools/sid-tracks.js', 'tools/validate-sid.js',
  'tools/pixel-font.js',
  'tools/opm-compile.js',
];
const listJs = (dir) => fs.existsSync(path.join(ROOT, dir))
  ? fs.readdirSync(path.join(ROOT, dir)).filter((f) => f.endsWith('.js')).map((f) => `${dir}/${f}`) : [];

// Vendored third-party builds are audited separately; their Node references are guarded.
const vendored = (rel) => /^(?:player\/)?vendor\//.test(rel);
// Every Node built-in, bare or `node:`-prefixed, and its subpaths (fs/promises).
const builtins = [...new Set(builtinModules.map((m) => m.replace(/^node:/, '')))];
const NODE_ONLY = new RegExp(`^(?:node:|(?:${builtins.map((m) => m.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&')).join('|')})(?:/|$))`);
// Static import/export ... from '…', bare import '…', and dynamic import('…') with a string literal.
const IMPORT = /\b(?:(?:import|export)\s+(?:[\w*{}\s,$]+?\s+from\s+)?|import\s*\(\s*)['"]([^'"]+)['"]/g;

test('browser modules import nothing Node-only', () => {
  const roots = [...BROWSER_SAFE, ...listJs('tools/hosted'), ...listJs('player'), ...listJs('embed'), ...listJs('x68k'), ...listJs('soundtracks')]
    .filter((rel) => fs.existsSync(path.join(ROOT, rel)));
  const seen = new Set(), problems = [];
  const visit = (rel) => {
    if (seen.has(rel) || vendored(rel)) return;
    seen.add(rel);
    const source = fs.readFileSync(path.join(ROOT, rel), 'utf8');
    if (/\bBuffer\./.test(source)) problems.push(`${rel}: uses Buffer`);
    if (/\bprocess\./.test(source)) problems.push(`${rel}: uses process`);
    for (const [, spec] of source.matchAll(IMPORT)) {
      if (NODE_ONLY.test(spec)) { problems.push(`${rel}: imports ${spec}`); continue; }
      if (!spec.startsWith('.') && !spec.startsWith('/')) continue; // a bare package: not project code
      // A version tag on an address (embed/embed.js: `./embed-core.js?v=…`) is not part of the file's name.
      const file = spec.split('?')[0];
      const target = file.startsWith('/') ? file.slice(1) : path.posix.normalize(path.posix.join(path.posix.dirname(rel), file));
      assert.ok(fs.existsSync(path.join(ROOT, target)), `${rel}: ${spec} does not exist`);
      visit(target);
    }
  };
  roots.forEach(visit);
  assert.ok(seen.has('tools/analysis-core.js') && seen.has('tools/hosted/admit.js'), 'the hosted core is scanned');
  assert.ok(seen.has('embed/embed.js') && seen.has('player/module-kind.js'), 'the embed player is scanned');
  assert.ok(seen.has('tools/opm.js') && seen.has('tools/adpcm.js') && seen.has('tools/hbo-stagger.js') && seen.has('tools/mod-patterns.js'), 'the X68000 compiler is scanned');
  assert.deepEqual(problems, []);
});

test('the scan sees every Node built-in and dynamic imports', () => {
  const specs = (source) => [...source.matchAll(IMPORT)].map((m) => m[1]);
  assert.deepEqual(specs(`import a from './a.js';\nexport { b } from "../b.js";\nconst c = await import('./c.js');\nimport ( "d" );`),
    ['./a.js', '../b.js', './c.js', 'd']);
  for (const spec of ['node:test', 'fs', 'fs/promises', 'path', 'url', 'child_process', 'worker_threads', 'os', 'crypto', 'node:crypto', 'zlib'])
    assert.ok(NODE_ONLY.test(spec), spec);
  for (const spec of ['./fs.js', '../path/x.js', 'fsevents', 'urlencode', 'osc']) assert.ok(!NODE_ONLY.test(spec), spec);
});
