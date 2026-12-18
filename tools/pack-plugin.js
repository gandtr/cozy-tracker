#!/usr/bin/env node
/**
 * pack-plugin: the plugin as a package for a plugin directory. Node only, no dependencies.
 *
 *   node tools/pack-plugin.js openai [--out <file.zip>] [--check]
 *
 * `openai` writes the skills-only submission ZIP for OpenAI's plugin directory (docs/plugin.md,
 * docs/plugin-submission.md): one top-level directory, `cozy-tracker/`, holding
 *
 *   plugin.json                        the manifest in the Agent Plugins format, made from
 *                                      .codex-plugin/plugin.json (the one source of the listing)
 *   skills/cozy-tracker/SKILL.md       the skill, as it is in the repository
 *   skills/cozy-tracker/references/    the guides the MCP server serves as resources, copied here
 *                                      at pack time (tools/mcp-resources.js), links rewritten
 *   assets/...                         the logo and the composer icon the manifest names
 *
 * and nothing else. Everything is checked first, against the limits OpenAI's documentation
 * states (field lengths, required fields, categories, icon size read from the PNG header, entry
 * count, sizes, paths, the skill's front matter, provider-neutral text, no pricing words); on any
 * breach nothing is written and each problem is printed. `--check` checks without writing.
 * The ZIP is written in-process and is deterministic: sorted entries, fixed timestamps, fixed
 * file modes, so two packs of the same files are identical bytes.
 *
 * The default output is build/plugin/<name>-<version>-openai.zip under the working directory.
 */
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { isMain, parseCli, usageError } from './cli.js';
import { RESOURCES, readResource } from './mcp-resources.js';

export const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const USAGE = 'Usage: node tools/pack-plugin.js openai [--out <file.zip>] [--check]';
const REPO_BLOB = 'https://github.com/gandtr/cozy-tracker/blob/main/';
export const AGENT_PLUGINS_SCHEMA = 'https://agent-plugins.org/schemas/1.0.0/plugin.schema.json';

/** The limits, from OpenAI's submission pages (read 2026-12-18). Where two pages differ, the stricter. */
export const LIMITS = {
  nameLength: 64, versionLength: 64,
  description: 1024,          // package validation (plugin_description_too_long); the field table says 4000
  authorName: 120, url: 1024, // listing URLs at final submission (2048 for package validation)
  displayName: 30, shortDescription: 30, longDescription: 4000, developerName: 80,
  capabilities: 20, capability: 120, defaultPrompts: 3, defaultPrompt: 128, keywords: 25,
  imageBytes: 5 * 1024 * 1024, imageMinSide: 48, imageMaxSide: 4096,
  skillDescription: 1024, skillIdentity: 64,
  entries: 5000, archiveBytes: 100 * 1000 * 1000, memberBytes: 100 * 1024 * 1024,
  uncompressedBytes: 512 * 1024 * 1024, pathSegments: 20, pathBytes: 255,
};

export const CATEGORIES = ['Productivity', 'Creativity', 'Developer Tools', 'Business & Operations', 'Data & Analytics',
  'Communication', 'Education & Research', 'Security', 'Finance', 'Healthcare', 'Travel', 'Entertainment', 'Other'];

/**
 * The MCP server's resources as files beside the skill: uri, the file name under references/,
 * and the repository file it comes from (for rewriting relative links). The format guide is
 * the part of AGENTS.md the server serves, with the server's preface.
 */
export const REFERENCES = [
  { uri: 'cozy://guide/format', file: 'format.md', source: 'AGENTS.md' },
  { uri: 'cozy://docs/composing', file: 'composing.md', source: 'docs/composing.md' },
  { uri: 'cozy://docs/sound-library', file: 'sound-library.md', source: 'docs/sound-library.md' },
  { uri: 'cozy://docs/adaptive-check', file: 'adaptive-check.md', source: 'docs/adaptive-check.md' },
  { uri: 'cozy://schema/song', file: 'song.schema.json', source: 'schema/song.schema.json' },
  { uri: 'cozy://schema/manifest', file: 'manifest.schema.json', source: 'schema/manifest.schema.json' },
  { uri: 'cozy://examples/lantern-walk/song', file: 'lantern_walk.json', source: 'songs/lantern_walk.json' },
  { uri: 'cozy://examples/lantern-walk/generator', file: 'lantern_walk.gen.js', source: 'songs/lantern_walk.gen.js' },
  { uri: 'cozy://examples/lib', file: 'lib.js', source: 'songs/lib.js' },
  { uri: 'cozy://examples/adaptive-starter/song', file: 'adaptive-starter.json', source: 'examples/adaptive-starter/song.json' },
  { uri: 'cozy://examples/adaptive-starter/generator', file: 'adaptive-starter.gen.js', source: 'examples/adaptive-starter/song.gen.js' },
];

/** Problems found while collecting or checking; the message lists every one. */
export class PackError extends Error {
  constructor(problems) {
    super(`refused:\n${problems.map((p) => `  - ${p}`).join('\n')}`);
    this.problems = problems;
  }
}

// ---- reading the sources ------------------------------------------------------------------------

/**
 * Every file under `dir` as { path: <prefix>/<relative>, data }, sorted. Only regular files and
 * directories: a symbolic link, a special file or a name starting with "." is a problem.
 */
export function walkFiles(dir, prefix, problems = []) {
  const out = [];
  const visit = (abs, rel) => {
    for (const name of fs.readdirSync(abs).sort()) {
      const a = path.join(abs, name), r = `${rel}/${name}`;
      if (name.startsWith('.')) { problems.push(`${r}: a dotfile or hidden directory; the package holds none`); continue; }
      const st = fs.lstatSync(a);
      if (st.isSymbolicLink()) problems.push(`${r}: a symbolic link; archive entries must be regular files or directories`);
      else if (st.isDirectory()) visit(a, r);
      else if (st.isFile()) out.push({ path: r, data: fs.readFileSync(a) });
      else problems.push(`${r}: not a regular file`);
    }
  };
  visit(dir, prefix);
  return out;
}

/** Relative Markdown links in a guide, pointed at the packed reference or the repository on GitHub. */
export function rewriteLinks(text, source) {
  const bySource = new Map(REFERENCES.map((r) => [r.source, r.file]));
  return text.replace(/\]\((?!https?:|mailto:|#)([^)\s]+)\)/g, (all, target) => {
    const [file, anchor] = target.split('#');
    const repoPath = path.posix.normalize(path.posix.join(path.posix.dirname(source), file));
    const to = bySource.get(repoPath) ?? `${REPO_BLOB}${repoPath}`;
    return `](${to}${anchor === undefined ? '' : `#${anchor}`})`;
  });
}

/** The text of one reference, as the server serves it, with its links rewritten for the package. */
export function referenceText(ref) {
  const r = readResource(ref.uri);
  if (!r) throw new Error(`the server does not serve ${ref.uri}`);
  return /\.md$/.test(ref.file) ? rewriteLinks(r.text, ref.source) : r.text;
}

/** The manifest in the Agent Plugins format: identity at the root, OpenAI settings in extensions.com.openai. */
export function openaiManifest(source) {
  const m = { $schema: AGENT_PLUGINS_SCHEMA };
  for (const k of ['name', 'version', 'description', 'author', 'homepage', 'repository', 'license', 'keywords'])
    if (source[k] !== undefined) m[k] = source[k];
  const openai = { interface: source.interface, ...(source.extensions?.['com.openai'] ?? {}) };
  m.extensions = { 'com.openai': openai };
  return m;
}

/**
 * The OpenAI package: { root: the top-level directory's name, manifest, files: [{ path, data }] }
 * with paths inside that directory, sorted. `source` defaults to `<root>/.codex-plugin/plugin.json`.
 * Throws PackError on what makes a package impossible to assemble; validateOpenAI checks the rest.
 */
export function collectOpenAI({ root = ROOT, source } = {}) {
  const problems = [];
  if (!source) {
    const file = path.join(root, '.codex-plugin', 'plugin.json');
    try { source = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { throw new PackError([`.codex-plugin/plugin.json: ${e.message}`]); }
  }
  if (!source || typeof source !== 'object' || Array.isArray(source)) throw new PackError(['the manifest source is not a JSON object']);
  for (const k of ['mcpServers', 'apps', 'hooks']) if (k in source) problems.push(`${k}: a skills-only package declares no ${k}`);
  for (const k of ['apps', 'hooks', 'requires_local_executor']) if (source.extensions?.['com.openai']?.[k] !== undefined)
    problems.push(`extensions.com.openai.${k}: not in this package (${k === 'requires_local_executor' ? 'the skill works without a local executor' : 'directory submissions refuse it'})`);
  if (source.skills !== undefined && source.skills !== './skills/') problems.push(`skills: must be "./skills/", not ${JSON.stringify(source.skills)}`);
  const known = new Set(REFERENCES.map((r) => r.uri));
  for (const r of RESOURCES) if (!known.has(r.uri)) problems.push(`the server's resource ${r.uri} has no file in REFERENCES`);

  const files = [];
  const manifest = openaiManifest(source);
  files.push({ path: 'plugin.json', data: Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`) });
  const skillsDir = path.join(root, 'skills');
  const skills = fs.existsSync(skillsDir) ? walkFiles(skillsDir, 'skills', problems) : [];
  if (!skills.length) problems.push('skills/: no skill to package');
  files.push(...skills);
  const skillNames = [...new Set(skills.map((f) => f.path.split('/')[1]))];
  // The references go beside the skill that names them: the one skill, cozy-tracker.
  if (skillNames.includes('cozy-tracker')) {
    for (const ref of REFERENCES) {
      const p = `skills/cozy-tracker/references/${ref.file}`;
      if (files.some((f) => f.path === p)) { problems.push(`${p}: already in the repository; the packer copies it, do not commit a copy`); continue; }
      try { files.push({ path: p, data: Buffer.from(referenceText(ref)) }); } catch (e) { problems.push(`${p}: ${e.message}`); }
    }
  }
  const iface = source.interface && typeof source.interface === 'object' ? source.interface : {};
  for (const key of ['logo', 'composerIcon', 'logoDark', 'composerIconDark']) {
    const v = iface[key];
    if (typeof v !== 'string' || !v.startsWith('./') || v.includes('..') || v.includes('\\')) continue; // validateOpenAI reports it
    const rel = v.slice(2), abs = path.join(root, rel);
    if (files.some((f) => f.path === rel)) continue;
    let st;
    try { st = fs.lstatSync(abs); } catch { problems.push(`interface.${key}: ${v} does not exist`); continue; }
    if (!st.isFile()) { problems.push(`interface.${key}: ${v} is not a regular file`); continue; }
    files.push({ path: rel, data: fs.readFileSync(abs) });
  }
  if (problems.length) throw new PackError(problems);
  files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return { root: typeof manifest.name === 'string' ? manifest.name : 'plugin', manifest, files };
}

// ---- checking -----------------------------------------------------------------------------------

const CONTROL = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/;
const INVISIBLE = /[\u00AD\u200B-\u200F\u202A-\u202E\u2028\u2029\u2060-\u2064\u2066-\u2069\uFEFF]/;
// Pricing and promotion are not allowed in a listing's text (plugin guidelines 1.3), nor comparisons.
const PRICING = /\b(?:free|freely|freemium|trials?|discounts?|prices?|pricing|priced|subscriptions?|subscribe|paid|purchase|promo|promotions?|on sale|cheap)\b|\$\s?\d/i;
const COMPARISON = /\b(?:better|best|unlike|faster|fastest|leading|number one|official|endorsed)\b|#1\b/i;
// Provider-neutral skill text: no product names of a particular client.
const PROVIDER = /claude|anthropic/i;
const isHttpsUrl = (u) => {
  try { const x = new URL(u); return x.protocol === 'https:' && x.hostname !== '' && x.username === '' && x.password === ''; } catch { return false; }
};
const chars = (s) => [...s].length;

/** Width and height of a PNG from its IHDR chunk, or null when the bytes are not a PNG. */
export function pngSize(data) {
  const sig = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  if (data.length < 24 || sig.some((b, i) => data[i] !== b) || data.toString('latin1', 12, 16) !== 'IHDR') return null;
  return { width: data.readUInt32BE(16), height: data.readUInt32BE(20) };
}

/** A SKILL.md's front matter as { fields, body }, or a problem string. Plain `key: value` lines only. */
export function skillFrontmatter(text) {
  if (!text.startsWith('---\n')) return 'it must start with YAML front matter between --- lines';
  const end = text.indexOf('\n---\n', 3);
  if (end < 0) return 'the front matter must end with a --- line';
  const fields = {};
  for (const line of text.slice(4, end).split('\n')) {
    const kv = /^([A-Za-z_-]+):\s?(.*)$/.exec(line);
    if (!kv) return `front matter line is not "key: value": ${line}`;
    fields[kv[1]] = kv[2];
  }
  return { fields, body: text.slice(end + 5) };
}

function checkText(problems, where, value, { max, required = true, multiline = false, listing = false } = {}) {
  if (value === undefined && !required) return;
  if (typeof value !== 'string' || value.trim() === '') { problems.push(`${where}: required, a non-empty string`); return; }
  if (max && chars(value) > max) problems.push(`${where}: ${chars(value)} characters, at most ${max}`);
  if (!multiline && /[\r\n]/.test(value)) problems.push(`${where}: one line only`);
  if (CONTROL.test(value) || INVISIBLE.test(value) || (!multiline && /\t/.test(value))) problems.push(`${where}: unsupported characters (control or invisible formatting)`);
  if (listing) {
    const p = PRICING.exec(value);
    if (p) problems.push(`${where}: "${p[0]}": no pricing or promotion in listing text`);
    const c = COMPARISON.exec(value);
    if (c) problems.push(`${where}: "${c[0]}": no comparisons or unverifiable claims in listing text`);
  }
}

function checkUrl(problems, where, value, { required = false } = {}) {
  if (value === undefined && !required) return;
  if (typeof value !== 'string' || !isHttpsUrl(value)) problems.push(`${where}: an https URL with a host and no credentials`);
  else if (value.length > LIMITS.url) problems.push(`${where}: longer than ${LIMITS.url} characters`);
}

/** Every problem with the package, as strings; [] when it may be written. */
export function validateOpenAI(pkg) {
  const problems = [];
  const m = pkg.manifest ?? {};
  const byPath = new Map(pkg.files.map((f) => [f.path, f]));

  // The manifest: identity at the root.
  if (m.$schema !== AGENT_PLUGINS_SCHEMA) problems.push(`$schema: must be ${AGENT_PLUGINS_SCHEMA}`);
  if (typeof m.name !== 'string' || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(m.name) || m.name.length > LIMITS.nameLength)
    problems.push(`name: lowercase letters, digits and single hyphens, at most ${LIMITS.nameLength} characters`);
  else if (/-(?:mcp|plugin)$/.test(m.name)) problems.push('name: must not end in "mcp" or "plugin"');
  if (typeof m.version !== 'string' || !/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/.test(m.version) || m.version.length > LIMITS.versionLength)
    problems.push('version: a semantic version such as 1.0.0');
  checkText(problems, 'description', m.description, { max: LIMITS.description, multiline: true, listing: true });
  if (!m.author || typeof m.author !== 'object') problems.push('author: an object with name');
  else {
    checkText(problems, 'author.name', m.author.name, { max: LIMITS.authorName });
    if ('email' in m.author) problems.push('author.email: no email addresses in this repository');
    checkUrl(problems, 'author.url', m.author.url);
  }
  checkUrl(problems, 'homepage', m.homepage);
  if (m.keywords !== undefined && (!Array.isArray(m.keywords) || m.keywords.length > LIMITS.keywords || !m.keywords.every((k) => typeof k === 'string' && k.trim())))
    problems.push(`keywords: at most ${LIMITS.keywords} non-empty strings`);
  for (const k of ['skills', 'mcpServers', 'apps', 'hooks', 'interface']) if (k in m) problems.push(`${k}: not at the root of an Agent Plugins manifest`);

  // The listing: extensions.com.openai.interface.
  const openai = m.extensions?.['com.openai'];
  const i = openai?.interface;
  if (!i || typeof i !== 'object' || Array.isArray(i)) problems.push('extensions.com.openai.interface: required');
  else {
    const at = (k) => `interface.${k}`;
    checkText(problems, at('displayName'), i.displayName, { max: LIMITS.displayName, listing: true });
    if (typeof i.displayName === 'string' && /\b(?:mcp|mcp server|plugin)\s*$/i.test(i.displayName)) problems.push(`${at('displayName')}: must not end in "MCP", "MCP Server" or "Plugin"`);
    checkText(problems, at('shortDescription'), i.shortDescription, { max: LIMITS.shortDescription, listing: true });
    checkText(problems, at('longDescription'), i.longDescription, { max: LIMITS.longDescription, multiline: true, listing: true });
    checkText(problems, at('developerName'), i.developerName, { max: LIMITS.developerName });
    if (!CATEGORIES.includes(i.category)) problems.push(`${at('category')}: one of ${CATEGORIES.join(', ')}`);
    if (!Array.isArray(i.capabilities) || i.capabilities.length > LIMITS.capabilities) problems.push(`${at('capabilities')}: a list of at most ${LIMITS.capabilities}`);
    else i.capabilities.forEach((c, n) => checkText(problems, `${at('capabilities')}[${n}]`, c, { max: LIMITS.capability, listing: true }));
    if (i.defaultPrompt !== undefined) {
      const prompts = typeof i.defaultPrompt === 'string' ? [i.defaultPrompt] : i.defaultPrompt;
      if (!Array.isArray(prompts) || prompts.length > LIMITS.defaultPrompts) problems.push(`${at('defaultPrompt')}: at most ${LIMITS.defaultPrompts} prompts`);
      else {
        prompts.forEach((p, n) => {
          checkText(problems, `${at('defaultPrompt')}[${n}]`, p, { max: LIMITS.defaultPrompt, listing: true });
          if (typeof p === 'string' && /(^|\s)@\S/.test(p)) problems.push(`${at('defaultPrompt')}[${n}]: no @mentions`);
        });
        const norm = prompts.map((p) => String(p).normalize('NFKC').replace(/\s+/g, ' ').trim().toLowerCase());
        if (new Set(norm).size !== norm.length) problems.push(`${at('defaultPrompt')}: the prompts must differ`);
      }
    }
    for (const k of ['websiteURL', 'supportURL', 'privacyPolicyURL', 'termsOfServiceURL']) checkUrl(problems, at(k), i[k]);
    for (const k of ['brandColor', 'brandColorDark']) if (i[k] !== undefined && !/^#[0-9A-Fa-f]{6}$/.test(i[k])) problems.push(`${at(k)}: a six-digit hex colour`);
    for (const k of ['logo', 'composerIcon', 'logoDark', 'composerIconDark']) {
      const v = i[k];
      if (v === undefined) { if (k === 'logo' || k === 'composerIcon') problems.push(`${at(k)}: required, a square image`); continue; }
      if (typeof v !== 'string' || !v.startsWith('./') || v.split('/').includes('..') || v.includes('\\')) { problems.push(`${at(k)}: a ./ path inside the plugin`); continue; }
      const f = byPath.get(v.slice(2));
      if (!f) { problems.push(`${at(k)}: ${v} is not in the package`); continue; }
      if (!/\.png$/i.test(v)) { problems.push(`${at(k)}: ${v}: this packer checks PNG images only`); continue; }
      const size = pngSize(f.data);
      if (!size) { problems.push(`${at(k)}: ${v} is not a PNG file`); continue; }
      if (f.data.length > LIMITS.imageBytes) problems.push(`${at(k)}: ${v} is ${f.data.length} bytes, at most ${LIMITS.imageBytes}`);
      if (size.width !== size.height) problems.push(`${at(k)}: ${v} is ${size.width}×${size.height}; it must be square`);
      const side = Math.max(size.width, size.height), small = Math.min(size.width, size.height);
      if (small < LIMITS.imageMinSide || side > LIMITS.imageMaxSide) problems.push(`${at(k)}: ${v} is ${size.width}×${size.height}; ${LIMITS.imageMinSide} to ${LIMITS.imageMaxSide} pixels a side`);
    }
  }
  if (openai && typeof openai === 'object') {
    for (const k of ['apps', 'hooks', 'requires_local_executor']) if (k in openai) problems.push(`extensions.com.openai.${k}: not in a skills-only directory package`);
    for (const k of ['test_credentials', 'reviewer_instructions']) if (openai.review && k in openai.review) problems.push(`extensions.com.openai.review.${k}: never in the package`);
    const countries = openai.publication?.countries;
    if (countries !== undefined && (!Array.isArray(countries) || !countries.every((c) => typeof c === 'string' && /^[A-Z]{2}$/.test(c))))
      problems.push('extensions.com.openai.publication.countries: uppercase two-letter country codes ([] for no restriction)');
  }

  // The files.
  const paths = pkg.files.map((f) => f.path);
  const skillDirs = [...new Set(paths.filter((p) => p.startsWith('skills/')).map((p) => p.split('/')[1]))];
  if (!skillDirs.length) problems.push('skills/: at least one skill');
  for (const p of paths) {
    const segs = p.split('/');
    if (segs.some((s) => s.startsWith('.'))) problems.push(`${p}: no dotfiles or hidden directories`);
    if (['mcp.json', '.mcp.json', '.app.json'].includes(p) || segs[0] === 'hooks') problems.push(`${p}: a skills-only package holds no MCP, app or hook configuration`);
    if (segs[0] === 'skills' && segs.length === 2) problems.push(`${p}: a file directly under skills/ is not a skill`);
  }
  for (const name of skillDirs) {
    const base = `skills/${name}`;
    const file = byPath.get(`${base}/SKILL.md`);
    if (!file) { problems.push(`${base}/SKILL.md: missing`); continue; }
    const text = file.data.toString('utf8');
    if (!Buffer.from(text, 'utf8').equals(file.data)) { problems.push(`${base}/SKILL.md: not valid UTF-8`); continue; }
    const fm = skillFrontmatter(text);
    if (typeof fm === 'string') { problems.push(`${base}/SKILL.md: ${fm}`); continue; }
    const { fields, body } = fm;
    const allowed = ['name', 'description', 'license', 'compatibility', 'metadata', 'allowed-tools'];
    for (const k of Object.keys(fields)) if (!allowed.includes(k)) problems.push(`${base}/SKILL.md: front matter key ${k} is not one of ${allowed.join(', ')}`);
    if (fields.name !== name) problems.push(`${base}/SKILL.md: name must be the folder's, ${name}`);
    if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(fields.name ?? '')) problems.push(`${base}/SKILL.md: name: lowercase letters, digits and single hyphens`);
    if (`${m.name}:${fields.name}`.length > LIMITS.skillIdentity) problems.push(`${base}/SKILL.md: ${m.name}:${fields.name} is longer than ${LIMITS.skillIdentity} characters`);
    checkText(problems, `${base}/SKILL.md description`, fields.description, { max: LIMITS.skillDescription, listing: true });
    if (typeof fields.description === 'string' && /^["'[{>|]|: |[<>]/.test(fields.description)) problems.push(`${base}/SKILL.md: description must be a plain YAML scalar without ": " or angle brackets`);
    if (!body.trim()) problems.push(`${base}/SKILL.md: the instructions are empty`);
    // Every reference the skill names travels with it.
    for (const mm of text.matchAll(/`(references\/[^`\s]+)`/g))
      if (!byPath.has(`${base}/${mm[1]}`)) problems.push(`${base}/SKILL.md names ${mm[1]}, which the package does not hold`);
    const agent = byPath.get(`${base}/agents/openai.yaml`);
    if (agent) {
      const y = agent.data.toString('utf8');
      if (!/^interface:\s*$/m.test(y) || !/^\s+display_name:\s*\S/m.test(y) || !/^\s+short_description:\s*\S/m.test(y))
        problems.push(`${base}/agents/openai.yaml: interface with display_name and short_description`);
    }
    // Provider-neutral text in everything the skill carries.
    for (const f of pkg.files.filter((x) => x.path.startsWith(`${base}/`))) {
      const t = f.data.toString('utf8');
      const hit = PROVIDER.exec(t) || /CLAUDE_/.exec(t);
      if (hit) problems.push(`${f.path}: "${hit[0]}" at line ${t.slice(0, hit.index).split('\n').length}: skill text must be provider-neutral`);
    }
  }

  // Archive limits, as the ZIP will hold them: <root>/<path>.
  const root = pkg.root;
  if (paths.length > LIMITS.entries) problems.push(`${paths.length} entries, at most ${LIMITS.entries}`);
  let total = 0;
  const folded = new Map();
  for (const f of pkg.files) {
    const full = `${root}/${f.path}`;
    total += f.data.length;
    if (f.data.length > LIMITS.memberBytes) problems.push(`${f.path}: ${f.data.length} bytes, at most ${LIMITS.memberBytes} an entry`);
    if (full.split('/').length > LIMITS.pathSegments) problems.push(`${f.path}: more than ${LIMITS.pathSegments} path segments`);
    if (Buffer.byteLength(full) > LIMITS.pathBytes) problems.push(`${f.path}: path longer than ${LIMITS.pathBytes} bytes`);
    if (/\\/.test(full) || full.split('/').some((s) => s === '' || s === '.' || s === '..' || s !== s.trim())) problems.push(`${f.path}: not a clean relative path`);
    const key = full.normalize('NFC').toLowerCase();
    if (folded.has(key)) problems.push(`${f.path}: the same path as ${folded.get(key)} after case and Unicode folding`);
    folded.set(key, f.path);
  }
  if (total > LIMITS.uncompressedBytes) problems.push(`${total} bytes unpacked, at most ${LIMITS.uncompressedBytes}`);
  return problems;
}

// ---- the ZIP ------------------------------------------------------------------------------------

const DOS_TIME = 0, DOS_DATE = (0 << 9) | (1 << 5) | 1; // 1980-01-01 00:00, the earliest a ZIP can say
const FILE_MODE = 0o100644;

/** A ZIP of `entries` ([{ name, data }]), in the order given: deflated (or stored when that is smaller), UTF-8 names. */
export function writeZip(entries) {
  const locals = [], central = [];
  let offset = 0;
  for (const { name, data } of entries) {
    const nameBuf = Buffer.from(name, 'utf8');
    const deflated = zlib.deflateRawSync(data, { level: 9 });
    const stored = deflated.length >= data.length;
    const body = stored ? data : deflated;
    const crc = zlib.crc32(data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);            // version needed: 2.0
    local.writeUInt16LE(0x0800, 6);        // flags: UTF-8 names
    local.writeUInt16LE(stored ? 0 : 8, 8);
    local.writeUInt16LE(DOS_TIME, 10);
    local.writeUInt16LE(DOS_DATE, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(body.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);
    locals.push(local, nameBuf, body);
    const c = Buffer.alloc(46);
    c.writeUInt32LE(0x02014b50, 0);
    c.writeUInt16LE((3 << 8) | 20, 4);     // made by: Unix, 2.0 (the mode in the external attributes)
    c.writeUInt16LE(20, 6);
    c.writeUInt16LE(0x0800, 8);
    c.writeUInt16LE(stored ? 0 : 8, 10);
    c.writeUInt16LE(DOS_TIME, 12);
    c.writeUInt16LE(DOS_DATE, 14);
    c.writeUInt32LE(crc, 16);
    c.writeUInt32LE(body.length, 20);
    c.writeUInt32LE(data.length, 24);
    c.writeUInt16LE(nameBuf.length, 28);
    // extra, comment, disk number, internal attributes: 0
    c.writeUInt32LE((FILE_MODE << 16) >>> 0, 38);
    c.writeUInt32LE(offset, 42);
    central.push(c, nameBuf);
    offset += local.length + nameBuf.length + body.length;
  }
  const cd = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(cd.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, cd, end]);
}

/** The checked package as ZIP bytes: entries under one top-level directory, sorted. Throws PackError. */
export function packOpenAI(options = {}) {
  const pkg = collectOpenAI(options);
  const problems = validateOpenAI(pkg);
  if (problems.length) throw new PackError(problems);
  const zip = writeZip(pkg.files.map((f) => ({ name: `${pkg.root}/${f.path}`, data: f.data })));
  if (zip.length > LIMITS.archiveBytes) throw new PackError([`the ZIP is ${zip.length} bytes, at most ${LIMITS.archiveBytes}`]);
  return { pkg, zip };
}

// ---- the command --------------------------------------------------------------------------------

export function main(argv = process.argv.slice(2)) {
  const { values: v, positionals } = parseCli(USAGE, { out: { type: 'string' }, check: { type: 'boolean' } }, argv, 2);
  if (positionals.length !== 1 || positionals[0] !== 'openai') usageError(USAGE, positionals.length ? `unknown target: ${positionals.join(' ')}` : 'name a target', 2);
  if (v.check && v.out !== undefined) usageError(USAGE, '--check writes nothing: give --out or --check, not both', 2);
  if (v.out !== undefined && !/\.zip$/i.test(v.out)) usageError(USAGE, `--out must name a .zip file: ${v.out}`, 2);
  let result;
  try { result = packOpenAI(); } catch (e) {
    if (e instanceof PackError) { console.error(`pack-plugin openai: ${e.message}`); process.exit(1); }
    throw e;
  }
  const { pkg, zip } = result;
  const listing = pkg.files.map((f) => `  ${pkg.root}/${f.path} (${f.data.length} bytes)`).join('\n');
  if (v.check) {
    console.log(`pack-plugin openai: ok, ${pkg.files.length} files, ${zip.length} bytes as a ZIP (nothing written)\n${listing}`);
    return;
  }
  const out = path.resolve(v.out ?? path.join('build', 'plugin', `${pkg.manifest.name}-${pkg.manifest.version}-openai.zip`));
  fs.mkdirSync(path.dirname(out), { recursive: true });
  const tmp = `${out}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, zip);
  fs.renameSync(tmp, out);
  console.log(`${path.relative(process.cwd(), out) || out}: ${zip.length} bytes, ${pkg.files.length} files\n${listing}`);
}

if (isMain(import.meta.url)) main();
