// The repository as a plugin for AI assistants (docs/plugin.md): the Claude manifest and
// marketplace, the Codex manifest, the skill, the privacy page and the plugin docs. Offline
// checks of the rules the plugin documentation states, and the MCP server started exactly as the
// manifest declares it, with the variables a client substitutes filled in here.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('../', import.meta.url));
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const json = (rel) => JSON.parse(read(rel));

const PKG = json('package.json');
const PLUGIN = json('.claude-plugin/plugin.json');
const MARKET = json('.claude-plugin/marketplace.json');
const CODEX = json('.codex-plugin/plugin.json');
const SKILL_PATH = 'skills/cozy-tracker/SKILL.md';
const SKILL = read(SKILL_PATH);
const DOCS = ['docs/plugin.md', 'docs/plugin-submission.md'];
const PRIVACY = 'privacy/index.html';

// The directory's name rule: lowercase letters, digits and hyphens, up to 64, starting and
// ending with a letter or digit. The Agent Skills spec adds: no consecutive hyphens.
const NAME = /^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/;
const isHttps = (u) => { try { return new URL(u).protocol === 'https:'; } catch { return false; } };

test('plugin.json: name, metadata, version and listing fields', () => {
  assert.match(PLUGIN.name, NAME);
  assert.equal(PLUGIN.name, 'cozy-tracker');
  assert.doesNotMatch(PLUGIN.name, /^(claude|anthropic|anthropics|cc-plugin)(-|$)|\b(claude|anthropic|official)\b/, 'not a reserved name');
  assert.equal(PLUGIN.version, PKG.version, 'the version is package.json\'s');
  for (const key of ['displayName', 'description', 'license']) assert.ok(typeof PLUGIN[key] === 'string' && PLUGIN[key].trim(), key);
  assert.ok(PLUGIN.author && typeof PLUGIN.author.name === 'string' && PLUGIN.author.name, 'author.name is required in author');
  assert.ok(!('email' in PLUGIN.author), 'no email address');
  for (const key of ['homepage', 'repository', 'documentationUrl', 'supportUrl', 'privacyPolicyUrl'])
    assert.ok(isHttps(PLUGIN[key]), `${key} is an https URL: ${PLUGIN[key]}`);
  assert.ok(isHttps(PLUGIN.author.url), 'author.url');
  assert.ok(!('termsOfServiceUrl' in PLUGIN), 'no terms of service were written');
  assert.ok(Array.isArray(PLUGIN.keywords) && PLUGIN.keywords.every((k) => typeof k === 'string'));
  // The icon is a path to an image inside the plugin (manifest reference, directory listing fields).
  assert.match(PLUGIN.icon, /^\.\//);
  const icon = fs.readFileSync(path.join(ROOT, PLUGIN.icon));
  assert.deepEqual([...icon.subarray(0, 8)], [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 'the icon is a PNG');
  // The listing URLs point at things in this repository.
  assert.equal(PLUGIN.documentationUrl, 'https://github.com/gandtr/cozy-tracker/blob/main/docs/plugin.md');
  assert.ok(fs.existsSync(path.join(ROOT, 'docs/plugin.md')));
  assert.equal(PLUGIN.privacyPolicyUrl, 'https://tracker.coze.org/privacy/');
  assert.ok(fs.existsSync(path.join(ROOT, PRIVACY)));
  assert.equal(PLUGIN.supportUrl, `${PKG.bugs.url}`);
});

test('plugin.json declares one stdio server, inline, that runs a file in the plugin', () => {
  // Inline in the manifest, not a root .mcp.json that would also configure this repository.
  assert.ok(!fs.existsSync(path.join(ROOT, '.mcp.json')), 'no root .mcp.json');
  const servers = Object.entries(PLUGIN.mcpServers);
  assert.equal(servers.length, 1);
  const [name, server] = servers[0];
  assert.equal(name, 'cozy-tracker');
  assert.equal(server.command, 'node', 'a plain command, no shell and no package launcher');
  assert.ok(!('env' in server) && !('type' in server && server.type !== 'stdio'));
  assert.equal(server.args[0], '${CLAUDE_PLUGIN_ROOT}/tools/mcp-server.js');
  assert.ok(fs.existsSync(path.join(ROOT, 'tools/mcp-server.js')), 'the server is in the plugin');
  // The workspace is the user's project, read by the server from the environment Claude Code gives it: the
  // directory's checklist allows no variable but ${CLAUDE_PLUGIN_ROOT} in a server's command.
  assert.deepEqual(server.args.slice(1), ['--root-from-env', 'CLAUDE_PROJECT_DIR'], 'the workspace is the user\'s project');
  for (const a of [server.command, ...server.args]) {
    assert.ok(!a.includes('..'), `no path climbs out: ${a}`);
    assert.deepEqual([...a.matchAll(/\$\{?([A-Za-z_][A-Za-z0-9_]*)/g)].map((m) => m[1]).filter((n) => n !== 'CLAUDE_PLUGIN_ROOT'), [], `no variable but CLAUDE_PLUGIN_ROOT: ${a}`);
  }
  // No top-level bin/ directory: claude.ai and Cowork refuse a plugin that has one.
  assert.ok(!fs.existsSync(path.join(ROOT, 'bin')), 'no top-level bin/');
});

test('marketplace.json: one plugin, the repository root', () => {
  assert.match(MARKET.name, /^[A-Za-z0-9][A-Za-z0-9._-]*$/);
  assert.ok(!MARKET.name.includes('..'));
  assert.equal(MARKET.name, 'cozy-audio');
  assert.equal(MARKET.owner?.name, 'Gand');
  assert.ok(!('email' in MARKET.owner));
  assert.equal(MARKET.plugins.length, 1);
  const [entry] = MARKET.plugins;
  assert.equal(entry.name, PLUGIN.name, 'installed as cozy-tracker@cozy-audio');
  assert.equal(typeof entry.source, 'string');
  assert.match(entry.source, /^\.\//, 'a relative source starts with ./');
  assert.ok(!entry.source.includes('..'));
  const dir = path.resolve(ROOT, entry.source);
  assert.equal(path.relative(ROOT, dir), '', 'the source is the marketplace root');
  assert.ok(fs.statSync(dir).isDirectory() && fs.existsSync(path.join(dir, '.claude-plugin/plugin.json')));
  // Directory listing fields belong in plugin.json only; version comes from plugin.json.
  for (const key of ['icon', 'documentationUrl', 'supportUrl', 'privacyPolicyUrl', 'termsOfServiceUrl', 'version', 'mcpServers'])
    assert.ok(!(key in entry), `no ${key} in the marketplace entry`);
});

test('the Codex manifest: the same plugin, the skill, no server, and the one source of the OpenAI listing', () => {
  assert.equal(CODEX.name, PLUGIN.name);
  assert.equal(CODEX.version, PKG.version);
  assert.ok(CODEX.description);
  assert.equal(CODEX.skills, './skills/');
  assert.ok(fs.existsSync(path.join(ROOT, CODEX.skills, 'cozy-tracker/SKILL.md')));
  // Codex expands no project variable in a plugin's server, so the server is added by hand; the
  // OpenAI directory package (tools/pack-plugin.js) is skills-only.
  for (const key of ['mcpServers', 'apps', 'hooks']) assert.ok(!(key in CODEX), `no ${key}`);
  // The identity the two manifests share is the same.
  for (const key of ['homepage', 'repository', 'license']) assert.equal(CODEX[key], PLUGIN[key], key);
  assert.deepEqual(CODEX.author, PLUGIN.author);
  assert.ok(!('email' in CODEX.author));
  const i = CODEX.interface;
  assert.equal(i.displayName, PLUGIN.displayName);
  assert.equal(i.developerName, PLUGIN.author.name);
  assert.equal(i.websiteURL, PLUGIN.homepage);
  assert.equal(i.supportURL, PLUGIN.supportUrl);
  assert.equal(i.privacyPolicyURL, PLUGIN.privacyPolicyUrl);
  assert.ok(!('termsOfServiceURL' in i), 'no terms of service were written');
  for (const key of ['websiteURL', 'supportURL', 'privacyPolicyURL']) assert.ok(isHttps(i[key]), key);
  assert.equal(i.composerIcon, PLUGIN.icon);
  for (const key of ['composerIcon', 'logo']) assert.ok(fs.existsSync(path.join(ROOT, i[key])), key);
  assert.deepEqual(CODEX.extensions?.['com.openai']?.publication, { countries: [] }, 'published without a country restriction');
});

// ---- the skill ---------------------------------------------------------------------------------

function frontmatter(text) {
  const m = /^---\n([\s\S]*?)\n---\n/.exec(text);
  assert.ok(m, 'front matter between --- lines at the top');
  const fields = {};
  for (const line of m[1].split('\n')) {
    const kv = /^([A-Za-z_-]+):\s?(.*)$/.exec(line);
    assert.ok(kv, `one key: value per line: ${line}`);
    fields[kv[1]] = kv[2];
  }
  return { fields, body: text.slice(m[0].length) };
}

test('the skill\'s front matter obeys the documented limits', () => {
  const { fields, body } = frontmatter(SKILL);
  // The keys a claude.ai upload and the Agent Skills spec accept.
  const allowed = ['name', 'description', 'license', 'compatibility', 'metadata', 'allowed-tools'];
  assert.deepEqual(Object.keys(fields).filter((k) => !allowed.includes(k)), []);
  assert.match(fields.name, NAME);
  assert.doesNotMatch(fields.name, /--/);
  assert.equal(fields.name, path.basename(path.dirname(SKILL_PATH)), 'the name is the folder\'s');
  assert.ok(fields.description.length >= 1 && fields.description.length <= 1024, `description ${fields.description.length} chars`);
  assert.doesNotMatch(fields.description, /^["'[{>|]|: |<|>/, 'a plain YAML scalar with no angle brackets');
  assert.ok(body.split('\n').length < 500, 'the body stays under 500 lines');
  // One skill for every client: no client's product name and no client's variables. The plugin
  // folder is named relative to the skill file instead.
  assert.doesNotMatch(SKILL, /claude|anthropic|codex|chatgpt|openai/i, 'provider-neutral');
  assert.doesNotMatch(SKILL, /\$\{?[A-Z_]{3,}\}?/, 'no environment variables');
  // The three modes, and the sentence mode C owes the user every time.
  for (const mode of ['**Mode A: tools connected.**', '**Mode B: no tools, but a shell where cozy-tracker runs.**', '**Mode C: neither.**'])
    assert.ok(SKILL.includes(mode), mode);
  assert.match(SKILL, /nothing was validated, linted, built, rendered or\s+measured by a tool/);
  assert.match(SKILL, /https:\/\/tracker\.coze\.org\/player\//);
  assert.match(SKILL, /## Nobody listened/);
  assert.match(SKILL, /Do not install, download or clone anything yourself/);
  // SID songs are not rendered: neither the skill nor the server's prompts send one to render_song.
  assert.match(SKILL, /\*\*SID songs\*\*[^\n]*\n[^\n]*libopenmpt does not play SID/);
});

// ---- the server as the manifest starts it ------------------------------------------------------

function substitute(value, vars) {
  return value.replace(/\$\{([A-Z_]+)\}/g, (all, name) => {
    assert.ok(name in vars, `the test substitutes ${all}`);
    return vars[name];
  });
}

function startDeclared(project) {
  const server = PLUGIN.mcpServers['cozy-tracker'];
  const vars = { CLAUDE_PLUGIN_ROOT: ROOT.replace(/\/$/, ''), CLAUDE_PROJECT_DIR: project };
  const command = server.command === 'node' ? process.execPath : server.command;
  const child = spawn(command, server.args.map((a) => substitute(a, vars)), {
    cwd: os.tmpdir(), stdio: ['pipe', 'pipe', 'pipe'],
    env: { ...process.env, CLAUDE_PLUGIN_ROOT: vars.CLAUDE_PLUGIN_ROOT, CLAUDE_PROJECT_DIR: project },
  });
  const messages = [], waiters = [];
  let buf = '', stderr = '';
  child.stderr.on('data', (d) => { stderr += d; });
  child.stdout.on('data', (d) => {
    buf += d;
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const m = JSON.parse(buf.slice(0, i));
      buf = buf.slice(i + 1);
      messages.push(m);
      for (const w of [...waiters]) if (w.id === m.id) { waiters.splice(waiters.indexOf(w), 1); w.resolve(m); }
    }
  });
  let nextId = 1;
  const request = (method, params = {}) => new Promise((resolve, reject) => {
    const id = nextId++;
    const t = setTimeout(() => reject(new Error(`no answer to ${method}; stderr:\n${stderr}`)), 30_000);
    waiters.push({ id, resolve: (m) => { clearTimeout(t); resolve(m); } });
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
  });
  const notify = (method) => child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method })}\n`);
  const close = () => new Promise((resolve) => { child.on('close', resolve); child.stdin.end(); });
  return { request, notify, close, stderr: () => stderr };
}

let toolNames = null;

test('the server, started as the manifest declares it, answers tools/list in the project', async () => {
  const project = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cozy-plugin-')));
  try {
    fs.copyFileSync(path.join(ROOT, 'songs/lantern_walk.json'), path.join(project, 'song.json'));
    const s = startDeclared(project);
    const init = await s.request('initialize', { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'plugin-test', version: '0' } });
    assert.equal(init.result.serverInfo.name, 'cozy-tracker');
    s.notify('notifications/initialized');
    const list = await s.request('tools/list');
    toolNames = list.result.tools.map((t) => t.name);
    assert.equal(toolNames.length, 15);
    // The workspace is the project: a relative path resolves there.
    const v = await s.request('tools/call', { name: 'validate_song', arguments: { path: 'song.json' } });
    assert.equal(v.result.isError, undefined, JSON.stringify(v.result));
    assert.equal(v.result.structuredContent.valid, true);
    await s.close();
    assert.match(s.stderr(), new RegExp(`serving ${project.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`));
  } finally {
    fs.rmSync(project, { recursive: true, force: true });
  }
});

test('every tool the skill names exists, and every tool is named in the skill or docs/plugin.md', async () => {
  if (!toolNames) {
    const { createSession, handleMessage } = await import('../tools/mcp-core.js');
    const session = createSession({ root: ROOT, log: () => {} });
    await handleMessage({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 't', version: '0' } } }, session);
    toolNames = (await handleMessage({ jsonrpc: '2.0', id: 2, method: 'tools/list' }, session)).result.tools.map((t) => t.name);
  }
  // Snake-case identifiers in backticks that look like tool names.
  const named = (text) => new Set([...text.matchAll(/`(?:mcp__plugin_cozy-tracker_cozy-tracker__)?([a-z]+(?:_[a-z]+)+)`/g)].map((m) => m[1]));
  const inSkill = named(SKILL);
  // A client that shows MCP App panels also gets open_player (tools/mcp-app.js); the panel's own tools are not the model's.
  const { APP_TOOLS, appOnly } = await import('../tools/mcp-app.js');
  const known = new Set([...toolNames, ...APP_TOOLS.filter((t) => !appOnly(t)).map((t) => t.name)]);
  const { PROMPTS } = await import('../tools/mcp-resources.js');
  // An argument of check_adaptive and the server's prompts, named as such.
  const ignore = new Set(['max_wait', ...PROMPTS.map((p) => p.name)]);
  assert.deepEqual([...inSkill].filter((n) => !known.has(n) && !ignore.has(n)), [], 'names in the skill that are not tools');
  const docs = read('docs/plugin.md');
  assert.deepEqual(toolNames.filter((n) => !inSkill.has(n) && !docs.includes(`\`${n}\``)), [], 'tools named nowhere');
  // The prefix the skill gives is Claude Code's documented form for a plugin's server:
  // mcp__plugin_<plugin>_<server>__<tool>.
  assert.ok(SKILL.includes(`mcp__plugin_${PLUGIN.name}_${Object.keys(PLUGIN.mcpServers)[0]}__`));
  // The resources the skill points to are the server's.
  const { RESOURCES } = await import('../tools/mcp-resources.js');
  const served = new Set(RESOURCES.map((r) => r.uri));
  const uris = [...SKILL.matchAll(/`(cozy:\/\/[^`]+)`/g)].map((m) => m[1]);
  assert.ok(uris.length >= 5);
  assert.deepEqual(uris.filter((u) => !served.has(u)), [], 'resources the server does not serve');
});

/** Start the server as the manifest declares it, in the plugin's own folder, with `env`; resolves { code, out, err }. */
function startRefused(env) {
  const server = PLUGIN.mcpServers['cozy-tracker'];
  const args = server.args.map((a) => substitute(a, { CLAUDE_PLUGIN_ROOT: ROOT.replace(/\/$/, '') }));
  const child = spawn(process.execPath, args, { cwd: ROOT, env, stdio: ['pipe', 'pipe', 'pipe'] });
  let out = '', err = '';
  child.stdout.on('data', (d) => { out += d; });
  child.stderr.on('data', (d) => { err += d; });
  child.stdin.end(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'plugin-test', version: '0' } } })}\n`);
  return new Promise((resolve) => child.on('close', (code) => resolve({ code, out, err })));
}

test('without a project directory in its environment, the declared server refuses to start (never the plugin folder)', async () => {
  const file = path.join(fs.realpathSync(os.tmpdir()), `cozy-plugin-file-${process.pid}`);
  fs.writeFileSync(file, 'not a directory');
  try {
    const base = { ...process.env };
    delete base.CLAUDE_PROJECT_DIR;
    for (const [env, why] of [[base, /CLAUDE_PROJECT_DIR is not set/], [{ ...base, CLAUDE_PROJECT_DIR: '' }, /CLAUDE_PROJECT_DIR is not set/],
      [{ ...base, CLAUDE_PROJECT_DIR: path.join(os.tmpdir(), 'cozy-plugin-missing-dir') }, /is not an existing directory/],
      [{ ...base, CLAUDE_PROJECT_DIR: file }, /is not an existing directory/]]) {
      const r = await startRefused(env);
      assert.notEqual(r.code, 0, r.err);
      assert.equal(r.out, '', 'nothing on stdout');
      assert.match(r.err, why);
      assert.doesNotMatch(r.err, /serving/, 'it did not start in its working directory');
    }
  } finally { fs.rmSync(file, { force: true }); }
  // The flag takes a variable's name, and not with --root.
  const bad = spawn(process.execPath, [path.join(ROOT, 'tools/mcp-server.js'), '--root', '.', '--root-from-env', 'CLAUDE_PROJECT_DIR'], { cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'] });
  let err = '';
  bad.stderr.on('data', (d) => { err += d; });
  assert.notEqual(await new Promise((r) => bad.on('close', r)), 0);
  assert.match(err, /not both/);
});

test('the server started with no --root works in its working directory', async () => {
  const project = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cozy-plugin-cwd-')));
  try {
    fs.copyFileSync(path.join(ROOT, 'songs/lantern_walk.json'), path.join(project, 'song.json'));
    const env = { ...process.env };
    delete env.CLAUDE_PROJECT_DIR;
    const child = spawn(process.execPath, [path.join(ROOT, 'tools/mcp-server.js')], { cwd: project, env, stdio: ['pipe', 'pipe', 'pipe'] });
    let out = '', err = '';
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { err += d; });
    const closed = new Promise((resolve) => child.on('close', resolve));
    for (const m of [
      { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'plugin-test', version: '0' } } },
      { jsonrpc: '2.0', method: 'notifications/initialized' },
      { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'validate_song', arguments: { path: 'song.json' } } },
    ]) child.stdin.write(`${JSON.stringify(m)}\n`);
    child.stdin.end();
    await closed;
    const answer = out.trim().split('\n').map((l) => JSON.parse(l)).find((m) => m.id === 2);
    assert.equal(answer?.result?.structuredContent?.valid, true, `${out}\n${err}`);
    assert.ok(err.includes(`serving ${project}`), err);
  } finally {
    fs.rmSync(project, { recursive: true, force: true });
  }
});

// A setup whose configuration names a fixed project (an absolute path after --root) is global in
// Claude Desktop: every such snippet is followed by the warning that the tools work only there.
// Codex's own file (`codex mcp add` writes it) serves every project, each from the session's
// folder, so neither a `codex mcp add` nor an entry offered for that file fixes a project.
test('no documented registration fixes a project without saying the tools work only there', () => {
  const WARNING = 'The tools work only in that directory';
  let checked = 0;
  for (const f of ['docs/plugin.md', 'docs/mcp.md']) {
    const text = read(f);
    const blocks = [...text.matchAll(/```[^\n]*\n([\s\S]*?)```/g)];
    blocks.forEach((b, i) => {
      const body = b[1];
      assert.doesNotMatch(body, /codex mcp add[^\n]*--root/, `${f}: a global codex mcp add with a fixed --root`);
      if (!/--root["',\s]+"?(?:\/|~)/.test(body)) return;
      checked++;
      const after = text.slice(b.index + b[0].length, blocks[i + 1]?.index ?? text.length).split(/\n#+ /)[0].replace(/\s+/g, ' ');
      assert.ok(after.includes(WARNING), `${f}: the snippet with ${/--root["',\s]+"?([^"\s]+)/.exec(body)[1]} is not followed by "${WARNING}"`);
    });
    // Codex's home folder holds one entry for every project, so an entry offered for it names no project.
    blocks.forEach((b) => {
      if (!/\[mcp_servers\./.test(b[1])) return;
      const before = text.slice(0, b.index).trimEnd().split(/\n\n/).at(-1);
      if (/CODEX_HOME|~\/\.codex\//.test(before)) assert.doesNotMatch(b[1], /--root/, `${f}: an entry for Codex's home folder with a fixed --root`);
    });
  }
  assert.ok(checked >= 3, `${checked} snippets with a fixed project were checked`);
});

// ---- the privacy page and the docs -------------------------------------------------------------

const EMAIL = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/;

test('the plugin files, the privacy page and the docs name no email address and no other repository', () => {
  const files = [PRIVACY, ...DOCS, SKILL_PATH, '.claude-plugin/plugin.json', '.claude-plugin/marketplace.json', '.codex-plugin/plugin.json'];
  // Names that must not appear, kept outside the repository: COZY_PRIVATE_NAMES=a,b,c.
  const privateNames = (process.env.COZY_PRIVATE_NAMES ?? '').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
  for (const f of files) {
    const text = read(f);
    assert.doesNotMatch(text, EMAIL, `${f}: an email address`);
    for (const m of text.matchAll(/(?<![\w.-])github\.com\/([\w.-]+)\/([\w.-]+)/g))
      assert.equal(`${m[1]}/${m[2]}`.replace(/\.git$/, ''), 'gandtr/cozy-tracker', `${f}: a link to another repository`);
    assert.doesNotMatch(text, /(?:^|\s)#\d+\b|\/issues\/\d+/, `${f}: an issue number`);
    for (const name of privateNames) assert.ok(!text.toLowerCase().includes(name), `${f}: names ${name}`);
  }
});

test('the privacy page: dated, a way back home, the contact route, no scripts, in the sitemap', () => {
  const html = read(PRIVACY);
  assert.match(html, /Last updated: 2026-12-18/);
  assert.match(html, /href="\.\.\/"/, 'a link to the home page');
  assert.match(html, /href="https:\/\/github\.com\/gandtr\/cozy-tracker\/issues"/);
  assert.doesNotMatch(html, /<script\b/i, 'no scripts');
  assert.doesNotMatch(html, /<form\b/i, 'no forms');
  // Every local href and src resolves to a file in the repository.
  for (const m of html.matchAll(/\b(?:href|src)\s*=\s*"([^"]+)"/g)) {
    const url = m[1];
    if (/^[a-z]+:/i.test(url)) continue;
    let rel = path.posix.normalize(path.posix.join('privacy', url.split('#')[0]));
    if (url.endsWith('/')) rel = path.posix.join(rel, 'index.html');
    assert.ok(fs.existsSync(path.join(ROOT, rel)), `${url} → ${rel}`);
  }
  for (const m of html.matchAll(/url\("([^"]+)"\)/g)) assert.ok(fs.existsSync(path.join(ROOT, 'privacy', m[1])), m[1]);
  // The same palette as the listen page.
  const vars = (h) => /:root\s*\{([^}]*)\}/.exec(h)[1].replace(/\/\*.*?\*\//g, '').replace(/\s+/g, '');
  assert.equal(vars(html), vars(read('listen/index.html')));
  assert.match(read('sitemap.xml'), /<loc>https:\/\/tracker\.coze\.org\/privacy\/<\/loc>/);
});

test('in-page anchors in the plugin docs lead to headings', () => {
  const slug = (h) => h.toLowerCase().replace(/[`*]/g, '').replace(/[^\w\s-]/g, '').trim().replace(/\s+/g, '-');
  for (const f of DOCS) {
    const text = read(f);
    const ids = new Set([...text.matchAll(/^#+\s+(.+)$/gm)].map((m) => slug(m[1])));
    for (const m of text.replace(/```[\s\S]*?```/g, '').matchAll(/\]\(#([^)]+)\)/g)) assert.ok(ids.has(m[1]), `${f}: #${m[1]}`);
  }
});

test('the README points to the plugin and the package ships the skill', () => {
  assert.match(read('README.md'), /\/plugin install cozy-tracker --marketplace gandtr\/cozy-tracker/);
  assert.ok(PKG.files.includes('skills/'));
  assert.ok(!PKG.files.some((f) => f.startsWith('.claude-plugin') || f.startsWith('.codex-plugin') || f.startsWith('privacy')));
});
