// The MCP server (tools/mcp-server.js, tools/mcp-core.js): started as a child process in a
// temporary workspace and spoken to over stdio, newline-delimited JSON-RPC, as a client would;
// and the core handler called directly, without a process.
//
// Covers the lifecycle (legacy initialize and version negotiation, the 2026-07-28 per-request
// metadata and server/discover, requests before initialization, unknown methods, malformed JSON,
// batches), every tool on a small song composed here, the workspace rules, the bounds (inline
// size, a call stopped by the wall clock, cancellation), resources and prompts, and that stdout
// carries nothing but protocol messages.
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkSubset, validate } from './json-schema-lite.js';
import { createSession, handleMessage, handleText, MODERN_VERSION, LEGACY_VERSIONS } from '../tools/mcp-core.js';
import { AUDIO_NOTE, TOOLS } from '../tools/mcp-tools.js';
import { LIMITS } from '../tools/mcp-workspace.js';

const ROOT = fileURLToPath(new URL('../', import.meta.url));
const SERVER = path.join(ROOT, 'tools/mcp-server.js');

const TOOL_NAMES = ['validate_song', 'read_song', 'lint_song', 'save_song', 'build_song', 'render_song', 'render_wav', 'analyze_module', 'check_adaptive',
  'diff_songs', 'compare_loudness', 'list_presets', 'describe_preset', 'listening_status', 'import_module'];

const META = { 'io.modelcontextprotocol/protocolVersion': MODERN_VERSION, 'io.modelcontextprotocol/clientCapabilities': {} };

// ---- songs composed for the test --------------------------------------------------------------

const ev = (note, instrument, vol) => ({ note, instrument, ...(vol ? { vol } : {}) });
const SAMPLES = [
  { name: 'lead', synth: { wave: 'square', pulse: 0.25, volume: 32 } },
  { name: 'bass', synth: { wave: 'triangle', volume: 40 } },
  { name: 'kick', synth: { preset: 'kick.punch' } },
];
const pattern = (root) => ({ rows: 16, channels: [
  { 0: ev(root, 0, 'v40'), 4: ev('E-5', 0, 'v36'), 8: ev('G-5', 0, 'v36'), 14: { note: '^^' } },
  { 0: ev('C-3', 1, 'v48'), 8: ev('G-3', 1, 'v44'), 15: { note: '^^' } },
  { 0: ev('C-5', 2), 8: ev('C-5', 2) },
] });
const SONG = { title: 'mcp check', bpm: 120, ticks: 6, samples: SAMPLES, patterns: [pattern('C-5'), pattern('D-5')], order: [0, 1] };
const SONG2 = { ...structuredClone(SONG), bpm: 126 };
const ADAPTIVE = {
  ...structuredClone(SONG), title: 'mcp adaptive', patterns: [pattern('C-5'), pattern('D-5'), pattern('E-5')], order: [0, 1, 2],
  adaptive: { layers: [{ name: 'core', channels: [1, 2], above: 0 }, { name: 'lead', channels: [0], above: 0.5 }],
    sections: { explore: [0, 1], combat: [2, 2] }, loop: 'explore' },
};
// About ten minutes of rows at the slowest speed: a render that takes a while.
const LONG = { ...structuredClone(SONG), title: 'mcp long', bpm: 32, ticks: 31, order: [0, 1, 0, 1, 0, 1, 0, 1, 0, 1, 0, 1, 0, 1, 0, 1] };

// ---- a client over stdio ----------------------------------------------------------------------

function startServer(root, args = []) {
  const child = spawn(process.execPath, [SERVER, '--root', root, ...args], { stdio: ['pipe', 'pipe', 'pipe'] });
  const lines = [], messages = [], waiters = [];
  let buf = '', stderr = '', nextId = 1;
  child.stderr.on('data', (d) => { stderr += d; });
  child.stdout.on('data', (d) => {
    buf += d;
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i);
      buf = buf.slice(i + 1);
      lines.push(line);
      let m = null;
      try { m = JSON.parse(line); } catch { /* checked at the end */ }
      messages.push(m);
      for (const w of [...waiters]) if (w.match(m)) { waiters.splice(waiters.indexOf(w), 1); w.resolve(m); }
    }
  });
  const waitFor = (match, ms = 30_000) => new Promise((resolve, reject) => {
    const found = messages.find((m) => match(m));
    if (found) { resolve(found); return; }
    const w = { match, resolve: (m) => { clearTimeout(t); resolve(m); } };
    const t = setTimeout(() => { waiters.splice(waiters.indexOf(w), 1); reject(new Error(`no matching message within ${ms} ms; stderr:\n${stderr}`)); }, ms);
    waiters.push(w);
  });
  const sendText = (text) => child.stdin.write(`${text}\n`);
  const send = (obj) => sendText(JSON.stringify(obj));
  const request = (method, params, id = nextId++) => {
    send({ jsonrpc: '2.0', id, method, ...(params === undefined ? {} : { params }) });
    return waitFor((m) => m && m.id === id && (m.result !== undefined || m.error !== undefined));
  };
  const call = async (name, args, extra = {}) => {
    const r = await request('tools/call', { name, arguments: args, ...extra });
    assert.ok(r.result, `${name}: ${JSON.stringify(r.error)}`);
    return r.result;
  };
  const close = () => new Promise((resolve) => { child.on('close', resolve); child.stdin.end(); });
  return { child, lines, messages, waitFor, send, sendText, request, call, close, stderr: () => stderr };
}

const ok = (result) => { assert.ok(!result.isError, result.content?.[0]?.text); return result.structuredContent; };
const toolError = (result, pattern) => { assert.equal(result.isError, true, JSON.stringify(result).slice(0, 400)); if (pattern) assert.match(result.content[0].text, pattern); };

/** Every line on stdout is one JSON-RPC 2.0 message. */
function onlyProtocol(server) {
  assert.ok(server.lines.length > 0);
  for (const line of server.lines) {
    const m = JSON.parse(line);
    assert.equal(m.jsonrpc, '2.0', line.slice(0, 200));
    assert.ok(m.method !== undefined || m.result !== undefined || m.error !== undefined, line.slice(0, 200));
  }
}

let tmp, ws, outside;

before(() => {
  tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cozy-mcp-')));
  ws = path.join(tmp, 'ws');
  outside = path.join(tmp, 'outside');
  fs.mkdirSync(path.join(ws, 'songs'), { recursive: true });
  fs.mkdirSync(outside);
  fs.writeFileSync(path.join(outside, 'secret.json'), JSON.stringify(SONG));
  fs.writeFileSync(path.join(ws, 'songs/a.json'), JSON.stringify(SONG, null, 1));
  fs.writeFileSync(path.join(ws, 'songs/b.json'), JSON.stringify(SONG2, null, 1));
  fs.writeFileSync(path.join(ws, 'songs/adaptive.json'), JSON.stringify(ADAPTIVE, null, 1));
  fs.writeFileSync(path.join(ws, 'songs/long.json'), JSON.stringify(LONG));
  fs.symlinkSync(outside, path.join(ws, 'link'));
  fs.symlinkSync(path.join(tmp, 'nowhere'), path.join(ws, 'dangling'));
});
after(() => { if (tmp) fs.rmSync(tmp, { recursive: true, force: true }); });

describe('the stdio server', { timeout: 60_000 }, () => {
  let s;
  before(() => { s = startServer(ws); });
  after(async () => { await s.close(); });

  test('a request before initialize is refused, ping is answered', async () => {
    const r = await s.request('tools/list');
    assert.equal(r.error.code, -32602);
    assert.match(r.error.message, /not initialized/);
    assert.deepEqual((await s.request('ping')).result, {});
  });

  test('malformed JSON, a batch, a bad id, an unknown method', async () => {
    s.sendText('{"jsonrpc": "2.0", "id": 99, "method": ');
    const parse = await s.waitFor((m) => m?.error?.code === -32700);
    assert.equal(parse.id, null);
    s.send([{ jsonrpc: '2.0', id: 100, method: 'ping' }]);
    const batch = await s.waitFor((m) => m?.error?.code === -32600 && /batch/.test(m.error.message));
    assert.equal(batch.id, null);
    s.send({ jsonrpc: '2.0', id: null, method: 'ping' });
    await s.waitFor((m) => m?.error?.code === -32600 && /id must be/.test(m.error.message));
    const unknown = await s.request('tools/frobnicate', {});
    assert.equal(unknown.error.code, -32601);
  });

  test('initialize negotiates a legacy revision; a second initialize is refused', async () => {
    const r = await s.request('initialize', { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'test', version: '0' } });
    assert.equal(r.result.protocolVersion, '2025-11-25');
    assert.deepEqual(Object.keys(r.result.capabilities).sort(), ['prompts', 'resources', 'tools']);
    assert.equal(r.result.serverInfo.name, 'cozy-tracker');
    assert.ok(r.result.serverInfo.version);
    assert.match(r.result.instructions, /workspace/);
    s.send({ jsonrpc: '2.0', method: 'notifications/initialized' });
    const again = await s.request('initialize', { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'test', version: '0' } });
    assert.equal(again.error.code, -32600);
  });

  test('tools/list: the tool names, valid input and output schemas, annotations', async () => {
    const { result } = await s.request('tools/list', {});
    assert.equal(result.resultType, undefined, 'a legacy result has no resultType');
    assert.deepEqual(result.tools.map((t) => t.name), TOOL_NAMES);
    for (const t of result.tools) {
      assert.match(t.name, /^[a-z_]{1,64}$/);
      assert.ok(t.description.length > 150, `${t.name} has a real description`);
      assert.equal(t.inputSchema.type, 'object');
      checkSubset(t.inputSchema);
      checkSubset(t.outputSchema);
      assert.ok(t.title && t.outputSchema, t.name);
      for (const hint of ['readOnlyHint', 'destructiveHint', 'openWorldHint']) assert.equal(typeof t.annotations[hint], 'boolean', `${t.name} ${hint}`);
      assert.equal(t.annotations.openWorldHint, false);
      assert.equal(t.annotations.destructiveHint, !t.annotations.readOnlyHint, `${t.name}: every tool that writes can replace a file`);
    }
    const writers = result.tools.filter((t) => !t.annotations.readOnlyHint).map((t) => t.name);
    assert.deepEqual(writers, ['save_song', 'build_song', 'render_wav', 'import_module']);
  });

  /** Call a tool and check its structured result against the advertised output schema. */
  let schemas;
  const call = async (name, args, extra) => {
    schemas ??= Object.fromEntries((await s.request('tools/list')).result.tools.map((t) => [t.name, t.outputSchema]));
    const r = await s.call(name, args, extra);
    if (!r.isError) {
      assert.deepEqual(validate(schemas[name], r.structuredContent), [], `${name} result fits its outputSchema`);
      assert.deepEqual(JSON.parse(r.content.at(-1).text), r.structuredContent, 'the structured result is also serialized as text');
    }
    return r;
  };

  test('validate_song, read_song and save_song', async () => {
    const v = ok(await call('validate_song', { path: 'songs/a.json' }));
    assert.equal(v.valid, true);
    const inline = ok(await call('validate_song', { song: { title: 'x' } }));
    assert.equal(inline.valid, false);
    assert.ok(inline.errors.length > 0);
    toolError(await call('validate_song', { path: 'songs/a.json', song: SONG }), /either path or song/);
    assert.deepEqual(ok(await call('read_song', { path: 'songs/a.json' })).song, SONG);

    const saved = ok(await call('save_song', { path: 'songs/new.json', song: SONG }));
    assert.deepEqual(saved.files, [{ path: 'songs/new.json', bytes: fs.statSync(path.join(ws, 'songs/new.json')).size }]);
    toolError(await call('save_song', { path: 'songs/new.json', song: SONG }), /overwrite/);
    assert.equal(ok(await call('save_song', { path: 'songs/new.json', song: JSON.stringify(SONG2), overwrite: true })).replaced, true);
    toolError(await call('save_song', { path: 'songs/bad.json', song: { title: 'x' } }), /invalid/);
    assert.ok(!fs.existsSync(path.join(ws, 'songs/bad.json')));
    fs.writeFileSync(path.join(ws, 'songs/gen.gen.js'), '// a generator\n');
    toolError(await call('save_song', { path: 'songs/gen.json', song: SONG }), /generator/);
    toolError(await call('save_song', { path: 'songs/a.txt', song: SONG }), /\.json/);
    toolError(await call('save_song', { path: 'songs/x.json', song: SONG, color: 'red' }), /unknown argument color/);
  });

  test('lint_song', async () => {
    const l = ok(await call('lint_song', { path: 'songs/a.json', max_voices: 4 }));
    assert.equal(l.errors.length, 0);
    assert.ok(Array.isArray(l.limitations));
    assert.ok(l.metrics.seconds > 0);
  });

  test('build_song in every format, with the files written and the report', async () => {
    const it = ok(await call('build_song', { path: 'songs/a.json' }));
    assert.deepEqual(it.files.map((f) => f.path), ['build/a.it']);
    const ad = ok(await call('build_song', { path: 'songs/adaptive.json', format: 'it' }));
    assert.deepEqual(ad.files.map((f) => f.path), ['build/adaptive.it', 'build/adaptive.cozy.json']);
    const mod = ok(await call('build_song', { path: 'songs/a.json', format: 'mod', output: 'build/mods/a.mod' }));
    assert.deepEqual(mod.files.map((f) => f.path), ['build/mods/a.mod']);
    assert.equal(mod.check.passed, true, 'mod-check ran and passed');
    assert.deepEqual(mod.check.failures, []);
    assert.match(mod.check.report, /ok/);
    const midi = ok(await call('build_song', { path: 'songs/a.json', format: 'midi' }));
    assert.deepEqual(midi.files.map((f) => f.path), ['build/a.mid']);
    fs.copyFileSync(path.join(ROOT, 'tests/fixtures/sid_hedgerow_reel.json'), path.join(ws, 'songs/sid.json'));
    const sid = ok(await call('build_song', { path: 'songs/sid.json', format: 'sid' }));
    assert.deepEqual(sid.files.map((f) => f.path), ['build/sid.sid']);
    toolError(await call('build_song', { path: 'songs/a.json', format: 'it', output: 'build/a.mod' }), /\.it/);
    toolError(await call('build_song', { path: 'songs/a.json', format: 'wav' }), /expected one of/);
  });

  test('render_song measures a song and a module and says nobody listened; render_wav writes the WAV', async () => {
    const r = await call('render_song', { path: 'songs/a.json' });
    const m = ok(r);
    assert.ok(m.seconds > 2 && m.seconds < 10, `${m.seconds}`);
    assert.ok(m.peak > 0 && m.peak < 1);
    assert.equal(m.clippedSamples, 0);
    assert.equal(typeof m.loudness.integratedLufs, 'number');
    assert.equal(m.files, undefined);
    assert.equal(m.stoppedAtAudioLimit, false);
    assert.ok(r.content[0].text.endsWith(AUDIO_NOTE));
    assert.equal(m.note, AUDIO_NOTE, 'the sentence is in the structured result too: some clients show only that');
    toolError(await call('render_song', { path: 'build/a.it', wav: true }), /unknown argument wav/);
    const w = ok(await call('render_wav', { path: 'build/a.it', solo: [0] }));
    assert.equal(w.wav, 'build/a.wav');
    assert.deepEqual(w.files.map((f) => f.path), ['build/a.wav']);
    assert.equal(w.note, AUDIO_NOTE);
    assert.ok(fs.statSync(path.join(ws, 'build/a.wav')).size > 44);
    toolError(await call('render_song', { path: 'build/a.it', solo: [0], mute: [1] }), /not both/);
  });

  test('analyze_module: the structure, and one pattern grid', async () => {
    const a = ok(await call('analyze_module', { path: 'build/a.it' }));
    assert.equal(a.analysis.channels, 3);
    const g = ok(await call('analyze_module', { path: 'build/a.it', pattern: 1 }));
    assert.match(g.grid, /D-5/);
  });

  test('check_adaptive on a song and on a module with its manifest, with the Godot profile', async () => {
    const r = await call('check_adaptive', { path: 'songs/adaptive.json' });
    const c = ok(r);
    assert.ok(c.summary.checked > 0);
    assert.equal(c.listened, false);
    assert.equal(c.note, AUDIO_NOTE);
    assert.ok(r.content[0].text.endsWith(AUDIO_NOTE));
    const g = ok(await call('check_adaptive', { path: 'build/adaptive.it', runtime: 'godot', fps: 30 }));
    assert.ok(g.result.runtime, 'the Godot profile is in the result');
    toolError(await call('check_adaptive', { path: 'songs/a.json' }), /adaptive/);
  });

  test('diff_songs', async () => {
    const d = ok(await call('diff_songs', { old: 'songs/a.json', new: 'songs/b.json' }));
    assert.equal(d.identical, false);
    assert.match(d.summary, /\S/);
    assert.equal(ok(await call('diff_songs', { old: 'songs/a.json', new: 'songs/a.json' })).identical, true);
  });

  test('compare_loudness', async () => {
    const r = await call('compare_loudness', { paths: ['build/a.it', 'build/a.wav'], tolerance: 30 });
    const c = ok(r);
    assert.equal(c.cues.length, 2);
    assert.equal(c.note, AUDIO_NOTE);
    assert.ok(r.content[0].text.endsWith(AUDIO_NOTE));
  });

  test('list_presets and describe_preset', async () => {
    const all = ok(await call('list_presets', {}));
    assert.ok(all.count > 50);
    const bass = ok(await call('list_presets', { family: 'bass' }));
    assert.deepEqual(bass.families.map((f) => f.family), ['bass']);
    const d = ok(await call('describe_preset', { name: 'snare.tight' }));
    assert.equal(d.family, 'percussion');
    assert.deepEqual(d.sample.synth, { preset: 'snare.tight' });
    toolError(await call('describe_preset', { name: 'snare.nope' }), /snare\.tight/);
  });

  test('listening_status reports, and cannot record', async () => {
    const r = await call('listening_status', { paths: ['songs/a.json'] });
    const st = ok(r);
    assert.equal(st.songs[0].state, 'unheard');
    assert.ok(!fs.existsSync(path.join(ws, 'listening.jsonl')), 'nothing written to the ledger');
    const { result } = await s.request('tools/list');
    const desc = result.tools.find((t) => t.name === 'listening_status').description;
    assert.match(desc, /Only a person who listened records a verdict/);
    assert.ok(!result.tools.some((t) => /record|review/.test(t.name)));
  });

  test('import_module writes the song and its samples, and will not replace a song unasked', async () => {
    const i = ok(await call('import_module', { path: 'build/a.it', output: 'songs/imported.json', samples_dir: 'wavs' }));
    assert.ok(i.files.some((f) => f.path === 'songs/imported.json'));
    assert.ok(i.files.some((f) => f.path.startsWith('wavs/')));
    toolError(await call('import_module', { path: 'build/a.it', output: 'songs/imported.json' }), /overwrite/);
    assert.equal(ok(await call('validate_song', { path: 'songs/imported.json' })).valid, true);
  });

  test('the workspace rules: absolute paths, .., symlinks out, an output over an input', async () => {
    toolError(await call('validate_song', { path: path.join(ws, 'songs/a.json') }), /absolute/);
    toolError(await call('validate_song', { path: '../outside/secret.json' }), /leaves the workspace/);
    toolError(await call('validate_song', { path: 'songs/../../outside/secret.json' }), /leaves the workspace/);
    toolError(await call('validate_song', { path: 'link/secret.json' }), /symlink/);
    toolError(await call('save_song', { path: 'link/new.json', song: SONG }), /symlink/);
    toolError(await call('save_song', { path: 'dangling/new.json', song: SONG }), /symlink/);
    assert.ok(!fs.existsSync(path.join(outside, 'new.json')));
    toolError(await call('render_wav', { path: 'build/a.it', output: 'build/a.it' }), /\.wav/);
    fs.copyFileSync(path.join(ws, 'build/a.wav'), path.join(ws, 'build/in.wav'));
    toolError(await call('build_song', { path: 'songs/a.json', format: 'midi', output: 'songs/a.json' }), /\.mid/);
    const withFile = { ...structuredClone(SONG), samples: [...SAMPLES, { name: 'w', file: 'build/in.wav' }] };
    fs.writeFileSync(path.join(ws, 'songs/withfile.json'), JSON.stringify(withFile));
    toolError(await call('render_wav', { path: 'songs/withfile.json', output: 'build/in.wav' }), /refusing to overwrite the input/);
    const escaping = { ...structuredClone(SONG), samples: [...SAMPLES, { name: 'w', file: '../outside/x.wav' }] };
    fs.writeFileSync(path.join(ws, 'songs/escape.json'), JSON.stringify(escaping));
    toolError(await call('build_song', { path: 'songs/escape.json' }), /samples\[3\]\.file.*leaves the workspace/);
    toolError(await call('lint_song', { path: 'nope.json' }), /does not exist/);
  });

  test('an oversized inline song is refused', async () => {
    const big = { ...structuredClone(SONG), message: 'x'.repeat(2_100_000) };
    toolError(await call('validate_song', { song: big }), /over the inline limit/);
    toolError(await call('save_song', { path: 'songs/big.json', song: big }), /over the inline limit/);
    assert.ok(!fs.existsSync(path.join(ws, 'songs/big.json')));
  });

  test('progress notifications for a call that asks for them', async () => {
    await call('build_song', { path: 'songs/a.json' }, { _meta: { progressToken: 'p1' } });
    const p = s.messages.filter((m) => m?.method === 'notifications/progress' && m.params.progressToken === 'p1');
    assert.ok(p.length >= 1);
    assert.ok(p.every((m, i) => i === 0 || m.params.progress > p[i - 1].params.progress));
  });

  test('a cancelled call gets no response, and the server keeps answering', async () => {
    s.send({ jsonrpc: '2.0', id: 'slow', method: 'tools/call', params: { name: 'render_song', arguments: { path: 'songs/long.json' } } });
    await new Promise((r) => setTimeout(r, 150));
    s.send({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 'slow', reason: 'test' } });
    assert.deepEqual((await s.request('ping')).result, {});
    await new Promise((r) => setTimeout(r, 1500));
    assert.ok(!s.messages.some((m) => m?.id === 'slow'), 'no response to the cancelled request');
  });

  test('resources: listed with URIs, titles and types, and read', async () => {
    const { result } = await s.request('resources/list', {});
    const uris = result.resources.map((r) => r.uri);
    for (const u of ['cozy://guide/format', 'cozy://docs/composing', 'cozy://docs/sound-library', 'cozy://docs/adaptive-check', 'cozy://schema/song',
      'cozy://schema/manifest', 'cozy://examples/lantern-walk/song', 'cozy://examples/lantern-walk/generator', 'cozy://examples/adaptive-starter/song',
      'cozy://examples/adaptive-starter/generator']) assert.ok(uris.includes(u), u);
    for (const r of result.resources) { assert.ok(r.name && r.title && r.description && r.mimeType, r.uri); }
    const guide = (await s.request('resources/read', { uri: 'cozy://guide/format' })).result.contents[0];
    assert.equal(guide.mimeType, 'text/markdown');
    assert.match(guide.text, /## Song format/);
    assert.doesNotMatch(guide.text, /## Verifying a change/);
    const schema = (await s.request('resources/read', { uri: 'cozy://schema/song' })).result.contents[0];
    checkSubset(JSON.parse(schema.text));
    const missing = await s.request('resources/read', { uri: 'cozy://nope' });
    assert.equal(missing.error.code, -32002, 'legacy sessions get the legacy resource-not-found code');
    assert.deepEqual((await s.request('resources/templates/list', {})).result.resourceTemplates, []);
  });

  test('prompts: listed and filled in', async () => {
    const { result } = await s.request('prompts/list', {});
    assert.deepEqual(result.prompts.map((p) => p.name), ['compose_song', 'revise_song']);
    const c = (await s.request('prompts/get', { name: 'compose_song', arguments: { brief: 'a calm night market', adaptive: 'yes', format: 'mod' } })).result;
    assert.equal(c.messages.at(0).content.type, 'resource');
    assert.equal(c.messages.at(0).content.resource.uri, 'cozy://guide/format');
    const text = c.messages.at(-1).content.text;
    for (const word of ['validate_song', 'lint_song', 'build_song', 'render_song', 'check_adaptive', 'listening_status', 'a calm night market', '4 channels'])
      assert.ok(text.includes(word), word);
    const rv = (await s.request('prompts/get', { name: 'revise_song', arguments: { path: 'songs/a.json', change: 'raise the bass an octave' } })).result;
    assert.match(rv.messages.at(-1).content.text, /diff_songs/);
    // render_song refuses a SID song (the worker says so); the prompt must not send one there.
    assert.match(rv.messages.at(-1).content.text, /render_song does not render SID songs/);
    assert.equal((await s.request('prompts/get', { name: 'revise_song', arguments: { path: 'songs/a.json' } })).error.code, -32602);
    assert.equal((await s.request('prompts/get', { name: 'nope' })).error.code, -32602);
    assert.equal((await s.request('prompts/get', { name: 'compose_song', arguments: { brief: 'x', format: 'wav' } })).error.code, -32602);
  });

  test('2026-07-28 requests in the same process: server/discover, resultType, ttlMs, -32022', async () => {
    const d = (await s.request('server/discover', { _meta: META })).result;
    assert.deepEqual(d.supportedVersions, [MODERN_VERSION]);
    assert.equal(d.resultType, 'complete');
    assert.ok(d.ttlMs > 0 && d.cacheScope === 'public');
    assert.equal(d._meta['io.modelcontextprotocol/serverInfo'].name, 'cozy-tracker');
    const call = (await s.request('tools/call', { _meta: META, name: 'describe_preset', arguments: { name: 'kick.punch' } })).result;
    assert.equal(call.resultType, 'complete');
    assert.equal(call.ttlMs, undefined, 'a tool result is not cacheable');
    const missing = await s.request('resources/read', { _meta: META, uri: 'cozy://nope' });
    assert.equal(missing.error.code, -32602);
    const old = await s.request('tools/list', { _meta: { ...META, 'io.modelcontextprotocol/protocolVersion': '2099-01-01' } });
    assert.equal(old.error.code, -32022);
    assert.deepEqual(old.error.data, { supported: [MODERN_VERSION], requested: '2099-01-01' });
    assert.equal((await s.request('ping', { _meta: META })).error.code, -32601, 'ping was removed in 2026-07-28');
  });

  test('unknown tool and bad params are protocol errors; a failing tool is a tool error', async () => {
    assert.equal((await s.request('tools/call', { name: 'nope', arguments: {} })).error.code, -32602);
    assert.equal((await s.request('tools/call', { name: 'lint_song', arguments: [] })).error.code, -32602);
    assert.equal((await s.request('tools/call', 'x')).error.code, -32602);
    const r = await s.call('lint_song', {});
    toolError(r, /missing path/);
  });

  test('stdout carried nothing but protocol messages', () => {
    onlyProtocol(s);
  });
});

describe('the bounds', { timeout: 30_000 }, () => {
  test('a call that runs too long is stopped, and the server keeps answering', async () => {
    const s = startServer(ws, ['--timeout', '0.4']);
    try {
      await s.request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '0' } });
      const started = Date.now();
      const r = await s.call('render_song', { path: 'songs/long.json' });
      toolError(r, /limit for one call/);
      assert.ok(Date.now() - started < 5000);
      assert.deepEqual((await s.request('ping')).result, {});
      assert.equal((await s.request('tools/list')).result.tools.length, TOOL_NAMES.length);
      onlyProtocol(s);
    } finally { await s.close(); }
  });

  test('version negotiation: an older or a newer revision is answered with one the server implements', async () => {
    for (const [asked, answered] of [['2024-11-05', LEGACY_VERSIONS[0]], ['2025-06-18', '2025-06-18'], ['2027-01-01', LEGACY_VERSIONS[0]]]) {
      const s = startServer(ws);
      try {
        const r = await s.request('initialize', { protocolVersion: asked, capabilities: {}, clientInfo: { name: 'test', version: '0' } });
        assert.equal(r.result.protocolVersion, answered, asked);
      } finally { await s.close(); }
    }
  });

  test('closing stdin ends the server', async () => {
    const s = startServer(ws);
    const code = await s.close();
    assert.equal(code, 0);
  });

  test('a bad --root is a usage error', async () => {
    const child = spawn(process.execPath, [SERVER, '--root', path.join(tmp, 'missing')], { stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    child.stdout.on('data', (d) => { out += d; });
    const code = await new Promise((r) => child.on('close', r));
    assert.notEqual(code, 0);
    assert.equal(out, '');
  });
});

describe('the review findings: nothing leaves the workspace, read-only tools write nothing, limits hold', { timeout: 60_000 }, () => {
  let w, out, s;
  const tree = (dir) => {
    const list = [];
    const walk = (d) => { for (const e of fs.readdirSync(d, { withFileTypes: true })) { const p = path.join(d, e.name); list.push(`${path.relative(dir, p)} ${e.isSymbolicLink() ? 'link' : e.isDirectory() ? 'dir' : fs.statSync(p).mtimeMs}`); if (e.isDirectory()) walk(p); } };
    walk(dir);
    return list.sort();
  };
  before(async () => {
    w = path.join(tmp, 'ws2');
    out = path.join(tmp, 'outside2');
    fs.mkdirSync(path.join(w, 'songs'), { recursive: true });
    fs.mkdirSync(out);
    fs.writeFileSync(path.join(w, 'songs/a.json'), JSON.stringify(SONG));
    fs.writeFileSync(path.join(w, 'songs/long.json'), JSON.stringify(LONG));
    s = startServer(w, ['--max-render-seconds', '60']);
    await s.request('initialize', { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'test', version: '0' } });
    ok(await s.call('build_song', { path: 'songs/a.json' }));
    ok(await s.call('render_wav', { path: 'songs/a.json', output: 'build/a.wav' }));
  });
  after(async () => { await s.close(); });

  test('1: import_module does not write through a symlinked WAV in the samples directory', async () => {
    fs.writeFileSync(path.join(out, 'victim.wav'), 'keep');
    fs.mkdirSync(path.join(w, 'wavs'));
    fs.symlinkSync(path.join(out, 'victim.wav'), path.join(w, 'wavs/01.wav'));
    toolError(await s.call('import_module', { path: 'build/a.it', output: 'songs/imp.json', samples_dir: 'wavs' }), /symlink/);
    assert.equal(fs.readFileSync(path.join(out, 'victim.wav'), 'utf8'), 'keep');
    assert.ok(!fs.existsSync(path.join(w, 'songs/imp.json')), 'nothing was written');
  });

  test('2: a module name that is a symlink to a song is judged by its real path, samples included', async () => {
    const withFile = { ...structuredClone(SONG), samples: [...SAMPLES, { name: 'w', file: 'build/a.wav' }] };
    fs.writeFileSync(path.join(w, 'songs/withfile.json'), JSON.stringify(withFile));
    fs.symlinkSync(path.join(w, 'songs/withfile.json'), path.join(w, 'trick.it'));
    const before = fs.readFileSync(path.join(w, 'build/a.wav'));
    toolError(await s.call('render_wav', { path: 'trick.it', output: 'build/a.wav' }), /refusing to overwrite the input/);
    assert.deepEqual(fs.readFileSync(path.join(w, 'build/a.wav')), before);
    fs.writeFileSync(path.join(out, 'x.wav'), 'x');
    fs.writeFileSync(path.join(w, 'songs/escape.json'), JSON.stringify({ ...structuredClone(SONG), samples: [...SAMPLES, { name: 'w', file: '../outside2/x.wav' }] }));
    fs.symlinkSync(path.join(w, 'songs/escape.json'), path.join(w, 'trick2.it'));
    toolError(await s.call('render_song', { path: 'trick2.it' }), /leaves the workspace/);
    toolError(await s.call('render_wav', { path: 'trick2.it' }), /leaves the workspace/);
  });

  test('3: import_module does not read a sidecar manifest that is a symlink out of the workspace', async () => {
    fs.writeFileSync(path.join(out, 'manifest.json'), JSON.stringify({ layers: [], sections: { SECRET_SECTION: [0, 1] }, loop: 'SECRET_SECTION' }));
    fs.mkdirSync(path.join(w, 'mods'));
    fs.copyFileSync(path.join(w, 'build/a.it'), path.join(w, 'mods/side.it'));
    fs.symlinkSync(path.join(out, 'manifest.json'), path.join(w, 'mods/side.cozy.json'));
    const r = await s.call('import_module', { path: 'mods/side.it', output: 'songs/side.json' });
    toolError(r, /symlink/);
    assert.doesNotMatch(JSON.stringify(r), /SECRET_SECTION/);
    assert.ok(!fs.existsSync(path.join(w, 'songs/side.json')));
  });

  test('4: listening_status does not read a ledger that is a symlink out of the workspace', async () => {
    fs.writeFileSync(path.join(out, 'ledger.jsonl'), `${JSON.stringify({ song: 'songs/a.json', build: 'a'.repeat(64), what: 'whole', verdict: 'issue', note: 'SECRET_NOTE', by: 'SECRET_NAME', at: '2026-01-01T00:00:00Z', commit: null })}\n`);
    fs.symlinkSync(path.join(out, 'ledger.jsonl'), path.join(w, 'listening.jsonl'));
    try {
      const r = await s.call('listening_status', { paths: ['songs/a.json'] });
      toolError(r, /symlink/);
      assert.doesNotMatch(JSON.stringify(r), /SECRET/);
    } finally { fs.unlinkSync(path.join(w, 'listening.jsonl')); }
    // A song directory symlinked out is skipped and reported, not read.
    fs.mkdirSync(path.join(out, 'songs'));
    fs.writeFileSync(path.join(out, 'songs/hidden.json'), JSON.stringify(SONG));
    fs.symlinkSync(path.join(out, 'songs'), path.join(w, 'songs/elsewhere'));
    const st = ok(await s.call('listening_status', { paths: ['songs'] }));
    assert.ok(!st.songs.some((x) => /hidden/.test(x.song)));
    assert.ok(st.refused.some((x) => /elsewhere/.test(x)));
  });

  test('5: names that start with - or -- are paths, never options; read-only tools write nothing', async () => {
    for (const name of ['-x.it', '--dir=songs.it', '--json.it']) fs.copyFileSync(path.join(w, 'build/a.it'), path.join(w, name));
    fs.copyFileSync(path.join(w, 'songs/a.json'), path.join(w, '--strict.json'));
    fs.copyFileSync(path.join(w, 'songs/a.json'), path.join(w, '-b.json'));
    const beforeTree = tree(w);
    for (const name of ['-x.it', '--dir=songs.it', '--json.it']) {
      assert.equal(ok(await s.call('analyze_module', { path: name })).analysis.channels, 3, name);
      assert.match(ok(await s.call('analyze_module', { path: name, pattern: 0 })).grid, /C-5/);
      assert.equal(ok(await s.call('render_song', { path: name })).clippedSamples, 0);
    }
    assert.equal(ok(await s.call('lint_song', { path: '--strict.json' })).errors.length, 0);
    assert.equal(ok(await s.call('validate_song', { path: '-b.json' })).valid, true);
    assert.equal(ok(await s.call('diff_songs', { old: '--strict.json', new: '-b.json' })).identical, true);
    assert.equal(ok(await s.call('compare_loudness', { paths: ['-x.it', '--json.it'], tolerance: 10 })).cues.length, 2);
    ok(await s.call('listening_status', { paths: ['-b.json', '-x.it'] }));
    const c = await s.call('check_adaptive', { path: '--strict.json', via: ['--max-wall=1'] });
    toolError(c, /adaptive/);
    assert.deepEqual(tree(w), beforeTree, 'no read-only call wrote anything in the workspace');
  });

  test('6: two calls racing for the same new file: one writes it, the other is refused', async () => {
    const both = (name, args) => Promise.all([s.call(name, args), s.call(name, args)]);
    for (const [name, args] of [['import_module', { path: 'build/a.it', output: 'songs/race.json' }], ['save_song', { path: 'songs/race2.json', song: SONG }]]) {
      const rs = await both(name, args);
      assert.equal(rs.filter((r) => !r.isError).length, 1, `${name}: one succeeds`);
      toolError(rs.find((r) => r.isError), /exists/);
    }
  });

  test('7: the audio limit bounds everything a call renders', async () => {
    fs.copyFileSync(path.join(ROOT, 'demos/siege_to_night.it'), path.join(w, 'siege.it'));
    fs.copyFileSync(path.join(ROOT, 'demos/siege_to_night.cozy.json'), path.join(w, 'siege.cozy.json'));
    for (const runtime of ['web', 'godot']) {
      const c = ok(await s.call('check_adaptive', { path: 'siege.it', runtime }));
      assert.ok(c.summary.renderedSeconds + (c.result?.runtime?.summary.renderedSeconds ?? 0) <= 60.05, `${runtime}: rendered ${c.summary.renderedSeconds} s`);
      assert.ok(c.renderedSeconds <= 60.05);
      assert.ok(c.summary.skipped > 0, 'what did not fit is listed as not checked');
    }
    const r = ok(await s.call('render_song', { path: 'songs/long.json' }));
    assert.equal(r.stoppedAtAudioLimit, true);
    assert.ok(r.renderedSeconds <= 60.05);
    ok(await s.call('build_song', { path: 'songs/long.json' }));
    fs.copyFileSync(path.join(w, 'build/long.it'), path.join(w, 'build/long2.it'));
    const l = ok(await s.call('compare_loudness', { paths: ['build/long.it', 'build/long2.it'], tolerance: 40 }));
    assert.ok(l.renderedSeconds <= 60.05, `${l.renderedSeconds}`);
    assert.ok(l.cues.some((x) => x.note || x.status === 'error'), 'a cue past the budget is marked');
  });
});

describe('the core handler, without a process', () => {
  const session = () => createSession({ root: ws });

  test('notifications and client responses get no reply', async () => {
    const s = session();
    assert.equal(await handleMessage({ jsonrpc: '2.0', method: 'notifications/initialized' }, s), null);
    assert.equal(await handleMessage({ jsonrpc: '2.0', method: 'notifications/whatever', params: {} }, s), null);
    assert.equal(await handleMessage({ jsonrpc: '2.0', id: 5, result: {} }, s), null);
  });

  test('the envelope is checked', async () => {
    const s = session();
    assert.equal((await handleText('nope', s)).error.code, -32700);
    assert.equal((await handleMessage('x', s)).error.code, -32600);
    assert.equal((await handleMessage({ jsonrpc: '1.0', id: 1, method: 'ping' }, s)).error.code, -32600);
    assert.equal((await handleMessage({ jsonrpc: '2.0', id: 1.5, method: 'ping' }, s)).error.code, -32600);
    assert.equal((await handleMessage({ jsonrpc: '2.0', id: 1, method: 7 }, s)).error.code, -32600);
    assert.equal((await handleMessage({ jsonrpc: '2.0', id: 1, method: 'ping', params: [] }, s)).error.code, -32602);
    assert.equal((await handleMessage({ jsonrpc: '2.0', id: 2, method: 'nope' }, s)).error.code, -32601);
  });

  test('modern metadata: a missing clientCapabilities is invalid params', async () => {
    const s = session();
    const r = await handleMessage({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: { _meta: { 'io.modelcontextprotocol/protocolVersion': MODERN_VERSION } } }, s);
    assert.equal(r.error.code, -32602);
    const ok2 = await handleMessage({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: { _meta: META } }, s);
    assert.equal(ok2.result.tools.length, TOOL_NAMES.length);
    assert.equal(s.legacy, null, 'a modern request leaves no session state');
  });

  test('a tool call through the core, with progress through notify', async () => {
    const sent = [];
    const s = createSession({ root: ws, notify: (m) => sent.push(m) });
    const r = await handleMessage({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { _meta: { ...META, progressToken: 7 }, name: 'build_song', arguments: { path: 'songs/a.json', format: 'midi', output: 'build/core.mid' } } }, s);
    assert.ok(!r.result.isError, r.result.content[0].text);
    assert.deepEqual(r.result.structuredContent.files.map((f) => f.path), ['build/core.mid']);
    assert.ok(sent.some((m) => m.method === 'notifications/progress' && m.params.progressToken === 7));
  });

  test('a large result is cut; a read-only tool writes nothing, a tool that writes keeps the whole result in a file', async () => {
    const s = createSession({ root: ws, limits: { maxInlineResultBytes: 2000 } });
    const reports = path.join(ws, 'build/mcp');
    fs.rmSync(reports, { recursive: true, force: true });
    const a = await handleMessage({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { _meta: META, name: 'check_adaptive', arguments: { path: 'songs/adaptive.json' } } }, s);
    const sc = a.result.structuredContent;
    assert.equal(sc.truncated, true);
    assert.equal(sc.fullReport, undefined);
    assert.ok(Buffer.byteLength(JSON.stringify(sc)) <= 2000);
    assert.match(a.result.content[0].text, /too large.*writes no files/s);
    assert.ok(!fs.existsSync(reports), 'a read-only tool wrote nothing');

    const tiny = createSession({ root: ws, limits: { maxInlineResultBytes: 300 } });
    const b = await handleMessage({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { _meta: META, name: 'build_song', arguments: { path: 'songs/a.json', format: 'mod', output: 'build/big.mod' } } }, tiny);
    const bc = b.result.structuredContent;
    assert.equal(bc.truncated, true);
    assert.match(bc.fullReport, /^build\/mcp\/build_song-.*\.json$/);
    assert.match(JSON.parse(fs.readFileSync(path.join(ws, bc.fullReport), 'utf8')).report, /bytes/);
  });

  test('cancellation aborts the call and suppresses the response', async () => {
    const s = createSession({ root: ws });
    const pending = handleMessage({ jsonrpc: '2.0', id: 'c', method: 'tools/call', params: { _meta: META, name: 'render_song', arguments: { path: 'songs/long.json' } } }, s);
    await new Promise((r) => setTimeout(r, 100));
    assert.equal(await handleMessage({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 'c' } }, s), null);
    assert.equal(await pending, null);
    assert.equal(s.calls, 0);
  });
});

describe('the second review: every destination checked, one clock, one size rule, schemas kept', { timeout: 120_000 }, () => {
  let w, out;
  const callIn = async (name, args, limits = {}) => {
    const sess = createSession({ root: w, limits: { maxRenderSeconds: 10, ...limits } });
    const r = await handleMessage({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { _meta: META, name, arguments: args } }, sess);
    return r.result;
  };
  const okIn = async (...a) => ok(await callIn(...a));
  before(async () => {
    w = path.join(tmp, 'ws3');
    out = path.join(tmp, 'outside3');
    fs.mkdirSync(path.join(w, 'songs'), { recursive: true });
    fs.mkdirSync(out);
    fs.writeFileSync(path.join(w, 'songs/a.json'), JSON.stringify(SONG));
    fs.writeFileSync(path.join(w, 'songs/adaptive.json'), JSON.stringify(ADAPTIVE));
    fs.copyFileSync(path.join(ROOT, 'songs/lantern_walk.json'), path.join(w, 'songs/lantern.json'));
    // A large adaptive song; its sample-library `file` samples (not in the repository) become synths.
    const siege = JSON.parse(fs.readFileSync(path.join(ROOT, 'tests/fixtures/siege_to_night.json'), 'utf8'));
    siege.samples = siege.samples.map((x) => (x.file ? { name: x.name, synth: { wave: 'square' } } : x));
    fs.writeFileSync(path.join(w, 'siege.json'), JSON.stringify(siege));
    await okIn('build_song', { path: 'songs/a.json' });
  });

  test('import_module never replaces an existing sample file unasked, and a losing race writes nothing', async () => {
    const first = await okIn('import_module', { path: 'build/a.it', output: 'first.json', samples_dir: 'samples' });
    assert.ok(first.files.some((f) => f.path === 'samples/01.wav'));
    fs.writeFileSync(path.join(w, 'samples/01.wav'), 'my edited take');
    toolError(await callIn('import_module', { path: 'build/a.it', output: 'second.json', samples_dir: 'samples' }), /samples\/01\.wav.*exist.*overwrite/s);
    assert.equal(fs.readFileSync(path.join(w, 'samples/01.wav'), 'utf8'), 'my edited take', 'the sample was kept');
    assert.ok(!fs.existsSync(path.join(w, 'second.json')), 'nothing was written');
    await okIn('import_module', { path: 'build/a.it', output: 'second.json', samples_dir: 'samples', overwrite: true });
    assert.equal(fs.readFileSync(path.join(w, 'samples/01.wav')).subarray(0, 4).toString(), 'RIFF', 'replaced when asked');
    // Two imports racing for the same new samples: one writes them, the other leaves nothing behind.
    const rs = await Promise.all(['r1', 'r2'].map((n) => callIn('import_module', { path: 'build/a.it', output: `${n}.json`, samples_dir: 'race' })));
    assert.equal(rs.filter((r) => !r.isError).length, 1);
    const lost = rs.findIndex((r) => r.isError);
    toolError(rs[lost], /exist/);
    assert.ok(!fs.existsSync(path.join(w, `r${lost + 1}.json`)), 'the loser wrote no song');
  });

  test('a song path is one rule: .cozy.json is a manifest, never a song', async () => {
    toolError(await callIn('save_song', { path: 'theme.cozy.json', song: SONG }), /reserved for adaptive manifests/);
    toolError(await callIn('import_module', { path: 'build/a.it', output: 'theme.cozy.json' }), /reserved for adaptive manifests/);
    assert.ok(!fs.existsSync(path.join(w, 'theme.cozy.json')));
  });

  test('import_module will not replace a song its generator owns, even with overwrite', async () => {
    fs.writeFileSync(path.join(w, 'draft.json'), JSON.stringify(SONG2));
    fs.writeFileSync(path.join(w, 'draft.gen.js'), '// a generator\n');
    toolError(await callIn('import_module', { path: 'build/a.it', output: 'draft.json', overwrite: true }), /draft\.gen\.js generates draft\.json/);
    toolError(await callIn('save_song', { path: 'draft.json', song: SONG, overwrite: true }), /draft\.gen\.js generates draft\.json/);
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(w, 'draft.json'), 'utf8')), SONG2);
  });

  test('a MOD that fails mod-check is written but reported as a failed check', async () => {
    const r = await callIn('build_song', { path: 'songs/lantern.json', format: 'mod' });
    assert.equal(r.isError, true);
    assert.match(r.content[0].text, /^MOD CHECK FAILED/);
    const sc = r.structuredContent;
    assert.equal(sc.check.passed, false);
    assert.ok(sc.check.failures.length > 0 && sc.check.failures.every((f) => /^sample \d+/.test(f)), JSON.stringify(sc.check));
    assert.deepEqual(sc.files.map((f) => f.path), ['build/lantern.mod']);
    assert.ok(fs.existsSync(path.join(w, 'build/lantern.mod')), 'the module is there to inspect');
    const schema = TOOLS.find((t) => t.name === 'build_song').outputSchema;
    assert.deepEqual(validate(schema, sc), []);
  });

  test('listening_status finds songs by the command\'s rule: data files are not songs, broken JSON is unbuildable', async () => {
    fs.mkdirSync(path.join(w, 'album'));
    fs.writeFileSync(path.join(w, 'album/song.json'), JSON.stringify(SONG));
    fs.writeFileSync(path.join(w, 'album/credits.json'), JSON.stringify({ composer: 'someone' }));
    fs.writeFileSync(path.join(w, 'album/broken.json'), '{');
    const st = await okIn('listening_status', { paths: ['album'] });
    assert.deepEqual(st.songs.map((x) => [x.song, x.state]), [['album/broken.json', 'unbuildable'], ['album/song.json', 'unheard']]);
    const cli = JSON.parse(execFileSync(process.execPath, [path.join(ROOT, 'tools/listen.js'), 'status', '--json', `--ledger=${path.join(w, 'listening.jsonl')}`, path.join(w, 'album')], { cwd: w, encoding: 'utf8' }));
    assert.deepEqual(cli.songs.map((x) => x.song), st.songs.map((x) => x.song), 'the same songs as the command line');
  });

  test('listening_status reads no history: a stale song says when it was heard, and no earlier version is compiled', async () => {
    const g = path.join(tmp, 'ws-git');
    fs.mkdirSync(path.join(g, 'songs'), { recursive: true });
    const git = (...a) => execFileSync('git', ['-C', g, '-c', 'user.name=test', '-c', 'user.email=test', '-c', 'commit.gpgsign=false', ...a], { stdio: 'pipe', encoding: 'utf8' });
    git('init', '-q');
    // The version heard read a sample from outside the workspace; the current one does not.
    const old = { ...structuredClone(SONG), samples: [...SAMPLES, { name: 'w', file: '../outside3/secret.wav' }] };
    fs.writeFileSync(path.join(g, 'songs/s.json'), JSON.stringify(old));
    git('add', '.');
    git('commit', '-q', '-m', 'old');
    const commit = git('rev-parse', '--short', 'HEAD').trim();
    fs.writeFileSync(path.join(g, 'songs/s.json'), JSON.stringify(SONG2));
    const heard = 'b'.repeat(64);
    fs.writeFileSync(path.join(g, 'listening.jsonl'), `${JSON.stringify({ song: 'songs/s.json', build: heard, what: 'whole', verdict: 'ok', note: '', by: 'tester', at: '2026-01-02T03:04:05Z', commit })}\n`);
    // The command line without the flag still compares with the commit (and so reads the old song's sample).
    const cli = JSON.parse(execFileSync(process.execPath, [path.join(ROOT, 'tools/listen.js'), 'status', '--json', '--ledger=listening.jsonl', 'songs/s.json'], { cwd: g, encoding: 'utf8' }));
    assert.ok(cli.songs[0].earlier.since !== undefined || cli.songs[0].earlier.caveat !== undefined, 'the command line keeps its history comparison');
    const sess = createSession({ root: g });
    const r = (await handleMessage({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { _meta: META, name: 'listening_status', arguments: {} } }, sess)).result;
    const row = ok(r).songs[0];
    assert.equal(row.state, 'stale');
    assert.deepEqual(row.earlier, { build: heard, at: '2026-01-02T03:04:05Z', by: 'tester', commit });
    assert.doesNotMatch(JSON.stringify(r), /outside3|secret/, 'nothing about the earlier version\'s files');
    assert.match(r.content[0].text, /heard build bbbbbbbbbbbb on 2026-01-02/);
  });

  test('one deadline for the whole call: each child gets what is left, and nothing is published after it', async () => {
    toolError(await callIn('build_song', { path: 'songs/a.json', format: 'mod', output: 'clock/at1.mod' }, { callTimeoutMs: 1 }), /0 s limit for one call/);
    assert.ok(!fs.existsSync(path.join(w, 'clock/at1.mod')));
    // A clock that moves 1 s each time it is read: the call is accepted at 0, the converter starts at 1 s and
    // mod-check at 2 s (each well within its own share), and the result would be published at 3 s.
    const at = (limitMs, output) => {
      let t = 0;
      const sess = createSession({ root: w, now: () => 1000 * t++, limits: { callTimeoutMs: limitMs } });
      return handleMessage({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { _meta: META, name: 'build_song', arguments: { path: 'songs/a.json', format: 'mod', output } } }, sess);
    };
    for (const [limitMs, why] of [[2500, 'past the deadline before publishing'], [1500, 'no time left for mod-check']]) {
      const r = (await at(limitMs, `clock/${limitMs}.mod`)).result;
      toolError(r, new RegExp(`${limitMs / 1000} s limit for one call`));
      assert.ok(!fs.existsSync(path.join(w, `clock/${limitMs}.mod`)), `${why}: nothing was written`);
    }
    ok((await at(3500, 'clock/3500.mod')).result);
    assert.ok(fs.existsSync(path.join(w, 'clock/3500.mod')), 'within the limit, the module is written');
  });

  /** A call whose clock runs `when` each time it is read (between the files it publishes, among others). */
  const callWithClock = async (name, args, when) => {
    const sess = createSession({ root: w, now: () => when() });
    return (await handleMessage({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { _meta: META, name, arguments: args } }, sess)).result;
  };

  test('a failed import removes only the files it created and still owns', async () => {
    const song = path.join(w, 'own/song.json');
    let swapped = false;
    // Once this import has published its song, another call replaces that song and creates the first sample.
    const r = await callWithClock('import_module', { path: 'build/a.it', output: 'own/song.json', samples_dir: 'own/wavs' }, () => {
      if (!swapped && fs.existsSync(song)) {
        swapped = true;
        fs.writeFileSync(`${song}.other`, 'theirs');
        fs.renameSync(`${song}.other`, song);
        fs.mkdirSync(path.join(w, 'own/wavs'), { recursive: true });
        fs.writeFileSync(path.join(w, 'own/wavs/01.wav'), 'theirs too');
      }
      return performance.now();
    });
    toolError(r, /own\/wavs\/01\.wav exists.*left in place, since another call replaced them: own\/song\.json/s);
    assert.equal(fs.readFileSync(song, 'utf8'), 'theirs', 'the other call\'s song was not removed');
    assert.equal(fs.readFileSync(path.join(w, 'own/wavs/01.wav'), 'utf8'), 'theirs too');
    assert.deepEqual(fs.readdirSync(path.join(w, 'own/wavs')), ['01.wav'], 'no sample of this call is left');
  });

  test('the deadline is checked before each file published; a call that runs out removes what it created', async () => {
    const late = (file) => () => performance.now() + (fs.existsSync(path.join(w, file)) ? 1e12 : 0);
    const r = await callWithClock('import_module', { path: 'build/a.it', output: 'late/song.json', samples_dir: 'late/wavs' }, late('late/song.json'));
    toolError(r, /limit for one call.*removed what this call had created \(late\/song\.json\)/s);
    assert.ok(!fs.existsSync(path.join(w, 'late/song.json')) && !fs.existsSync(path.join(w, 'late/wavs/01.wav')));
    // build_song: the module and its manifest, one at a time.
    const b = await callWithClock('build_song', { path: 'songs/adaptive.json', output: 'late/ad.it' }, late('late/ad.it'));
    toolError(b, /limit for one call.*removed what this call had created \(late\/ad\.it\)/s);
    assert.ok(!fs.existsSync(path.join(w, 'late/ad.it')) && !fs.existsSync(path.join(w, 'late/ad.cozy.json')));
    // render_wav: the clock is read when the call is accepted, for the worker's deadline, when the worker
    // starts, and before the WAV is published; late at that last reading, the existing WAV stays as it was.
    fs.writeFileSync(path.join(w, 'late/a.wav'), 'kept');
    let reads = 0;
    toolError(await callWithClock('render_wav', { path: 'songs/a.json', output: 'late/a.wav' }, () => performance.now() + (++reads >= 4 ? 1e12 : 0)),
      /limit for one call.*Nothing was written/s);
    assert.equal(fs.readFileSync(path.join(w, 'late/a.wav'), 'utf8'), 'kept');
  });

  test('a full report has a name the call decides: the same call rewrites the same file', async () => {
    const reports = path.join(w, 'build/mcp');
    fs.rmSync(reports, { recursive: true, force: true });
    const a = await okIn('build_song', { path: 'songs/a.json', format: 'midi' }, { maxInlineResultBytes: 300 });
    const b = await okIn('build_song', { path: 'songs/a.json', format: 'midi' }, { maxInlineResultBytes: 300 });
    assert.equal(a.fullReport, b.fullReport);
    assert.equal(fs.readdirSync(reports).length, 1);
    const c = await okIn('build_song', { path: 'songs/a.json', format: 'midi', output: 'build/other.mid' }, { maxInlineResultBytes: 300 });
    assert.notEqual(c.fullReport, a.fullReport, 'another call, another file');
  });

  test('read_song returns a song whole or refuses it with its size', async () => {
    const r = await callIn('read_song', { path: 'siege.json' });
    toolError(r, new RegExp(`over the ${LIMITS.maxInlineResultBytes}-byte limit of one result`));
    assert.match(r.content[0].text, /\d+ bytes as a result/);
    const a = await callIn('read_song', { path: 'songs/a.json' });
    assert.deepEqual(a.structuredContent.song, SONG);
    assert.deepEqual(JSON.parse(a.content[1].text).song, SONG, 'the song is in the JSON text too');
  });

  // Every tool, at the default limits and at reduced ones: the structured result fits the tool's
  // output schema and the structured limit, the readable text fits the text limit, and the JSON
  // text block is the structured result.
  const everyTool = (tag) => [
    ['validate_song', { path: 'siege.json' }],
    ['read_song', { path: 'songs/a.json' }],
    ['lint_song', { path: 'siege.json' }],
    ['save_song', { path: `out-${tag}/s.json`, song: SONG }],
    ['build_song', { path: 'siege.json', output: `out-${tag}/siege.it` }],
    ['build_song', { path: 'songs/lantern.json', format: 'mod', output: `out-${tag}/l.mod` }],
    ['render_song', { path: 'songs/a.json' }],
    ['render_wav', { path: 'songs/a.json', output: `out-${tag}/a.wav` }],
    ['analyze_module', { path: `out-${tag}/siege.it` }],
    ['analyze_module', { path: `out-${tag}/siege.it`, pattern: 0 }],
    ['check_adaptive', { path: 'siege.json', runtime: 'godot' }],
    ['diff_songs', { old: 'songs/a.json', new: 'siege.json' }],
    ['compare_loudness', { paths: ['build/a.it', `out-${tag}/a.wav`] }],
    ['list_presets', {}],
    ['describe_preset', { name: 'snare.tight' }],
    ['listening_status', {}],
    ['import_module', { path: `out-${tag}/siege.it`, output: `out-${tag}/imp.json`, samples_dir: `out-${tag}/wavs` }],
  ];
  for (const [tag, limits] of [['default', {}], ['small', { maxInlineResultBytes: 2000, maxTextBytes: 2000 }], ['tiny', { maxInlineResultBytes: 600, maxTextBytes: 600 }]]) {
    test(`every tool's result fits its output schema and the limits (${tag})`, async () => {
      const lim = { ...LIMITS, ...limits };
      const calls = everyTool(tag);
      assert.deepEqual([...new Set(calls.map((c) => c[0]))].sort(), [...TOOL_NAMES].sort(), 'every tool is called');
      let cut = 0;
      for (const [name, args] of calls) {
        const r = await callIn(name, args, limits);
        const what = `${name} ${JSON.stringify(args)} (${tag})`;
        assert.ok(Buffer.byteLength(r.content[0].text) <= lim.maxTextBytes, `${what}: text of ${Buffer.byteLength(r.content[0].text)} bytes`);
        if (r.structuredContent === undefined) {
          assert.equal(r.isError, true, what);
          assert.ok(name === 'read_song' && /limit of one result/.test(r.content[0].text), `${what}: ${r.content[0].text.slice(0, 300)}`);
          continue;
        }
        const sc = r.structuredContent;
        assert.ok(!r.isError || name === 'build_song', `${what}: ${r.content[0].text.slice(0, 300)}`);
        assert.deepEqual(validate(TOOLS.find((t) => t.name === name).outputSchema, sc), [], what);
        assert.ok(Buffer.byteLength(JSON.stringify(sc)) <= lim.maxInlineResultBytes, `${what}: ${Buffer.byteLength(JSON.stringify(sc))} bytes`);
        assert.deepEqual(JSON.parse(r.content[1].text), sc, what);
        if (sc.truncated) cut++;
      }
      if (tag !== 'default') assert.ok(cut >= 5, `${cut} results were cut at the ${tag} limits`);
    });
  }
});
