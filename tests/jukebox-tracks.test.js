// The exported jukebox (cozy-tracker/jukebox, listen/jukebox.js) outside the website: an embedding
// page passes its own playlist (opts.tracks), and the built-in playlist, whose files are the
// repository's demos/ (not in the npm package), fails with a message that says so.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const source = fs.readFileSync(new URL('../listen/jukebox.js', import.meta.url), 'utf8')
  .replace(/import \{ ChiptuneJsPlayer \} from [^\n]+/, '')
    .replace(/import \{ createBackgroundAudio \} from [^\n]+/, 'const createBackgroundAudio = () => globalThis.backgroundAudio?.() ?? null;')
  .replace(/const sidParts = [^\n]+/, 'const sidParts = async () => globalThis.sidParts();')
  .replace('export function mountJukebox', 'function mountJukebox');

function fakeNode() {
  const node = {
    children: [], style: {}, dataset: {}, textContent: '', innerHTML: '', attributes: {}, listeners: {},
    classList: { toggle() {}, remove() {}, add(name) { node.done = name; } },
    addEventListener(type, fn) { node.listeners[type] = fn; },
    setAttribute(name, value) { node.attributes[name] = String(value); },
    removeAttribute(name) { delete node.attributes[name]; },
    appendChild(child) { node.children.push(child); },
    querySelector: () => fakeNode(),
    getBoundingClientRect: () => ({ width: 100, height: 40 }),
    getContext: () => new Proxy({}, { get: (_t, key) => (String(key).startsWith('create') ? () => ({ addColorStop() {} }) : () => {}) }),
  };
  return node;
}

/** Mounts the jukebox with a fake DOM and player; `fetch` answers from `files` (a 404 otherwise). */
function mount(opts, files = {}, env = {}) {
  const nodes = new Map(), fetched = [], made = [], copied = [], opened = [], players = [], ticks = [];
  const container = {
    innerHTML: '',
    querySelector(sel) { if (!nodes.has(sel)) nodes.set(sel, fakeNode()); return nodes.get(sel); },
    querySelectorAll: () => [],
  };
  class Player {
    constructor() {
      players.push(this); this.calls = [];
      this.context = { state: 'running', resume: async () => {}, close: async () => {},
        createAnalyser: () => ({ fftSize: 8, frequencyBinCount: 4, disconnect() {}, getFloatTimeDomainData() {}, getByteFrequencyData() {} }) };
      this.gain = { gain: { value: 1 }, connect() {}, disconnect() {} };
    }
    onInitialized(cb) { queueMicrotask(cb); }
    onMetadata() {} onProgress() {} onEnded() {} onError() {}
    play(data) { this.calls.push(['play', data]); } stop() { this.calls.push(['stop']); }
    pause() { this.calls.push(['pause']); } unpause() { this.calls.push(['unpause']); }
  }
  const context = vm.createContext({
    ChiptuneJsPlayer: Player, URL, sidParts: env.sidParts ?? (() => { throw new Error('no SID engine in this test'); }),
    window: { isSecureContext: true, AudioContext: class { get audioWorklet() { return {}; } }, open: (url) => { opened.push(url); } },
    navigator: env.noClipboard ? {} : { clipboard: { writeText: async (text) => { copied.push(text); } } },
    backgroundAudio: env.background, encodeURIComponent,
    document: { visibilityState: 'visible', getElementById: () => null, head: { appendChild() {} }, baseURI: env.baseURI ?? 'https://tracker.coze.org/listen/',
      createElement: (tag) => { const n = fakeNode(); n.tag = tag; made.push(n); return n; },
      addEventListener() {}, removeEventListener() {} },
    console, devicePixelRatio: 1, matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
    IntersectionObserver: class { observe() {} disconnect() {} },
    addEventListener() {}, removeEventListener() {}, requestAnimationFrame: () => 1, cancelAnimationFrame() {},
    setTimeout: () => 1, clearTimeout() {},
    setInterval: (fn) => { ticks.push(fn); return ticks.length; }, clearInterval(id) { ticks[id - 1] = null; },
    fetch: async (url) => {
      fetched.push(url);
      return url in files ? { ok: true, status: 200, arrayBuffer: async () => files[url] } : { ok: false, status: 404 };
    },
  });
  vm.runInContext(source, context);
  return { jukebox: context.mountJukebox(container, opts), title: () => nodes.get('.jb-title').textContent, nodes, fetched, made, copied, opened, players, ticks };
}

test('opts.tracks replaces the built-in playlist, files relative to opts.base', async () => {
  const tracks = [{ file: 'theme.it', title: 'Theme', note: 'title screen' }, { file: 'cave.it', title: 'Cave' }];
  const { jukebox, title, fetched } = mount({ base: 'music/', tracks }, { 'music/theme.it': new ArrayBuffer(4), 'music/cave.it': new ArrayBuffer(4) });
  await jukebox.playTrack(1);
  assert.deepEqual(fetched, ['music/cave.it']);
  assert.equal(title(), 'Cave');
  assert.equal(jukebox.currentTrack.file, 'cave.it');
  await assert.rejects(() => jukebox.playTrack(2), /unknown track index/, 'only the given tracks exist');
});

test('a track\'s group is its playlist heading; without one the heading is its model and date', () => {
  const headings = (tracks) => mount({ base: 'music/', tracks }).made.filter((n) => n.className === 'jb-group').map((n) => n.textContent);
  assert.deepEqual(headings([{ file: 'a.it', title: 'A', group: 'World 1' }, { file: 'b.it', title: 'B', group: 'World 1' },
    { file: 'c.it', title: 'C', group: 'Bosses', model: 'M' }, { file: 'd.it', title: 'D', model: 'M', date: '2026-12-22' }]),
  ['World 1', 'Bosses', 'M · 2026-12-22']);
  assert.deepEqual(headings([{ file: 'a.it', title: 'A' }]), []);
});

test('the built-in playlist without the demos says what is missing and what to pass', async () => {
  const { jukebox, title, fetched } = mount({});
  await jukebox.playTrack(0);
  assert.equal(fetched[0], '../demos/iron_lantern.it');
  assert.match(title(), /could not load Iron Lantern: HTTP 404 \(the built-in playlist needs the repository's demos\/; pass your own opts\.tracks and opts\.base\)/);
});

test('a missing file in a page\'s own playlist reports the plain HTTP error', async () => {
  const { jukebox, title } = mount({ base: 'music/', tracks: [{ file: 'gone.it', title: 'Gone' }] });
  await jukebox.playTrack(0);
  assert.equal(title(), 'could not load Gone: HTTP 404');
});

test('a playing built-in track links its share page beside demos/; a page\'s own tracks only when they name one', async () => {
  const site = mount({ base: '../demos/' }, { '../demos/iron_lantern.it': new ArrayBuffer(4) });
  await site.jukebox.playTrack(0);
  const link = site.nodes.get('.jb-share');
  assert.equal(link.hidden, false);
  assert.equal(link.href, '../s/iron-lantern/');
  assert.match(link.attributes['aria-label'], /share page for Iron Lantern/);
  const landing = mount({ base: 'demos/' }, { 'demos/iron_lantern.it': new ArrayBuffer(4) });
  await landing.jukebox.playTrack(0);
  assert.equal(landing.nodes.get('.jb-share').href, 's/iron-lantern/');
  const own = mount({ base: 'music/', tracks: [{ file: 'a.it', title: 'A' }, { file: 'b.it', title: 'B', share: 'https://example.org/s/b/' }] },
    { 'music/a.it': new ArrayBuffer(4), 'music/b.it': new ArrayBuffer(4) });
  await own.jukebox.playTrack(0);
  assert.equal(own.nodes.get('.jb-share').hidden, true);
  await own.jukebox.playTrack(1);
  assert.equal(own.nodes.get('.jb-share').hidden, false);
  assert.equal(own.nodes.get('.jb-share').href, 'https://example.org/s/b/');
});

test('"copy link" puts the whole address of a track\'s share page on the clipboard, from its row or beside the title', async () => {
  const site = mount({ base: '../demos/' }, { '../demos/cobalt_glider.it': new ArrayBuffer(4) });
  const rowButtons = site.made.filter((n) => n.className === 'jb-rowcopy');
  assert.equal(rowButtons.length, 53, 'every built-in track has one');
  assert.equal(rowButtons[1].attributes['aria-label'], 'copy the share link of Cobalt Glider');
  // A row's button copies without playing anything.
  await rowButtons[1].listeners.click();
  assert.deepEqual(site.copied, ['https://tracker.coze.org/s/cobalt-glider/']);
  assert.deepEqual(site.fetched, []);
  assert.equal(rowButtons[1].textContent, 'copied');
  assert.equal(site.nodes.get('.jb-said').textContent, 'link copied: Cobalt Glider');
  // The button beside the title is for the chosen track: none yet, then the one that plays.
  const top = site.nodes.get('.jb-copy');
  await top.listeners.click();
  assert.equal(site.copied.length, 1);
  await site.jukebox.playTrack(1);
  assert.equal(top.hidden, false);
  await top.listeners.click();
  assert.deepEqual(site.copied, ['https://tracker.coze.org/s/cobalt-glider/', 'https://tracker.coze.org/s/cobalt-glider/']);

  // The landing page's jukebox (base demos/) gives the same address.
  const landing = mount({ base: 'demos/' }, {}, { baseURI: 'https://tracker.coze.org/' });
  await landing.made.filter((n) => n.className === 'jb-rowcopy')[0].listeners.click();
  assert.deepEqual(landing.copied, ['https://tracker.coze.org/s/iron-lantern/']);
});

test('a page\'s own tracks get "copy link" only when they name a share page; a closed clipboard opens the page', async () => {
  const tracks = [{ file: 'a.it', title: 'A' }, { file: 'b.it', title: 'B', share: 'https://example.org/s/b/' }];
  const own = mount({ base: 'music/', tracks }, { 'music/a.it': new ArrayBuffer(4) });
  const buttons = own.made.filter((n) => n.className === 'jb-rowcopy');
  assert.equal(buttons.length, 1);
  await buttons[0].listeners.click();
  assert.deepEqual(own.copied, ['https://example.org/s/b/']);
  await own.jukebox.playTrack(0);
  assert.equal(own.nodes.get('.jb-copy').hidden, true);

  // No Clipboard API and no document.execCommand: the share page opens instead, and nothing says "copied".
  const closed = mount({ base: 'music/', tracks }, {}, { noClipboard: true });
  const button = closed.made.find((n) => n.className === 'jb-rowcopy');
  await button.listeners.click();
  assert.deepEqual(closed.opened, ['https://example.org/s/b/']);
  assert.equal(button.textContent, 'copy link');
});

test('"copy embed" copies the iframe a track\'s share page shows; own tracks only when they name a player', async () => {
  const site = mount({ base: '../demos/' });
  const buttons = site.made.filter((n) => n.className === 'jb-rowcopy embed');
  assert.equal(buttons.length, 53);
  assert.equal(buttons[1].attributes['aria-label'], 'copy the embed code of Cobalt Glider');
  await buttons[1].listeners.click();
  // Byte for byte what tools/share.js wrote into the track's oEmbed answer.
  const oembed = JSON.parse(fs.readFileSync(new URL('../s/cobalt-glider/oembed.json', import.meta.url), 'utf8'));
  assert.deepEqual(site.copied, [oembed.html]);
  assert.equal(site.nodes.get('.jb-said').textContent, 'embed code copied: Cobalt Glider');
  // A title with an ampersand is escaped once in the address and once more for the attribute.
  await buttons.find((b) => b.attributes['aria-label'] === 'copy the embed code of Brass & Butter Sky-Port').listeners.click();
  assert.equal(site.copied[1], JSON.parse(fs.readFileSync(new URL('../s/brass-and-butter/oembed.json', import.meta.url), 'utf8')).html);
  // A SID track's code plays its song JSON (the player shows the patterns), as its share page does.
  await buttons.find((b) => b.attributes['aria-label'] === 'copy the embed code of Crystal Courier').listeners.click();
  assert.equal(site.copied[2], JSON.parse(fs.readFileSync(new URL('../s/crystal-courier/oembed.json', import.meta.url), 'utf8')).html);
  assert.ok(site.copied[2].includes(encodeURIComponent('https://tracker.coze.org/demos/crystal_courier.json')));

  const tracks = [{ file: 'a.it', title: 'A "one"', embed: 'https://example.org/embed/?song=a' }, { file: 'b.it', title: 'B' }];
  const own = mount({ base: 'music/', tracks });
  const mine = own.made.filter((n) => n.className === 'jb-rowcopy embed');
  assert.equal(mine.length, 1);
  await mine[0].listeners.click();
  assert.match(own.copied[0], /^<iframe src="https:\/\/example\.org\/embed\/\?song=a" title="Player: A &quot;one&quot;" width="480" height="480" /);
});

test('the jukebox tells the system what plays: metadata, state, position and the lock screen\'s buttons', async () => {
  const calls = [];
  const record = new Proxy({}, { get: (_t, name) => (...args) => { calls.push([name, ...args]); } });
  const site = mount({ base: '../demos/' }, { '../demos/iron_lantern.it': new ArrayBuffer(4), '../demos/cobalt_glider.it': new ArrayBuffer(4) }, { background: () => record });
  const actions = calls.find((c) => c[0] === 'actions')[1];
  assert.deepEqual(Object.keys(actions).sort(), ['nexttrack', 'pause', 'play', 'previoustrack', 'stop']);
  const playing = site.jukebox.playTrack(0);
  // Before anything is awaited: the keeper has to start inside the click.
  assert.deepEqual(calls.slice(1).map((c) => c[0]), ['playing', 'describe', 'position']);
  assert.deepEqual(JSON.parse(JSON.stringify(calls[2][1])), { title: 'Iron Lantern', artist: 'Claude Opus 5.5', album: 'Cozy Tracker',
    artwork: [{ src: 'https://tracker.coze.org/assets/logo.png', sizes: '1024x1024', type: 'image/png' }] });
  await playing;
  assert.ok(calls.some((c) => c[0] === 'watch'), 'the context is watched once it exists');
  // The lock screen's buttons drive the same transport as the page's.
  calls.length = 0;
  actions.pause();
  assert.equal(site.jukebox.state, 'paused');
  assert.equal(calls[0][0], 'paused');
  actions.play();
  assert.equal(site.jukebox.state, 'playing');
  assert.equal(calls.find((c) => c[0] === 'playing')?.[0], 'playing');
  calls.length = 0;
  const next = actions.nexttrack();
  await next;
  assert.equal(site.jukebox.currentTrack.title, 'Cobalt Glider');
  assert.equal(calls.find((c) => c[0] === 'describe')[1].title, 'Cobalt Glider');
  calls.length = 0;
  actions.stop();
  assert.equal(site.jukebox.state, 'stopped');
  assert.deepEqual(calls.map((c) => c[0]), ['stopped']);

  // opts.background: false leaves the system alone.
  const off = mount({ base: '../demos/', background: false }, { '../demos/iron_lantern.it': new ArrayBuffer(4) }, { background: () => { throw new Error('made anyway'); } });
  await off.jukebox.playTrack(0);
  assert.equal(off.jukebox.state, 'playing');
});

test('a SID tune plays through the SID engine, made once on the module engine\'s context, and moves on after its seconds', async () => {
  const sids = [];
  class SidPlayer {
    constructor({ context }) { sids.push(this); this.context = context; this.calls = []; this.gain = { gain: { value: 1 }, connect() {}, disconnect() {} }; }
    onInitialized(cb) { queueMicrotask(cb); }
    onError() {}
    onMetadata(cb) { this.loaded = cb; }
    play(data) { this.calls.push(['play', data]); } stop() { this.calls.push(['stop']); }
    pause() { this.calls.push(['pause']); } unpause() { this.calls.push(['unpause']); }
  }
  const psid = new Uint8Array([0x50, 0x53, 0x49, 0x44, 0, 2]).buffer; // "PSID"
  const tracks = [{ file: 'tune.sid', title: 'Tune', seconds: 5 }, { file: 'next.it', title: 'Next' }, { file: 'unnamed', title: 'By its bytes' }];
  const files = { 'music/tune.sid': new ArrayBuffer(8), 'music/next.it': new ArrayBuffer(4), 'music/unnamed': psid };
  const m = mount({ base: 'music/', tracks }, files, { sidParts: async () => ({ SidPlayer, sidFile: (buf) => ({ psid: buf }) }) });
  const tick = () => m.ticks.filter(Boolean).forEach((fn) => fn());
  const time = () => m.nodes.get('.jb-time').textContent;
  await m.jukebox.playTrack(0);
  const clock = m.players[0].context;
  assert.equal(m.jukebox.state, 'playing');
  assert.equal(sids.length, 1);
  assert.equal(sids[0].context, clock, 'one AudioContext for both engines');
  assert.deepEqual(sids[0].calls.at(-1), ['play', { psid: files['music/tune.sid'] }]);
  assert.ok(!m.players[0].calls.some((c) => c[0] === 'play'), 'the module engine plays nothing');
  // The engine reports no position for a file: the AudioContext's clock since the tune loaded is it.
  assert.equal(m.ticks.filter(Boolean).length, 0, 'no clock before the worklet has the tune');
  clock.currentTime = 10;
  sids[0].loaded();
  clock.currentTime = 12; tick();
  assert.equal(time(), '0:02 / 0:05');
  // Pause and resume reach the engine that plays, and paused time does not count.
  m.jukebox.togglePlay();
  assert.equal(m.ticks.filter(Boolean).length, 0);
  clock.currentTime = 60;
  m.jukebox.togglePlay();
  assert.deepEqual(sids[0].calls.slice(-2).map((c) => c[0]), ['pause', 'unpause']);
  assert.ok(!m.players[0].calls.some((c) => c[0] === 'pause'));
  clock.currentTime = 62.9; tick();
  assert.equal(time(), '0:04 / 0:05');
  assert.equal(m.jukebox.currentTrack.title, 'Tune');
  // At its seconds the jukebox moves on, as at a module's end.
  clock.currentTime = 63; tick();
  assert.equal(m.jukebox.currentTrack.title, 'Next');
  assert.equal(m.ticks.filter(Boolean).length, 0, 'the clock stops with the tune');
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(m.jukebox.state, 'playing');
  assert.deepEqual(m.players[0].calls.at(-1), ['play', files['music/next.it']]);
  assert.ok(sids[0].calls.some((c) => c[0] === 'stop'), 'the SID engine was stopped');
  // A PSID file is known by its first bytes, whatever its name; without seconds it plays until skipped.
  await m.jukebox.playTrack(2);
  assert.equal(sids.length, 1, 'the engine is made once');
  assert.deepEqual(sids[0].calls.at(-1), ['play', { psid }]);
  sids[0].loaded();
  clock.currentTime += 3600; tick();
  assert.equal(m.jukebox.currentTrack.title, 'By its bytes');
  assert.equal(time(), '60:00 / --:--');
  m.jukebox.stopAll();
  assert.equal(m.jukebox.state, 'stopped');
  assert.equal(m.ticks.filter(Boolean).length, 0);
});

test('a SID engine that fails to start says so, and the next SID tune tries again', async () => {
  let made = 0;
  class SidPlayer {
    constructor() { made++; this.fail = made === 1; this.gain = { gain: { value: 1 }, connect() {}, disconnect() {} }; }
    onInitialized(cb) { if (!this.fail) queueMicrotask(cb); }
    onError(cb) { if (this.fail) queueMicrotask(() => cb({ type: 'Init' })); }
    onMetadata() {} play() {} stop() {} pause() {} unpause() {}
  }
  const m = mount({ base: 'music/', tracks: [{ file: 'tune.sid', title: 'Tune' }] }, { 'music/tune.sid': new ArrayBuffer(8) },
    { sidParts: async () => ({ SidPlayer, sidFile: (buf) => ({ psid: buf }) }) });
  await m.jukebox.playTrack(0);
  assert.equal(m.jukebox.state, 'stopped');
  assert.match(m.title(), /could not load Tune: the SID engine failed to start/);
  await m.jukebox.playTrack(0);
  assert.equal(m.jukebox.state, 'playing');
  assert.equal(made, 2);
});
