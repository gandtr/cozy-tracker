// The exported jukebox (cozy-tracker/jukebox, listen/jukebox.js) outside the website: an embedding
// page passes its own playlist (opts.tracks), and the built-in playlist, whose files are the
// repository's demos/ (not in the npm package), fails with a message that says so.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const source = fs.readFileSync(new URL('../listen/jukebox.js', import.meta.url), 'utf8')
  .replace(/import \{ ChiptuneJsPlayer \} from [^\n]+/, '')
  .replace('export function mountJukebox', 'function mountJukebox');

function fakeNode() {
  const node = {
    children: [], style: {}, dataset: {}, textContent: '', innerHTML: '', attributes: {}, listeners: {},
    classList: { toggle() {}, remove() {} },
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
function mount(opts, files = {}) {
  const nodes = new Map(), fetched = [];
  const container = {
    innerHTML: '',
    querySelector(sel) { if (!nodes.has(sel)) nodes.set(sel, fakeNode()); return nodes.get(sel); },
    querySelectorAll: () => [],
  };
  class Player {
    constructor() {
      this.context = { state: 'running', resume: async () => {}, close: async () => {},
        createAnalyser: () => ({ fftSize: 8, frequencyBinCount: 4, disconnect() {}, getFloatTimeDomainData() {}, getByteFrequencyData() {} }) };
      this.gain = { gain: { value: 1 }, connect() {}, disconnect() {} };
    }
    onInitialized(cb) { queueMicrotask(cb); }
    onMetadata() {} onProgress() {} onEnded() {} onError() {}
    play() {} stop() {} pause() {} unpause() {}
  }
  const context = vm.createContext({
    ChiptuneJsPlayer: Player, window: { isSecureContext: true, AudioContext: class { get audioWorklet() { return {}; } } },
    document: { visibilityState: 'visible', getElementById: () => null, createElement: () => fakeNode(), head: { appendChild() {} },
      addEventListener() {}, removeEventListener() {} },
    console, devicePixelRatio: 1, matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
    IntersectionObserver: class { observe() {} disconnect() {} },
    addEventListener() {}, removeEventListener() {}, requestAnimationFrame: () => 1, cancelAnimationFrame() {},
    setTimeout: () => 1, clearTimeout() {},
    fetch: async (url) => {
      fetched.push(url);
      return url in files ? { ok: true, status: 200, arrayBuffer: async () => files[url] } : { ok: false, status: 404 };
    },
  });
  vm.runInContext(source, context);
  return { jukebox: context.mountJukebox(container, opts), title: () => nodes.get('.jb-title').textContent, nodes, fetched };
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
