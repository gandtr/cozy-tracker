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
  embed: read('embed/index.html'), share: read('s/cobalt-glider/index.html'), privacy: read('privacy/index.html'),
  x68k: read('x68k/index.html'), soundtracks: read('soundtracks/index.html') };
const SOUNDTRACK_PAGES = ['soundtracks', ...['heliobane-pc', 'heliobane-amiga', 'farstrand-pc', 'farstrand-amiga'].map((dir) => {
  pages[dir] = read(`soundtracks/${dir}/index.html`);
  return dir;
})];
const jukeboxSource = read('listen/jukebox.js');
const trackerSource = read('player/tracker.js');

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

// Body copy and anything a visitor reads to understand a page: 7:1 (WCAG AAA). Every other text
// at least 4.5:1; control boundaries at least 3:1.
const READ = 7, TEXT = 4.5, BOUNDARY = 3;

test('landing page text colours reach 7:1 on every surface they are used on', () => {
  const css = styles(pages.landing), vars = customProperties(pages.landing);
  // Labels and small mono text use --muted; body copy --dim; headings --text.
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
    '.install-card': declared(css, '.install-card', 'background'),
    '.plug-rule': declared(css, '.plug-rule', 'background'),
    '--panel2': vars['--panel2'],
  };
  const failures = [];
  for (const token of ['--muted', '--dim', '--text']) {
    for (const [name, bg] of Object.entries(surfaces)) {
      const ratio = contrast(vars[token], resolve(bg, vars));
      if (ratio < READ) failures.push(`${token} on ${name}: ${ratio.toFixed(2)}`);
    }
  }
  // Coloured text (links, the live state, the queued section, the layer counts) on the page surfaces.
  for (const token of ['--cyan', '--magenta', '--gold', '--green']) {
    for (const surface of ['--bg', '--panel', '--panel2']) {
      const ratio = contrast(vars[token], vars[surface]);
      if (ratio < TEXT) failures.push(`${token} on ${surface}: ${ratio.toFixed(2)}`);
    }
  }
  // Dark ink on the solid accent fills: the primary buttons, the active section, the jukebox's play.
  for (const fill of ['--cyan', '--cyan-hover', '--magenta']) {
    const ratio = contrast(vars['--ink'], vars[fill]);
    if (ratio < READ) failures.push(`--ink on ${fill}: ${ratio.toFixed(2)}`);
  }
  // Code comments in the snippets, and the snippets' text.
  const pre = resolve(declared(css, 'pre', 'background'), vars);
  for (const sel of ['.cmt', 'pre']) {
    const ratio = contrast(resolve(declared(css, sel, 'color'), vars), pre);
    if (ratio < READ) failures.push(`${sel} on pre: ${ratio.toFixed(2)}`);
  }
  // Control boundaries.
  for (const surface of ['--bg', '--panel', '--panel2']) {
    const ratio = contrast(vars['--ctl-line'], vars[surface]);
    if (ratio < BOUNDARY) failures.push(`--ctl-line on ${surface}: ${ratio.toFixed(2)}`);
  }
  assert.deepEqual(failures, []);
});

// Font sizes in px from `font:` shorthands and `font-size:` declarations.
const pxSizes = (css) => [...css.matchAll(/font(?:-size)?\s*:\s*(?:[^;{}]*?\s)?(\d+(?:\.\d+)?)px/g)].map((m) => Number(m[1]));

test('the landing, listen, X68000, Soundtracks and privacy pages set no text under 12 px, and the landing body at 16 px', () => {
  for (const name of ['landing', 'listen', 'x68k', ...SOUNDTRACK_PAGES, 'privacy']) {
    const small = pxSizes(styles(pages[name])).filter((px) => px < 12);
    assert.deepEqual(small, [], `${name}: sizes under 12 px`);
  }
  assert.match(rule(styles(pages.landing), 'body'), /font:\s*400 16px/);
  // The jukebox styles itself in rem: nothing under .75rem (12 px).
  const rems = [...jukeboxSource.matchAll(/font(?:-size)?\s*:\s*(?:[^;{}"]*?\s)?(\d*\.?\d+)rem/g)].map((m) => Number(m[1]));
  assert.deepEqual(rems.filter((r) => r < 0.75), [], 'jukebox sizes under .75rem');
  // The tracker's own CSS.
  const trackerCss = trackerSource.slice(trackerSource.indexOf('const CSS = `'), trackerSource.indexOf('`;', trackerSource.indexOf('const CSS = `')));
  assert.deepEqual(pxSizes(trackerCss).filter((px) => px < 12), [], 'tracker sizes under 12 px');
});

test('the site draws no gradients: solid colours in CSS and on every canvas', () => {
  for (const name of ['landing', 'listen', 'x68k', ...SOUNDTRACK_PAGES, 'privacy', 'player', 'share']) {
    assert.doesNotMatch(pages[name], /gradient\(/i, `${name} has a CSS gradient`);
    assert.doesNotMatch(pages[name], /create(?:Linear|Radial|Conic)Gradient/, `${name} draws a canvas gradient`);
  }
  for (const [name, source] of [['listen/jukebox.js', jukeboxSource], ['player/tracker.js', trackerSource]]) {
    assert.doesNotMatch(source, /gradient\(|create(?:Linear|Radial|Conic)Gradient/i, `${name} uses a gradient`);
  }
  // The embed player's only gradient is its slider's two-colour hard stop (tests/embed.test.js).
});

test('every page shows a focus ring', () => {
  for (const name of ['landing', 'listen', 'x68k', ...SOUNDTRACK_PAGES, 'privacy', 'embed', 'share']) {
    assert.match(styles(pages[name]), /:focus-visible\s*\{[^}]*outline:\s*2px solid/, name);
  }
  assert.match(jukeboxSource, /button:focus-visible[^{]*\{\s*outline:2px solid/, 'the jukebox');
  assert.match(trackerSource, /\.ct :focus-visible \{ outline: 2px solid/, 'the tracker');
});

test('the plugin section links its guides and shows the recording without autoplay', () => {
  const html = pages.landing;
  const section = html.slice(html.indexOf('<section class="band" id="plugin">'), html.indexOf('</section>', html.indexOf('id="plugin"')));
  assert.ok(section.length > 0, 'the section exists');
  assert.match(html, /<a href="#plugin">/, 'the nav links it');
  for (const cmd of ['claude plugin marketplace add gandtr/cozy-tracker', 'claude plugin install cozy-tracker@cozy-audio',
    'codex plugin marketplace add gandtr/cozy-tracker', 'codex plugin add cozy-tracker@cozy-audio', 'tool_timeout_sec = 180']) {
    assert.ok(section.includes(cmd), cmd);
    assert.ok(read('docs/plugin.md').includes(cmd), `docs/plugin.md documents ${cmd}`);
  }
  assert.match(section, /docs\/plugin\.md/);
  assert.match(section, /docs\/mcp-app\.md/);
  const video = /<video([^>]*)>/.exec(section)[1];
  for (const attr of ['controls', 'playsinline', 'width="1104"', 'height="900"', 'poster="assets/panel-demo-poster.jpg"']) assert.ok(video.includes(attr), attr);
  assert.match(video, /preload="(?:none|metadata)"/);
  assert.doesNotMatch(video, /autoplay|loop|muted/);
  assert.match(section, /<figcaption[^>]*>[^<]{80,}/, 'a caption that says what happens');
  assert.ok(fs.existsSync(new URL('../assets/panel-demo.mp4', import.meta.url)));
});

test('--muted is only ever a text colour, so lightening it changes no surface', () => {
  for (const [name, html] of Object.entries(pages)) {
    for (const m of styles(html).matchAll(/([\w-]+)\s*:[^;{}]*var\(--muted\)/g)) {
      assert.equal(m[1], 'color', `${name} uses --muted for ${m[1]}`);
    }
  }
});

test('listen page text colours reach 7:1 on its surfaces, with the jukebox fallbacks too', () => {
  const vars = customProperties(pages.listen);
  for (const token of ['--muted', '--dim', '--text']) {
    for (const surface of ['--bg', '--bar', '--panel', '--panel2']) {
      assert.ok(contrast(vars[token], vars[surface]) >= READ, `${token} on ${surface}`);
    }
  }
  // jukebox.js styles itself with var(--dim,#b7bfd0) on var(--panel2,#1b1f2b) for hosts without tokens.
  assert.match(jukeboxSource, /var\(--dim,#b7bfd0\)/);
  assert.doesNotMatch(jukeboxSource, /var\(--dim,#(?!b7bfd0)/, 'one --dim fallback');
  assert.ok(contrast('#b7bfd0', '#1b1f2b') >= READ);
  assert.ok(contrast('#b7bfd0', '#14171f') >= READ);
  assert.ok(contrast('#6b7490', '#14171f') >= BOUNDARY, 'the jukebox control boundary fallback');
});

test('the landing and listen pages share one palette', () => {
  const a = customProperties(pages.landing), b = customProperties(pages.listen);
  for (const token of ['--bg', '--bar', '--panel', '--panel2', '--text', '--dim', '--muted']) assert.equal(a[token], b[token], token);
});

test('player page body text reaches 7:1', () => {
  const body = rule(styles(pages.player), 'body');
  const color = body.match(/(?:^|[;\s])color:\s*(#[0-9a-f]{6})/i)[1];
  const background = body.match(/background:\s*(#[0-9a-f]{6})/i)[1];
  assert.ok(contrast(color, background) >= READ);
});

test('the tracker\'s text tokens and grid colours reach their floors on its panels', () => {
  const tokens = Object.fromEntries([...trackerSource.match(/\.ct \{([^}]*)\}/)[1].matchAll(/(--[\w-]+):\s*(#[0-9a-f]{6})/gi)].map((m) => [m[1], m[2]]));
  for (const token of ['--text', '--dim']) {
    for (const surface of ['--panel', '--panel2']) assert.ok(contrast(tokens[token], tokens[surface]) >= READ, `${token} on ${surface}`);
  }
  assert.ok(contrast(tokens['--ctl-line'], tokens['--panel']) >= BOUNDARY, 'button boundary');
  // The pattern canvas: the panel, its header, and the playing row (cyan 16 % over the panel).
  const grid = ['#151821', '#11141c', '#1e3345'];
  const text = JSON.parse(trackerSource.match(/const GRID_TEXT = (\{[^}]*\})/)[1].replace(/'/g, '"').replace(/(\w+):/g, '"$1":'));
  for (const key of ['inst', 'vol', 'fx', 'rownum', 'rownumBeat', 'note']) {
    for (const bg of grid) assert.ok(contrast(text[key], bg) >= TEXT, `${key} on ${bg}: ${contrast(text[key], bg).toFixed(2)}`);
  }
  for (const bg of grid) assert.ok(contrast(text.empty, bg) >= BOUNDARY, `the empty-cell dots on ${bg}`);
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
    .replace(/import \{ createBackgroundAudio \} from [^\n]+/, 'const createBackgroundAudio = () => globalThis.backgroundAudio?.() ?? null;')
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

test('the landing page\'s catalogue follows the jukebox\'s model filter', () => {
  const page = landingHero();
  const items = ['Claude Opus 5.6', 'GPT-6.3 Astra', 'Claude Opus 5.6'].map((model) => fakeNode({ dataset: { model } }));
  const catalog = page.nodes('trackCatalog');
  catalog.querySelectorAll = () => items;
  page.jukeboxOpts.onFilter('Claude Opus 5.6');
  assert.deepEqual(items.map((i) => i.hidden), [false, true, false]);
  assert.equal(catalog.attributes['aria-label'], '2 tracks catalog, Claude Opus 5.6');
  page.jukeboxOpts.onFilter(null);
  assert.deepEqual(items.map((i) => i.hidden), [false, false, false]);
  assert.equal(catalog.attributes['aria-label'], '3 tracks catalog');
  assert.match(pages.landing, /<div class="catalog" id="trackCatalog" role="group" aria-label="53 tracks catalog">/);
  assert.match(styles(pages.landing), /\.cat-item\[hidden\] \{ display:none; \}/, 'hidden wins over the item\'s grid');
});
