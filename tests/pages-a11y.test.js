// Accessibility and idle-CPU checks for the static pages: text contrast computed from the CSS
// custom properties, prefers-reduced-motion blocks, the jukebox's ARIA state and draw loop, and
// the landing page's hero meter. Nothing here renders in a browser: contrast is computed (WCAG
// 2.x relative luminance) and the scripts run in a VM against small fake DOMs.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const read = (path) => fs.readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');
const pages = { landing: read('index.html'), listen: read('listen/index.html'), player: read('player/index.html'),
  embed: read('embed/index.html'), share: read('s/cobalt-glider/index.html') };
const jukeboxSource = read('listen/jukebox.js');

// ---------- contrast ----------
const styles = (html) => [...html.matchAll(/<style>([\s\S]*?)<\/style>/g)].map((m) => m[1]).join('\n');
function customProperties(html) {
  const root = styles(html).match(/:root\s*\{([^}]*)\}/);
  assert.ok(root, 'the page declares :root custom properties');
  return Object.fromEntries([...root[1].matchAll(/(--[\w-]+)\s*:\s*([^;]+);/g)].map((m) => [m[1], m[2].trim()]));
}
// The declarations of the first rule whose selector list is exactly `selector`.
function rule(css, selector) {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const m = css.match(new RegExp(`(?:^|[}\\s])${escaped}\\s*\\{([^}]*)\\}`, 'm'));
  assert.ok(m, `rule ${selector} exists`);
  return m[1];
}
function declared(css, selector, property) {
  const m = rule(css, selector).match(new RegExp(`(?:^|[;\\s{])${property}\\s*:\\s*([^;]+)`));
  assert.ok(m, `${selector} sets ${property}`);
  return m[1].trim();
}
const resolve = (value, vars) => {
  const v = value.match(/^var\((--[\w-]+)(?:\s*,\s*([^)]+))?\)$/);
  return v ? resolve(vars[v[1]] ?? v[2], vars) : value;
};
const hex = (value) => {
  const m = /^#([0-9a-f]{6})$/i.exec(value.trim());
  assert.ok(m, `${value} is a #rrggbb colour`);
  return [0, 2, 4].map((i) => parseInt(m[1].slice(i, i + 2), 16));
};
const channel = (c) => { c /= 255; return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4; };
const luminance = ([r, g, b]) => 0.2126 * channel(r) + 0.7152 * channel(g) + 0.0722 * channel(b);
function contrast(a, b) {
  const [x, y] = [luminance(hex(a)), luminance(hex(b))];
  return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05);
}

test('the contrast helper matches the WCAG reference values', () => {
  assert.equal(contrast('#000000', '#ffffff').toFixed(2), '21.00');
  assert.equal(contrast('#777777', '#ffffff').toFixed(2), '4.48');
});

test('landing page text colours reach 4.5:1 on every surface they are used on', () => {
  const css = styles(pages.landing), vars = customProperties(pages.landing);
  // The small (9.5-12.5 px) text runs use --muted; body copy --dim; headings --text.
  const surfaces = {
    '--bg': vars['--bg'], '--bar': vars['--bar'], '--panel': vars['--panel'],
    '.hero-card': declared(css, '.hero-card', 'background'),
    '.hc-head': declared(css, '.hc-head', 'background'),
    '.hc-foot': declared(css, '.hc-foot', 'background'),
    '.metrics': declared(css, '.metrics', 'background'),
    '.mini-layers': declared(css, '.mini-layers', 'background'),
    '.kb-callout': declared(css, '.kb-callout', 'background'),
    '.code-win': declared(css, '.code-win', 'background'),
    '.cw-head': declared(css, '.cw-head', 'background'),
    '.demo-console': declared(css, '.demo-console', 'background'),
    '.cat-item:hover': declared(css, '.cat-item:hover', 'background'),
    '.ff-site': declared(css, '.ff-site', 'background'),
  };
  const failures = [];
  for (const token of ['--muted', '--dim', '--text']) {
    for (const [name, bg] of Object.entries(surfaces)) {
      const ratio = contrast(vars[token], resolve(bg, vars));
      if (ratio < 4.5) failures.push(`${token} on ${name}: ${ratio.toFixed(2)}`);
    }
  }
  // --dim and --text also sit on the lighter panel2 controls (section buttons, jukebox rows).
  for (const token of ['--dim', '--text']) {
    const ratio = contrast(vars[token], vars['--panel2']);
    if (ratio < 4.5) failures.push(`${token} on --panel2: ${ratio.toFixed(2)}`);
  }
  // Code comments in the snippets.
  const comment = resolve(declared(css, '.cmt', 'color'), vars);
  const code = contrast(comment, resolve(declared(css, 'pre', 'background'), vars));
  if (code < 4.5) failures.push(`.cmt on pre: ${code.toFixed(2)}`);
  assert.deepEqual(failures, []);
});

test('--muted is only ever a text colour, so lightening it changes no surface', () => {
  for (const [name, html] of Object.entries(pages)) {
    for (const m of styles(html).matchAll(/([\w-]+)\s*:[^;{}]*var\(--muted\)/g)) {
      assert.equal(m[1], 'color', `${name} uses --muted for ${m[1]}`);
    }
  }
});

test('listen page text colours reach 4.5:1 on its surfaces, with the jukebox fallbacks too', () => {
  const vars = customProperties(pages.listen);
  for (const token of ['--muted', '--dim', '--text']) {
    for (const surface of ['--bg', '--bar', '--panel']) {
      assert.ok(contrast(vars[token], vars[surface]) >= 4.5, `${token} on ${surface}`);
    }
  }
  assert.ok(contrast(vars['--dim'], vars['--panel2']) >= 4.5, '--dim on --panel2');
  // jukebox.js styles itself with var(--dim,#8b93a7) on var(--panel2,#1b1f2b) for hosts without tokens.
  assert.ok(contrast('#8b93a7', '#1b1f2b') >= 4.5);
  assert.ok(contrast('#8b93a7', '#14171f') >= 4.5);
});

test('the landing and listen pages share one palette', () => {
  const a = customProperties(pages.landing), b = customProperties(pages.listen);
  for (const token of ['--bg', '--bar', '--panel', '--panel2', '--text', '--dim', '--muted']) assert.equal(a[token], b[token], token);
});

test('player page body text reaches 4.5:1', () => {
  const body = rule(styles(pages.player), 'body');
  const color = body.match(/(?:^|[;\s])color:\s*(#[0-9a-f]{6})/i)[1];
  const background = body.match(/background:\s*(#[0-9a-f]{6})/i)[1];
  assert.ok(contrast(color, background) >= 4.5);
});

test('share page text colours reach 4.5:1 in its dark and light schemes', () => {
  const css = styles(pages.share);
  const dark = customProperties(pages.share);
  const light = Object.fromEntries([...css.match(/prefers-color-scheme:\s*light\)\s*\{\s*:root\s*\{([^}]*)\}/)[1]
    .matchAll(/(--[\w-]+)\s*:\s*([^;]+);/g)].map((m) => [m[1], m[2].trim()]));
  for (const [name, v] of [['dark', dark], ['light', light]]) {
    for (const token of ['--text', '--dim', '--accent']) {
      for (const surface of ['--bg', '--panel']) assert.ok(contrast(v[token], v[surface]) >= 4.5, `${name} ${token} on ${surface}`);
    }
  }
});

// ---------- reduced motion ----------
test('every page and the jukebox honour prefers-reduced-motion', () => {
  const block = (css) => css.match(/@media\s*\(prefers-reduced-motion:\s*reduce\)\s*\{([\s\S]*?\})\s*\}/)?.[1] ?? '';
  for (const [name, html] of Object.entries(pages)) {
    const css = block(styles(html));
    assert.match(css, /animation:\s*none/, `${name} stops CSS animation`);
    assert.match(css, /transition:\s*none/, `${name} stops CSS transitions`);
  }
  assert.match(block(styles(pages.landing)), /scroll-behavior:\s*auto/, 'no smooth scrolling');
  assert.match(block(jukeboxSource), /\.jb-eq i \{ animation:none; \}/, 'the playing-row equaliser stops');
});

// ---------- the jukebox (listen/jukebox.js) ----------
function fakeNode(extra = {}) {
  const node = {
    children: [], style: {}, dataset: {}, textContent: '', innerHTML: '', width: 0, height: 0, value: '',
    attributes: {}, listeners: {}, classes: new Set(),
    classList: { toggle(name, on) { on ? node.classes.add(name) : node.classes.delete(name); }, remove(name) { node.classes.delete(name); } },
    addEventListener(type, fn) { node.listeners[type] = fn; },
    setAttribute(name, value) { node.attributes[name] = String(value); },
    removeAttribute(name) { delete node.attributes[name]; },
    appendChild(child) { node.children.push(child); },
    querySelector: () => fakeNode(),
    getBoundingClientRect: () => ({ width: 100, height: 40 }),
    getContext: () => new Proxy({}, { get: (_t, key) => (String(key).startsWith('create') ? () => ({ addColorStop() {} }) : () => {}) }),
    click() { node.listeners.click?.(); },
    ...extra,
  };
  return node;
}

function jukebox({ onLevel = null, reduced = false } = {}) {
  const nodes = new Map(), frames = [], timeouts = [], docListeners = {}, observers = [];
  const vmodes = ['wave', 'bars', 'rings'].map((m) => fakeNode({ dataset: { m } }));
  const container = {
    innerHTML: '',
    querySelector(sel) { if (!nodes.has(sel)) nodes.set(sel, fakeNode()); return nodes.get(sel); },
    querySelectorAll: (sel) => (sel === '.jb-vmode' ? vmodes : []),
  };
  const document = {
    visibilityState: 'visible',
    getElementById: () => null, createElement: () => fakeNode(), head: { appendChild() {} },
    addEventListener(type, fn) { docListeners[type] = fn; }, removeEventListener() {},
  };
  const media = { matches: reduced, listeners: [], addEventListener(_t, fn) { this.listeners.push(fn); }, removeEventListener() {} };
  class IntersectionObserver {
    constructor(cb) { this.cb = cb; observers.push(this); }
    observe() {} disconnect() { this.disconnected = true; }
    fire(isIntersecting) { this.cb([{ isIntersecting }]); }
  }
  const instances = [];
  class Player {
    constructor() {
      instances.push(this);
      this.context = { state: 'running', resume: async () => {}, close: async () => {},
        createAnalyser: () => ({ fftSize: 8, frequencyBinCount: 4, disconnect() {},
          getFloatTimeDomainData(a) { a.fill(0.25); }, getByteFrequencyData(a) { a.fill(128); } }) };
      this.gain = { gain: { value: 1 }, connect() {}, disconnect() {} };
    }
    onInitialized(cb) { queueMicrotask(cb); }
    onMetadata() {} onProgress() {} onEnded() {} onError() {}
    play() {} stop() {} pause() {} unpause() {}
  }
  let nextId = 0;
  const context = vm.createContext({
    ChiptuneJsPlayer: Player, window: { isSecureContext: true, AudioContext: class { get audioWorklet() { return {}; } } },
    document, console, devicePixelRatio: 1, IntersectionObserver,
    matchMedia: (q) => (q === '(prefers-reduced-motion: reduce)' ? media : { matches: false }),
    addEventListener() {}, removeEventListener() {},
    requestAnimationFrame: (fn) => { frames.push(fn); return ++nextId; }, cancelAnimationFrame() {},
    setTimeout: (fn, ms) => { timeouts.push({ fn, ms }); return ++nextId; }, clearTimeout() {},
    fetch: async () => ({ ok: true, arrayBuffer: async () => new ArrayBuffer(4) }),
  });
  const source = jukeboxSource.replace(/import \{ ChiptuneJsPlayer \} from [^\n]+/, '')
    .replace('export function mountJukebox', 'function mountJukebox');
  vm.runInContext(source, context);
  const mounted = context.mountJukebox(container, { base: '/', ...(onLevel ? { onLevel } : {}) });
  const runFrames = (max = 1) => { let n = 0; while (frames.length && n < max) { frames.shift()(); n++; } return n; };
  return { mounted, nodes, vmodes, frames, timeouts, runFrames, document, docListeners, media, observers };
}
const settle = () => new Promise((resolve) => setImmediate(resolve));

test('the jukebox volume slider says its level in words', () => {
  const { mounted, nodes } = jukebox();
  const vol = nodes.get('.jb-vol');
  assert.equal(vol.attributes['aria-valuetext'], '87%');
  mounted.setVolume(0.5);
  assert.equal(vol.attributes['aria-valuetext'], '50%');
  mounted.setVolume(0);
  assert.equal(vol.attributes['aria-valuetext'], 'muted');
  assert.equal(nodes.get('.jb-mute').attributes['aria-pressed'], 'true');
});

test('the jukebox visualizer mode buttons report which one is pressed', () => {
  const { vmodes } = jukebox();
  assert.deepEqual(vmodes.map((b) => b.attributes['aria-pressed']), ['true', 'false', 'false']);
  vmodes[2].click();
  assert.deepEqual(vmodes.map((b) => b.attributes['aria-pressed']), ['false', 'false', 'true']);
  assert.match(jukeboxSource, /class="jb-vmode on" data-m="wave" aria-pressed="true"/, 'the markup starts in the same state');
});

test('the jukebox play button is named for what it does next', async () => {
  const { mounted, nodes } = jukebox();
  const play = nodes.get('.jb-play');
  const pending = mounted.playTrack(0);
  assert.equal(play.attributes['aria-label'], 'stop loading');
  await pending;
  assert.equal(play.attributes['aria-label'], 'pause');
  mounted.togglePlay();
  assert.equal(play.attributes['aria-label'], 'play');
  mounted.stopAll();
  assert.equal(play.attributes['aria-label'], 'play');
});

test('the jukebox draws one idle frame at mount and animates only while a track plays', async () => {
  const page = jukebox();
  assert.equal(page.runFrames(10), 1, 'one idle frame, then nothing');
  await page.mounted.playTrack(0); await settle();
  assert.equal(page.mounted.state, 'playing');
  assert.equal(page.runFrames(5), 5, 'a frame per frame while playing');
  assert.equal(page.frames.length, 1);
  page.mounted.stopAll();
  assert.equal(page.runFrames(10), 1, 'stopping draws one idle frame and ends the loop');
  assert.equal(page.frames.length, 0);
});

test('the jukebox loop stops while the tab is hidden and resumes when it shows', async () => {
  const page = jukebox();
  page.runFrames();
  await page.mounted.playTrack(0); await settle();
  page.document.visibilityState = 'hidden';
  assert.equal(page.runFrames(10), 1);
  assert.equal(page.frames.length, 0);
  page.document.visibilityState = 'visible';
  page.docListeners.visibilitychange();
  assert.equal(page.frames.length, 1);
});

test('the jukebox loop stops while its canvas is off screen, unless a level listener needs it', async () => {
  for (const onLevel of [null, () => {}]) {
    const page = jukebox({ onLevel });
    page.runFrames();
    await page.mounted.playTrack(0); await settle();
    page.observers[0].fire(false);
    page.runFrames(3);
    assert.equal(page.frames.length, onLevel ? 1 : 0, onLevel ? 'levels still flow to the listener' : 'no frames off screen');
    page.observers[0].fire(true);
    assert.equal(page.frames.length, 1);
  }
});

test('with reduced motion the jukebox draws about four frames a second', async () => {
  const page = jukebox({ reduced: true });
  page.runFrames();
  await page.mounted.playTrack(0); await settle();
  page.runFrames();
  assert.equal(page.frames.length, 0);
  assert.deepEqual(page.timeouts.map((t) => t.ms), [250]);
  page.timeouts.shift().fn();
  assert.equal(page.frames.length, 1);
});

test('the jukebox reports silence once when playback stops, so the hero meter can go idle', async () => {
  const levels = [];
  const page = jukebox({ onLevel: (rms, _peak, _t, _f, track) => levels.push(track ? 'live' : 'idle') });
  page.runFrames();
  await page.mounted.playTrack(0); await settle();
  page.runFrames(3);
  page.mounted.stopAll();
  page.runFrames(10);
  assert.deepEqual(levels, ['idle', 'live', 'live', 'live', 'idle']);
});

// ---------- the landing page's hero meter (index.html) ----------
function landingHero({ onScreen = true } = {}) {
  const html = pages.landing;
  const start = html.indexOf("import { mountJukebox } from './listen/jukebox.js");
  const source = html.slice(start, html.indexOf('</script>', start)).replace(/^\s*import [^\n]+/, '');
  const nodes = new Map(), frames = [], counts = { layerQueries: 0, callWrites: 0 };
  const byId = (id) => {
    if (!nodes.has(id)) {
      const node = fakeNode({ getBoundingClientRect: () => ({ width: 0, height: 0 }) });
      if (id === 'heroCardCall') {
        let inner = '';
        Object.defineProperty(node, 'innerHTML', { get: () => inner, set: (v) => { counts.callWrites++; inner = v; } });
      }
      nodes.set(id, node);
    }
    return nodes.get(id);
  };
  const tags = ['bed', 'pulse', 'drums', 'lead', 'iron'].map((l) => fakeNode({ dataset: { hlayer: l } }));
  let jukeboxOpts = null, observer = null;
  const window = {};
  const context = vm.createContext({
    window, devicePixelRatio: 1, console,
    document: {
      readyState: 'loading', visibilityState: 'visible', getElementById: byId, addEventListener() {},
      querySelectorAll(sel) { if (sel.includes('data-hlayer')) { counts.layerQueries++; return tags; } return []; },
    },
    IntersectionObserver: class { constructor(cb) { observer = cb; } observe() {} },
    addEventListener() {},
    requestAnimationFrame: (fn) => { frames.push(fn); return frames.length; }, cancelAnimationFrame() {},
    setTimeout, clearTimeout,
    mountJukebox: (_el, opts) => { jukeboxOpts = opts; return { stopAll() {} }; },
  });
  vm.runInContext(source, context);
  if (!onScreen) observer([{ isIntersecting: false }]);
  return { window, nodes: byId, tags, frames, counts, jukeboxOpts };
}

test('the hero card rewrites its text only when it changes, and looks up its tags once', () => {
  const page = landingHero();
  const track = { file: 'cobalt_glider.it', title: 'Cobalt Glider', model: 'GPT-6.3 Astra', pos: 12.2, dur: 90 };
  const time = new Float32Array(32).fill(0.1), freq = new Uint8Array(64).fill(90);
  const queriesAtLoad = page.counts.layerQueries;
  for (let i = 0; i < 30; i++) page.jukeboxOpts.onLevel(0.2, 0.4, time, freq, { ...track, pos: 12.2 + i / 60 });
  assert.equal(page.counts.callWrites, 1, 'the call line is written once for one track');
  assert.equal(page.counts.layerQueries, queriesAtLoad, 'no per-frame querySelectorAll');
  assert.equal(page.nodes('heroCardStatus').textContent, 'jukebox · 0:12 / 1:30');
  assert.equal(page.nodes('heroPlayBtn').attributes['aria-label'], 'Stop playback');
  page.jukeboxOpts.onLevel(0, 0, null, null, null);
  assert.equal(page.window.cozyVu.source, null);
  assert.equal(page.nodes('heroPlayBtn').attributes['aria-label'], 'Play the Iron Lantern demo');
  assert.equal(page.counts.callWrites, 2);
});

test('the hero meter does not animate while it is off screen', () => {
  const page = landingHero({ onScreen: false });
  page.jukeboxOpts.onLevel(0.2, 0.4, new Float32Array(32), new Uint8Array(64), { file: 'a.it', pos: 0, dur: 1 });
  assert.equal(page.frames.length, 0);
});
