// tools/pack-plugin.js: the skills-only package for OpenAI's plugin directory. The ZIP is read
// back with a reader written here (and with `unzip` where it is installed), every limit the
// packer enforces is checked on the real package, each refusal is provoked, and two packs must be
// the same bytes. The skill's references and repository paths are checked against the package
// and the repository.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';
import {
  collectOpenAI, validateOpenAI, packOpenAI, openaiManifest, referenceText, walkFiles, pngSize,
  REFERENCES, LIMITS, CATEGORIES, AGENT_PLUGINS_SCHEMA, PackError,
} from '../tools/pack-plugin.js';
import { RESOURCES } from '../tools/mcp-resources.js';

const ROOT = fileURLToPath(new URL('../', import.meta.url));
const PACKER = path.join(ROOT, 'tools/pack-plugin.js');
const SOURCE = JSON.parse(fs.readFileSync(path.join(ROOT, '.codex-plugin/plugin.json'), 'utf8'));
const PKG = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
const SKILL = fs.readFileSync(path.join(ROOT, 'skills/cozy-tracker/SKILL.md'), 'utf8');

/** A small ZIP reader: the central directory, each local header, inflated data checked by CRC. */
function readZip(buf) {
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 22 - 0xffff); i--) if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  assert.ok(eocd >= 0, 'an end-of-central-directory record');
  const count = buf.readUInt16LE(eocd + 10), cdSize = buf.readUInt32LE(eocd + 12), cdOffset = buf.readUInt32LE(eocd + 16);
  assert.equal(cdOffset + cdSize, eocd, 'the central directory ends where the end record starts');
  const entries = [];
  let p = cdOffset;
  for (let n = 0; n < count; n++) {
    assert.equal(buf.readUInt32LE(p), 0x02014b50, 'a central directory header');
    const madeBy = buf.readUInt16LE(p + 4), flags = buf.readUInt16LE(p + 8), method = buf.readUInt16LE(p + 10);
    const time = buf.readUInt16LE(p + 12), date = buf.readUInt16LE(p + 14), crc = buf.readUInt32LE(p + 16);
    const csize = buf.readUInt32LE(p + 20), usize = buf.readUInt32LE(p + 24);
    const nlen = buf.readUInt16LE(p + 28), xlen = buf.readUInt16LE(p + 30), clen = buf.readUInt16LE(p + 32);
    const external = buf.readUInt32LE(p + 38), offset = buf.readUInt32LE(p + 42);
    const name = buf.toString('utf8', p + 46, p + 46 + nlen);
    p += 46 + nlen + xlen + clen;
    assert.equal(buf.readUInt32LE(offset), 0x04034b50, `${name}: a local header`);
    const lnlen = buf.readUInt16LE(offset + 26), lxlen = buf.readUInt16LE(offset + 28);
    assert.equal(buf.toString('utf8', offset + 30, offset + 30 + lnlen), name, `${name}: the local header's name`);
    const body = buf.subarray(offset + 30 + lnlen + lxlen, offset + 30 + lnlen + lxlen + csize);
    const data = method === 8 ? zlib.inflateRawSync(body) : method === 0 ? Buffer.from(body) : assert.fail(`${name}: method ${method}`);
    assert.equal(data.length, usize, `${name}: size`);
    assert.equal(zlib.crc32(data), crc, `${name}: CRC`);
    entries.push({ name, data, madeBy, flags, method, time, date, mode: external >>> 16 });
  }
  assert.equal(p, cdOffset + cdSize);
  return entries;
}

function tmpDir(prefix) { return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix))); }
const pack = (args, cwd = ROOT) => spawnSync(process.execPath, [PACKER, ...args], { cwd, encoding: 'utf8' });

const { pkg, zip } = packOpenAI();
const entries = readZip(zip);

test('the ZIP opens, has one top-level directory and only regular files', () => {
  assert.ok(entries.length > 0);
  const tops = new Set(entries.map((e) => e.name.split('/')[0]));
  assert.deepEqual([...tops], ['cozy-tracker'], 'one plugin root, no siblings');
  for (const e of entries) {
    assert.ok(!e.name.endsWith('/'), `${e.name}: files only`);
    assert.equal(e.mode & 0o170000, 0o100000, `${e.name}: a regular file, not a link or a directory`);
    assert.equal(e.madeBy >> 8, 3, `${e.name}: Unix attributes`);
    assert.ok(e.flags & 0x0800, `${e.name}: UTF-8 name`);
    assert.ok(!e.name.split('/').some((s) => s.startsWith('.') || s === '..' || s === ''), `${e.name}: a clean path with no dotfiles`);
  }
  const names = entries.map((e) => e.name);
  assert.deepEqual(names, [...names].sort(), 'sorted');
  assert.equal(new Set(names.map((n) => n.toLowerCase())).size, names.length, 'unique without case');
});

test('the package holds exactly the manifest, the skill with its references, and the icons', () => {
  const names = entries.map((e) => e.name.slice('cozy-tracker/'.length));
  const skillFiles = walkFiles(path.join(ROOT, 'skills'), 'skills').map((f) => f.path);
  const refs = REFERENCES.map((r) => `skills/cozy-tracker/references/${r.file}`);
  assert.deepEqual(names, ['plugin.json', 'assets/icon-tracker.png', 'assets/logo.png', ...skillFiles, ...refs].sort());
  for (const n of names) assert.ok(!/^(?:tools|tests|player|docs|hooks)\/|^(?:mcp|\.mcp|\.app)\.json$|\.claude-plugin|\.codex-plugin/.test(n), n);
  // Every resource the MCP server serves travels as a reference, with the server's text (links aside).
  assert.deepEqual(RESOURCES.map((r) => r.uri).sort(), REFERENCES.map((r) => r.uri).sort());
  const byName = new Map(entries.map((e) => [e.name, e.data]));
  for (const r of REFERENCES) assert.equal(byName.get(`cozy-tracker/skills/cozy-tracker/references/${r.file}`).toString('utf8'), referenceText(r), r.file);
  // The skill is the repository's, byte for byte; no copy of a reference is committed.
  assert.equal(byName.get('cozy-tracker/skills/cozy-tracker/SKILL.md').toString('utf8'), SKILL);
  assert.ok(!fs.existsSync(path.join(ROOT, 'skills/cozy-tracker/references')), 'references are copied at pack time, not committed');
  assert.ok(fs.readFileSync(path.join(ROOT, '.gitignore'), 'utf8').split('\n').includes('build/'), 'the default output folder is ignored by git');
});

test('the packed manifest: Agent Plugins format, made from .codex-plugin/plugin.json, within every limit', () => {
  const m = JSON.parse(entries.find((e) => e.name === 'cozy-tracker/plugin.json').data.toString('utf8'));
  assert.deepEqual(m, openaiManifest(SOURCE));
  assert.equal(m.$schema, AGENT_PLUGINS_SCHEMA);
  assert.equal(m.name, 'cozy-tracker');
  assert.equal(m.version, PKG.version);
  assert.ok(!('skills' in m) && !('interface' in m) && !('mcpServers' in m), 'portable packages find skills/ themselves; the listing is in the extension');
  assert.ok(m.description.length <= LIMITS.description);
  assert.deepEqual(m.author, { name: 'Gand', url: 'https://tracker.coze.org/' });
  const openai = m.extensions['com.openai'];
  assert.deepEqual(Object.keys(openai).sort(), ['interface', 'publication']);
  assert.deepEqual(openai.publication, { countries: [] }, 'no country restriction');
  const i = openai.interface;
  assert.equal(i.displayName, 'Cozy Tracker');
  assert.ok(i.shortDescription.length <= 30 && i.shortDescription.length > 0, i.shortDescription);
  assert.ok(i.longDescription.length <= 4000);
  assert.ok(CATEGORIES.includes(i.category));
  assert.equal(i.category, 'Creativity');
  assert.ok(i.capabilities.length >= 1 && i.capabilities.length <= 20 && i.capabilities.every((c) => c.length <= 120));
  assert.ok(i.defaultPrompt.length <= 3 && i.defaultPrompt.every((p) => p.length <= 128));
  assert.equal(i.developerName, 'Gand');
  assert.equal(i.websiteURL, 'https://tracker.coze.org/');
  assert.equal(i.supportURL, 'https://github.com/gandtr/cozy-tracker/issues');
  assert.equal(i.privacyPolicyURL, 'https://tracker.coze.org/privacy/');
  assert.ok(!('termsOfServiceURL' in i), 'no terms of service were written; skills-only metadata does not require them');
  assert.equal(i.logo, './assets/logo.png');
  assert.equal(i.composerIcon, './assets/icon-tracker.png');
  for (const [file, side] of [['assets/logo.png', 1024], ['assets/icon-tracker.png', 160]]) {
    const data = entries.find((e) => e.name === `cozy-tracker/${file}`).data;
    assert.deepEqual(pngSize(data), { width: side, height: side }, file);
    assert.ok(data.length <= LIMITS.imageBytes);
  }
  assert.ok(entries.length <= LIMITS.entries && zip.length <= LIMITS.archiveBytes);
  assert.deepEqual(validateOpenAI(pkg), []);
});

test('the long description says what works without tools and that checks need the tools on a computer', () => {
  const t = SOURCE.interface.longDescription;
  assert.match(t, /tracker\.coze\.org\/player\//);
  assert.match(t, /nothing is validated, linted, built, rendered or measured by a tool/);
  assert.match(t, /The checks need a computer/);
  assert.doesNotMatch(t, /\bfree\b|\bbetter\b|\bbest\b/i);
});

test('every reference the skill names is in the package, and every repository path it names exists', () => {
  const inZip = new Set(entries.map((e) => e.name.slice('cozy-tracker/skills/cozy-tracker/'.length)));
  const refs = [...SKILL.matchAll(/`(references\/[^`\s]+)`/g)].map((m) => m[1]);
  assert.ok(refs.length >= 10, `${refs.length} references named`);
  assert.deepEqual(refs.filter((r) => !inZip.has(r)), [], 'references the package lacks');
  // Paths in the plugin folder: backticked repository paths, `<plugin folder>/...`, bare tool files and cozy-* commands.
  const repoPaths = [...SKILL.matchAll(/`((?:AGENTS\.md|(?:docs|songs|examples|schema|tools|sid|player)\/)[^`\s]*)`/g)].map((m) => m[1])
    .filter((p) => !/[<>*]/.test(p));
  const viaFolder = [...SKILL.matchAll(/<plugin folder>\/([\w./-]+\.\w+)/g)].map((m) => m[1]);
  assert.ok(repoPaths.length >= 10 && viaFolder.length >= 1, `${repoPaths.length} + ${viaFolder.length} paths named`);
  assert.deepEqual([...repoPaths, ...viaFolder].filter((p) => !fs.existsSync(path.join(ROOT, p))), [], 'paths that do not exist in the repository');
  const bareJs = [...SKILL.matchAll(/`([\w-]+\.js)`/g)].map((m) => m[1]).filter((f) => f !== 'lib.js');
  assert.ok(bareJs.length >= 10);
  assert.deepEqual(bareJs.filter((f) => !fs.existsSync(path.join(ROOT, 'tools', f))), [], 'tool files that do not exist');
  const commands = [...SKILL.matchAll(/`(cozy-[a-z0-9-]+)(?![\w/-])/g)].map((m) => m[1]).filter((c) => c !== 'cozy-tracker');
  assert.ok(commands.length >= 10);
  assert.deepEqual([...new Set(commands)].filter((c) => !(c in PKG.bin)), [], 'commands the package does not install');
  // The plugin folder is two levels above the skill file, and holds the tools.
  assert.ok(fs.existsSync(path.join(ROOT, 'skills/cozy-tracker', '../../tools/json2it.js')));
});

test('two packs are the same bytes, and the command writes, checks and refuses as documented', () => {
  assert.ok(packOpenAI().zip.equals(zip), 'in-process');
  const dir = tmpDir('cozy-pack-');
  try {
    for (const name of ['a.zip', 'b.zip']) {
      const r = pack(['openai', '--out', path.join(dir, name)]);
      assert.equal(r.status, 0, r.stderr);
      assert.match(r.stdout, /cozy-tracker\/skills\/cozy-tracker\/SKILL\.md/);
    }
    const a = fs.readFileSync(path.join(dir, 'a.zip')), b = fs.readFileSync(path.join(dir, 'b.zip'));
    assert.ok(a.equals(b), 'two runs give identical files');
    assert.ok(a.equals(zip), 'the command writes what packOpenAI builds');
    // The default output: build/plugin/ under the working directory.
    const r = pack(['openai'], dir);
    assert.equal(r.status, 0, r.stderr);
    assert.ok(fs.readFileSync(path.join(dir, 'build/plugin', `cozy-tracker-${PKG.version}-openai.zip`)).equals(zip));
    // --check writes nothing.
    const before = fs.readdirSync(dir).sort();
    const c = pack(['openai', '--check'], dir);
    assert.equal(c.status, 0, c.stderr);
    assert.match(c.stdout, /ok, \d+ files/);
    assert.deepEqual(fs.readdirSync(dir).sort(), before);
    // Arguments it does not take.
    for (const args of [[], ['anthropic'], ['openai', '--out', path.join(dir, 'x.tar')], ['openai', '--bogus'], ['openai', '--check', '--out', path.join(dir, 'y.zip')]]) {
      const bad = pack(args, dir);
      assert.equal(bad.status, 2, `${args.join(' ')}: ${bad.stderr}`);
      assert.match(bad.stderr, /Usage: node tools\/pack-plugin\.js/);
    }
    assert.ok(!fs.existsSync(path.join(dir, 'x.tar')) && !fs.existsSync(path.join(dir, 'y.zip')));
    // unzip, where it is installed, agrees with the reader above.
    const list = spawnSync('unzip', ['-Z1', path.join(dir, 'a.zip')], { encoding: 'utf8' });
    if (!list.error) {
      assert.equal(list.status, 0, list.stderr);
      assert.deepEqual(list.stdout.trim().split('\n'), entries.map((e) => e.name));
      const t = spawnSync('unzip', ['-tq', path.join(dir, 'a.zip')], { encoding: 'utf8' });
      assert.equal(t.status, 0, t.stdout + t.stderr);
    }
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

// ---- refusals -------------------------------------------------------------------------------------

/** A copy of the real package with `edit(copy)` applied; the problems validateOpenAI reports. */
function problemsAfter(edit) {
  const copy = { root: pkg.root, manifest: structuredClone(pkg.manifest), files: pkg.files.map((f) => ({ ...f })) };
  edit(copy);
  return validateOpenAI(copy);
}
const iface = (p) => p.manifest.extensions['com.openai'].interface;
const setFile = (p, rel, data) => {
  const f = p.files.find((x) => x.path === rel);
  if (f) f.data = data; else p.files.push({ path: rel, data });
};
const png = (w, h, pad = 0) => {
  const b = Buffer.alloc(33 + pad);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(b, 0);
  b.writeUInt32BE(13, 8); b.write('IHDR', 12, 'latin1'); b.writeUInt32BE(w, 16); b.writeUInt32BE(h, 20);
  return b;
};
const skillWith = (p, from, to) => setFile(p, 'skills/cozy-tracker/SKILL.md', Buffer.from(SKILL.replace(from, to)));

const REFUSALS = [
  ['a display name over 30 characters', (p) => { iface(p).displayName = 'Cozy Tracker for Game Music Now'; }, /displayName: 31 characters, at most 30/],
  ['a display name ending in Plugin', (p) => { iface(p).displayName = 'Cozy Tracker Plugin'; }, /must not end in "MCP", "MCP Server" or "Plugin"/],
  ['a short description over 30 characters', (p) => { iface(p).shortDescription = 'Game music written as JSON now!'; }, /shortDescription: 31 characters/],
  ['a short description on two lines', (p) => { iface(p).shortDescription = 'Game music\nas JSON'; }, /shortDescription: one line only/],
  ['no long description', (p) => { delete iface(p).longDescription; }, /longDescription: required/],
  ['a long description over 4000 characters', (p) => { iface(p).longDescription = 'a'.repeat(4001); }, /longDescription: 4001 characters/],
  ['a package description over 1024 characters', (p) => { p.manifest.description = 'a'.repeat(1025); }, /description: 1025 characters, at most 1024/],
  ['a pricing word', (p) => { iface(p).longDescription += ' It is free.'; }, /"free": no pricing/],
  ['a free trial in a capability', (p) => { iface(p).capabilities = ['Start a trial']; }, /"trial": no pricing/],
  ['a comparison', (p) => { iface(p).shortDescription = 'Better than other trackers'; }, /"Better": no comparisons/],
  ['an unknown category', (p) => { iface(p).category = 'Music'; }, /category: one of Productivity/],
  ['21 capabilities', (p) => { iface(p).capabilities = Array.from({ length: 21 }, (_, n) => `Capability ${n}`); }, /capabilities: a list of at most 20/],
  ['a capability over 120 characters', (p) => { iface(p).capabilities = ['c'.repeat(121)]; }, /capabilities\[0\]: 121 characters/],
  ['four default prompts', (p) => { iface(p).defaultPrompt = ['a', 'b', 'c', 'd']; }, /defaultPrompt: at most 3 prompts/],
  ['a default prompt over 128 characters', (p) => { iface(p).defaultPrompt = ['p'.repeat(129)]; }, /defaultPrompt\[0\]: 129 characters/],
  ['the same prompt twice', (p) => { iface(p).defaultPrompt = ['Write a song.', 'write a  song.']; }, /the prompts must differ/],
  ['an @mention in a prompt', (p) => { iface(p).defaultPrompt = ['Ask @cozy for a song.']; }, /no @mentions/],
  ['no developer name', (p) => { delete iface(p).developerName; }, /developerName: required/],
  ['an http support URL', (p) => { iface(p).supportURL = 'http://example.org/'; }, /supportURL: an https URL/],
  ['a URL with credentials', (p) => { iface(p).websiteURL = `https://user:pw${'@'}tracker.coze.org/`; }, /websiteURL: an https URL/],
  ['an invisible character', (p) => { iface(p).displayName = 'Cozy\u200BTracker'; }, /unsupported characters/],
  ['an author email', (p) => { p.manifest.author = { ...p.manifest.author, email: ['someone', 'example.org'].join('@') /* built here: the repository holds no address */ }; }, /author\.email/],
  ['a name ending in -mcp', (p) => { p.manifest.name = 'cozy-tracker-mcp'; }, /name: must not end in "mcp" or "plugin"/],
  ['a version that is not semver', (p) => { p.manifest.version = '1.0'; }, /version: a semantic version/],
  ['the wrong $schema', (p) => { p.manifest.$schema = 'https://example.org/schema.json'; }, /\$schema: must be/],
  ['lowercase country codes', (p) => { p.manifest.extensions['com.openai'].publication = { countries: ['us'] }; }, /countries: uppercase two-letter/],
  ['a desktop-only flag', (p) => { p.manifest.extensions['com.openai'].requires_local_executor = true; }, /requires_local_executor/],
  ['hooks in the extension', (p) => { p.manifest.extensions['com.openai'].hooks = './hooks/hooks.json'; }, /extensions\.com\.openai\.hooks/],
  ['reviewer credentials in the package', (p) => { p.manifest.extensions['com.openai'].review = { test_credentials: 'x' }; }, /review\.test_credentials/],
  ['no logo', (p) => { delete iface(p).logo; }, /logo: required, a square image/],
  ['a logo outside ./', (p) => { iface(p).logo = '../logo.png'; }, /logo: a \.\/ path inside the plugin/],
  ['a non-square logo', (p) => setFile(p, 'assets/logo.png', png(200, 100)), /must be square/],
  ['an icon under 48 pixels', (p) => setFile(p, 'assets/icon-tracker.png', png(32, 32)), /48 to 4096 pixels a side/],
  ['a logo over 4096 pixels', (p) => setFile(p, 'assets/logo.png', png(5000, 5000)), /48 to 4096 pixels a side/],
  ['a logo over 5 MiB', (p) => setFile(p, 'assets/logo.png', png(1024, 1024, LIMITS.imageBytes)), /bytes, at most 5242880/],
  ['a logo that is not a PNG', (p) => setFile(p, 'assets/logo.png', Buffer.from('GIF89a not a png')), /is not a PNG file/],
  ['more than 5000 entries', (p) => { for (let n = 0; n < 5000; n++) p.files.push({ path: `assets/extra/${n}.txt`, data: Buffer.from('x') }); }, /5015 entries, at most 5000/],
  ['over 512 MiB unpacked', (p) => { p.files.push({ path: 'assets/huge.bin', data: { length: 101 * 1024 * 1024 } }); for (let n = 0; n < 5; n++) p.files.push({ path: `assets/huge${n}.bin`, data: { length: 90 * 1024 * 1024 } }); }, /bytes unpacked, at most 536870912|at most 104857600 an entry/],
  ['a dotfile', (p) => p.files.push({ path: 'skills/cozy-tracker/.notes', data: Buffer.from('x') }), /no dotfiles/],
  ['a hooks file', (p) => p.files.push({ path: 'hooks/hooks.json', data: Buffer.from('{}') }), /no MCP, app or hook configuration/],
  ['an MCP configuration', (p) => p.files.push({ path: 'mcp.json', data: Buffer.from('{}') }), /no MCP, app or hook configuration/],
  ['two paths that differ only by case', (p) => p.files.push({ path: 'assets/LOGO.png', data: Buffer.from('x') }), /after case and Unicode folding/],
  ['a path too deep', (p) => p.files.push({ path: `skills/cozy-tracker/${'d/'.repeat(20)}f.md`, data: Buffer.from('x') }), /more than 20 path segments/],
  ['Claude in the skill', (p) => skillWith(p, 'This skill is the working loop.', 'This skill is the working loop for Claude.'), /"Claude" at line \d+: skill text must be provider-neutral/],
  ['a CLAUDE_ variable in a reference', (p) => setFile(p, 'skills/cozy-tracker/references/format.md', Buffer.from('run ${CLAUDE_PLUGIN_ROOT}/tools')), /references\/format\.md: "CLAUDE"/],
  ['a reference the package lacks', (p) => { p.files = p.files.filter((f) => !f.path.endsWith('references/lib.js')); }, /names references\/lib\.js, which the package does not hold/],
  ['a skill description over 1024 characters', (p) => skillWith(p, /^description: .*$/m, `description: ${'d'.repeat(1025)}`), /description: 1025 characters, at most 1024/],
  ['a skill without front matter', (p) => skillWith(p, /^---\n[\s\S]*?\n---\n/, ''), /must start with YAML front matter/],
  ['a skill whose name is not its folder\'s', (p) => skillWith(p, 'name: cozy-tracker', 'name: cozy-music'), /name must be the folder's, cozy-tracker/],
  ['an unknown front matter key', (p) => skillWith(p, 'name: cozy-tracker', 'name: cozy-tracker\nversion: 1'), /front matter key version/],
  ['an empty skill body', (p) => setFile(p, 'skills/cozy-tracker/SKILL.md', Buffer.from(SKILL.slice(0, SKILL.indexOf('\n---\n', 3) + 5))), /the instructions are empty/],
  ['a file directly under skills/', (p) => p.files.push({ path: 'skills/README.md', data: Buffer.from('x') }), /directly under skills\/ is not a skill/],
  ['an agents/openai.yaml without its interface', (p) => p.files.push({ path: 'skills/cozy-tracker/agents/openai.yaml', data: Buffer.from('policy:\n  allow_implicit_invocation: true\n') }), /interface with display_name and short_description/],
];

for (const [what, edit, why] of REFUSALS) {
  test(`refused: ${what}`, () => {
    const problems = problemsAfter(edit);
    assert.ok(problems.some((p) => why.test(p)), `expected ${why} in:\n${problems.join('\n')}`);
  });
}

test('refused before anything is collected: a symbolic link, a server in the source, a desktop-only source', () => {
  const root = tmpDir('cozy-pack-root-');
  try {
    fs.mkdirSync(path.join(root, '.codex-plugin'));
    fs.mkdirSync(path.join(root, 'skills/cozy-tracker'), { recursive: true });
    fs.mkdirSync(path.join(root, 'assets'));
    fs.copyFileSync(path.join(ROOT, '.codex-plugin/plugin.json'), path.join(root, '.codex-plugin/plugin.json'));
    fs.copyFileSync(path.join(ROOT, 'skills/cozy-tracker/SKILL.md'), path.join(root, 'skills/cozy-tracker/SKILL.md'));
    for (const f of ['assets/logo.png', 'assets/icon-tracker.png']) fs.copyFileSync(path.join(ROOT, f), path.join(root, f));
    // A copy that is clean packs to the same bytes as the repository.
    assert.ok(packOpenAI({ root }).zip.equals(zip));
    fs.symlinkSync('SKILL.md', path.join(root, 'skills/cozy-tracker/AGENTS.md'));
    assert.throws(() => collectOpenAI({ root }), (e) => e instanceof PackError && /skills\/cozy-tracker\/AGENTS\.md: a symbolic link/.test(e.message));
    fs.rmSync(path.join(root, 'skills/cozy-tracker/AGENTS.md'));
    // A committed copy of a reference is refused: the packer is its only source.
    fs.mkdirSync(path.join(root, 'skills/cozy-tracker/references'));
    fs.writeFileSync(path.join(root, 'skills/cozy-tracker/references/format.md'), 'old');
    assert.throws(() => collectOpenAI({ root }), /references\/format\.md: already in the repository/);
    fs.rmSync(path.join(root, 'skills/cozy-tracker/references'), { recursive: true });
    for (const [source, why] of [
      [{ ...SOURCE, mcpServers: './.mcp.json' }, /mcpServers: a skills-only package declares no mcpServers/],
      [{ ...SOURCE, extensions: { 'com.openai': { requires_local_executor: true } } }, /the skill works without a local executor/],
      [{ ...SOURCE, interface: { ...SOURCE.interface, logo: './assets/missing.png' } }, /interface\.logo: \.\/assets\/missing\.png does not exist/],
    ]) assert.throws(() => collectOpenAI({ root, source }), (e) => e instanceof PackError && why.test(e.message), String(why));
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('the command prints every problem and writes nothing when the package is refused', () => {
  const root = tmpDir('cozy-pack-cmd-');
  try {
    // The command packs its own repository; run a copy of the packer whose source is bad.
    for (const d of ['skills/cozy-tracker', 'assets', '.codex-plugin']) fs.mkdirSync(path.join(root, d), { recursive: true });
    for (const f of ['tools', 'AGENTS.md', 'docs', 'schema', 'songs', 'examples', 'skills/cozy-tracker/SKILL.md', 'assets/logo.png', 'assets/icon-tracker.png'])
      fs.cpSync(path.join(ROOT, f), path.join(root, f), { recursive: true });
    const bad = { ...SOURCE, interface: { ...SOURCE.interface, shortDescription: 'Compose and check game music written as JSON', category: 'Music' } };
    fs.writeFileSync(path.join(root, '.codex-plugin/plugin.json'), JSON.stringify(bad));
    const out = path.join(root, 'out.zip');
    const r = spawnSync(process.execPath, [path.join(root, 'tools/pack-plugin.js'), 'openai', '--out', out], { cwd: root, encoding: 'utf8' });
    assert.equal(r.status, 1, r.stderr);
    assert.match(r.stderr, /refused:\n {2}- interface\.shortDescription: 44 characters, at most 30\n {2}- interface\.category/);
    assert.ok(!fs.existsSync(out), 'nothing written');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});
