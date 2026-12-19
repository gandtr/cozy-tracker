// Regression tests for the findings of an audit of the player
// (jukebox keys, adaptive manifests, the SID worklet, CozyScore pause, the preview client).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const flushTasks = () => new Promise((resolve) => setImmediate(resolve));

// ---------- P5: the jukebox's keys ----------

// A jukebox on a page stub whose elements keep their listeners, so a key event can be
// dispatched the way a browser does: to the focused element, then up to the window.
function keyboardJukebox() {
  const windowListeners = [];
  const element = (tagName = 'DIV') => {
    const el = {
      tagName, children: [], style: {}, dataset: {}, attributes: {}, textContent: '', width: 0, height: 0, listeners: {},
      classList: { toggle() {} },
      addEventListener(type, fn) { (el.listeners[type] ??= []).push(fn); },
      setAttribute(name, value) { el.attributes[name] = String(value); },
      removeAttribute(name) { delete el.attributes[name]; },
      appendChild(child) { el.children.push(child); child.parent = el; },
      querySelector() { return element(); },
      // Enough of Element#closest for the selectors the jukebox asks about.
      closest(selector) {
        for (let at = el; at; at = at.parent) {
          for (const part of selector.split(',').map((s) => s.trim())) {
            const [, tag, attr, value] = part.match(/^([a-z]*)(?:\[([a-z-]+)(?:="?([^"\]]*)"?)?\])?$/i) ?? [];
            if (tag && at.tagName.toLowerCase() !== tag.toLowerCase()) continue;
            if (attr && (at.attributes[attr] === undefined || (value !== undefined && at.attributes[attr] !== value))) continue;
            if (tag || attr) return at;
          }
        }
        return null;
      },
      getBoundingClientRect() { return { width: 10, height: 10 }; },
      getContext() { return new Proxy({}, { get: (_t, key) => key.startsWith('create') ? () => ({ addColorStop() {} }) : () => {} }); },
    };
    return el;
  };
  const nodes = new Map();
  const container = {
    querySelector(selector) {
      if (!nodes.has(selector)) nodes.set(selector, element(selector === '.jb-play' ? 'BUTTON' : 'DIV'));
      return nodes.get(selector);
    },
    querySelectorAll() { return []; },
  };
  const rowsParent = container.querySelector('.jb-rows');
  const fetches = new Map(), players = [];
  class Player {
    constructor() {
      players.push(this); this.plays = []; this.calls = [];
      this.context = { state: 'running', createAnalyser: () => ({ fftSize: 8, frequencyBinCount: 4, disconnect() {} }),
        resume: async () => {}, close: async () => {} };
      this.gain = { connect() {}, disconnect() {} };
    }
    onInitialized(cb) { queueMicrotask(cb); }
    onMetadata() {} onProgress() {} onEnded() {} onError() {}
    play(buffer) { this.plays.push(buffer); }
    stop() { this.calls.push('stop'); }
    pause() { this.calls.push('pause'); }
    unpause() { this.calls.push('unpause'); }
  }
  class AudioContext { get audioWorklet() { return {}; } }
  const context = vm.createContext({
    ChiptuneJsPlayer: Player, window: { isSecureContext: true, AudioContext }, console,
    document: { getElementById: () => ({}), createElement: (tag) => element(tag.toUpperCase()), head: { appendChild() {} } },
    devicePixelRatio: 1, requestAnimationFrame: () => 1, cancelAnimationFrame() {},
    addEventListener(type, fn) { windowListeners.push([type, fn]); }, removeEventListener() {},
    fetch(url) {
      return new Promise((resolve) => fetches.set(url, () => resolve({ ok: true, arrayBuffer: async () => url })));
    },
  });
  const source = fs.readFileSync(new URL('../listen/jukebox.js', import.meta.url), 'utf8')
    .replace(/import \{ ChiptuneJsPlayer \} from [^\n]+/, '')
    .replace(/import \{ createBackgroundAudio \} from [^\n]+/, 'const createBackgroundAudio = () => globalThis.backgroundAudio?.() ?? null;').replace('export function mountJukebox', 'function mountJukebox');
  vm.runInContext(source, context);
  const mounted = context.mountJukebox(container, { base: '/', keyboard: true });
  // A row sits in a line of the list, beside its "copy link" button.
  const rows = rowsParent.children.flatMap((c) => [c, ...(c.children ?? [])]).filter((c) => c.attributes.role === 'button');

  // Dispatch a keydown on `target`: its own listeners and its ancestors', then the window's.
  const press = (target, code) => {
    const key = code === 'Space' ? ' ' : code;
    const event = {
      type: 'keydown', key, code, target, repeat: false, defaultPrevented: false, stopped: false,
      preventDefault() { this.defaultPrevented = true; },
      stopPropagation() { this.stopped = true; },
    };
    for (let at = target; at && !event.stopped; at = at.parent) for (const fn of at.listeners?.keydown ?? []) fn(event);
    if (!event.stopped) for (const [type, fn] of windowListeners) if (type === 'keydown') fn(event);
    return event;
  };
  return { mounted, rows, press, fetches, players, nodes, element };
}

test('P5: Space on a focused playlist row plays that track, as Enter does', async () => {
  for (const code of ['Space', 'Enter']) {
    const j = keyboardJukebox();
    j.press(j.rows[2], code);
    assert.equal(j.mounted.state, 'loading', `${code}: the row's track starts loading`);
    await flushTasks();
    assert.ok(j.fetches.has('/midnight_ferry.it'), `${code}: the download was not cancelled`);
    j.fetches.get('/midnight_ferry.it')();
    await flushTasks();
    assert.equal(j.mounted.state, 'playing', code);
    assert.deepEqual(j.players[0].plays, ['/midnight_ferry.it'], code);
    assert.equal(j.nodes.get('.jb-title').textContent, 'Midnight Ferry', code);
  }
});

test('P5: Space on the page still toggles play, and leaves focused controls to themselves', async () => {
  const j = keyboardJukebox();
  const body = j.element('BODY');
  const event = j.press(body, 'Space');
  assert.equal(event.defaultPrevented, true);
  assert.equal(j.mounted.state, 'loading', 'Space outside any control starts the player');
  await flushTasks();
  j.fetches.get('/iron_lantern.it')();
  await flushTasks();
  assert.equal(j.mounted.state, 'playing');
  j.press(body, 'Space');
  assert.equal(j.mounted.state, 'paused');

  // A button, the playlist's summary or a link keeps Space for its own action (the browser's
  // default: click, open/close, scroll), so the window handler neither toggles nor cancels it.
  for (const tag of ['BUTTON', 'SUMMARY', 'A']) {
    const control = j.element(tag);
    if (tag === 'A') control.setAttribute('href', '#');
    const inner = j.element('SPAN');
    control.appendChild(inner);
    const e = j.press(inner, 'Space');
    assert.equal(e.defaultPrevented, false, `${tag}: its default action is kept`);
    assert.equal(j.mounted.state, 'paused', `${tag}: play is not toggled`);
  }
});

// ---------- P7: manifest sections past the module's order list ----------

function adaptivePlayer(totalOrders) {
  const handlers = {};
  const on = (name) => (cb) => { (handlers[name] ??= []).push(cb); };
  const fire = (name, v) => (handlers[name] ?? []).forEach((cb) => cb(v));
  const player = {
    calls: [], closed: 0,
    context: { state: 'running', close() { player.closed++; this.state = 'closed'; return Promise.resolve(); } },
    onInitialized: on('onInitialized'), onMetadata: on('onMetadata'), onProgress: on('onProgress'),
    onError: on('onError'), onSection: on('onSection'),
    playAdaptive() { player.calls.push('playAdaptive'); queueMicrotask(() => fire('onMetadata', { totalOrders })); },
    stop() { player.calls.push('stop'); },
    setSections(plan) { player.calls.push(['plan', plan]); },
    setChannelMute() {},
  };
  queueMicrotask(() => fire('onInitialized'));
  return player;
}

async function createAdaptive(manifest, totalOrders) {
  const { CozyAdaptive } = await import('../player/cozy-adaptive.js');
  const player = adaptivePlayer(totalOrders);
  const saved = globalThis.fetch;
  globalThis.fetch = async () => ({ ok: true, status: 200, arrayBuffer: async () => new ArrayBuffer(8) });
  try {
    return { player, music: await CozyAdaptive.create('m.it', manifest, { createPlayer: () => player, timeout: 200 }) };
  } catch (error) {
    return { player, error };
  } finally {
    globalThis.fetch = saved;
  }
}

test('P7: a manifest whose sections reach past the module\'s orders is refused, naming them', async () => {
  const manifest = { sections: { explore: [0, 1], combat: [2, 3], boss: [4, 4] }, loop: 'explore' };
  const { player, error } = await createAdaptive(manifest, 3);
  assert.match(error?.message ?? '', /the module has 3 orders; manifest sections reach past them: combat \[2, 3\], boss \[4, 4\]/);
  assert.equal(player.closed, 1, 'the AudioContext create() opened is closed');
  assert.ok(!player.calls.some((c) => c[0] === 'plan'), 'no plan reaches the worklet');

  const fits = await createAdaptive(manifest, 5);
  assert.equal(fits.error, undefined);
  assert.equal(fits.music.section, 'explore');
  fits.music.dispose();
});

// ---------- P8: the SID worklet's order seek while paused ----------

// The SID processor with a stand-in for cRSID: it renders a constant, so silence is visible.
function sidProcessor() {
  const calls = [];
  const memory = { buffer: new ArrayBuffer(1 << 16) };
  const exports = {
    memory,
    crsid_init: () => 1, crsid_file_max: () => 4096, crsid_file: () => 0,
    crsid_load: () => 0,
    crsid_poke: (addr, v) => calls.push(['poke', addr, v]),
    crsid_peek: () => 0, crsid_env: () => 0,
    crsid_restart: () => calls.push(['restart']),
    crsid_set_model() {}, crsid_call() {},
    crsid_render(n) { const pcm = new Int16Array(memory.buffer, 8192, n); pcm.fill(16384); return 8192; },
  };
  let Processor = null;
  const context = vm.createContext({
    sampleRate: 48000,
    WebAssembly: { Module: class {}, Instance: class { constructor() { this.exports = exports; } } },
    AudioWorkletProcessor: class { constructor() { this.port = { postMessage() {} }; } },
    registerProcessor: (_name, cls) => { Processor = cls; },
  });
  vm.runInContext(fs.readFileSync(new URL('../player/sid-worklet.js', import.meta.url), 'utf8'), context);
  const p = new Processor({ processorOptions: { wasm: new ArrayBuffer(0) } });
  const send = (cmd, val) => p.port.onmessage({ data: { cmd, val } });
  const level = () => {
    const out = [[new Float32Array(128), new Float32Array(128)]];
    p.process([], out);
    return out[0][0][0];
  };
  return { p, send, level, calls };
}

test('P8: an order seek while the SID tune is paused moves it and stays paused until unpause', () => {
  const { send, level, calls } = sidProcessor();
  send('load', { psid: new Uint8Array(16), org: 0x1000 });
  assert.equal(level(), 0.5, 'the tune plays once loaded');
  send('pause');
  assert.equal(level(), 0);
  send('order', { order: 3 });
  assert.deepEqual(calls.filter((c) => c[0] === 'restart' || c[1] === 0x1000 + 9), [['poke', 0x1009, 3], ['restart']], 'the seek is made');
  assert.equal(level(), 0, 'and the tune stays paused, as the tracker shows it');
  send('unpause');
  assert.equal(level(), 0.5, 'unpause plays from the new order');

  // Playing, a seek keeps playing; stopped, it stays stopped.
  send('order', { order: 1 });
  assert.equal(level(), 0.5);
  send('stop');
  send('order', { order: 2 });
  assert.equal(level(), 0);
});

// ---------- P11: CozyScore pause and a context the host owns ----------

function scoreContext() {
  const ctx = {
    currentTime: 10, destination: {}, state: 'running', calls: [],
    createGain() {
      const gain = { value: 1, events: [], cancelScheduledValues(t) { this.events.push(['cancel', t]); },
        setValueAtTime(v, t) { this.events.push(['set', v, t]); this.value = v; },
        linearRampToValueAtTime(v, t) { this.events.push(['ramp', v, t]); this.value = v; } };
      return { gain, connect() {}, disconnect() { ctx.calls.push('disconnect'); } };
    },
    suspend() { ctx.calls.push('suspend'); ctx.state = 'suspended'; return Promise.resolve(); },
    resume() { ctx.calls.push('resume'); ctx.state = 'running'; return Promise.resolve(); },
    close() { ctx.calls.push('close'); ctx.state = 'closed'; return Promise.resolve(); },
  };
  return ctx;
}
function scorePlayer() {
  const handlers = {};
  const on = (name) => (cb) => { (handlers[name] ??= []).push(cb); };
  const fire = (name, v) => { for (const cb of handlers[name] ?? []) cb(v); };
  const p = {
    calls: [], gain: { connect() {} },
    onInitialized: on('init'), onMetadata: on('meta'), onError: on('error'), onProgress: on('progress'),
    play(buf) { p.calls.push(['play', buf]); queueMicrotask(() => fire('meta', {})); },
    pause() { p.calls.push(['pause']); },
    unpause() { p.calls.push(['unpause']); },
    setOrderRow(o, r) { p.calls.push(['seek', o, r]); },
    stop() { p.calls.push(['stop']); },
    progress: (order, row) => fire('progress', { order, row }),
  };
  queueMicrotask(() => fire('init'));
  return p;
}
async function makeScore(context, opts = {}) {
  const { CozyScore } = await import('../player/cozy-score.js');
  const players = [];
  const s = new CozyScore({
    context, fadeOut: 0, ...opts,
    createPlayer: () => { const p = scorePlayer(); players.push(p); return p; },
    fetch: async (url) => url,
  });
  return { s, players };
}

test('P11: pausing a score leaves a context the game passed in running; the score pauses its own decks', async () => {
  const game = scoreContext();
  const { s, players } = await makeScore(game);
  await s.cue('title.it');
  const [a, b] = players;
  s.pause();
  assert.equal(game.state, 'running', 'the game\'s other audio keeps playing');
  assert.deepEqual(a.calls.at(-1), ['pause'], 'the audible module stops rendering');
  const pausedAt = a.calls.length;

  // A cue while paused switches silently: the new module waits at its start for resume.
  assert.equal(await s.cue('ending.it'), true);
  assert.deepEqual(b.calls, [['play', 'ending.it'], ['pause'], ['seek', 0, 0]]);
  s.resume();
  assert.deepEqual(b.calls.at(-1), ['unpause'], 'resume starts the audible module');
  assert.ok(!a.calls.slice(pausedAt).some((c) => c[0] === 'unpause'), 'the old one stays quiet');

  // The game suspends its own context: the score's resume does not wake it.
  game.suspend();
  s.pause().resume();
  assert.equal(game.state, 'suspended');
  assert.ok(!game.calls.includes('resume'));

  s.dispose();
  assert.ok(!game.calls.includes('close'), 'dispose never closes the game\'s context');
  assert.equal(game.calls.filter((c) => c === 'disconnect').length, 3, 'it unplugs the score\'s master and both deck gains');
});

test('P11: a score that opened its own context still suspends and closes it', async () => {
  const saved = globalThis.AudioContext;
  const opened = [];
  globalThis.AudioContext = function AudioContext() { const c = scoreContext(); opened.push(c); return c; };
  try {
    const { s, players } = await makeScore(undefined);
    await s.cue('title.it');
    s.pause();
    assert.equal(opened[0].state, 'suspended');
    s.resume();
    assert.equal(opened[0].state, 'running');
    assert.deepEqual(players[0].calls.at(-1), ['unpause']);
    s.dispose();
    assert.equal(opened[0].state, 'closed');
  } finally {
    globalThis.AudioContext = saved;
  }
});

// A crossfade from a.it to b.it at context time 10: a fades out over 1 s, b fades in over 0.5 s.
async function crossfade(t, context) {
  const made = await makeScore(context, { fadeOut: 1, fadeIn: 0.5 });
  await made.s.cue('a.it');
  const next = made.s.cue('b.it');
  await flushTasks();
  t.mock.timers.enable({ apis: ['setTimeout'] });
  made.players[0].progress(0, 16);
  assert.equal(await next, true);
  const [out, inc] = made.s._decks;
  // Pauses since the switch (each module was held paused once while it loaded).
  const pauses = (p) => p.calls.filter((c) => c[0] === 'pause').length - 1;
  return { ...made, out, inc, pauses };
}
// The gain events since `from`, rounded, so 1 - 0.4 compares as 0.6.
const events = (deck, from = 0) => deck.gain.gain.events.slice(from).map((e) => e.map((v) => typeof v === 'number' ? Math.round(v * 1e6) / 1e6 : v));

for (const owner of ['host', 'score']) {
  test(`P11: a pause mid-crossfade holds both fades and resume plays the rest, once (${owner}'s context)`, async (t) => {
    const saved = globalThis.AudioContext;
    const host = scoreContext();
    let ctx = host;
    if (owner === 'score') globalThis.AudioContext = function AudioContext() { ctx = scoreContext(); return ctx; };
    try {
      const { s, players: [a, b], out, inc, pauses } = await crossfade(t, owner === 'host' ? host : undefined);
      ctx.currentTime = 10.4;
      const [outAt, incAt] = [out.gain.gain.events.length, inc.gain.gain.events.length];
      s.pause();
      assert.equal(ctx.state, owner === 'host' ? 'running' : 'suspended');
      assert.deepEqual(events(out, outAt), [['cancel', 10.4], ['set', 0.6, 10.4]], 'a held at 0.6, 0.4 s into its fade');
      assert.deepEqual(events(inc, incAt), [['cancel', 10.4], ['set', 0.8, 10.4]], 'b held at 0.8');
      assert.equal(pauses(a), 1);
      assert.equal(pauses(b), 1);

      // A long pause: a's fade-out timer does not run, so a is neither stopped nor freed.
      t.mock.timers.tick(5000);
      assert.equal(pauses(a), 1);
      assert.ok(out.fading, 'a still fading');

      // The host's clock ran on during the pause; a suspended context's did not.
      const at = owner === 'host' ? 20 : 10.4;
      ctx.currentTime = at;
      s.resume();
      assert.equal(ctx.state, 'running');
      assert.deepEqual(a.calls.at(-1), ['unpause'], 'a plays the rest of its fade-out');
      assert.deepEqual(b.calls.at(-1), ['unpause']);
      assert.deepEqual(events(out, outAt + 2).slice(-2), [['set', 0.6, at], ['ramp', 0, at + 0.6]]);
      assert.deepEqual(events(inc, incAt + 2).slice(-2), [['set', 0.8, at], ['ramp', 1, at + 0.1]]);

      t.mock.timers.tick(600);
      assert.ok(out.fading, 'not before the rest of the fade (and its 50 ms margin)');
      t.mock.timers.tick(100);
      assert.equal(out.fading, null, 'then a stops and its deck is free');
      assert.equal(pauses(a), 2);
      t.mock.timers.tick(5000);
      assert.equal(pauses(a), 2, 'the fade ends once');
      s.pause().resume();
      assert.deepEqual(a.calls.at(-1), ['pause'], 'a finished fade is not resumed');
      s.dispose();
    } finally {
      globalThis.AudioContext = saved;
    }
  });
}

test('P11: a pause after a fade reached zero leaves it to end; a cue while paused cuts a held fade', async (t) => {
  const host = scoreContext();
  {
    const { s, players: [a], out, pauses } = await crossfade(t, host);
    t.mock.timers.tick(1020);
    host.currentTime = 11.02; // the ramp is over; its timer (1050 ms) is not yet
    s.pause();
    assert.ok(out.fading);
    t.mock.timers.tick(100);
    assert.equal(out.fading, null, 'the timer ended it during the pause');
    assert.equal(pauses(a), 2);
    s.resume();
    assert.deepEqual(a.calls.at(-1), ['pause'], 'and resume leaves it stopped');
    s.dispose();
    t.mock.timers.reset();
  }
  {
    const ctx = scoreContext();
    const { s, players: [a, b], out } = await crossfade(t, ctx);
    ctx.currentTime = 10.4;
    s.pause();
    // c needs a's deck: a's held fade ends at once and c switches in silently, b is cut.
    assert.equal(await s.cue('c.it'), true);
    assert.equal(out.fading, null);
    assert.deepEqual(a.calls.slice(-3), [['play', 'c.it'], ['pause'], ['seek', 0, 0]]);
    const bAt = b.calls.length;
    s.resume();
    assert.deepEqual(a.calls.at(-1), ['unpause'], 'c plays');
    assert.ok(!b.calls.slice(bAt).some((c) => c[0] === 'unpause'), 'b stays quiet');
    s.dispose();
  }
});

test('P11: a cue while paused ends a held fade that an earlier cue\'s load is waiting on', async (t) => {
  const ctx = scoreContext();
  const { s, players: [a, b], out, pauses } = await crossfade(t, ctx);
  const settled = (p) => { const r = { done: false }; p.then((v) => Object.assign(r, { done: true, value: v }), (e) => Object.assign(r, { done: true, error: e })); return r; };
  // c needs a's deck, so its load waits for a's fade-out to end.
  const c = settled(s.cue('c.it'));
  await flushTasks();
  assert.ok(out.fading && !c.done, 'c waits on the fade');
  ctx.currentTime = 10.4;
  s.pause(); // the fade is held: it ends at resume, or when a cue while paused cuts it
  const d = settled(s.cue('d.it'));
  for (let i = 0; i < 5; i++) await flushTasks();
  assert.equal(s.playing, false);
  assert.deepEqual(c, { done: true, value: false }, 'c, replaced, settles while paused');
  assert.deepEqual(d, { done: true, value: true }, 'd switches in while paused, not at resume');
  assert.equal(out.fading, null);
  assert.equal(s.url, 'd.it');
  assert.ok(!a.calls.some((x) => x[0] === 'play' && x[1] === 'c.it'), 'c never loads');
  assert.deepEqual(a.calls.slice(-3), [['play', 'd.it'], ['pause'], ['seek', 0, 0]], 'd waits at its start');
  const bAt = b.calls.length, endedAt = pauses(a);
  s.resume();
  assert.deepEqual(a.calls.at(-1), ['unpause'], 'd plays');
  assert.ok(!b.calls.slice(bAt).some((x) => x[0] === 'unpause'), 'b stays quiet');
  t.mock.timers.tick(5000);
  assert.deepEqual(a.calls.at(-1), ['unpause'], 'the old fade does not end again on d');
  assert.equal(pauses(a), endedAt);
  s.dispose();
});

// ---------- P12: the preview client's timeout ----------

// A worker that works through its requests one at a time, as a worker busy compiling does,
// taking `ms` for each; `hang` never answers.
function serialWorkers(ms, { hang = () => false } = {}) {
  const workers = [];
  class SerialWorker {
    constructor() { Object.assign(this, { queue: [], busy: false, terminated: false, posted: [] }); workers.push(this); }
    postMessage(msg) { this.posted.push(msg.id); this.queue.push(msg); this.next(); }
    next() {
      if (this.busy || !this.queue.length || this.terminated) return;
      const msg = this.queue.shift();
      this.busy = true;
      if (hang(msg)) return;
      setTimeout(() => {
        this.busy = false;
        if (this.terminated) return;
        this.onmessage?.({ data: { id: msg.id, ok: true, errors: [], showable: true } });
        this.next();
      }, ms);
    }
    terminate() { this.terminated = true; }
  }
  return { workers, createWorker: () => new SerialWorker() };
}

test('P12: a request queued behind a slow one is timed from when the worker can start it', async () => {
  const { createPreviewCompiler } = await import('../player/preview-client.js');
  const { workers, createWorker } = serialWorkers(60);
  const preview = createPreviewCompiler({ timeoutMs: 100, createWorker });
  // Each takes 60 ms, inside the 100 ms limit; the third is answered 180 ms after it was asked.
  const results = await Promise.allSettled([preview.admit({}), preview.admit({}), preview.admit({})]);
  assert.deepEqual(results.map((r) => r.status), ['fulfilled', 'fulfilled', 'fulfilled'],
    results.map((r) => r.reason?.message).join('; '));
  assert.equal(workers.length, 1, 'no worker was terminated');
  preview.dispose();
});

test('P12: a request that hangs still times out, and the requests behind it run on a fresh worker', async () => {
  const { createPreviewCompiler } = await import('../player/preview-client.js');
  const { workers, createWorker } = serialWorkers(5, { hang: (msg) => msg.op === 'compile' });
  const preview = createPreviewCompiler({ timeoutMs: 50, createWorker });
  const stuck = preview.compile({});
  const after = preview.admit({});
  await assert.rejects(stuck, /preview compile timed out after 50 ms/);
  assert.deepEqual(await after, { ok: true, errors: [], showable: true });
  assert.equal(workers[0].terminated, true);
  assert.equal(workers.length, 2);
  assert.deepEqual(workers[1].posted.length, 1);
  preview.dispose();
});

test('P12: a waiting request is sent as it was asked, and dispose rejects what still waits', async () => {
  const { createPreviewCompiler } = await import('../player/preview-client.js');
  const seen = [];
  const { createWorker } = serialWorkers(20);
  const preview = createPreviewCompiler({
    timeoutMs: 1000,
    createWorker: () => { const w = createWorker(); const post = w.postMessage.bind(w); w.postMessage = (m) => { seen.push(structuredClone(m.json)); post(m); }; return w; },
  });
  const song = { title: 'asked' };
  const first = preview.admit({ title: 'first' });
  const second = preview.admit(song);
  song.title = 'edited while waiting';
  await Promise.all([first, second]);
  assert.deepEqual(seen, [{ title: 'first' }, { title: 'asked' }]);
  await assert.rejects(preview.admit({ fn() {} }), (e) => e.name === 'DataCloneError' || /could not be cloned/.test(e.message));

  const busy = preview.admit({});
  const queued = preview.admit({});
  preview.dispose();
  await assert.rejects(busy, /disposed/);
  await assert.rejects(queued, /disposed/);
});

// Every promise settles within `ms`, or the test fails naming the ones that did not.
async function allSettleWithin(promises, ms) {
  let timer;
  const late = new Promise((resolve) => { timer = setTimeout(() => resolve('late'), ms); });
  const states = await Promise.all(promises.map((p) => Promise.race([
    p.then((v) => ({ status: 'fulfilled', value: v }), (e) => ({ status: 'rejected', reason: e })), late])));
  clearTimeout(timer);
  assert.deepEqual(states.map((s, i) => s === 'late' ? i : -1).filter((i) => i >= 0), [], 'requests that never settled');
  return states;
}

test('P12: a worker that cannot be constructed on a restart fails only the requests that needed it', async () => {
  const { createPreviewCompiler } = await import('../player/preview-client.js');
  for (const failing of [[2], [2, 3]]) { // the second worker fails; then the third too
    let made = 0;
    const serial = serialWorkers(5, { hang: (msg) => msg.op === 'compile' });
    const preview = createPreviewCompiler({
      timeoutMs: 40,
      createWorker: (...args) => {
        made++;
        if (failing.includes(made)) throw new Error(`no worker ${made}`);
        return serial.createWorker(...args);
      },
    });
    // The compile hangs and times out; the restart for b fails (and for c, in the second run).
    const [stuck, b, c] = [preview.compile({}), preview.admit({}), preview.admit({})];
    const states = await allSettleWithin([stuck, b, c], 1000);
    assert.match(states[0].reason?.message ?? '', /timed out/);
    assert.match(states[1].reason?.message ?? '', /preview worker could not start: no worker 2/);
    if (failing.length === 1) assert.equal(states[2].status, 'fulfilled', 'c gets a fresh worker');
    else assert.match(states[2].reason?.message ?? '', /could not start: no worker 3/);

    // A later request tries a fresh worker again; dispose settles whatever is in play.
    assert.deepEqual(await preview.admit({}), { ok: true, errors: [], showable: true });
    const pending = [preview.compile({}), preview.admit({})];
    preview.dispose();
    const end = await allSettleWithin(pending, 1000);
    assert.deepEqual(end.map((s) => s.status), ['rejected', 'rejected']);
  }
});
